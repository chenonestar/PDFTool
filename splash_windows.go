//go:build windows

package main

import (
	"runtime"
	"sync"
	"syscall"
	"time"
	"unsafe"

	"golang.org/x/sys/windows"
)

// 启动提示窗口。刚开机后第一次启动，或者换了新文件夹后第一次启动时，WebView2 自己要准备好几秒，
// 这期间主窗口显示不出来，看起来像没有点到。超过 splashDelay 还没好，就先显示这个小窗口；平时启动不到 1 秒，不会出现。
// 用纯 Win32 画，不依赖 WebView2；不抢焦点，不留在任务栏，主窗口出来时关掉。

const (
	splashDelay = 1200 * time.Millisecond // 从双击（进程创建）算起
	splashClass = "PDFToolSplash"
	splashW     = 340 // 96 DPI 下的大小
	splashH     = 118
)

var (
	user32 = windows.NewLazySystemDLL("user32.dll")
	gdi32  = windows.NewLazySystemDLL("gdi32.dll")

	pRegisterClassExW = user32.NewProc("RegisterClassExW")
	pCreateWindowExW  = user32.NewProc("CreateWindowExW")
	pDefWindowProcW   = user32.NewProc("DefWindowProcW")
	pDestroyWindow    = user32.NewProc("DestroyWindow")
	pPostQuitMessage  = user32.NewProc("PostQuitMessage")
	pPostMessageW     = user32.NewProc("PostMessageW")
	pGetMessageW      = user32.NewProc("GetMessageW")
	pDispatchMessageW = user32.NewProc("DispatchMessageW")
	pSetWindowPos     = user32.NewProc("SetWindowPos")
	pSetTimer         = user32.NewProc("SetTimer")
	pInvalidateRect   = user32.NewProc("InvalidateRect")
	pBeginPaint       = user32.NewProc("BeginPaint")
	pEndPaint         = user32.NewProc("EndPaint")
	pFillRect         = user32.NewProc("FillRect")
	pDrawTextW        = user32.NewProc("DrawTextW")
	pLoadCursorW      = user32.NewProc("LoadCursorW")
	pGetCursorPos     = user32.NewProc("GetCursorPos")
	pMonitorFromPoint = user32.NewProc("MonitorFromPoint")
	pGetMonitorInfoW  = user32.NewProc("GetMonitorInfoW")
	pGetDpiForWindow  = user32.NewProc("GetDpiForWindow")
	pCreateSolidBrush = gdi32.NewProc("CreateSolidBrush")
	pCreateFontW      = gdi32.NewProc("CreateFontW")
	pSelectObject     = gdi32.NewProc("SelectObject")
	pDeleteObject     = gdi32.NewProc("DeleteObject")
	pSetTextColor     = gdi32.NewProc("SetTextColor")
	pSetBkMode        = gdi32.NewProc("SetBkMode")
)

type winRect struct{ left, top, right, bottom int32 }

type wndClassEx struct {
	size, style                        uint32
	wndProc                            uintptr
	clsExtra, wndExtra                 int32
	instance, icon, cursor, background uintptr
	menuName, className                *uint16
	iconSm                             uintptr
}

type paintStruct struct {
	hdc         uintptr
	erase       int32
	paint       winRect
	restore     int32
	incUpdate   int32
	rgbReserved [32]byte
}

type monitorInfo struct {
	size          uint32
	monitor, work winRect
	flags         uint32
}

type winMsg struct {
	hwnd           uintptr
	message        uint32
	wParam, lParam uintptr
	time           uint32
	x, y           int32
	private        uint32
}

type splash struct {
	mu     sync.Mutex
	hwnd   uintptr
	closed bool
	quit   chan struct{}
}

// newSplash 安排在启动超过 splashDelay 时显示提示窗口。start 是进程创建时间。
func newSplash(start time.Time) *splash {
	s := &splash{quit: make(chan struct{})}
	go func() {
		select {
		case <-s.quit:
		case <-time.After(splashDelay - time.Since(start)):
			s.run()
		}
	}()
	return s
}

// Close 关掉提示窗口（还没显示出来的就不再显示）。可以重复调用。
func (s *splash) Close() {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.closed {
		return
	}
	s.closed = true
	close(s.quit)
	if s.hwnd != 0 {
		pPostMessageW.Call(s.hwnd, 0x0010, 0, 0) // WM_CLOSE：窗口只能由创建它的线程销毁
	}
}

// run 创建窗口并处理它的消息，直到关闭。
func (s *splash) run() {
	runtime.LockOSThread()
	defer runtime.UnlockOSThread()

	began := time.Now()
	dpi := int32(96)
	px := func(v int32) int32 { return v * dpi / 96 }
	bar := func() winRect { return winRect{px(24), px(92), px(splashW - 24), px(95)} }

	proc := syscall.NewCallback(func(hwnd uintptr, msg uint32, wParam, lParam uintptr) uintptr {
		switch msg {
		case 0x000F: // WM_PAINT
			var ps paintStruct
			hdc, _, _ := pBeginPaint.Call(hwnd, uintptr(unsafe.Pointer(&ps)))
			drawSplash(hdc, px, bar(), time.Since(began))
			pEndPaint.Call(hwnd, uintptr(unsafe.Pointer(&ps)))
			return 0
		case 0x0014: // WM_ERASEBKGND：WM_PAINT 里会画满，免得闪
			return 1
		case 0x0113: // WM_TIMER
			b := bar()
			pInvalidateRect.Call(hwnd, uintptr(unsafe.Pointer(&b)), 0)
			return 0
		case 0x0021: // WM_MOUSEACTIVATE：点它也不抢焦点
			return 3 // MA_NOACTIVATE
		case 0x0002: // WM_DESTROY
			pPostQuitMessage.Call(0)
			return 0
		}
		r, _, _ := pDefWindowProcW.Call(hwnd, uintptr(msg), wParam, lParam)
		return r
	})

	var inst windows.Handle
	_ = windows.GetModuleHandleEx(0, nil, &inst)
	class, _ := windows.UTF16PtrFromString(splashClass)
	title, _ := windows.UTF16PtrFromString("PDFTool 正在启动")
	cursor, _, _ := pLoadCursorW.Call(0, 32650) // IDC_APPSTARTING
	wc := wndClassEx{style: 0x00020000 /* CS_DROPSHADOW */, wndProc: proc, instance: uintptr(inst), cursor: cursor, className: class}
	wc.size = uint32(unsafe.Sizeof(wc))
	if r, _, _ := pRegisterClassExW.Call(uintptr(unsafe.Pointer(&wc))); r == 0 {
		return
	}

	// 放在鼠标所在的显示器中间，和这个显示器的缩放一致
	var pt struct{ x, y int32 }
	pGetCursorPos.Call(uintptr(unsafe.Pointer(&pt)))
	mon, _, _ := pMonitorFromPoint.Call(uintptr(uint32(pt.x))|uintptr(uint32(pt.y))<<32, 1) // MONITOR_DEFAULTTOPRIMARY
	mi := monitorInfo{}
	mi.size = uint32(unsafe.Sizeof(mi))
	pGetMonitorInfoW.Call(mon, uintptr(unsafe.Pointer(&mi)))

	const popup, noActivateTool = 0x80000000, 0x08000000 | 0x00000080 // WS_POPUP；WS_EX_NOACTIVATE | WS_EX_TOOLWINDOW
	hwnd, _, _ := pCreateWindowExW.Call(noActivateTool, uintptr(unsafe.Pointer(class)), uintptr(unsafe.Pointer(title)), popup,
		uintptr(mi.work.left), uintptr(mi.work.top), splashW, splashH, 0, 0, uintptr(inst), 0)
	if hwnd == 0 {
		return
	}
	if d, _, _ := pGetDpiForWindow.Call(hwnd); d != 0 {
		dpi = int32(d)
	}
	w, h := px(splashW), px(splashH)
	x, y := (mi.work.left+mi.work.right-w)/2, (mi.work.top+mi.work.bottom-h)/2

	s.mu.Lock()
	if s.closed {
		s.mu.Unlock()
		pDestroyWindow.Call(hwnd)
		return
	}
	s.hwnd = hwnd
	s.mu.Unlock()

	// 先置顶再取消：显示在最前面，但不会一直挡住后面打开的窗口。
	// 不用 ShowWindow：进程第一次调用它时会用掉快捷方式里“最大化”等设置，那是留给主窗口的
	const show, noActivate, noMoveSize = 0x0040, 0x0010, 0x0001 | 0x0002
	pSetWindowPos.Call(hwnd, ^uintptr(0), uintptr(x), uintptr(y), uintptr(w), uintptr(h), show|noActivate) // HWND_TOPMOST
	pSetWindowPos.Call(hwnd, ^uintptr(1), 0, 0, 0, 0, noActivate|noMoveSize)                               // HWND_NOTOPMOST
	pSetTimer.Call(hwnd, 1, 30, 0)

	var m winMsg
	for {
		r, _, _ := pGetMessageW.Call(uintptr(unsafe.Pointer(&m)), 0, 0, 0)
		if int32(r) <= 0 {
			break
		}
		pDispatchMessageW.Call(uintptr(unsafe.Pointer(&m)))
	}
	s.mu.Lock()
	s.hwnd = 0
	s.mu.Unlock()
}

// drawSplash 画提示窗口的内容。颜色是 0xBBGGRR。
func drawSplash(hdc uintptr, px func(int32) int32, bar winRect, elapsed time.Duration) {
	fill := func(r winRect, color uintptr) {
		if r.right <= r.left {
			return
		}
		b, _, _ := pCreateSolidBrush.Call(color)
		pFillRect.Call(hdc, uintptr(unsafe.Pointer(&r)), b)
		pDeleteObject.Call(b)
	}
	text := func(s string, r winRect, size, weight int32, color uintptr) {
		face, _ := windows.UTF16PtrFromString("Microsoft YaHei UI")
		f, _, _ := pCreateFontW.Call(uintptr(-px(size)), 0, 0, 0, uintptr(weight), 0, 0, 0, 1 /* DEFAULT_CHARSET */, 0, 0, 5 /* CLEARTYPE */, 0, uintptr(unsafe.Pointer(face)))
		old, _, _ := pSelectObject.Call(hdc, f)
		pSetTextColor.Call(hdc, color)
		pSetBkMode.Call(hdc, 1) // TRANSPARENT
		t, _ := windows.UTF16FromString(s)
		pDrawTextW.Call(hdc, uintptr(unsafe.Pointer(&t[0])), uintptr(len(t)-1), uintptr(unsafe.Pointer(&r)), 0x20|0x4|0x800) // 单行、垂直居中、不解释 &
		pSelectObject.Call(hdc, old)
		pDeleteObject.Call(f)
	}
	w, h := px(splashW), px(splashH)
	fill(winRect{0, 0, w, h}, 0xC8C2BE) // 1 像素边框
	fill(winRect{1, 1, w - 1, h - 1}, 0xFFFFFF)
	text("PDFTool", winRect{px(24), px(14), w - px(24), px(44)}, 20, 700, 0x2B39C0)
	text("正在启动，第一次打开要多等几秒…", winRect{px(24), px(50), w - px(24), px(76)}, 14, 400, 0x6B5F5B)

	// 来回移动的进度条，表示程序在运行
	fill(bar, 0xF0ECE8)
	seg := (bar.right - bar.left) / 4
	const period = 1600
	t := int32(elapsed.Milliseconds() % period)
	if t > period/2 {
		t = period - t
	}
	left := bar.left + (bar.right-bar.left-seg)*t/(period/2)
	fill(winRect{left, bar.top, left + seg, bar.bottom}, 0xEB6F1F)
}
