package backend

import (
	"io"
	"net/http"
	"os"
	"path/filepath"
	"sort"
	"strings"

	"pdftool/internal/office"
)

// Office 转 PDF：
//
//	GET  /api/office                          可用的转换程序、支持的扩展名
//	POST /api/office/convert?src=&dir=&engine= 转换一个文件，生成「原文件名.pdf」（同名时自动编号），返回 {path, engine}
//	POST /api/office/pdf2word?dst=            请求体是 PDF，用 Microsoft Word 转成 docx 写到 dst（同名时自动编号），返回 {path}
func (s *Server) serveOffice(w http.ResponseWriter, r *http.Request) {
	c := s.Office
	if c == nil {
		c = &office.Converter{}
	}
	switch r.URL.Path {
	case "/api/office":
		exts := office.Extensions()
		sort.Strings(exts)
		engines := c.Engines()
		if engines == nil {
			engines = []office.Engine{}
		}
		writeJSON(w, map[string]any{"engines": engines, "exts": exts})
	case "/api/office/convert":
		if r.Method != http.MethodPost {
			http.Error(w, "method", http.StatusMethodNotAllowed)
			return
		}
		q := r.URL.Query()
		src := q.Get("src")
		if src == "" {
			http.Error(w, "缺少 src", http.StatusBadRequest)
			return
		}
		dir := q.Get("dir")
		if dir == "" {
			dir = filepath.Dir(src)
		}
		name := strings.TrimSuffix(filepath.Base(src), filepath.Ext(src)) + ".pdf"
		// 先占住文件名（不覆盖已有文件），再让 Office 写进去
		dst, err := s.Store.WriteNew(filepath.Join(dir, name), strings.NewReader(""))
		if err != nil {
			http.Error(w, fileError(err), http.StatusInternalServerError)
			return
		}
		used, err := c.Convert(src, dst, q.Get("engine"))
		if err != nil {
			os.Remove(dst)
			http.Error(w, err.Error(), http.StatusInternalServerError)
			return
		}
		writeJSON(w, map[string]string{"path": dst, "engine": used})
	case "/api/office/pdf2word":
		if r.Method != http.MethodPost {
			http.Error(w, "method", http.StatusMethodNotAllowed)
			return
		}
		want := r.URL.Query().Get("dst")
		if want == "" {
			http.Error(w, "缺少 dst", http.StatusBadRequest)
			return
		}
		// PDF 先写到临时文件（页码范围、去掉密码都已在前端处理好）
		tmp, err := os.CreateTemp(office.TempDir, "pdftool-*.pdf")
		if err != nil {
			http.Error(w, err.Error(), http.StatusInternalServerError)
			return
		}
		src := tmp.Name()
		defer os.Remove(src)
		_, err = io.Copy(tmp, r.Body)
		if cerr := tmp.Close(); err == nil {
			err = cerr
		}
		if err != nil {
			http.Error(w, err.Error(), http.StatusInternalServerError)
			return
		}
		dst, err := s.Store.WriteNew(want, strings.NewReader(""))
		if err != nil {
			http.Error(w, fileError(err), http.StatusInternalServerError)
			return
		}
		if err := c.PDFToWord(src, dst); err != nil {
			os.Remove(dst)
			http.Error(w, err.Error(), http.StatusInternalServerError)
			return
		}
		writeJSON(w, map[string]string{"path": dst})
	default:
		http.NotFound(w, r)
	}
}
