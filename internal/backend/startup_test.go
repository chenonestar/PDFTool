package backend

import (
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

func TestTimeline(t *testing.T) {
	tl := NewTimeline(time.Now().Add(-500 * time.Millisecond))
	tl.Mark("程序载入")
	if tl.Marks() != nil {
		t.Fatal("界面显示之前不应返回阶段")
	}
	if !tl.Ready() || tl.Ready() {
		t.Fatal("Ready 只有第一次返回 true")
	}
	tl.Mark("之后的不记")
	m := tl.Marks()
	if len(m) != 2 || m[0].Name != "程序载入" || m[1].Name != "界面显示" || m[0].At < 500 {
		t.Fatalf("阶段不对：%+v", m)
	}
	if s := Summary([]StartupMark{{"甲", 100}, {"乙", 1040}}); s != "1.04 秒（甲 0.10，乙 0.94）" {
		t.Fatalf("Summary = %q", s)
	}
	var nilTL *Timeline
	nilTL.Mark("x")
	if nilTL.Ready() || nilTL.Marks() != nil {
		t.Fatal("nil Timeline 应该什么都不做")
	}

	dir := t.TempDir()
	for i := 0; i < 105; i++ {
		appendStartupLog(dir, time.Now(), m)
	}
	b, _ := os.ReadFile(filepath.Join(dir, "startup.log"))
	if n := strings.Count(string(b), "\r\n"); n != 100 {
		t.Fatalf("startup.log 应只保留 100 行，实际 %d", n)
	}
}
