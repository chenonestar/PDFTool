//go:build windows

package office

import (
	"errors"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strconv"
	"strings"
	"sync"
	"syscall"
	"time"
	"unsafe"

	ole "github.com/go-ole/go-ole"
	"github.com/go-ole/go-ole/oleutil"
	"golang.org/x/sys/windows"
	"golang.org/x/sys/windows/registry"
)

// ---------- 检测 ----------

// 各类别的 ProgID：Microsoft Office 和 WPS（WPS 选了"兼容 Microsoft Office"时，Word.Application 也会指向 WPS）
var msProgs = map[Kind]string{Word: "Word.Application", Excel: "Excel.Application", PPT: "PowerPoint.Application"}
var wpsProgs = map[Kind]string{Word: "KWps.Application", Excel: "KET.Application", PPT: "KWPP.Application"}

// serverExe 找 ProgID 对应的程序路径（注册表里 CLSID 的 LocalServer32），找不到或文件不存在时返回 ""
func serverExe(prog string) string {
	k, err := registry.OpenKey(registry.CLASSES_ROOT, prog+`\CLSID`, registry.QUERY_VALUE)
	if err != nil {
		return ""
	}
	clsid, _, err := k.GetStringValue("")
	k.Close()
	if err != nil || clsid == "" {
		return ""
	}
	for _, base := range []string{`CLSID\`, `WOW6432Node\CLSID\`} {
		k, err := registry.OpenKey(registry.CLASSES_ROOT, base+clsid+`\LocalServer32`, registry.QUERY_VALUE)
		if err != nil {
			continue
		}
		v, _, err := k.GetStringValue("")
		k.Close()
		if err != nil {
			continue
		}
		if p := exeOf(v); p != "" {
			if _, err := os.Stat(p); err == nil {
				return p
			}
		}
	}
	return ""
}

// exeOf 从 "C:\...\WINWORD.EXE" /Automation 这样的命令行里取出程序路径
func exeOf(cmd string) string {
	cmd = strings.TrimSpace(cmd)
	if strings.HasPrefix(cmd, `"`) {
		if i := strings.Index(cmd[1:], `"`); i >= 0 {
			return cmd[1 : i+1]
		}
		return ""
	}
	if i := strings.Index(strings.ToLower(cmd), ".exe"); i >= 0 {
		return cmd[:i+4]
	}
	return cmd
}

func isWPS(exe string) bool {
	switch strings.ToLower(filepath.Base(exe)) {
	case "wps.exe", "et.exe", "wpp.exe", "wpsoffice.exe", "ksolaunch.exe":
		return true
	}
	return strings.Contains(strings.ToLower(exe), "kingsoft")
}

func detectCOM() []Engine {
	ms := Engine{ID: "msoffice", Name: "Microsoft Office", Paths: map[Kind]string{}, progs: map[Kind]string{}}
	wps := Engine{ID: "wps", Name: "WPS Office", Paths: map[Kind]string{}, progs: map[Kind]string{}}
	add := func(e *Engine, k Kind, prog, exe string) {
		if _, ok := e.progs[k]; ok {
			return
		}
		e.progs[k] = prog
		e.Paths[k] = exe
		e.Kinds = append(e.Kinds, k)
	}
	for _, k := range []Kind{Word, Excel, PPT} {
		if exe := serverExe(wpsProgs[k]); exe != "" {
			add(&wps, k, wpsProgs[k], exe)
		}
		if exe := serverExe(msProgs[k]); exe != "" {
			if isWPS(exe) {
				add(&wps, k, msProgs[k], exe)
			} else {
				add(&ms, k, msProgs[k], exe)
				if k == Word {
					ms.PDFToWord = true // 版本在转换时检查（2013 以前的打不开 PDF）
				}
			}
		}
	}
	var out []Engine
	for _, e := range []Engine{ms, wps} {
		if len(e.Kinds) > 0 {
			out = append(out, e)
		}
	}
	return out
}

func findSoffice() string {
	for _, root := range []registry.Key{registry.LOCAL_MACHINE, registry.CURRENT_USER} {
		for _, path := range []string{`SOFTWARE\LibreOffice\UNO\InstallPath`, `SOFTWARE\WOW6432Node\LibreOffice\UNO\InstallPath`} {
			k, err := registry.OpenKey(root, path, registry.QUERY_VALUE)
			if err != nil {
				continue
			}
			dir, _, err := k.GetStringValue("")
			k.Close()
			if err != nil {
				continue
			}
			p := filepath.Join(dir, "soffice.exe")
			if _, err := os.Stat(p); err == nil {
				return p
			}
		}
	}
	for _, env := range []string{"ProgramFiles", "ProgramFiles(x86)"} {
		p := filepath.Join(os.Getenv(env), "LibreOffice", "program", "soffice.exe")
		if _, err := os.Stat(p); err == nil {
			return p
		}
	}
	return ""
}

func hideWindow(cmd *exec.Cmd) {
	cmd.SysProcAttr = &syscall.SysProcAttr{HideWindow: true, CreationFlags: windows.CREATE_NO_WINDOW}
}

// ---------- COM 线程 ----------

// Office 的 COM 对象要在同一个单线程套间（STA）里调用，所以开一个专门的线程排队处理。
// 程序实例转换完先留着（连续转多个文件时不用每次重新启动 Word），空闲 1 分钟后退出。
const idleQuit = time.Minute

// 一个文件最多等多久：超时多半是 Office 弹出了对话框（例如修复文件、宏提示）
const jobTimeout = 3 * time.Minute

// PDF 转 Word 慢得多（Word 要重新排版），多等一会儿
const pdfJobTimeout = 10 * time.Minute

type comJob struct {
	prog string
	exe  string // 程序文件名（例如 WINWORD.EXE），用来找到我们启动的进程
	kind Kind
	src  string
	dst  string
	pdf  bool // PDF 转 Word（否则是 Office 文件转 PDF）
	done chan error
}

type comWorker struct {
	jobs chan comJob
	quit chan chan struct{}
	mu   sync.Mutex
	pids []uint32 // 正在转换的文件用的程序进程（我们启动的才有）
}

var (
	workerMu sync.Mutex
	worker   *comWorker
)

func getWorker() *comWorker {
	workerMu.Lock()
	defer workerMu.Unlock()
	if worker == nil {
		worker = &comWorker{jobs: make(chan comJob), quit: make(chan chan struct{})}
		go worker.loop()
	}
	return worker
}

func convertCOM(e Engine, kind Kind, src, dst string) error {
	return runJob(e, kind, src, dst, false)
}

func pdfToWordCOM(e Engine, src, dst string) error {
	return runJob(e, Word, src, dst, true)
}

func runJob(e Engine, kind Kind, src, dst string, pdf bool) error {
	prog := e.progs[kind]
	if prog == "" {
		return fmt.Errorf("%s 不能转换这类文件", e.Name)
	}
	w := getWorker()
	j := comJob{prog: prog, exe: filepath.Base(e.Paths[kind]), kind: kind, src: src, dst: dst, pdf: pdf, done: make(chan error, 1)}
	limit := jobTimeout
	if pdf {
		limit = pdfJobTimeout
	}
	timer := time.NewTimer(limit)
	defer timer.Stop()
	// 转换过程中 Office 弹出的提示框（例如 Word 打开 PDF 时的"将转换为可编辑的 Word 文档"）
	// 会被我们的窗口挡住：盯着它，一出现就提到最上层，让用户看到并确认
	stop := watchDialogs(j.exe, fmt.Sprintf("%s（%s，%s）", filepath.Base(src), e.Name, j.exe))
	defer stop()
	select {
	case w.jobs <- j:
	case <-timer.C:
		return errors.New("前一个文件还没转换完")
	}
	select {
	case err := <-j.done:
		if err != nil {
			logLine("出错：" + err.Error())
		}
		return err
	case <-timer.C:
		logLine("超时")
		// 这个线程卡住了：丢掉它，后面的文件用新线程；我们启动的程序在后台看不见，直接结束掉
		workerMu.Lock()
		if worker == w {
			worker = nil
		}
		workerMu.Unlock()
		w.mu.Lock()
		pids := w.pids
		w.mu.Unlock()
		for _, pid := range pids {
			killProcess(pid)
		}
		return fmt.Errorf("转换超时（%d 分钟），已结束卡住的 %s。文件可能已损坏，或者需要在 %s 里手动处理（例如修复文件、启用编辑）", int(limit.Minutes()), e.Name, e.Name)
	}
}

// Shutdown 退出我们在后台启动的 Office / WPS（程序关闭时调用）
func shutdownCOM() {
	workerMu.Lock()
	w := worker
	worker = nil
	workerMu.Unlock()
	if w == nil {
		return
	}
	done := make(chan struct{})
	select {
	case w.quit <- done:
		select {
		case <-done:
		case <-time.After(5 * time.Second):
		}
	case <-time.After(time.Second):
		// 线程正忙（可能卡住了）：直接结束我们启动的进程
		w.mu.Lock()
		pids := w.pids
		w.mu.Unlock()
		for _, pid := range pids {
			killProcess(pid)
		}
	}
}

var (
	user32                   = windows.NewLazySystemDLL("user32.dll")
	procEnumWindows          = user32.NewProc("EnumWindows")
	procGetClassName         = user32.NewProc("GetClassNameW")
	procGetWindowText        = user32.NewProc("GetWindowTextW")
	procGetWindowRect        = user32.NewProc("GetWindowRect")
	procIsWindowVisible      = user32.NewProc("IsWindowVisible")
	procSetWindowPos         = user32.NewProc("SetWindowPos")
	procSetForegroundWindow  = user32.NewProc("SetForegroundWindow")
	procBringWindowToTop     = user32.NewProc("BringWindowToTop")
	procAllowSetForeground   = user32.NewProc("AllowSetForegroundWindow")
	procGetWindowThreadProcs = user32.NewProc("GetWindowThreadProcessId")
)

// 各程序放文档的主窗口（用户自己开着的文档不去动它）
var frameClasses = map[string]bool{"OpusApp": true, "XLMAIN": true, "PPTFrameClass": true, "PP12FrameClass": true, "PPTFrameClassBeta": true}

var officeExes = map[string]bool{"winword.exe": true, "excel.exe": true, "powerpnt.exe": true, "wps.exe": true, "et.exe": true, "wpp.exe": true, "wpsoffice.exe": true}

// officeTitle 标题像 Office / WPS 的提示框（"Microsoft Word" 等）
func officeTitle(t string) bool {
	for _, k := range []string{"Microsoft Word", "Microsoft Excel", "Microsoft PowerPoint", "Microsoft Office", "WPS"} {
		if strings.Contains(t, k) {
			return true
		}
	}
	return false
}

// watchDialogs 转换期间每隔一会儿看一次新出现的窗口：Office / WPS 弹出的提示框、对话框
// （属于 exe 等 Office 进程、或者标题是"Microsoft Word"之类）放到所有窗口最上层并激活。
// 期间新出现的窗口都记到 data/office.log（看不到提示框时用来排查）。返回的函数停止查找
func watchDialogs(exe, what string) func() {
	done := make(chan struct{})
	finished := make(chan struct{})
	self := windows.GetCurrentProcessId()
	logLine("开始转换：" + what)
	seen := map[uintptr]bool{}
	for _, w := range topWindows() {
		seen[w.h] = true // 转换前就有的窗口
	}
	go func() {
		defer close(finished)
		allowed := map[uint32]bool{}
		t := time.NewTicker(250 * time.Millisecond)
		defer t.Stop()
		for {
			select {
			case <-done:
				return
			case <-t.C:
			}
			var procs map[uint32]string
			for _, w := range topWindows() {
				if seen[w.h] || w.pid == self {
					continue
				}
				seen[w.h] = true
				if procs == nil {
					procs = processNames()
				}
				name := procs[w.pid]
				prompt := !frameClasses[w.class] && w.w >= 80 && w.h2 >= 40 &&
					(officeExes[name] || strings.EqualFold(name, exe) || officeTitle(w.title))
				res := ""
				if prompt {
					if !allowed[w.pid] {
						// 允许 Office 自己把提示框放到前台
						procAllowSetForeground.Call(uintptr(w.pid))
						allowed[w.pid] = true
					}
					const hwndTopmost = ^uintptr(0) // (HWND)-1
					const swpNoSize, swpNoMove, swpShowWindow = 0x1, 0x2, 0x40
					r, _, _ := procSetWindowPos.Call(w.h, hwndTopmost, 0, 0, 0, 0, swpNoSize|swpNoMove|swpShowWindow)
					procBringWindowToTop.Call(w.h)
					fg, _, _ := procSetForegroundWindow.Call(w.h)
					res = fmt.Sprintf(" → 提到最上层（置顶=%v 前台=%v）", r != 0, fg != 0)
				}
				logLine(fmt.Sprintf("新窗口：%s pid=%d class=%q title=%q size=%dx%d%s", name, w.pid, w.class, w.title, w.w, w.h2, res))
			}
		}
	}()
	return func() {
		close(done)
		<-finished
		logLine("转换结束")
	}
}

type topWindow struct {
	h     uintptr
	pid   uint32
	class string
	title string
	w, h2 int32
}

// topWindows 当前显示着的顶层窗口
func topWindows() []topWindow {
	enumMu.Lock()
	defer enumMu.Unlock()
	enumOut = nil
	procEnumWindows.Call(enumCallback, 0)
	out := enumOut
	enumOut = nil
	return out
}

// EnumWindows 的回调只建一次（Go 能建的回调数量有限，不能每次查找都新建）
var (
	enumMu       sync.Mutex
	enumOut      []topWindow
	enumCallback = windows.NewCallback(func(h uintptr, _ uintptr) uintptr {
		if v, _, _ := procIsWindowVisible.Call(h); v == 0 {
			return 1
		}
		var pid uint32
		procGetWindowThreadProcs.Call(h, uintptr(unsafe.Pointer(&pid)))
		var buf [256]uint16
		n, _, _ := procGetClassName.Call(h, uintptr(unsafe.Pointer(&buf[0])), uintptr(len(buf)))
		cls := windows.UTF16ToString(buf[:n])
		var rc [4]int32
		procGetWindowRect.Call(h, uintptr(unsafe.Pointer(&rc[0])))
		n, _, _ = procGetWindowText.Call(h, uintptr(unsafe.Pointer(&buf[0])), uintptr(len(buf)))
		enumOut = append(enumOut, topWindow{h: h, pid: pid, class: cls, title: windows.UTF16ToString(buf[:n]), w: rc[2] - rc[0], h2: rc[3] - rc[1]})
		return 1
	})
)

// processNames 进程号 → 程序文件名（小写）
func processNames() map[uint32]string {
	out := map[uint32]string{}
	snap, err := windows.CreateToolhelp32Snapshot(windows.TH32CS_SNAPPROCESS, 0)
	if err != nil {
		return out
	}
	defer windows.CloseHandle(snap)
	var pe windows.ProcessEntry32
	pe.Size = uint32(unsafe.Sizeof(pe))
	for err = windows.Process32First(snap, &pe); err == nil; err = windows.Process32Next(snap, &pe) {
		out[pe.ProcessID] = strings.ToLower(windows.UTF16ToString(pe.ExeFile[:]))
	}
	return out
}

// logLine 往 data/office.log 记一行（超过 256 KB 时重新开始）
func logLine(msg string) {
	if LogDir == "" {
		return
	}
	p := filepath.Join(LogDir, "office.log")
	if st, err := os.Stat(p); err == nil && st.Size() > 256<<10 {
		_ = os.Remove(p)
	}
	f, err := os.OpenFile(p, os.O_CREATE|os.O_APPEND|os.O_WRONLY, 0o644)
	if err != nil {
		return
	}
	defer f.Close()
	fmt.Fprintf(f, "%s %s\r\n", time.Now().Format("2006-01-02 15:04:05"), msg)
}

// processIDs 列出某个程序（按文件名）正在运行的进程
func processIDs(exe string) map[uint32]bool {
	out := map[uint32]bool{}
	if exe == "" || exe == "." {
		return out
	}
	snap, err := windows.CreateToolhelp32Snapshot(windows.TH32CS_SNAPPROCESS, 0)
	if err != nil {
		return out
	}
	defer windows.CloseHandle(snap)
	var pe windows.ProcessEntry32
	pe.Size = uint32(unsafe.Sizeof(pe))
	for err = windows.Process32First(snap, &pe); err == nil; err = windows.Process32Next(snap, &pe) {
		if strings.EqualFold(windows.UTF16ToString(pe.ExeFile[:]), exe) {
			out[pe.ProcessID] = true
		}
	}
	return out
}

func killProcess(pid uint32) {
	h, err := windows.OpenProcess(windows.PROCESS_TERMINATE, false, pid)
	if err != nil {
		return
	}
	_ = windows.TerminateProcess(h, 1)
	windows.CloseHandle(h)
}

type comApp struct {
	disp *ole.IDispatch
	own  bool     // 是我们启动的（用完要退出）；用户自己开着的不退出
	pids []uint32 // 我们启动的进程
}

func (w *comWorker) loop() {
	runtime.LockOSThread()
	if err := ole.CoInitializeEx(0, ole.COINIT_APARTMENTTHREADED); err != nil {
		// 已经初始化过（S_FALSE）也会返回错误，不影响使用
		_ = err
	}
	apps := map[string]*comApp{}
	idle := time.NewTimer(idleQuit)
	for {
		select {
		case j := <-w.jobs:
			j.done <- w.run(apps, j)
			idle.Reset(idleQuit)
		case <-idle.C:
			for k, a := range apps {
				a.quit()
				delete(apps, k)
			}
		case done := <-w.quit:
			for k, a := range apps {
				a.quit()
				delete(apps, k)
			}
			close(done)
			return
		}
	}
}

func (w *comWorker) run(apps map[string]*comApp, j comJob) (err error) {
	defer func() {
		if r := recover(); r != nil {
			err = fmt.Errorf("调用出错：%v", r)
		}
	}()
	a := apps[j.prog]
	if a != nil {
		// 用户可能把程序关了
		if _, err := oleutil.GetProperty(a.disp, "Name"); err != nil {
			a.disp.Release()
			a = nil
			delete(apps, j.prog)
		}
	}
	if a == nil {
		before := processIDs(j.exe)
		unk, err := oleutil.CreateObject(j.prog)
		if err != nil {
			return fmt.Errorf("无法启动 %s：%w", j.prog, err)
		}
		disp, err := unk.QueryInterface(ole.IID_IDispatch)
		unk.Release()
		if err != nil {
			return err
		}
		a = &comApp{disp: disp, own: true}
		for pid := range processIDs(j.exe) {
			if !before[pid] {
				a.pids = append(a.pids, pid)
			}
		}
		// 没有新进程：连到了用户自己开着的程序（PowerPoint 只有一个实例）
		if len(a.pids) == 0 && len(before) > 0 {
			a.own = false
		}
		a.checkOwn(j.kind)
		if a.own {
			a.prepare(j.kind)
		}
		apps[j.prog] = a
	}
	w.mu.Lock()
	w.pids = a.pids
	w.mu.Unlock()
	defer func() {
		w.mu.Lock()
		w.pids = nil
		w.mu.Unlock()
	}()
	switch {
	case j.pdf:
		err = a.pdfToWord(j.src, j.dst)
	case j.kind == Word:
		err = a.word(j.src, j.dst)
	case j.kind == Excel:
		err = a.excel(j.src, j.dst)
	case j.kind == PPT:
		err = a.ppt(j.src, j.dst)
	}
	if !a.own {
		// 用户自己开着的程序：不留引用
		a.disp.Release()
		delete(apps, j.prog)
	}
	return err
}

// prepare 隐藏窗口、不弹提示、禁止宏
func (a *comApp) prepare(kind Kind) {
	switch kind {
	case Word:
		_, _ = oleutil.PutProperty(a.disp, "Visible", false)
		_, _ = oleutil.PutProperty(a.disp, "DisplayAlerts", int32(0)) // wdAlertsNone
	case Excel:
		_, _ = oleutil.PutProperty(a.disp, "Visible", false)
		_, _ = oleutil.PutProperty(a.disp, "DisplayAlerts", false)
		_, _ = oleutil.PutProperty(a.disp, "AskToUpdateLinks", false)
	case PPT:
		_, _ = oleutil.PutProperty(a.disp, "DisplayAlerts", int32(1)) // ppAlertsNone；PowerPoint 不能隐藏窗口
	}
	_, _ = oleutil.PutProperty(a.disp, "AutomationSecurity", int32(3)) // msoAutomationSecurityForceDisable
}

func (a *comApp) quit() {
	if a.own {
		_, _ = oleutil.CallMethod(a.disp, "Quit")
	}
	a.disp.Release()
}

// collection 取集合（Documents / Workbooks / Presentations），并判断程序是不是用户自己开着的
func (a *comApp) collection(name string) (*ole.IDispatch, error) {
	v, err := oleutil.GetProperty(a.disp, name)
	if err != nil {
		return nil, err
	}
	return v.ToIDispatch(), nil
}

var collections = map[Kind]string{Word: "Documents", Excel: "Workbooks", PPT: "Presentations"}

// checkOwn 程序里已经有打开的文件：这是用户自己的程序实例，不隐藏、不改设置、用完不退出
func (a *comApp) checkOwn(kind Kind) {
	c, err := a.collection(collections[kind])
	if err != nil {
		return
	}
	defer c.Release()
	if n, err := oleutil.GetProperty(c, "Count"); err == nil {
		if cnt, ok := toInt(n.Value()); ok && cnt > 0 {
			a.own = false
		}
	}
}

func toInt(v any) (int64, bool) {
	switch x := v.(type) {
	case int32:
		return int64(x), true
	case int64:
		return x, true
	case int16:
		return int64(x), true
	case uint32:
		return int64(x), true
	}
	return 0, false
}

// 故意给一个错误的密码：有打开密码的文件直接报错，而不是弹出输入密码的对话框把程序卡住
const fakePassword = "\x01pdftool\x01"

func (a *comApp) word(src, dst string) error {
	docs, err := a.collection("Documents")
	if err != nil {
		return err
	}
	defer docs.Release()
	v, err := callNamed(docs, "Open", "FileName", src, "ConfirmConversions", false, "ReadOnly", true, "AddToRecentFiles", false, "PasswordDocument", fakePassword, "Visible", false, "NoEncodingDialog", true)
	if err != nil && !isPassword(err) {
		v, err = oleutil.CallMethod(docs, "Open", src, false, true, false, fakePassword)
	}
	if err != nil {
		return friendly(err)
	}
	doc := v.ToIDispatch()
	defer doc.Release()
	defer func() {
		if _, err := callNamed(doc, "Close", "SaveChanges", int32(0)); err != nil {
			_, _ = oleutil.CallMethod(doc, "Close", false)
		}
	}()
	_, err = callNamed(doc, "ExportAsFixedFormat", "OutputFileName", dst, "ExportFormat", int32(17), "OpenAfterExport", false, "OptimizeFor", int32(0),
		"IncludeDocProps", true, "CreateBookmarks", int32(1), "DocStructureTags", true, "BitmapMissingFonts", true)
	if err != nil {
		err = tryEach(
			func() error { _, e := oleutil.CallMethod(doc, "ExportAsFixedFormat", dst, int32(17)); return e },
			func() error { _, e := oleutil.CallMethod(doc, "ExportPdf", dst); return e }, // 旧版 WPS
			func() error { _, e := oleutil.CallMethod(doc, "SaveAs2", dst, int32(17)); return e },
			func() error { _, e := oleutil.CallMethod(doc, "SaveAs", dst, int32(17)); return e },
		)
	}
	return friendly(err)
}

// pdfToWord 用 Word 打开 PDF（Word 2013 起支持，会重新排版成可编辑的文档），另存为 docx
func (a *comApp) pdfToWord(src, dst string) error {
	if v, err := oleutil.GetProperty(a.disp, "Version"); err == nil {
		if f, err := strconv.ParseFloat(strings.TrimSpace(v.ToString()), 64); err == nil && f < 15 {
			return errors.New("这个版本的 Word 不能打开 PDF（需要 Word 2013 或更新的版本）")
		}
	}
	// 其他提示（宏、只读等）尽量关掉；打开 PDF 时"将转换为可编辑的 Word 文档"的提示关不掉，
	// 由 watchDialogs 提到最上层让用户确认
	if !a.own {
		if old, err := oleutil.GetProperty(a.disp, "DisplayAlerts"); err == nil {
			defer func() { _, _ = oleutil.PutProperty(a.disp, "DisplayAlerts", old.Value()) }()
		}
	}
	_, _ = oleutil.PutProperty(a.disp, "DisplayAlerts", int32(0))
	docs, err := a.collection("Documents")
	if err != nil {
		return err
	}
	defer docs.Release()
	v, err := callNamed(docs, "Open", "FileName", src, "ConfirmConversions", false, "ReadOnly", true, "AddToRecentFiles", false, "Visible", false)
	if err != nil {
		v, err = oleutil.CallMethod(docs, "Open", src, false, true, false)
	}
	if err != nil {
		return friendly(err)
	}
	doc := v.ToIDispatch()
	defer doc.Release()
	defer func() {
		if _, err := callNamed(doc, "Close", "SaveChanges", int32(0)); err != nil {
			_, _ = oleutil.CallMethod(doc, "Close", false)
		}
	}()
	// 16 = wdFormatDocumentDefault（docx）
	_, err = callNamed(doc, "SaveAs2", "FileName", dst, "FileFormat", int32(16), "AddToRecentFiles", false)
	if err != nil {
		err = tryEach(
			func() error { _, e := oleutil.CallMethod(doc, "SaveAs2", dst, int32(16)); return e },
			func() error { _, e := oleutil.CallMethod(doc, "SaveAs", dst, int32(16)); return e },
		)
	}
	return friendly(err)
}

func (a *comApp) excel(src, dst string) error {
	wbs, err := a.collection("Workbooks")
	if err != nil {
		return err
	}
	defer wbs.Release()
	v, err := callNamed(wbs, "Open", "Filename", src, "UpdateLinks", int32(0), "ReadOnly", true, "Password", fakePassword, "IgnoreReadOnlyRecommended", true, "Notify", false, "AddToMru", false)
	if err != nil && !isPassword(err) {
		v, err = oleutil.CallMethod(wbs, "Open", src, int32(0), true)
	}
	if err != nil {
		return friendly(err)
	}
	wb := v.ToIDispatch()
	defer wb.Release()
	defer func() {
		if _, err := callNamed(wb, "Close", "SaveChanges", false); err != nil {
			_, _ = oleutil.CallMethod(wb, "Close", false)
		}
	}()
	_, err = callNamed(wb, "ExportAsFixedFormat", "Type", int32(0), "Filename", dst, "Quality", int32(0), "IncludeDocProperties", true, "IgnorePrintAreas", false, "OpenAfterPublish", false)
	if err != nil {
		err = tryEach(
			func() error { _, e := oleutil.CallMethod(wb, "ExportAsFixedFormat", int32(0), dst); return e },
			func() error { _, e := oleutil.CallMethod(wb, "ExportPdf", dst); return e },
		)
	}
	if err != nil && strings.Contains(err.Error(), "0x800A03EC") {
		return errors.New("表格里没有可以打印的内容")
	}
	return friendly(err)
}

func (a *comApp) ppt(src, dst string) error {
	pres, err := a.collection("Presentations")
	if err != nil {
		return err
	}
	defer pres.Release()
	// msoTrue = -1，msoFalse = 0；不开窗口
	v, err := callNamed(pres, "Open", "FileName", src, "ReadOnly", int32(-1), "Untitled", int32(0), "WithWindow", int32(0))
	if err != nil && !isPassword(err) {
		v, err = oleutil.CallMethod(pres, "Open", src, int32(-1), int32(0), int32(0))
	}
	if err != nil {
		return friendly(err)
	}
	p := v.ToIDispatch()
	defer p.Release()
	defer func() { _, _ = oleutil.CallMethod(p, "Close") }()
	_, err = callNamed(p, "SaveAs", "FileName", dst, "FileFormat", int32(32)) // ppSaveAsPDF
	if err != nil {
		err = tryEach(
			func() error { _, e := oleutil.CallMethod(p, "SaveAs", dst, int32(32)); return e },
			func() error { _, e := oleutil.CallMethod(p, "ExportAsFixedFormat", dst, int32(2)); return e },
			func() error { _, e := oleutil.CallMethod(p, "ExportPdf", dst); return e },
		)
	}
	return friendly(err)
}

func tryEach(fs ...func() error) error {
	var err error
	for _, f := range fs {
		if err = f(); err == nil {
			return nil
		}
	}
	return err
}

func isPassword(err error) bool {
	s := strings.ToLower(err.Error())
	return strings.Contains(s, "password") || strings.Contains(s, "密码")
}

// friendly 把 COM 错误转成看得懂的话
func friendly(err error) error {
	if err == nil {
		return nil
	}
	if isPassword(err) {
		return ErrPassword
	}
	var oe *ole.OleError
	if errors.As(err, &oe) && oe.Description() != "" && oe.Description() != "<nil>" {
		return errors.New(strings.TrimSpace(oe.Description()))
	}
	return err
}

// ---------- 按参数名调用 ----------

// go-ole 只能按位置传参数；Office 的 Open、ExportAsFixedFormat 参数很多，按名称传才能跳过不需要的。
type dispParams struct {
	rgvarg            uintptr
	rgdispidNamedArgs uintptr
	cArgs             uint32
	cNamedArgs        uint32
}

// callNamed(disp, "Open", "FileName", src, "ReadOnly", true, …)
func callNamed(d *ole.IDispatch, method string, kv ...any) (*ole.VARIANT, error) {
	n := len(kv) / 2
	names := []string{method}
	for i := 0; i < n; i++ {
		names = append(names, kv[2*i].(string))
	}
	ids, err := d.GetIDsOfName(names)
	if err != nil {
		return nil, err
	}
	args := make([]ole.VARIANT, n)
	named := make([]int32, n)
	var bstrs []*int16
	for i := 0; i < n; i++ {
		named[i] = ids[i+1]
		switch v := kv[2*i+1].(type) {
		case string:
			b := ole.SysAllocStringLen(v)
			bstrs = append(bstrs, b)
			args[i] = ole.NewVariant(ole.VT_BSTR, int64(uintptr(unsafe.Pointer(b))))
		case bool:
			if v {
				args[i] = ole.NewVariant(ole.VT_BOOL, 0xffff)
			} else {
				args[i] = ole.NewVariant(ole.VT_BOOL, 0)
			}
		case int32:
			args[i] = ole.NewVariant(ole.VT_I4, int64(v))
		default:
			return nil, fmt.Errorf("callNamed：不支持的参数类型 %T", v)
		}
	}
	defer func() {
		for _, b := range bstrs {
			ole.SysFreeString(b)
		}
	}()
	dp := dispParams{cArgs: uint32(n), cNamedArgs: uint32(n)}
	if n > 0 {
		dp.rgvarg = uintptr(unsafe.Pointer(&args[0]))
		dp.rgdispidNamedArgs = uintptr(unsafe.Pointer(&named[0]))
	}
	result := new(ole.VARIANT)
	ole.VariantInit(result)
	var excep ole.EXCEPINFO
	hr, _, _ := syscall.SyscallN(d.VTable().Invoke,
		uintptr(unsafe.Pointer(d)),
		uintptr(ids[0]),
		uintptr(unsafe.Pointer(ole.IID_NULL)),
		uintptr(ole.GetUserDefaultLCID()),
		uintptr(ole.DISPATCH_METHOD),
		uintptr(unsafe.Pointer(&dp)),
		uintptr(unsafe.Pointer(result)),
		uintptr(unsafe.Pointer(&excep)),
		0)
	runtime.KeepAlive(args)
	runtime.KeepAlive(named)
	if hr != 0 {
		desc := ""
		if hr == 0x80020009 { // DISP_E_EXCEPTION：程序给了错误说明
			desc = excep.Error()
		}
		excep.Clear()
		return nil, ole.NewErrorWithSubError(hr, desc, nil)
	}
	return result, nil
}
