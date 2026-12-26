// 页面内容流的读取和改写前的准备
import type * as mupdf from "mupdf"

type Obj = mupdf.PDFObject

/** OCR 文字层内容流上的标记 */
export const OCR_MARK = "PDFToolOCR"

/** 依次取出页面的内容流 */
export function contentStreams(pageObj: Obj): Obj[] {
  const c = pageObj.get("Contents")
  const out: Obj[] = []
  if (c.isArray()) c.forEach((v) => v.isStream() && out.push(v))
  else if (c.isStream()) out.push(c)
  return out
}

/**
 * 流的原始字节（复制出来的一份）。
 * 不能用 Buffer.asString()：它按 UTF-8 解码、遇到 0 就截断，而内容流里的文字编码是任意字节
 */
export function streamBytes(s: Obj): Uint8Array {
  const buf = s.readStream()
  try {
    return buf.asUint8Array().slice()
  } finally {
    buf.destroy()
  }
}

export function joinBytes(parts: Uint8Array[]): Uint8Array {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length + 1, 0))
  let at = 0
  for (const p of parts) {
    out.set(p, at)
    at += p.length
    out[at++] = 10
  }
  return out
}

const latin1 = new TextDecoder("latin1")
/** 有没有「填充 + 描边」「只描边」的文字（伪粗体） */
const STROKED_TEXT = /[1256]\s+Tr\b/

const isSpace = (b: number) => b === 32 || b === 10 || b === 13 || b === 9 || b === 12 || b === 0
const isDelim = (b: number) => b === 40 || b === 41 || b === 60 || b === 62 || b === 91 || b === 93 || b === 123 || b === 125 || b === 47 || b === 37

/** 把内容流里的「x w」换成「/名字 gs」；没有可换的返回 null */
export function widthsToGs(src: Uint8Array, nameFor: (width: number) => string): Uint8Array | null {
  const n = src.length
  const parts: Uint8Array[] = []
  const enc = new TextEncoder()
  let from = 0 // 还没输出的部分从哪里开始
  let numAt = -1 // 上一个记号是数字时，它的位置
  let num = 0
  let i = 0
  while (i < n) {
    const b = src[i]
    if (isSpace(b)) i++
    else if (b === 37) {
      while (i < n && src[i] !== 10 && src[i] !== 13) i++ // 注释
    } else if (b === 40) {
      // 字符串：括号可以嵌套，反斜杠转义
      let depth = 0
      do {
        if (src[i] === 92) i++
        else if (src[i] === 40) depth++
        else if (src[i] === 41) depth--
        i++
      } while (i < n && depth > 0)
      numAt = -1
    } else if (b === 60 && src[i + 1] !== 60) {
      while (i < n && src[i] !== 62) i++ // 十六进制字符串
      i++
      numAt = -1
    } else if (isDelim(b)) {
      i++
      if (b === 47) while (i < n && !isSpace(src[i]) && !isDelim(src[i])) i++
      numAt = -1
    } else {
      const s = i
      while (i < n && !isSpace(src[i]) && !isDelim(src[i])) i++
      const len = i - s
      if (len === 1 && b === 119 && numAt >= 0) {
        parts.push(src.subarray(from, numAt), enc.encode(`/${nameFor(num)} gs`))
        from = i
        numAt = -1
      } else if (len === 2 && b === 73 && src[s + 1] === 68) {
        // 内嵌图片的数据：找前后都是空白的 EI
        i++
        while (i < n && !(src[i] === 69 && src[i + 1] === 73 && isSpace(src[i - 1]) && (i + 2 >= n || isSpace(src[i + 2])))) i++
        i += 2
        numAt = -1
      } else if (b === 43 || b === 45 || b === 46 || (b >= 48 && b <= 57)) {
        const v = Number(latin1.decode(src.subarray(s, i)))
        numAt = Number.isFinite(v) ? s : -1
        num = v
      } else numAt = -1
    }
  }
  if (!parts.length) return null
  parts.push(src.subarray(from))
  const out = new Uint8Array(parts.reduce((t, p) => t + p.length, 0))
  let at = 0
  for (const p of parts) {
    out.set(p, at)
    at += p.length
  }
  return out
}

/**
 * MuPDF 改写页面内容（涂黑、删文字都要用）时，文字描边的线宽会丢掉，变成默认的 1：
 * 用「填充 + 细描边」做的伪粗体会变得很粗，而且是整页都变。
 * 改写前把线宽指令换成图形状态（ExtGState 的 LW），这种写法会原样保留。
 * keep：这些内容流不动（OCR 文字层）。
 */
export function keepStrokeWidths(doc: mupdf.PDFDocument, pageObj: Obj, keep: (s: Obj) => boolean) {
  type Unit = { stream: Obj; bytes: Uint8Array; res: Obj; page: boolean }
  const units: Unit[] = []
  const seen = new Set<number>()
  const forms = (res: Obj, depth: number) => {
    const xo = res.isDictionary() ? res.get("XObject") : res
    if (!xo.isDictionary() || depth > 24) return
    xo.forEach((v) => {
      if (!v.isIndirect() || seen.has(v.asIndirect()) || !v.isStream()) return
      seen.add(v.asIndirect())
      const sub = v.get("Subtype")
      const own = v.get("Resources")
      // 没有自己的资源字典的图形用的是外层的，不好加，跳过
      if (!sub.isName() || sub.asName() !== "Form" || !own.isDictionary()) return
      units.push({ stream: v, bytes: streamBytes(v), res: own, page: false })
      forms(own, depth + 1)
    })
  }
  for (const s of contentStreams(pageObj)) if (!keep(s)) units.push({ stream: s, bytes: streamBytes(s), res: pageObj, page: true })
  forms(pageObj.getInheritable("Resources"), 1)
  if (!units.some((u) => STROKED_TEXT.test(latin1.decode(u.bytes)))) return

  const nameIn = (res: () => Obj) => (width: number) => {
    const name = "PTW" + String(width).replace(/[^0-9]/g, "_")
    const r = res()
    let gs = r.get("ExtGState")
    if (!gs.isDictionary()) {
      gs = doc.newDictionary()
      r.put("ExtGState", gs)
    }
    if (gs.get(name).isNull()) gs.put(name, doc.addObject({ Type: "ExtGState", LW: width }))
    return name
  }
  const swapped = new Map<number, Obj>()
  for (const u of units) {
    const out = widthsToGs(u.bytes, nameIn(u.page ? () => ownResources(doc, pageObj) : () => u.res))
    if (!out) continue
    // 页面的内容流可能几页共用，另存一份；图形的资源字典是自己的，直接改
    if (u.page) swapped.set(u.stream.asIndirect(), doc.addStream(out, {}))
    else u.stream.writeStream(out)
  }
  if (!swapped.size) return
  const arr = doc.newArray()
  for (const s of contentStreams(pageObj)) arr.push(swapped.get(s.asIndirect()) ?? s)
  pageObj.put("Contents", arr)
}

/** 页面自己的资源字典（继承来的先复制一份，免得改到别的页） */
export function ownResources(doc: mupdf.PDFDocument, pageObj: Obj): Obj {
  let res = pageObj.get("Resources")
  if (res.isNull()) {
    const inherited = pageObj.getInheritable("Resources")
    res = doc.newDictionary()
    if (!inherited.isNull()) inherited.forEach((v, k) => res.put(k, v))
    pageObj.put("Resources", res)
  }
  return res
}

// ---------- 内容流的解析：清理、合并 ----------

/** 一条指令：bytes 是包括操作数的原文；names 是操作数里的名字（相对 bytes 的位置） */
interface Op {
  op: string
  bytes: Uint8Array
  names: { at: number; end: number; name: string }[]
  nums: number[]
}
/** q…Q。标记（BDC…EMC）可以和它交叉，不当作层次 */
interface Block {
  kids: Node[]
}
type Node = Op | Block
const isBlock = (n: Node): n is Block => "kids" in n

/** 逐条读出指令；遇到读不懂的内容返回 false 作为最后一项 */
function* readOps(src: Uint8Array): Generator<Op | false> {
  const n = src.length
  let i = 0
  let from = -1 // 这条指令（连同操作数）从哪里开始
  let names: Op["names"] = []
  let nums: number[] = []
  let deep = 0 // 在数组、字典里面
  while (i < n) {
    const b = src[i]
    if (isSpace(b)) {
      i++
      continue
    }
    if (b === 37) {
      while (i < n && src[i] !== 10 && src[i] !== 13) i++
      continue
    }
    if (from < 0) from = i
    if (b === 40) {
      let depth = 0
      do {
        if (src[i] === 92) i++
        else if (src[i] === 40) depth++
        else if (src[i] === 41) depth--
        i++
      } while (i < n && depth > 0)
    } else if (b === 60 && src[i + 1] !== 60) {
      while (i < n && src[i] !== 62) i++
      i++
    } else if (b === 60 || b === 62) {
      deep += b === 60 ? 1 : -1
      i += 2
    } else if (b === 91 || b === 93) {
      deep += b === 91 ? 1 : -1
      i++
    } else if (b === 47) {
      const s = i++
      while (i < n && !isSpace(src[i]) && !isDelim(src[i])) i++
      if (!deep) names.push({ at: s - from, end: i - from, name: latin1.decode(src.subarray(s + 1, i)).replace(/#([0-9a-fA-F]{2})/g, (_, h) => String.fromCharCode(parseInt(h, 16))) })
    } else if (isDelim(b)) {
      yield false
      return
    } else {
      const s = i
      while (i < n && !isSpace(src[i]) && !isDelim(src[i])) i++
      if (deep) continue
      const t = latin1.decode(src.subarray(s, i))
      if (/^[-+.\d]/.test(t)) {
        nums.push(Number(t))
        continue
      }
      if (t === "true" || t === "false" || t === "null") continue
      if (t === "ID") {
        i++
        while (i < n && !(src[i] === 69 && src[i + 1] === 73 && isSpace(src[i - 1]) && (i + 2 >= n || isSpace(src[i + 2])))) i++
        i += 2
        yield { op: "EI", bytes: src.subarray(from, i), names: [], nums: [] }
      } else if (t === "BI") {
        continue // 连同后面的参数、数据算一条
      } else yield { op: t, bytes: src.subarray(from, i), names, nums }
      from = -1
      names = []
      nums = []
    }
  }
}

const PAINT = new Set(["S", "s", "f", "F", "f*", "B", "B*", "b", "b*", "sh", "Tj", "TJ", "'", '"', "EI", "Do"])

/** 图形（Form）里有没有画东西；res 是它外层的资源（自己没有时用） */
function paints(form: Obj, res: Obj, depth = 0): boolean {
  if (depth > 24) return true
  const own = form.get("Resources")
  const r = own.isDictionary() ? own : res
  for (const o of readOps(streamBytes(form))) {
    if (o === false) return true
    if (o.op === "Do") {
      const x = lookup(r, "XObject", o.names[0]?.name)
      if (!isForm(x) || paints(x!, r, depth + 1)) return true
    } else if (PAINT.has(o.op)) return true
  }
  return false
}

const isForm = (x: Obj | null) => !!x && x.isStream() && x.get("Subtype").isName() && x.get("Subtype").asName() === "Form"

function lookup(res: Obj, kind: string, name: string | undefined): Obj | null {
  if (!name || !res.isDictionary()) return null
  const d = res.get(kind)
  if (!d.isDictionary()) return null
  const v = d.get(name)
  return v.isNull() ? null : v
}

/** 解析成树；q/Q 不配对、有读不懂的内容时返回 null */
function parse(src: Uint8Array): Node[] | null {
  const root: Node[] = []
  const stack: Node[][] = []
  let kids = root
  for (const o of readOps(src)) {
    if (o === false) return null
    if (o.op === "q") {
      const b: Block = { kids: [] }
      kids.push(b)
      stack.push(kids)
      kids = b.kids
      if (stack.length > 500) return null
    } else if (o.op === "Q") {
      const up = stack.pop()
      if (!up) return null
      kids = up
    } else kids.push(o)
  }
  return stack.length ? null : root
}

const isOpen = (n: Node) => !isBlock(n) && (n.op === "BDC" || n.op === "BMC")
const isClose = (n: Node) => !isBlock(n) && n.op === "EMC"

const num = (v: number) => (Math.abs(v) < 1e-6 ? "0" : v.toFixed(5).replace(/\.?0+$/, ""))

const draws = (ks: Node[]): boolean => ks.some((k) => (isBlock(k) ? draws(k.kids) : PAINT.has(k.op)))

/** 去掉什么都不画的部分，合并多余的层次 */
function prune(nodes: Node[], blankForm: (name: string) => boolean): Node[] {
  const out: Node[] = []
  const add = (n: Node) => {
    const prev = out[out.length - 1]
    if (prev && isClose(n) && isOpen(prev)) out.pop() // 空的标记
    else if (prev && !isBlock(n) && !isBlock(prev) && n.op === "cm" && prev.op === "cm" && n.nums.length === 6 && prev.nums.length === 6) {
      // 连着的两次坐标变换合成一次
      const [p, q] = [n.nums, prev.nums]
      const m = [p[0] * q[0] + p[1] * q[2], p[0] * q[1] + p[1] * q[3], p[2] * q[0] + p[3] * q[2], p[2] * q[1] + p[3] * q[3], p[4] * q[0] + p[5] * q[2] + q[4], p[4] * q[1] + p[5] * q[3] + q[5]]
      out[out.length - 1] = { op: "cm", bytes: new TextEncoder().encode(m.map(num).join(" ") + " cm"), names: [], nums: m }
    } else out.push(n)
  }
  for (const n of nodes) {
    if (!isBlock(n)) {
      if (!(n.op === "Do" && n.names[0] && blankForm(n.names[0].name))) add(n)
      continue
    }
    let kids = prune(n.kids, blankForm)
    if (!draws(kids)) {
      // 整个去掉；里面和外面交叉的标记要留下
      for (const k of kids) if (isOpen(k) || isClose(k)) add(k)
      continue
    }
    // 最后一项又是 q…Q：里外都到此为止，不用多套一层
    let last = kids[kids.length - 1]
    if (isBlock(last)) {
      while (isBlock(last)) {
        kids = [...kids.slice(0, -1), ...last.kids]
        last = kids[kids.length - 1]
      }
      kids = prune(kids, blankForm)
    }
    add({ kids })
  }
  return out
}

function serialize(nodes: Node[]): Uint8Array {
  const parts: Uint8Array[] = []
  const enc = new TextEncoder()
  const [q, Q] = [enc.encode("q"), enc.encode("Q")]
  const walk = (ns: Node[]) => {
    for (const n of ns) {
      if (isBlock(n)) {
        parts.push(q)
        walk(n.kids)
        parts.push(Q)
      } else parts.push(n.bytes)
    }
  }
  walk(nodes)
  return joinBytes(parts)
}

/** 清理内容流：去掉删掉文字以后剩下的空壳（反复编辑同一页时会越积越多）。没法处理时原样返回 */
export function cleanContent(src: Uint8Array, res: Obj): Uint8Array {
  if (src.length > 4e6) return src
  const tree = parse(src)
  if (!tree) return src
  const known = new Map<string, boolean>()
  const blank = (name: string) => {
    let b = known.get(name)
    if (b === undefined) {
      const x = lookup(res, "XObject", name)
      known.set(name, (b = isForm(x) && !paints(x!, res)))
    }
    return b
  }
  return serialize(prune(tree, blank))
}

/** 指令里第几个名字指的是哪类资源 */
const REF: Record<string, [string, number]> = {
  Tf: ["Font", 0],
  gs: ["ExtGState", 0],
  Do: ["XObject", 0],
  cs: ["ColorSpace", 0],
  CS: ["ColorSpace", 0],
  scn: ["Pattern", 0],
  SCN: ["Pattern", 0],
  sh: ["Shading", 0],
  BDC: ["Properties", 1],
  DP: ["Properties", 1],
}

/**
 * 把另一段内容（用的是 from 里的资源）并到资源字典 to 名下：缺的资源加进去，重名但不同的改个名字。
 * 返回改好名字的内容；没法解析时返回 null。
 */
export function adoptContent(doc: mupdf.PDFDocument, src: Uint8Array, from: Obj, to: Obj): Uint8Array | null {
  const tree = parse(src)
  if (!tree) return null
  const names = new Map<string, string>() // 类别/旧名 → 新名
  const same = (a: Obj, b: Obj) => (a.isIndirect() && b.isIndirect() ? a.asIndirect() === b.asIndirect() : a.toString() === b.toString())
  const resolve = (kind: string, name: string) => {
    const key = kind + "/" + name
    const known = names.get(key)
    if (known !== undefined) return known
    let out = name
    const v = lookup(from, kind, name)
    if (v) {
      let d = to.get(kind)
      if (!d.isDictionary()) {
        d = doc.newDictionary()
        to.put(kind, d)
      }
      for (let i = 1; ; i++) {
        const cur = d.get(out)
        if (cur.isNull()) {
          d.put(out, v)
          break
        }
        if (same(cur, v)) break
        out = `${name.replace(/_m\d+$/, "")}_m${i}`
      }
    }
    names.set(key, out)
    return out
  }
  const rename = (o: Op): Op => {
    const ref = REF[o.op]
    const at = ref && o.names[ref[1]]
    if (!at) return o
    const name = resolve(ref[0], at.name)
    if (name === at.name) return o
    const enc = new TextEncoder().encode("/" + name)
    const bytes = new Uint8Array(o.bytes.length - (at.end - at.at) + enc.length)
    bytes.set(o.bytes.subarray(0, at.at))
    bytes.set(enc, at.at)
    bytes.set(o.bytes.subarray(at.end), at.at + enc.length)
    return { ...o, bytes }
  }
  const walk = (ns: Node[]): Node[] => ns.map((n) => (isBlock(n) ? { kids: walk(n.kids) } : rename(n)))
  return serialize(walk(tree))
}
