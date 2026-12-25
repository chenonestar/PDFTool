package backend

import (
	"errors"
	"io"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"testing"
	"time"
)

func TestFileErrors(t *testing.T) {
	dir := t.TempDir()
	st, err := NewStore(filepath.Join(dir, "data"))
	if err != nil {
		t.Fatal(err)
	}
	s := &Server{Store: st}
	call := func(method, api, path string) (int, string) {
		w := httptest.NewRecorder()
		s.ServeHTTP(w, httptest.NewRequest(method, api+"?path="+url.QueryEscape(path), strings.NewReader("x")))
		return w.Code, w.Body.String()
	}
	if code, msg := call("GET", "/api/file", filepath.Join(dir, "没有.pdf")); code != http.StatusNotFound || !strings.Contains(msg, "找不到文件") {
		t.Errorf("打开不存在的文件：%d %s", code, msg)
	}
	if _, msg := call("POST", "/api/save", filepath.Join(dir, "没有这个文件夹", "a.pdf")); !strings.Contains(msg, "找不到文件或文件夹") {
		t.Errorf("保存到不存在的文件夹：%s", msg)
	}
	if got := fileError(&wrapped{"备份失败，未保存", os.ErrPermission}); !strings.HasPrefix(got, "备份失败，未保存：没有权限") {
		t.Error(got)
	}
	if got := fileError(errors.New("别的错误")); got != "别的错误" {
		t.Error(got)
	}
	if runtime.GOOS == "windows" {
		// 文件被别的程序打开（不允许共享删除）时保存：原文件不变，提示看得懂，不留临时文件
		p := filepath.Join(dir, "占用.pdf")
		os.WriteFile(p, []byte("old"), 0o644)
		f, err := os.Open(p)
		if err != nil {
			t.Fatal(err)
		}
		_, msg := call("POST", "/api/save", p)
		f.Close()
		if !strings.Contains(msg, "其他程序打开") {
			t.Errorf("保存被占用的文件：%s", msg)
		}
		if b, _ := os.ReadFile(p); string(b) != "old" {
			t.Errorf("原文件变了：%q", b)
		}
	}
	if left, _ := filepath.Glob(filepath.Join(dir, ".pdftool-*")); len(left) != 0 {
		t.Errorf("留下了临时文件：%v", left)
	}
}

type badReader struct{}

func (badReader) Read([]byte) (int, error) { return 0, io.ErrUnexpectedEOF }

func TestSaveInterruptedKeepsOriginal(t *testing.T) {
	dir := t.TempDir()
	st, _ := NewStore(filepath.Join(dir, "data"))
	p := filepath.Join(dir, "a.pdf")
	os.WriteFile(p, []byte("old"), 0o644)
	if _, err := st.Save(p, io.MultiReader(strings.NewReader("new"), badReader{})); err == nil {
		t.Fatal("写到一半出错应该报错")
	}
	if b, _ := os.ReadFile(p); string(b) != "old" {
		t.Errorf("原文件变了：%q", b)
	}
	if left, _ := filepath.Glob(filepath.Join(dir, ".pdftool-*")); len(left) != 0 {
		t.Errorf("留下了临时文件：%v", left)
	}
}

func TestCleanTemp(t *testing.T) {
	st, _ := NewStore(filepath.Join(t.TempDir(), "data"))
	old := filepath.Join(st.TempDir(), "pdftool-lo-1")
	os.MkdirAll(filepath.Join(old, "profile"), 0o755)
	os.Chtimes(old, time.Now().Add(-48*time.Hour), time.Now().Add(-48*time.Hour))
	now := filepath.Join(st.TempDir(), "pdftool-2.pdf")
	os.WriteFile(now, []byte("x"), 0o644)
	st.CleanTemp()
	if _, err := os.Stat(old); err == nil {
		t.Error("旧的临时文件夹没有清理")
	}
	if _, err := os.Stat(now); err != nil {
		t.Error("正在用的临时文件被删了")
	}
}
