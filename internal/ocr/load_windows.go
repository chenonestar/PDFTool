package ocr

import (
	"errors"
	"fmt"
	"path/filepath"
	"syscall"
	"unsafe"
)

const libName = "onnxruntime.dll"

const loadWithAlteredSearchPath = 0x8

var loadLibraryEx = syscall.NewLazyDLL("kernel32.dll").NewProc("LoadLibraryExW")

func loadLib(path string) (uintptr, error) {
	p, err := syscall.UTF16PtrFromString(path)
	if err != nil {
		return 0, err
	}
	h, _, e := loadLibraryEx.Call(uintptr(unsafe.Pointer(p)), 0, loadWithAlteredSearchPath)
	if h == 0 {
		return 0, e
	}
	return h, nil
}

// Preload 程序启动时先把 ocr/ 里自带的 VC++ 运行库和 onnxruntime.dll 载入进程。
//
// onnxruntime.dll 要求较新的 VC++ 运行库。进程里已经载入了同名的旧版运行库时（打开文件对话框、
// 调用 Word / WPS 转换时，系统组件可能从 System32 载入旧版 msvcp140.dll），再加载
// onnxruntime.dll 会用那个旧版，报"DLL 初始化例程失败"。启动时先载入新版，之后谁要用都用这一份。
// 失败不要紧：真正识别时还会再加载并报告原因。
func Preload(dir string) {
	for _, n := range []string{"vcruntime140.dll", "vcruntime140_1.dll", "msvcp140.dll", "msvcp140_1.dll", libName} {
		_, _ = loadLib(filepath.Join(dir, n))
	}
}

// apiBase 加载 DLL 并返回 OrtGetApiBase()。
// 用完整路径 + LOAD_WITH_ALTERED_SEARCH_PATH，依赖的 VC 运行库也先从 ocr/ 里找，
// 不会误用 System32 里 Windows 自带的同名 onnxruntime.dll。
func apiBase(path string) (uintptr, error) {
	h, err := loadLib(path)
	if err != nil {
		const errDLLInitFailed = syscall.Errno(1114)
		if errors.Is(err, errDLLInitFailed) {
			return 0, fmt.Errorf("加载 %s 失败：%v（可能和系统里旧版的 VC++ 运行库冲突，请重新启动 PDFTool 再试；仍不行请安装最新的 Microsoft Visual C++ 可再发行组件包 x64）", path, err)
		}
		return 0, fmt.Errorf("加载 %s 失败：%v", path, err)
	}
	proc, err := syscall.GetProcAddress(syscall.Handle(h), "OrtGetApiBase")
	if err != nil {
		return 0, fmt.Errorf("%s 里没有 OrtGetApiBase：%v", path, err)
	}
	r, _, _ := syscall.SyscallN(proc)
	return r, nil
}
