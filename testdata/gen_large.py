"""生成大文件测试样本（阶段 8 性能测试），输出到 testdata/large/（不入库）。

- 08-大文件-100MB.pdf：190 页，每页一张约 550 KB 的照片（模拟扫描件、图片很多的文件）加几段文字
- 08-大文件-3000页.pdf：3000 页文字，带两级书签

依赖同 gen_samples.py（reportlab、pypdf、Pillow、AR PL UMing 字体、python-docx）。
用法：python3 testdata/gen_large.py
"""
import io
import os
import random
import sys

from PIL import Image, ImageDraw, ImageFilter

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import gen_samples as g  # noqa: E402

OUT = os.path.join(g.HERE, "large")


def photos(pages=190):
    from reportlab.lib.pagesizes import A4
    from reportlab.lib.utils import ImageReader
    from reportlab.pdfbase import pdfmetrics
    from reportlab.pdfbase.ttfonts import TTFont
    from reportlab.pdfgen import canvas
    pdfmetrics.registerFont(TTFont("UMing", "/usr/share/fonts/truetype/arphic/uming.ttc", subfontIndex=0))
    c = canvas.Canvas(os.path.join(OUT, "08-大文件-100MB.pdf"), pagesize=A4)
    rnd = random.Random(1)
    for n in range(pages):
        # 带噪点的彩色图：JPEG 压不小，每张约 550 KB（和手机照片、彩色扫描差不多）
        w, h = 1400, 1000
        im = Image.effect_noise((w // 4, h // 4), 60).convert("RGB").resize((w, h))
        d = ImageDraw.Draw(im)
        for _ in range(30):
            x, y = rnd.randrange(w), rnd.randrange(h)
            d.ellipse([x, y, x + rnd.randrange(50, 300), y + rnd.randrange(50, 300)],
                      fill=tuple(rnd.randrange(256) for _ in range(3)))
        im = Image.blend(im.filter(ImageFilter.GaussianBlur(1)), Image.effect_noise((w, h), 25).convert("RGB"), 0.25)
        buf = io.BytesIO()
        im.save(buf, "JPEG", quality=88)
        buf.seek(0)
        c.setFont("UMing", 16)
        c.drawString(72, 790, "第 %d 页 / 共 %d 页（图片页）" % (n + 1, pages))
        c.drawImage(ImageReader(buf), 60, 360, 475, 340)
        c.setFont("UMing", 11)
        y = 330
        for k in range(4):
            t = g.PARAS[(n + k) % len(g.PARAS)]
            for i in range(0, len(t), 38):
                c.drawString(72, y, t[i:i + 38])
                y -= 17
            y -= 8
            if y < 80:
                break
        c.showPage()
    c.save()


def main():
    os.makedirs(OUT, exist_ok=True)
    photos()
    print("ok 08 大文件 100MB")
    g.OUT = OUT
    g.large(3000)
    os.replace(os.path.join(OUT, "07-大文件-3000页.pdf"), os.path.join(OUT, "08-大文件-3000页.pdf"))
    print("ok 08 大文件 3000 页")
    for f in sorted(os.listdir(OUT)):
        print("%8.1f MB  %s" % (os.path.getsize(os.path.join(OUT, f)) / 1048576, f))


if __name__ == "__main__":
    main()
