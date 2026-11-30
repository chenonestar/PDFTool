// Package printing 把前端渲染好的页面位图送到 Windows 打印机。
//
// 流程：Begin 弹出系统打印对话框并开始打印任务 → 前端逐页渲染后调用 Page（经 HTTP 传位图）
// → End 结束（或取消）。所有 GDI 调用都在同一个锁定的系统线程上执行。
package printing

import (
	"bytes"
	"encoding/json"
	"errors"
	"fmt"
	"image"
	"image/draw"
	"image/png"
	"io"
	"log"
	"net/http"
	"os"
	"path/filepath"
	"strconv"
	"sync"
)

// 打印日志：每一步都记下来，出问题时用来定位（data/print.log）
var plog = log.New(io.Discard, "", log.LstdFlags)

// SetLogDir 设置打印日志所在目录（程序启动时调用）。日志超过 1MB 时清空重写。
func SetLogDir(dir string) {
	path := filepath.Join(dir, "print.log")
	if st, err := os.Stat(path); err == nil && st.Size() > 1<<20 {
		_ = os.Remove(path)
	}
	if f, err := os.OpenFile(path, os.O_CREATE|os.O_APPEND|os.O_WRONLY, 0o644); err == nil {
		plog = log.New(f, "", log.LstdFlags)
	}
}

func logf(format string, args ...any) { plog.Output(2, fmt.Sprintf(format, args...)) }

// decodePage 把 PNG 解码成 BGRA 像素（Windows 32 位 DIB 的顺序）
func decodePage(data []byte) (px []byte, w, h int, err error) {
	img, err := png.Decode(bytes.NewReader(data))
	if err != nil {
		return nil, 0, 0, fmt.Errorf("页面图片解码失败：%w", err)
	}
	b := img.Bounds()
	rgba := image.NewRGBA(image.Rect(0, 0, b.Dx(), b.Dy()))
	draw.Draw(rgba, rgba.Rect, img, b.Min, draw.Src)
	px = rgba.Pix
	for i := 0; i+3 < len(px); i += 4 {
		px[i], px[i+2] = px[i+2], px[i]
	}
	return px, b.Dx(), b.Dy(), nil
}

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

// Handler 处理 POST /api/print/page?job=&dw=&dh=，请求体是页面的 PNG 图片。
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
		dw, dh := num("dw"), num("dh")
		if dw <= 0 || dh <= 0 {
			http.Error(w, "参数错误", http.StatusBadRequest)
			return
		}
		j, err := getJob(q.Get("job"))
		if err != nil {
			http.Error(w, err.Error(), http.StatusNotFound)
			return
		}
		// 请求体是 PNG（比原始像素小得多）
		data, err := io.ReadAll(io.LimitReader(r.Body, 200<<20))
		if err != nil {
			logf("读取页面数据失败：%v", err)
			http.Error(w, "读取页面数据失败", http.StatusBadRequest)
			return
		}
		px, pw, ph, err := decodePage(data)
		if err != nil {
			logf("%v", err)
			http.Error(w, err.Error(), http.StatusBadRequest)
			return
		}
		logf("任务 %s：收到一页 %d×%d（PNG %d KB），输出大小 %d×%d", j.ID, pw, ph, len(data)/1024, dw, dh)
		if err := j.page(px, pw, ph, dw, dh); err != nil {
			logf("任务 %s：输出页面失败：%v", j.ID, err)
			http.Error(w, err.Error(), http.StatusInternalServerError)
			return
		}
		w.WriteHeader(http.StatusNoContent)
	})
}
