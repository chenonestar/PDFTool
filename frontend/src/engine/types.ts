export type Rect4 = [number, number, number, number] // x0, y0, x1, y1（页面坐标，y 向下）
export type RGB = [number, number, number]

export interface FontFace {
  id: string
  file: string
  index: number
  family: string
  familyZh: string
  full: string
  fullZh: string
  psName: string
  cjk: boolean
  outline: "truetype" | "cff"
  bold: boolean
  italic: boolean
  size: number
}

export interface CharStyle {
  font: string // PDF 中的字体名（去掉子集前缀）
  size: number
  color: RGB
  bold: boolean
  italic: boolean
  serif: boolean
  /** 轻微加粗：文字描边线宽 / 字号（比伪粗体细，转成可编辑文字时用来贴近扫描件的笔画粗细） */
  stroke?: number
  /** 横向缩放（PDF 的 Tz，比如联合发文红头的长体字）；没有时为 1 */
  hscale?: number
}

export interface PChar {
  c: string
  style: number
  bbox: Rect4
  ox: number
  oy: number
  /** 字体里登记的字宽比实际间距大时，登记的右边界（bbox 已收到下一个字之前） */
  wide?: number
}

export interface PLine {
  chars: PChar[]
  bbox: Rect4
  baseline: number
  size: number
  /** OCR 文字层的行（位置是估计的，有几磅误差） */
  ocr?: boolean
}

export type Align = "left" | "justify" | "center" | "right"

export interface Paragraph {
  id: number
  lines: PLine[]
  bbox: Rect4
  text: string
  /** [...text] 中每个字符（码点）对应的样式索引 */
  textStyles: number[]
  align: Align
  left: number
  right: number
  firstIndent: number
  pitch: number // 行距（基线间距）
  size: number // 主要字号
  cell: boolean // 是否位于表格单元格内（左右都有框线）
  frame?: boolean // cell 为 true 但其实是整页边框、大文本框（上下框线隔得很远）：编辑时按普通段落处理
  autospace: number // 原文中文与英文 / 数字之间额外的间距（磅），没有则为 0
}

export interface PageParagraphs {
  styles: CharStyle[]
  paragraphs: Paragraph[]
  /** 线条、色块、图片的范围（移动后续内容时不能越过它们） */
  obstacles: Rect4[]
}

export interface EditReport {
  /** 是否已写入。"check" 模式下本页放不下时为 false，需要用户选择处理方式 */
  applied: boolean
  /** 放不下时，超出本页可用空间的行数 */
  extraLines: number
  /** 放不下时，能放下的最大缩小比例；null 表示缩到下限也放不下 */
  compressScale: number | null
  /** 实际使用的压缩比例（1 表示没压缩） */
  compressed: number
  lines: number
  overflow: boolean // 排版后超出原段落区域，且没能移动下方内容
  shrink: number // 表格单元格放不下时的缩小比例（1 表示没缩小）
  moved: number // 随之移动的下方段落数
  movedBy: number // 移动距离（正数向下）
  shiftBlocked: string // 下方内容需要移动但没能移动的原因
  fonts: { style: CharStyle; face: string; fallbackChars: string; substituted: boolean }[]
  synthBold: boolean
  /** 所有可用 TrueType 字体里都没有、因此被省略的字符 */
  missingChars: string
}

/** 逐字样式覆盖：没给的项沿用原样式 */
export interface StyleSpec {
  face?: string // 系统字体 id（FontFace.id）
  size?: number
  color?: RGB
  bold?: boolean
  stroke?: number
}

/** 带样式的字符：s 是页面样式表里的原样式序号（新加的字没有），ov 是覆盖 */
export interface RichChar {
  c: string
  s?: number
  ov?: StyleSpec
}

/** 新增文本块的位置：左上角和宽度（页面坐标） */
export interface NewBlock {
  x: number
  y: number
  w: number
  pitch?: number // 行距（基线间距），默认字号的 1.5 倍
  indent?: number // 首行缩进
}
