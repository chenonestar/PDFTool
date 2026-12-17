//go:build windows

package main

import (
	"os"
	"os/exec"
	"path/filepath"
	"syscall"
	"time"

	"github.com/wailsapp/go-webview2/webviewloader"
	"golang.org/x/sys/windows"
)

// findWebView2 先找系统安装的 WebView2；没有时找程序目录下的 webview2/。
// 返回值 browserPath 为空表示使用系统 WebView2。
func findWebView2(exeDir string) (browserPath string, ok bool) {
	if v, err := webviewloader.GetAvailableCoreWebView2BrowserVersionString(""); err == nil && v != "" {
		return "", true
	}
	local := filepath.Join(exeDir, "webview2")
	if st, err := os.Stat(local); err == nil && st.IsDir() {
		if v, err := webviewloader.GetAvailableCoreWebView2BrowserVersionString(local); err == nil && v != "" {
			return local, true
		}
	}
	return "", false
}

func fatal(title, msg string) {
	t, _ := windows.UTF16PtrFromString(title)
	m, _ := windows.UTF16PtrFromString(msg)
	windows.MessageBox(0, m, t, windows.MB_OK|windows.MB_ICONERROR)
}

// revealInFolder 在资源管理器中打开文件所在文件夹并选中它。
func revealInFolder(path string) error {
	cmd := exec.Command("explorer.exe")
	// explorer 的 /select 参数要求整体作为一个参数，路径里有空格时也要放在引号里
	cmd.SysProcAttr = &syscall.SysProcAttr{CmdLine: `explorer.exe /select,"` + path + `"`}
	return cmd.Start()
}

// openWithDefault 用文件类型关联的默认程序打开文件。
func openWithDefault(path string) error {
	verb, _ := windows.UTF16PtrFromString("open")
	file, err := windows.UTF16PtrFromString(path)
	if err != nil {
		return err
	}
	return windows.ShellExecute(0, verb, file, nil, nil, windows.SW_SHOWNORMAL)
}

// processStart 返回进程的创建时间（算启动用时；取不到时用现在）。
func processStart() time.Time {
	var creation, exit, kernel, user windows.Filetime
	if err := windows.GetProcessTimes(windows.CurrentProcess(), &creation, &exit, &kernel, &user); err != nil {
		return time.Now()
	}
	return time.Unix(0, creation.Nanoseconds())
}
