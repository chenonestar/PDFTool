// 段落排版：按宽度断行，处理中文避头尾和西文单词。纯函数，不依赖 mupdf。

/** 不能出现在行首的字符（标点、右括号等） */
export const NO_LINE_START = new Set([..."，。、；：？！）】》」』〕〉｝”’…—–·%‰℃,.;:?!)]}>"])
/** 不能出现在行尾的字符（左括号、左引号等） */
export const NO_LINE_END = new Set([..."（【《「『〔〈｛“‘([{<￥$"])

export interface LayoutChar {
  ch: string
  style: number
}

export interface PlacedChar extends LayoutChar {
  x: number // 相对行起点的偏移（未两端对齐前）
  w: number
}

export interface LayoutLine {
  chars: PlacedChar[]
  width: number // 去掉行尾空格后的宽度
  hard: boolean // 是否以段落结束 / 硬换行结束（两端对齐时不拉伸）
  indent: number // 该行起点相对段落左边界的缩进
  target?: number // 排成这么宽（没改动的行，保留原来的字距）
  squeezed?: boolean // 稍微超出可用宽度，两端对齐时把字距收紧（像 Word 那样压标点的空白多放一个字）
}

export type Measure = (ch: string, style: number) => number

/** 中英文之间的间隔占位符：只占宽度、不输出字符，行首行尾会被去掉 */
export const SPACER = "\uE000"
const isSpace = (c: string) => c === " " || c === "\u00a0" || c === "\u3000" || c === "\t" || c === SPACER
// 西文"单词"字符：连续时不在中间断行
const isWordChar = (c: string) => /[A-Za-z0-9À-ɏ'’\-_.,:;/%@#&+=*~^]/.test(c) && !NO_LINE_START.has(c) || /[A-Za-z0-9]/.test(c)

interface Unit {
  chars: LayoutChar[]
  width: number
  space: boolean
}

/** 字形在左半边的标点（后半个字是空的） */
const CLOSE_L = new Set([..."，。、）】》」』〕〉”’"])
/** 字形在右半边的标点（前半个字是空的） */
const OPEN_R = new Set([..."（【《「『〔〈“‘"])
const FULL_PUNCT = new Set([...CLOSE_L, ...OPEN_R, ..."；：？！"])

/**
 * 标点挤压：连着的两个全角标点（如"），""》（""。”"）中间空出一大块，压掉半个字。
 * 返回每个字实际占的宽度和字形的偏移（开括号压掉的是左边的空白，字形要往左挪）
 */
export function punctKern(chars: LayoutChar[], measure: Measure): Map<LayoutChar, { w: number; dx: number }> {
  const out = new Map<LayoutChar, { w: number; dx: number }>()
  for (let i = 0; i < chars.length; i++) {
    const c = chars[i].ch
    const w = measure(c, chars[i].style)
    if (CLOSE_L.has(c) && i + 1 < chars.length && FULL_PUNCT.has(chars[i + 1].ch)) out.set(chars[i], { w: w / 2, dx: 0 })
    else if (OPEN_R.has(c) && i > 0 && OPEN_R.has(chars[i - 1].ch)) out.set(chars[i], { w: w / 2, dx: -w / 2 })
  }
  return out
}

function toUnits(chars: LayoutChar[], measure: (c: LayoutChar) => number, breakBefore: Set<LayoutChar>): Unit[] {
  const units: Unit[] = []
  let word: Unit | null = null
  const flush = () => {
    if (word) units.push(word)
    word = null
  }
  for (const c of chars) {
    const w = measure(c)
    if (breakBefore.has(c)) flush() // 原来在这里断行（西文单词中间也可能）
    if (isSpace(c.ch)) {
      flush()
      units.push({ chars: [c], width: w, space: true })
    } else if (/[A-Za-z0-9]/.test(c.ch) || (word && isWordChar(c.ch))) {
      if (!word) word = { chars: [], width: 0, space: false }
      word.chars.push(c)
      word.width += w
    } else {
      flush()
      units.push({ chars: [c], width: w, space: false })
    }
  }
  flush()
  return units
}

/**
 * 断行。text 中的 "\n" 为硬换行。
 * @param width 段落可用宽度
 * @param firstIndent 第一行（以及每个硬换行后的第一行）相对左边界的缩进
 */
export function layoutParagraph(
  chars: LayoutChar[],
  measure0: Measure,
  width: number,
  firstIndent = 0,
  kern = false,
  squeeze = false,
  breakBefore: Set<LayoutChar> = new Set(),
  fit = 1,
  keepTail = false,
): LayoutLine[] {
  // fit > 1：替代字体比原来的宽，按放宽后的宽度断行，超出的部分收紧字距（不让原来一行的字折成两行）
  // breakBefore：沿用原来的断行（没改动的行在这些字前面换行）；某一行放不下（宽出 4% 以上）时不再沿用
  // keepTail：最后一行也没改动，同样沿用（放宽 4%，不让末尾一两个字单独折到下一行）
  let pendingBreaks = breakBefore.size
  // 标点挤压：按压过的宽度断行、排版
  const kerned = kern ? punctKern(chars, measure0) : new Map<LayoutChar, { w: number; dx: number }>()
  const dxOf = (c: LayoutChar) => kerned.get(c)?.dx ?? 0
  const width1 = (c: LayoutChar) => kerned.get(c)?.w ?? measure0(c.ch, c.style)
  const lines: LayoutLine[] = []
  // 按硬换行切段
  const segments: LayoutChar[][] = [[]]
  for (const c of chars) {
    if (c.ch === "\n") segments.push([])
    else if (c.ch !== "\r") segments[segments.length - 1].push(c)
  }
  for (const seg of segments) {
    let tail = keepTail && seg === segments[segments.length - 1]
    const units = toUnits(seg, width1, breakBefore)
    let cur: Unit[] = []
    let curW = 0
    let squeezed = false
    let indent = firstIndent
    // 能压掉的空白：全角标点的空白（Word 两端对齐时每个标点最多压五分之一个字左右）
    const slack = (u: Unit) => u.chars.reduce((t, c) => t + (FULL_PUNCT.has(c.ch) ? width1(c) * 0.2 : 0), 0)
    const avail = () => (width - indent) * fit
    const emit = (hard: boolean) => {
      // 去掉行首、行尾空格
      while (cur.length && cur[cur.length - 1].space) cur.pop()
      const placed: PlacedChar[] = []
      let x = 0
      for (const u of cur) {
        for (const c of u.chars) {
          const w = width1(c)
          placed.push({ ...c, x: x + dxOf(c), w })
          x += w
        }
      }
      // 比实际宽度宽（放宽断行、沿用原来的断行）的行收紧字距；只是行尾悬挂的标点超出时不收紧
      const lastC = placed[placed.length - 1]
      const room = width - indent + 0.01
      const hangOnly = !!lastC && NO_LINE_START.has(lastC.ch) && x - lastC.w <= room
      if (x > room && !hangOnly && fit > 1) squeezed = true
      lines.push({ chars: placed, width: x, hard, indent, ...(squeezed ? { squeezed } : {}) })
      cur = []
      curW = 0
      squeezed = false
      indent = 0
    }
    // 沿用原断行的一行比可用宽度宽：收紧字距（超出的只是行尾悬挂的标点时不收紧）
    const overKept = () => {
      const lu = cur[cur.length - 1]
      const hang = lu.chars.length === 1 && NO_LINE_START.has(lu.chars[0].ch) && curW - lu.width <= avail() + 0.01
      return curW > avail() + 0.01 && !hang
    }
    for (let i = 0; i < units.length; i++) {
      const u = units[i]
      if (u.space && cur.length === 0 && lines.length > 0 && !lines[lines.length - 1].hard) continue // 软换行后的行首空格
      if (pendingBreaks > 0 || tail) {
        // 沿用原来的断行
        if (breakBefore.has(u.chars[0])) {
          pendingBreaks--
          if (cur.length) {
            squeezed = overKept()
            emit(false)
          }
          if (pendingBreaks <= 0 && !tail) {
            i--
            continue
          }
        }
        if (cur.length === 0 || curW + u.width <= avail() * 1.04 + 0.01) {
          if (u.space && cur.length === 0) continue
          cur.push(u)
          curW += u.width
          continue
        }
        pendingBreaks = 0 // 放不下了：后面正常排
        tail = false
      }
      if (curW + u.width <= avail() + 0.01 || cur.length === 0) {
        if (cur.length === 0 && !u.space && u.width > avail() && u.chars.length > 1) {
          // 超长单词：按字符拆开
          const pieces = u.chars.map((c) => ({ chars: [c], width: width1(c), space: false }))
          units.splice(i, 1, ...pieces)
          i--
          continue
        }
        cur.push(u)
        curW += u.width
        continue
      }
      // 两端对齐：差一点放下时压一压标点的空白
      if (squeeze && !u.space && curW + u.width - avail() <= [...cur, u].reduce((t, x) => t + slack(x), 0)) {
        const next = units[i + 1]
        // 后面紧跟不能放行首的标点时不压（压了它也得跟着挤上来）
        if (!next || next.space || !NO_LINE_START.has(next.chars[0].ch)) {
          cur.push(u)
          curW += u.width
          squeezed = true
          continue
        }
      }
      if (u.space) {
        // 行尾空格不占宽度，直接换行
        emit(false)
        continue
      }
      // u 放不下，需要换行。处理避头尾：
      // 1) u 是不能出现在行首的标点：允许它悬挂在本行行尾（最多超出一个标点宽度）
      const first = u.chars[0].ch
      if (NO_LINE_START.has(first) && u.chars.length === 1) {
        cur.push(u)
        curW += u.width
        // 连着的几个（如「）。」「。”」）一起悬挂，不让后一个落到下一行行首
        while (i + 1 < units.length && units[i + 1].chars.length === 1 && !units[i + 1].space && NO_LINE_START.has(units[i + 1].chars[0].ch)) {
          cur.push(units[++i])
          curW += units[i].width
        }
        emit(false)
        continue
      }
      // 2) 本行末尾是不能出现在行尾的字符：把它一起挪到下一行
      const carry: Unit[] = []
      while (cur.length > 1) {
        const last = cur[cur.length - 1]
        const lc = last.chars[last.chars.length - 1].ch
        if (last.space || !NO_LINE_END.has(lc)) break
        carry.unshift(cur.pop()!)
      }
      emit(false)
      for (const c of carry) {
        cur.push(c)
        curW += c.width
      }
      i--
    }
    if (tail && cur.length) squeezed = overKept()
    // 段落结束：如果最后一行刚好因为悬挂标点已经输出，就不再多出一个空行
    if (cur.length || lines.length === 0 || lines[lines.length - 1].hard) emit(true)
    else lines[lines.length - 1].hard = true
  }
  return lines
}

/** 两端对齐时每个字符间隙需要增加的距离 */
export function justifySpacing(line: LayoutLine, width: number): number {
  const avail = width - line.indent
  if (line.squeezed && line.chars.length > 1) return (avail - line.width) / (line.chars.length - 1)
  if (line.hard || line.chars.length < 2 || line.width >= avail) return 0
  const extra = (avail - line.width) / (line.chars.length - 1)
  // 拉伸过大（例如只有几个字的行）时不拉伸
  const avgW = line.width / line.chars.length
  return extra > avgW * 1.5 ? 0 : extra
}
