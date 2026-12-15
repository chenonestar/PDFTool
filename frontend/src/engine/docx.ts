// PDF 转 Word（docx）：按页提取段落、表格、图片，生成可以编辑的 Word 文档。
// 尽量保留：字体、字号、粗体、斜体、颜色、对齐、缩进、行距、段间距、页面大小和方向。
// 不追求和原文一模一样（PDF 没有"段落""表格"的概念，都是推测出来的）；复杂版式用 Microsoft Word 转换效果更好。
import * as mupdf from "mupdf"
import { extractLines, groupParagraphs, makeLine, readingOrder, verticalRules, type PageText } from "./paragraphs.ts"
import type { CharStyle, Paragraph, PChar, PLine, Rect4, RGB } from "./types.ts"
import { crc32, zip, type ZipEntry } from "./zip.ts"

export interface DocxReport {
  bytes: Uint8Array
  pages: number
  paragraphs: number
  tables: number
  images: number
  /** 没有文字、整页按图片放进去的页数（扫描件） */
  scanned: number
}

const TW = 20 // 1 磅 = 20 twip
const EMU = 12700 // 1 磅 = 12700 EMU
const tw = (pt: number) => Math.max(0, Math.round(pt * TW))

// XML 里不能有的控制字符去掉，特殊字符转义
const esc = (s: string) =>
  s
    // eslint-disable-next-line no-control-regex
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f￾￿]/g, "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")

const hex = (c: number[]) => c.map((v) => Math.round(Math.max(0, Math.min(1, v)) * 255).toString(16).padStart(2, "0")).join("").toUpperCase()

/** PDF 里的字体名 → Word 里的字体：[西文字体, 中文字体] */
export function wordFont(s: CharStyle): [string, string] {
  const n = s.font.toLowerCase().replace(/[\s_-]/g, "")
  const cjk = (name: string): [string, string] => [name, name]
  if (/glyphless/.test(n)) return cjk("宋体") // OCR 文字层
  if (/kai|楷/.test(n)) return cjk("楷体")
  if (/fangsong|仿宋|fs[_-]?gb/.test(n)) return cjk("仿宋")
  if (/yahei|雅黑/.test(n)) return cjk("微软雅黑")
  if (/dengxian|等线/.test(n)) return cjk("等线")
  if (/simhei|heiti|黑体|stheiti|notosanscjk|notosanssc|sourcehansans|思源黑/.test(n)) return cjk("黑体")
  if (/simsun|nsimsun|songti|宋体|stsong|notoserifcjk|notoserifsc|sourcehanserif|思源宋|fzshusong|方正书宋/.test(n)) return cjk("宋体")
  if (/xiaobiaosong|小标宋/.test(n)) return cjk("方正小标宋简体")
  const east = s.serif ? "宋体" : "微软雅黑"
  if (/timesnewroman|times/.test(n)) return ["Times New Roman", east]
  if (/arial|helvetica|liberationsans|arimo/.test(n)) return ["Arial", east]
  if (/calibri|carlito/.test(n)) return ["Calibri", east]
  if (/cambria|caladea/.test(n)) return ["Cambria", east]
  if (/courier|consolas|mono/.test(n)) return ["Courier New", east]
  if (/georgia/.test(n)) return ["Georgia", east]
  if (/verdana/.test(n)) return ["Verdana", east]
  if (/tahoma/.test(n)) return ["Tahoma", east]
  if (/symbol/.test(n)) return ["Symbol", east]
  if (/wingdings/.test(n)) return ["Wingdings", east]
  return s.serif ? ["Times New Roman", east] : ["Arial", east]
}

/** 按原样排的段落：字距已经按原文算好，不要 Word 再在中文和英文、数字之间自动加空 */
const NO_AUTOSPACE = `<w:autoSpaceDE w:val="0"/><w:autoSpaceDN w:val="0"/>`

/** 横向缩放（百分比）和字距（磅） */
interface Track {
  scale: number
  spacing: number
}
const NO_TRACK: Track = { scale: 100, spacing: 0 }

/**
 * 原文的字是不是压扁/拉宽了、字距是不是加大了（公文的红头、发文机关常这样排）：
 * 汉字在各种字体里都是一个字宽，拿原文里汉字的宽度、间距和字号一比就知道
 */
function tracking(p: Paragraph, styles: CharStyle[]): Track {
  const scales: number[] = []
  const gaps: number[] = []
  for (const l of p.lines)
    for (let i = 0; i + 1 < l.chars.length; i++) {
      const c = l.chars[i]
      const n = l.chars[i + 1]
      if (!CJK.test(c.c) || !CJK.test(n.c)) continue
      const size = styles[c.style]?.size ?? p.size
      const w = c.bbox[2] - c.bbox[0]
      scales.push(w / size)
      gaps.push((n.ox - c.ox - w) / size)
    }
  if (scales.length < 2) return NO_TRACK
  const med = (a: number[]) => [...a].sort((x, y) => x - y)[Math.floor(a.length / 2)]
  const sc = med(scales)
  const gap = med(gaps)
  return {
    scale: Math.abs(sc - 1) < 0.03 ? 100 : Math.round(Math.max(0.33, Math.min(2, sc)) * 100),
    spacing: Math.abs(gap) < 0.01 ? 0 : Math.round(Math.max(-0.5, Math.min(3, gap)) * p.size * TW) / TW,
  }
}
const CJK = /^[\u3000-\u303f\u3400-\u9fff\uf900-\ufaff\uff00-\uffef]$/

function runXml(text: string, s: CharStyle, tr: Track = NO_TRACK): string {
  if (!text) return ""
  const [latin, east] = wordFont(s)
  const sz = Math.max(2, Math.round(s.size * 2))
  let pr = `<w:rFonts w:ascii="${esc(latin)}" w:hAnsi="${esc(latin)}" w:eastAsia="${esc(east)}" w:cs="${esc(latin)}"/>`
  if (s.bold) pr += "<w:b/><w:bCs/>"
  if (s.italic) pr += "<w:i/><w:iCs/>"
  const c = hex(s.color)
  if (c !== "000000") pr += `<w:color w:val="${c}"/>`
  if (tr.spacing) pr += `<w:spacing w:val="${Math.round(tr.spacing * TW)}"/>`
  if (tr.scale !== 100) pr += `<w:w w:val="${tr.scale}"/>`
  pr += `<w:sz w:val="${sz}"/><w:szCs w:val="${sz}"/>`
  // 制表符、换行要用专门的元素
  const parts = text.split(/(\t|\n)/)
  let body = ""
  for (const p of parts) {
    if (p === "\t") body += "<w:tab/>"
    else if (p === "\n") body += "<w:br/>"
    else if (p) body += `<w:t xml:space="preserve">${esc(p)}</w:t>`
  }
  return `<w:r><w:rPr>${pr}</w:rPr>${body}</w:r>`
}

/**
 * 重排的段落：估算每行在 Word 里的宽度（汉字、全角标点按一个字宽算，不靠标点挤压），
 * 比原来宽出余量的，整段收紧一点字距，让 Word 断行的位置和原来一样，不至于每行挤出一两个字、多折出一行
 */
function fitTrack(p: Paragraph, styles: CharStyle[], tr: Track): Track {
  let need = 0
  for (const l of p.lines.slice(0, -1)) {
    if (l.chars.length < 2) continue
    let w = 0
    for (const c of l.chars) {
      const size = styles[c.style]?.size ?? p.size
      w += (CJK.test(c.c) ? (size * tr.scale) / 100 : c.bbox[2] - c.bbox[0]) + tr.spacing
    }
    w -= tr.spacing
    const over = w - (l.bbox[2] - l.bbox[0]) - p.size * 0.4
    if (over > 0) need = Math.max(need, over / (l.chars.length - 1))
  }
  if (!need) return tr
  const spacing = Math.max(tr.spacing - need, -p.size * 0.25)
  return { scale: tr.scale, spacing: Math.round(spacing * TW) / TW }
}

/** 段落的文字按样式分成几段 run */
function runsXml(p: Paragraph, styles: CharStyle[]): string {
  const tr = fitTrack(p, styles, tracking(p, styles))
  const cps = [...p.text]
  let out = ""
  let start = 0
  for (let i = 1; i <= cps.length; i++) {
    if (i === cps.length || p.textStyles[i] !== p.textStyles[start]) {
      out += runXml(cps.slice(start, i).join(""), styles[p.textStyles[start]] ?? styles[0], tr)
      start = i
    }
  }
  return out
}

interface Margins {
  left: number
  right: number
  top: number
  bottom: number
  /** 页眉顶、页脚底到纸边的距离 */
  header?: number
  footer?: number
}

const JC: Record<string, string> = { left: "left", justify: "both", center: "center", right: "right" }

/**
 * 竖向位置的模型：段落都用固定行高，Word 把基线放在行顶往下约 0.8 个行高处。
 * 多行段落的行高用原来的行距（至少 1.1 倍字号，太小字会被截掉）；单行段落 1.25 倍字号。
 */
const BASE = 0.8
const lineH = (p: Paragraph) => (p.lines.length > 1 ? Math.max(p.pitch, p.size * 1.1) : p.size * 1.25)
/** 段落第一行在 Word 里的行顶 */
const lineTop = (p: Paragraph) => (p.cell ? p.bbox[1] - 2 : p.lines[0].baseline - BASE * lineH(p))

const XML_DECL = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n'
const NS =
  'xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships" ' +
  'xmlns:wp="http://schemas.openxmlformats.org/drawingml/2006/wordprocessingDrawing" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" ' +
  'xmlns:pic="http://schemas.openxmlformats.org/drawingml/2006/picture" xmlns:wps="http://schemas.microsoft.com/office/word/2010/wordprocessingShape"'

/**
 * 按原来的位置排的文字（单行段落、按原样断行的段落、表格、文本框）：每行之间换行；
 * 字距按原文逐字算（每行取中位数，明显不同的字单独设，如"上 海 市 统 计 局 文件"里"局"后面的空当）
 */
function exactRunsXml(p: Paragraph, styles: CharStyle[]): string {
  const segs: { text: string; style: number; tr: Track }[] = []
  const push = (text: string, style: number, tr: Track) => {
    const last = segs[segs.length - 1]
    if (last && last.style === style && last.tr.scale === tr.scale && last.tr.spacing === tr.spacing) last.text += text
    else segs.push({ text, style, tr })
  }
  const para = tracking(p, styles)
  p.lines.forEach((l, li) => {
    if (li > 0) push("\n", l.chars[0].style, NO_TRACK)
    const lt = tracking({ ...p, lines: [l] }, styles)
    const base = lt === NO_TRACK ? para : lt
    l.chars.forEach((c, i) => {
      const size = styles[c.style]?.size ?? p.size
      const w = c.bbox[2] - c.bbox[0]
      const n = l.chars[i + 1]
      let scale = base.scale
      if (CJK.test(c.c)) {
        const sc = w / size
        scale = Math.abs(sc - 1) < 0.04 ? 100 : Math.round(Math.max(0.33, Math.min(2, sc)) * 20) * 5
      }
      let spacing = 0
      if (n) {
        const gap = n.ox - c.ox - w
        if (c.c === " ") spacing = w + gap > size * 0.6 ? w + gap - size * 0.4 : 0 // 很宽的空格（原文用空格对齐）
        else spacing = Math.abs(gap - base.spacing) > size * 0.15 ? gap : base.spacing
      }
      push(c.c, c.style, { scale, spacing: Math.round(Math.max(-size * 0.5, Math.min(size * 6, spacing)) * TW) / TW })
    })
  })
  return segs.map((x) => runXml(x.text, styles[x.style] ?? styles[0], x.tr)).join("")
}

/**
 * 普通段落；x0、x1 是所在栏（或版心）的左右边。
 * 排满一行的多行段落让 Word 自动换行；单行段落、每行都没排满的段落（简历、地址这种）按原来的位置断行，
 * 右边不缩进（Word 里的字体稍宽也不会提前折行）。
 */
function paraXml(p: Paragraph, styles: CharStyle[], x0: number, x1: number, before: number, outline: number | null, tail = "", heading = false): string {
  const multi = p.lines.length > 1
  // 居中的、字比正文大的多行段落多半是标题，按原来的位置断行
  const reflow = multi && p.right >= x1 - p.size * 2 && p.align !== "center" && !heading
  let ppr = `${reflow ? "" : NO_AUTOSPACE}<w:snapToGrid w:val="0"/><w:spacing w:before="${tw(before)}" w:after="0" w:line="${tw(lineH(p))}" w:lineRule="exact"/>`
  let left: number
  let right = 0
  let first = 0
  let jc: string
  // 不到半个字（扫描件识别出的文字不到一个字）的缩进是误差（行的位置差几磅），对齐到页边
  const jitter = p.size * (p.lines.some((l) => l.ocr) ? 1 : 0.5)
  if (reflow) {
    left = p.align === "center" ? 0 : p.left - x0
    right = p.align === "center" ? 0 : x1 - p.right
    first = p.firstIndent
    jc = JC[p.align] ?? "left"
    left = left < jitter ? 0 : left
    if (Math.abs(first) < jitter) first = 0
    // 留一点余量（不到一个汉字宽，不会多挤进一个字）：Word 里的字体（特别是数字、英文）稍宽时，不至于每段都多折出一行
    right = (right > 6 ? right : 0) - p.size * 0.8
  } else {
    // 按原样断行的：Word 里字（特别是数字、英文）稍宽时，宁可伸进页边一点也不折行
    const slack = p.size * 2
    const l = multi ? p.left : p.bbox[0]
    const c = (p.bbox[0] + p.bbox[2]) / 2
    if (p.align === "center") {
      // 以原来的中线居中
      left = c - x0 - (x1 - c) - slack
      right = x0 + x1 - 2 * c - slack
      jc = "center"
    } else if (p.align === "right" && x1 - p.bbox[2] < p.size) {
      left = -slack
      jc = "right"
    } else {
      left = l - x0 < jitter ? 0 : l - x0
      right = -slack
      first = multi && Math.abs(p.firstIndent) >= jitter ? p.firstIndent : 0
      jc = "left"
    }
  }
  const twi = (v: number) => Math.round(v * TW)
  ppr += `<w:ind w:left="${twi(left)}" w:right="${twi(right)}" w:firstLine="${tw(first)}"/>`
  ppr += `<w:jc w:val="${jc}"/>`
  if (outline !== null) ppr += `<w:outlineLvl w:val="${Math.min(8, outline)}"/>`
  return `<w:p><w:pPr>${ppr}</w:pPr>${reflow ? runsXml(p, styles) : exactRunsXml(p, styles)}${tail}</w:p>`
}

/** 用图文框把段落固定在原来的位置（页面坐标，b 是页面范围）；按原来的位置断行 */
/** 文本框占的范围（页面坐标） */
function frameRect(p: Paragraph): Rect4 {
  const x = p.lines.length > 1 ? Math.min(p.left, p.bbox[0]) : p.bbox[0]
  const slack = p.size * 1.5 // Word 里的字体可能稍宽
  const fx = p.align === "center" ? x - slack / 2 : p.align === "right" ? x - slack : x
  return [fx, lineTop(p), fx + p.bbox[2] - x + slack, lineTop(p) + p.lines.length * lineH(p)]
}

/** 浮动文本框：把段落固定在原来的位置（页面坐标，b 是页面范围），不挤开别的文字；按原来的位置断行 */
function textBoxXml(p: Paragraph, styles: CharStyle[], b: Rect4): string {
  const multi = p.lines.length > 1
  const x = multi ? Math.min(p.left, p.bbox[0]) : p.bbox[0]
  const jc = p.align === "center" ? "center" : p.align === "right" ? "right" : "left"
  const r = frameRect(p)
  const left = multi && jc === "left" ? p.left - x : 0
  const first = multi && jc === "left" ? p.lines[0].bbox[0] - p.left : 0
  const ind = first < 0 ? `w:hanging="${tw(-first)}"` : `w:firstLine="${tw(first)}"`
  const ppr =
    `${NO_AUTOSPACE}<w:snapToGrid w:val="0"/><w:spacing w:before="0" w:after="0" w:line="${tw(lineH(p))}" w:lineRule="exact"/>` +
    `<w:ind w:left="${tw(left)}" w:right="0" ${ind}/><w:jc w:val="${jc}"/>`
  const para = `<w:p><w:pPr>${ppr}</w:pPr>${exactRunsXml(p, styles)}</w:p>`
  const cx = Math.round((r[2] - r[0]) * EMU)
  const cy = Math.round((r[3] - r[1]) * EMU)
  const id = drawingId++
  return (
    `<w:r><w:drawing><wp:anchor distT="0" distB="0" distL="0" distR="0" simplePos="0" relativeHeight="${id + 2}" behindDoc="0" locked="0" layoutInCell="1" allowOverlap="1">` +
    `<wp:simplePos x="0" y="0"/><wp:positionH relativeFrom="page"><wp:posOffset>${Math.round((r[0] - b[0]) * EMU)}</wp:posOffset></wp:positionH>` +
    `<wp:positionV relativeFrom="page"><wp:posOffset>${Math.round((r[1] - b[1]) * EMU)}</wp:posOffset></wp:positionV>` +
    `<wp:extent cx="${cx}" cy="${cy}"/><wp:effectExtent l="0" t="0" r="0" b="0"/><wp:wrapNone/>` +
    `<wp:docPr id="${id}" name="文本框 ${id}"/><wp:cNvGraphicFramePr/>` +
    `<a:graphic><a:graphicData uri="http://schemas.microsoft.com/office/word/2010/wordprocessingShape"><wps:wsp><wps:cNvSpPr txBox="1"/>` +
    `<wps:spPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="${cx}" cy="${cy}"/></a:xfrm><a:prstGeom prst="rect"><a:avLst/></a:prstGeom><a:noFill/><a:ln><a:noFill/></a:ln></wps:spPr>` +
    `<wps:txbx><w:txbxContent>${para}</w:txbxContent></wps:txbx>` +
    `<wps:bodyPr rot="0" vert="horz" wrap="square" lIns="0" tIns="0" rIns="0" bIns="0" anchor="t" anchorCtr="0"><a:noAutofit/></wps:bodyPr>` +
    `</wps:wsp></a:graphicData></a:graphic></wp:anchor></w:drawing></w:r>`
  )
}

/** 同一行上左右并排的几段（如"联系人：王五      日期：……"）：合成一段，用制表位对齐 */
function rowXml(row: Paragraph[], styles: CharStyle[], x0: number, before: number, tail = ""): string {
  const pitch = Math.max(...row.map(lineH))
  const tabs = row
    .slice(1)
    .map((p) => `<w:tab w:val="left" w:pos="${tw(p.bbox[0] - x0)}"/>`)
    .join("")
  const ppr =
    `<w:tabs>${tabs}</w:tabs>${NO_AUTOSPACE}<w:snapToGrid w:val="0"/><w:spacing w:before="${tw(before)}" w:after="0" w:line="${tw(pitch)}" w:lineRule="exact"/>` +
    `<w:ind w:left="${tw(Math.max(0, row[0].bbox[0] - x0))}" w:right="${-Math.round(row[0].size * 2 * TW)}" w:firstLine="0"/><w:jc w:val="left"/>`
  const runs = row.map((p) => exactRunsXml(p, styles)).join("<w:r><w:tab/></w:r>")
  return `<w:p><w:pPr>${ppr}</w:pPr>${runs}${tail}</w:p>`
}

/** 很矮的空段落（表格后面、分节用） */
const thinPara = (inner = "") => `<w:p><w:pPr><w:spacing w:before="0" w:after="0" w:line="20" w:lineRule="exact"/>${inner}</w:pPr></w:p>`

/** 两栏的栏宽和栏间距（磅） */
interface Cols {
  w1: number
  space: number
  w2: number
}

/** 节属性里页眉页脚引用的占位（生成文件时才知道用哪个页眉页脚） */
const HF_MARK = "<!--hf-->"

function sectPr(w: number, h: number, m: Margins, cols: Cols | null = null, continuous = false): string {
  const orient = w > h ? ' w:orient="landscape"' : ""
  const colXml = cols
    ? `<w:cols w:num="2" w:space="${tw(cols.space)}" w:equalWidth="0"><w:col w:w="${tw(cols.w1)}" w:space="${tw(cols.space)}"/><w:col w:w="${tw(cols.w2)}"/></w:cols>`
    : `<w:cols w:space="425"/>`
  return (
    `<w:sectPr>${HF_MARK}${continuous ? '<w:type w:val="continuous"/>' : ""}<w:pgSz w:w="${tw(w)}" w:h="${tw(h)}"${orient}/>` +
    `<w:pgMar w:top="${tw(m.top)}" w:right="${tw(m.right)}" w:bottom="${tw(m.bottom)}" w:left="${tw(m.left)}" w:header="${tw(m.header ?? 0)}" w:footer="${tw(m.footer ?? 0)}" w:gutter="0"/>` +
    `${colXml}</w:sectPr>`
  )
}

// ---------- 图片 ----------

interface PageImage {
  bbox: Rect4
  bytes: Uint8Array
  ext: "png" | "jpeg"
}

/** 取页面上的图片（转成 PNG 或 JPEG）；批注、表单域、签章画成透明背景的图片 */
/** 记录透明组：画在半透明组里的图（形状的阴影、发光效果）不是真正的图片，交给图形层画 */
function decorTracker() {
  const groups: number[] = []
  const t = {
    // 半透明组里的图（阴影）；带透明背景的图片（图片自己的蒙版）不算
    decor: () => groups.some((a) => a < 0.99),
    callbacks: {
      beginGroup: (_a: unknown, _cs: unknown, _i: unknown, _k: unknown, _b: unknown, alpha: number) => void groups.push(alpha),
      endGroup: () => void groups.pop(),
    },
  }
  return t
}

function pageImages(page: mupdf.Page): PageImage[] {
  const out: PageImage[] = []
  let maskDepth = 0
  const tr = decorTracker()
  const dev = new mupdf.Device({
    ...tr.callbacks,
    // 软蒙版里画的图只是蒙版，不是内容
    beginMask() {
      maskDepth++
    },
    endMask() {
      maskDepth = Math.max(0, maskDepth - 1)
    },
    fillImage(img, ctm) {
      if (out.length >= 60 || maskDepth > 0 || tr.decor()) return
      const bbox = unitRect(ctm)
      if (bbox[2] - bbox[0] < 6 || bbox[3] - bbox[1] < 6) return
      try {
        const enc = encodeImage(img)
        if (enc) out.push({ bbox, ...enc })
      } catch {
        // 解不出来的图片跳过
      }
    },
  })
  try {
    page.runPageContents(dev, mupdf.Matrix.identity)
  } finally {
    dev.close()
    dev.destroy()
  }
  if (page instanceof mupdf.PDFPage) {
    const annots: mupdf.PDFAnnotation[] = [...page.getAnnotations(), ...page.getWidgets()]
    for (const a of annots) {
      if (out.length >= 60) break
      try {
        const type = a.getType()
        // 链接、弹出窗口不是看得见的内容；隐藏的批注不放
        if (type === "Link" || type === "Popup" || a.getFlags() & (2 | 32)) continue
        const bbox = a.getBounds() as Rect4
        const w = bbox[2] - bbox[0]
        const h = bbox[3] - bbox[1]
        if (w < 4 || h < 4) continue
        // 2 倍分辨率（144 DPI），太大的降一些
        const s = Math.min(2, Math.sqrt(4_000_000 / (w * h)))
        const pix = a.toPixmap([s, 0, 0, s, -bbox[0] * s, -bbox[1] * s], mupdf.ColorSpace.DeviceRGB, true)
        try {
          const px = pix.getPixels()
          let seen = false
          for (let i = 3; i < px.length; i += 4)
            if (px[i]) {
              seen = true
              break
            }
          if (seen) out.push({ bbox, bytes: pix.asPNG(), ext: "png" })
        } finally {
          pix.destroy()
        }
      } catch {
        // 画不出来的批注跳过
      }
    }
  }
  return out
}

/**
 * 线条、色块、边框等图形：画成一张透明底的图，衬在文字下面（红头文件的红线、方框等）。
 * 表格范围里的线不画（表格本身有框线）。没有图形，或者只有白色背景时返回 null。
 */
function vectorLayer(page: mupdf.Page, skip: Rect4[]): PageImage | null {
  const inside = (r: Rect4) => skip.some((t) => r[0] >= t[0] - 3 && r[1] >= t[1] - 3 && r[2] <= t[2] + 3 && r[3] <= t[3] + 3)
  const pb = page.getBounds()
  // 第一遍：找出要画的图形的范围
  let box: Rect4 | null = null
  let maskDepth = 0
  const keepRect = (r: Rect4) => {
    if (inside(r)) return false
    const c: Rect4 = [Math.max(pb[0], r[0]), Math.max(pb[1], r[1]), Math.min(pb[2], r[2]), Math.min(pb[3], r[3])]
    if (c[2] <= c[0] || c[3] <= c[1]) return false
    box = box ? [Math.min(box[0], c[0]), Math.min(box[1], c[1]), Math.max(box[2], c[2]), Math.max(box[3], c[3])] : c
    return true
  }
  const keep = (path: mupdf.Path, ctm: mupdf.Matrix, stroke: mupdf.StrokeState | null) => {
    if (maskDepth > 0) return true
    try {
      return keepRect(path.getBounds(stroke as mupdf.StrokeState, ctm) as Rect4)
    } catch {
      return false
    }
  }
  // 阴影这类装饰用的图（见 decorTracker）也画在图形层里
  let tr = decorTracker()
  const decorImage = (ctm: mupdf.Matrix) => maskDepth > 0 || (tr.decor() && keepRect(unitRect(ctm as number[])))
  const probe = new mupdf.Device({
    ...tr.callbacks,
    beginMask: () => void maskDepth++,
    endMask: () => void (maskDepth = Math.max(0, maskDepth - 1)),
    fillPath: (path, _eo, ctm) => void keep(path, ctm, null),
    strokePath: (path, stroke, ctm) => void keep(path, ctm, stroke),
    fillImage: (_img, ctm) => void decorImage(ctm),
  })
  try {
    page.runPageContents(probe, mupdf.Matrix.identity)
  } finally {
    probe.close()
    probe.destroy()
  }
  const area = box as Rect4 | null
  if (!area) return null
  // 第二遍：只把这些图形画出来（文字、图片不画；裁剪、透明组照常）
  const bx = [Math.floor(area[0]) - 1, Math.floor(area[1]) - 1, Math.ceil(area[2]) + 1, Math.ceil(area[3]) + 1]
  const s = Math.min(2, Math.sqrt(4_000_000 / ((bx[2] - bx[0]) * (bx[3] - bx[1]))))
  const pix = new mupdf.Pixmap(mupdf.ColorSpace.DeviceRGB, [0, 0, Math.ceil((bx[2] - bx[0]) * s), Math.ceil((bx[3] - bx[1]) * s)], true)
  pix.clear()
  const draw = new mupdf.DrawDevice([s, 0, 0, s, -bx[0] * s, -bx[1] * s], pix)
  maskDepth = 0
  tr = decorTracker()
  const dev = new mupdf.Device({
    fillPath(path, eo, ctm, cs, color, alpha) {
      if (keep(path, ctm, null)) draw.fillPath(path, eo, ctm, cs, color as mupdf.Color, alpha)
    },
    strokePath(path, stroke, ctm, cs, color, alpha) {
      if (keep(path, ctm, stroke)) draw.strokePath(path, stroke, ctm, cs, color as mupdf.Color, alpha)
    },
    fillShade: (shade, ctm, alpha) => draw.fillShade(shade, ctm, alpha),
    // 蒙版里的内容照画（它决定哪里透明），蒙版外的文字、图片不画
    fillText: (text, ctm, cs, color, alpha) => void (maskDepth > 0 && draw.fillText(text, ctm, cs, color as mupdf.Color, alpha)),
    fillImage: (img, ctm, alpha) => void (decorImage(ctm) && draw.fillImage(img, ctm, alpha)),
    fillImageMask: (img, ctm, cs, color, alpha) => void (maskDepth > 0 && draw.fillImageMask(img, ctm, cs, color as mupdf.Color, alpha)),
    clipPath(path, eo, ctm) {
      draw.clipPath(path, eo, ctm)
    },
    clipStrokePath(path, stroke, ctm) {
      draw.clipStrokePath(path, stroke, ctm)
    },
    clipText(text, ctm) {
      draw.clipText(text, ctm)
    },
    clipStrokeText(text, stroke, ctm) {
      draw.clipStrokeText(text, stroke, ctm)
    },
    clipImageMask(img, ctm) {
      draw.clipImageMask(img, ctm)
    },
    popClip() {
      draw.popClip()
    },
    beginMask(area, lum, cs, color) {
      maskDepth++
      draw.beginMask(area, lum, cs, color as mupdf.Color)
    },
    endMask() {
      maskDepth = Math.max(0, maskDepth - 1)
      draw.endMask()
    },
    beginGroup(area, cs, iso, ko, blend, alpha) {
      tr.callbacks.beginGroup(area, cs, iso, ko, blend, alpha)
      draw.beginGroup(area, cs, iso, ko, blend, alpha)
    },
    endGroup() {
      tr.callbacks.endGroup()
      draw.endGroup()
    },
    beginTile: (area, view, xs, ys, ctm, id, docId) => draw.beginTile(area, view, xs, ys, ctm, id, docId),
    endTile: () => draw.endTile(),
  })
  try {
    page.runPageContents(dev, mupdf.Matrix.identity)
  } finally {
    dev.close()
    dev.destroy()
    draw.close()
    draw.destroy()
  }
  try {
    // 只有白色（背景色块）的不要（像素是预乘过透明度的）
    const px = pix.getPixels()
    let ink = false
    for (let i = 0; i < px.length; i += 4) {
      const a = px[i + 3]
      const lim = (a * 235) / 255
      if (a > 24 && (px[i] < lim || px[i + 1] < lim || px[i + 2] < lim)) {
        ink = true
        break
      }
    }
    if (!ink) return null
    return { bbox: bx as Rect4, bytes: pix.asPNG(), ext: "png" }
  } finally {
    pix.destroy()
  }
}

function unitRect(m: number[]): Rect4 {
  const xs = [m[4], m[0] + m[4], m[2] + m[4], m[0] + m[2] + m[4]]
  const ys = [m[5], m[1] + m[5], m[3] + m[5], m[1] + m[3] + m[5]]
  return [Math.min(...xs), Math.min(...ys), Math.max(...xs), Math.max(...ys)]
}

function encodeImage(img: mupdf.Image): { bytes: Uint8Array; ext: "png" | "jpeg" } | null {
  if (img.getImageMask()) return null
  // 用完的 Pixmap 都要释放（WASM 内存不会自动回收）
  const pool: mupdf.Pixmap[] = []
  const keep = (p: mupdf.Pixmap) => (pool.push(p), p)
  try {
    let pix = keep(img.toPixmap())
    const cs = pix.getColorSpace()
    if (!cs || (!cs.isRGB() && !cs.isGray())) pix = keep(pix.convertToColorSpace(mupdf.ColorSpace.DeviceRGB, false))
    const w = pix.getWidth()
    const h = pix.getHeight()
    // 带透明蒙版（SMask）的图片：合成透明通道，存 PNG
    const mask = img.getMask()
    if (mask) {
      const mp = keep(mask.toPixmap())
      if (mp.getWidth() === w && mp.getHeight() === h && mp.getNumberOfComponents() === 1) {
        const rgb = pix.getColorSpace()?.isGray() ? keep(pix.convertToColorSpace(mupdf.ColorSpace.DeviceRGB, false)) : pix
        const rgba = keep(new mupdf.Pixmap(mupdf.ColorSpace.DeviceRGB, [0, 0, w, h], true))
        // getNumberOfComponents 已经包含透明通道
        const src = rgb.getPixels()
        const sn = rgb.getNumberOfComponents()
        const a = mp.getPixels()
        const an = mp.getNumberOfComponents()
        const dst = rgba.getPixels()
        for (let i = 0, n = w * h; i < n; i++) {
          dst[i * 4] = src[i * sn]
          dst[i * 4 + 1] = src[i * sn + 1]
          dst[i * 4 + 2] = src[i * sn + 2]
          dst[i * 4 + 3] = a[i * an]
        }
        return { bytes: rgba.asPNG(), ext: "png" }
      }
    }
    // 照片之类的大图用 JPEG（文件小），小图、图标用 PNG（清楚）
    if (!pix.getAlpha() && w * h > 160_000) return { bytes: pix.asJPEG(88, false), ext: "jpeg" }
    return { bytes: pix.asPNG(), ext: "png" }
  } finally {
    for (const p of pool) p.destroy()
  }
}

// 图片编号：在一个文档里不重复就行
let drawingId = 1
function graphicXml(rid: string, cx: number, cy: number, id: number, name: string): string {
  return (
    `<wp:docPr id="${id}" name="${esc(name)}"/><wp:cNvGraphicFramePr><a:graphicFrameLocks noChangeAspect="1"/></wp:cNvGraphicFramePr>` +
    `<a:graphic><a:graphicData uri="http://schemas.openxmlformats.org/drawingml/2006/picture"><pic:pic>` +
    `<pic:nvPicPr><pic:cNvPr id="${id}" name="${esc(name)}"/><pic:cNvPicPr/></pic:nvPicPr>` +
    `<pic:blipFill><a:blip r:embed="${rid}"/><a:stretch><a:fillRect/></a:stretch></pic:blipFill>` +
    `<pic:spPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="${cx}" cy="${cy}"/></a:xfrm><a:prstGeom prst="rect"><a:avLst/></a:prstGeom></pic:spPr>` +
    `</pic:pic></a:graphicData></a:graphic>`
  )
}

/** 嵌入行内的图片（扫描页） */
function imageXml(rid: string, wPt: number, hPt: number, name: string): string {
  const cx = Math.round(wPt * EMU)
  const cy = Math.round(hPt * EMU)
  const id = drawingId++
  return (
    `<w:r><w:drawing><wp:inline distT="0" distB="0" distL="0" distR="0"><wp:extent cx="${cx}" cy="${cy}"/>` +
    `${graphicXml(rid, cx, cy, id, name)}</wp:inline></w:drawing></w:r>`
  )
}

/** 浮动图片：按原来的位置放在页面上（相对页面左上角），浮于文字上方、不挤开文字（印章压在字上） */
function anchorXml(rid: string, r: Rect4, name: string, behind = false): string {
  const cx = Math.round((r[2] - r[0]) * EMU)
  const cy = Math.round((r[3] - r[1]) * EMU)
  const id = drawingId++
  return (
    `<w:r><w:drawing><wp:anchor distT="0" distB="0" distL="0" distR="0" simplePos="0" relativeHeight="${id + 2}" behindDoc="${behind ? 1 : 0}" locked="0" layoutInCell="1" allowOverlap="1">` +
    `<wp:simplePos x="0" y="0"/><wp:positionH relativeFrom="page"><wp:posOffset>${Math.round(r[0] * EMU)}</wp:posOffset></wp:positionH>` +
    `<wp:positionV relativeFrom="page"><wp:posOffset>${Math.round(r[1] * EMU)}</wp:posOffset></wp:positionV>` +
    `<wp:extent cx="${cx}" cy="${cy}"/><wp:effectExtent l="0" t="0" r="0" b="0"/><wp:wrapNone/>` +
    `${graphicXml(rid, cx, cy, id, name)}</wp:anchor></w:drawing></w:r>`
  )
}

// ---------- 表格 ----------

/** 把连续的表格单元格段落拼成 Word 表格 */
function tableXml(
  cells: Paragraph[],
  styles: CharStyle[],
  vectors: Rect4[],
  x0: number,
  region: Rect4 | null,
  fills: { rect: Rect4; color: RGB }[] = [],
): { xml: string; height: number } | null {
  const sorted = [...cells].sort((a, b) => a.bbox[1] - b.bbox[1] || a.bbox[0] - b.bbox[0])
  const mid = (c: Paragraph) => (c.bbox[1] + c.bbox[3]) / 2
  // 横线：表格范围内细长的横向图形
  const area = region ?? [Math.min(...cells.map((c) => c.bbox[0])), Math.min(...cells.map((c) => c.bbox[1])), Math.max(...cells.map((c) => c.bbox[2])), Math.max(...cells.map((c) => c.bbox[3]))]
  const hs: Rect4[] = []
  for (const v of vectors) {
    if (v[3] - v[1] > 2.5 || v[2] - v[0] < 8 || v[2] < area[0] || v[0] > area[2] || v[1] < area[1] - 3 || v[3] > area[3] + 3) continue
    hs.push(v)
  }
  hs.sort((a, b) => a[1] + a[3] - b[1] - b[3])
  const hrules: number[] = []
  // 每条横线横跨的范围（合并单元格那里的横线是断开的）
  const ruleSegs: [number, number][][] = []
  for (const v of hs) {
    const y = (v[1] + v[3]) / 2
    if (!hrules.length || y - hrules[hrules.length - 1] > 3) {
      hrules.push(y)
      ruleSegs.push([])
    }
    ruleSegs[ruleSegs.length - 1].push([v[0], v[2]])
  }
  const covers = (k: number, x: number) => ruleSegs[k].some(([a, b]) => x >= a - 1 && x <= b + 1)
  // 分行：有横线时按横线分（两行字的格子不会被拆开）；否则竖向重叠的算同一行
  let rows: Paragraph[][] = []
  let ys: number[] | null = null
  // 每格从哪一行到哪一行（上下合并的单元格跨几行）
  const rowEnd = new Map<Paragraph, number>()
  if (hrules.length >= 2 && cells.every((c) => mid(c) > hrules[0] && mid(c) < hrules[hrules.length - 1])) {
    const bandOf = (c: Paragraph) => hrules.findIndex((y, i) => i + 1 < hrules.length && mid(c) > y && mid(c) <= hrules[i + 1])
    // 格子的上下边：往上、往下找第一条横过这一格的横线
    const range = new Map<Paragraph, [number, number]>()
    for (const c of sorted) {
      const bi = bandOf(c)
      const cx = (c.bbox[0] + c.bbox[2]) / 2
      let t = bi
      while (t > 0 && !covers(t, cx)) t--
      let e = bi + 1
      while (e < hrules.length - 1 && !covers(e, cx)) e++
      range.set(c, [t, e])
    }
    // 同一列里范围交叉又不一样的（横线没画全），都只占自己那一行
    const own = new Set<Paragraph>()
    for (const c of sorted)
      for (const d of sorted) {
        if (c === d || d.bbox[0] >= c.bbox[2] || d.bbox[2] <= c.bbox[0]) continue
        const [t1, e1] = range.get(c)!
        const [t2, e2] = range.get(d)!
        if (t1 < e2 && t2 < e1 && (t1 !== t2 || e1 !== e2)) own.add(c).add(d)
      }
    for (const c of own) {
      const bi = bandOf(c)
      range.set(c, [bi, bi + 1])
    }
    const bands = hrules.slice(1).map((y, i) => ({ y0: hrules[i], y1: y, cells: sorted.filter((c) => range.get(c)![0] === i), used: sorted.some((c) => range.get(c)![0] <= i && i < range.get(c)![1]) }))
    // 空着的行并到上一行里
    const rowOf: number[] = []
    const used: typeof bands = []
    bands.forEach((b) => {
      if (b.used || !used.length) used.push(b)
      else used[used.length - 1].cells.push(...b.cells)
      rowOf.push(used.length - 1)
    })
    rows = used.map((b) => b.cells)
    for (const c of sorted) rowEnd.set(c, rowOf[range.get(c)![1] - 1])
    // 行的上下边就是横线
    ys = [...used.map((b) => b.y0), hrules[hrules.length - 1]]
  } else {
    let y1 = -Infinity
    for (const c of sorted) {
      const row = rows[rows.length - 1]
      if (row && mid(c) < y1 + 1) {
        row.push(c)
        y1 = Math.max(y1, c.bbox[3])
      } else {
        rows.push([c])
        y1 = c.bbox[3]
      }
    }
  }
  rows.forEach((r) => r.sort((a, b) => a.bbox[0] - b.bbox[0]))
  // 每行只有一格的（正文外面套了个框）不是表格
  if (rows.every((r) => r.length === 1)) return null
  // 列边界：表格范围内的竖线；没有竖线时用单元格的左右范围
  const xs: number[] = []
  for (const r of rows) {
    const y0 = Math.min(...r.map((c) => c.bbox[1]))
    const y1 = Math.max(...r.map((c) => c.bbox[3]))
    const rules = verticalRules(vectors, y0, y1)
    if (rules.length >= 2) xs.push(...rules)
    else for (const c of r) xs.push(c.left - 2, c.right + 2)
  }
  xs.sort((a, b) => a - b)
  const edges: number[] = []
  for (const x of xs) if (!edges.length || x - edges[edges.length - 1] > 4) edges.push(x)
  if (edges.length < 2) return null
  const cols = edges.slice(1).map((x, i) => x - edges[i])
  const edgeIndex = (x: number) => {
    let best = 0
    for (let i = 1; i < edges.length; i++) if (Math.abs(edges[i] - x) < Math.abs(edges[best] - x)) best = i
    return best
  }
  const border = (k: string) => `<w:${k} w:val="single" w:sz="4" w:space="0" w:color="auto"/>`
  let x =
    `<w:tbl><w:tblPr><w:tblW w:w="${tw(edges[edges.length - 1] - edges[0])}" w:type="dxa"/><w:tblInd w:w="${tw(Math.max(0, edges[0] - x0))}" w:type="dxa"/>` +
    `<w:tblBorders>${["top", "left", "bottom", "right", "insideH", "insideV"].map(border).join("")}</w:tblBorders>` +
    `<w:tblLayout w:type="fixed"/><w:tblCellMar><w:left w:w="57" w:type="dxa"/><w:right w:w="57" w:type="dxa"/></w:tblCellMar></w:tblPr>` +
    `<w:tblGrid>${cols.map((c) => `<w:gridCol w:w="${tw(c)}"/>`).join("")}</w:tblGrid>`
  // 行的上下边：横线；没有横线时用表格外框（有的话）和相邻两行文字的中间
  if (!ys) {
    ys = [region ? region[1] : Math.min(...rows[0].map((c) => c.bbox[1])) - 2]
    for (let ri = 1; ri < rows.length; ri++)
      ys.push((Math.max(...rows[ri - 1].map((c) => c.bbox[3])) + Math.min(...rows[ri].map((c) => c.bbox[1]))) / 2)
    const lastBottom = Math.max(...rows[rows.length - 1].map((c) => c.bbox[3]))
    ys.push(region && region[3] > lastBottom ? region[3] : lastBottom + 2)
  }
  const Y = ys
  const tableArea = (edges[edges.length - 1] - edges[0]) * (Y[Y.length - 1] - Y[0])
  // 只有一列的（正文外面的边框、色块里上下几段字），没有横线又有一整列都空着的（并排的几个色块），不是表格
  const usedCols = new Set<number>()
  let height = 0
  // 上面的行里往下合并、还没结束的格子
  let pending: { a: number; b: number; until: number }[] = []
  rows.forEach((r, ri) => {
    const size = Math.max(...r.map((c) => c.size))
    const h = Math.max(Y[ri + 1] - Y[ri], size * 1.1)
    // 格子里的字用固定行高，不让行比原来高
    const lh = (c: Paragraph) => Math.max(c.size, Math.min(c.lines.length > 1 ? Math.max(c.pitch, c.size * 1.05) : c.size * 1.25, h / c.lines.length - 0.5))
    // 每段字落在哪几列；落在同一格里的几段（居中排的两行字常被拆成两段）放进同一个格子
    const spans = r.map((c) => {
      let a = edgeIndex(c.bbox[0])
      if (edges[a] > c.bbox[0] + 2 && a > 0) a--
      let b = edgeIndex(c.bbox[2])
      if (edges[b] < c.bbox[2] - 2 && b < edges.length - 1) b++
      return { a, b: Math.max(b, a + 1), cs: [c], until: rowEnd.get(c) ?? ri, cont: false }
    })
    spans.sort((u, v) => u.a - v.a || u.cs[0].bbox[1] - v.cs[0].bbox[1])
    const merged: typeof spans = []
    for (const sp of spans) {
      const last = merged[merged.length - 1]
      if (last && sp.a < last.b) {
        last.b = Math.max(last.b, sp.b)
        last.until = Math.max(last.until, sp.until)
        last.cs.push(...sp.cs)
      } else merged.push(sp)
    }
    height += Math.max(h, ...merged.filter((m) => m.until === ri).map((m) => m.cs.reduce((t, c) => t + lh(c) * c.lines.length, 0)))
    // 接着上面往下合并的格子
    const conts = pending.filter((p) => p.until >= ri)
    const entries = [...merged, ...conts.map((p) => ({ a: p.a, b: p.b, cs: [] as Paragraph[], until: p.until, cont: true }))].sort((u, v) => u.a - v.a)
    pending = conts
    x += `<w:tr><w:trPr><w:trHeight w:val="${tw(h)}" w:hRule="atLeast"/></w:trPr>`
    let col = 0
    const cell = (span: number, inner: string, vm = "") => {
      const w = cols.slice(col, col + span).reduce((s, v) => s + v, 0)
      const fill = cellFill(fills, [edges[col], Y[ri], edges[col + span], Y[ri + 1]], tableArea)
      col += span
      const shd = fill ? `<w:shd w:val="clear" w:color="auto" w:fill="${fill}"/>` : ""
      return `<w:tc><w:tcPr><w:tcW w:w="${tw(w)}" w:type="dxa"/>${span > 1 ? `<w:gridSpan w:val="${span}"/>` : ""}${vm}${shd}<w:vAlign w:val="center"/></w:tcPr>${inner}</w:tc>`
    }
    const empty = `<w:p><w:pPr><w:spacing w:before="0" w:after="0"/></w:pPr></w:p>`
    for (const m of entries) {
      if (m.cont) {
        // 合并格子的下半截：位置得和上面那格对齐，对不上就算了
        if (m.a < col) continue
        if (m.a > col) x += cell(m.a - col, empty)
        x += cell(m.b - m.a, empty, "<w:vMerge/>")
        continue
      }
      const a = Math.max(m.a, col)
      const b = Math.min(Math.max(m.b, a + 1), cols.length)
      if (a >= cols.length) break
      if (a > col) x += cell(a - col, empty) // 前面空着的格子
      for (let k = a; k < b; k++) usedCols.add(k)
      const inner = m.cs
        .sort((u, v) => u.bbox[1] - v.bbox[1])
        .map((c) => {
          // 排满格子的多行字（两端对齐）让 Word 在格子里自动换行，其余按原样断行
          const reflow = c.lines.length > 1 && c.align === "justify"
          const ppr = `${reflow ? "" : NO_AUTOSPACE}<w:snapToGrid w:val="0"/><w:spacing w:before="0" w:after="0" w:line="${tw(lh(c))}" w:lineRule="exact"/><w:jc w:val="${JC[c.align] ?? "left"}"/>`
          return `<w:p><w:pPr>${ppr}</w:pPr>${reflow ? runsXml(c, styles) : exactRunsXml(c, styles)}</w:p>`
        })
        .join("")
      const down = m.until > ri
      if (down) pending.push({ a, b, until: m.until })
      x += cell(b - a, inner, down ? `<w:vMerge w:val="restart"/>` : "")
    }
    if (col < cols.length) x += cell(cols.length - col, empty)
    x += "</w:tr>"
  })
  if (cols.length < 2 || (hrules.length < 2 && cols.some((_, i) => !usedCols.has(i)))) return null
  return { xml: x + "</w:tbl>", height }
}

/**
 * 把单元格按表格分组：连在一起的框线算一个表格（读的顺序里一个表格的格子可能被拆散，比如第一列被当成单独的一栏）。
 * 认不成表格的"单元格"（色块里的字）当普通段落。返回新的段落顺序（每个表格的格子挨在一起，放在它第一个格子的位置）。
 */
/**
 * 格子的底色：盖住格子大部分的色块（最上面画的那个）。
 * 比整个表格还大的色块是页面、文本框的背景，不算格子底色
 */
function cellFill(fills: { rect: Rect4; color: RGB }[], c: Rect4, tableArea: number): string | null {
  const area = (c[2] - c[0]) * (c[3] - c[1])
  if (area <= 0) return null
  let hit: RGB | null = null
  for (const f of fills) {
    const r = f.rect
    if ((r[2] - r[0]) * (r[3] - r[1]) > tableArea * 0.9) continue
    const w = Math.min(r[2], c[2]) - Math.max(r[0], c[0])
    const h = Math.min(r[3], c[3]) - Math.max(r[1], c[1])
    if (w > 0 && h > 0 && w * h >= area * 0.7) hit = f.color
  }
  return hit ? hit.map((v) => Math.round(Math.max(0, Math.min(1, v)) * 255).toString(16).padStart(2, "0")).join("").toUpperCase() : null
}

function groupTables(ps: Paragraph[], vectors: Rect4[], styles: CharStyle[]) {
  // 框线聚类（挨着、交叉的算一组）
  const n = vectors.length
  const parent = vectors.map((_, i) => i)
  const find = (i: number): number => {
    while (parent[i] !== i) i = parent[i] = parent[parent[i]]
    return i
  }
  if (n <= 6000) {
    const order = [...vectors.keys()].sort((a, c) => vectors[a][0] - vectors[c][0])
    for (let a = 0; a < n; a++) {
      const va = vectors[order[a]]
      for (let c = a + 1; c < n; c++) {
        const vc = vectors[order[c]]
        if (vc[0] > va[2] + 2) break
        if (vc[1] > va[3] + 2 || vc[3] < va[1] - 2) continue
        parent[find(order[a])] = find(order[c])
      }
    }
  }
  const boxes = new Map<number, Rect4>()
  vectors.forEach((v, i) => {
    const k = find(i)
    const bx = boxes.get(k)
    boxes.set(k, bx ? [Math.min(bx[0], v[0]), Math.min(bx[1], v[1]), Math.max(bx[2], v[2]), Math.max(bx[3], v[3])] : [v[0], v[1], v[2], v[3]])
  })
  const regions = [...boxes.values()].filter((r) => r[2] - r[0] > 10 && r[3] - r[1] > 10)
  const cells = ps.filter((p) => p.cell)
  const holds = (r: Rect4, p: Paragraph) => {
    const cx = (p.bbox[0] + p.bbox[2]) / 2
    const cy = (p.bbox[1] + p.bbox[3]) / 2
    return cx >= r[0] - 1 && cx <= r[2] + 1 && cy >= r[1] - 1 && cy <= r[3] + 1
  }
  const count = regions.map((r) => cells.filter((c) => holds(r, c)).length)
  // 每个格子归到包含它（且至少有两个格子）的最小范围
  const groups = new Map<number, Paragraph[]>()
  for (const c of cells) {
    let best = -1
    let area = Infinity
    regions.forEach((r, k) => {
      if (count[k] < 2 || !holds(r, c)) return
      const a = (r[2] - r[0]) * (r[3] - r[1])
      if (a < area) {
        area = a
        best = k
      }
    })
    if (best >= 0) groups.set(best, [...(groups.get(best) ?? []), c])
  }
  const tableOf = new Map<Paragraph, number>()
  const tableRegions: Rect4[] = []
  for (const [k, g] of groups) {
    if (g.length < 2 || !tableXml(g, styles, vectors, 0, regions[k])) continue
    const id = tableRegions.length
    tableRegions.push(regions[k])
    for (const c of g) tableOf.set(c, id)
  }
  const out: Paragraph[] = []
  const emitted = new Set<number>()
  for (const p of ps) {
    if (!p.cell) out.push(p)
    else if (!tableOf.has(p)) out.push({ ...p, cell: false })
    else {
      const id = tableOf.get(p) as number
      if (emitted.has(id)) continue
      emitted.add(id)
      out.push(...ps.filter((q) => tableOf.get(q) === id).sort((a, c) => a.bbox[1] - c.bbox[1] || a.bbox[0] - c.bbox[0]))
    }
  }
  return { ps: out, tableOf, tableRegions }
}

// ---------- 整理文字行 ----------

/**
 * 转换前整理一下文字行：
 * - 铺满整页的底色不算框线（否则整页文字都被当成表格单元格）
 * - 同一基线上挨得很近的几行合成一行（Office 导出的编号列表，"1." 和后面的文字常被拆成几行，顺序还是乱的）
 */
export function tidyLines(pt: PageText, b: Rect4): PageText {
  const area = (b[2] - b[0]) * (b[3] - b[1])
  const vectors = pt.vectors.filter((v) => (v[2] - v[0]) * (v[3] - v[1]) < area * 0.8)
  const blank = (c: PChar) => /\s/.test(c.c)
  const styles = [...pt.styles]
  const plain = new Map<number, number>()
  const plainStyle = (i: number) => {
    let k = plain.get(i)
    if (k === undefined) {
      k = styles.length
      styles.push({ ...styles[i], font: "Arial", serif: false })
      plain.set(i, k)
    }
    return k
  }
  const out: PLine[] = []
  for (let line of pt.lines) {
    // 没有文字编码的字（Word 域代码这类，原文里不显示）
    if (line.chars.some((c) => c.c === "\ufffd")) {
      const chars = line.chars.filter((c) => c.c !== "\ufffd")
      if (!chars.length) continue
      line = makeLine(chars, styles)
    }
    if (line.chars.every(blank)) continue
    // Symbol、Wingdings 字体的项目符号（私用区编码，别的字体显示成方块）换成普通字符
    if (line.chars.some((c) => PUA_BULLET[c.c]))
      line = { ...line, chars: line.chars.map((c) => (PUA_BULLET[c.c] ? { ...c, c: PUA_BULLET[c.c], style: plainStyle(c.style) } : c)) }
    // 在最近几行里找同一基线、左右挨着的；合并以后再找一遍（引号这类单独成行的字可能夹在中间）
    let at = -1 // 合并后的行放回原来的位置
    for (;;) {
      let host = -1
      for (let k = out.length - 1; k >= Math.max(0, out.length - 4); k--) {
        const o = out[k]
        if (Math.abs(o.baseline - line.baseline) > 0.6 || Math.abs(o.size - line.size) > o.size * 0.2) continue
        const gap = Math.max(line.bbox[0] - o.bbox[2], o.bbox[0] - line.bbox[2])
        if (gap > o.size * 1.5) continue
        const lo = Math.min(o.bbox[2], line.bbox[2])
        const hi = Math.max(o.bbox[0], line.bbox[0])
        const y0 = Math.min(o.bbox[1], line.bbox[1])
        const y1 = Math.max(o.bbox[3], line.bbox[3])
        if (gap > 0 && verticalRules(vectors, y0, y1).some((x) => x > lo && x < hi)) continue
        host = k
        break
      }
      if (host < 0) {
        if (at < 0) out.push(line)
        else out.splice(at, 0, line)
        break
      }
      const all = [...out[host].chars, ...line.chars].sort((p, q) => p.bbox[0] - q.bbox[0])
      const ink = all.filter((c) => !blank(c))
      // 和文字重叠的空格去掉；文字之间空得较多又没有空格的，补一个空格
      const chars: PChar[] = []
      for (const c of all) {
        if (blank(c) && ink.some((t) => t.bbox[0] < c.bbox[2] - 0.5 && t.bbox[2] > c.bbox[0] + 0.5)) continue
        const prev = chars[chars.length - 1]
        if (prev && !blank(prev) && !blank(c) && c.bbox[0] - prev.bbox[2] > out[host].size * 0.4)
          chars.push({ c: " ", style: prev.style, bbox: [prev.bbox[2], prev.bbox[1], c.bbox[0], prev.bbox[3]], ox: prev.bbox[2], oy: prev.oy })
        chars.push(c)
      }
      line = makeLine(chars, styles)
      out.splice(host, 1)
      at = at < 0 ? host : Math.min(at, host)
    }
  }
  return { ...pt, styles, lines: out, vectors }
}

/** Symbol / Wingdings 字体里常用的项目符号（PDF 里常是 U+F0xx 私用区编码） */
const PUA_BULLET: Record<string, string> = {
  "\uf0b7": "•",
  "\uf09f": "•",
  "\uf06c": "●",
  "\uf0a1": "○",
  "\uf06f": "□",
  "\uf06e": "■",
  "\uf0a7": "▪",
  "\uf075": "◆",
  "\uf076": "❖",
  "\uf0d8": "➢",
  "\uf0e8": "➔",
  "\uf0fc": "✓",
}

// ---------- 整个文档 ----------

interface Media {
  name: string
  bytes: Uint8Array
}

/** 书签：页码 → [标题（去掉空白）, 级别] */
function outlineTitles(doc: mupdf.Document): Map<number, [string, number][]> {
  const out = new Map<number, [string, number][]>()
  type Item = NonNullable<ReturnType<mupdf.Document["loadOutline"]>>[number]
  const walk = (items: Item[] | undefined, level: number) => {
    for (const it of items ?? []) {
      const page = typeof it.page === "number" ? it.page : -1
      if (it.title && page >= 0) {
        const list = out.get(page) ?? []
        list.push([it.title.replace(/\s+/g, ""), level])
        out.set(page, list)
      }
      walk(it.down, level + 1)
    }
  }
  try {
    walk(doc.loadOutline() ?? undefined, 0)
  } catch {
    // 没有书签
  }
  return out
}

/**
 * 页眉、页脚：页面最上面（最下面）的几个短段落，和正文之间空开一段。
 * 页眉还要求字不比正文大（避免把文件标题当成页眉）。
 */
export function splitHeaderFooter(ps: Paragraph[], others: Rect4[], b: Rect4): { header: Paragraph[]; footer: Paragraph[]; body: Paragraph[] } {
  const ph = b[3] - b[1]
  const sizes = ps.map((p) => p.size).sort((x, y) => x - y)
  const med = sizes[Math.floor(sizes.length / 2)] ?? 12
  const short = (p: Paragraph) => !p.cell && p.lines.length <= 2 && p.text.replace(/\s/g, "").length <= 80
  const gapNeed = Math.max(8, med * 0.8)
  const pick = (sorted: Paragraph[], ok: (p: Paragraph) => boolean, apart: (sel: Paragraph[], rest: Rect4[]) => boolean) => {
    const sel: Paragraph[] = []
    for (const p of sorted) {
      if (!ok(p) || sel.length >= 4) break
      sel.push(p)
    }
    while (sel.length) {
      const rest = [...ps.filter((p) => !sel.includes(p)).map((p) => p.bbox), ...others]
      if (ps.length > sel.length && apart(sel, rest)) return sel
      sel.pop()
    }
    return sel
  }
  // 页码（"— 1 —" "第 1 页" "1/5"）离正文近一点也算
  const pageNo = (sel: Paragraph[]) => sel.length === 1 && PAGE_NO.test(sel[0].text)
  const footer = pick(
    [...ps].sort((p, q) => q.bbox[3] - p.bbox[3]),
    (p) => short(p) && p.bbox[1] > b[1] + ph * 0.85,
    (sel, rest) => Math.max(...rest.map((r) => r[3])) < Math.min(...sel.map((p) => p.bbox[1])) - (pageNo(sel) ? 3 : gapNeed),
  )
  const header = pick(
    [...ps].filter((p) => !footer.includes(p)).sort((p, q) => p.bbox[1] - q.bbox[1]),
    (p) => short(p) && p.bbox[3] < b[1] + ph * 0.12 && p.size <= med * 1.05,
    (sel, rest) => Math.min(...rest.map((r) => r[1])) > Math.max(...sel.map((p) => p.bbox[3])) + (pageNo(sel) ? 3 : gapNeed),
  )
  const body = ps.filter((p) => !footer.includes(p) && !header.includes(p))
  return { header: ps.filter((p) => header.includes(p)), footer: ps.filter((p) => footer.includes(p)), body }
}

const PAGE_NO = /^[\s\-—–―_~·.]*(?:第?\s*[\d一二三四五六七八九十]+\s*页?(?:\s*[/／共]\s*\d+\s*页?)?|[ivxlc]+|page\s*\d+(?:\s*of\s*\d+)?)[\s\-—–―_~·.]*$/i

/** 一页里的一段内容：通栏，或者左右两栏 */
type Segment = { cols: false; items: Paragraph[] } | { cols: true; left: Paragraph[]; right: Paragraph[] }

/** 按阅读顺序把段落分成通栏和两栏的几段（标题通栏、正文两栏这种） */
export function splitColumns(ps: Paragraph[]): Segment[] {
  const out: Segment[] = []
  let flow: Paragraph[] = []
  let i = 0
  while (i < ps.length) {
    // 找换栏的地方：下一段跑到右上方
    let r = -1
    for (let k = i; k + 1 < ps.length; k++) {
      if (ps[k + 1].bbox[1] < ps[k].bbox[1] - 2 && ps[k + 1].bbox[0] >= ps[k].bbox[2] - 1) {
        r = k + 1
        break
      }
    }
    if (r < 0) break
    const split = ps[r].bbox[0]
    let s = r - 1
    while (s - 1 >= i && ps[s - 1].bbox[2] <= split + 1 && ps[s - 1].bbox[1] < ps[s].bbox[1]) s--
    let e = r + 1
    while (e < ps.length && ps[e].bbox[0] >= split - 1 && ps[e].bbox[1] > ps[e - 1].bbox[1]) e++
    const left = ps.slice(s, r)
    const right = ps.slice(r, e)
    const lmax = Math.max(...left.map((p) => p.bbox[2]))
    // 右栏后面又跳到右上方：三栏以上（并排的几块），不当两栏
    const third = e < ps.length && ps[e].bbox[1] < ps[e - 1].bbox[1] - 2 && ps[e].bbox[0] >= Math.max(...right.map((p) => p.bbox[2])) - 1
    if (!third && split - lmax >= 6 && left.some((p) => p.lines.length > 1) && right.some((p) => p.lines.length > 1)) {
      flow.push(...ps.slice(i, s))
      if (flow.length) out.push({ cols: false, items: flow })
      flow = []
      out.push({ cols: true, left, right })
    } else flow.push(...ps.slice(i, e))
    i = e
  }
  flow.push(...ps.slice(i))
  if (flow.length) out.push({ cols: false, items: flow })
  return out
}

/** 逐页生成 Word 文档：new DocxBuilder(...) → 每页 addPage(页码) → finish() */
export class DocxBuilder {
  private media: Media[] = []
  private rels: string[] = []
  // 一样的图片（每页都有的边框、页眉图标）只存一份
  private seen = new Map<string, string>()
  // 每一节：内容 + 节属性；除了最后一节，节属性放在节末尾的一个很矮的段落里
  private sections: { xml: string; sect: string; hf: { hdr?: string; ftr?: string } }[] = []
  // 页眉页脚（每页一份）
  private parts: { name: string; rid: string; kind: "header" | "footer"; xml: string }[] = []
  private outlines: Map<number, [string, number][]>
  private rep = { pages: 0, paragraphs: 0, tables: 0, images: 0, scanned: 0 }
  private doc: mupdf.Document
  private title: string

  constructor(doc: mupdf.Document, title: string) {
    this.doc = doc
    this.title = title
    this.outlines = outlineTitles(doc)
  }

  private addMedia(bytes: Uint8Array, ext: string): string {
    const key = `${bytes.length}:${crc32(bytes)}`
    const old = this.seen.get(key)
    if (old) return old
    const name = `image${this.media.length + 1}.${ext}`
    this.media.push({ name, bytes })
    const rid = `rIdImg${this.media.length}`
    this.rels.push(`<Relationship Id="${rid}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/image" Target="media/${name}"/>`)
    this.seen.set(key, rid)
    return rid
  }

  private addPart(kind: "header" | "footer", body: string): string {
    const n = this.parts.length + 1
    const tag = kind === "header" ? "w:hdr" : "w:ftr"
    const part = { name: `${kind}${n}.xml`, rid: `rIdHf${n}`, kind, xml: `${XML_DECL}<${tag} ${NS}>${body || "<w:p/>"}</${tag}>` }
    this.parts.push(part)
    return part.rid
  }

  /** 加一页（pi 从 0 开始） */
  addPage(pi: number) {
    const { doc, media, sections, rep, outlines } = this
    const addMedia = (bytes: Uint8Array, ext: string) => this.addMedia(bytes, ext)
    rep.pages++
    const page = doc.loadPage(pi)
    try {
      const b = page.getBounds()
      const pw = b[2] - b[0]
      const ph = b[3] - b[1]
      const pt = tidyLines(extractLines(page), [b[0], b[1], b[2], b[3]])
      const { styles, paragraphs } = groupParagraphs(pt, [b[0], b[1], b[2], b[3]])
      // 表格的格子按框线分组；认不成表格的"单元格"当普通段落
      const { ps, tableOf, tableRegions: tables } = groupTables(readingOrder(paragraphs), pt.vectors, styles)
      const sameTable = (a: Paragraph, c: Paragraph) => a.cell && c.cell && tableOf.get(a) === tableOf.get(c)
      let imgs = pageImages(page)
      // 有文字时，铺满页面的图当作背景，不放（OCR 识别过的扫描页：文字层就是正文，扫描图不再放进去）
      const big = (r: Rect4) => (r[2] - r[0]) * (r[3] - r[1]) > pw * ph * 0.6
      if (ps.length) imgs = imgs.filter((im) => !big(im.bbox))
      if (!ps.length && imgs.length) {
        // 扫描件：整页渲染成一张图
        const m: Margins = { left: 18, right: 18, top: 18, bottom: 18 }
        const scale = 150 / 72
        const pix = page.toPixmap([scale, 0, 0, scale, 0, 0], mupdf.ColorSpace.DeviceRGB, false, true)
        let jpg: Uint8Array
        try {
          jpg = pix.asJPEG(85, false)
        } finally {
          pix.destroy()
        }
        const rid = addMedia(jpg, "jpeg")
        const avail = Math.min((pw - 36) / pw, (ph - 40) / ph)
        const xml = `<w:p><w:pPr><w:spacing w:before="0" w:after="0"/><w:jc w:val="center"/></w:pPr>${imageXml(rid, pw * avail, ph * avail, `第${pi + 1}页`)}</w:p>`
        sections.push({ xml, sect: sectPr(pw, ph, m), hf: {} })
        rep.scanned++
        rep.images++
        return
      }
      // 页眉页脚放进 Word 的页眉页脚里
      const { header, footer, body } = splitHeaderFooter(
        ps,
        imgs.map((i) => i.bbox),
        [b[0], b[1], b[2], b[3]],
      )
      // 页边距：按正文范围估计（限制在 0.25–2 英寸）；文字从 Word 里的行顶算起
      const all: Rect4[] = [...body.map((p) => p.bbox), ...imgs.map((i) => i.bbox)]
      const tops = [...body.map(lineTop), ...imgs.map((i) => i.bbox[1])]
      const clamp = (v: number) => Math.max(18, Math.min(144, v))
      const m: Margins = all.length
        ? {
            left: clamp(Math.min(...ps.map((p) => p.bbox[0]), ...all.map((r) => r[0])) - b[0] - 1),
            right: clamp(b[2] - Math.max(...ps.map((p) => p.bbox[2]), ...all.map((r) => r[2])) - 1),
            top: clamp(Math.min(...tops) - b[1] - 1),
            // 下边距留一半余量：Word 里的字体、行高和原文略有出入，防止最后一两行挤到下一页
            bottom: clamp((b[3] - Math.max(...all.map((r) => r[3]))) / 2),
          }
        : { left: 72, right: 72, top: 72, bottom: 72 }
      // 正文字号（按字数取中位数）
      const sizes = ps.flatMap((p) => p.lines.map((l) => [l.size, l.chars.length])).sort((a, c) => a[0] - c[0])
      let bodySize = sizes.length ? sizes[0][0] : 12
      for (let k = 0, half = sizes.reduce((t, x) => t + x[1], 0) / 2; k < sizes.length; k++) {
        half -= sizes[k][1]
        if (half <= 0) {
          bodySize = sizes[k][0]
          break
        }
      }
      const X0 = b[0] + m.left
      const X1 = b[2] - m.right
      const titles = outlines.get(pi) ?? []

      // 图片都按原位置浮动放在页面上，挂在本页开头的一个很矮的段落里
      let anchors = ""
      // 图形层（衬在文字下面）；表格范围里的线不要
      const vec = vectorLayer(page, tables)
      if (vec) {
        const rid = addMedia(vec.bytes, vec.ext)
        anchors += anchorXml(rid, [vec.bbox[0] - b[0], vec.bbox[1] - b[1], vec.bbox[2] - b[0], vec.bbox[3] - b[1]], "图形", true)
      }
      for (const im of imgs) {
        const rid = addMedia(im.bytes, im.ext)
        anchors += anchorXml(rid, [im.bbox[0] - b[0], im.bbox[1] - b[1], im.bbox[2] - b[0], im.bbox[3] - b[1]], `图片${media.length}`)
        rep.images++
      }

      // 竖向位置：记下 Word 里排到哪儿了（cursor），每段的段前距离 = 原来的行顶 - cursor；图片不占位置
      type Flow = { cursor: number }
      const flowXml = (items: Paragraph[], x0: number, x1: number, st: Flow, tail = ""): string => {
        let xml = ""
        for (let i = 0; i < items.length; i++) {
          const p = items[i]
          const last = (j: number) => j === items.length - 1
          if (p.cell) {
            // 连续的表格单元格合成一个表格
            let j = i
            while (j + 1 < items.length && sameTable(items[j + 1], p)) j++
            const cells = items.slice(i, j + 1)
            const cb = cells.map((c) => c.bbox)
            const region = tables[tableOf.get(p) ?? -1] ?? null
            const t = cells.length >= 2 ? tableXml(cells, styles, pt.vectors, x0, region, pt.fills) : null
            if (t) {
              const top = region ? region[1] : Math.min(...cb.map((r) => r[1])) - 2
              const gap = Math.min(ph, top - st.cursor)
              if (gap >= 1) {
                xml += `<w:p><w:pPr><w:spacing w:before="0" w:after="0" w:line="${tw(gap)}" w:lineRule="exact"/></w:pPr></w:p>`
                st.cursor += gap
              }
              xml += t.xml + (last(j) && tail ? `<w:p><w:pPr><w:spacing w:before="0" w:after="0" w:line="20" w:lineRule="exact"/></w:pPr>${tail}</w:p>` : thinPara())
              rep.tables++
              st.cursor += t.height + 1
              i = j
              continue
            }
          }
          // 同一行上左右并排的单行段落
          let j = i
          while (
            j + 1 < items.length &&
            !items[j + 1].cell &&
            items[j].lines.length === 1 &&
            items[j + 1].lines.length === 1 &&
            Math.abs(items[j + 1].lines[0].baseline - items[j].lines[0].baseline) < 2 &&
            items[j + 1].bbox[0] > items[j].bbox[2] + 2
          )
            j++
          const row = items.slice(i, j + 1)
          const L = Math.max(...row.map(lineH))
          const before = Math.max(0, Math.min(ph, p.lines[0].baseline - BASE * L - st.cursor))
          const end = last(j) ? tail : ""
          if (j > i) {
            xml += rowXml(row, styles, x0, before, end)
            rep.paragraphs += row.length
          } else {
            const key = p.text.replace(/\s+/g, "")
            const t = titles.find((x) => x[0] === key)
            xml += paraXml(p, styles, x0, x1, before, t ? t[1] : null, end, p.size > bodySize * 1.12)
            rep.paragraphs++
          }
          st.cursor += before + (j > i ? 1 : p.lines.length) * L
          // 没认出来的分栏：后面的段落回到上面时，不算段前距离
          const q = items[j]
          if (j + 1 < items.length && items[j + 1].bbox[1] < q.bbox[1]) st.cursor = lineTop(items[j + 1])
          i = j
        }
        return xml
      }

      // 页眉、页脚
      const hf: { hdr?: string; ftr?: string } = {}
      if (header.length) {
        const top = Math.min(...header.map(lineTop))
        const st = { cursor: top }
        const xml = flowXml(header, X0, X1, st)
        // 页眉和正文挨得太近时，页眉往上挪一点（不超过 6 磅），免得把正文往下挤
        const up = Math.max(0, Math.min(st.cursor + 1 - (b[1] + m.top), top - b[1], 6))
        m.header = Math.max(0, top - b[1] - up)
        m.top = Math.max(m.top, st.cursor - up - b[1] + 1)
        hf.hdr = this.addPart("header", xml)
      }
      if (footer.length) {
        const top = Math.min(...footer.map(lineTop))
        const st = { cursor: top }
        const xml = flowXml(footer, X0, X1, st)
        // 正文最后一行（按 Word 里的行高）和页脚挨得太近时，页脚往下挪一点（不超过 6 磅），免得最后一行挤到下一页
        const flow = body.filter((p) => !p.cell)
        const bodyBottom = Math.max(...flow.map((p) => lineTop(p) + p.lines.length * lineH(p)), ...body.map((p) => p.bbox[3]))
        const down = Math.max(0, Math.min(bodyBottom + 3 - top, b[3] - st.cursor, 6))
        m.footer = Math.max(0, b[3] - st.cursor - down)
        m.bottom = Math.max(m.bottom, b[3] - top - down + 1)
        hf.ftr = this.addPart("footer", xml)
      }

      // 并排、又不是两栏的段落（幻灯片里并排的几块字、侧栏）没法从上往下排：右边的用文本框固定在原来的位置
      const B: Rect4 = [b[0], b[1], b[2], b[3]]
      const segs = splitColumns(body).map((seg): Segment => {
        if (seg.cols) return seg
        const items = seg.items
        const fl = items.filter((p) => !p.cell)
        const side = new Set<Paragraph>()
        for (const p of fl)
          for (const q of fl) {
            if (p === q || q.bbox[0] < p.bbox[2] - 1) continue
            const ov = Math.min(p.bbox[3], q.bbox[3]) - Math.max(p.bbox[1], q.bbox[1])
            if (ov <= 0.3 * Math.min(p.bbox[3] - p.bbox[1], q.bbox[3] - q.bbox[1])) continue
            // 同一行上的几段（"甲方：……  乙方：……"）合成一段，用制表位排
            if (p.lines.length === 1 && q.lines.length === 1 && Math.abs(p.lines[0].baseline - q.lines[0].baseline) < 2) continue
            side.add(q)
          }
        for (const p of items.filter((p) => side.has(p))) {
          anchors += textBoxXml(p, styles, B)
          rep.paragraphs++
        }
        // 剩下的从上往下排（表格的几个格子作为一块）；同一行的从左往右
        const blocks: Paragraph[][] = []
        for (const p of items) {
          if (side.has(p)) continue
          const last = blocks[blocks.length - 1]
          if (last && sameTable(p, last[last.length - 1])) last.push(p)
          else blocks.push([p])
        }
        const key = (bl: Paragraph[]) => (bl[0].cell ? Math.min(...bl.map((c) => c.bbox[1])) : bl[0].lines[0].baseline)
        blocks.sort((a, c) => {
          const d = key(a) - key(c)
          return Math.abs(d) < 2 && !a[0].cell && !c[0].cell ? a[0].bbox[0] - c[0].bbox[0] : d
        })
        return { cols: false, items: blocks.flat() }
      })

      const st: Flow = { cursor: b[1] + m.top + (anchors ? 1 : 0) }
      const pageSects: { xml: string; cols: Cols | null }[] = []
      for (const seg of segs) {
        if (!seg.cols) {
          pageSects.push({ xml: flowXml(seg.items, X0, X1, st), cols: null })
          continue
        }
        const lmax = Math.max(X0 + 20, ...seg.left.map((p) => p.bbox[2]))
        const rmin = Math.min(X1 - 20, ...seg.right.map((p) => p.bbox[0]))
        const cols: Cols = { w1: lmax - X0, space: Math.max(6, rmin - lmax), w2: X1 - Math.max(rmin, lmax + 6) }
        // 左栏写完换栏（分栏符放在左栏最后一段的末尾）；右栏从这一段的顶上开始
        const start = st.cursor
        let xml = flowXml(seg.left, X0, lmax, st, `<w:r><w:br w:type="column"/></w:r>`)
        const leftEnd = st.cursor
        st.cursor = start
        xml += flowXml(seg.right, rmin, X1, st)
        // 两栏以下的内容接在较低的一栏后面
        st.cursor = Math.max(st.cursor, leftEnd)
        pageSects.push({ xml, cols })
      }
      if (!pageSects.length) pageSects.push({ xml: "<w:p/>", cols: null })
      if (anchors) pageSects[0].xml = `<w:p><w:pPr><w:spacing w:before="0" w:after="0" w:line="20" w:lineRule="exact"/></w:pPr>${anchors}</w:p>` + pageSects[0].xml
      // 每一页至少一节（页面大小、方向、边距可以不同）；页内通栏和两栏之间是"连续"分节
      pageSects.forEach((x, i) => sections.push({ xml: x.xml, sect: sectPr(pw, ph, m, x.cols, i > 0), hf }))
    } finally {
      page.destroy()
    }
  }

  /** 生成 docx 文件 */
  async finish(): Promise<DocxReport> {
    const { media, rels, sections, rep, title, parts } = this
    // 有页眉（页脚）的文档，没有页眉的页要明确用一个空的，否则 Word 会沿用前一节的
    const empty = { hdr: "", ftr: "" }
    const blank = `<w:p><w:pPr><w:spacing w:before="0" w:after="0" w:line="20" w:lineRule="exact"/></w:pPr></w:p>`
    if (sections.some((x) => x.hf.hdr)) empty.hdr = this.addPart("header", blank)
    if (sections.some((x) => x.hf.ftr)) empty.ftr = this.addPart("footer", blank)
    const refs = (hf: { hdr?: string; ftr?: string }) =>
      (empty.hdr ? `<w:headerReference w:type="default" r:id="${hf.hdr ?? empty.hdr}"/>` : "") +
      (empty.ftr ? `<w:footerReference w:type="default" r:id="${hf.ftr ?? empty.ftr}"/>` : "")
    let body = ""
    sections.forEach((x, i) => {
      body += x.xml
      if (i < sections.length - 1) body += thinPara(x.sect.replace(HF_MARK, refs(x.hf)))
    })
    const lastSect = sections.length ? sections[sections.length - 1].sect.replace(HF_MARK, refs(sections[sections.length - 1].hf)) : ""
    const XML = XML_DECL
    const document = `${XML}<w:document ${NS}><w:body>${body}${lastSect || sectPr(595.28, 841.89, { left: 72, right: 72, top: 72, bottom: 72 }).replace(HF_MARK, "")}</w:body></w:document>`
    const styles =
      `${XML}<w:styles xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">` +
      `<w:docDefaults><w:rPrDefault><w:rPr><w:rFonts w:ascii="Times New Roman" w:hAnsi="Times New Roman" w:eastAsia="宋体" w:cs="Times New Roman"/><w:sz w:val="21"/><w:szCs w:val="21"/><w:lang w:val="en-US" w:eastAsia="zh-CN"/></w:rPr></w:rPrDefault>` +
      `<w:pPrDefault><w:pPr><w:widowControl w:val="0"/><w:spacing w:after="0" w:line="240" w:lineRule="auto"/></w:pPr></w:pPrDefault></w:docDefaults>` +
      `<w:style w:type="paragraph" w:default="1" w:styleId="Normal"><w:name w:val="Normal"/><w:qFormat/><w:pPr><w:widowControl w:val="0"/></w:pPr></w:style>` +
      `<w:style w:type="table" w:default="1" w:styleId="TableNormal"><w:name w:val="Normal Table"/><w:tblPr><w:tblInd w:w="0" w:type="dxa"/><w:tblCellMar><w:top w:w="0" w:type="dxa"/><w:left w:w="108" w:type="dxa"/><w:bottom w:w="0" w:type="dxa"/><w:right w:w="108" w:type="dxa"/></w:tblCellMar></w:tblPr></w:style>` +
      `</w:styles>`
    const now = new Date().toISOString().replace(/\.\d+Z$/, "Z")
    const entries: ZipEntry[] = [
      {
        name: "[Content_Types].xml",
        data:
          `${XML}<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">` +
          `<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/>` +
          `<Default Extension="png" ContentType="image/png"/><Default Extension="jpeg" ContentType="image/jpeg"/>` +
          `<Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/>` +
          `<Override PartName="/word/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.styles+xml"/>` +
          `<Override PartName="/word/settings.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.settings+xml"/>` +
          parts.map((x) => `<Override PartName="/word/${x.name}" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.${x.kind}+xml"/>`).join("") +
          `<Override PartName="/docProps/core.xml" ContentType="application/vnd.openxmlformats-package.core-properties+xml"/>` +
          `<Override PartName="/docProps/app.xml" ContentType="application/vnd.openxmlformats-officedocument.extended-properties+xml"/></Types>`,
      },
      {
        name: "_rels/.rels",
        data:
          `${XML}<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">` +
          `<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/>` +
          `<Relationship Id="rId2" Type="http://schemas.openxmlformats.org/package/2006/relationships/metadata/core-properties" Target="docProps/core.xml"/>` +
          `<Relationship Id="rId3" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/extended-properties" Target="docProps/app.xml"/></Relationships>`,
      },
      {
        name: "docProps/core.xml",
        data:
          `${XML}<cp:coreProperties xmlns:cp="http://schemas.openxmlformats.org/package/2006/metadata/core-properties" xmlns:dc="http://purl.org/dc/elements/1.1/" xmlns:dcterms="http://purl.org/dc/terms/" xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance">` +
          `<dc:title>${esc(title)}</dc:title><dc:creator>PDFTool</dc:creator><dcterms:created xsi:type="dcterms:W3CDTF">${now}</dcterms:created><dcterms:modified xsi:type="dcterms:W3CDTF">${now}</dcterms:modified></cp:coreProperties>`,
      },
      {
        name: "docProps/app.xml",
        data: `${XML}<Properties xmlns="http://schemas.openxmlformats.org/officeDocument/2006/extended-properties"><Application>PDFTool</Application></Properties>`,
      },
      {
        name: "word/_rels/document.xml.rels",
        data:
          `${XML}<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">` +
          `<Relationship Id="rIdStyles" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/>` +
          `<Relationship Id="rIdSettings" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/settings" Target="settings.xml"/>${rels.join("")}` +
          parts.map((x) => `<Relationship Id="${x.rid}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/${x.kind}" Target="${x.name}"/>`).join("") +
          `</Relationships>`,
      },
      { name: "word/document.xml", data: document },
      { name: "word/styles.xml", data: styles },
      {
        name: "word/settings.xml",
        // 压缩标点（原文的全角标点多半是压缩排的）
        data: `${XML}<w:settings xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:characterSpacingControl w:val="compressPunctuation"/></w:settings>`,
      },
      ...parts.map((x) => ({ name: `word/${x.name}`, data: x.xml })),
      ...media.map((m) => ({ name: `word/media/${m.name}`, data: m.bytes, store: true })),
    ]
    return { bytes: await zip(entries), ...rep }
  }
}

/** PDF 转 Word：pages 是要转换的页（从 0 开始） */
export async function pdfToDocx(doc: mupdf.Document, pages: number[], title: string, onPage?: (k: number) => void): Promise<DocxReport> {
  const b = new DocxBuilder(doc, title)
  for (const [k, pi] of pages.entries()) {
    onPage?.(k)
    b.addPage(pi)
  }
  return b.finish()
}
