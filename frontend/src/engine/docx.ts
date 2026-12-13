// PDF 转 Word（docx）：按页提取段落、表格、图片，生成可以编辑的 Word 文档。
// 尽量保留：字体、字号、粗体、斜体、颜色、对齐、缩进、行距、段间距、页面大小和方向。
// 不追求和原文一模一样（PDF 没有"段落""表格"的概念，都是推测出来的）；复杂版式用 Microsoft Word 转换效果更好。
import * as mupdf from "mupdf"
import { extractLines, groupParagraphs, makeLine, readingOrder, verticalRules, type PageText } from "./paragraphs.ts"
import type { CharStyle, Paragraph, PChar, PLine, Rect4 } from "./types.ts"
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

function runXml(text: string, s: CharStyle): string {
  if (!text) return ""
  const [latin, east] = wordFont(s)
  const sz = Math.max(2, Math.round(s.size * 2))
  let pr = `<w:rFonts w:ascii="${esc(latin)}" w:hAnsi="${esc(latin)}" w:eastAsia="${esc(east)}" w:cs="${esc(latin)}"/>`
  if (s.bold) pr += "<w:b/><w:bCs/>"
  if (s.italic) pr += "<w:i/><w:iCs/>"
  const c = hex(s.color)
  if (c !== "000000") pr += `<w:color w:val="${c}"/>`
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

/** 段落的文字按样式分成几段 run */
function runsXml(p: Paragraph, styles: CharStyle[]): string {
  const cps = [...p.text]
  let out = ""
  let start = 0
  for (let i = 1; i <= cps.length; i++) {
    if (i === cps.length || p.textStyles[i] !== p.textStyles[start]) {
      out += runXml(cps.slice(start, i).join(""), styles[p.textStyles[start]] ?? styles[0])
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
}

const JC: Record<string, string> = { left: "left", justify: "both", center: "center", right: "right" }

/** 普通段落；x0、x1 是所在栏（或版心）的左右边 */
function paraXml(p: Paragraph, styles: CharStyle[], x0: number, x1: number, before: number, outline: number | null, tail = ""): string {
  const pitch = Math.max(p.pitch, p.size * 1.1)
  let ppr = `<w:snapToGrid w:val="0"/><w:spacing w:before="${tw(before)}" w:after="0" w:line="${tw(pitch)}" w:lineRule="exact"/>`
  const left = p.align === "center" ? 0 : Math.max(0, p.left - x0)
  const right = p.align === "center" ? 0 : Math.max(0, x1 - p.right)
  const first = p.lines.length > 1 ? p.firstIndent : 0
  // 单行段落的首行缩进算在左缩进里（没法区分）
  ppr += `<w:ind w:left="${tw(left)}" w:right="${tw(right > 6 ? right : 0)}" w:firstLine="${tw(first)}"/>`
  ppr += `<w:jc w:val="${JC[p.align] ?? "left"}"/>`
  if (outline !== null) ppr += `<w:outlineLvl w:val="${Math.min(8, outline)}"/>`
  return `<w:p><w:pPr>${ppr}</w:pPr>${runsXml(p, styles)}${tail}</w:p>`
}

/** 同一行上左右并排的几段（如"联系人：王五      日期：……"）：合成一段，用制表位对齐 */
function rowXml(row: Paragraph[], styles: CharStyle[], x0: number, before: number, tail = ""): string {
  const pitch = Math.max(...row.map((p) => Math.max(p.pitch, p.size * 1.1)))
  const tabs = row
    .slice(1)
    .map((p) => `<w:tab w:val="left" w:pos="${tw(p.bbox[0] - x0)}"/>`)
    .join("")
  const ppr =
    `<w:tabs>${tabs}</w:tabs><w:snapToGrid w:val="0"/><w:spacing w:before="${tw(before)}" w:after="0" w:line="${tw(pitch)}" w:lineRule="exact"/>` +
    `<w:ind w:left="${tw(Math.max(0, row[0].bbox[0] - x0))}" w:right="0" w:firstLine="0"/><w:jc w:val="left"/>`
  const runs = row.map((p) => runsXml(p, styles)).join("<w:r><w:tab/></w:r>")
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

function sectPr(w: number, h: number, m: Margins, cols: Cols | null = null, continuous = false): string {
  const orient = w > h ? ' w:orient="landscape"' : ""
  const colXml = cols
    ? `<w:cols w:num="2" w:space="${tw(cols.space)}" w:equalWidth="0"><w:col w:w="${tw(cols.w1)}" w:space="${tw(cols.space)}"/><w:col w:w="${tw(cols.w2)}"/></w:cols>`
    : `<w:cols w:space="425"/>`
  return (
    `<w:sectPr>${continuous ? '<w:type w:val="continuous"/>' : ""}<w:pgSz w:w="${tw(w)}" w:h="${tw(h)}"${orient}/>` +
    `<w:pgMar w:top="${tw(m.top)}" w:right="${tw(m.right)}" w:bottom="${tw(m.bottom)}" w:left="${tw(m.left)}" w:header="0" w:footer="0" w:gutter="0"/>` +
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
function pageImages(page: mupdf.Page): PageImage[] {
  const out: PageImage[] = []
  let maskDepth = 0
  const dev = new mupdf.Device({
    // 软蒙版里画的图只是蒙版，不是内容
    beginMask() {
      maskDepth++
    },
    endMask() {
      maskDepth = Math.max(0, maskDepth - 1)
    },
    fillImage(img, ctm) {
      if (out.length >= 60 || maskDepth > 0) return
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
  const keep = (path: mupdf.Path, ctm: mupdf.Matrix, stroke: mupdf.StrokeState | null) => {
    if (maskDepth > 0) return true
    let r: Rect4
    try {
      r = path.getBounds(stroke as mupdf.StrokeState, ctm) as Rect4
    } catch {
      return false
    }
    if (inside(r)) return false
    const c: Rect4 = [Math.max(pb[0], r[0]), Math.max(pb[1], r[1]), Math.min(pb[2], r[2]), Math.min(pb[3], r[3])]
    if (c[2] <= c[0] || c[3] <= c[1]) return false
    box = box ? [Math.min(box[0], c[0]), Math.min(box[1], c[1]), Math.max(box[2], c[2]), Math.max(box[3], c[3])] : c
    return true
  }
  const probe = new mupdf.Device({
    beginMask: () => void maskDepth++,
    endMask: () => void (maskDepth = Math.max(0, maskDepth - 1)),
    fillPath: (path, _eo, ctm) => void keep(path, ctm, null),
    strokePath: (path, stroke, ctm) => void keep(path, ctm, stroke),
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
    fillImage: (img, ctm, alpha) => void (maskDepth > 0 && draw.fillImage(img, ctm, alpha)),
    fillImageMask: (img, ctm, cs, color, alpha) => void (maskDepth > 0 && draw.fillImageMask(img, ctm, cs, color as mupdf.Color, alpha)),
    clipPath: (path, eo, ctm) => draw.clipPath(path, eo, ctm),
    clipStrokePath: (path, stroke, ctm) => draw.clipStrokePath(path, stroke, ctm),
    clipText: (text, ctm) => draw.clipText(text, ctm),
    clipStrokeText: (text, stroke, ctm) => draw.clipStrokeText(text, stroke, ctm),
    clipImageMask: (img, ctm) => draw.clipImageMask(img, ctm),
    popClip: () => draw.popClip(),
    beginMask(area, lum, cs, color) {
      maskDepth++
      draw.beginMask(area, lum, cs, color as mupdf.Color)
    },
    endMask() {
      maskDepth = Math.max(0, maskDepth - 1)
      draw.endMask()
    },
    beginGroup: (area, cs, iso, ko, blend, alpha) => draw.beginGroup(area, cs, iso, ko, blend, alpha),
    endGroup: () => draw.endGroup(),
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
    // 只有白色（背景色块）的不要
    const px = pix.getPixels()
    let ink = false
    for (let i = 0; i < px.length; i += 4)
      if (px[i + 3] > 24 && (px[i] < 235 || px[i + 1] < 235 || px[i + 2] < 235)) {
        ink = true
        break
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
function tableXml(cells: Paragraph[], styles: CharStyle[], vectors: Rect4[], x0: number): string {
  // 分行：竖向重叠的算同一行
  const sorted = [...cells].sort((a, b) => a.bbox[1] - b.bbox[1] || a.bbox[0] - b.bbox[0])
  const rows: Paragraph[][] = []
  for (const c of sorted) {
    const row = rows[rows.length - 1]
    const mid = (c.bbox[1] + c.bbox[3]) / 2
    if (row && mid > row[0].bbox[1] - 1 && mid < row[0].bbox[3] + 1) row.push(c)
    else rows.push([c])
  }
  rows.forEach((r) => r.sort((a, b) => a.bbox[0] - b.bbox[0]))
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
  if (edges.length < 2) return ""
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
  rows.forEach((r, ri) => {
    const top = Math.min(...r.map((c) => c.bbox[1]))
    const next = rows[ri + 1]
    const size = Math.max(...r.map((c) => c.size))
    const h = next ? Math.min(...next.map((c) => c.bbox[1])) - top : size * 1.8
    x += `<w:tr><w:trPr><w:trHeight w:val="${tw(Math.max(size * 1.3, h))}" w:hRule="atLeast"/></w:trPr>`
    let col = 0
    const cell = (span: number, inner: string) => {
      const w = cols.slice(col, col + span).reduce((s, v) => s + v, 0)
      col += span
      return `<w:tc><w:tcPr><w:tcW w:w="${tw(w)}" w:type="dxa"/>${span > 1 ? `<w:gridSpan w:val="${span}"/>` : ""}<w:vAlign w:val="center"/></w:tcPr>${inner}</w:tc>`
    }
    const empty = `<w:p><w:pPr><w:spacing w:before="0" w:after="0"/></w:pPr></w:p>`
    for (const c of r) {
      let a = edgeIndex(c.bbox[0])
      if (edges[a] > c.bbox[0] + 2 && a > 0) a--
      let b = edgeIndex(c.bbox[2])
      if (edges[b] < c.bbox[2] - 2 && b < edges.length - 1) b++
      a = Math.max(a, col)
      if (b <= a) b = Math.min(a + 1, cols.length)
      if (a >= cols.length) break
      if (a > col) x += cell(a - col, empty) // 前面空着的格子
      const ppr = `<w:snapToGrid w:val="0"/><w:spacing w:before="0" w:after="0"/><w:jc w:val="${JC[c.align] ?? "left"}"/>`
      x += cell(b - a, `<w:p><w:pPr>${ppr}</w:pPr>${runsXml(c, styles)}</w:p>`)
    }
    if (col < cols.length) x += cell(cols.length - col, empty)
    x += "</w:tr>"
  })
  return x + "</w:tbl>"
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
  const out: PLine[] = []
  for (const line of pt.lines) {
    if (line.chars.every(blank)) continue
    // 在最近几行里找同一基线、左右挨着的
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
      out.push(line)
      continue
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
    out[host] = makeLine(chars, pt.styles)
  }
  return { ...pt, lines: out, vectors }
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
    if (split - lmax >= 6 && left.some((p) => p.lines.length > 1) && right.some((p) => p.lines.length > 1)) {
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
  private sections: { xml: string; sect: string }[] = []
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
      const ps = readingOrder(paragraphs)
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
        sections.push({ xml, sect: sectPr(pw, ph, m) })
        rep.scanned++
        rep.images++
        return
      }
      // 页边距：按内容范围估计（限制在 0.25–2 英寸）
      const all: Rect4[] = [...ps.map((p) => p.bbox), ...imgs.map((i) => i.bbox)]
      const clamp = (v: number) => Math.max(18, Math.min(144, v))
      const m: Margins = all.length
        ? {
            left: clamp(Math.min(...all.map((r) => r[0])) - b[0] - 1),
            right: clamp(b[2] - Math.max(...all.map((r) => r[2])) - 1),
            top: clamp(Math.min(...all.map((r) => r[1])) - b[1] - 2),
            // 下边距留一半余量：Word 里的字体、行高和原文略有出入，防止最后一两行挤到下一页
            bottom: clamp((b[3] - Math.max(...all.map((r) => r[3]))) / 2),
          }
        : { left: 72, right: 72, top: 72, bottom: 72 }
      const X0 = b[0] + m.left
      const X1 = b[2] - m.right
      const titles = outlines.get(pi) ?? []

      // 图片都按原位置浮动放在页面上，挂在本页开头的一个很矮的段落里
      let anchors = ""
      // 图形层（衬在文字下面）；表格范围里的线不要
      const tables: Rect4[] = []
      for (let i = 0; i < ps.length; i++) {
        if (!ps[i].cell) continue
        let j = i
        while (j + 1 < ps.length && ps[j + 1].cell) j++
        if (j > i) {
          const cs = ps.slice(i, j + 1).map((c) => c.bbox)
          // 从单元格文字的范围开始，把碰到的框线、底色都算进来（表格的外框比文字大）
          const t: Rect4 = [Math.min(...cs.map((r) => r[0])), Math.min(...cs.map((r) => r[1])), Math.max(...cs.map((r) => r[2])), Math.max(...cs.map((r) => r[3]))]
          for (let pass = 0, grew = true; grew && pass < 4; pass++) {
            grew = false
            for (const v of pt.vectors) {
              if (v[0] > t[2] + 2 || v[2] < t[0] - 2 || v[1] > t[3] + 2 || v[3] < t[1] - 2) continue
              if (v[0] < t[0] || v[1] < t[1] || v[2] > t[2] || v[3] > t[3]) {
                ;[t[0], t[1], t[2], t[3]] = [Math.min(t[0], v[0]), Math.min(t[1], v[1]), Math.max(t[2], v[2]), Math.max(t[3], v[3])]
                grew = true
              }
            }
          }
          tables.push(t)
        }
        i = j
      }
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

      // 竖向位置：段前距离 = 和上一段最后一行的基线距离减去一行；图片不占位置
      const st = { prevBottom: b[1] + m.top, prevBaseline: null as number | null }
      const flowXml = (items: Paragraph[], x0: number, x1: number, tail = ""): string => {
        let xml = ""
        for (let i = 0; i < items.length; i++) {
          const p = items[i]
          const last = (j: number) => j === items.length - 1
          if (p.cell) {
            // 连续的表格单元格合成一个表格
            let j = i
            while (j + 1 < items.length && items[j + 1].cell) j++
            const cells = items.slice(i, j + 1)
            const t = cells.length >= 2 ? tableXml(cells, styles, pt.vectors, x0) : ""
            if (t) {
              const top = Math.min(...cells.map((c) => c.bbox[1]))
              if (top - st.prevBottom > 4) xml += `<w:p><w:pPr><w:spacing w:before="0" w:after="0" w:line="${tw(Math.min(200, top - st.prevBottom))}" w:lineRule="exact"/></w:pPr></w:p>`
              xml += t + (last(j) && tail ? `<w:p><w:pPr><w:spacing w:before="0" w:after="0" w:line="20" w:lineRule="exact"/></w:pPr>${tail}</w:p>` : thinPara())
              rep.tables++
              st.prevBottom = Math.max(...cells.map((c) => c.bbox[3])) + 3
              st.prevBaseline = null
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
          const first = p.lines[0].baseline
          const pitch = Math.max(...items.slice(i, j + 1).map((q) => Math.max(q.pitch, q.size * 1.1)))
          let before = 0
          if (st.prevBaseline !== null && first > st.prevBaseline) before = first - st.prevBaseline - pitch
          else if (st.prevBaseline === null && p.bbox[1] > st.prevBottom) before = p.bbox[1] - st.prevBottom
          before = Math.max(0, Math.min(300, before))
          const end = last(j) ? tail : ""
          if (j > i) {
            xml += rowXml(items.slice(i, j + 1), styles, x0, before, end)
            rep.paragraphs += j - i + 1
          } else {
            const key = p.text.replace(/\s+/g, "")
            const t = titles.find((x) => x[0] === key)
            xml += paraXml(p, styles, x0, x1, before, t ? t[1] : null, end)
            rep.paragraphs++
          }
          const q = items[j]
          st.prevBaseline = q.lines[q.lines.length - 1].baseline
          st.prevBottom = Math.max(...items.slice(i, j + 1).map((x) => x.bbox[3]))
          // 没认出来的分栏：后面的段落回到上面时，不算段前距离
          if (j + 1 < items.length && items[j + 1].bbox[1] < q.bbox[1]) {
            st.prevBaseline = null
            st.prevBottom = items[j + 1].bbox[1]
          }
          i = j
        }
        return xml
      }

      const pageSects: { xml: string; cols: Cols | null }[] = []
      for (const seg of splitColumns(ps)) {
        if (!seg.cols) {
          pageSects.push({ xml: flowXml(seg.items, X0, X1), cols: null })
          continue
        }
        const lmax = Math.max(X0 + 20, ...seg.left.map((p) => p.bbox[2]))
        const rmin = Math.min(X1 - 20, ...seg.right.map((p) => p.bbox[0]))
        const cols: Cols = { w1: lmax - X0, space: Math.max(6, rmin - lmax), w2: X1 - Math.max(rmin, lmax + 6) }
        // 左栏写完换栏（分栏符放在左栏最后一段的末尾）；右栏从这一段的顶上开始
        const start = { ...st }
        let xml = flowXml(seg.left, X0, lmax, `<w:r><w:br w:type="column"/></w:r>`)
        const leftEnd = { ...st }
        Object.assign(st, start)
        xml += flowXml(seg.right, rmin, X1)
        // 两栏以下的内容接在较低的一栏后面
        if (leftEnd.prevBottom > st.prevBottom) Object.assign(st, leftEnd)
        pageSects.push({ xml, cols })
      }
      if (!pageSects.length) pageSects.push({ xml: "<w:p/>", cols: null })
      if (anchors) pageSects[0].xml = `<w:p><w:pPr><w:spacing w:before="0" w:after="0" w:line="20" w:lineRule="exact"/></w:pPr>${anchors}</w:p>` + pageSects[0].xml
      // 每一页至少一节（页面大小、方向、边距可以不同）；页内通栏和两栏之间是"连续"分节
      pageSects.forEach((x, i) => sections.push({ xml: x.xml, sect: sectPr(pw, ph, m, x.cols, i > 0) }))
    } finally {
      page.destroy()
    }
  }

  /** 生成 docx 文件 */
  async finish(): Promise<DocxReport> {
    const { media, rels, sections, rep, title } = this
    let body = ""
    sections.forEach((x, i) => {
      body += x.xml
      if (i < sections.length - 1) body += thinPara(x.sect)
    })
    const lastSect = sections.length ? sections[sections.length - 1].sect : ""

    const NS =
      'xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships" ' +
      'xmlns:wp="http://schemas.openxmlformats.org/drawingml/2006/wordprocessingDrawing" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" ' +
      'xmlns:pic="http://schemas.openxmlformats.org/drawingml/2006/picture"'
    const XML = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n'
    const document = `${XML}<w:document ${NS}><w:body>${body}${lastSect || sectPr(595.28, 841.89, { left: 72, right: 72, top: 72, bottom: 72 })}</w:body></w:document>`
    const styles =
      `${XML}<w:styles xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">` +
      `<w:docDefaults><w:rPrDefault><w:rPr><w:rFonts w:ascii="Times New Roman" w:hAnsi="Times New Roman" w:eastAsia="宋体" w:cs="Times New Roman"/><w:sz w:val="21"/><w:szCs w:val="21"/><w:lang w:val="en-US" w:eastAsia="zh-CN"/></w:rPr></w:rPrDefault>` +
      `<w:pPrDefault><w:pPr><w:spacing w:after="0" w:line="240" w:lineRule="auto"/></w:pPr></w:pPrDefault></w:docDefaults>` +
      `<w:style w:type="paragraph" w:default="1" w:styleId="Normal"><w:name w:val="Normal"/><w:qFormat/></w:style>` +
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
          `<Relationship Id="rIdStyles" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/>${rels.join("")}</Relationships>`,
      },
      { name: "word/document.xml", data: document },
      { name: "word/styles.xml", data: styles },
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
