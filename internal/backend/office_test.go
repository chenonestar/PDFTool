package backend

import (
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"testing"
)

// PDF 转 Word：没有 Microsoft Word 时报错，预先占住的文件名要删掉
func TestPDFToWordNoWord(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("Windows 上可能装了 Word")
	}
	store, err := NewStore(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	s := &Server{Store: store}
	dir := t.TempDir()
	dst := filepath.Join(dir, "报告.docx")

	r := httptest.NewRequest(http.MethodGet, "/api/office/pdf2word?dst="+url.QueryEscape(dst), nil)
	w := httptest.NewRecorder()
	s.serveOffice(w, r)
	if w.Code != http.StatusMethodNotAllowed {
		t.Fatalf("GET 应该不允许：%d", w.Code)
	}

	r = httptest.NewRequest(http.MethodPost, "/api/office/pdf2word", strings.NewReader("%PDF-1.4"))
	w = httptest.NewRecorder()
	s.serveOffice(w, r)
	if w.Code != http.StatusBadRequest {
		t.Fatalf("缺少 dst 应该报错：%d", w.Code)
	}

	r = httptest.NewRequest(http.MethodPost, "/api/office/pdf2word?dst="+url.QueryEscape(dst), strings.NewReader("%PDF-1.4"))
	w = httptest.NewRecorder()
	s.serveOffice(w, r)
	if w.Code != http.StatusInternalServerError || !strings.Contains(w.Body.String(), "Word") {
		t.Fatalf("没有 Word 时应该报错：%d %s", w.Code, w.Body.String())
	}
	if left, _ := os.ReadDir(dir); len(left) != 0 {
		t.Fatalf("失败后不应留下文件：%v", left)
	}
}
