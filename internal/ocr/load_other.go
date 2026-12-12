//go:build !windows

package ocr

import (
	"fmt"
	"runtime"

	"github.com/ebitengine/purego"
)

var libName = map[string]string{"darwin": "libonnxruntime.dylib"}[runtime.GOOS]

func init() {
	if libName == "" {
		libName = "libonnxruntime.so"
	}
}

func apiBase(path string) (uintptr, error) {
	h, err := purego.Dlopen(path, purego.RTLD_NOW|purego.RTLD_LOCAL)
	if err != nil {
		return 0, fmt.Errorf("加载 %s 失败：%v", path, err)
	}
	sym, err := purego.Dlsym(h, "OrtGetApiBase")
	if err != nil {
		return 0, err
	}
	r, _, _ := purego.SyscallN(sym)
	return r, nil
}
