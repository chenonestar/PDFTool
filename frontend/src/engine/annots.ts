// 批注：列出、添加、修改样式、删除。坐标都是页面坐标（左上角为原点，已含页面旋转和裁剪框）。
import * as mupdf from "mupdf"
import { PLACE_LABELS, placeKindOf, stampSpecOf, type PlaceKind, type StampSpec } from "./placed.ts"
import { addContent, addResource } from "./stamp.ts"
import { boxSpecOf, type TextBoxSpec } from "./textbox.ts"
import type { Rect4, RGB } from "./types.ts"

/** 文字标记的种类（界面用的名字 → PDF 批注类型） */
export const MARKUP_TYPES = {
  highlight: "Highlight",
  underline: "Underline",
  strike: "StrikeOut",
  squiggly: "Squiggly",
} as const
export type MarkupKind = keyof typeof MARKUP_TYPES
export const MARKUP_LABELS: Record<MarkupKind, string> = { highlight: "高亮", underline: "下划线", strike: "删除线", squiggly: "波浪线" }

const LABELS: Record<string, string> = {
  Highlight: "高亮",
  Underline: "下划线",
  StrikeOut: "删除线",
  Squiggly: "波浪线",
  Square: "矩形",
  Circle: "椭圆",
  Line: "直线",
  Ink: "画笔",
  Polygon: "多边形",
  PolyLine: "折线",
  FreeText: "文本框",
  Text: "便签",
  Stamp: "图章",
  Caret: "插入符",
  FileAttachment: "附件",
  Sound: "声音",
  Redact: "待涂黑区域",
}

/** 绘图的种类 */
export const SHAPE_LABELS = { square: "矩形", circle: "椭圆", line: "直线", arrow: "箭头", ink: "画笔" } as const
export type ShapeKind = keyof typeof SHAPE_LABELS
export type Point = [number, number]
/** 图形的位置：矩形、椭圆用 rect；直线、箭头用 line；画笔用 ink（一笔一组点） */
export interface ShapeGeom {
  rect?: Rect4
  line?: [Point, Point]
  ink?: Point[][]
}

export interface AnnotStyle {
  color?: RGB
  opacity?: number // 0–1
  width?: number // 线宽（点）
}

export interface AnnotView {
  id: number // 批注对象的编号，在撤销 / 重做之间保持不变
  type: string // PDF 批注类型
  label: string
  bbox: Rect4
  quads: Rect4[] // 文字标记覆盖的各行（点选时用），其他批注为空
  color: RGB | null
  opacity: number
  width: number | null
  contents: string
  author: string
  locked: boolean // 原文件把它设成了锁定 / 只读
  movable: boolean // 能拖动、缩放（文字标记跟着文字，不能移动）
  box: TextBoxSpec | null // 文本框的字体、字号、颜色等
  place: PlaceKind | null // 我们放的图片、签名、图章
  stamp: StampSpec | null // 文字图章的文字、颜色
  ratio: boolean // 缩放时保持宽高比（图片、图章）
}

// 不在批注层里处理的类型：链接、弹出窗口（属于便签等批注）、表单控件
const SKIP = new Set(["Link", "Popup", "Widget"])
// 能移动、缩放的类型（其他类型的几何信息不好按外框变换，或者跟着文字走）
const MOVABLE = new Set(["Square", "Circle", "Line", "Ink", "Polygon", "PolyLine", "FreeText", "Stamp", "Text", "FileAttachment", "Sound", "Caret"])
// 外观来自原文件、MuPDF 重新生成会走样的类型（比如其他软件做的图章、电子印章）：修改时保留原外观
const KEEP_AP = new Set(["Stamp", "FileAttachment", "Sound", "Screen", "Movie", "RichMedia", "3D", "Watermark", "Projection"])
const FLAG_HIDDEN = 2
const FLAG_READONLY = 64
const FLAG_LOCKED = 128

const toRGB = (c: number[]): RGB | null => {
  if (c.length === 3) return [c[0], c[1], c[2]]
  if (c.length === 1) return [c[0], c[0], c[0]]
  if (c.length === 4) return [(1 - c[0]) * (1 - c[3]), (1 - c[1]) * (1 - c[3]), (1 - c[2]) * (1 - c[3])]
  return null
}
const r4 = (r: ArrayLike<number>): Rect4 => [r[0], r[1], r[2], r[3]]

/** 页面上可编辑的批注 */
export function annotList(page: mupdf.PDFPage): mupdf.PDFAnnotation[] {
  return page.getAnnotations().filter((a) => !SKIP.has(a.getType()) && !(a.getFlags() & FLAG_HIDDEN))
}

export function findAnnot(page: mupdf.PDFPage, id: number): mupdf.PDFAnnotation {
  const a = annotList(page).find((x) => x.getObject().asIndirect() === id)
  if (!a) throw new Error("找不到这个批注，可能已被删除")
  return a
}

/** 直线带箭头（我们加的箭头，或其他软件画的带箭头的线） */
function isArrow(a: mupdf.PDFAnnotation): boolean {
  try {
    if (a.getObject().get("IT").isName() && a.getObject().get("IT").asName() === "LineArrow") return true
    const ends = a.getLineEndingStyles()
    return /Arrow/.test(ends.start) || /Arrow/.test(ends.end)
  } catch {
    return false
  }
}

export function viewOf(a: mupdf.PDFAnnotation): AnnotView {
  const type = a.getType()
  let quads: Rect4[] = []
  if (a.hasQuadPoints()) {
    quads = a.getQuadPoints().map((q) => {
      const xs = [q[0], q[2], q[4], q[6]]
      const ys = [q[1], q[3], q[5], q[7]]
      return [Math.min(...xs), Math.min(...ys), Math.max(...xs), Math.max(...ys)] as Rect4
    })
  }
  const flags = a.getFlags()
  let color: RGB | null = null
  try {
    color = toRGB(a.getColor() as number[])
  } catch {
    /* 没有颜色 */
  }
  const place = placeKindOf(a)
  const stamp = place === "stamp" ? stampSpecOf(a) : null
  return {
    id: a.getObject().asIndirect(),
    type,
    label: place ? PLACE_LABELS[place] : type === "Line" && isArrow(a) ? "箭头" : (LABELS[type] ?? type),
    bbox: r4(type === "FreeText" ? a.getRect() : a.getBounds()), // 文本框用 Rect：外观的边框线不算，改大小时不会越改越大
    quads,
    color: place === "image" || place === "signature" ? null : color, // 图片、签名不能改颜色
    opacity: a.getOpacity(),
    width: a.hasBorder() ? a.getBorderWidth() : null,
    contents: a.getContents(),
    author: a.hasAuthor() ? a.getAuthor() : "",
    locked: (flags & (FLAG_READONLY | FLAG_LOCKED)) !== 0,
    movable: MOVABLE.has(type),
    box: type === "FreeText" ? boxSpecOf(a, "") : null,
    place,
    stamp,
    ratio: type === "Stamp",
  }
}

/** 文字标记：rects 是选中文字的各行（页面坐标） */
export function addMarkup(page: mupdf.PDFPage, kind: MarkupKind, rects: Rect4[], style: AnnotStyle, author = ""): number {
  const type = MARKUP_TYPES[kind]
  if (!type) throw new Error("不支持的标记类型")
  const quads = rects
    .filter((r) => r[2] - r[0] > 0.1 && r[3] - r[1] > 0.1)
    .map((r) => [r[0], r[1], r[2], r[1], r[0], r[3], r[2], r[3]] as unknown as mupdf.Quad)
  if (!quads.length) throw new Error("没有选中文字")
  const a = page.createAnnotation(type as mupdf.PDFAnnotationType)
  a.setQuadPoints(quads)
  if (author) a.setAuthor(author)
  applyStyle(a, style)
  a.setModificationDate(new Date())
  a.update()
  return a.getObject().asIndirect()
}

function applyStyle(a: mupdf.PDFAnnotation, s: AnnotStyle) {
  if (s.color) a.setColor(s.color)
  if (s.opacity !== undefined) a.setOpacity(Math.min(1, Math.max(0.05, s.opacity)))
  if (s.width !== undefined && a.hasBorder()) a.setBorderWidth(Math.max(0, s.width))
}

/** 改批注的属性后更新外观；外观来自原文件的类型保留原外观（位置变了时，阅读器会把原外观缩放到新位置） */
function updateKeeping(doc: mupdf.PDFDocument, a: mupdf.PDFAnnotation, fn: () => void): boolean {
  const o = a.getObject()
  const keep = KEEP_AP.has(a.getType()) && o.get("AP").isDictionary()
  // MuPDF 更新外观时直接改原来的 AP 字典，所以把里面的各项（都是对外观对象的引用）记下来
  const saved: [string, mupdf.PDFObject][] = []
  if (keep) o.get("AP").forEach((v, k) => saved.push([String(k), v]))
  const as = o.get("AS")
  fn()
  a.setModificationDate(new Date())
  a.update()
  if (keep) {
    const dict = doc.newDictionary()
    for (const [k, v] of saved) dict.put(k, v)
    o.put("AP", dict)
    if (!as.isNull()) o.put("AS", as)
  }
  return keep
}

/** 保留下来的外观：用一层带透明度的外观包住（MuPDF 绘制时不认批注上的 /CA） */
export function bakeOpacity(doc: mupdf.PDFDocument, a: mupdf.PDFAnnotation, opacity: number) {
  const o = a.getObject()
  let n = o.get("AP").get("N")
  if (!n.isIndirect() || !n.isStream()) return // 多状态外观，不处理
  const inner = n.get("PTWrap")
  if (inner.isIndirect()) n = inner // 之前包过：换掉外层
  const ap = doc.newDictionary()
  if (opacity >= 0.999) {
    ap.put("N", n)
    o.put("AP", ap)
    return
  }
  const bb = n.get("BBox")
  const mx = n.get("Matrix")
  const num = (arr: mupdf.PDFObject, i: number, d: number) => (arr.isArray() && arr.length > i ? Number(arr.get(i).valueOf()) : d)
  const bbox = [0, 1, 2, 3].map((i) => num(bb, i, 0)) as unknown as mupdf.Rect
  const m = [num(mx, 0, 1), num(mx, 1, 0), num(mx, 2, 0), num(mx, 3, 1), num(mx, 4, 0), num(mx, 5, 0)] as unknown as mupdf.Matrix
  const tb = mupdf.Rect.transform(bbox, m)
  const res = doc.newDictionary()
  const xo = doc.newDictionary()
  xo.put("X", n)
  res.put("XObject", xo)
  const gs = doc.newDictionary()
  gs.put("G", doc.addObject({ Type: "ExtGState", ca: opacity, CA: opacity }))
  res.put("ExtGState", gs)
  const wrap = doc.addStream("/G gs /X Do\n", { Type: "XObject", Subtype: "Form", BBox: [tb[0], tb[1], tb[2], tb[3]], Resources: res })
  wrap.put("PTWrap", n)
  ap.put("N", wrap)
  o.put("AP", ap)
}

export function setAnnotStyle(doc: mupdf.PDFDocument, page: mupdf.PDFPage, id: number, s: AnnotStyle) {
  const a = findAnnot(page, id)
  if (viewOf(a).locked) throw new Error("这个批注已被锁定，不能修改")
  const kept = updateKeeping(doc, a, () => applyStyle(a, s))
  if (kept && s.opacity !== undefined) bakeOpacity(doc, a, Math.min(1, Math.max(0.05, s.opacity)))
}

/** 改批注的备注文字（便签的内容） */
export function setAnnotContents(doc: mupdf.PDFDocument, page: mupdf.PDFPage, id: number, text: string) {
  const a = findAnnot(page, id)
  if (viewOf(a).locked) throw new Error("这个批注已被锁定，不能修改")
  updateKeeping(doc, a, () => a.setContents(text))
}

/** 便签：在 at（页面坐标）放一个图标，内容在弹出窗口里 */
export function addNote(page: mupdf.PDFPage, at: Point, text: string, style: AnnotStyle, author = ""): number {
  const a = page.createAnnotation("Text")
  a.setRect([at[0] - 10, at[1] - 10, at[0] + 10, at[1] + 10])
  a.setIcon("Comment")
  a.setContents(text)
  if (author) a.setAuthor(author)
  applyStyle(a, style)
  a.setModificationDate(new Date())
  a.update()
  return a.getObject().asIndirect()
}

export function deleteAnnots(page: mupdf.PDFPage, ids: number[]) {
  for (const id of ids) {
    const a = findAnnot(page, id)
    // 批注附带的弹出窗口（Popup）也一起删掉
    const popup = a.getObject().get("Popup")
    if (popup.isIndirect()) {
      const pn = popup.asIndirect()
      const p = page.getAnnotations().find((x) => x.getObject().asIndirect() === pn)
      if (p) page.deleteAnnotation(p)
    }
    page.deleteAnnotation(a)
  }
}

export function addShape(page: mupdf.PDFPage, kind: ShapeKind, g: ShapeGeom, style: AnnotStyle, author = ""): number {
  let a: mupdf.PDFAnnotation
  if (kind === "square" || kind === "circle") {
    const r = g.rect
    if (!r || r[2] - r[0] < 1 || r[3] - r[1] < 1) throw new Error("图形太小")
    a = page.createAnnotation(kind === "square" ? "Square" : "Circle")
    a.setRect(r as unknown as mupdf.Rect)
  } else if (kind === "line" || kind === "arrow") {
    const l = g.line
    if (!l || Math.hypot(l[1][0] - l[0][0], l[1][1] - l[0][1]) < 1) throw new Error("线太短")
    a = page.createAnnotation("Line")
    a.setLine(l[0] as unknown as mupdf.Point, l[1] as unknown as mupdf.Point)
    if (kind === "arrow") {
      a.setLineEndingStyles("None", "OpenArrow")
      a.setIntent("LineArrow")
    }
  } else if (kind === "ink") {
    const strokes = (g.ink ?? []).filter((s) => s.length > 0)
    if (!strokes.length) throw new Error("没有笔画")
    a = page.createAnnotation("Ink")
    // 只有一个点（点了一下）时补一个点，画出一个圆点
    a.setInkList(strokes.map((s) => (s.length === 1 ? [s[0], [s[0][0] + 0.01, s[0][1]]] : s)) as unknown as mupdf.Point[][])
  } else throw new Error("不支持的图形")
  if (author) a.setAuthor(author)
  applyStyle(a, style)
  a.setModificationDate(new Date())
  a.update()
  return a.getObject().asIndirect()
}

/** 移动 / 缩放：把批注从当前外框变换到 to（页面坐标） */
export function moveAnnot(doc: mupdf.PDFDocument, page: mupdf.PDFPage, id: number, to: Rect4) {
  const a = findAnnot(page, id)
  const v = viewOf(a)
  if (v.locked) throw new Error("这个批注已被锁定，不能移动")
  if (!v.movable) throw new Error(`${v.label}跟着文字走，不能移动`)
  const from = v.bbox
  const fw = from[2] - from[0]
  const fh = from[3] - from[1]
  const sx = fw > 0.01 ? (to[2] - to[0]) / fw : 1
  const sy = fh > 0.01 ? (to[3] - to[1]) / fh : 1
  const map = (p: ArrayLike<number>): Point => [to[0] + (p[0] - from[0]) * sx, to[1] + (p[1] - from[1]) * sy]
  const type = v.type
  if (type === "FreeText") throw new Error("文本框要重新排字，请用 editTextBox")
  updateKeeping(doc, a, () => {
    if (type === "Line") {
      const [p, q] = a.getLine()
      a.setLine(map(p) as unknown as mupdf.Point, map(q) as unknown as mupdf.Point)
    } else if (type === "Ink") {
      a.setInkList(a.getInkList().map((s) => s.map(map)) as unknown as mupdf.Point[][])
    } else if (type === "Polygon" || type === "PolyLine") {
      a.setVertices(a.getVertices().map(map) as unknown as mupdf.Point[])
    } else if (type === "Text" || type === "FileAttachment" || type === "Sound") {
      // 图标大小固定，只移动
      const r = a.getRect()
      const dx = to[0] - from[0]
      const dy = to[1] - from[1]
      a.setRect([r[0] + dx, r[1] + dy, r[2] + dx, r[3] + dy])
    } else {
      const r = a.getRect()
      const p = map([r[0], r[1]])
      const q = map([r[2], r[3]])
      a.setRect([p[0], p[1], q[0], q[1]])
    }
  })
}

/** 批注列表里的一项：所在页、修改时间（毫秒，没有时为 null） */
export interface AnnotEntry extends AnnotView {
  page: number
  modified: number | null
}

export function entryOf(a: mupdf.PDFAnnotation, page: number): AnnotEntry {
  let modified: number | null = null
  try {
    const d = a.getModificationDate()
    if (d instanceof Date && !isNaN(d.getTime()) && d.getTime() > 0) modified = d.getTime()
  } catch {
    /* 没有修改时间 */
  }
  return { ...viewOf(a), page, modified }
}

const FLAG_NOVIEW = 32

/** 批注的外观流（多状态外观按 /AS 取当前状态）；没有外观时让 MuPDF 生成一份 */
function appearanceOf(a: mupdf.PDFAnnotation): mupdf.PDFObject | null {
  const o = a.getObject()
  let n = o.get("AP").get("N")
  if (n.isNull()) {
    try {
      a.update()
    } catch {
      return null
    }
    n = o.get("AP").get("N")
  }
  if (n.isDictionary() && !n.isStream()) {
    const as = o.get("AS")
    n = as.isName() ? n.get(as.asName()) : (null as unknown as mupdf.PDFObject)
  }
  return n && n.isStream() ? n : null
}

/**
 * 固化：把批注的外观画进页面内容（在原内容上面，按批注的先后顺序），然后删掉批注。
 * ids 为空时固化这一页上的全部批注。返回固化的个数和没有外观、跳过的个数。
 * 链接、表单控件不处理；隐藏的批注不固化。
 */
export function flattenAnnots(doc: mupdf.PDFDocument, page: mupdf.PDFPage, ids?: number[]): { done: number; skipped: number } {
  const want = ids ? new Set(ids) : null
  const list = annotList(page).filter((a) => !want || want.has(a.getObject().asIndirect()))
  const { gone, skipped } = drawAppearances(doc, page, list)
  if (gone.length) deleteAnnots(page, gone)
  return { done: gone.length, skipped }
}

/** 把批注（或表单控件）的外观画进页面内容，返回画好的对象编号；调用方负责删除它们 */
export function drawAppearances(doc: mupdf.PDFDocument, page: mupdf.PDFPage, list: mupdf.PDFAnnotation[]): { gone: number[]; skipped: number } {
  const pageObj = page.getObject()
  let ops = ""
  const gone: number[] = []
  let skipped = 0
  for (const a of list) {
    if (a.getFlags() & FLAG_NOVIEW) {
      skipped++
      continue
    }
    const o = a.getObject()
    const n = appearanceOf(a)
    const rect = o.get("Rect")
    if (!n || !rect.isArray()) {
      skipped++
      continue
    }
    const num = (arr: mupdf.PDFObject, i: number, d: number) => (arr.isArray() && arr.length > i ? Number(arr.get(i).valueOf()) : d)
    const r = [0, 1, 2, 3].map((i) => num(rect, i, 0))
    const R = [Math.min(r[0], r[2]), Math.min(r[1], r[3]), Math.max(r[0], r[2]), Math.max(r[1], r[3])]
    const bb = n.get("BBox")
    const mx = n.get("Matrix")
    const bbox = [0, 1, 2, 3].map((i) => num(bb, i, 0)) as unknown as mupdf.Rect
    const m = [num(mx, 0, 1), num(mx, 1, 0), num(mx, 2, 0), num(mx, 3, 1), num(mx, 4, 0), num(mx, 5, 0)] as unknown as mupdf.Matrix
    const tb = mupdf.Rect.transform(bbox, m)
    const tw = tb[2] - tb[0]
    const th = tb[3] - tb[1]
    if (tw <= 0 || th <= 0 || R[2] - R[0] <= 0 || R[3] - R[1] <= 0) {
      skipped++
      continue
    }
    // PDF 规范：外观的 BBox 经 Matrix 变换后，再缩放、平移到 /Rect
    const sx = (R[2] - R[0]) / tw
    const sy = (R[3] - R[1]) / th
    const fit = [sx, 0, 0, sy, R[0] - tb[0] * sx, R[1] - tb[1] * sy] as unknown as mupdf.Matrix
    // 外观的 Matrix 由 Do 自己应用，这里只加缩放平移
    if (n.get("Subtype").isNull()) {
      n.put("Type", doc.newName("XObject"))
      n.put("Subtype", doc.newName("Form"))
    }
    const name = addResource(doc, pageObj, "XObject", "PTAnnot", n)
    const f = (v: number) => (Math.abs(v) < 1e-9 ? "0" : (Math.round(v * 10000) / 10000).toString())
    ops += `q ${Array.from(fit as unknown as number[]).map(f).join(" ")} cm /${name} Do Q\n`
    gone.push(o.asIndirect())
  }
  if (ops) addContent(doc, pageObj, ops, false)
  return { gone, skipped }
}
