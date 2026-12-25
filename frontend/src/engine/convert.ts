// 格式转换：PDF → 图片、PDF → 纯文本、图片 → PDF。纯函数，工具箱和编辑器共用。
import * as mupdf from "mupdf"
import { breathe } from "./pause.ts"
import { saveBytes } from "./doclife.ts"
import { extractLines, groupParagraphs, readingOrder } from "./paragraphs.ts"

// ---------- 图片 → PDF ----------

/** 页面尺寸（磅，纵向） */
export const PAGE_SIZES: Record<string, [number, number]> = {
  a4: [595.28, 841.89],
  a3: [841.89, 1190.55],
  a5: [419.53, 595.28],
  b5: [498.9, 708.66],
  letter: [612, 792],
  legal: [612, 1008],
}

export interface ImagePageOptions {
  /** 页面尺寸：PAGE_SIZES 里的一个，或 "image"（和图片一样大） */
  size: string
  /** 方向：auto 跟图片一致 */
  orient: "auto" | "portrait" | "landscape"
  /** 页边距（毫米） */
  margin: number
  /** 小图片放大到铺满页面（默认不放大，超过页面才缩小） */
  enlarge: boolean
}

export const DEFAULT_IMAGE_PAGE: ImagePageOptions = { size: "a4", orient: "auto", margin: 0, enlarge: false }

/**
 * JPEG 里 EXIF 的方向（1–8，没有时 1）。手机照片常常像素是横的，靠这个标记竖着显示；
 * 放进 PDF 时要自己转过来，否则照片是倒的或躺着的。
 */
export function exifOrientation(b: Uint8Array): number {
  if (b.length < 4 || b[0] !== 0xff || b[1] !== 0xd8) return 1
  let p = 2
  while (p + 4 <= b.length && b[p] === 0xff) {
    const marker = b[p + 1]
    const len = (b[p + 2] << 8) | b[p + 3]
    if (marker === 0xda || marker === 0xd9) break // 图像数据开始
    if (marker === 0xe1 && len >= 16 && b[p + 4] === 0x45 && b[p + 5] === 0x78 && b[p + 6] === 0x69 && b[p + 7] === 0x66) {
      const t = p + 10 // TIFF 头
      const le = b[t] === 0x49
      const u16 = (o: number) => (le ? b[o] | (b[o + 1] << 8) : (b[o] << 8) | b[o + 1])
      const u32 = (o: number) => (le ? (b[o] | (b[o + 1] << 8) | (b[o + 2] << 16)) + b[o + 3] * 0x1000000 : b[o] * 0x1000000 + ((b[o + 1] << 16) | (b[o + 2] << 8) | b[o + 3]))
      const end = p + 2 + len
      const ifd = t + u32(t + 4)
      if (ifd + 2 > end) return 1
      const n = u16(ifd)
      for (let k = 0; k < n; k++) {
        const e = ifd + 2 + k * 12
        if (e + 12 > end) break
        if (u16(e) === 0x0112) {
          const v = u16(e + 8)
          return v >= 1 && v <= 8 ? v : 1
        }
      }
      return 1
    }
    p += 2 + len
  }
  return 1
}

/** 按 EXIF 方向摆正后显示的宽高是否对调（5–8 是转了 90°） */
const swaps = (o: number) => o >= 5

/**
 * 把图片（像素坐标的单位正方形）放进页面上的矩形 [x, y, w, h]（PDF 坐标，y 向上），同时按 EXIF 方向摆正。
 * 返回 cm 矩阵。
 */
export function orientedMatrix(o: number, x: number, y: number, w: number, h: number): mupdf.Matrix {
  // 原图上的点（列 cx、从上往下的行 ry，都在 0–1）→ 摆正后的点（dx、dy，从上往下）
  const map = (cx: number, ry: number): [number, number] => {
    switch (o) {
      case 2: return [1 - cx, ry]
      case 3: return [1 - cx, 1 - ry]
      case 4: return [cx, 1 - ry]
      case 5: return [ry, cx]
      case 6: return [1 - ry, cx]
      case 7: return [1 - ry, 1 - cx]
      case 8: return [ry, 1 - cx]
      default: return [cx, ry]
    }
  }
  // PDF 图片空间 (a, b)：b 向上，所以 ry = 1 - b
  const at = (a: number, b: number) => {
    const [dx, dy] = map(a, 1 - b)
    return [x + dx * w, y + (1 - dy) * h]
  }
  const o0 = at(0, 0)
  const o1 = at(1, 0)
  const o2 = at(0, 1)
  return [o1[0] - o0[0], o1[1] - o0[1], o2[0] - o0[0], o2[1] - o0[1], o0[0], o0[1]]
}

/** 图片的原始大小（磅，已按 EXIF 方向摆正）：按图片自带的分辨率，没有时按 96 dpi */
export function naturalSize(img: mupdf.Image, orientation: number): [number, number] {
  const dpi = (v: number) => (v > 1 ? v : 96)
  const w = (img.getWidth() * 72) / dpi(img.getXResolution())
  const h = (img.getHeight() * 72) / dpi(img.getYResolution())
  return swaps(orientation) ? [h, w] : [w, h]
}

/**
 * 图片的缩略图（PNG，最长边 max 像素，已按 EXIF 方向摆正）和摆正后的像素大小。
 * 顺便检查图片能不能读。
 */
export function imageThumb(bytes: Uint8Array, max = 160): { png: Uint8Array; width: number; height: number; orientation: number } {
  const img = readImage(bytes)
  try {
    const o = exifOrientation(bytes)
    const [iw, ih] = swaps(o) ? [img.getHeight(), img.getWidth()] : [img.getWidth(), img.getHeight()]
    const s = Math.min(1, max / Math.max(iw, ih))
    const W = Math.max(1, Math.round(iw * s))
    const H = Math.max(1, Math.round(ih * s))
    const pix = new mupdf.Pixmap(mupdf.ColorSpace.DeviceRGB, [0, 0, W, H], false)
    pix.clear(255)
    const dev = new mupdf.DrawDevice(mupdf.Matrix.identity, pix)
    // MuPDF 的图片空间第一行在上（PDF 的在下），设备坐标 y 向下：两头各翻一次
    const m = orientedMatrix(o, 0, 0, W, H)
    dev.fillImage(img, mupdf.Matrix.concat(mupdf.Matrix.concat([1, 0, 0, -1, 0, 1], m), [1, 0, 0, -1, 0, H]), 1)
    dev.close()
    dev.destroy()
    const png = pix.asPNG().slice()
    pix.destroy()
    return { png, width: iw, height: ih, orientation: o }
  } finally {
    img.destroy()
  }
}

export function readImage(bytes: Uint8Array, label = "图片"): mupdf.Image {
  try {
    return new mupdf.Image(bytes)
  } catch {
    throw new Error(`${label}无法读取（支持 JPG、PNG、BMP、GIF、TIFF 等常见格式）`)
  }
}

/** 给图片做一页：返回新页面对象（还没插入文档） */
export function imagePage(doc: mupdf.PDFDocument, img: mupdf.Image, orientation: number, o: ImagePageOptions): mupdf.PDFObject {
  const [nw, nh] = naturalSize(img, orientation)
  const m = Math.max(0, o.margin) * (72 / 25.4)
  let pw: number
  let ph: number
  if (o.size === "image" || !PAGE_SIZES[o.size]) {
    pw = nw + 2 * m
    ph = nh + 2 * m
  } else {
    const [a, b] = PAGE_SIZES[o.size]
    const land = o.orient === "landscape" || (o.orient === "auto" && nw > nh)
    ;[pw, ph] = land ? [b, a] : [a, b]
  }
  const cw = Math.max(1, pw - 2 * m)
  const ch = Math.max(1, ph - 2 * m)
  const fit = Math.min(cw / nw, ch / nh)
  const s = o.enlarge || o.size === "image" ? fit : Math.min(1, fit)
  const w = nw * s
  const h = nh * s
  const cm = orientedMatrix(orientation, (pw - w) / 2, (ph - h) / 2, w, h)
  const f = (v: number) => (Math.abs(v) < 1e-6 ? "0" : (Math.round(v * 1000) / 1000).toString())
  const ref = doc.addImage(img)
  return doc.addPage([0, 0, f2(pw), f2(ph)], 0, { XObject: { Im0: ref } }, `q ${cm.map(f).join(" ")} cm /Im0 Do Q`)
}
const f2 = (v: number) => Math.round(v * 100) / 100

/** 多张图片合成一个 PDF（每张一页），返回文件内容 */
export async function imagesToPdf(files: { bytes: Uint8Array; name: string }[], o: ImagePageOptions): Promise<Uint8Array> {
  if (!files.length) throw new Error("没有图片")
  const doc = new mupdf.PDFDocument()
  try {
    for (const [k, file] of files.entries()) {
      await breathe()
      const img = readImage(file.bytes, `第 ${k + 1} 张图片「${file.name}」`)
      doc.insertPage(-1, imagePage(doc, img, exifOrientation(file.bytes), o))
      img.destroy()
    }
    return saveBytes(doc, "compress,garbage")
  } finally {
    doc.destroy()
  }
}

// ---------- PDF → 图片 ----------

/** 一页渲染成 PNG / JPG（白底，包括批注和表单的外观） */
export function pageImage(doc: mupdf.Document, i: number, dpi: number, format: "png" | "jpg", quality = 90): { bytes: Uint8Array; width: number; height: number } {
  const page = doc.loadPage(i)
  const k = dpi / 72
  const b = page.getBounds()
  const px = (b[2] - b[0]) * k * (b[3] - b[1]) * k
  if (px > 80e6) throw new Error(`第 ${i + 1} 页在 ${dpi} DPI 下太大（${Math.round(px / 1e6)} 百万像素），请降低 DPI`)
  const pix = page.toPixmap(mupdf.Matrix.scale(k, k), mupdf.ColorSpace.DeviceRGB, false, true)
  try {
    pix.setResolution(dpi, dpi)
    const bytes = (format === "jpg" ? pix.asJPEG(quality) : pix.asPNG()).slice()
    return { bytes, width: pix.getWidth(), height: pix.getHeight() }
  } finally {
    pix.destroy()
    page.destroy()
  }
}

// ---------- PDF → 纯文本 ----------

/**
 * 一页的文字，按阅读顺序（多栏先左后右、表格按格）。
 * keepLines：保留原来的换行；否则段内的行合成一行（中文之间不加空格，英文单词之间加空格），段与段之间换行。
 */
export function pageText(doc: mupdf.Document, i: number, keepLines: boolean): string {
  const page = doc.loadPage(i)
  try {
    const b = page.getBounds()
    const ps = readingOrder(groupParagraphs(extractLines(page), [b[0], b[1], b[2], b[3]]).paragraphs)
    // 表格同一行的单元格用 Tab 隔开（粘贴到 Excel 里自动分列），单元格里的换行换成空格
    const sameRow = (a: (typeof ps)[number], c: (typeof ps)[number]) => {
      const ov = Math.min(a.bbox[3], c.bbox[3]) - Math.max(a.bbox[1], c.bbox[1])
      return ov > 0.5 * Math.min(a.bbox[3] - a.bbox[1], c.bbox[3] - c.bbox[1]) && c.bbox[0] >= a.bbox[2] - 1
    }
    let out = ""
    ps.forEach((p, k) => {
      const t = keepLines && !p.cell ? p.lines.map((l) => l.chars.map((c) => c.c).join("").trimEnd()).join("\n") : p.text.trim()
      const prev = ps[k - 1]
      if (k) out += prev.cell && p.cell && sameRow(prev, p) ? "\t" : !keepLines && continues(prev, p) ? joiner(out, t) : "\n"
      out += t
    })
    return out
  } finally {
    page.destroy()
  }
}

type Para = ReturnType<typeof groupParagraphs>["paragraphs"][number]

/**
 * 跨栏接续：一段文字从左栏底部接到右栏顶部时被分成了两段，合回一段。
 * 条件：后一段在右边一栏、位置更靠上；前一段最后一行写满、没有以句号等结尾；后一段首行没有缩进；字号相同。
 */
function continues(a: Para, b: Para): boolean {
  if (a.cell || b.cell || Math.abs(a.size - b.size) > 0.5) return false
  if (!(b.bbox[1] < a.bbox[1] && b.bbox[0] >= a.bbox[0] + (a.right - a.left) * 0.5)) return false
  const last = a.lines[a.lines.length - 1]
  if (last.bbox[2] < a.right - a.size * 1.5) return false
  if (/[。！？!?…:：;；]["”’」』）)]*$/.test(a.text.trim())) return false
  return b.firstIndent < a.size * 0.5 && (b.lines.length >= 2 || b.lines[0].bbox[0] - b.bbox[0] < a.size * 0.5)
}
/** 合段时的连接：两边都是英文、数字时加空格，中文直接接上 */
function joiner(before: string, after: string): string {
  return /[A-Za-z0-9,.]$/.test(before) && /^[A-Za-z0-9]/.test(after) ? " " : ""
}

/** 文本文件内容：UTF-8 带 BOM（老版本记事本也能认出来），Windows 换行 */
export function textFile(s: string): Uint8Array {
  const body = new TextEncoder().encode(s.replace(/\r?\n/g, "\r\n"))
  const out = new Uint8Array(body.length + 3)
  out.set([0xef, 0xbb, 0xbf])
  out.set(body, 3)
  return out
}
