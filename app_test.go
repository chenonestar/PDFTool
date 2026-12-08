package main

import "testing"

func TestFitSize(t *testing.T) {
	cases := []struct {
		sw, sh int
		w, h   int
		max    bool
		name   string
	}{
		{1920, 1080, 1280, 860, false, "1920×1080 100%"},
		{1536, 864, 1280, 784, false, "1920×1080 125%"},
		{1280, 720, 1256, 640, false, "1920×1080 150%"},
		{1024, 819, 1000, 739, false, "1280×1024 125%"},
		{1032, 864, 1008, 784, false, "1290×1080 125%"},
		{800, 600, 0, 0, true, "小屏"},
	}
	for _, c := range cases {
		w, h, max := fitSize(c.sw, c.sh)
		if w != c.w || h != c.h || max != c.max {
			t.Errorf("%s: 得到 %d×%d max=%v，应为 %d×%d max=%v", c.name, w, h, max, c.w, c.h, c.max)
		}
	}
}
