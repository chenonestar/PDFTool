import type { CharStyle, EditReport, NewBlock, Rect4, RichChar, RGB, StyleSpec } from "../engine/types.ts"
import type { OutlineEntry } from "../engine/editor.ts"
export type { CharStyle, EditReport, NewBlock, OutlineEntry, Rect4, RichChar, RGB, StyleSpec }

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
  textStyles: number[]
  lines: number
  cell: boolean
}

/** 编辑已有段落，或在 box 位置新增文本块（para 为 null） */
export interface EditTarget {
  page: number
  para: ParaView | null
  box?: NewBlock
  style: CharStyle
  styles: CharStyle[] // 本页样式表
}

export interface FontChoice {
  id: string
  name: string
  family: string
  cjk: boolean
}

export type Tool = "select" | "edit" | "add" | "image" | "redact" | "crop" | "annot" | "form" | "ocr"

export interface ImageView {
  id: number
  kind: "content" | "annot" | "widget"
  signed: boolean
  sub: string
  bbox: Rect4
  w: number
  h: number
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
  marks: Rect4[][] // 待涂黑的区域（按页）
  back: { page: number; off: number }[] // 点链接跳走之前的位置，用来返回
  crashed?: { lost: boolean } // 引擎处理这个文件时崩溃了；lost：有没保存的修改
  signatures: number // 数字签名个数（保存时用增量保存保留；重新整理过文件后为 0）
}

/** 图片编辑的操作（由 App 实现，经 Viewer、Page 传给图片层） */
export interface ImageOps {
  selected: { page: number; id: number } | null
  busy: boolean
  select(page: number, id: number | null, info?: ImageView): void
  move(page: number, id: number, to: Rect4): void
  replace(page: number, id: number): void
  exportImage(page: number, id: number): void
  remove(page: number, id: number): void
}

/**
 * 页面操作（由 App 实现，缩略图面板调用）。pages 为页序号（从 0 开始）。
 * 返回操作后应选中的页（例如移动、插入后的新位置）；取消或失败时返回 null。
 */
export interface PageOps {
  busy: boolean
  remove(pages: number[]): Promise<number[] | null>
  rotate(pages: number[], delta: number): Promise<number[] | null>
  move(pages: number[], to: number): Promise<number[] | null>
  insertBlank(at: number): Promise<number[] | null>
  insertPDF(at: number): Promise<number[] | null>
  insertImages(at: number): Promise<number[] | null>
  extract(pages: number[]): Promise<number[] | null>
  /** 用编辑后的书签列表重写书签目录；成功返回 true */
  setOutline(items: OutlineEntry[], label: string): Promise<boolean>
  /** 打开文字识别（OCR）对话框，范围预设为这些页 */
  ocr(pages: number[]): void
}

/** 填写表单的操作（由 App 实现，经 Viewer、Page 传给表单层） */
export interface FormOps {
  busy: boolean
  highlight: boolean // 高亮显示表单域
  setValue(page: number, id: number, value: string): Promise<void>
  toggle(page: number, id: number): Promise<void>
}

/** 添加表单域时选的类型（多行文本是文本框的一种） */
export type FieldAddKind = "text" | "multiline" | "checkbox" | "radio" | "combo" | "list"

/** 编辑表单（「表单」工具）的操作（由 App 实现，经 Viewer、Page 传给表单编辑层） */
export interface FormEditOps {
  busy: boolean
  adding: FieldAddKind | null // 正在添加的类型；null 为选择
  selected: { page: number; id: number } | null
  select(page: number, view: import("../engine/forms.ts").FieldView | null): void
  add(page: number, kind: FieldAddKind, rect: Rect4): void
  move(page: number, id: number, rect: Rect4): void
  remove(page: number, id: number): void
}
