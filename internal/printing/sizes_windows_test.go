//go:build windows

package printing

import (
	"testing"
	"unsafe"
)

func TestSizes(t *testing.T) {
	var p printDlg
	var d docInfo
	var b bitmapInfoHeader
	if unsafe.Sizeof(p) != 120 || unsafe.Sizeof(d) != 40 || unsafe.Sizeof(b) != 40 {
		t.Fatal(unsafe.Sizeof(p), unsafe.Sizeof(d), unsafe.Sizeof(b))
	}
}
