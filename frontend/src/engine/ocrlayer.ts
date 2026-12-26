// 可搜索 PDF：把 OCR 结果写成页面上不可见的文字层（文字渲染模式 3），能搜索、选择、复制，看起来不变。
//
// 字体用 Tesseract 的 GlyphLessFont 做法：嵌入一个只有空字形的小 TrueType 字体，
// 编码 Identity-H，字码就是 Unicode（BMP），所有 CID 都映射到空字形，ToUnicode 原样映射回 Unicode。
// 每个字单独用 Tm 定位、缩放到它在图上的位置和大小，选中时高亮和图上的字对得上。
import { OCR_MARK } from "./content.ts"
import * as mupdf from "mupdf"
import { joinParagraph, ocrParagraphs, recognize, type OcrBackend } from "./ocr.ts"
import { addResource } from "./stamp.ts"

type Pt = [number, number]
type Rect = [number, number, number, number]

/** 一行识别结果（页面显示坐标，y 向下） */
export interface PageOcrLine {
  text: string
  /** 按阅读方向：起点上、终点上、终点下、起点下 */
  quad: [Pt, Pt, Pt, Pt]
  /** 每个字在行内的位置（0 到 1，沿阅读方向） */
  chars: { ch: string; x0: number; x1: number }[]
}

/** 文字层内容流的标记（流字典里的键），重新识别或删除时据此找到 */
const MARK = OCR_MARK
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

export const isOcrStream = isMine

/** OCR 文字层用的字体名（BaseFont，保存时子集化会加前缀） */
export const isOcrFont = (name: string) => name.endsWith(FONT_NAME)

/**
 * redaction 会把页面的所有内容流合成一个，OCR 文字层的标记就丢了（之后删不掉、重新识别会重复）。
 * 做 redaction 前先把文字层拿出来，做完再放回去。drop 给出时，删掉中心落在这些区域里的字（页面坐标）。
 */
export function keepOcrLayer<T>(doc: mupdf.PDFDocument, page: mupdf.PDFPage, fn: () => T, drop?: Rect[]): T {
  const pageObj = page.getObject()
  const list = contentsList(pageObj)
  const mine = list.filter(isMine)
  if (!mine.length) return fn()
  // 文字层用到的字体：redaction 会整理资源字典，没被其余内容用到的字体可能被去掉
  const fonts = new Map<string, mupdf.PDFObject>()
  const fontDict = pageObj.getInheritable("Resources").get("Font")
  for (const s of mine)
    for (const m of s.readStream().asString().matchAll(/\/(\S+) 1 Tf/g)) {
      const f = fontDict.isNull() ? null : fontDict.get(m[1])
      if (f && !f.isNull()) fonts.set(m[1], f)
    }
  const arr = doc.newArray()
  for (const s of list) if (!isMine(s)) arr.push(s)
  pageObj.put("Contents", arr)
  let r: T
  try {
    r = fn()
  } finally {
    const back = doc.newArray()
    for (const s of contentsList(pageObj)) back.push(s)
    for (const s of mine) {
      const kept = drop?.length ? clipOcrStream(doc, s, drop, page.getTransform()) : s
      if (kept) back.push(kept)
    }
    pageObj.put("Contents", back)
    for (const [name, f] of fonts) {
      let res = pageObj.get("Resources")
      if (res.isNull()) {
        res = doc.newDictionary()
        const inh = pageObj.getInheritable("Resources")
        if (!inh.isNull()) inh.forEach((v, k) => res.put(k, v))
        pageObj.put("Resources", res)
      }
      let fd = res.get("Font")
      if (fd.isNull()) {
        fd = doc.newDictionary()
        res.put("Font", fd)
      }
      if (fd.get(name).isNull()) fd.put(name, f)
    }
  }
  return r
}

/** 文字层流里去掉中心落在 rects（页面坐标）里的字；一个字也不剩时返回 null */
function clipOcrStream(doc: mupdf.PDFDocument, s: mupdf.PDFObject, rects: Rect[], ctm: mupdf.Matrix): mupdf.PDFObject | null {
  const lines = s.readStream().asString().split("\n")
  let removed = 0
  let left = 0
  const out = lines.filter((l) => {
    const m = /^(\S+) (\S+) (\S+) (\S+) (\S+) (\S+) Tm </.exec(l)
    if (!m) return true
    const tm = m.slice(1, 7).map(Number) as unknown as mupdf.Matrix
    const [x, y] = apply(mupdf.Matrix.concat(tm, ctm), 0.5, 0.5)
    if (rects.some((r) => x >= r[0] && x <= r[2] && y >= r[1] && y <= r[3])) {
      removed++
      return false
    }
    left++
    return true
  })
  if (!removed) return s
  if (!left) return null
  const ns = doc.addStream(out.join("\n"), {})
  ns.put(MARK, true)
  return ns
}

const apply = (m: mupdf.Matrix, x: number, y: number): Pt => [m[0] * x + m[2] * y + m[4], m[1] * x + m[3] * y + m[5]]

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
  // 框选识别（复制、转成可编辑文字）要求标点准确，区域小，每行识别两次合并标点；整页识别只用来搜索，求快
  const lines = await recognize({ data, width: W, height: H }, backend, dict, { detMaxSide, vote: rect ? 0.8 : 0 })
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

// ---- 识别后编辑：把识别结果转成真实文字 ----

/** 字宽（em）的估计：中文和全角符号 1，西文按常见比例 */
function em(ch: string): number {
  const c = ch.codePointAt(0)!
  if (c >= 0x2e80 || (c >= 0x2018 && c <= 0x201d) || (c >= 0x2026 && c <= 0x2027)) return 1
  if (ch === " ") return 0.3
  if (/[.,:;'!|il]/.test(ch)) return 0.28
  if (/[A-Z]/.test(ch)) return 0.66
  return 0.52
}

const median = (v: number[]) => {
  if (!v.length) return 0
  const s = v.slice().sort((a, b) => a - b)
  return s[s.length >> 1]
}

export interface OcrBlock {
  x: number // 左边（页面坐标）
  y: number // 第一行字的上边
  w: number
  size: number
  pitch: number // 行距（基线间距）
  indent: number // 首行缩进
  text: string
}

/**
 * 按识别出的行估计每段的位置、字号、行距、首行缩进。
 * 字号：一行里首尾两个字中心的距离 ÷ 中间的字宽（em）之和，比用框的高度准（检测框往外扩过）。
 * texts 给出时（用户改过的文字，按段一行），段数相同就逐段替换；不同时合成一段。
 */
export function ocrBlocks(lines: PageOcrLine[], texts?: string[]): OcrBlock[] {
  const geo = lines.map((l) => {
    const [q0, q1, q2, q3] = l.quad
    const L = Math.hypot(q1[0] - q0[0], q1[1] - q0[1])
    const ux = L ? (q1[0] - q0[0]) / L : 1
    const cs = l.chars.filter((c) => c.ch.trim())
    // 行的中线取行首处（扫描件常有一点倾斜，各行中心的横坐标不同，直接比中心会差出好几磅）
    const cy = (q0[1] + q3[1]) / 2
    if (!cs.length) return null
    const c0 = ((cs[0].x0 + cs[0].x1) / 2) * L
    const c1 = ((cs[cs.length - 1].x0 + cs[cs.length - 1].x1) / 2) * L
    const ems = cs.reduce((n, c) => n + em(c.ch), 0) - em(cs[0].ch) / 2 - em(cs[cs.length - 1].ch) / 2
    const h = Math.hypot(q3[0] - q0[0], q3[1] - q0[1])
    // 字太少时按框高估计（检测框约为字高的 1.6 倍）
    const size = cs.length >= 4 && ems > 0 ? (c1 - c0) / ems : h / 1.6
    // 连续的中文字：首尾中心距离 ÷ 间隔数 ≈ 字号（西文字宽因字体而异，不用；
    // 识别给出的位置有约 1/6 字的量化误差，所以用整段的总距离，不用相邻两个字的距离）
    let span = 0
    let gaps = 0
    for (let k = 0; k < cs.length; ) {
      let j = k
      while (j + 1 < cs.length && em(cs[j + 1].ch) === 1 && em(cs[k].ch) === 1) j++
      if (j > k) {
        span += ((cs[j].x0 + cs[j].x1) / 2 - (cs[k].x0 + cs[k].x1) / 2) * L
        gaps += j - k
      }
      k = j + 1
    }
    return { cy, size, span, gaps, left: q0[0] + ux * c0, right: q0[0] + ux * c1, e0: em(cs[0].ch), e1: em(cs[cs.length - 1].ch), n: cs.length }
  })
  const pairSize = (gs: { span: number; gaps: number }[]) => {
    const n = gs.reduce((a, g) => a + g.gaps, 0)
    return n >= 3 ? gs.reduce((a, g) => a + g.span, 0) / n : 0
  }
  const paras = ocrParagraphs(lines).map((p) => p.filter((k) => geo[k]))
  const okParas = paras.filter((p) => p.length)
  const allSizes = geo.flatMap((g) => (g && g.n >= 4 ? [g.size] : []))
  const pitchAll = median(okParas.flatMap((p) => p.slice(1).map((k, j) => geo[k]!.cy - geo[p[j]]!.cy)))
  const blocks = okParas.map((p) => {
    const gs = p.map((k) => geo[k]!)
    const size = Math.min(72, Math.max(5, pairSize(gs) || median(gs.filter((g) => g.n >= 4).map((g) => g.size)) || pairSize(geo.filter((g) => g !== null)) || median(allSizes) || median(gs.map((g) => g.size))))
    const lefts = gs.map((g) => g.left - (g.e0 * size) / 2)
    const rights = gs.map((g) => g.right + (g.e1 * size) / 2)
    const x = gs.length > 1 ? Math.min(...lefts.slice(1)) : lefts[0]
    const indent = lefts[0] - x > size * 0.5 ? lefts[0] - x : 0
    const pitch = median(gs.slice(1).map((g, j) => g.cy - gs[j].cy)) || pitchAll || size * 1.5
    return {
      x: Math.min(x, lefts[0]),
      y: gs[0].cy - size / 2,
      w: Math.max(...rights) - Math.min(x, lefts[0]) + size * 0.5,
      size,
      pitch: Math.max(pitch, size),
      indent,
      text: joinParagraph(p.map((k) => lines[k].text)),
    }
  })
  if (texts) {
    const t = texts.map((x) => x.trim()).filter(Boolean)
    if (t.length === blocks.length) blocks.forEach((b, k) => (b.text = t[k]))
    else if (blocks.length) {
      const b = blocks[0]
      const x = Math.min(...blocks.map((v) => v.x))
      return [{ ...b, x, indent: 0, w: Math.max(...blocks.map((v) => v.x + v.w)) - x, text: t.join("\n") }].filter((v) => v.text)
    }
  }
  return blocks.filter((b) => b.text)
}

/** 区域里的纸张底色和文字颜色（0–1）：最亮的一部分像素平均为底色，最暗的一小部分为字色 */
export function sampleColors(page: mupdf.PDFPage, rect: Rect): { bg: [number, number, number]; fg: [number, number, number] } {
  const w = rect[2] - rect[0]
  const h = rect[3] - rect[1]
  const scale = Math.min(150 / 72, Math.sqrt(4e6 / Math.max(1, w * h)))
  const W = Math.max(1, Math.round(w * scale))
  const H = Math.max(1, Math.round(h * scale))
  const pix = new mupdf.Pixmap(mupdf.ColorSpace.DeviceRGB, [0, 0, W, H], false)
  pix.clear(255)
  const dev = new mupdf.DrawDevice(mupdf.Matrix.identity, pix)
  page.runPageContents(dev, mupdf.Matrix.concat(mupdf.Matrix.translate(-rect[0], -rect[1]), mupdf.Matrix.scale(scale, scale)))
  dev.close()
  dev.destroy()
  const px = pix.getPixels()
  const stride = pix.getStride()
  const lum: number[] = []
  const rgb: [number, number, number][] = []
  for (let y = 0; y < H; y++)
    for (let x = 0; x < W; x++) {
      const i = y * stride + x * 3
      rgb.push([px[i], px[i + 1], px[i + 2]])
      lum.push(0.299 * px[i] + 0.587 * px[i + 1] + 0.114 * px[i + 2])
    }
  pix.destroy()
  const order = lum.map((_, i) => i).sort((a, b) => lum[a] - lum[b])
  const avg = (ids: number[]) => {
    const s = [0, 0, 0]
    for (const i of ids) for (let c = 0; c < 3; c++) s[c] += rgb[i][c]
    return s.map((v) => Math.round(v / Math.max(1, ids.length)) / 255) as [number, number, number]
  }
  const n = order.length
  const bg = avg(order.slice(Math.floor(n * 0.6), Math.floor(n * 0.95)))
  // 扫描件的字边缘模糊，平均出来偏浅，再压暗一些
  const fg = avg(order.slice(0, Math.max(1, Math.floor(n * 0.01)))).map((v) => Math.round(v * 0.7 * 1000) / 1000) as [number, number, number]
  // 字色太浅（框里几乎没有字）时用黑色
  return { bg, fg: fg.every((v) => v < 0.5) ? fg : [0, 0, 0] }
}

/**
 * 页面上找一条没有字的横带（纸张底纹），用来盖住要替换的字：比纯色更像原来的纸（有噪点、纹理、明暗）。
 * 横带横跨 x0–x1（页面坐标），在够高的空白（页边、段落间）里取离 near（页面 y）最近的一条；找不到返回 null。
 * 返回 JPEG 和它在页面上的大小（磅）。
 */
export function backgroundBand(page: mupdf.PDFPage, x0: number, x1: number, near?: number, dpi = 200): { jpeg: Uint8Array; w: number; h: number } | null {
  const b = page.getBounds()
  x0 = Math.max(b[0], x0)
  x1 = Math.min(b[2], x1)
  if (x1 - x0 < 10) return null
  const k = dpi / 72
  const W = Math.round((x1 - x0) * k)
  const H = Math.round((b[3] - b[1]) * k)
  if (W * H > 30e6) return null
  const pix = new mupdf.Pixmap(mupdf.ColorSpace.DeviceRGB, [0, 0, W, H], false)
  pix.clear(255)
  const dev = new mupdf.DrawDevice(mupdf.Matrix.identity, pix)
  page.runPageContents(dev, mupdf.Matrix.concat(mupdf.Matrix.translate(-x0, -b[1]), mupdf.Matrix.scale(k, k)))
  dev.close()
  dev.destroy()
  try {
    const px = pix.getPixels()
    const st = pix.getStride()
    const lum = (i: number) => 0.299 * px[i] + 0.587 * px[i + 1] + 0.114 * px[i + 2]
    // 每行“像字的”暗像素比例（零星的噪点不算）
    const blank: boolean[] = []
    let white = 0
    for (let y = 0; y < H; y++) {
      let dark = 0
      let pure = 0
      for (let x = 0; x < W; x++) {
        const v = lum(y * st + x * 3)
        if (v < 110) dark++
        if (v > 254) pure++
      }
      blank.push(dark < W * 0.002)
      if (pure > W * 0.98) white++
    }
    // 整页几乎是纯白的（不是扫描件）：用纯色就行
    if (white > H * 0.9) return null
    // 连续的空白行段。扫描件上下明暗常不一样：够高的里面选离要盖的地方最近的，都不够高就用最高的
    const runs: number[][] = []
    for (let y = 0; y < H; ) {
      if (!blank[y]) {
        y++
        continue
      }
      let e = y
      while (e < H && blank[e]) e++
      runs.push([y, e])
      y = e
    }
    if (!runs.length) return null
    const tallest = Math.max(...runs.map((r) => r[1] - r[0]))
    const enough = Math.min(tallest, Math.round(0.3 * dpi))
    const ny = near === undefined ? H / 2 : (near - b[1]) * k
    const dist = (r: number[]) => (ny < r[0] ? r[0] - ny : ny > r[1] ? ny - r[1] : 0)
    const best = runs.filter((r) => r[1] - r[0] >= enough).sort((a, c) => dist(a) - dist(c))[0]
    const r0 = best[0] + 2
    const r1 = Math.min(best[1] - 2, r0 + Math.round(1.5 * dpi)) // 最多 1.5 英寸高
    if (r1 - r0 < 8) return null
    // 横带里全是纯白（页边在扫描图片外面）也不要
    let pureBand = 0
    for (let y = r0; y < r1; y++) for (let x = 0; x < W; x += 7) if (lum(y * st + x * 3) > 254) pureBand++
    if (pureBand > ((r1 - r0) * W) / 7 * 0.9) return null
    // 灰度纸张存成灰度 JPEG，小一些
    let chroma = 0
    for (let y = r0; y < r1; y += 3) for (let x = 0; x < W; x += 5) {
      const i = y * st + x * 3
      chroma = Math.max(chroma, Math.abs(px[i] - px[i + 1]), Math.abs(px[i + 1] - px[i + 2]))
    }
    const gray = chroma < 12
    const band = new mupdf.Pixmap(gray ? mupdf.ColorSpace.DeviceGray : mupdf.ColorSpace.DeviceRGB, [0, 0, W, r1 - r0], false)
    const bp = band.getPixels()
    const bs = band.getStride()
    for (let y = r0; y < r1; y++)
      for (let x = 0; x < W; x++) {
        const i = y * st + x * 3
        if (gray) bp[(y - r0) * bs + x] = Math.round(lum(i))
        else bp.set(px.subarray(i, i + 3), (y - r0) * bs + x * 3)
      }
    const jpeg = band.asJPEG(85).slice()
    band.destroy()
    return { jpeg, w: W / k, h: (r1 - r0) / k }
  } finally {
    pix.destroy()
  }
}

/**
 * 这些范围里文字的“墨量”（比纸色深多少，按面积累加，单位：磅²）和笔画平均粗细（磅）。
 * 扫描件的字发虚、边缘扩散，但模糊不改变墨量：转成的文字墨量对上，看起来就一样粗、一样深。
 * 笔画粗细 ≈ 2 × 深色面积 ÷ 深浅交界长度
 */
export function inkStats(page: mupdf.PDFPage, rects: Rect[], bg: number[], fg: number[], dpi = 200): { mass: number; thick: number } {
  const lum = (c: number[]) => 255 * (0.299 * c[0] + 0.587 * c[1] + 0.114 * c[2])
  const bgL = lum(bg)
  const thr = (bgL + lum(fg)) / 2
  const k = dpi / 72
  const x0 = Math.min(...rects.map((r) => r[0]))
  const y0 = Math.min(...rects.map((r) => r[1]))
  const W = Math.max(1, Math.round((Math.max(...rects.map((r) => r[2])) - x0) * k))
  const H = Math.max(1, Math.round((Math.max(...rects.map((r) => r[3])) - y0) * k))
  const pix = new mupdf.Pixmap(mupdf.ColorSpace.DeviceGray, [0, 0, W, H], false)
  pix.clear(255)
  const dev = new mupdf.DrawDevice(mupdf.Matrix.identity, pix)
  page.runPageContents(dev, mupdf.Matrix.concat(mupdf.Matrix.translate(-x0, -y0), mupdf.Matrix.scale(k, k)))
  dev.close()
  dev.destroy()
  try {
    const px = pix.getPixels()
    const st = pix.getStride()
    const inside = new Uint8Array(W * H)
    for (const r of rects)
      for (let y = Math.max(0, Math.round((r[1] - y0) * k)); y < Math.min(H, Math.round((r[3] - y0) * k)); y++)
        inside.fill(1, y * W + Math.max(0, Math.round((r[0] - x0) * k)), y * W + Math.min(W, Math.round((r[2] - x0) * k)))
    let mass = 0
    let area = 0
    let edge = 0
    for (let y = 0; y < H; y++)
      for (let x = 0; x < W; x++) {
        if (!inside[y * W + x]) continue
        const v = px[y * st + x]
        mass += Math.max(0, bgL - 12 - v)
        const d = v < thr
        if (d) area++
        if (x + 1 < W && d !== px[y * st + x + 1] < thr) edge++
        if (y + 1 < H && d !== px[(y + 1) * st + x] < thr) edge++
      }
    return { mass: mass / (k * k), thick: edge ? (2 * area) / edge / k : 0 }
  } finally {
    pix.destroy()
  }
}
