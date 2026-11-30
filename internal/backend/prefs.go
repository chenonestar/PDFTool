package backend

import (
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
)

// Settings 是 data/settings.json 的内容。字段都有默认值，文件不存在或损坏时用默认值。
type Settings struct {
	BackupDays  int     `json:"backupDays"`  // 备份保留天数，0 表示不自动清理
	DefaultZoom string  `json:"defaultZoom"` // "fit-width" / "fit-page" / 数字（如 "1.25"）
	EditMode    bool    `json:"editMode"`    // 打开文件时默认开启"编辑文字"
	Sidebar     bool    `json:"sidebar"`     // 默认显示左侧面板
	ZoomStep    float64 `json:"zoomStep"`    // 每次放大/缩小的步长
}

func DefaultSettings() Settings {
	return Settings{BackupDays: 30, DefaultZoom: "fit-width", EditMode: false, Sidebar: true, ZoomStep: 0.25}
}

func (s *Store) settingsPath() string { return filepath.Join(s.DataDir, "settings.json") }
func (s *Store) recentPath() string   { return filepath.Join(s.DataDir, "recent.json") }

func (s *Store) LoadSettings() Settings {
	st := DefaultSettings()
	if b, err := os.ReadFile(s.settingsPath()); err == nil {
		_ = json.Unmarshal(b, &st)
	}
	if st.BackupDays < 0 {
		st.BackupDays = 0
	}
	if st.ZoomStep <= 0 || st.ZoomStep > 1 {
		st.ZoomStep = 0.25
	}
	return st
}

func (s *Store) SaveSettings(st Settings) error {
	s.prefsMu.Lock()
	defer s.prefsMu.Unlock()
	b, err := json.MarshalIndent(st, "", "  ")
	if err != nil {
		return err
	}
	if err := writeAtomic(s.settingsPath(), b); err != nil {
		return err
	}
	s.BackupDays = st.BackupDays
	return nil
}

const maxRecent = 15

// Recent 返回最近打开的文件（最新的在前），跳过已经不存在的文件。
func (s *Store) Recent() []string {
	var list []string
	if b, err := os.ReadFile(s.recentPath()); err == nil {
		_ = json.Unmarshal(b, &list)
	}
	out := make([]string, 0, len(list))
	for _, p := range list {
		if _, err := os.Stat(p); err == nil {
			out = append(out, p)
		}
	}
	return out
}

// AddRecent 把文件放到最近列表最前面。
func (s *Store) AddRecent(path string) error {
	s.prefsMu.Lock()
	defer s.prefsMu.Unlock()
	if abs, err := filepath.Abs(path); err == nil {
		path = abs
	}
	list := []string{path}
	for _, p := range s.Recent() {
		if !strings.EqualFold(p, path) && len(list) < maxRecent {
			list = append(list, p)
		}
	}
	return s.writeRecent(list)
}

// RemoveRecent 从最近列表删除一个文件；path 为空时清空整个列表。
func (s *Store) RemoveRecent(path string) error {
	s.prefsMu.Lock()
	defer s.prefsMu.Unlock()
	list := []string{}
	if path != "" {
		for _, p := range s.Recent() {
			if !strings.EqualFold(p, path) {
				list = append(list, p)
			}
		}
	}
	return s.writeRecent(list)
}

func (s *Store) writeRecent(list []string) error {
	b, _ := json.MarshalIndent(list, "", "  ")
	return writeAtomic(s.recentPath(), b)
}

// writeAtomic 先写临时文件再替换，不做备份（用于程序自己的数据文件）。
func writeAtomic(path string, data []byte) error {
	f, err := os.CreateTemp(filepath.Dir(path), filepath.Base(path)+".*.tmp")
	if err != nil {
		return err
	}
	tmp := f.Name()
	if _, err = f.Write(data); err == nil {
		err = f.Close()
	} else {
		f.Close()
	}
	if err == nil {
		err = os.Rename(tmp, path)
	}
	if err != nil {
		os.Remove(tmp)
	}
	return err
}
