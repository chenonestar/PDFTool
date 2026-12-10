// 批注工具的状态：当前子工具、各工具的颜色 / 透明度 / 线宽。下次打开还是上次的设置。
import type { AnnotStyle, AnnotView, MarkupKind, Point, ShapeGeom, ShapeKind } from "../engine/annots.ts"
import type { TextBoxSpec } from "../engine/textbox.ts"
import type { PlaceKind, Placement } from "../engine/placed.ts"
import type { FontChoice, Rect4, RGB } from "./types"

export type AnnotSub = "pointer" | MarkupKind | ShapeKind | "textbox" | "note" | PlaceKind
export type DrawSub = Exclude<AnnotSub, "pointer">

export const MARKUPS: readonly AnnotSub[] = ["highlight", "underline", "strike", "squiggly"]
export const SHAPES: readonly AnnotSub[] = ["square", "circle", "line", "arrow", "ink"]
export const isMarkup = (s: AnnotSub): s is MarkupKind => MARKUPS.includes(s)
export const isShape = (s: AnnotSub): s is ShapeKind => SHAPES.includes(s)
export const PLACES: readonly AnnotSub[] = ["image", "signature", "stamp"]
export const isPlace = (s: AnnotSub): s is PlaceKind => PLACES.includes(s)

/** 预置的文字图章 */
export const PRESET_STAMPS = ["已审核", "已批准", "已完成", "同意", "不同意", "已阅", "作废", "草稿", "机密", "副本"]
/** 图章工具选中的图章：预置文字，或图章库里的图片 */
export type StampPick = { text: string } | { image: string }

export interface SubStyle {
  color: string // #rrggbb
  opacity: number // 百分比
  width?: number // 线宽（点），只有绘图工具有
  fontId?: string // 以下只有文本框有
  size?: number
  border?: boolean
  fill?: string // #rrggbb，空为透明
}

export const SUBS: { id: AnnotSub; label: string; title: string }[] = [
  { id: "pointer", label: "选择", title: "点选批注后修改颜色、透明度、线宽，拖动移动、拖角上的点缩放，按 Delete 删除" },
  { id: "highlight", label: "高亮", title: "高亮：拖动选取文字" },
  { id: "underline", label: "下划线", title: "下划线：拖动选取文字" },
  { id: "strike", label: "删除线", title: "删除线：拖动选取文字" },
  { id: "squiggly", label: "波浪线", title: "波浪线：拖动选取文字" },
  { id: "square", label: "矩形", title: "矩形：拖出一个框（按住 Shift 画正方形）" },
  { id: "circle", label: "椭圆", title: "椭圆：拖出一个框（按住 Shift 画圆）" },
  { id: "line", label: "直线", title: "直线：从起点拖到终点（按住 Shift 保持水平、垂直或 45°）" },
  { id: "arrow", label: "箭头", title: "箭头：从起点拖到箭头处（按住 Shift 保持水平、垂直或 45°）" },
  { id: "ink", label: "画笔", title: "画笔：按住鼠标自由书写" },
  { id: "textbox", label: "文本框", title: "文本框：点一下或拖出一个框，然后输入文字；双击已有的文本框修改文字" },
  { id: "note", label: "便签", title: "便签：点一下放一个便签图标，输入内容；双击便签查看、修改" },
  { id: "image", label: "图片", title: "插入图片：点一下或拖出一个框，然后选择图片文件" },
  { id: "signature", label: "签名", title: "签名：选好签名库里的签名（或新建一个），在页面上点一下或拖出一个框" },
  { id: "stamp", label: "图章", title: "图章：选好图章，在页面上点一下或拖出一个框" },
]
export const TEXTS: readonly AnnotSub[] = ["textbox", "note"]

export const PALETTE = ["#ffd400", "#ff8c00", "#e02020", "#e83e8c", "#1f6feb", "#12a150", "#7c3aed", "#000000"]
export const OPACITIES = [100, 75, 50, 25]
export const WIDTHS = [0.5, 1, 2, 3, 4, 6, 8]
export const SIZES = [8, 9, 10, 10.5, 11, 12, 14, 16, 18, 20, 24, 28, 32, 36]
export const FILLS = [
  { label: "无", value: "" },
  { label: "白色", value: "#ffffff" },
  { label: "浅黄", value: "#fff8c5" },
  { label: "浅蓝", value: "#e3eefc" },
  { label: "浅绿", value: "#e3f6e8" },
]

const DEFAULTS: Record<DrawSub, SubStyle> = {
  highlight: { color: "#ffd400", opacity: 100 },
  underline: { color: "#1f6feb", opacity: 100 },
  strike: { color: "#e02020", opacity: 100 },
  squiggly: { color: "#12a150", opacity: 100 },
  square: { color: "#e02020", opacity: 100, width: 2 },
  circle: { color: "#e02020", opacity: 100, width: 2 },
  line: { color: "#e02020", opacity: 100, width: 2 },
  arrow: { color: "#e02020", opacity: 100, width: 2 },
  ink: { color: "#1f6feb", opacity: 100, width: 2 },
  textbox: { color: "#e02020", opacity: 100, fontId: "", size: 12, border: true, fill: "" },
  note: { color: "#ffd400", opacity: 100 },
  image: { color: "#000000", opacity: 100 },
  signature: { color: "#000000", opacity: 100 },
  stamp: { color: "#e02020", opacity: 100 },
}

/** 签名、图章工具当前选的是哪个 */
export interface PlacePick {
  signature: string // 签名库里的文件名
  stamp: StampPick
  date: boolean // 文字图章下面加日期
}

function load(): { sub: AnnotSub; styles: typeof DEFAULTS; pick: PlacePick } {
  const styles = structuredClone(DEFAULTS)
  const pick: PlacePick = { signature: "", stamp: { text: PRESET_STAMPS[0] }, date: true }
  try {
    const saved = JSON.parse(localStorage.getItem("pdftool.annot") ?? "{}")
    for (const k of Object.keys(styles) as DrawSub[]) Object.assign(styles[k], saved.styles?.[k] ?? {})
    if (saved.pick) Object.assign(pick, saved.pick)
  } catch {
    /* 没有保存过 */
  }
  return { sub: "highlight", styles, pick }
}

export const annotForm = $state(load())

export function rememberAnnot() {
  try {
    localStorage.setItem("pdftool.annot", JSON.stringify({ styles: annotForm.styles, pick: annotForm.pick }))
  } catch {
    /* 存不了就算了 */
  }
}

export const hexOf = (c: RGB | null) =>
  c ? "#" + c.map((v) => Math.round(Math.min(1, Math.max(0, v)) * 255).toString(16).padStart(2, "0")).join("") : "#000000"
export const rgbOf = (hex: string): RGB => {
  const m = hex.match(/^#?([0-9a-f]{2})([0-9a-f]{2})([0-9a-f]{2})$/i)
  return m ? [parseInt(m[1], 16) / 255, parseInt(m[2], 16) / 255, parseInt(m[3], 16) / 255] : [0, 0, 0]
}

export function styleOf(sub: DrawSub): AnnotStyle {
  const s = annotForm.styles[sub]
  return { color: rgbOf(s.color), opacity: s.opacity / 100, ...(s.width !== undefined ? { width: s.width } : {}) }
}

/** 文本框的字体还没选（或上次选的字体这台电脑上没有）时：用微软雅黑 / 黑体，没有就用第一个中文字体 */
export function ensureAnnotFont(fonts: FontChoice[]) {
  if (!fonts.length) return
  const t = annotForm.styles.textbox
  if (fonts.some((f) => f.id === t.fontId)) return
  const find = (re: RegExp) => fonts.find((f) => re.test(f.name) || re.test(f.family))?.id
  t.fontId = find(/^(微软雅黑|Microsoft YaHei)$/i) ?? find(/^(黑体|SimHei)$/i) ?? fonts.find((f) => f.cjk)?.id ?? fonts[0].id
}

/** 文本框工具当前的设置 */
export function boxSpec(): TextBoxSpec {
  const t = annotForm.styles.textbox
  return { fontId: t.fontId ?? "", size: t.size ?? 12, color: rgbOf(t.color), border: t.border ?? true, fill: t.fill ? rgbOf(t.fill) : null, opacity: t.opacity / 100 }
}

/** 正在输入文字：新文本框、新便签，或者修改已有文本框的文字 / 批注的备注 */
export interface AnnotEdit {
  page: number
  kind: "textbox" | "note" | "comment"
  id: number | null // 修改已有批注时
  rect?: Rect4 // 文本框的位置（高度为 0 时按文字自动加高）
  at?: Point // 便签图标的位置
  anchor?: Rect4 // 备注框挨着的批注
  text: string
  spec?: TextBoxSpec // 文本框的样式（输入时按这个显示）
  label?: string
}

/** 批注操作（由 App 实现，经 Viewer、Page 传给批注层） */
export interface AnnotOps {
  selected: { page: number; id: number } | null
  busy: boolean
  select(page: number, view: AnnotView | null): void
  addMarkup(page: number, kind: MarkupKind, rects: Rect4[]): void
  addShape(page: number, kind: ShapeKind, geom: ShapeGeom): void
  move(page: number, id: number, to: Rect4): void
  place(page: number, kind: PlaceKind, p: Placement): void
  notice(msg: string): void
  editing: AnnotEdit | null
  edit(e: AnnotEdit): void
  commit(text: string): void
  cancel(): void
  fontFamily(fontId: string): string
}
