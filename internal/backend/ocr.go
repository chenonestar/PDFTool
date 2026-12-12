package backend

import (
	"encoding/binary"
	"io"
	"math"
	"net/http"
	"strconv"
)

// OCR 推理接口。图片按原始 RGB 字节传，结果也是二进制，不走 JSON/base64。
//
//	GET  /api/ocr/status            能否使用、是否已加载
//	GET  /api/ocr/keys              识别字典（每行一个字）
//	POST /api/ocr/det?w=&h=         body：w×h 的 RGB；返回 w×h 字节的文字概率（×255）
//	POST /api/ocr/rec?n=&h=&w=      body：n 张 h×w 的 RGB；返回 n×T 个 int32 字下标 + n×T 个 float32 概率，头 X-OCR-T = T
func (s *Server) serveOCR(w http.ResponseWriter, r *http.Request) {
	e := s.OCR
	if e == nil {
		http.Error(w, "OCR 不可用", http.StatusNotFound)
		return
	}
	switch r.URL.Path {
	case "/api/ocr/status":
		// 只查状态不加载；?load=1 时先加载（第一次要零点几秒）
		if r.URL.Query().Get("load") == "1" {
			_ = e.Load()
		}
		writeJSON(w, e.Status())
	case "/api/ocr/keys":
		b, err := e.Keys()
		if err != nil {
			http.Error(w, err.Error(), http.StatusNotFound)
			return
		}
		w.Header().Set("Content-Type", "text/plain; charset=utf-8")
		_, _ = w.Write(b)
	case "/api/ocr/det", "/api/ocr/rec":
		if r.Method != http.MethodPost {
			http.Error(w, "method", http.StatusMethodNotAllowed)
			return
		}
		q := r.URL.Query()
		num := func(k string) int { v, _ := strconv.Atoi(q.Get(k)); return v }
		body, err := io.ReadAll(io.LimitReader(r.Body, 256<<20))
		if err != nil {
			http.Error(w, err.Error(), http.StatusBadRequest)
			return
		}
		w.Header().Set("Content-Type", "application/octet-stream")
		if r.URL.Path == "/api/ocr/det" {
			prob, err := e.Detect(body, num("w"), num("h"))
			if err != nil {
				http.Error(w, err.Error(), http.StatusInternalServerError)
				return
			}
			_, _ = w.Write(prob)
			return
		}
		res, err := e.Recognize(body, num("n"), num("h"), num("w"))
		if err != nil {
			http.Error(w, err.Error(), http.StatusInternalServerError)
			return
		}
		out := make([]byte, len(res.Idx)*8)
		for i, v := range res.Idx {
			binary.LittleEndian.PutUint32(out[i*4:], uint32(v))
		}
		off := len(res.Idx) * 4
		for i, v := range res.Prob {
			binary.LittleEndian.PutUint32(out[off+i*4:], math.Float32bits(v))
		}
		w.Header().Set("X-OCR-T", strconv.Itoa(res.T))
		_, _ = w.Write(out)
	default:
		http.NotFound(w, r)
	}
}
