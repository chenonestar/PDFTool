// 可搜索 PDF：把 OCR 结果写成页面上不可见的文字层（文字渲染模式 3），能搜索、选择、复制，看起来不变。
//
// 字体用 Tesseract 的 GlyphLessFont 做法：嵌入一个只有空字形的小 TrueType 字体，
// 编码 Identity-H，字码就是 Unicode（BMP），所有 CID 都映射到空字形，ToUnicode 原样映射回 Unicode。
// 每个字单独用 Tm 定位、缩放到它在图上的位置和大小，选中时高亮和图上的字对得上。
import * as mupdf from "mupdf"
import { recognize, type OcrBackend } from "./ocr.ts"
import { addResource } from "./stamp.ts"

type Pt = [number, number]

/** 一行识别结果（页面显示坐标，y 向下） */
export interface PageOcrLine {
  text: string
  /** 按阅读方向：起点上、终点上、终点下、起点下 */
  quad: [Pt, Pt, Pt, Pt]
  /** 每个字在行内的位置（0 到 1，沿阅读方向） */
  chars: { ch: string; x0: number; x1: number }[]
}

/** 文字层内容流的标记（流字典里的键），重新识别或删除时据此找到 */
const MARK = "PDFToolOCR"
const FONT_NAME = "PDFToolGlyphLess"

// Tesseract 的 pdf.ttf（Apache-2.0）：572 字节，两个字形（.notdef 和空字形），ascent 1em、descent ≈ 0
const GLYPHLESS_TTF = "AAEAAAAKAIAAAwAgT1MvMlbeyJQAAAEoAAAAYGNtYXAACgA0AAABkAAAAB5nbHlmFSJBJAAAAbgAAAAYaGVhZAt48WUAAACsAAAANmhoZWEMAgQCAAAA5AAAACRobXR4BAAAAAAAAYgAAAAIbG9jYQAMAAAAAAGwAAAABm1heHAABAAFAAABCAAAACBuYW1l8usW2gAAAdAAAABLcG9zdAABAAEAAAIcAAAAIAABAAAAAQAAsJRxEF8PPPUEBwgAAAAAAM+a/G4AAAAA1MOn8gAAAAAEAAgAAAAAEAACAAAAAAAAAAEAAAgA//8AAAQAAAAAAAQAAAEAAAAAAAAAAAAAAAAAAAACAAEAAAACAAQAAQAAAAAAAQAAAAAAAAAAAAAAAAAAAAAAAwAAAZAABQAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAUAAQABAAAAAAAAAAAAAAAAAAAAAAAAAAAAR09PRwBAAAAAAAAB//8AAAABAAGAAAAAAAAAAAAAAAAAAAABAAAAAAAABAAAAAAAAAIAAQAAAAAAFAADAAAAAAAUAAYACgAAAAAAAAAAAAAAAAAMAAAAAQAAAAAEAAgAAAMAADEhESEEAPwACAAAAAADACoAAAADAAAABQAWAAAAAQAAAAAABQALABYAAwABBAkABQAWAAAAVgBlAHIAcwBpAG8AbgAgADEALgAwVmVyc2lvbiAxLjAAAAEAAAAAAAAAAAAAAAAAAQAAAAAAAAAAAAAAAAAAAAA="

function b64(s: string): Uint8Array {
  const bin = atob(s)
  const out = new Uint8Array(bin.length)
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i)
  return out
}

/** 文档里已有的 OCR 字体（从页面资源里找），没有就新建 */
export function ocrFont(doc: mupdf.PDFDocument, pages: mupdf.PDFObject[]): mupdf.PDFObject {
  for (const p of pages) {
    const fonts = p.getInheritable("Resources").get("Font")
    if (!fonts.isDictionary()) continue
    let found: mupdf.PDFObject | null = null
    fonts.forEach((v) => {
      if (!found && v.isIndirect() && v.get("BaseFont").asName().endsWith(FONT_NAME)) found = v // 保存时子集化会加前缀
    })
    if (found) return found
  }
  const ttf = b64(GLYPHLESS_TTF)
  const fontFile = doc.addStream(ttf, { Length1: ttf.length })
  // 所有 CID → 字形 1
  const map = new Uint8Array(65536 * 2)
  for (let i = 1; i < map.length; i += 2) map[i] = 1
  const cidToGid = doc.addStream(map, {})
  const ranges: string[] = []
  for (let hi = 0; hi < 256; hi++) {
    const h = hi.toString(16).padStart(2, "0")
    ranges.push(`<${h}00> <${h}ff> <${h}00>`)
  }
  const blocks: string[] = []
  for (let i = 0; i < ranges.length; i += 100) {
    const part = ranges.slice(i, i + 100)
    blocks.push(`${part.length} beginbfrange\n${part.join("\n")}\nendbfrange`)
  }
  const cmap = `/CIDInit /ProcSet findresource begin
12 dict begin
begincmap
/CIDSystemInfo << /Registry (Adobe) /Ordering (UCS) /Supplement 0 >> def
/CMapName /Adobe-Identity-UCS def
/CMapType 2 def
1 begincodespacerange
<0000> <FFFF>
endcodespacerange
${blocks.join("\n")}
endcmap
CMapName currentdict /CMap defineresource pop
end
end
`
  const desc = doc.addObject(
    doc.newDictionary(),
  )
  desc.put("Type", doc.newName("FontDescriptor"))
  desc.put("FontName", doc.newName(FONT_NAME))
  desc.put("Flags", 5)
  desc.put("FontBBox", [0, 0, 500, 1000])
  desc.put("ItalicAngle", 0)
  desc.put("Ascent", 1000)
  desc.put("Descent", 0)
  desc.put("CapHeight", 1000)
  desc.put("StemV", 80)
  desc.put("FontFile2", fontFile)
  const cid = doc.addObject(doc.newDictionary())
  cid.put("Type", doc.newName("Font"))
  cid.put("Subtype", doc.newName("CIDFontType2"))
  cid.put("BaseFont", doc.newName(FONT_NAME))
  const info = doc.newDictionary()
  info.put("Registry", doc.newString("Adobe"))
  info.put("Ordering", doc.newString("Identity"))
  info.put("Supplement", 0)
  cid.put("CIDSystemInfo", info)
  cid.put("FontDescriptor", desc)
  cid.put("DW", 1000)
  cid.put("CIDToGIDMap", cidToGid)
  const font = doc.addObject(doc.newDictionary())
  font.put("Type", doc.newName("Font"))
  font.put("Subtype", doc.newName("Type0"))
  font.put("BaseFont", doc.newName(FONT_NAME))
  font.put("Encoding", doc.newName("Identity-H"))
  const arr = doc.newArray()
  arr.push(cid)
  font.put("DescendantFonts", arr)
  font.put("ToUnicode", doc.addStream(cmap, {}))
  return font
}

function contentsList(pageObj: mupdf.PDFObject): mupdf.PDFObject[] {
  const c = pageObj.get("Contents")
  const out: mupdf.PDFObject[] = []
  if (c.isArray()) c.forEach((v) => out.push(v))
  else if (!c.isNull()) out.push(c)
  return out
}

const isMine = (s: mupdf.PDFObject) => s.isStream() && s.get(MARK).asBoolean()

export function hasOcrLayer(pageObj: mupdf.PDFObject): boolean {
  return contentsList(pageObj).some(isMine)
}

/** 删掉页面上的 OCR 文字层，返回是否有 */
export function removeOcrLayer(doc: mupdf.PDFDocument, pageObj: mupdf.PDFObject): boolean {
  const list = contentsList(pageObj)
  const keep = list.filter((s) => !isMine(s))
  if (keep.length === list.length) return false
  const arr = doc.newArray()
  for (const s of keep) arr.push(s)
  pageObj.put("Contents", arr)
  return true
}

const f = (v: number) => (Math.abs(v) < 1e-6 ? "0" : v.toFixed(3).replace(/\.?0+$/, ""))

/** 每个字占的范围：相邻两个字中心的中点为界，首尾向外延半个字距（不超出这一行） */
function charSpans(chars: PageOcrLine["chars"]): [number, number][] {
  const c = chars.map((ch) => (ch.x0 + ch.x1) / 2)
  const n = c.length
  if (n === 1) return [[0, 1]]
  return c.map((ci, i) => {
    const a = i === 0 ? Math.max(0, ci - (c[1] - c[0]) / 2) : (c[i - 1] + ci) / 2
    const b = i === n - 1 ? Math.min(1, ci + (ci - c[i - 1]) / 2) : (ci + c[i + 1]) / 2
    return [a, b]
  })
}

/** 文字层的内容流（页面显示坐标 → PDF 坐标用 inv） */
export function ocrContent(lines: PageOcrLine[], fontName: string, inv: mupdf.Matrix): string {
  const out: string[] = [`BT 3 Tr /${fontName} 1 Tf`]
  const lerp = (a: Pt, b: Pt, t: number): Pt => [a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t]
  for (const l of lines) {
    const [q0, q1, q2, q3] = l.quad
    const chars = l.chars.filter((ch) => ch.ch.codePointAt(0)! <= 0xffff)
    if (!chars.length) continue
    const spans = charSpans(chars)
    chars.forEach((ch, i) => {
      const [t0, t1] = spans[i]
      if (t1 <= t0) return
      // 字形空间：宽 1（DW 1000、字号 1）、高 1（ascent 1em），原点在字的左下
      const o = lerp(q3, q2, t0)
      const e = lerp(q3, q2, t1)
      const top = lerp(q0, q1, t0)
      const m = mupdf.Matrix.concat([e[0] - o[0], e[1] - o[1], top[0] - o[0], top[1] - o[1], o[0], o[1]], inv)
      const code = ch.ch.codePointAt(0)!.toString(16).padStart(4, "0")
      out.push(`${m.map(f).join(" ")} Tm <${code}> Tj`)
    })
  }
  out.push("ET")
  return out.join("\n") + "\n"
}

/** 给页面写 OCR 文字层（先删掉旧的）。原内容包在 q/Q 里，文字层的图形状态不影响别的内容 */
export function writeOcrLayer(doc: mupdf.PDFDocument, page: mupdf.PDFPage, lines: PageOcrLine[], font: mupdf.PDFObject) {
  const pageObj = page.getObject()
  removeOcrLayer(doc, pageObj)
  if (!lines.length) return
  const name = addResource(doc, pageObj, "Font", "OCR", font)
  const content = ocrContent(lines, name, mupdf.Matrix.invert(page.getTransform()))
  const arr = doc.newArray()
  arr.push(doc.addStream("q\n", {}))
  for (const s of contentsList(pageObj)) arr.push(s)
  arr.push(doc.addStream("\nQ\n", {}))
  const mine = doc.addStream(`q\n${content}Q\n`, {})
  mine.put(MARK, true)
  arr.push(mine)
  pageObj.put("Contents", arr)
}

/** 页面上至少有这么多字才算“已有文字”，OCR 时默认跳过 */
const OCR_TEXT_MIN = 30

/** 页面上的文字情况：ocr = 已有 OCR 文字层；text = 有正文；none = 没有文字（扫描件） */
export function ocrPageState(doc: mupdf.PDFDocument, i: number): "ocr" | "text" | "none" {
  const page = doc.loadPage(i)
  if (hasOcrLayer(page.getObject())) return "ocr"
  const st = page.toStructuredText("")
  const n = st.asText().replace(/\s/g, "").length
  st.destroy()
  return n >= OCR_TEXT_MIN ? "text" : "none"
}

/**
 * 识别一页：按 dpi 渲染页面内容（不含批注、表单），返回页面坐标下的文字行。不改文档。
 * rect：只识别页面上的这块区域（区域识别）
 */
export async function ocrRecognizePage(
  doc: mupdf.PDFDocument,
  i: number,
  backend: OcrBackend,
  dict: string[],
  dpi = 200,
  rect?: [number, number, number, number],
): Promise<PageOcrLine[]> {
  const page = doc.loadPage(i)
  const pb = page.getBounds()
  // 区域识别：框的边常常切过字，多识别一圈，再只留中心在框里的字
  const M = 24
  const b: [number, number, number, number] = rect
    ? [Math.max(pb[0], rect[0] - M), Math.max(pb[1], rect[1] - M), Math.min(pb[2], rect[2] + M), Math.min(pb[3], rect[3] + M)]
    : pb
  const w = b[2] - b[0]
  const h = b[3] - b[1]
  if (w <= 1 || h <= 1) return []
  // 像素上限：长边 4000、总数 1600 万
  let scale = dpi / 72
  scale *= Math.min(1, 4000 / (Math.max(w, h) * scale), Math.sqrt(16e6 / (w * h * scale * scale)))
  const m = mupdf.Matrix.concat(mupdf.Matrix.translate(-b[0], -b[1]), mupdf.Matrix.scale(scale, scale))
  const W = Math.max(1, Math.round(w * scale))
  const H = Math.max(1, Math.round(h * scale))
  const pix = new mupdf.Pixmap(mupdf.ColorSpace.DeviceRGB, [0, 0, W, H], false)
  pix.clear(255)
  const dev = new mupdf.DrawDevice(mupdf.Matrix.identity, pix)
  page.runPageContents(dev, m)
  dev.close()
  dev.destroy()
  const stride = pix.getStride()
  const src = pix.getPixels()
  const data = new Uint8Array(W * H * 4)
  for (let y = 0; y < H; y++)
    for (let x = 0, si = y * stride, di = y * W * 4; x < W; x++, si += 3, di += 4) {
      data[di] = src[si]
      data[di + 1] = src[si + 1]
      data[di + 2] = src[si + 2]
      data[di + 3] = 255
    }
  pix.destroy()
  // 检测按约 150 DPI 做：分辨率太高时模型反而容易漏掉行尾的标点（框选一小块时尤其明显）
  const detMaxSide = Math.round(Math.max(W, H) * Math.min(1, DET_DPI / (scale * 72)))
  const lines = await recognize({ data, width: W, height: H }, backend, dict, { detMaxSide })
  const toPage = ([x, y]: [number, number]): [number, number] => [b[0] + x / scale, b[1] + y / scale]
  const out = lines.map((l) => ({ text: l.text, quad: l.quad.map(toPage) as PageOcrLine["quad"], chars: l.chars }))
  return rect ? out.flatMap((l) => clipLine(l, rect)) : out
}

const DET_DPI = 150

/** 行里沿阅读方向 t（0 到 1）处、行高中间的点 */
function linePoint(q: PageOcrLine["quad"], t: number): Pt {
  return [(q[0][0] + (q[1][0] - q[0][0]) * t + q[3][0] + (q[2][0] - q[3][0]) * t) / 2, (q[0][1] + (q[1][1] - q[0][1]) * t + q[3][1] + (q[2][1] - q[3][1]) * t) / 2]
}

/** 只留中心在框里的字；行缩到留下的字的范围 */
function clipLine(l: PageOcrLine, r: [number, number, number, number]): PageOcrLine[] {
  const inside = l.chars.map((c) => {
    const [x, y] = linePoint(l.quad, (c.x0 + c.x1) / 2)
    return x >= r[0] && x <= r[2] && y >= r[1] && y <= r[3]
  })
  const first = inside.indexOf(true)
  if (first < 0) return []
  const last = inside.lastIndexOf(true)
  const kept = l.chars.slice(first, last + 1).filter((_, k) => inside[first + k])
  const t0 = kept[0].x0
  const t1 = kept[kept.length - 1].x1
  const q = l.quad
  const at = (a: Pt, b: Pt, t: number): Pt => [a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t]
  const quad: PageOcrLine["quad"] = [at(q[0], q[1], t0), at(q[0], q[1], t1), at(q[3], q[2], t1), at(q[3], q[2], t0)]
  return [
    {
      text: kept.map((c) => c.ch).join("").trim(),
      quad,
      chars: kept.map((c) => ({ ch: c.ch, x0: (c.x0 - t0) / (t1 - t0), x1: (c.x1 - t0) / (t1 - t0) })),
    },
  ].filter((x) => x.text)
}

/** 把识别结果写成文字层（lines 为空的页只删掉旧的文字层），返回写入的字数 */
export function applyOcr(doc: mupdf.PDFDocument, results: { page: number; lines: PageOcrLine[] }[]): number {
  const pages = results.map((r) => doc.loadPage(r.page))
  const font = ocrFont(doc, pages.map((p) => p.getObject()))
  let chars = 0
  results.forEach((r, k) => {
    writeOcrLayer(doc, pages[k], r.lines, font)
    for (const l of r.lines) chars += l.chars.length
  })
  return chars
}
