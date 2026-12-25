"""生成损坏文件样本到 testdata/manual/08-损坏文件/（入库，手工测试和自动测试都用）。

由 testdata/manual 里的正常样本改造，只用标准库。用法：python3 testdata/gen_bad.py
"""
import os
import re

HERE = os.path.dirname(os.path.abspath(__file__))
M = os.path.join(HERE, "manual")
OUT = os.path.join(M, "08-损坏文件")


def read(name):
    with open(os.path.join(M, name), "rb") as f:
        return f.read()


def write(name, data):
    with open(os.path.join(OUT, name), "wb") as f:
        f.write(data)


def pdf(objs, trailer=b""):
    out, off = b"%PDF-1.7\n", []
    for i, x in enumerate(objs, 1):
        off.append(len(out))
        out += b"%d 0 obj\n" % i + x + b"\nendobj\n"
    pos = len(out)
    out += b"xref\n0 %d\n0000000000 65535 f \n" % (len(objs) + 1) + b"".join(b"%010d 00000 n \n" % x for x in off)
    return out + b"trailer\n<</Size %d/Root 1 0 R%s>>\nstartxref\n%d\n%%%%EOF\n" % (len(objs) + 1, trailer, pos)


def stream(d, extra=b""):
    return b"<<%s/Length %d>>stream\n" % (extra, len(d)) + d + b"\nendstream"


FONT = b"/Font<</F1<</Type/Font/Subtype/Type1/BaseFont/Helvetica>>>>"


def page(n, content, res=b""):
    return [b"<</Type/Page/Parent 2 0 R/MediaBox[0 0 420 300]/Resources<<" + FONT + res + b">>/Contents %d 0 R>>" % (n + 1), stream(content)]


def text(t):
    return b"BT /F1 28 Tf 60 200 Td (" + t + b") Tj ET"


def main():
    os.makedirs(OUT, exist_ok=True)
    write("01-空文件.pdf", b"")
    write("02-其实是图片.pdf", read(os.path.join("07-图片", sorted(f for f in os.listdir(os.path.join(M, "07-图片")) if f.endswith((".png", ".jpg")))[0])))
    write("03-其实是网页.pdf", "<!DOCTYPE html><html><body>404 找不到页面</body></html>".encode())
    link = read("08-链接.pdf")
    write("04-只下载了一半.pdf", link[: len(link) // 2])
    # 少了结尾的目录信息，正文都在：能修复，内容完整
    seal = read("07-红章.pdf")
    write("05-结尾缺失.pdf", seal[: seal.rindex(b"startxref") - 200])
    # 页面清单坏了，页面本身还在：按还在的页面重建
    kids = [b"<</Type/Catalog/Pages 99 0 R>>", b"null"]
    objs = kids + page(3, text(b"Page One")) + page(5, text(b"Page Two")) + page(7, text(b"Page Three"))
    write("06-页面清单丢失.pdf", pdf(objs))
    # 第 2 页的内容读不出来，其余正常
    objs = [b"<</Type/Catalog/Pages 2 0 R>>", b"<</Type/Pages/Kids[3 0 R 5 0 R 7 0 R]/Count 3>>"]
    objs += page(3, text(b"Page One")) + page(5, b"q " * 20000 + text(b"Page Two")) + page(7, text(b"Page Three"))
    write("07-第2页损坏.pdf", pdf(objs))
    write("08-证书加密.pdf", pdf([b"<</Type/Catalog/Pages 2 0 R>>", b"<</Type/Pages/Kids[3 0 R]/Count 1>>"] + page(3, text(b"Secret")) + [b"<</Filter/Adobe.PubSec/SubFilter/adbe.pkcs7.s5/V 4/Length 128>>"], b"/Encrypt 5 0 R/ID[(a)(b)]"))
    # 图形互相引用成死循环：能看，但修改时 MuPDF 会无限递归，要提前拦住
    loop = b"<</Type/XObject/Subtype/Form/BBox[0 0 420 300]/Resources<</XObject<</X 5 0 R>>>>/Length 11>>stream\n/X Do /X Do\nendstream"
    objs = [b"<</Type/Catalog/Pages 2 0 R>>", b"<</Type/Pages/Kids[3 0 R]/Count 1>>"] + page(3, text(b"Loop") + b" /X Do", b"/XObject<</X 5 0 R>>") + [loop]
    write("09-图形死循环.pdf", pdf(objs))
    # 有一个对象读不出来：以前能打开、能改，但怎么都存不了
    good = pdf([b"<</Type/Catalog/Pages 2 0 R>>", b"<</Type/Pages/Kids[3 0 R]/Count 1>>"] + page(3, text(b"Save me")) + [b"<</A 1/B 2/Pad (xxxxxxxxxxxx)>>"])
    write("10-有一处乱码.pdf", good.replace(b"<</A 1/B 2/Pad (xxxxxxxxxxxx)>>", b"<</A 1 7 7 7 ]]>)/B 2/Pad (xxxx"))
    for f in sorted(os.listdir(OUT)):
        print("%8d  %s" % (os.path.getsize(os.path.join(OUT, f)), f))


if __name__ == "__main__":
    main()
