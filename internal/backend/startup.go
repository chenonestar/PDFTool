package backend

import (
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"time"
)

// Timeline 记录启动过程中各阶段的时间点（相对进程创建时间），用来分析启动慢在哪里。
type Timeline struct {
	Start time.Time

	mu    sync.Mutex
	marks []StartupMark
	done  bool
}

// StartupMark 是一个阶段：到这个阶段结束时，从进程创建起过了多少毫秒。
type StartupMark struct {
	Name string `json:"name"`
	At   int64  `json:"at"`
}

func NewTimeline(start time.Time) *Timeline { return &Timeline{Start: start} }

// Mark 记下一个阶段结束；界面已经显示出来之后不再记录。
func (t *Timeline) Mark(name string) {
	if t == nil {
		return
	}
	t.mu.Lock()
	defer t.mu.Unlock()
	if !t.done {
		t.marks = append(t.marks, StartupMark{name, time.Since(t.Start).Milliseconds()})
	}
}

// Ready 在界面第一次显示出来时调用（只有第一次有效），返回 true 表示这是第一次。
func (t *Timeline) Ready() bool {
	if t == nil {
		return false
	}
	t.mu.Lock()
	defer t.mu.Unlock()
	if t.done {
		return false
	}
	t.marks = append(t.marks, StartupMark{"界面显示", time.Since(t.Start).Milliseconds()})
	t.done = true
	return true
}

// Marks 返回已记录的阶段；界面还没显示出来时返回 nil。
func (t *Timeline) Marks() []StartupMark {
	if t == nil {
		return nil
	}
	t.mu.Lock()
	defer t.mu.Unlock()
	if !t.done {
		return nil
	}
	return append([]StartupMark(nil), t.marks...)
}

// Summary 是一行文字：总用时和各阶段用时，例如“1.04 秒（程序初始化 0.05，载入 OCR 运行库 0.10，…）”。
func Summary(marks []StartupMark) string {
	if len(marks) == 0 {
		return ""
	}
	var parts []string
	prev := int64(0)
	for _, m := range marks {
		parts = append(parts, fmt.Sprintf("%s %.2f", m.Name, float64(m.At-prev)/1000))
		prev = m.At
	}
	return fmt.Sprintf("%.2f 秒（%s）", float64(prev)/1000, strings.Join(parts, "，"))
}

// appendStartupLog 把这次启动的用时追加到 data/startup.log（只保留最近 100 行）。
func appendStartupLog(dataDir string, start time.Time, marks []StartupMark) {
	path := filepath.Join(dataDir, "startup.log")
	var lines []string
	if b, err := os.ReadFile(path); err == nil {
		for _, l := range strings.Split(strings.ReplaceAll(string(b), "\r\n", "\n"), "\n") {
			if strings.TrimSpace(l) != "" {
				lines = append(lines, l)
			}
		}
	}
	lines = append(lines, start.Format("2006-01-02 15:04:05")+"  "+Summary(marks))
	if len(lines) > 100 {
		lines = lines[len(lines)-100:]
	}
	_ = writeAtomic(path, []byte(strings.Join(lines, "\r\n")+"\r\n"))
}
