package office

import (
	"encoding/json"
	"os"
	"path/filepath"
	"sync"
)

// 临时改过的用户设置（现在只有 Word 打开 PDF 时的提示）的恢复记录：改之前写下原值，改回去后删除。
// 程序在中途崩溃时记录留着，下次启动按记录改回去。
var (
	recoveryMu   sync.Mutex
	recoveryPath string
)

// RecoverSettings 设定恢复记录放在哪个目录（程序的 data/），并把上次没来得及恢复的设置改回去
func RecoverSettings(dataDir string) {
	recoveryMu.Lock()
	defer recoveryMu.Unlock()
	recoveryPath = filepath.Join(dataDir, "office-restore.json")
	if b, err := os.ReadFile(recoveryPath); err == nil {
		recoverSettings(b)
		_ = os.Remove(recoveryPath)
	}
}

// writeRecovery 写恢复记录（写到磁盘后才返回 true）；没设定目录或写不进去时返回 false，调用方就不要改设置
func writeRecovery(v any) bool {
	recoveryMu.Lock()
	defer recoveryMu.Unlock()
	if recoveryPath == "" {
		return false
	}
	b, err := json.Marshal(v)
	if err != nil {
		return false
	}
	f, err := os.Create(recoveryPath)
	if err != nil {
		return false
	}
	_, err = f.Write(b)
	if err == nil {
		err = f.Sync()
	}
	if cerr := f.Close(); err == nil {
		err = cerr
	}
	if err != nil {
		_ = os.Remove(recoveryPath)
		return false
	}
	return true
}

func clearRecovery() {
	recoveryMu.Lock()
	defer recoveryMu.Unlock()
	if recoveryPath != "" {
		_ = os.Remove(recoveryPath)
	}
}
