// Package printing 把前端渲染好的页面位图送到 Windows 打印机。
//
// 流程：Begin 弹出系统打印对话框并开始打印任务 → 前端逐页渲染后调用 Page（经 HTTP 传位图）
// → End 结束（或取消）。所有 GDI 调用都在同一个锁定的系统线程上执行。
package printing

import (
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"strconv"
	"sync"
)

// ErrUnsupported 表示当前平台不支持打印（非 Windows）。
var ErrUnsupported = errors.New("打印只在 Windows 版中可用")

type Options struct {
	DocName string `json:"docName"`
	Pages   int    `json:"pages"`
}

// Job 是一个已开始的打印任务。尺寸单位都是打印机像素。
type Job struct {
	ID     string `json:"id"`
	From   int    `json:"from"` // 打印范围（从 1 开始，含两端）
	To     int    `json:"to"`
	DPIX   int    `json:"dpiX"`
	DPIY   int    `json:"dpiY"`
	PrintW int    `json:"printW"` // 可打印区域
	PrintH int    `json:"printH"`
}

var (
	mu   sync.Mutex
	jobs = map[string]*job{}
	seq  int
)

func newID() string {
	seq++
	return "job" + strconv.Itoa(seq)
}

func getJob(id string) (*job, error) {
	mu.Lock()
	defer mu.Unlock()
	j := jobs[id]
	if j == nil {
		return nil, errors.New("打印任务不存在或已结束")
	}
	return j, nil
}

// Handler 处理 POST /api/print/page?job=&w=&h=&dw=&dh=，请求体是 w×h 的 RGBA 像素。
// dw、dh 是这页在纸上的大小（打印机像素），居中放在可打印区域内。
//
// 另外提供 /api/print/begin、/api/print/end，供浏览器开发模式（没有 Wails 绑定）使用。
func Handler() http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Method != http.MethodPost {
			http.NotFound(w, r)
			return
		}
		switch r.URL.Path {
		case "/api/print/begin":
			var opts Options
			_ = json.NewDecoder(r.Body).Decode(&opts)
			job, err := Begin(opts)
			if err != nil {
				http.Error(w, err.Error(), http.StatusNotImplemented)
				return
			}
			w.Header().Set("Content-Type", "application/json")
			_ = json.NewEncoder(w).Encode(job)
			return
		case "/api/print/end":
			if err := End(r.URL.Query().Get("job"), r.URL.Query().Get("abort") == "1"); err != nil {
				http.Error(w, err.Error(), http.StatusNotFound)
				return
			}
			w.WriteHeader(http.StatusNoContent)
			return
		case "/api/print/page":
		default:
			http.NotFound(w, r)
			return
		}
		q := r.URL.Query()
		num := func(k string) int { n, _ := strconv.Atoi(q.Get(k)); return n }
		pw, ph, dw, dh := num("w"), num("h"), num("dw"), num("dh")
		if pw <= 0 || ph <= 0 || dw <= 0 || dh <= 0 {
			http.Error(w, "参数错误", http.StatusBadRequest)
			return
		}
		j, err := getJob(q.Get("job"))
		if err != nil {
			http.Error(w, err.Error(), http.StatusNotFound)
			return
		}
		px, err := io.ReadAll(io.LimitReader(r.Body, int64(pw)*int64(ph)*4+1))
		if err != nil || len(px) != pw*ph*4 {
			http.Error(w, "位图数据不完整", http.StatusBadRequest)
			return
		}
		if err := j.page(px, pw, ph, dw, dh); err != nil {
			http.Error(w, err.Error(), http.StatusInternalServerError)
			return
		}
		w.WriteHeader(http.StatusNoContent)
	})
}
