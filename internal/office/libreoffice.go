package office

import (
	"context"
	"errors"
	"net/url"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"time"
)

// convertLO 用 LibreOffice 转换：soffice --headless --convert-to pdf。
// 每次用一个临时的用户配置目录，这样 LibreOffice 本身开着时也能转换，也不会弹出恢复文档的窗口。
func convertLO(soffice, src, dst string) error {
	tmp, err := os.MkdirTemp(TempDir, "pdftool-lo-")
	if err != nil {
		return err
	}
	defer os.RemoveAll(tmp)
	outDir := filepath.Join(tmp, "out")
	profile := (&url.URL{Scheme: "file", Path: slashPath(filepath.Join(tmp, "profile"))}).String()
	ctx, cancel := context.WithTimeout(context.Background(), 3*time.Minute)
	defer cancel()
	cmd := exec.CommandContext(ctx, soffice, "-env:UserInstallation="+profile, "--headless", "--norestore", "--nologo", "--nodefault", "--convert-to", "pdf", "--outdir", outDir, src)
	hideWindow(cmd)
	out, err := cmd.CombinedOutput()
	if ctx.Err() != nil {
		return errors.New("转换超时（3 分钟）")
	}
	pdfs, _ := filepath.Glob(filepath.Join(outDir, "*.pdf"))
	if len(pdfs) == 0 {
		return loError(string(out), err)
	}
	if err := os.Rename(pdfs[0], dst); err != nil {
		return copyFile(pdfs[0], dst)
	}
	return nil
}

// slashPath 文件 URL 的路径部分：Windows 的 C:\a\b 变成 /C:/a/b
func slashPath(p string) string {
	p = filepath.ToSlash(p)
	if !strings.HasPrefix(p, "/") {
		p = "/" + p
	}
	return p
}

// loError 把 soffice 的输出转成看得懂的话（只看 Error 开头的行，忽略 javaldx 之类的警告）
func loError(out string, err error) error {
	var lines []string
	for _, l := range strings.Split(out, "\n") {
		if l = strings.TrimSpace(l); strings.HasPrefix(l, "Error") {
			lines = append(lines, l)
		}
	}
	msg := strings.Join(lines, " ")
	low := strings.ToLower(msg)
	switch {
	case strings.Contains(low, "password"):
		return ErrPassword
	case strings.Contains(low, "could not be loaded"):
		return errors.New("文件打不开（可能已损坏，或有打开密码）")
	case msg != "":
		return errors.New(msg)
	case err != nil:
		return errors.New("LibreOffice 运行出错：" + err.Error())
	}
	return errors.New("没有生成 PDF（文件可能已损坏，或有打开密码）")
}
