// 批注：列出、添加、修改样式、删除。坐标都是页面坐标（左上角为原点，已含页面旋转和裁剪框）。
import * as mupdf from "mupdf"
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
}

// 不在批注层里处理的类型：链接、弹出窗口（属于便签等批注）、表单控件
const SKIP = new Set(["Link", "Popup", "Widget"])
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
  return {
    id: a.getObject().asIndirect(),
    type,
    label: LABELS[type] ?? type,
    bbox: r4(a.getBounds()),
    quads,
    color,
    opacity: a.getOpacity(),
    width: a.hasBorder() ? a.getBorderWidth() : null,
    contents: a.getContents(),
    author: a.hasAuthor() ? a.getAuthor() : "",
    locked: (flags & (FLAG_READONLY | FLAG_LOCKED)) !== 0,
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
  a.update()
  return a.getObject().asIndirect()
}

function applyStyle(a: mupdf.PDFAnnotation, s: AnnotStyle) {
  if (s.color) a.setColor(s.color)
  if (s.opacity !== undefined) a.setOpacity(Math.min(1, Math.max(0.05, s.opacity)))
  if (s.width !== undefined && a.hasBorder()) a.setBorderWidth(Math.max(0, s.width))
}

export function setAnnotStyle(page: mupdf.PDFPage, id: number, s: AnnotStyle) {
  const a = findAnnot(page, id)
  if (viewOf(a).locked) throw new Error("这个批注已被锁定，不能修改")
  applyStyle(a, s)
  a.setModificationDate(new Date())
  a.update()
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
