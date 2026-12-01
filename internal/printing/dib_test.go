package printing

import "testing"

func TestSplitBandsCoverWithoutGaps(t *testing.T) {
	for _, c := range [][3]int{{3508, 7016, 256}, {3338, 6675, 256}, {100, 37, 30}, {10, 10, 256}} {
		bs := splitBands(c[0], c[1], c[2])
		if bs[0].r0 != 0 || bs[0].d0 != 0 || bs[len(bs)-1].r1 != c[0] || bs[len(bs)-1].d1 != c[1] {
			t.Fatalf("%v: ends %+v %+v", c, bs[0], bs[len(bs)-1])
		}
		for i := 1; i < len(bs); i++ {
			if bs[i].d0 != bs[i-1].d1 {
				t.Fatalf("%v: gap between bands %d and %d", c, i-1, i)
			}
		}
	}
}

func TestBandDIBBottomUpAndPadding(t *testing.T) {
	// 3×2 的图：第一行全是 1，第二行全是 2（BGRA）
	w := 3
	src := []byte{1, 1, 1, 255, 1, 1, 1, 255, 1, 1, 1, 255, 2, 2, 2, 255, 2, 2, 2, 255, 2, 2, 2, 255}
	out := bandDIB(src, w, 0, 2)
	stride := dibStride(w) // 9 → 12
	if stride != 12 || len(out) != 24 {
		t.Fatalf("stride %d len %d", stride, len(out))
	}
	if out[0] != 2 || out[stride] != 1 {
		t.Fatalf("not bottom-up: %v", out)
	}
	if out[9] != 0 || out[10] != 0 || out[11] != 0 {
		t.Fatalf("padding not zero: %v", out)
	}
}

func TestScaledBandDIB(t *testing.T) {
	w, h := 2, 2
	src := []byte{10, 0, 0, 255, 20, 0, 0, 255, 30, 0, 0, 255, 40, 0, 0, 255}
	out := scaledBandDIB(src, w, h, 4, 4, 0, 4)
	stride := dibStride(4)
	// 最后一个 DIB 行是纸上第一行：10 10 20 20
	top := out[3*stride:]
	if top[0] != 10 || top[3] != 10 || top[6] != 20 || top[9] != 20 {
		t.Fatalf("top row %v", top[:12])
	}
	if out[0] != 30 || out[9] != 40 {
		t.Fatalf("bottom row %v", out[:12])
	}
}
