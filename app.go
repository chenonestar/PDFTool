package main

import (
	"context"
	"errors"
	"net/url"
	"sync"

	"github.com/wailsapp/wails/v2/pkg/runtime"

	"pdftool/internal/backend"
)

// App 提供原生对话框、窗口控制等少量控制类绑定。文件字节流不走这里。
type App struct {
	ctx      context.Context
	timeline *backend.Timeline

	mu       sync.Mutex
	dirty    bool // 前端报告：是否有未保存的文档
	quitting bool // 前端已确认退出
}

func NewApp() *App { return &App{} }

func (a *App) startup(ctx context.Context) {
	a.ctx = ctx
	a.timeline.Mark("创建窗口")
	fitWindow(ctx)
	// 拖进窗口的文件由前端用 Wails 的 OnFileDrop 直接取得路径（见 frontend/src/lib/backend.ts）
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

var imageFilter = []runtime.FileFilter{{DisplayName: "图片 (*.png;*.jpg;*.jpeg;*.bmp;*.gif;*.tif;*.tiff;*.webp)", Pattern: "*.png;*.jpg;*.jpeg;*.bmp;*.gif;*.tif;*.tiff;*.webp"}}

// OpenImageDialog 选择一张图片（替换图片用），返回空字符串表示取消。
func (a *App) OpenImageDialog() (string, error) {
	return runtime.OpenFileDialog(a.ctx, runtime.OpenDialogOptions{Title: "选择图片", Filters: imageFilter})
}

// OpenImagesDialog 选择多张图片（插入图片页用）。
func (a *App) OpenImagesDialog(title string) ([]string, error) {
	return runtime.OpenMultipleFilesDialog(a.ctx, runtime.OpenDialogOptions{Title: title, Filters: imageFilter})
}

var officeFilter = []runtime.FileFilter{
	{DisplayName: "Office 文件 (Word、Excel、PowerPoint、WPS)", Pattern: "*.doc;*.docx;*.docm;*.dot;*.dotx;*.rtf;*.odt;*.wps;*.wpt;*.xls;*.xlsx;*.xlsm;*.xlsb;*.csv;*.ods;*.et;*.ett;*.ppt;*.pptx;*.pptm;*.pps;*.ppsx;*.odp;*.dps;*.dpt"},
	{DisplayName: "Word 文档", Pattern: "*.doc;*.docx;*.docm;*.dot;*.dotx;*.rtf;*.odt;*.wps;*.wpt"},
	{DisplayName: "Excel 表格", Pattern: "*.xls;*.xlsx;*.xlsm;*.xlsb;*.csv;*.ods;*.et;*.ett"},
	{DisplayName: "PowerPoint 演示文稿", Pattern: "*.ppt;*.pptx;*.pptm;*.pps;*.ppsx;*.odp;*.dps;*.dpt"},
}

// OpenOfficeDialog 选择多个 Office 文件（Office 转 PDF 用）。
func (a *App) OpenOfficeDialog(title string) ([]string, error) {
	return runtime.OpenMultipleFilesDialog(a.ctx, runtime.OpenDialogOptions{Title: title, Filters: officeFilter})
}

// PickPDFDialog 选择一个 PDF（插入其他 PDF 的页面用），返回空字符串表示取消。
func (a *App) PickPDFDialog(title string) (string, error) {
	return runtime.OpenFileDialog(a.ctx, runtime.OpenDialogOptions{Title: title, Filters: pdfFilter})
}

// SavePDFDialog 保存一个新的 PDF（提取页面、工具箱输出等），返回空字符串表示取消。
func (a *App) SavePDFDialog(title, defaultName string) (string, error) {
	return runtime.SaveFileDialog(a.ctx, runtime.SaveDialogOptions{Title: title, DefaultFilename: defaultName, Filters: pdfFilter})
}

// PickFolderDialog 选择文件夹（工具箱的输出位置），返回空字符串表示取消。
func (a *App) PickFolderDialog(title string) (string, error) {
	return runtime.OpenDirectoryDialog(a.ctx, runtime.OpenDialogOptions{Title: title})
}

// RevealInFolder 在文件管理器中显示文件。
func (a *App) RevealInFolder(path string) error { return revealInFolder(path) }

// OpenWithDefault 用系统默认的程序打开文件（导出的图片、文本等）。
func (a *App) OpenWithDefault(path string) error { return openWithDefault(path) }

// OpenURL 用系统默认的浏览器或邮件程序打开 PDF 里的网址。
// 网址来自 PDF 文件，不可信：只接受网页和邮件地址，避免借链接运行本机程序或打开本机文件。
func (a *App) OpenURL(raw string) error {
	u, err := safeURL(raw)
	if err != nil {
		return err
	}
	return openWithDefault(u)
}

func safeURL(raw string) (string, error) {
	u, err := url.Parse(raw)
	if err != nil {
		return "", errors.New("网址格式不正确")
	}
	switch u.Scheme { // url.Parse 已转成小写
	case "http", "https":
		if u.Host == "" {
			return "", errors.New("网址格式不正确")
		}
	case "mailto":
	default:
		return "", errors.New("只能打开网页和邮件链接")
	}
	return u.String(), nil
}

// SaveImageDialog 导出图片的保存位置，返回空字符串表示取消。
func (a *App) SaveImageDialog(defaultName string) (string, error) {
	return runtime.SaveFileDialog(a.ctx, runtime.SaveDialogOptions{
		Title:           "导出图片",
		DefaultFilename: defaultName,
		Filters:         []runtime.FileFilter{{DisplayName: "PNG 图片 (*.png)", Pattern: "*.png"}},
	})
}

var jsonFilter = []runtime.FileFilter{{DisplayName: "JSON 数据 (*.json)", Pattern: "*.json"}}

// OpenJSONDialog 选择一个 JSON 文件（导入表单数据），返回空字符串表示取消。
func (a *App) OpenJSONDialog(title string) (string, error) {
	return runtime.OpenFileDialog(a.ctx, runtime.OpenDialogOptions{Title: title, Filters: jsonFilter})
}

// SaveJSONDialog JSON 文件的保存位置（导出表单数据），返回空字符串表示取消。
func (a *App) SaveJSONDialog(title, defaultName string) (string, error) {
	return runtime.SaveFileDialog(a.ctx, runtime.SaveDialogOptions{Title: title, DefaultFilename: defaultName, Filters: jsonFilter})
}

// SetTitle 设置窗口标题。
func (a *App) SetTitle(title string) { runtime.WindowSetTitle(a.ctx, title) }

// 默认窗口大小（逻辑像素，与 main.go 里的 Width/Height 一致）
const defaultWidth, defaultHeight = 1280, 860

// fitWindow 让窗口适应屏幕：小屏或系统缩放较大时（如 1920×1080 缩放 125% 只有 1536×864），
// 默认大小会超出屏幕，标题栏的关闭、最大化按钮跑到屏幕外。这时缩小到屏幕内并居中；
// 屏幕实在太小就直接最大化。
func fitWindow(ctx context.Context) {
	screens, err := runtime.ScreenGetAll(ctx)
	if err != nil || len(screens) == 0 {
		return
	}
	s := screens[0]
	for _, sc := range screens {
		if sc.IsPrimary {
			s = sc
		}
	}
	for _, sc := range screens {
		if sc.IsCurrent {
			s = sc
		}
	}
	w, h, max := fitSize(s.Size.Width, s.Size.Height)
	switch {
	case max:
		runtime.WindowMaximise(ctx)
	case w != defaultWidth || h != defaultHeight:
		runtime.WindowSetSize(ctx, w, h)
		runtime.WindowCenter(ctx)
	}
}

// fitSize 按屏幕大小（逻辑像素）算窗口大小：留出任务栏和边框；返回 max=true 表示应最大化。
func fitSize(sw, sh int) (w, h int, max bool) {
	if sw <= 0 || sh <= 0 {
		return defaultWidth, defaultHeight, false
	}
	maxW, maxH := sw-24, sh-80
	if maxW < 900 || maxH < 600 {
		return 0, 0, true
	}
	return min(defaultWidth, maxW), min(defaultHeight, maxH), false
}
