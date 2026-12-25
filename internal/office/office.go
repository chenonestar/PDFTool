// Package office 把 Word、Excel、PowerPoint 文件转成 PDF。
//
// 本身不解析 Office 文件，而是调用电脑上已经装好的软件：
//   - Microsoft Office、WPS Office：Windows 上通过 COM 自动化（打开文件 → 导出 PDF），见 com_windows.go；
//   - LibreOffice：命令行 soffice --headless --convert-to pdf（各系统都可以）。
//
// 自动选择时按 Microsoft Office → WPS → LibreOffice 的顺序，前一个失败时换下一个。
package office

import (
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"strings"
)

// Kind 文件类别：决定用哪个程序打开
type Kind string

const (
	Word  Kind = "word"
	Excel Kind = "excel"
	PPT   Kind = "ppt"
)

var exts = map[string]Kind{
	".doc": Word, ".docx": Word, ".docm": Word, ".dot": Word, ".dotx": Word, ".rtf": Word, ".odt": Word, ".wps": Word, ".wpt": Word,
	".xls": Excel, ".xlsx": Excel, ".xlsm": Excel, ".xlsb": Excel, ".csv": Excel, ".ods": Excel, ".et": Excel, ".ett": Excel,
	".ppt": PPT, ".pptx": PPT, ".pptm": PPT, ".pps": PPT, ".ppsx": PPT, ".odp": PPT, ".dps": PPT, ".dpt": PPT,
}

// KindOf 按扩展名判断文件类别，不支持的返回 ""
func KindOf(path string) Kind { return exts[strings.ToLower(filepath.Ext(path))] }

// Extensions 支持的扩展名（带点、小写）
func Extensions() []string {
	out := make([]string, 0, len(exts))
	for e := range exts {
		out = append(out, e)
	}
	return out
}

// Engine 一个可用的转换程序
type Engine struct {
	ID    string `json:"id"`   // msoffice | wps | libreoffice
	Name  string `json:"name"` // 显示名称
	Kinds []Kind `json:"kinds"`
	// 各类别对应的程序路径（显示用）
	Paths map[Kind]string `json:"paths"`
	// 能把 PDF 转成 Word（Microsoft Word 2013 及以上能打开 PDF；WPS、LibreOffice 不行）
	PDFToWord bool `json:"pdf2word"`

	progs   map[Kind]string // COM 的 ProgID
	soffice string          // LibreOffice 的 soffice 路径
}

func (e *Engine) supports(k Kind) bool {
	for _, x := range e.Kinds {
		if x == k {
			return true
		}
	}
	return false
}

// Converter 转换器。零值可用。
type Converter struct {
	// Soffice 指定 LibreOffice 的 soffice 路径（测试用；为空时自动查找，也可以用环境变量 PDFTOOL_SOFFICE）
	Soffice string
}

// Engines 检测电脑上可用的转换程序，按优先顺序排列
func (c *Converter) Engines() []Engine {
	out := detectCOM()
	if lo := c.libreOffice(); lo != "" {
		out = append(out, Engine{ID: "libreoffice", Name: "LibreOffice", Kinds: []Kind{Word, Excel, PPT}, Paths: map[Kind]string{Word: lo, Excel: lo, PPT: lo}, soffice: lo})
	}
	return out
}

func (c *Converter) libreOffice() string {
	if c.Soffice != "" {
		return c.Soffice
	}
	if p := os.Getenv("PDFTOOL_SOFFICE"); p != "" {
		return p
	}
	return lookSoffice()
}

// lookSoffice 查找 LibreOffice（测试时替换）
var lookSoffice = findSoffice

// Shutdown 退出在后台启动的 Office / WPS（程序关闭时调用）
func Shutdown() { shutdownCOM() }

// ErrNoEngine 没有能转换这类文件的程序
var ErrNoEngine = errors.New("没有找到 Microsoft Office、WPS 或 LibreOffice")

// Convert 把 src 转成 PDF，写到 dst（已存在时覆盖）。prefer 为空时自动选择，否则只用指定的程序。
// 返回实际使用的程序名称。
func (c *Converter) Convert(src, dst, prefer string) (string, error) {
	kind := KindOf(src)
	if kind == "" {
		return "", fmt.Errorf("不支持的文件类型：%s", filepath.Ext(src))
	}
	if _, err := os.Stat(src); err != nil {
		return "", fmt.Errorf("找不到文件：%s", src)
	}
	var list []Engine
	for _, e := range c.Engines() {
		if e.supports(kind) && (prefer == "" || prefer == e.ID) {
			list = append(list, e)
		}
	}
	if len(list) == 0 {
		if prefer != "" {
			return "", fmt.Errorf("指定的程序不能转换%s文件（可能没有安装）", kindName(kind))
		}
		return "", ErrNoEngine
	}
	var errs []string
	for _, e := range list {
		var err error
		if e.ID == "libreoffice" {
			err = convertLO(e.soffice, src, dst)
		} else {
			err = convertCOM(e, kind, src, dst)
		}
		if err == nil {
			if st, serr := os.Stat(dst); serr != nil || st.Size() == 0 {
				err = errors.New("没有生成 PDF")
			}
		}
		if err == nil {
			return e.Name, nil
		}
		errs = append(errs, e.Name+"："+err.Error())
		// 有密码的文件换别的程序也打不开
		if errors.Is(err, ErrPassword) {
			break
		}
	}
	return "", errors.New(strings.Join(errs, "；"))
}

// PDFToWord 用 Microsoft Word 把 PDF 转成 Word 文档（docx），写到 dst（已存在时覆盖）
func (c *Converter) PDFToWord(src, dst string) error {
	if _, err := os.Stat(src); err != nil {
		return fmt.Errorf("找不到文件：%s", src)
	}
	for _, e := range detectCOM() {
		if e.PDFToWord {
			if err := pdfToWordCOM(e, src, dst); err != nil {
				return err
			}
			if st, err := os.Stat(dst); err != nil || st.Size() == 0 {
				return errors.New("Word 没有生成文件")
			}
			return nil
		}
	}
	return errors.New("没有找到 Microsoft Word（需要 Word 2013 或更新的版本）")
}

// TempDir 临时文件放在哪里（data/tmp）；为空时用系统的临时文件夹
var TempDir string

// LogDir 记录转换期间 Office 弹出的窗口（data/office.log），方便排查提示框没被提到前面的情况；为空时不记
var LogDir string

// ErrPassword 文件有打开密码
var ErrPassword = errors.New("文件有打开密码，请先在 Office / WPS 里去掉密码再转换")

func kindName(k Kind) string {
	switch k {
	case Word:
		return " Word "
	case Excel:
		return " Excel "
	case PPT:
		return " PowerPoint "
	}
	return ""
}

// copyFile 复制文件（跨磁盘时不能直接改名）
func copyFile(src, dst string) error {
	b, err := os.ReadFile(src)
	if err != nil {
		return err
	}
	return os.WriteFile(dst, b, 0o644)
}
