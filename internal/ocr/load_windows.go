package ocr

import (
	"fmt"
	"syscall"
	"unsafe"
)

const libName = "onnxruntime.dll"

// apiBase 加载 DLL 并返回 OrtGetApiBase()。
// 用完整路径 + LOAD_WITH_ALTERED_SEARCH_PATH，依赖的 VC 运行库也先从 ocr/ 里找，
// 不会误用 System32 里 Windows 自带的同名 onnxruntime.dll。
func apiBase(path string) (uintptr, error) {
	p, err := syscall.UTF16PtrFromString(path)
	if err != nil {
		return 0, err
	}
	const loadWithAlteredSearchPath = 0x8
	k32 := syscall.NewLazyDLL("kernel32.dll")
	h, _, e := k32.NewProc("LoadLibraryExW").Call(uintptr(unsafe.Pointer(p)), 0, loadWithAlteredSearchPath)
	if h == 0 {
		return 0, fmt.Errorf("加载 %s 失败：%v", path, e)
	}
	proc, err := syscall.GetProcAddress(syscall.Handle(h), "OrtGetApiBase")
	if err != nil {
		return 0, fmt.Errorf("%s 里没有 OrtGetApiBase：%v", path, err)
	}
	r, _, _ := syscall.SyscallN(proc)
	return r, nil
}
