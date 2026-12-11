// Package ocr 在 Go 端调用 ONNX Runtime 跑 PP-OCR 模型。
//
// 不用 cgo：Windows 上用 LoadLibrary 加载 ocr/onnxruntime.dll，其他系统用 purego 的 dlopen，
// 再按 OrtApi 函数表的下标调用 C API（下标在各版本间只增不改）。
// 前后处理（缩放、找文字行、裁剪、CTC 解码）都在前端 Worker 里做，这里只做模型推理。
package ocr

import (
	"errors"
	"fmt"
	"runtime"
	"unsafe"

	"github.com/ebitengine/purego"
)

// apiVersion 是请求的 OrtApi 版本（ONNX Runtime 1.23 起都支持）。
const apiVersion = 23

// OrtApi 函数表里用到的下标（onnxruntime_c_api.h 中 struct OrtApi 的成员顺序）。
const (
	fnGetErrorMessage                  = 2
	fnCreateEnv                        = 3
	fnCreateSessionFromArray           = 8
	fnRun                              = 9
	fnCreateSessionOptions             = 10
	fnSetSessionGraphOptimizationLevel = 23
	fnSetIntraOpNumThreads             = 24
	fnSessionGetInputCount             = 30
	fnSessionGetOutputCount            = 31
	fnSessionGetInputName              = 36
	fnSessionGetOutputName             = 37
	fnCreateTensorWithDataAsOrtValue   = 49
	fnGetTensorMutableData             = 51
	fnGetDimensionsCount               = 61
	fnGetDimensions                    = 62
	fnGetTensorTypeAndShape            = 65
	fnCreateCpuMemoryInfo              = 69
	fnAllocatorFree                    = 76
	fnGetAllocatorWithDefaultOptions   = 78
	fnReleaseEnv                       = 92
	fnReleaseStatus                    = 93
	fnReleaseMemoryInfo                = 94
	fnReleaseSession                   = 95
	fnReleaseValue                     = 96
	fnReleaseTensorTypeAndShapeInfo    = 99
	fnReleaseSessionOptions            = 100
)

const (
	logLevelError  = 3  // ORT_LOGGING_LEVEL_ERROR
	optimizeAll    = 99 // ORT_ENABLE_ALL
	arenaAllocator = 1  // OrtArenaAllocator
	memTypeDefault = 0  // OrtMemTypeDefault
	elemFloat      = 1  // ONNX_TENSOR_ELEMENT_DATA_TYPE_FLOAT
)

// ort 是加载好的 ONNX Runtime：函数表 + 环境 + CPU 内存描述。
type ort struct {
	api     uintptr // const OrtApi*
	version string
	env     uintptr
	mem     uintptr
	alloc   uintptr
}

// ptr 把 C 返回的地址转成 unsafe.Pointer（写成这样 go vet 不会误报）。
func ptr(u uintptr) unsafe.Pointer { return *(*unsafe.Pointer)(unsafe.Pointer(&u)) }

func cstr(s string) *byte {
	b := append([]byte(s), 0)
	return &b[0]
}

func gostr(p uintptr) string {
	if p == 0 {
		return ""
	}
	var b []byte
	for i := uintptr(0); ; i++ {
		c := *(*byte)(ptr(p + i))
		if c == 0 {
			break
		}
		b = append(b, c)
	}
	return string(b)
}

func loadORT(libPath string) (*ort, error) {
	base, err := apiBase(libPath)
	if err != nil {
		return nil, err
	}
	// struct OrtApiBase { GetApi; GetVersionString; }
	getAPI := *(*uintptr)(ptr(base))
	getVer := *(*uintptr)(ptr(base + unsafe.Sizeof(uintptr(0))))
	o := &ort{}
	v, _, _ := purego.SyscallN(getVer)
	o.version = gostr(v)
	o.api, _, _ = purego.SyscallN(getAPI, apiVersion)
	if o.api == 0 {
		return nil, fmt.Errorf("ONNX Runtime 版本 %s 太旧（需要 1.23 或更新）", o.version)
	}
	if err := o.call(fnCreateEnv, logLevelError, uintptr(unsafe.Pointer(cstr("pdftool"))), uintptr(unsafe.Pointer(&o.env))); err != nil {
		return nil, err
	}
	if err := o.call(fnCreateCpuMemoryInfo, arenaAllocator, memTypeDefault, uintptr(unsafe.Pointer(&o.mem))); err != nil {
		return nil, err
	}
	if err := o.call(fnGetAllocatorWithDefaultOptions, uintptr(unsafe.Pointer(&o.alloc))); err != nil {
		return nil, err
	}
	return o, nil
}

func (o *ort) fn(i int) uintptr {
	return *(*uintptr)(ptr(o.api + uintptr(i)*unsafe.Sizeof(uintptr(0))))
}

// call 调用返回 OrtStatus* 的函数，非空即出错。
//
// 参数里的 uintptr(unsafe.Pointer(&x)) 必须让 x 逃逸到堆上：否则 x 在栈上，
// 调用过程中栈增长会把 x 搬走，C 那边写到旧地址（表现为 “NULL input supplied”）。
// purego.SyscallN 自己有这个标记，但经过这里转一层就失效了，所以这里也要标。
//
//go:uintptrescapes
func (o *ort) call(i int, args ...uintptr) error {
	st, _, _ := purego.SyscallN(o.fn(i), args...)
	if st == 0 {
		return nil
	}
	m, _, _ := purego.SyscallN(o.fn(fnGetErrorMessage), st)
	msg := gostr(m)
	purego.SyscallN(o.fn(fnReleaseStatus), st)
	return errors.New("ONNX Runtime: " + msg)
}

func (o *ort) release(i int, h uintptr) {
	if h != 0 {
		purego.SyscallN(o.fn(i), h)
	}
}

// session 是一个模型。
type session struct {
	o       *ort
	h       uintptr
	inputs  []string
	outputs []string
}

func (o *ort) newSession(model []byte, threads int) (*session, error) {
	var opts uintptr
	if err := o.call(fnCreateSessionOptions, uintptr(unsafe.Pointer(&opts))); err != nil {
		return nil, err
	}
	defer o.release(fnReleaseSessionOptions, opts)
	if err := o.call(fnSetSessionGraphOptimizationLevel, opts, optimizeAll); err != nil {
		return nil, err
	}
	if threads > 0 {
		if err := o.call(fnSetIntraOpNumThreads, opts, uintptr(threads)); err != nil {
			return nil, err
		}
	}
	s := &session{o: o}
	err := o.call(fnCreateSessionFromArray, o.env, uintptr(unsafe.Pointer(&model[0])), uintptr(len(model)), opts, uintptr(unsafe.Pointer(&s.h)))
	runtime.KeepAlive(model)
	if err != nil {
		return nil, err
	}
	names := func(countFn, nameFn int) ([]string, error) {
		var n uintptr
		if err := o.call(countFn, s.h, uintptr(unsafe.Pointer(&n))); err != nil {
			return nil, err
		}
		out := make([]string, n)
		for i := range out {
			var p uintptr
			if err := o.call(nameFn, s.h, uintptr(i), o.alloc, uintptr(unsafe.Pointer(&p))); err != nil {
				return nil, err
			}
			out[i] = gostr(p)
			purego.SyscallN(o.fn(fnAllocatorFree), o.alloc, p)
		}
		return out, nil
	}
	if s.inputs, err = names(fnSessionGetInputCount, fnSessionGetInputName); err == nil {
		s.outputs, err = names(fnSessionGetOutputCount, fnSessionGetOutputName)
	}
	if err == nil && (len(s.inputs) != 1 || len(s.outputs) < 1) {
		err = fmt.Errorf("模型的输入输出不对：%v → %v", s.inputs, s.outputs)
	}
	if err != nil {
		s.close()
		return nil, err
	}
	return s, nil
}

func (s *session) close() {
	s.o.release(fnReleaseSession, s.h)
	s.h = 0
}

// run 用一个 float32 输入跑模型，返回第一个输出（数据复制到 Go 内存）。
func (s *session) run(data []float32, shape []int64) ([]float32, []int64, error) {
	o := s.o
	var in uintptr
	if err := o.call(fnCreateTensorWithDataAsOrtValue, o.mem,
		uintptr(unsafe.Pointer(&data[0])), uintptr(len(data)*4),
		uintptr(unsafe.Pointer(&shape[0])), uintptr(len(shape)), elemFloat,
		uintptr(unsafe.Pointer(&in))); err != nil {
		return nil, nil, err
	}
	defer o.release(fnReleaseValue, in)
	inName := cstr(s.inputs[0])
	outName := cstr(s.outputs[0])
	var out uintptr
	err := o.call(fnRun, s.h, 0,
		uintptr(unsafe.Pointer(&inName)), uintptr(unsafe.Pointer(&in)), 1,
		uintptr(unsafe.Pointer(&outName)), 1, uintptr(unsafe.Pointer(&out)))
	runtime.KeepAlive(data)
	runtime.KeepAlive(shape)
	runtime.KeepAlive(inName)
	runtime.KeepAlive(outName)
	if err != nil {
		return nil, nil, err
	}
	defer o.release(fnReleaseValue, out)
	var info uintptr
	if err := o.call(fnGetTensorTypeAndShape, out, uintptr(unsafe.Pointer(&info))); err != nil {
		return nil, nil, err
	}
	defer o.release(fnReleaseTensorTypeAndShapeInfo, info)
	var nd uintptr
	if err := o.call(fnGetDimensionsCount, info, uintptr(unsafe.Pointer(&nd))); err != nil {
		return nil, nil, err
	}
	dims := make([]int64, nd)
	if nd > 0 {
		if err := o.call(fnGetDimensions, info, uintptr(unsafe.Pointer(&dims[0])), nd); err != nil {
			return nil, nil, err
		}
	}
	n := int64(1)
	for _, d := range dims {
		n *= d
	}
	var p uintptr
	if err := o.call(fnGetTensorMutableData, out, uintptr(unsafe.Pointer(&p))); err != nil {
		return nil, nil, err
	}
	res := make([]float32, n)
	if n > 0 {
		copy(res, unsafe.Slice((*float32)(ptr(p)), n))
	}
	return res, dims, nil
}
