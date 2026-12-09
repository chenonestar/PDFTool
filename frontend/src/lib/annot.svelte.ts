// 批注工具的状态：当前子工具、各工具的颜色 / 透明度 / 线宽。下次打开还是上次的设置。
import type { AnnotStyle, AnnotView, MarkupKind } from "../engine/annots.ts"
import type { RGB } from "./types"

export type AnnotSub = "pointer" | MarkupKind

export interface SubStyle {
  color: string // #rrggbb
  opacity: number // 百分比
}

export const SUBS: { id: AnnotSub; label: string; title: string }[] = [
  { id: "pointer", label: "选择", title: "点选批注后修改颜色、透明度，或按 Delete 删除" },
  { id: "highlight", label: "高亮", title: "高亮：拖动选取文字" },
  { id: "underline", label: "下划线", title: "下划线：拖动选取文字" },
  { id: "strike", label: "删除线", title: "删除线：拖动选取文字" },
  { id: "squiggly", label: "波浪线", title: "波浪线：拖动选取文字" },
]

export const PALETTE = ["#ffd400", "#ff8c00", "#e02020", "#e83e8c", "#1f6feb", "#12a150", "#7c3aed", "#000000"]
export const OPACITIES = [100, 75, 50, 25]

const DEFAULTS: Record<Exclude<AnnotSub, "pointer">, SubStyle> = {
  highlight: { color: "#ffd400", opacity: 100 },
  underline: { color: "#1f6feb", opacity: 100 },
  strike: { color: "#e02020", opacity: 100 },
  squiggly: { color: "#12a150", opacity: 100 },
}

function load(): { sub: AnnotSub; styles: typeof DEFAULTS } {
  const styles = structuredClone(DEFAULTS)
  try {
    const saved = JSON.parse(localStorage.getItem("pdftool.annot") ?? "{}")
    for (const k of Object.keys(styles) as (keyof typeof DEFAULTS)[]) Object.assign(styles[k], saved.styles?.[k] ?? {})
  } catch {
    /* 没有保存过 */
  }
  return { sub: "highlight", styles }
}

export const annotForm = $state(load())

export function rememberAnnot() {
  try {
    localStorage.setItem("pdftool.annot", JSON.stringify({ styles: annotForm.styles }))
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

export function styleOf(sub: Exclude<AnnotSub, "pointer">): AnnotStyle {
  const s = annotForm.styles[sub]
  return { color: rgbOf(s.color), opacity: s.opacity / 100 }
}

/** 批注操作（由 App 实现，经 Viewer、Page 传给批注层） */
export interface AnnotOps {
  selected: { page: number; id: number } | null
  busy: boolean
  select(page: number, view: AnnotView | null): void
  addMarkup(page: number, kind: MarkupKind, rects: [number, number, number, number][]): void
  notice(msg: string): void
}
