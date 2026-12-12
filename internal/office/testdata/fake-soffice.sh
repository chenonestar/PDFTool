#!/bin/sh
# 测试用的假 soffice：把 --outdir 后面的目录里写一个「原文件名.pdf」。
# 文件名里含「密码」时模拟有密码的文件，含「坏」时模拟打不开。
out=""
src=""
while [ $# -gt 0 ]; do
  case "$1" in
    --outdir) out="$2"; shift ;;
    -*) ;;
    *) src="$1" ;;
  esac
  shift
done
case "$src" in
  *密码*) echo "Error: source file could not be loaded (password)"; exit 1 ;;
  *坏*) echo "Error: source file could not be loaded"; exit 1 ;;
esac
mkdir -p "$out"
name=$(basename "$src")
stem="${name%.*}"
printf '%%PDF-1.4\n1 0 obj<</Type/Catalog/Pages 2 0 R>>endobj\n2 0 obj<</Type/Pages/Kids[3 0 R]/Count 1>>endobj\n3 0 obj<</Type/Page/Parent 2 0 R/MediaBox[0 0 595 842]>>endobj\ntrailer<</Root 1 0 R>>\n%%%%EOF\n' > "$out/$stem.pdf"
