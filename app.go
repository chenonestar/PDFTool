package main

import (
	"context"
	"sync"

	"github.com/wailsapp/wails/v2/pkg/runtime"

	"pdftool/internal/printing"
)

// App 提供原生对话框、窗口控制等少量控制类绑定。文件字节流不走这里。
type App struct {
	ctx context.Context

	mu       sync.Mutex
	dirty    bool // 前端报告：是否有未保存的文档
	quitting bool // 前端已确认退出
}

func NewApp() *App { return &App{} }

func (a *App) startup(ctx context.Context) {
	a.ctx = ctx
	// 拖进窗口的文件：把 PDF 路径交给前端打开
	runtime.OnFileDrop(ctx, func(_, _ int, paths []string) {
		if files := pdfArgs(paths); len(files) > 0 {
			runtime.EventsEmit(ctx, "files-dropped", files)
		}
	})
}

// beforeClose 在关闭窗口前调用：有未保存的修改时阻止关闭，让前端询问用户。
func (a *App) beforeClose(ctx context.Context) (prevent bool) {
	a.mu.Lock()
	defer a.mu.Unlock()
	if a.quitting || !a.dirty {
		return false
	}
	runtime.EventsEmit(ctx, "close-requested")
	return true
}

// SetDirty 由前端在未保存状态变化时调用。
func (a *App) SetDirty(dirty bool) {
	a.mu.Lock()
	a.dirty = dirty
	a.mu.Unlock()
}

// ConfirmQuit 由前端在用户确认（已保存或选择不保存）后调用。
func (a *App) ConfirmQuit() {
	a.mu.Lock()
	a.quitting = true
	a.mu.Unlock()
	runtime.Quit(a.ctx)
}

var pdfFilter = []runtime.FileFilter{{DisplayName: "PDF 文件 (*.pdf)", Pattern: "*.pdf"}}

// OpenPDFDialog 打开文件对话框，可多选。
func (a *App) OpenPDFDialog() ([]string, error) {
	return runtime.OpenMultipleFilesDialog(a.ctx, runtime.OpenDialogOptions{
		Title:   "打开 PDF",
		Filters: pdfFilter,
	})
}

// SaveAsDialog 另存为对话框，返回空字符串表示取消。
func (a *App) SaveAsDialog(defaultName string) (string, error) {
	return runtime.SaveFileDialog(a.ctx, runtime.SaveDialogOptions{
		Title:           "另存为",
		DefaultFilename: defaultName,
		Filters:         pdfFilter,
	})
}

// PrintBegin 弹出系统打印对话框并开始打印任务；用户取消时返回 nil。
func (a *App) PrintBegin(opts printing.Options) (*printing.Job, error) {
	return printing.Begin(opts)
}

// PrintEnd 结束打印任务；abort 为 true 表示取消。
func (a *App) PrintEnd(id string, abort bool) error {
	return printing.End(id, abort)
}

// SetTitle 设置窗口标题。
func (a *App) SetTitle(title string) { runtime.WindowSetTitle(a.ctx, title) }
