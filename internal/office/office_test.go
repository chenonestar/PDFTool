//go:build !windows

package office

import (
	"errors"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func TestKindOf(t *testing.T) {
	cases := map[string]Kind{"a.DOCX": Word, "b.wps": Word, "c.xls": Excel, "d.csv": Excel, "e.pptx": PPT, "f.dps": PPT, "g.pdf": ""}
	for name, want := range cases {
		if got := KindOf(name); got != want {
			t.Errorf("KindOf(%q) = %q，应为 %q", name, got, want)
		}
	}
}

func TestLibreOffice(t *testing.T) {
	fake, _ := filepath.Abs("testdata/fake-soffice.sh")
	c := &Converter{Soffice: fake}
	es := c.Engines()
	if len(es) != 1 || es[0].ID != "libreoffice" || len(es[0].Kinds) != 3 {
		t.Fatalf("Engines() = %+v", es)
	}
	dir := t.TempDir()
	src := filepath.Join(dir, "报告 2026.docx")
	os.WriteFile(src, []byte("x"), 0o644)
	dst := filepath.Join(dir, "out.pdf")
	used, err := c.Convert(src, dst, "")
	if err != nil || used != "LibreOffice" {
		t.Fatalf("Convert：%v %q", err, used)
	}
	if b, _ := os.ReadFile(dst); !strings.HasPrefix(string(b), "%PDF") {
		t.Fatal("没有生成 PDF")
	}
	// 有密码
	pw := filepath.Join(dir, "有密码.xlsx")
	os.WriteFile(pw, []byte("x"), 0o644)
	if _, err := c.Convert(pw, filepath.Join(dir, "pw.pdf"), ""); err == nil || !strings.Contains(err.Error(), ErrPassword.Error()) {
		t.Fatalf("有密码的文件：%v", err)
	}
	// 打不开
	bad := filepath.Join(dir, "坏.pptx")
	os.WriteFile(bad, []byte("x"), 0o644)
	if _, err := c.Convert(bad, filepath.Join(dir, "bad.pdf"), ""); err == nil || !strings.Contains(err.Error(), "文件打不开") {
		t.Fatalf("打不开的文件：%v", err)
	}
	// 不支持的类型、指定了没有的程序
	if _, err := c.Convert(filepath.Join(dir, "a.pdf"), dst, ""); err == nil {
		t.Fatal("不支持的类型应报错")
	}
	if _, err := c.Convert(src, dst, "msoffice"); err == nil {
		t.Fatal("指定没装的程序应报错")
	}
	// 没有任何程序
	none := &Converter{Soffice: ""}
	t.Setenv("PDFTOOL_SOFFICE", "")
	old := lookSoffice
	lookSoffice = func() string { return "" }
	defer func() { lookSoffice = old }()
	if _, err := none.Convert(src, dst, ""); !errors.Is(err, ErrNoEngine) {
		t.Fatalf("没有程序时：%v", err)
	}
}

// 本机装了 LibreOffice 时，真正转换一次测试文件
func TestRealLibreOffice(t *testing.T) {
	so := findSoffice()
	if so == "" {
		t.Skip("没有安装 LibreOffice")
	}
	c := &Converter{Soffice: so}
	dir := t.TempDir()
	bad := filepath.Join(dir, "坏.xlsx")
	os.WriteFile(bad, []byte("PK\x03\x04garbage"), 0o644)
	if _, err := c.Convert(bad, filepath.Join(dir, "bad.pdf"), ""); err == nil || !strings.Contains(err.Error(), "文件打不开") {
		t.Fatalf("坏文件：%v", err)
	}
	for _, n := range []string{"通知.docx", "采购清单.xlsx", "工作汇报.pptx"} {
		src := filepath.Join("..", "..", "testdata", "manual", "07-Office", n)
		dst := filepath.Join(dir, n+".pdf")
		if _, err := c.Convert(src, dst, "libreoffice"); err != nil {
			t.Fatalf("%s：%v", n, err)
		}
		b, _ := os.ReadFile(dst)
		if !strings.HasPrefix(string(b), "%PDF") || len(b) < 5000 {
			t.Fatalf("%s：PDF 不对（%d 字节）", n, len(b))
		}
	}
}
