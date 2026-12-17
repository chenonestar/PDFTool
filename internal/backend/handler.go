package backend

import (
	"encoding/json"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"sync/atomic"
	"time"

	"pdftool/internal/ocr"
	"pdftool/internal/office"
)

// Server 把后端能力以 /api/ 下的 HTTP 接口暴露给前端。
// 二进制数据（PDF、字体）一律走这里，不经过 Wails 绑定的 base64 JSON。
type Server struct {
	Store        *Store
	Fonts        *FontIndex
	StartupFiles []string
	Version      string      // 程序版本（“关于”里显示）
	OCR          *ocr.Engine // 可为 nil
	Office       *office.Converter
	Started      time.Time // 进程启动时间（用来算启动用时）

	readyMs atomic.Int64 // 从进程启动到界面第一次显示出来的毫秒数
}

func (s *Server) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	w.Header().Set("Cache-Control", "no-store")
	if strings.HasPrefix(r.URL.Path, "/api/ocr/") {
		s.serveOCR(w, r)
		return
	}
	if strings.HasPrefix(r.URL.Path, "/api/office") {
		s.serveOffice(w, r)
		return
	}
	switch r.URL.Path {
	case "/api/file":
		s.getFile(w, r)
	case "/api/save":
		s.save(w, r)
	case "/api/write":
		s.writeNew(w, r)
	case "/api/newdir":
		s.newDir(w, r)
	case "/api/fonts":
		writeJSON(w, s.Fonts.Faces())
	case "/api/font":
		s.getFont(w, r)
	case "/api/settings":
		s.settings(w, r)
	case "/api/recent":
		s.recent(w, r)
	case "/api/lib":
		s.library(w, r)
	case "/api/lib/file":
		s.libraryFile(w, r)
	case "/api/about":
		writeJSON(w, s.about())
	case "/api/ready":
		// 界面第一次显示出来时前端调用一次，记下启动用时
		if r.Method == http.MethodPost && !s.Started.IsZero() {
			s.readyMs.CompareAndSwap(0, time.Since(s.Started).Milliseconds())
		}
		w.WriteHeader(http.StatusNoContent)
	case "/api/startup":
		files := s.StartupFiles
		if files == nil {
			files = []string{}
		}
		writeJSON(w, files)
	default:
		http.NotFound(w, r)
	}
}

func (s *Server) getFile(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodGet {
		http.Error(w, "method", http.StatusMethodNotAllowed)
		return
	}
	p := r.URL.Query().Get("path")
	if p == "" {
		http.Error(w, "缺少 path", http.StatusBadRequest)
		return
	}
	f, err := os.Open(p)
	if err != nil {
		http.Error(w, err.Error(), http.StatusNotFound)
		return
	}
	defer f.Close()
	st, err := f.Stat()
	if err != nil || st.IsDir() {
		http.Error(w, "不是文件", http.StatusBadRequest)
		return
	}
	w.Header().Set("Content-Type", "application/pdf")
	http.ServeContent(w, r, filepath.Base(p), st.ModTime(), f)
}

func (s *Server) save(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodPost {
		http.Error(w, "method", http.StatusMethodNotAllowed)
		return
	}
	p := r.URL.Query().Get("path")
	if p == "" {
		http.Error(w, "缺少 path", http.StatusBadRequest)
		return
	}
	defer r.Body.Close()
	backup, err := s.Store.Save(p, r.Body)
	if err != nil {
		http.Error(w, err.Error(), http.StatusInternalServerError)
		return
	}
	writeJSON(w, map[string]string{"path": p, "backup": backup})
}

func (s *Server) getFont(w http.ResponseWriter, r *http.Request) {
	face, ok := s.Fonts.Lookup(r.URL.Query().Get("id"))
	if !ok {
		http.NotFound(w, r)
		return
	}
	f, err := os.Open(face.File)
	if err != nil {
		http.Error(w, err.Error(), http.StatusNotFound)
		return
	}
	defer f.Close()
	st, _ := f.Stat()
	w.Header().Set("Content-Type", "application/octet-stream")
	http.ServeContent(w, r, filepath.Base(face.File), st.ModTime(), f)
}

func (s *Server) settings(w http.ResponseWriter, r *http.Request) {
	if r.Method == http.MethodPost {
		var st Settings
		if err := json.NewDecoder(r.Body).Decode(&st); err != nil {
			http.Error(w, err.Error(), http.StatusBadRequest)
			return
		}
		if err := s.Store.SaveSettings(st); err != nil {
			http.Error(w, err.Error(), http.StatusInternalServerError)
			return
		}
	}
	writeJSON(w, s.Store.LoadSettings())
}

// GET 列表；POST ?path= 添加；DELETE ?path= 删除一项，不带 path 清空
func (s *Server) recent(w http.ResponseWriter, r *http.Request) {
	var err error
	switch r.Method {
	case http.MethodPost:
		if p := r.URL.Query().Get("path"); p != "" {
			err = s.Store.AddRecent(p)
		}
	case http.MethodDelete:
		err = s.Store.RemoveRecent(r.URL.Query().Get("path"))
	}
	if err != nil {
		http.Error(w, err.Error(), http.StatusInternalServerError)
		return
	}
	writeJSON(w, s.Store.Recent())
}

func writeJSON(w http.ResponseWriter, v any) {
	w.Header().Set("Content-Type", "application/json; charset=utf-8")
	_ = json.NewEncoder(w).Encode(v)
}

// writeNew 写入新文件（不覆盖，同名时自动编号），返回实际路径。
func (s *Server) newDir(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodPost {
		http.Error(w, "method", http.StatusMethodNotAllowed)
		return
	}
	p := r.URL.Query().Get("path")
	if p == "" {
		http.Error(w, "缺少 path", http.StatusBadRequest)
		return
	}
	out, err := s.Store.NewDir(p)
	if err != nil {
		http.Error(w, err.Error(), http.StatusInternalServerError)
		return
	}
	writeJSON(w, map[string]string{"path": out})
}

func (s *Server) writeNew(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodPost {
		http.Error(w, "method", http.StatusMethodNotAllowed)
		return
	}
	p := r.URL.Query().Get("path")
	if p == "" {
		http.Error(w, "缺少 path", http.StatusBadRequest)
		return
	}
	defer r.Body.Close()
	out, err := s.Store.WriteNew(p, r.Body)
	if err != nil {
		http.Error(w, err.Error(), http.StatusInternalServerError)
		return
	}
	writeJSON(w, map[string]string{"path": out})
}
