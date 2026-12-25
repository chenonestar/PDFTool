package main

import (
	"context"
	"embed"
	"net/http"
	"os"
	"path/filepath"
	"runtime/debug"
	"strings"

	"github.com/wailsapp/wails/v2"
	"github.com/wailsapp/wails/v2/pkg/options"
	"github.com/wailsapp/wails/v2/pkg/options/assetserver"
	"github.com/wailsapp/wails/v2/pkg/options/windows"

	"pdftool/internal/backend"
	"pdftool/internal/ocr"
	"pdftool/internal/office"
)

// Version 是程序版本，与 wails.json 的 productVersion 一致。
const Version = "0.8.5"

//go:embed all:frontend/dist
var assets embed.FS

func main() {
	// 启动各阶段的用时（“关于”里显示，并记到 data/startup.log），用来分析启动慢在哪里
	timeline := backend.NewTimeline(processStart())
	timeline.Mark("程序载入")
	exeDir := programDir()
	// WebView2 准备得久时（刚开机后第一次启动等），先显示“正在启动”
	wait := newSplash(timeline.Start)
	defer wait.Close()

	// 便携性：所有数据都在程序目录下的 data/，不可写时提示并退出，不回退到 AppData。
	store, err := backend.NewStore(filepath.Join(exeDir, "data"))
	if err != nil {
		wait.Close()
		fatal("PDFTool 无法启动", "程序目录不可写，无法创建 data 文件夹。\n\n"+
			"请把 PDFTool 整个文件夹移动到可写的位置（例如 D:\\Tools\\PDFTool），不要放在 Program Files 下。\n\n详细信息："+err.Error())
		return
	}
	// 程序意外崩溃时把原因写到 data/crash.log，方便排查
	if f, err := os.OpenFile(filepath.Join(store.DataDir, "crash.log"), os.O_CREATE|os.O_APPEND|os.O_WRONLY, 0o644); err == nil {
		_ = debug.SetCrashOutput(f, debug.CrashOptions{})
	}
	office.LogDir = store.DataDir
	office.TempDir = store.TempDir()
	store.CleanTemp()
	store.BackupDays = store.LoadSettings().BackupDays
	_, _ = store.CleanBackups()
	timeline.Mark("读取设置")

	// WebView2 查找顺序：系统 → 程序目录下的 webview2/ → 提示退出。
	browserPath, ok := findWebView2(exeDir)
	if !ok {
		wait.Close()
		fatal("PDFTool 无法启动", "没有找到 Microsoft Edge WebView2 运行时。\n\n可以任选一种方式解决：\n"+
			"1. 安装 WebView2 Runtime（微软官网可下载）；\n"+
			"2. 把 WebView2 固定版本（Fixed Version）运行时解压到程序目录下的 webview2 文件夹。")
		return
	}
	timeline.Mark("查找 WebView2")

	// 先载入 OCR 自带的 VC++ 运行库，免得之后被系统组件抢先载入旧版（见 ocr.Preload）
	ocrDir := filepath.Join(exeDir, "ocr")
	ocr.Preload(ocrDir)
	timeline.Mark("载入 OCR 运行库")

	api := &backend.Server{
		Store:        store,
		Fonts:        &backend.FontIndex{Dirs: backend.DefaultFontDirs()},
		StartupFiles: pdfArgs(os.Args[1:]),
		Version:      Version,
		OCR:          &ocr.Engine{Dir: ocrDir},
		Startup:      timeline,
	}
	app := NewApp()
	app.timeline = timeline

	err = wails.Run(&options.App{
		Title:     "PDFTool",
		Width:     defaultWidth,
		Height:    defaultHeight,
		MinWidth:  800,
		MinHeight: 560,
		AssetServer: &assetserver.Options{
			Assets: assets,
			Middleware: func(next http.Handler) http.Handler {
				return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
					if strings.HasPrefix(r.URL.Path, "/api/") {
						api.ServeHTTP(w, r)
						return
					}
					next.ServeHTTP(w, r)
				})
			},
		},
		BackgroundColour: &options.RGBA{R: 255, G: 255, B: 255, A: 1},
		OnStartup:        app.startup,
		OnDomReady:       func(context.Context) { timeline.Mark("载入网页"); wait.Close() },
		OnBeforeClose:    app.beforeClose,
		OnShutdown:       func(context.Context) { office.Shutdown() },
		DragAndDrop:      &options.DragAndDrop{EnableFileDrop: true, DisableWebViewDrop: true},
		Bind:             []interface{}{app},
		Windows: &windows.Options{
			WebviewUserDataPath: filepath.Join(store.DataDir, "webview"),
			WebviewBrowserPath:  browserPath,
		},
	})
	if err != nil {
		wait.Close()
		fatal("PDFTool 出错", err.Error())
	}
}

// programDir 返回 exe 所在目录（解析符号链接）。
func programDir() string {
	exe, err := os.Executable()
	if err != nil {
		return "."
	}
	if real, err := filepath.EvalSymlinks(exe); err == nil {
		exe = real
	}
	return filepath.Dir(exe)
}

func pdfArgs(args []string) []string {
	var out []string
	for _, a := range args {
		if strings.EqualFold(filepath.Ext(a), ".pdf") {
			if abs, err := filepath.Abs(a); err == nil {
				out = append(out, abs)
			}
		}
	}
	return out
}
