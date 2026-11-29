import type { CharStyle, EditReport, Rect4 } from "../engine/types.ts"
import type { OutlineEntry } from "../engine/editor.ts"
export type { CharStyle, EditReport, OutlineEntry, Rect4 }

export interface ParaView {
  id: number
  bbox: Rect4
  text: string
  align: "left" | "justify" | "center" | "right"
  left: number
  right: number
  firstIndent: number
  pitch: number
  size: number
  style: number
  lines: number
  cell: boolean
}

export interface EditTarget {
  page: number
  para: ParaView
  style: CharStyle
}

export interface SearchHit {
  page: number
  rects: Rect4[]
}

export interface SearchState {
  query: string
  hits: SearchHit[]
  current: number
  running: boolean
}

export interface Selection {
  page: number
  rects: Rect4[]
  text: string
}

export type Fit = "width" | "page" | null

/** 一个打开的文档（一个标签） */
export interface Tab {
  key: number
  docId: number
  path: string // 为空表示还没有保存位置（浏览器里拖进来的文件）
  name: string
  bounds: Rect4[]
  versions: number[]
  hist: { canUndo: boolean; canRedo: boolean; dirty: boolean }
  zoom: number
  fit: Fit
  rotate: number // 0 / 90 / 180 / 270，只影响显示
  single: boolean // 单页模式
  page: number // 当前页（从 0 开始）
  scrollTop: number
  scrollLeft: number
  outline: OutlineEntry[] | null
  search: SearchState | null
}
