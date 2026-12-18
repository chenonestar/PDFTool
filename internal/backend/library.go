package backend

import (
	"bytes"
	"errors"
	"fmt"
	"io"
	"net/http"
	"os"
	"path/filepath"
	"runtime"
	"runtime/debug"
	"sort"
	"strings"
	"time"
)

// 签名库（data/signatures）、图章库（data/stamps）：存 PNG / JPEG 图片，文件名就是显示的名字。

// LibItem 是库里的一张图片。
type LibItem struct {
	Name string `json:"name"`
	Size int64  `json:"size"`
	Time int64  `json:"time"` // 修改时间（毫秒）
}

const libMaxBytes = 20 << 20

var libKinds = map[string]bool{"signatures": true, "stamps": true}

var errLibKind = errors.New("未知的库")

func (s *Store) libDir(kind string) (string, error) {
	if !libKinds[kind] {
		return "", errLibKind
	}
	return filepath.Join(s.DataDir, kind), nil
}

// libName 检查文件名：只能是库目录下的一个图片文件，不能带路径。
func libName(name string) (string, error) {
	if name == "" || name != filepath.Base(name) || strings.ContainsAny(name, `/\:*?"<>|`) || strings.HasPrefix(name, ".") {
		return "", fmt.Errorf("文件名不合法：%s", name)
	}
	switch strings.ToLower(filepath.Ext(name)) {
	case ".png", ".jpg", ".jpeg":
		return name, nil
	}
	return "", fmt.Errorf("只支持 PNG、JPEG 图片：%s", name)
}

// LibList 列出库里的图片，按添加时间先后排列。
func (s *Store) LibList(kind string) ([]LibItem, error) {
	dir, err := s.libDir(kind)
	if err != nil {
		return nil, err
	}
	entries, err := os.ReadDir(dir)
	if err != nil && !errors.Is(err, os.ErrNotExist) {
		return nil, err
	}
	items := []LibItem{}
	for _, e := range entries {
		if e.IsDir() {
			continue
		}
		if _, err := libName(e.Name()); err != nil {
			continue
		}
		info, err := e.Info()
		if err != nil {
			continue
		}
		items = append(items, LibItem{Name: e.Name(), Size: info.Size(), Time: info.ModTime().UnixMilli()})
	}
	sort.SliceStable(items, func(i, j int) bool {
		if items[i].Time != items[j].Time {
			return items[i].Time < items[j].Time
		}
		return items[i].Name < items[j].Name
	})
	return items, nil
}

// LibAdd 存一张图片；同名时自动编号，返回实际的文件名。
func (s *Store) LibAdd(kind, name string, r io.Reader) (string, error) {
	dir, err := s.libDir(kind)
	if err != nil {
		return "", err
	}
	if name, err = libName(name); err != nil {
		return "", err
	}
	if err := os.MkdirAll(dir, 0o755); err != nil {
		return "", err
	}
	data, err := io.ReadAll(io.LimitReader(r, libMaxBytes+1))
	if err != nil {
		return "", err
	}
	if len(data) > libMaxBytes {
		return "", errors.New("图片太大（超过 20 MB）")
	}
	if len(data) == 0 {
		return "", errors.New("图片是空的")
	}
	p, err := s.WriteNew(filepath.Join(dir, name), bytes.NewReader(data))
	if err != nil {
		return "", err
	}
	return filepath.Base(p), nil
}

// LibDelete 删除库里的一张图片。
func (s *Store) LibDelete(kind, name string) error {
	dir, err := s.libDir(kind)
	if err != nil {
		return err
	}
	if name, err = libName(name); err != nil {
		return err
	}
	err = os.Remove(filepath.Join(dir, name))
	if errors.Is(err, os.ErrNotExist) {
		return nil
	}
	return err
}

// LibPath 返回库里一张图片的完整路径。
func (s *Store) LibPath(kind, name string) (string, error) {
	dir, err := s.libDir(kind)
	if err != nil {
		return "", err
	}
	if name, err = libName(name); err != nil {
		return "", err
	}
	return filepath.Join(dir, name), nil
}

// GET ?kind= 列表；POST ?kind=&name= 添加（请求体是图片）；DELETE ?kind=&name= 删除
func (s *Server) library(w http.ResponseWriter, r *http.Request) {
	q := r.URL.Query()
	kind := q.Get("kind")
	switch r.Method {
	case http.MethodGet:
	case http.MethodPost:
		defer r.Body.Close()
		name, err := s.Store.LibAdd(kind, q.Get("name"), r.Body)
		if err != nil {
			http.Error(w, err.Error(), http.StatusBadRequest)
			return
		}
		writeJSON(w, map[string]string{"name": name})
		return
	case http.MethodDelete:
		if err := s.Store.LibDelete(kind, q.Get("name")); err != nil {
			http.Error(w, err.Error(), http.StatusBadRequest)
			return
		}
	default:
		http.Error(w, "method", http.StatusMethodNotAllowed)
		return
	}
	items, err := s.Store.LibList(kind)
	if err != nil {
		http.Error(w, err.Error(), http.StatusBadRequest)
		return
	}
	writeJSON(w, items)
}

func (s *Server) libraryFile(w http.ResponseWriter, r *http.Request) {
	q := r.URL.Query()
	p, err := s.Store.LibPath(q.Get("kind"), q.Get("name"))
	if err != nil {
		http.Error(w, err.Error(), http.StatusBadRequest)
		return
	}
	f, err := os.Open(p)
	if err != nil {
		http.NotFound(w, r)
		return
	}
	defer f.Close()
	st, err := f.Stat()
	if err != nil || st.IsDir() {
		http.NotFound(w, r)
		return
	}
	ct := "image/png"
	if ext := strings.ToLower(filepath.Ext(p)); ext == ".jpg" || ext == ".jpeg" {
		ct = "image/jpeg"
	}
	w.Header().Set("Content-Type", ct)
	http.ServeContent(w, r, filepath.Base(p), st.ModTime(), f)
}

// About 是“关于”里显示的程序信息。
type About struct {
	Version   string        `json:"version"`
	Commit    string        `json:"commit"`
	BuildTime string        `json:"buildTime"`
	Modified  bool          `json:"modified"`
	Go        string        `json:"go"`
	Platform  string        `json:"platform"`
	DataDir   string        `json:"dataDir"`
	Wails     string        `json:"wails"`
	StartupMs int64         `json:"startupMs"` // 本次启动用时（毫秒），0 表示不知道
	Startup   []StartupMark `json:"startup"`   // 启动各阶段结束的时间点
}

func (s *Server) about() About {
	a := About{Version: s.Version, Go: runtime.Version(), Platform: runtime.GOOS + "/" + runtime.GOARCH, DataDir: s.Store.DataDir, Startup: s.Startup.Marks()}
	if n := len(a.Startup); n > 0 {
		a.StartupMs = a.Startup[n-1].At
	}
	if bi, ok := debug.ReadBuildInfo(); ok {
		for _, kv := range bi.Settings {
			switch kv.Key {
			case "vcs.revision":
				a.Commit = kv.Value
			case "vcs.time":
				if t, err := time.Parse(time.RFC3339, kv.Value); err == nil {
					a.BuildTime = t.Local().Format("2006-01-02 15:04")
				}
			case "vcs.modified":
				a.Modified = kv.Value == "true"
			}
		}
		for _, d := range bi.Deps {
			if d.Path == "github.com/wailsapp/wails/v2" {
				a.Wails = d.Version
			}
		}
	}
	return a
}
