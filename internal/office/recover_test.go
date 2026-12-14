package office

import (
	"os"
	"path/filepath"
	"testing"
)

func TestRecoveryRecord(t *testing.T) {
	recoveryPath = ""
	if writeRecovery([]int{1}) {
		t.Fatal("没设定目录时不应写记录（调用方据此不改设置）")
	}
	dir := t.TempDir()
	p := filepath.Join(dir, "office-restore.json")
	// 上次崩溃留下的记录：启动时处理掉并删除
	if err := os.WriteFile(p, []byte(`[{"ver":"16.0","old":null}]`), 0o644); err != nil {
		t.Fatal(err)
	}
	RecoverSettings(dir)
	if _, err := os.Stat(p); !os.IsNotExist(err) {
		t.Fatal("启动后恢复记录应已删除")
	}
	if !writeRecovery([]int{1}) {
		t.Fatal("写恢复记录失败")
	}
	if _, err := os.Stat(p); err != nil {
		t.Fatal("恢复记录应在改设置之前写到磁盘")
	}
	clearRecovery()
	if _, err := os.Stat(p); !os.IsNotExist(err) {
		t.Fatal("改回去后恢复记录应删除")
	}
	recoveryPath = ""
}
