#!/usr/bin/env bash
# 下载 OCR 用的 ONNX Runtime 运行库和 PP-OCRv4 模型到指定目录，逐个校验 SHA256。
# 用法：scripts/fetch-ocr.sh <目标目录> [windows|linux]
# 本地开发（Linux）：scripts/fetch-ocr.sh build/ocr linux
set -euo pipefail
dest=${1:?目标目录}
os=${2:-windows}
here=$(cd "$(dirname "$0")/.." && pwd)
mkdir -p "$dest"
tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT

# PP-OCRv4 mobile（RapidOCR 转好的 ONNX，Apache-2.0），固定到某个提交
HF=https://huggingface.co/SWHL/RapidOCR/resolve/1cfba2e90fc938db55889873735088de210cc173/PP-OCRv4
# ONNX Runtime CPU 版（MIT），从 NuGet 包里取
ORT_VER=1.23.2
ORT_URL=https://api.nuget.org/v3-flatcontainer/microsoft.ml.onnxruntime/$ORT_VER/microsoft.ml.onnxruntime.$ORT_VER.nupkg

fetch() { # url 输出文件 sha256
  echo "下载 $1"
  curl -fsSL --retry 4 --retry-delay 5 -o "$2" "$1"
  echo "$3  $2" | sha256sum -c -
}

fetch "$HF/ch_PP-OCRv4_det_infer.onnx" "$dest/det.onnx" d2a7720d45a54257208b1e13e36a8479894cb74155a5efe29462512d42f49da9
fetch "$HF/ch_PP-OCRv4_rec_infer.onnx" "$dest/rec.onnx" 48fc40f24f6d2a207a2b1091d3437eb3cc3eb6b676dc3ef9c37384005483683b
fetch "$ORT_URL" "$tmp/ort.nupkg" 25fe172f7fcdf34f2b5b02c8b997f6b88abc282956849d4af4335af23d0c4e4a

case $os in
  windows) member=runtimes/win-x64/native/onnxruntime.dll; out=onnxruntime.dll ;;
  linux) member=runtimes/linux-x64/native/libonnxruntime.so; out=libonnxruntime.so ;;
  *) echo "不支持的系统：$os" >&2; exit 1 ;;
esac
py=$(command -v python3 || command -v python)
"$py" - "$tmp/ort.nupkg" "$member" "$dest/$out" "$dest" <<'PY'
import os, shutil, sys, zipfile
with zipfile.ZipFile(sys.argv[1]) as z:
    with z.open(sys.argv[2]) as src, open(sys.argv[3], "wb") as dst:
        shutil.copyfileobj(src, dst)
    # 许可文件跟着一起放
    for name, to in (("LICENSE", "onnxruntime-LICENSE.txt"), ("ThirdPartyNotices.txt", "onnxruntime-ThirdPartyNotices.txt")):
        with z.open(name) as src, open(os.path.join(sys.argv[4], to), "wb") as dst:
            shutil.copyfileobj(src, dst)
PY
cp "$here/ocr/keys.txt" "$dest/keys.txt"
ls -l "$dest"
