// 从 mupdf 结构化文字中提取行，并把行合并成段落。
import * as mupdf from "mupdf"
import { fixChar, Overprints } from "./fixchar.ts"
import type { Align, CharStyle, PChar, PLine, PageParagraphs, Paragraph, Rect4, RGB } from "./types.ts"

export const STEXT_OPTIONS = "inhibit-spaces"

const stripSubset = (n: string) => n.replace(/^[A-Z]{6}\+/, "")

/** 描边线宽 / 字号不到它的只是轻微加粗（伪粗体一般在 3% 左右） */
export const LIGHT_STROKE = 0.016

function styleKey(s: CharStyle) {
  return `${s.font}|${s.size.toFixed(2)}|${s.color.map((v) => v.toFixed(3)).join(",")}|${s.bold}|${s.italic}|${s.stroke ?? 0}|${s.hscale ?? 1}`
}

export interface PageText {
  styles: CharStyle[]
  lines: PLine[]
  vectors: Rect4[] // 线条、色块
  images: Rect4[]
  /** 有颜色的矩形色块（表格底纹等；不含白色） */
  fills?: { rect: Rect4; color: RGB }[]
}

export function extractLines(page: mupdf.Page, skipOcr = false): PageText {
  const vectors: Rect4[] = []
  const images: Rect4[] = []
  const hscales = new Map<string, number>()
  const fills: { rect: Rect4; color: RGB }[] = []
  const stroked = collectGraphics(page, vectors, images, hscales, fills)
  const st = page.toStructuredText(STEXT_OPTIONS)
  const styles: CharStyle[] = []
  const index = new Map<string, number>()
  const lines: PLine[] = []
  let cur: PChar[] | null = null
  let horizontal = true
  const drawn = new Overprints<PChar>()
  const styleIndex = (style: CharStyle) => {
    const k = styleKey(style)
    let si = index.get(k)
    if (si === undefined) {
      si = styles.length
      styles.push(style)
      index.set(k, si)
    }
    return si
  }
  st.walk({
    beginLine(_bbox, wmode, dir) {
      cur = []
      horizontal = wmode === 0 && Math.abs(dir[1]) < 0.05 && dir[0] > 0
    },
    onChar(c, origin, font, size, quad, color) {
      if (!cur) return
      const name = stripSubset(font.getName())
      // OCR 的不可见文字层不当作可编辑的正文（用「转成可编辑文字」）；选取复制时要算上
      if (skipOcr && name.endsWith("PDFToolGlyphLess")) return
      const sw = stroked.get(glyphKey(origin[0], origin[1])) ?? 0
      const style: CharStyle = {
        font: name,
        size: Math.round(size * 100) / 100,
        color: toRGB(color),
        // 伪粗体：字体没有粗体时，Word/WPS/LibreOffice 常用"填充 + 描边"模拟
        // 描边很细的（线宽不到字号的 1.6%）只是轻微加粗，不算粗体
        bold: font.isBold() || /bold|black|heavy|semibold|demibold|w[6-9]/i.test(name) || sw >= LIGHT_STROKE,
        italic: font.isItalic() || /italic|oblique/i.test(name),
        serif: font.isSerif(),
      }
      if (sw > 0 && sw < LIGHT_STROKE) style.stroke = Math.round(sw * 1000) / 1000
      // 横向缩放：mupdf 给的字号是横竖两个方向的几何平均，换成实际的字高
      const hs = hscales.get(glyphKey(origin[0], origin[1]))
      if (hs && Math.abs(hs - 1) > 0.03) {
        style.hscale = Math.round(hs * 100) / 100
        style.size = Math.round((size / Math.sqrt(hs)) * 100) / 100
      }
      c = fixChar(c, name)
      const xs = [quad[0], quad[2], quad[4], quad[6]]
      const ys = [quad[1], quad[3], quad[5], quad[7]]
      const ch: PChar = {
        c,
        style: styleIndex(style),
        bbox: [Math.min(...xs), Math.min(...ys), Math.max(...xs), Math.max(...ys)],
        ox: origin[0],
        oy: origin[1],
      }
      if (!/\s/.test(c) && !name.endsWith("PDFToolGlyphLess")) {
        const twin = drawn.twin(ch, style.size, (t) => sameLook(styles[t.style], style))
        if (twin) {
          // 错开着叠画几遍的，是粗体
          const st = styles[twin.style]
          if (!st.bold && Math.hypot(twin.ox - ch.ox, twin.oy - ch.oy) > style.size * 0.008) twin.style = styleIndex({ ...st, bold: true, stroke: undefined })
          return
        }
      }
      cur.push(ch)
    },
    endLine() {
      if (cur && cur.length && horizontal) {
        const chars = addWordSpaces(clipWide(cur.filter((ch) => ch.c !== "\n"), styles), styles)
        evenOcrSizes(chars, styles, index)
        // MuPDF 会把紧挨着的表格单元格文字合成一行，这里按竖线和大间距再切开
        for (const seg of splitAtRules(chars, styles, vectors)) lines.push(makeLine(seg, styles))
      }
      cur = null
    },
  })
  st.destroy()
  return { styles, lines, vectors, images, fills }
}

/** 字号、颜色相同（叠着画的字） */
const sameLook = (a: CharStyle, b: CharStyle) => Math.abs(a.size - b.size) < 0.05 && a.color.every((v, i) => Math.abs(v - b.color[i]) < 0.02)

/** 有的字体（方正的外文、标点）登记的字宽是全角，实际按半角排：字框收到下一个字之前，不和它重叠 */
function clipWide(chars: PChar[], styles: CharStyle[]): PChar[] {
  for (let i = 0; i + 1 < chars.length; i++) {
    const a = chars[i]
    const size = styles[a.style].size
    const next = chars[i + 1].ox
    if (next > a.ox + size * 0.2 && next < a.bbox[2] - size * 0.08 && !styles[a.style].font.endsWith("PDFToolGlyphLess")) {
      a.wide = a.bbox[2]
      a.bbox = [a.bbox[0], a.bbox[1], next, a.bbox[3]]
    }
  }
  return chars
}

/**
 * 有些 PDF 的英文单词之间没有空格字符，只是把下一个词往后挪：按间隙补上空格。
 * 和这一行英文字母之间平常的间隙比（字距整体拉开的不算）。
 */
function addWordSpaces(chars: PChar[], styles: CharStyle[]): PChar[] {
  const word = /[A-Za-z0-9]/
  const gaps: number[] = []
  for (let i = 1; i < chars.length; i++) if (word.test(chars[i - 1].c) && word.test(chars[i].c)) gaps.push(chars[i].bbox[0] - chars[i - 1].bbox[2])
  if (!gaps.length) return chars
  const usual = Math.max(0, median(gaps))
  const out: PChar[] = []
  chars.forEach((b, i) => {
    const a = chars[i - 1]
    if (a && /[A-Za-z0-9,.;:!?)%’”]/.test(a.c) && /[A-Za-z0-9(“‘]/.test(b.c)) {
      const size = Math.min(styles[a.style].size, styles[b.style].size)
      const gap = b.bbox[0] - a.bbox[2]
      // 小数点、千分位后面空得多一点是字体的原因；OCR 的字宽是估计的，不看
      const inNumber = /[,.:]/.test(a.c) && /\d/.test(b.c) && /\d/.test(chars[i - 2]?.c ?? "")
      if (gap - usual > size * 0.16 && !inNumber && !styles[a.style].font.endsWith("PDFToolGlyphLess"))
        out.push({ c: " ", style: a.style, bbox: [a.bbox[2], a.bbox[1], b.bbox[0], a.bbox[3]], ox: a.bbox[2], oy: a.oy })
    }
    out.push(b)
  })
  return out
}

/** 路径是不是一个横平竖直的矩形（4 个角，或 5 个点首尾相同） */
function isAxisRect(path: mupdf.Path, ctm: mupdf.Matrix): boolean {
  if (Math.abs(ctm[1]) > 1e-3 || Math.abs(ctm[2]) > 1e-3) return false
  const pts: number[][] = []
  let ok = true
  let moves = 0
  path.walk({
    moveTo(x, y) {
      moves++
      pts.push([x, y])
    },
    lineTo(x, y) {
      pts.push([x, y])
    },
    curveTo() {
      ok = false
    },
  })
  if (!ok || moves !== 1) return false
  const last = pts[pts.length - 1]
  if (pts.length === 5 && Math.abs(last[0] - pts[0][0]) < 0.01 && Math.abs(last[1] - pts[0][1]) < 0.01) pts.pop()
  if (pts.length !== 4) return false
  // 相邻两点要么 x 相同、要么 y 相同
  return pts.every((p, i) => {
    const q = pts[(i + 1) % 4]
    return Math.abs(p[0] - q[0]) < 0.01 || Math.abs(p[1] - q[1]) < 0.01
  })
}

/** 设备颜色转成 RGB（0–1）；不认识的颜色空间返回 null */
function fillRGB(cs: mupdf.ColorSpace, c: ArrayLike<number>): RGB | null {
  if (cs.isRGB() && c.length >= 3) return [c[0], c[1], c[2]]
  if (cs.isGray() && c.length >= 1) return [c[0], c[0], c[0]]
  if (cs.isCMYK() && c.length >= 4) return [0, 1, 2].map((i) => (1 - c[i]) * (1 - c[3])) as RGB
  return null
}

/**
 * OCR 文字层每个字的宽度是按识别出的位置拉伸的，mupdf 给的字号（横竖缩放的几何平均）跟着宽窄变：
 * 数字、字母偏小，字距大的汉字偏大。同一行的 OCR 字统一用这一行汉字字号的中位数（取到 0.5 磅）
 */
function evenOcrSizes(chars: PChar[], styles: CharStyle[], index: Map<string, number>) {
  const ocr = chars.filter((c) => styles[c.style].font.endsWith("PDFToolGlyphLess"))
  if (!ocr.length) return
  const cjk = ocr.filter((c) => /[\u3400-\u9fff]/.test(c.c)).map((c) => styles[c.style].size)
  // 没有汉字的行（英文、数字）：按字高估计
  const sizes = cjk.length ? cjk : ocr.map((c) => (c.bbox[3] - c.bbox[1]) * 0.9)
  sizes.sort((a, b) => a - b)
  const size = Math.max(1, Math.round(sizes[sizes.length >> 1] * 2) / 2)
  for (const c of ocr) {
    const style = { ...styles[c.style], size }
    const k = styleKey(style)
    let si = index.get(k)
    if (si === undefined) {
      si = styles.length
      styles.push(style)
      index.set(k, si)
    }
    c.style = si
  }
}

const glyphKey = (x: number, y: number) => `${Math.round(x * 2)},${Math.round(y * 2)}`

/**
 * 用自定义 Device 遍历页面：
 * - 收集线条/色块范围（用于找表格框线；mupdf.js 的 stext 选项不提供这项）
 * - 收集描边文字的字形原点和线宽 / 字号（用于识别伪粗体、轻微加粗）
 */
/**
 * 设备回调收到的路径、文字、图片、颜色空间等对象各自持有一份引用，要等 JS 垃圾回收才释放；
 * 这里只读一下就不用了，回调结束立刻释放（逐页解析大文件时不让 WASM 内存越积越多）
 */
function releaseArgs<T extends object>(callbacks: T): T {
  const out: Record<string, unknown> = {}
  for (const [k, fn] of Object.entries(callbacks)) {
    out[k] = (...args: unknown[]) => {
      try {
        return (fn as (...a: unknown[]) => unknown)(...args)
      } finally {
        for (const a of args) if (a && typeof (a as { destroy?: unknown }).destroy === "function") (a as { destroy(): void }).destroy()
      }
    }
  }
  return out as T
}

function collectGraphics(page: mupdf.Page, out: Rect4[], images: Rect4[], hscales: Map<string, number>, fills: { rect: Rect4; color: RGB }[]): Map<string, number> {
  const stroked = new Map<string, number>()
  const push = (r: number[]) => {
    if (r[2] - r[0] < 1e4 && r[3] - r[1] < 1e4) out.push([r[0], r[1], r[2], r[3]])
  }
  const dev = new mupdf.Device(releaseArgs({
    fillPath(path, _eo, ctm, cs, color, alpha) {
      const r = path.getBounds(null as unknown as mupdf.StrokeState, ctm)
      push(r)
      // 横平竖直的矩形色块（表格底纹）：记下颜色
      if (alpha > 0.5 && r[2] - r[0] > 3 && r[3] - r[1] > 3 && isAxisRect(path, ctm)) {
        const rgb = fillRGB(cs, color)
        if (rgb && rgb.some((v) => v < 0.97)) fills.push({ rect: [r[0], r[1], r[2], r[3]], color: rgb })
      }
    },
    strokePath(path, stroke, ctm) {
      push(path.getBounds(stroke, ctm))
    },
    fillImage(_img, ctm) {
      images.push(unitRect(ctm))
    },
    fillImageMask(_img, ctm) {
      images.push(unitRect(ctm))
    },
    fillText(text, ctm) {
      // 横向缩放：字形矩阵横向、竖向的比例
      text.walk({
        showGlyph(_font, trm) {
          const m = mupdf.Matrix.concat(trm, ctm)
          const v = Math.hypot(m[2], m[3])
          if (v > 0) hscales.set(glyphKey(m[4], m[5]), Math.hypot(m[0], m[1]) / v)
        },
      })
    },
    strokeText(text, stroke, ctm) {
      // 线宽在用户空间，字号看字形矩阵的竖向缩放
      const lw = stroke.getLineWidth() * Math.sqrt(Math.abs(ctm[0] * ctm[3] - ctm[1] * ctm[2]))
      text.walk({
        showGlyph(_font, trm) {
          const m = mupdf.Matrix.concat(trm, ctm)
          const size = Math.hypot(m[2], m[3])
          if (size > 0 && !hscales.has(glyphKey(m[4], m[5]))) hscales.set(glyphKey(m[4], m[5]), Math.hypot(m[0], m[1]) / size)
          stroked.set(glyphKey(m[4], m[5]), size > 0 ? lw / size : 1)
        },
      })
    },
  }))
  try {
    page.runPageContents(dev, mupdf.Matrix.identity)
  } finally {
    dev.close()
    dev.destroy()
  }
  return stroked
}

function unitRect(m: number[]): Rect4 {
  const xs = [m[4], m[0] + m[4], m[2] + m[4], m[0] + m[2] + m[4]]
  const ys = [m[5], m[1] + m[5], m[3] + m[5], m[1] + m[3] + m[5]]
  return [Math.min(...xs), Math.min(...ys), Math.max(...xs), Math.max(...ys)]
}

/** 与给定纵向范围重叠的竖向边界：细竖线，以及纵向覆盖该范围的色块的左右边 */
export function verticalRules(vectors: Rect4[], y0: number, y1: number): number[] {
  const h = y1 - y0
  const xs: number[] = []
  for (const v of vectors) {
    const overlap = Math.min(v[3], y1) - Math.max(v[1], y0)
    if (v[2] - v[0] < 3) {
      if (overlap >= h * 0.6) xs.push((v[0] + v[2]) / 2)
    } else if (overlap >= h * 0.9) {
      xs.push(v[0], v[2])
    }
  }
  return xs
}

function splitAtRules(chars: PChar[], styles: CharStyle[], vectors: Rect4[]): PChar[][] {
  if (chars.length < 2) return [chars]
  const y0 = Math.min(...chars.map((c) => c.bbox[1]))
  const y1 = Math.max(...chars.map((c) => c.bbox[3]))
  const rules = verticalRules(vectors, y0, y1)
  const out: PChar[][] = [[chars[0]]]
  for (let i = 1; i < chars.length; i++) {
    const a = chars[i - 1]
    const b = chars[i]
    const ca = (a.bbox[0] + a.bbox[2]) / 2
    const cb = (b.bbox[0] + b.bbox[2]) / 2
    const size = styles[b.style].size
    const gap = b.bbox[0] - a.bbox[2]
    if (gap > size * 2.5 || rules.some((x) => x > ca && x < cb)) out.push([b])
    else out[out.length - 1].push(b)
  }
  return out.filter((seg) => seg.some((c) => !/\s/.test(c.c)))
}

function toRGB(color: number[]): RGB {
  if (color.length >= 3) return [color[0], color[1], color[2]]
  if (color.length === 1) return [color[0], color[0], color[0]]
  return [0, 0, 0]
}

export function makeLine(chars: PChar[], styles: CharStyle[]): PLine {
  // 去掉行首行尾空白（行尾空格会让行宽偏大，影响对齐判断）
  let a = 0
  let b = chars.length
  while (a < b && /\s/.test(chars[a].c)) a++
  while (b > a && /\s/.test(chars[b - 1].c)) b--
  if (a < b) chars = chars.slice(a, b)
  const bbox: Rect4 = [Infinity, Infinity, -Infinity, -Infinity]
  const sizeCount = new Map<number, number>()
  for (const ch of chars) {
    bbox[0] = Math.min(bbox[0], ch.bbox[0])
    bbox[1] = Math.min(bbox[1], ch.bbox[1])
    bbox[2] = Math.max(bbox[2], ch.bbox[2])
    bbox[3] = Math.max(bbox[3], ch.bbox[3])
    const s = styles[ch.style].size
    sizeCount.set(s, (sizeCount.get(s) || 0) + 1)
  }
  const size = [...sizeCount.entries()].sort((a, b) => b[1] - a[1])[0][0]
  // 行基线取出现最多的基线
  const line: PLine = { chars, bbox, baseline: median(chars.map((c) => c.oy)), size }
  if (chars.some((c) => styles[c.style]?.font.endsWith("PDFToolGlyphLess"))) line.ocr = true
  return line
}

function median(a: number[]) {
  const s = [...a].sort((x, y) => x - y)
  return s[Math.floor(s.length / 2)]
}

const isAsciiWord = (c: string | undefined) => !!c && /[A-Za-z0-9]/.test(c)

/** 把行合并为段落 */
export function groupParagraphs(pt: PageText, pageBounds: Rect4): PageParagraphs {
  const { lines, styles } = pt
  // 页面正文范围（用于判断单行段落的对齐方式）
  const textLeft = Math.min(...lines.map((l) => l.bbox[0]), pageBounds[2])
  const textRight = Math.max(...lines.map((l) => l.bbox[2]), pageBounds[0])
  // 左右都有框线的行在表格单元格里，不和外面的行连成一段（如小标题下面紧跟着表头）
  const inCell = (l: PLine) => {
    const lim = horizontalLimits(l, pt.vectors, textLeft, textRight)
    return lim.boundedL && lim.boundedR
  }
  const groups: PLine[][] = []
  const cells: boolean[] = []
  let prevCell = false
  for (const line of lines) {
    const g = groups[groups.length - 1]
    const cell = inCell(line)
    if (g && cell === prevCell && continues(g, line)) g.push(line)
    else {
      groups.push([line])
      cells.push(cell)
    }
    prevCell = cell
  }
  const paragraphs = groups.map((g, id) => buildParagraph(id, g, pt, textLeft, textRight, cells[id]))
  // 上下框线隔得很远的“格子”其实是整页正文外面画的边框、大的文本框：编辑时按普通段落处理
  const pageH = pageBounds[3] - pageBounds[1]
  for (const p of paragraphs) if (p.cell && boxHeight(p.lines[0], pt.vectors) >= pageH * 0.4) p.frame = true
  return { styles, paragraphs, obstacles: [...pt.vectors, ...pt.images] }
}

function continues(g: PLine[], line: PLine): boolean {
  const prev = g[g.length - 1]
  const size = prev.size
  if (Math.abs(line.size - size) > size * 0.15) return false
  const gap = line.baseline - prev.baseline
  if (gap <= size * 0.5 || gap > size * 2.4) return false
  if (g.length >= 2) {
    const pitch = g[1].baseline - g[0].baseline
    // OCR 识别出的行位置有几磅的误差（短行、带标点的行尤其明显）
    if (Math.abs(gap - pitch) > size * (prev.ocr || line.ocr ? 0.4 : 0.25)) return false
  }
  const left = g.length >= 2 ? Math.min(...g.slice(1).map((l) => l.bbox[0])) : prev.bbox[0]
  // 续行应从段落左边界开始（第一行可以有缩进）
  if (g.length >= 2) {
    if (Math.abs(line.bbox[0] - left) > size * 0.6) return false
  } else if (line.bbox[0] > prev.bbox[0] + size * 0.6 || line.bbox[0] < prev.bbox[0] - size * 4.5) {
    return false
  }
  // 上一行应该排满（否则上一行就是段落最后一行）
  const right = Math.max(...g.map((l) => l.bbox[2]), line.bbox[2])
  if (prev.bbox[2] < right - size * 1.5) return false
  // 下一行必须从上一行范围内开始（排除相邻栏）
  if (line.bbox[0] > prev.bbox[2] - size) return false
  // 大字（标题、红头）字距差得多的不是一段（联合发文的红头：每行一个单位名称，字数不同、各自撑满同样的宽度）。
  // 正文不看：两端对齐时后面跟着放不下的网址、长英文词，这一行的字距会被拉得很大
  if (size >= 20) {
    const pa = cjkPitch(prev)
    const pb = cjkPitch(line)
    if (pa && pb && Math.abs(pa - pb) > Math.min(pa, pb) * 0.08) return false
  }
  // 项目符号、编号开头的行是新的一条
  // （上一行以"DB31/"这样的编号、英文断开时，下一行开头的"933、"是接着上一行的，不是编号）
  const text = line.chars.map((c) => c.c).join("")
  if (LIST_MARK.test(text)) {
    const end = prev.chars.map((c) => c.c).join("").trimEnd().slice(-1)
    if (!(/^\s*\d/.test(text) && /[/\-–_A-Za-z0-9(（]/.test(end))) return false
  }
  return true
}

/** 一行里相邻两个汉字的间距（中位数）；汉字太少时为 0 */
function cjkPitch(l: PLine): number {
  const d: number[] = []
  const cs = l.chars.filter((c) => !/\s/.test(c.c)) // "上 海 市"这样中间夹空格的也算
  for (let i = 0; i + 1 < cs.length; i++) {
    const a = cs[i]
    const b = cs[i + 1]
    if (/[\u3400-\u9fff]/.test(a.c) && /[\u3400-\u9fff]/.test(b.c)) d.push(b.ox - a.ox)
  }
  if (d.length < 4) return 0
  d.sort((x, y) => x - y)
  return d[d.length >> 1]
}

/** 列表项开头：项目符号，或"1." "2、" "(3)" "（四）" "五、" "第三条"这样的编号（"2.5 亿"这种不算） */
export const LIST_MARK = /^\s*(?:[•●○■□◆◇▪▫►▶➢✓✔※❖]|第[一二三四五六七八九十百零〇\d]{1,4}[条章节](?!件)|\d{1,3}[.、)）](?!\d)|[(（]\d{1,3}[)）]|[(（][一二三四五六七八九十]{1,3}[)）]|[一二三四五六七八九十]{1,3}、)/

function buildParagraph(id: number, lines: PLine[], pt: PageText, textLeft: number, textRight: number, inCell = false): Paragraph {
  const bbox: Rect4 = [Infinity, Infinity, -Infinity, -Infinity]
  for (const l of lines) {
    bbox[0] = Math.min(bbox[0], l.bbox[0])
    bbox[1] = Math.min(bbox[1], l.bbox[1])
    bbox[2] = Math.max(bbox[2], l.bbox[2])
    bbox[3] = Math.max(bbox[3], l.bbox[3])
  }
  let text = ""
  const textStyles: number[] = []
  lines.forEach((l, i) => {
    if (i > 0) {
      const prevLast = lines[i - 1].chars[lines[i - 1].chars.length - 1]
      if (isAsciiWord(prevLast.c) && isAsciiWord(l.chars[0].c)) {
        text += " "
        textStyles.push(prevLast.style)
      }
    }
    for (const ch of l.chars) {
      for (const cp of ch.c) {
        text += cp
        textStyles.push(ch.style) // 按码点对应，与 [...text] 一一对应
      }
    }
  })
  const size = median(lines.map((l) => l.size))
  const pitch = lines.length >= 2 ? (lines[lines.length - 1].baseline - lines[0].baseline) / (lines.length - 1) : size * 1.5

  let align: Align = "left"
  let cell = false
  let left: number
  let right: number
  let firstIndent = 0
  if (lines.length >= 2) {
    left = Math.min(...lines.slice(1).map((l) => l.bbox[0]))
    right = Math.max(...lines.map((l) => l.bbox[2]))
    firstIndent = Math.max(0, lines[0].bbox[0] - left)
    // 多行的表格单元格（每行左右都有框线）
    cell = inCell
    const body = lines.slice(0, -1)
    const centers = lines.map((l) => (l.bbox[0] + l.bbox[2]) / 2)
    if (body.every((l) => Math.abs(l.bbox[2] - right) < size * 0.3)) align = "justify"
    else if (centers.every((c) => Math.abs(c - centers[0]) < 1.5) && lines.some((l) => Math.abs(l.bbox[0] - left) > size)) align = "center"
  } else {
    const l = lines[0]
    const mid = (l.bbox[0] + l.bbox[2]) / 2
    // 扫描件识别出的行位置、页面正文范围都有几磅误差
    const tol = l.ocr ? Math.max(3, size * 0.5) : 3
    // 单行段落：可用宽度扩展到页面正文范围，但遇到竖线（表格框线）或色块边缘就停下
    const lim = horizontalLimits(l, pt.vectors, textLeft, textRight)
    if (lim.boundedL && lim.boundedR) {
      // 表格单元格：对齐方式按单元格判断
      cell = true
      const lpad = l.bbox[0] - lim.left
      const rpad = lim.right - l.bbox[2]
      if (Math.abs(lpad - rpad) < Math.max(2, (lim.right - lim.left) * 0.08) && lpad > 2) {
        align = "center"
        const half = Math.min(mid - lim.left, lim.right - mid) - 1
        left = mid - half
        right = mid + half
      } else if (rpad < lpad) {
        align = "right"
        left = lim.left + 1
        right = l.bbox[2]
      } else {
        left = l.bbox[0]
        right = lim.right - 1
      }
    } else if (Math.abs(mid - (textLeft + textRight) / 2) < tol && l.bbox[0] - textLeft > size * 2) {
      align = "center"
      const half = Math.min(mid - lim.left, lim.right - mid)
      left = mid - half
      right = mid + half
    } else if (Math.abs(l.bbox[2] - textRight) < tol && l.bbox[0] - textLeft > size * 4) {
      align = "right"
      left = lim.left
      right = l.bbox[2]
    } else {
      left = l.bbox[0]
      right = Math.max(lim.right, l.bbox[2])
    }
  }
  return { id, lines, bbox, text, textStyles, align, left, right, firstIndent, pitch, size, cell, autospace: measureAutospace(lines, size) }
}

/** 行上下最近的横线（或框的上下边）之间的高度；上面或下面没有时为无穷大 */
function boxHeight(l: PLine, vectors: Rect4[]): number {
  let top = -Infinity
  let bottom = Infinity
  const w = l.bbox[2] - l.bbox[0]
  for (const v of vectors) {
    let ys: number[]
    if (v[3] - v[1] < 3) {
      // 横线：和这一行横向重叠大半
      if (Math.min(v[2], l.bbox[2]) - Math.max(v[0], l.bbox[0]) < w * 0.6) continue
      ys = [(v[1] + v[3]) / 2]
    } else if (v[0] <= l.bbox[0] + 1 && v[2] >= l.bbox[2] - 1) ys = [v[1], v[3]] // 把这一行框在里面的框
    else continue
    for (const y of ys) {
      if (y <= l.bbox[1] + 1 && y > top) top = y
      if (y >= l.bbox[3] - 1 && y < bottom) bottom = y
    }
  }
  return bottom - top
}

function horizontalLimits(l: PLine, vectors: Rect4[], textLeft: number, textRight: number) {
  // 先找离文字最近的左右竖线；没有竖线的一侧退回到页面正文范围
  let ruleL = -Infinity
  let ruleR = Infinity
  for (const x of verticalRules(vectors, l.bbox[1], l.bbox[3])) {
    if (x >= l.bbox[2] - 1 && x < ruleR) ruleR = x
    if (x <= l.bbox[0] + 1 && x > ruleL) ruleL = x
  }
  const boundedL = ruleL > -Infinity
  const boundedR = ruleR < Infinity
  const left = boundedL ? ruleL + 1 : Math.min(textLeft, l.bbox[0])
  const right = boundedR ? ruleR - 1 : Math.max(textRight, l.bbox[2])
  return { left, right, boundedL, boundedR }
}

const isCJK = (c: string) => /[\u3000-\u303f\u3400-\u9fff\uf900-\ufaff\uff00-\uffef]/.test(c)
const isLatin = (c: string) => /[A-Za-z0-9]/.test(c)

/**
 * 测量原文中英文之间的额外间距：中文与英文 / 数字交界处的间距，减去中文之间的正常间距
 * （两端对齐会给所有字加间距，要扣掉）。Word、LibreOffice 默认会在中英文之间加约 1/4 字宽。
 */
function measureAutospace(lines: PLine[], size: number): number {
  const boundary: number[] = []
  const normal: number[] = []
  for (const l of lines) {
    for (let i = 1; i < l.chars.length; i++) {
      const a = l.chars[i - 1]
      const b = l.chars[i]
      const gap = b.bbox[0] - a.bbox[2]
      if ((isCJK(a.c) && isLatin(b.c)) || (isLatin(a.c) && isCJK(b.c))) boundary.push(gap)
      else if (isCJK(a.c) && isCJK(b.c)) normal.push(gap)
    }
  }
  if (boundary.length < 1) return 0
  const extra = median(boundary) - (normal.length ? median(normal) : 0)
  return extra > size * 0.08 ? Math.min(extra, size * 0.4) : 0
}

/**
 * 阅读顺序（XY 切分）：先按上下空白切成横条，横条里再按左右空白切开，递归进行。
 * 两栏正文（两边都有多行段落、中间有完整的栏间空白）先按栏切开，左栏读完再读右栏；
 * 表格这类单行段落按"一行一行"读。
 */
export function readingOrder(ps: Paragraph[]): Paragraph[] {
  const gap = (set: Paragraph[], axis: 0 | 1) => {
    const iv = set.map((p) => [p.bbox[axis], p.bbox[axis + 2]]).sort((x, y) => x[0] - y[0])
    let end = iv[0][1]
    let best: { at: number; size: number } | null = null
    for (let i = 1; i < iv.length; i++) {
      if (iv[i][0] > end + 0.5 && (!best || iv[i][0] - end > best.size)) best = { at: (end + iv[i][0]) / 2, size: iv[i][0] - end }
      end = Math.max(end, iv[i][1])
    }
    return best
  }
  const cut = (set: Paragraph[]): Paragraph[] => {
    if (set.length <= 1) return set
    const v = gap(set, 0)
    if (v) {
      const left = set.filter((p) => p.bbox[2] <= v.at)
      const right = set.filter((p) => p.bbox[0] >= v.at)
      if (v.size >= 10 && left.some((p) => p.lines.length > 1) && right.some((p) => p.lines.length > 1)) return [...cut(left), ...cut(right)]
    }
    const h = gap(set, 1)
    if (h) return [...cut(set.filter((p) => p.bbox[3] <= h.at)), ...cut(set.filter((p) => p.bbox[1] >= h.at))]
    if (v) return [...cut(set.filter((p) => p.bbox[2] <= v.at)), ...cut(set.filter((p) => p.bbox[0] >= v.at))]
    return [...set].sort((a, b) => a.bbox[1] - b.bbox[1] || a.bbox[0] - b.bbox[0])
  }
  return cut(ps)
}
