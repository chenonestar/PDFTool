//go:build windows

package printing

import (
	"errors"
	"fmt"
	"runtime"
	"unsafe"

	"golang.org/x/sys/windows"
)

var (
	comdlg32 = windows.NewLazySystemDLL("comdlg32.dll")
	gdi32    = windows.NewLazySystemDLL("gdi32.dll")
	kernel32 = windows.NewLazySystemDLL("kernel32.dll")

	procPrintDlgW            = comdlg32.NewProc("PrintDlgW")
	procCommDlgExtendedError = comdlg32.NewProc("CommDlgExtendedError")
	procStartDocW            = gdi32.NewProc("StartDocW")
	procStartPage            = gdi32.NewProc("StartPage")
	procEndPage              = gdi32.NewProc("EndPage")
	procEndDoc               = gdi32.NewProc("EndDoc")
	procAbortDoc             = gdi32.NewProc("AbortDoc")
	procDeleteDC             = gdi32.NewProc("DeleteDC")
	procGetDeviceCaps        = gdi32.NewProc("GetDeviceCaps")
	procStretchDIBits        = gdi32.NewProc("StretchDIBits")
	procSetDIBitsToDevice    = gdi32.NewProc("SetDIBitsToDevice")
	procSetStretchBltMode    = gdi32.NewProc("SetStretchBltMode")
	procSetBrushOrgEx        = gdi32.NewProc("SetBrushOrgEx")
	procGlobalFree           = kernel32.NewProc("GlobalFree")
)

// PRINTDLGW（64 位下按自然对齐，大小 120 字节）
type printDlg struct {
	lStructSize         uint32
	hwndOwner           uintptr
	hDevMode            uintptr
	hDevNames           uintptr
	hDC                 uintptr
	Flags               uint32
	nFromPage           uint16
	nToPage             uint16
	nMinPage            uint16
	nMaxPage            uint16
	nCopies             uint16
	hInstance           uintptr
	lCustData           uintptr
	lpfnPrintHook       uintptr
	lpfnSetupHook       uintptr
	lpPrintTemplateName uintptr
	lpSetupTemplateName uintptr
	hPrintTemplate      uintptr
	hSetupTemplate      uintptr
}

type docInfo struct {
	cbSize       int32
	lpszDocName  *uint16
	lpszOutput   *uint16
	lpszDatatype *uint16
	fwType       uint32
}

type bitmapInfoHeader struct {
	biSize          uint32
	biWidth         int32
	biHeight        int32
	biPlanes        uint16
	biBitCount      uint16
	biCompression   uint32
	biSizeImage     uint32
	biXPelsPerMeter int32
	biYPelsPerMeter int32
	biClrUsed       uint32
	biClrImportant  uint32
}

const (
	pdPageNums                = 0x2
	pdNoSelection             = 0x4
	pdReturnDC                = 0x100
	pdUseDevModeCopiesAndColl = 0x40000
	horzRes                   = 8
	vertRes                   = 10
	logPixelsX                = 88
	logPixelsY                = 90
	rasterCaps                = 38
	rcBitBlt                  = 0x1
	rcDIBToDev                = 0x200
	rcStretchBlt              = 0x800
	rcStretchDIB              = 0x2000
	halftone                  = 4
	srcCopy                   = 0x00CC0020
	dibRGBColors              = 0
)

// job 的所有 GDI 调用都在 run() 所在的锁定线程上执行
type job struct {
	Job
	hdc   uintptr
	calls chan func()
}

func (j *job) do(f func() error) error {
	done := make(chan error, 1)
	j.calls <- func() { done <- f() }
	return <-done
}

func (j *job) run() {
	runtime.LockOSThread()
	defer runtime.UnlockOSThread()
	// 打印对话框和打印机驱动内部用到 COM，调用线程必须先初始化为单线程套间
	if err := windows.CoInitializeEx(0, windows.COINIT_APARTMENTTHREADED); err != nil {
		logf("CoInitializeEx：%v", err)
	} else {
		defer windows.CoUninitialize()
	}
	for f := range j.calls {
		f()
	}
}

func Begin(opts Options) (*Job, error) {
	j := &job{calls: make(chan func())}
	go j.run()
	var started bool
	err := j.do(func() error {
		pages := opts.Pages
		if pages < 1 {
			pages = 1
		}
		if pages > 0xFFFF {
			pages = 0xFFFF
		}
		// 不指定父窗口：父窗口属于另一个线程（界面线程），跨线程挂靠容易出问题
		pd := printDlg{
			Flags:     pdReturnDC | pdNoSelection | pdUseDevModeCopiesAndColl,
			nFromPage: 1,
			nToPage:   uint16(pages),
			nMinPage:  1,
			nMaxPage:  uint16(pages),
			nCopies:   1,
		}
		pd.lStructSize = uint32(unsafe.Sizeof(pd))
		logf("打开打印对话框（%s，%d 页）", opts.DocName, pages)
		ok, _, _ := procPrintDlgW.Call(uintptr(unsafe.Pointer(&pd)))
		logf("打印对话框返回 %d，Flags=%#x，范围 %d-%d", ok, pd.Flags, pd.nFromPage, pd.nToPage)
		if pd.hDevMode != 0 {
			procGlobalFree.Call(pd.hDevMode)
		}
		if pd.hDevNames != 0 {
			procGlobalFree.Call(pd.hDevNames)
		}
		if ok == 0 {
			if code, _, _ := procCommDlgExtendedError.Call(); code != 0 {
				return fmt.Errorf("打开打印对话框失败（错误码 %#x）", code)
			}
			return nil // 用户取消
		}
		if pd.hDC == 0 {
			return errors.New("没有得到打印机设备")
		}
		j.hdc = pd.hDC
		j.From, j.To = 1, pages
		if pd.Flags&pdPageNums != 0 {
			j.From, j.To = int(pd.nFromPage), int(pd.nToPage)
		}
		caps := func(i int) int { v, _, _ := procGetDeviceCaps.Call(j.hdc, uintptr(i)); return int(int32(v)) }
		j.DPIX, j.DPIY = caps(logPixelsX), caps(logPixelsY)
		j.PrintW, j.PrintH = caps(horzRes), caps(vertRes)
		name, _ := windows.UTF16PtrFromString(opts.DocName)
		di := docInfo{lpszDocName: name}
		di.cbSize = int32(unsafe.Sizeof(di))
		rc := caps(rasterCaps)
		logf("打印机：%d×%d DPI，可打印区域 %d×%d，RASTERCAPS=%#x（StretchDIB=%v DIBToDev=%v StretchBlt=%v BitBlt=%v）",
			j.DPIX, j.DPIY, j.PrintW, j.PrintH, rc, rc&rcStretchDIB != 0, rc&rcDIBToDev != 0, rc&rcStretchBlt != 0, rc&rcBitBlt != 0)
		if r, _, _ := procStartDocW.Call(j.hdc, uintptr(unsafe.Pointer(&di))); int32(r) <= 0 {
			procDeleteDC.Call(j.hdc)
			return errors.New("打印机无法开始打印任务")
		}
		procSetStretchBltMode.Call(j.hdc, halftone)
		procSetBrushOrgEx.Call(j.hdc, 0, 0, 0)
		started = true
		return nil
	})
	if err != nil || !started {
		close(j.calls)
		return nil, err
	}
	mu.Lock()
	j.ID = newID()
	jobs[j.ID] = j
	mu.Unlock()
	return &j.Job, nil
}

// page 输出一页；px 是 BGRA 像素，dw×dh 是在纸上的大小（打印机像素）
func (j *job) page(px []byte, w, h, dw, dh int) error {
	return j.do(func() error {
		if r, _, e := procStartPage.Call(j.hdc); int32(r) <= 0 {
			return fmt.Errorf("打印机无法开始新的一页（%v）", e)
		}
		x := max((j.PrintW-dw)/2, 0)
		y := max((j.PrintH-dh)/2, 0)
		err := j.stretchBands(px, w, h, x, y, dw, dh)
		if err != nil {
			logf("任务 %s：StretchDIBits 失败（%v），改用 SetDIBitsToDevice", j.ID, err)
			err = j.setBitsBands(px, w, h, x, y, dw, dh)
		}
		if r, _, e := procEndPage.Call(j.hdc); int32(r) <= 0 && err == nil {
			err = fmt.Errorf("打印机无法结束这一页（%v）", e)
		}
		if err == nil {
			logf("任务 %s：一页输出完成", j.ID)
		}
		return err
	})
}

// gdiError：StretchDIBits / SetDIBitsToDevice 返回 GDI_ERROR(-1) 表示明确失败。
// 返回 0 时打印机驱动（例如记录到 EMF 的打印队列）有可能其实已经输出了，所以只记日志、继续输出，
// 由打印结果判断。
func gdiError(r uintptr) bool { return int32(r) == -1 }

// 方式一：24 位自下而上 DIB，分条缩放输出（大多数驱动支持）
func (j *job) stretchBands(px []byte, w, h, x, y, dw, dh int) error {
	zero := 0
	bands := splitBands(h, dh, 256)
	for i, b := range bands {
		bits := bandDIB(px, w, b.r0, b.r1)
		bi := bitmapInfoHeader{biWidth: int32(w), biHeight: int32(b.r1 - b.r0), biPlanes: 1, biBitCount: 24}
		bi.biSize = uint32(unsafe.Sizeof(bi))
		r, _, e := procStretchDIBits.Call(j.hdc, uintptr(x), uintptr(y+b.d0), uintptr(dw), uintptr(b.d1-b.d0),
			0, 0, uintptr(w), uintptr(b.r1-b.r0), uintptr(unsafe.Pointer(&bits[0])), uintptr(unsafe.Pointer(&bi)), dibRGBColors, srcCopy)
		runtime.KeepAlive(bits)
		if gdiError(r) {
			return fmt.Errorf("第 %d 条返回 GDI_ERROR（%v）", i+1, e)
		}
		if int32(r) == 0 {
			zero++
		}
	}
	if zero > 0 {
		logf("任务 %s：StretchDIBits 有 %d / %d 条返回 0（继续输出，请检查打印结果）", j.ID, zero, len(bands))
	}
	return nil
}

// 方式二：先在程序里缩放到打印机像素，再分条原样输出（StretchDIBits 明确失败时用）
func (j *job) setBitsBands(px []byte, w, h, x, y, dw, dh int) error {
	zero := 0
	n := 0
	for d0 := 0; d0 < dh; d0 += 128 {
		d1 := min(d0+128, dh)
		bits := scaledBandDIB(px, w, h, dw, dh, d0, d1)
		bi := bitmapInfoHeader{biWidth: int32(dw), biHeight: int32(d1 - d0), biPlanes: 1, biBitCount: 24}
		bi.biSize = uint32(unsafe.Sizeof(bi))
		r, _, e := procSetDIBitsToDevice.Call(j.hdc, uintptr(x), uintptr(y+d0), uintptr(dw), uintptr(d1-d0),
			0, 0, 0, uintptr(d1-d0), uintptr(unsafe.Pointer(&bits[0])), uintptr(unsafe.Pointer(&bi)), dibRGBColors)
		runtime.KeepAlive(bits)
		n++
		if gdiError(r) {
			return fmt.Errorf("向打印机输出页面失败：SetDIBitsToDevice 在第 %d 行返回 GDI_ERROR（%v）", d0, e)
		}
		if int32(r) == 0 {
			zero++
		}
	}
	if zero > 0 {
		logf("任务 %s：SetDIBitsToDevice 有 %d / %d 条返回 0（继续输出，请检查打印结果）", j.ID, zero, n)
	}
	return nil
}

// End 结束打印任务；abort 为 true 时取消（已送出的页可能仍会打印）。
func End(id string, abort bool) error {
	j, err := getJob(id)
	if err != nil {
		return err
	}
	mu.Lock()
	delete(jobs, id)
	mu.Unlock()
	logf("任务 %s：结束（取消=%v）", id, abort)
	err = j.do(func() error {
		defer procDeleteDC.Call(j.hdc)
		if abort {
			procAbortDoc.Call(j.hdc)
			return nil
		}
		if r, _, _ := procEndDoc.Call(j.hdc); int32(r) <= 0 {
			return errors.New("打印任务没有正常结束")
		}
		return nil
	})
	close(j.calls)
	return err
}
