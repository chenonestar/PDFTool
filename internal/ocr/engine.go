package ocr

import (
	"fmt"
	"os"
	"path/filepath"
	"sync"
)

// 发布目录 ocr/ 下的文件。
const (
	DetFile  = "det.onnx"
	RecFile  = "rec.onnx"
	KeysFile = "keys.txt"
)

// Engine 是懒加载的 OCR 推理引擎：第一次识别时才加载运行库和模型。
type Engine struct {
	Dir     string // ocr/ 目录
	Threads int    // 每个模型的线程数，0 = ONNX Runtime 默认（物理核数）

	loadOnce sync.Once
	loadErr  error
	o        *ort
	det, rec *session
	runMu    sync.Mutex // 同一时间只跑一个模型，避免线程争抢
}

// Status 给前端判断 OCR 能不能用。
type Status struct {
	Available bool   `json:"available"` // 文件齐全
	Loaded    bool   `json:"loaded"`
	Version   string `json:"version,omitempty"`
	Error     string `json:"error,omitempty"`
}

// Missing 返回 ocr/ 下缺少的文件。
func (e *Engine) Missing() []string {
	var miss []string
	for _, f := range []string{libName, DetFile, RecFile, KeysFile} {
		if st, err := os.Stat(filepath.Join(e.Dir, f)); err != nil || st.IsDir() {
			miss = append(miss, f)
		}
	}
	return miss
}

func (e *Engine) Status() Status {
	st := Status{}
	if miss := e.Missing(); len(miss) > 0 {
		st.Error = fmt.Sprintf("程序目录的 ocr 文件夹里缺少：%v", miss)
		return st
	}
	st.Available = true
	if e.o != nil {
		st.Loaded = true
		st.Version = e.o.version
	}
	if e.loadErr != nil {
		st.Error = e.loadErr.Error()
	}
	return st
}

// Load 加载运行库和两个模型（只做一次，出错后也不再重试）。
func (e *Engine) Load() error {
	e.loadOnce.Do(func() { e.loadErr = e.load() })
	return e.loadErr
}

func (e *Engine) load() error {
	if miss := e.Missing(); len(miss) > 0 {
		return fmt.Errorf("程序目录的 ocr 文件夹里缺少：%v", miss)
	}
	o, err := loadORT(filepath.Join(e.Dir, libName))
	if err != nil {
		return err
	}
	open := func(name string) (*session, error) {
		b, err := os.ReadFile(filepath.Join(e.Dir, name))
		if err != nil {
			return nil, err
		}
		s, err := o.newSession(b, e.Threads)
		if err != nil {
			return nil, fmt.Errorf("%s：%w", name, err)
		}
		return s, nil
	}
	if e.det, err = open(DetFile); err != nil {
		return err
	}
	if e.rec, err = open(RecFile); err != nil {
		return err
	}
	e.o = o
	return nil
}

// Keys 读字典（每行一个字）。
func (e *Engine) Keys() ([]byte, error) {
	return os.ReadFile(filepath.Join(e.Dir, KeysFile))
}

// PP-OCR 检测模型的输入归一化（ImageNet 均值方差，BGR 顺序）。
var (
	detMean = [3]float32{0.485, 0.456, 0.406}
	detStd  = [3]float32{0.229, 0.224, 0.225}
)

// Detect 跑文字检测。rgb 是已缩放到 w×h（32 的倍数）的 RGB 图；
// 返回每个像素是文字的概率 ×255。
func (e *Engine) Detect(rgb []byte, w, h int) ([]byte, error) {
	if err := e.Load(); err != nil {
		return nil, err
	}
	if w <= 0 || h <= 0 || w%32 != 0 || h%32 != 0 || len(rgb) != w*h*3 {
		return nil, fmt.Errorf("检测输入尺寸不对：%d×%d，%d 字节", w, h, len(rgb))
	}
	plane := w * h
	in := make([]float32, 3*plane)
	for i := 0; i < plane; i++ {
		// 通道 0/1/2 = B/G/R
		for c := 0; c < 3; c++ {
			in[c*plane+i] = (float32(rgb[i*3+2-c])/255 - detMean[c]) / detStd[c]
		}
	}
	e.runMu.Lock()
	out, dims, err := e.det.run(in, []int64{1, 3, int64(h), int64(w)})
	e.runMu.Unlock()
	if err != nil {
		return nil, err
	}
	if len(out) != plane {
		return nil, fmt.Errorf("检测输出尺寸不对：%v", dims)
	}
	prob := make([]byte, plane)
	for i, v := range out {
		prob[i] = byte(clamp01(v)*255 + 0.5)
	}
	return prob, nil
}

// RecResult 是一批文字行每个时间步概率最大的字（CTC 解码在前端做）。
type RecResult struct {
	T    int       // 每行的时间步数
	Idx  []int32   // n×T，字典下标（0 = 空白）
	Prob []float32 // n×T
}

// Recognize 跑文字识别。rgb 是 n 张 h×w 的 RGB 图（拉正后的文字行，右边补灰）。
func (e *Engine) Recognize(rgb []byte, n, h, w int) (*RecResult, error) {
	if err := e.Load(); err != nil {
		return nil, err
	}
	if n <= 0 || h <= 0 || w <= 0 || len(rgb) != n*h*w*3 {
		return nil, fmt.Errorf("识别输入尺寸不对：%d×%d×%d，%d 字节", n, h, w, len(rgb))
	}
	plane := h * w
	in := make([]float32, n*3*plane)
	for j := 0; j < n; j++ {
		src := rgb[j*plane*3:]
		dst := in[j*3*plane:]
		for i := 0; i < plane; i++ {
			for c := 0; c < 3; c++ {
				dst[c*plane+i] = float32(src[i*3+2-c])/127.5 - 1
			}
		}
	}
	e.runMu.Lock()
	out, dims, err := e.rec.run(in, []int64{int64(n), 3, int64(h), int64(w)})
	e.runMu.Unlock()
	if err != nil {
		return nil, err
	}
	if len(dims) != 3 || dims[0] != int64(n) {
		return nil, fmt.Errorf("识别输出尺寸不对：%v", dims)
	}
	T, C := int(dims[1]), int(dims[2])
	r := &RecResult{T: T, Idx: make([]int32, n*T), Prob: make([]float32, n*T)}
	for k := 0; k < n*T; k++ {
		row := out[k*C : (k+1)*C]
		best, bp := 0, row[0]
		for c := 1; c < C; c++ {
			if row[c] > bp {
				best, bp = c, row[c]
			}
		}
		r.Idx[k] = int32(best)
		r.Prob[k] = bp
	}
	return r, nil
}

func clamp01(v float32) float32 {
	if v < 0 {
		return 0
	}
	if v > 1 {
		return 1
	}
	return v
}
