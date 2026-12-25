// 压缩：图片降采样并重新编码为 JPEG、字体子集化、清理冗余对象、使用对象流。
// MuPDF.js 没有现成的图片重采样接口，这里自己把图片画到小一号的像素图上再编码。
import * as mupdf from "mupdf"
import { breathe } from "./pause.ts"

export interface CompressOptions {
  dpi: number // 图片最高分辨率（按最大的页面算）；0 = 不处理图片
  quality: number // JPEG 质量 1–100
}

export interface CompressReport {
  images: number // 重新编码的图片数
  skipped: number // 没处理的图片数（带透明度、黑白图等）
}

/** 压缩文档里的图片（直接修改 doc） */
export async function compressImages(doc: mupdf.PDFDocument, opts: CompressOptions): Promise<CompressReport> {
  const report: CompressReport = { images: 0, skipped: 0 }
  if (!opts.dpi) return report
  // 图片最多需要的像素：按最大的页面的长边、目标分辨率算（整页扫描图正好是这个分辨率）
  let longest = 0
  for (let i = 0; i < doc.countPages(); i++) {
    const b = doc.loadPage(i).getBounds()
    longest = Math.max(longest, b[2] - b[0], b[3] - b[1])
  }
  const limit = Math.max(64, Math.ceil((longest / 72) * opts.dpi))

  // 作为别的图片的透明度蒙版（SMask）的图片不动
  const n = doc.countObjects()
  const masks = new Set<number>()
  const images: mupdf.PDFObject[] = []
  for (let num = 1; num < n; num++) {
    // 注意：isStream() 要在间接引用上判断（resolve 之后得到的是字典本身）
    const o = doc.newIndirect(num)
    let st: mupdf.PDFObject | null = null
    try {
      st = o.isStream() ? o.get("Subtype") : null
    } catch {
      continue
    }
    if (!st || !st.isName() || st.asName() !== "Image") continue
    const sm = o.get("SMask")
    if (sm.isIndirect()) masks.add(sm.asIndirect())
    images.push(o)
  }

  for (const ref of images) {
    await breathe()
    const o = ref // get / put / delete 在间接引用上直接作用于对象
    const name = (k: string) => {
      const v = o.get(k)
      return v.isName() ? v.asName() : ""
    }
    const filters = o.get("Filter").isArray() ? (() => {
      const a: string[] = []
      o.get("Filter").forEach((v) => a.push(v.isName() ? v.asName() : ""))
      return a
    })() : [name("Filter")]
    const w = o.get("Width").asNumber()
    const h = o.get("Height").asNumber()
    const bpc = o.get("BitsPerComponent").isNumber() ? o.get("BitsPerComponent").asNumber() : 8
    // 不处理：蒙版、带透明度、黑白图（JBIG2 / CCITT 已经很小）、太小的图
    if (
      masks.has(ref.asIndirect()) ||
      (o.get("ImageMask").isBoolean() && o.get("ImageMask").asBoolean()) ||
      !o.get("SMask").isNull() ||
      !o.get("Mask").isNull() ||
      bpc < 8 ||
      filters.some((f) => f === "JBIG2Decode" || f === "CCITTFaxDecode") ||
      w * h < 64 * 64
    ) {
      report.skipped++
      continue
    }
    const rawBuf = ref.readRawStream()
    const raw = rawBuf.asUint8Array().length
    rawBuf.destroy()
    const scale = Math.min(1, limit / Math.max(w, h))
    // 不用缩小、原来又不是 JPEG 的图（截图、线条图）不改成 JPEG，免得字边发虚
    if (scale >= 1 && !filters.includes("DCTDecode")) continue
    let img: mupdf.Image
    try {
      img = doc.loadImage(ref)
    } catch {
      report.skipped++
      continue
    }
    const nw = Math.max(1, Math.round(w * scale))
    const nh = Math.max(1, Math.round(h * scale))
    const gray = img.getColorSpace()?.isGray() ?? false
    const cs = gray ? mupdf.ColorSpace.DeviceGray : mupdf.ColorSpace.DeviceRGB
    const pix = new mupdf.Pixmap(cs, [0, 0, nw, nh], false)
    pix.clear(255)
    const dev = new mupdf.DrawDevice(mupdf.Matrix.identity, pix)
    dev.fillImage(img, [nw, 0, 0, nh, 0, 0], 1)
    dev.close()
    const jpeg = pix.asJPEG(opts.quality)
    pix.destroy()
    // 只在明显变小时替换
    if (jpeg.length < raw * (scale < 1 ? 0.95 : 0.8)) {
      for (const k of ["Filter", "DecodeParms", "Decode", "ColorSpace", "Width", "Height", "BitsPerComponent", "Length"]) o.delete(k)
      o.put("Filter", doc.newName("DCTDecode"))
      o.put("ColorSpace", doc.newName(gray ? "DeviceGray" : "DeviceRGB"))
      o.put("Width", nw)
      o.put("Height", nh)
      o.put("BitsPerComponent", 8)
      ref.writeRawStream(jpeg)
      report.images++
    }
  }
  return report
}

/** 去掉页面缩略图（阅读器会自己生成） */
export function dropThumbnails(doc: mupdf.PDFDocument) {
  for (let i = 0; i < doc.countPages(); i++) {
    const p = doc.loadPage(i).getObject()
    if (!p.get("Thumb").isNull()) p.delete("Thumb")
  }
}

/** 压缩时的保存参数：删除没用的对象并合并重复的，压缩所有数据流，用对象流 */
export const COMPRESS_SAVE = "garbage=deduplicate,compress,compress-fonts,compress-images,objstms"
