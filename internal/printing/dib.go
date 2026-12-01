package printing

// 把页面像素整理成打印机驱动普遍支持的格式：24 位、自下而上（bottom-up）、每行补齐到 4 字节。
// 一页分成若干横条分别输出，避免一次送一整页大图。

// band 是一条：源图的行 [r0, r1) 画到纸上的行 [d0, d1)（相对页面顶部，打印机像素）
type band struct{ r0, r1, d0, d1 int }

// splitBands 按源图每条最多 maxRows 行切分，纸上位置按比例取整，保证首尾相接、没有缝隙
func splitBands(h, dh, maxRows int) []band {
	var out []band
	for r0 := 0; r0 < h; r0 += maxRows {
		r1 := min(r0+maxRows, h)
		d0 := r0 * dh / h
		d1 := r1 * dh / h
		if d1 > d0 {
			out = append(out, band{r0, r1, d0, d1})
		}
	}
	return out
}

func dibStride(w int) int { return (w*3 + 3) &^ 3 }

// bandDIB 取源图 [r0, r1) 行，生成 24 位自下而上的 DIB 像素。src 是 BGRA。
func bandDIB(src []byte, w, r0, r1 int) []byte {
	stride := dibStride(w)
	rows := r1 - r0
	out := make([]byte, stride*rows)
	for i := 0; i < rows; i++ {
		s := src[(r0+i)*w*4:]
		d := out[(rows-1-i)*stride:] // 自下而上：第一行放在最后
		for x := 0; x < w; x++ {
			d[x*3], d[x*3+1], d[x*3+2] = s[x*4], s[x*4+1], s[x*4+2]
		}
	}
	return out
}

// scaledBandDIB 生成纸上 [d0, d1) 行、宽 dw 的 24 位自下而上 DIB（最近邻缩放），
// 用于驱动不支持缩放输出时的备用方式。
func scaledBandDIB(src []byte, w, h, dw, dh, d0, d1 int) []byte {
	stride := dibStride(dw)
	rows := d1 - d0
	out := make([]byte, stride*rows)
	xs := make([]int, dw)
	for x := range xs {
		xs[x] = min(x*w/dw, w-1) * 4
	}
	for i := 0; i < rows; i++ {
		sy := min((d0+i)*h/dh, h-1)
		s := src[sy*w*4:]
		d := out[(rows-1-i)*stride:]
		for x, sx := range xs {
			d[x*3], d[x*3+1], d[x*3+2] = s[sx], s[sx+1], s[sx+2]
		}
	}
	return out
}
