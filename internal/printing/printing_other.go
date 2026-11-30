//go:build !windows

package printing

import (
	"fmt"
	"image"
	"image/png"
	"os"
	"path/filepath"
)

// 非 Windows 平台没有打印。开发测试时可以设置环境变量 PDFTOOL_FAKE_PRINTER=<目录>，
// 用一台"假打印机"（A4、600 DPI，四边各留 0.25 英寸）把收到的页面存成 PNG，用来检查渲染尺寸和方向。

type job struct {
	Job
	dir   string
	count int
}

func Begin(opts Options) (*Job, error) {
	dir := os.Getenv("PDFTOOL_FAKE_PRINTER")
	if dir == "" {
		return nil, ErrUnsupported
	}
	if err := os.MkdirAll(dir, 0o755); err != nil {
		return nil, err
	}
	const dpi = 600
	j := &job{dir: dir, Job: Job{From: 1, To: max(opts.Pages, 1), DPIX: dpi, DPIY: dpi, PrintW: int((8.27 - 0.5) * dpi), PrintH: int((11.69 - 0.5) * dpi)}}
	mu.Lock()
	j.ID = newID()
	jobs[j.ID] = j
	mu.Unlock()
	return &j.Job, nil
}

func (j *job) page(px []byte, w, h, dw, dh int) error {
	j.count++
	// px 是 BGRA，存 PNG 前换回 RGBA
	for i := 0; i+3 < len(px); i += 4 {
		px[i], px[i+2] = px[i+2], px[i]
	}
	img := &image.NRGBA{Pix: px, Stride: w * 4, Rect: image.Rect(0, 0, w, h)}
	f, err := os.Create(filepath.Join(j.dir, fmt.Sprintf("%s-p%03d-%dx%d-on-%dx%d.png", j.ID, j.count, w, h, dw, dh)))
	if err != nil {
		return err
	}
	defer f.Close()
	return png.Encode(f, img)
}

func End(id string, abort bool) error {
	if _, err := getJob(id); err != nil {
		return err
	}
	mu.Lock()
	delete(jobs, id)
	mu.Unlock()
	return nil
}
