// 页面上的链接：读取（点击跳转用）、修改正文时保住链接并跟着文字移动。
import * as mupdf from "mupdf"
import type { Paragraph, Rect4 } from "./types.ts"

export interface LinkView {
  rect: Rect4
  /** 文档内跳转的目标页（从 0 开始）；外部链接为 -1 */
  page: number
  /** 目标在页面上的高度（页面坐标，y 向下）；没有指定时为 null */
  y: number | null
  /** 外部链接的地址；文档内跳转、找不到目标时为空 */
  uri: string
}

export function transformRect(r: Rect4 | number[], m: mupdf.Matrix): Rect4 {
  const pts = [
    [r[0], r[1]],
    [r[2], r[1]],
    [r[0], r[3]],
    [r[2], r[3]],
  ].map(([x, y]) => [x * m[0] + y * m[2] + m[4], x * m[1] + y * m[3] + m[5]])
  const xs = pts.map((p) => p[0])
  const ys = pts.map((p) => p[1])
  return [Math.min(...xs), Math.min(...ys), Math.max(...xs), Math.max(...ys)]
}

const isLink = (a: mupdf.PDFObject) => {
  if (!a.isDictionary()) return false
  const s = a.get("Subtype")
  return s.isName() && s.asName() === "Link"
}

/** 跳转目标的查找：名称 → 目标数组，页面对象 → 页序号 */
export class DestResolver {
  private doc: mupdf.PDFDocument
  private named: Map<string, mupdf.PDFObject> | null = null
  private index: Map<number, number> | null = null

  constructor(doc: mupdf.PDFDocument) {
    this.doc = doc
  }

  private names() {
    if (this.named) return this.named
    const out = (this.named = new Map<string, mupdf.PDFObject>())
    const root = this.doc.getTrailer().get("Root")
    if (!root.isDictionary()) return out
    const old = root.get("Dests")
    if (old.isDictionary()) old.forEach((v, k) => out.set(String(k), v))
    const seen = new Set<number>()
    const walk = (n: mupdf.PDFObject, depth: number) => {
      if (!n.isDictionary() || depth > 32) return
      if (n.isIndirect()) {
        if (seen.has(n.asIndirect())) return
        seen.add(n.asIndirect())
      }
      const list = n.get("Names")
      if (list.isArray()) for (let i = 0; i + 1 < list.length; i += 2) if (list.get(i).isString()) out.set(list.get(i).asString(), list.get(i + 1))
      const kids = n.get("Kids")
      if (kids.isArray()) for (let i = 0; i < kids.length; i++) walk(kids.get(i), depth + 1)
    }
    const names = root.get("Names")
    if (names.isDictionary()) walk(names.get("Dests"), 0)
    return out
  }

  /** 目标（数组、名称、{D: …}）→ 页序号和目标数组；找不到返回 null */
  resolve(d: mupdf.PDFObject): { page: number; dest: mupdf.PDFObject } | null {
    for (let k = 0; k < 4 && !d.isNull(); k++) {
      if (d.isArray()) break
      if (d.isDictionary()) d = d.get("D")
      else if (d.isName()) d = this.names().get(d.asName()) ?? mupdf.PDFObject.Null
      else if (d.isString()) d = this.names().get(d.asString()) ?? mupdf.PDFObject.Null
      else return null
    }
    if (!d.isArray() || !d.length) return null
    const p = d.get(0)
    if (p.isNumber()) {
      const n = p.asNumber()
      return n >= 0 && n < this.doc.countPages() ? { page: n, dest: d } : null
    }
    if (!p.isIndirect()) return null
    if (!this.index) {
      this.index = new Map()
      for (let i = 0, n = this.doc.countPages(); i < n; i++) this.index.set(this.doc.findPage(i).asIndirect(), i)
    }
    const page = this.index.get(p.asIndirect())
    return page === undefined ? null : { page, dest: d }
  }

  /** 链接批注（或书签、按钮）指向的文档内位置；不是文档内跳转时返回 undefined，找不到目标返回 null */
  target(a: mupdf.PDFObject): { page: number; dest: mupdf.PDFObject } | null | undefined {
    const dest = a.get("Dest")
    if (!dest.isNull()) return this.resolve(dest)
    const act = a.get("A")
    if (!act.isDictionary()) return undefined
    const s = act.get("S")
    return s.isName() && s.asName() === "GoTo" ? this.resolve(act.get("D")) : undefined
  }
}

/** 目标数组里的高度换算成目标页的页面坐标 */
function destY(doc: mupdf.PDFDocument, page: number, dest: mupdf.PDFObject): number | null {
  const type = dest.length > 1 && dest.get(1).isName() ? dest.get(1).asName() : ""
  const at = { XYZ: [2, 3], FitH: [-1, 2], FitBH: [-1, 2], FitR: [2, 5] }[type]
  if (!at) return null
  const num = (i: number) => (i > 0 && i < dest.length && dest.get(i).isNumber() ? dest.get(i).asNumber() : null)
  const y = num(at[1])
  if (y === null) return null
  const p = doc.loadPage(page)
  try {
    const m = p.getTransform()
    return (num(at[0]) ?? 0) * m[1] + y * m[3] + m[5]
  } finally {
    p.destroy()
  }
}

/** 一页上能点的链接 */
export function pageLinks(doc: mupdf.PDFDocument, i: number): LinkView[] {
  const page = doc.loadPage(i)
  const out: LinkView[] = []
  const dests = new DestResolver(doc)
  const annots = page.getObject().get("Annots")
  const m = page.getTransform()
  if (annots.isArray())
    for (let k = 0; k < annots.length; k++) {
      try {
        const a = annots.get(k)
        const r = isLink(a) ? a.get("Rect") : null
        const flags = r && a.get("F").isNumber() ? a.get("F").asNumber() : 0
        if (!r?.isArray() || r.length < 4 || flags & 2) continue
        const rect = transformRect([0, 1, 2, 3].map((j) => r.get(j).asNumber()), m)
        const t = dests.target(a)
        if (t !== undefined) {
          out.push(t ? { rect, page: t.page, y: destY(doc, t.page, t.dest), uri: "" } : { rect, page: -1, y: null, uri: "" })
          continue
        }
        const act = a.get("A")
        const s = act.isDictionary() && act.get("S").isName() ? act.get("S").asName() : ""
        if (s === "URI" && act.get("URI").isString()) out.push({ rect, page: -1, y: null, uri: act.get("URI").asString().trim() })
        else if (s === "GoToR" || s === "Launch") {
          let f = act.get("F")
          if (f.isDictionary()) f = f.get("UF").isString() ? f.get("UF") : f.get("F")
          out.push({ rect, page: -1, y: null, uri: "file:" + (f.isString() ? f.asString() : "") })
        }
      } catch {
        // 损坏的链接跳过，不影响其他的
      }
    }
  return out
}

/** 页面上的链接对象（间接对象） */
export function linkObjects(page: mupdf.PDFPage): mupdf.PDFObject[] {
  const annots = page.getObject().get("Annots")
  const out: mupdf.PDFObject[] = []
  if (annots.isArray()) for (let i = 0; i < annots.length; i++) if (isLink(annots.get(i)) && annots.get(i).isIndirect()) out.push(annots.get(i))
  return out
}

/** 清空一个字典（里面引用的对象没有别处使用时，保存时会被清理掉） */
export function clearDict(d: mupdf.PDFObject) {
  const keys: (string | number)[] = []
  d.forEach((_v, k) => keys.push(k))
  for (const k of keys) d.delete(k)
}

/** 暂时从页面上取下来的链接；pieces 为新位置（不设就不动，空数组表示删掉） */
export interface HeldLink {
  obj: mupdf.PDFObject
  rect: Rect4
  pieces?: Rect4[]
}

/**
 * 运行 fn 期间把链接从页面上取下来，之后放回原来的次序。
 * MuPDF 的 redaction 会连带删掉碰到的所有链接，而这里改文字、移图片用 redaction 只是为了去掉旧内容，链接要保留。
 * （用户的「涂黑」不用它：涂掉的地方链接也要一起删掉。）
 */
export function holdLinks<T>(doc: mupdf.PDFDocument, page: mupdf.PDFPage, fn: (links: HeldLink[]) => T): T {
  const obj = page.getObject()
  const annots = obj.get("Annots")
  const all: mupdf.PDFObject[] = []
  if (annots.isArray()) for (let i = 0; i < annots.length; i++) all.push(annots.get(i))
  const m = page.getTransform()
  const held = new Map<number, HeldLink>()
  all.forEach((a, i) => {
    const r = isLink(a) ? a.get("Rect") : null
    if (r?.isArray() && r.length >= 4) held.set(i, { obj: a, rect: transformRect([0, 1, 2, 3].map((j) => r.get(j).asNumber()), m) })
  })
  if (!held.size) return fn([])
  const rest = doc.newArray()
  all.forEach((a, i) => held.has(i) || rest.push(a))
  obj.put("Annots", rest)
  const result = fn([...held.values()])

  const left: mupdf.PDFObject[] = []
  const now = obj.get("Annots")
  if (now.isArray()) for (let i = 0; i < now.length; i++) left.push(now.get(i))
  const same = (a: mupdf.PDFObject, b: mupdf.PDFObject) => a.isIndirect() && b.isIndirect() && a.asIndirect() === b.asIndirect()
  const back = doc.newArray()
  const inv = mupdf.Matrix.invert(m)
  all.forEach((a, i) => {
    const h = held.get(i)
    if (!h) {
      const k = left.findIndex((x) => same(x, a))
      if (k >= 0) back.push(left.splice(k, 1)[0])
      else if (!a.isIndirect()) back.push(a)
      return
    }
    if (!h.pieces) return void back.push(a)
    h.pieces.forEach((r, k) => {
      let o = a
      if (k > 0) {
        // 一个链接折成几行：每行一个，其余属性照抄
        const d = doc.newDictionary()
        a.forEach((v, key) => ["NM", "StructParent"].includes(String(key)) || d.put(key, v))
        o = doc.addObject(d)
      }
      const rect = doc.newArray()
      for (const v of transformRect(r, inv)) rect.push(Math.round(v * 1000) / 1000)
      o.put("Rect", rect)
      o.delete("QuadPoints")
      back.push(o)
    })
  })
  for (const a of left) if (a.isIndirect()) back.push(a)
  obj.put("Annots", back)
  return result
}

/** 写回后每个字的位置：n 为新文字里第几个非空白字 */
export interface PlacedGlyph {
  n: number
  line: number
  x0: number
  x1: number
  baseline: number
  size: number
}

/** 新旧文字逐字对应（最长公共子序列）：返回旧文字每个字在新文字里的位置，没有对应的为 -1 */
export function matchChars(a: string[], b: string[]): number[] {
  const out = new Array<number>(a.length).fill(-1)
  let pre = 0
  while (pre < a.length && pre < b.length && a[pre] === b[pre]) out[pre] = pre++
  let suf = 0
  while (suf < a.length - pre && suf < b.length - pre && a[a.length - 1 - suf] === b[b.length - 1 - suf]) {
    out[a.length - 1 - suf] = b.length - 1 - suf
    suf++
  }
  const n = a.length - pre - suf
  const m = b.length - pre - suf
  if (!n || !m || n * m > 4e6) return out // 改动太大时只看前后没变的部分
  const w = m + 1
  const t = new Uint16Array((n + 1) * w)
  for (let i = n - 1; i >= 0; i--)
    for (let j = m - 1; j >= 0; j--) t[i * w + j] = a[pre + i] === b[pre + j] ? t[(i + 1) * w + j + 1] + 1 : Math.max(t[(i + 1) * w + j], t[i * w + j + 1])
  for (let i = 0, j = 0; i < n && j < m; ) {
    if (a[pre + i] === b[pre + j]) out[pre + i++] = pre + j++
    else if (t[(i + 1) * w + j] >= t[i * w + j + 1]) i++
    else j++
  }
  return out
}

const area = (r: Rect4) => Math.max(0, r[2] - r[0]) * Math.max(0, r[3] - r[1])
/** a 和 b 重叠部分的面积 */
export const overlap = (a: Rect4, b: Rect4) => area([Math.max(a[0], b[0]), Math.max(a[1], b[1]), Math.min(a[2], b[2]), Math.min(a[3], b[3])])

/**
 * 段落改完后，链接跟着它原来盖住的那些字走：
 * 折成几行就分成几段；盖住的字全删了，链接也删掉；随段落下移的内容（moved）上的链接一起移动。
 */
export function followText(links: HeldLink[], para: Paragraph, next: string[], placed: PlacedGlyph[], moved: { region: Rect4; delta: number } | null) {
  const old = para.lines.flatMap((l, li) => l.chars.filter((c) => !/\s/.test(c.c)).map((c) => ({ ...c, li, baseline: l.baseline, size: l.size })))
  const near: Rect4 = [para.bbox[0] - 3, para.bbox[1] - 3, para.bbox[2] + 3, para.bbox[3] + 3]
  // 盖住本段文字的链接：[链接, 第一个字, 最后一个字]
  const mine: { h: HeldLink; a: number; b: number; key: string }[] = []
  for (const h of links) {
    const r = h.rect
    const inside = (x: number, y: number) => x >= r[0] && x <= r[2] && y >= r[1] && y <= r[3]
    const idx: number[] = []
    // 比段落大得多的链接（盖住整页、整张图）不是这几个字的链接，不动
    if (overlap(r, near) >= area(r) * 0.6) old.forEach((c, i) => inside((c.bbox[0] + c.bbox[2]) / 2, (c.bbox[1] + c.bbox[3]) / 2) && idx.push(i))
    if (idx.length) mine.push({ h, a: idx[0], b: idx[idx.length - 1], key: `${h.obj.get("A")}|${h.obj.get("Dest")}` })
    else if (moved) {
      const [x0, y0, x1, y1] = moved.region
      const cx = (r[0] + r[2]) / 2
      const cy = (r[1] + r[3]) / 2
      if (cx >= x0 && cx <= x1 && cy >= y0 && cy <= y1) h.pieces = [[r[0], r[1] + moved.delta, r[2], r[3] + moved.delta]]
    }
  }
  if (!mine.length) return
  // 折成几行的链接（目标相同、文字相连）当作一个处理
  mine.sort((p, q) => p.a - q.a)
  const groups: typeof mine = []
  for (const l of mine) {
    const last = groups[groups.length - 1]
    if (last && last.key === l.key && l.a <= last.b + 1) {
      last.b = Math.max(last.b, l.b)
      l.h.pieces = []
    } else groups.push(l)
  }
  const match = matchChars(
    old.map((c) => c.c),
    next,
  )
  for (const { h, a, b } of groups) {
    const r = h.rect
    let from = match[a]
    let to = match[b]
    // 链接里的字有改动：夹在前后没变的字中间的，都算链接的
    if (match.slice(a, b + 1).some((v) => v < 0)) {
      let k = a - 1
      while (k >= 0 && match[k] < 0) k--
      from = (k >= 0 ? match[k] : -1) + 1
      k = b + 1
      while (k < match.length && match[k] < 0) k++
      to = (k < match.length ? match[k] : next.length) - 1
    }
    const glyphs = placed.filter((g) => g.n >= from && g.n <= to)
    // 原来只有一行时，保持链接框相对文字的上下、左右余量
    const one = old[a].li === old[b].li && r[3] - r[1] <= old[a].size * 2.5
    const up = one ? old[a].baseline - r[1] : 0
    const down = one ? r[3] - old[a].baseline : 0
    const pad = (v: number) => Math.min(10, Math.max(-3, v))
    const padL = one ? pad(old[a].bbox[0] - r[0]) : 0
    const padR = one ? pad(r[2] - old[b].bbox[2]) : 0
    h.pieces = [...new Set(glyphs.map((g) => g.line))].map((line) => {
      const gs = glyphs.filter((g) => g.line === line)
      const size = Math.max(...gs.map((g) => g.size))
      const y = gs[0].baseline
      return [Math.min(...gs.map((g) => g.x0)) - padL, y - (one ? up : size * 0.92), Math.max(...gs.map((g) => g.x1)) + padR, y + (one ? down : size * 0.25)] as Rect4
    })
  }
}
