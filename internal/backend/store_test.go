package backend

import (
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"
)

func TestSaveBacksUpOnceAndReplaces(t *testing.T) {
	dir := t.TempDir()
	s, err := NewStore(filepath.Join(dir, "data"))
	if err != nil {
		t.Fatal(err)
	}
	target := filepath.Join(dir, "doc.pdf")
	os.WriteFile(target, []byte("v1"), 0o644)

	b1, err := s.Save(target, strings.NewReader("v2"))
	if err != nil || b1 == "" {
		t.Fatalf("first save: backup=%q err=%v", b1, err)
	}
	if got, _ := os.ReadFile(b1); string(got) != "v1" {
		t.Fatalf("backup content %q", got)
	}
	if !strings.HasPrefix(filepath.Base(b1), "doc_") {
		t.Fatalf("backup name %q", b1)
	}
	b2, err := s.Save(target, strings.NewReader("v3"))
	if err != nil || b2 != "" {
		t.Fatalf("second save should not back up: %q %v", b2, err)
	}
	if got, _ := os.ReadFile(target); string(got) != "v3" {
		t.Fatalf("target content %q", got)
	}
	left, _ := filepath.Glob(filepath.Join(dir, ".pdftool-*.tmp"))
	if len(left) != 0 {
		t.Fatalf("temp files left: %v", left)
	}
}

func TestSaveNewFileNoBackup(t *testing.T) {
	dir := t.TempDir()
	s, _ := NewStore(filepath.Join(dir, "data"))
	b, err := s.Save(filepath.Join(dir, "new.pdf"), strings.NewReader("x"))
	if err != nil || b != "" {
		t.Fatalf("b=%q err=%v", b, err)
	}
}

func TestCleanBackups(t *testing.T) {
	dir := t.TempDir()
	s, _ := NewStore(filepath.Join(dir, "data"))
	old := filepath.Join(s.BackupDir(), "old.pdf")
	os.WriteFile(old, []byte("x"), 0o644)
	past := time.Now().AddDate(0, 0, -31)
	os.Chtimes(old, past, past)
	os.WriteFile(filepath.Join(s.BackupDir(), "new.pdf"), []byte("x"), 0o644)
	n, err := s.CleanBackups()
	if err != nil || n != 1 {
		t.Fatalf("removed %d err %v", n, err)
	}
}

func TestFontIndexReadsTTC(t *testing.T) {
	fi := &FontIndex{Dirs: []string{"/usr/share/fonts"}}
	cjk := 0
	for _, f := range fi.Faces() {
		if f.CJK {
			cjk++
			t.Logf("%s idx=%d family=%q ps=%q", filepath.Base(f.File), f.Index, f.Family, f.PSName)
		}
	}
	if cjk == 0 {
		t.Skip("no CJK fonts on this machine")
	}
}

func TestSettingsAndRecent(t *testing.T) {
	dir := t.TempDir()
	s, _ := NewStore(filepath.Join(dir, "data"))
	if st := s.LoadSettings(); st.BackupDays != 30 || st.DefaultZoom != "fit-width" {
		t.Fatalf("defaults %+v", st)
	}
	st := s.LoadSettings()
	st.BackupDays = 7
	if err := s.SaveSettings(st); err != nil || s.LoadSettings().BackupDays != 7 || s.BackupDays != 7 {
		t.Fatalf("save settings: %v", err)
	}
	a := filepath.Join(dir, "a.pdf")
	b := filepath.Join(dir, "b.pdf")
	os.WriteFile(a, []byte("x"), 0o644)
	os.WriteFile(b, []byte("x"), 0o644)
	s.AddRecent(a)
	s.AddRecent(b)
	s.AddRecent(a)
	if r := s.Recent(); len(r) != 2 || r[0] != a || r[1] != b {
		t.Fatalf("recent %v", r)
	}
	os.Remove(b)
	if r := s.Recent(); len(r) != 1 {
		t.Fatalf("missing file should be skipped: %v", r)
	}
	if bk, _ := filepath.Glob(filepath.Join(s.BackupDir(), "*")); len(bk) != 0 {
		t.Fatalf("data files must not be backed up: %v", bk)
	}
}

func TestRecentConcurrentAndRemove(t *testing.T) {
	dir := t.TempDir()
	s, _ := NewStore(filepath.Join(dir, "data"))
	var files []string
	for i := 0; i < 8; i++ {
		f := filepath.Join(dir, fmt.Sprintf("f%d.pdf", i))
		os.WriteFile(f, []byte("x"), 0o644)
		files = append(files, f)
	}
	var wg sync.WaitGroup
	for _, f := range files {
		wg.Add(1)
		go func(f string) { defer wg.Done(); s.AddRecent(f) }(f)
	}
	wg.Wait()
	if r := s.Recent(); len(r) != len(files) {
		t.Fatalf("concurrent adds lost entries: got %d want %d", len(r), len(files))
	}
	s.RemoveRecent(files[0])
	if r := s.Recent(); len(r) != len(files)-1 {
		t.Fatalf("remove one: %d", len(r))
	}
	s.RemoveRecent("")
	if r := s.Recent(); len(r) != 0 {
		t.Fatalf("clear: %v", r)
	}
	if tmp, _ := filepath.Glob(filepath.Join(s.DataDir, "*.tmp")); len(tmp) != 0 {
		t.Fatalf("temp files left: %v", tmp)
	}
}

func TestWriteNewNumbersDuplicates(t *testing.T) {
	dir := t.TempDir()
	s, err := NewStore(filepath.Join(dir, "data"))
	if err != nil {
		t.Fatal(err)
	}
	target := filepath.Join(dir, "合并.pdf")
	os.WriteFile(target, []byte("old"), 0o644)
	p2, err := s.WriteNew(target, strings.NewReader("a"))
	if err != nil || filepath.Base(p2) != "合并 (2).pdf" {
		t.Fatalf("second: %q %v", p2, err)
	}
	p3, err := s.WriteNew(target, strings.NewReader("b"))
	if err != nil || filepath.Base(p3) != "合并 (3).pdf" {
		t.Fatalf("third: %q %v", p3, err)
	}
	if got, _ := os.ReadFile(target); string(got) != "old" {
		t.Fatalf("original overwritten: %q", got)
	}
	if got, _ := os.ReadFile(p3); string(got) != "b" {
		t.Fatalf("content %q", got)
	}
	p4, err := s.WriteNew(filepath.Join(dir, "新.pdf"), strings.NewReader("c"))
	if err != nil || filepath.Base(p4) != "新.pdf" {
		t.Fatalf("fresh: %q %v", p4, err)
	}
}

func TestBackupSameNameSameSecond(t *testing.T) {
	dir := t.TempDir()
	s, err := NewStore(filepath.Join(dir, "data"))
	if err != nil {
		t.Fatal(err)
	}
	seen := map[string]bool{}
	for i := 0; i < 3; i++ {
		sub := filepath.Join(dir, fmt.Sprint(i))
		os.Mkdir(sub, 0o755)
		p := filepath.Join(sub, "合同.pdf")
		os.WriteFile(p, []byte(fmt.Sprint("原文", i)), 0o644)
		b, err := s.Save(p, strings.NewReader("新"))
		if err != nil || seen[b] {
			t.Fatalf("第 %d 份备份：%q %v", i, b, err)
		}
		seen[b] = true
		if got, _ := os.ReadFile(b); string(got) != fmt.Sprint("原文", i) {
			t.Fatalf("备份内容 %q", got)
		}
	}
}
