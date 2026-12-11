package ocr

import (
	"os"
	"path/filepath"
	"testing"
)

// 需要 ocr 目录（运行库 + 模型），默认 build/ocr，可用 PDFTOOL_OCR_DIR 指定；没有就跳过。
func testEngine(t *testing.T) *Engine {
	dir := os.Getenv("PDFTOOL_OCR_DIR")
	if dir == "" {
		dir = filepath.Join("..", "..", "build", "ocr")
	}
	e := &Engine{Dir: dir}
	if miss := e.Missing(); len(miss) > 0 {
		t.Skipf("没有 OCR 文件 %v（%s）", miss, dir)
	}
	if err := e.Load(); err != nil {
		t.Fatal(err)
	}
	return e
}

func TestEngine(t *testing.T) {
	e := testEngine(t)
	t.Log("ONNX Runtime", e.Status().Version)
	// 白底上画一条黑横杠：检测应在横杠处给出高概率，空白处低
	w, h := 256, 96
	img := make([]byte, w*h*3)
	for i := range img {
		img[i] = 255
	}
	for y := 40; y < 56; y++ {
		for x := 40; x < 216; x += 12 {
			for dx := 0; dx < 8; dx++ {
				for c := 0; c < 3; c++ {
					img[(y*w+x+dx)*3+c] = 0
				}
			}
		}
	}
	prob, err := e.Detect(img, w, h)
	if err != nil {
		t.Fatal(err)
	}
	if len(prob) != w*h {
		t.Fatalf("len %d", len(prob))
	}
	if prob[5*w+5] > 50 {
		t.Errorf("空白处概率 %d", prob[5*w+5])
	}
	if _, err := e.Detect(img[:10], w, h); err == nil {
		t.Error("尺寸不对应报错")
	}
	// 识别：两张全白的行，应该几乎全是空白
	rw := 160
	rec := make([]byte, 2*48*rw*3)
	for i := range rec {
		rec[i] = 255
	}
	r, err := e.Recognize(rec, 2, 48, rw)
	if err != nil {
		t.Fatal(err)
	}
	if r.T <= 0 || len(r.Idx) != 2*r.T {
		t.Fatalf("T=%d len=%d", r.T, len(r.Idx))
	}
	blank := 0
	for _, v := range r.Idx {
		if v == 0 {
			blank++
		}
	}
	if blank < len(r.Idx)*9/10 {
		t.Errorf("白图识别出 %d/%d 个非空白", len(r.Idx)-blank, len(r.Idx))
	}
}

// 在新协程里、不同的调用深度下跑模型，让调用途中发生栈增长（协程栈会被搬到新地址）。
// 传给 C 的出参如果留在栈上，就会出现 “NULL input supplied”。
func TestStackGrowth(t *testing.T) {
	e := testEngine(t)
	rgb := make([]byte, 48*64*3)
	for i := range rgb {
		rgb[i] = 255
	}
	var deep func(n int) error
	deep = func(n int) error {
		var pad [64]byte // 每层占点栈
		if n > 0 {
			err := deep(n - 1)
			pad[0]++
			return err
		}
		_, err := e.Recognize(rgb, 1, 48, 64)
		return err
	}
	for depth := 0; depth < 120; depth++ {
		errc := make(chan error, 1)
		go func() { errc <- deep(depth) }()
		if err := <-errc; err != nil {
			t.Fatalf("深度 %d：%v", depth, err)
		}
	}
}
