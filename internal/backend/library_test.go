package backend

import (
	"strings"
	"testing"
)

func TestLibrary(t *testing.T) {
	s, err := NewStore(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	if _, err := s.LibList("other"); err == nil {
		t.Fatal("未知的库应该报错")
	}
	for _, bad := range []string{"", "../x.png", `a\b.png`, "x.exe", ".png", "a/b.png"} {
		if _, err := s.LibAdd("signatures", bad, strings.NewReader("x")); err == nil {
			t.Fatalf("文件名 %q 应该被拒绝", bad)
		}
	}
	n1, err := s.LibAdd("signatures", "签名.png", strings.NewReader("png1"))
	if err != nil || n1 != "签名.png" {
		t.Fatal(n1, err)
	}
	n2, err := s.LibAdd("signatures", "签名.png", strings.NewReader("png2"))
	if err != nil || n2 != "签名 (2).png" {
		t.Fatal(n2, err)
	}
	if _, err := s.LibAdd("signatures", "空.png", strings.NewReader("")); err == nil {
		t.Fatal("空文件应该报错")
	}
	items, _ := s.LibList("signatures")
	if len(items) != 2 {
		t.Fatalf("应有 2 项：%v", items)
	}
	if stamps, _ := s.LibList("stamps"); len(stamps) != 0 {
		t.Fatal("图章库应为空")
	}
	if err := s.LibDelete("signatures", n1); err != nil {
		t.Fatal(err)
	}
	if err := s.LibDelete("signatures", "../settings.json"); err == nil {
		t.Fatal("不能删库外的文件")
	}
	items, _ = s.LibList("signatures")
	if len(items) != 1 || items[0].Name != n2 {
		t.Fatalf("删除后应剩 %s：%v", n2, items)
	}
}
