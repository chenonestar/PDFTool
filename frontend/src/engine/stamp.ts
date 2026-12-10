// 水印、页码 / 页眉页脚：在页面内容的上方（或下方）追加一段内容流。
// 位置按页面的显示方向计算（考虑 /Rotate 和 CropBox），所以旋转过的页也是正的。
// 加的内容用 /Artifact 标记（PDF 规范里水印、页眉页脚的标记方式），复制文字、朗读时会被跳过。
import * as mupdf from "mupdf"
import { embedFont, noteGlyphs, type FontResolver } from "./fonts.ts"
import type { CharStyle } from "./types.ts"

export type RGB3 = [number, number, number]

export interface WatermarkSpec {
  type: "text" | "image"
  text: string
  fontId: string
  size: number // 字号（磅）
  color: RGB3 // 0–1
  imageWidth: number // 图片宽度占页面宽度的比例（0–1）
  opacity: number // 0–1
  angle: number // 逆时针角度
  tile: boolean // 平铺；否则放在页面中央
  behind: boolean // 放在原内容下方
}

export interface HeaderFooterSpec {
  slots: string[] // 6 个位置的文字：页眉左、中、右，页脚左、中、右；可含 {页码} {总页数} {文件名} {日期}
  fontId: string
  size: number
  color: RGB3
  marginV: number // 文字离纸的上 / 下边的距离（磅）
  marginH: number // 左 / 右对齐的文字离纸边的距离（磅）
  start: number // 第一页的页码
  total?: number // {总页数}；不给时为最后一页的页码
  fileName: string
  date: string
}

const f = (v: number) => (Math.abs(v) < 1e-6 ? "0" : v.toFixed(3).replace(/\.?0+$/, ""))

/** 一段文字的排版：主字体缺字时用后备字体 */
export class Shaper {
  readonly fonts: mupdf.Font[]
  constructor(fonts: mupdf.Font[]) {
    this.fonts = fonts
  }

  runs(text: string): { font: number; gids: number[]; chars: string[]; width: number }[] {
    const out: { font: number; gids: number[]; chars: string[]; width: number }[] = []
    for (const ch of text) {
      const cp = ch.codePointAt(0)!
      let fi = this.fonts.findIndex((ft) => ft.encodeCharacter(cp) !== 0)
      if (fi < 0) fi = 0
      const gid = this.fonts[fi].encodeCharacter(cp)
      const w = this.fonts[fi].advanceGlyph(gid)
      const last = out[out.length - 1]
      if (last && last.font === fi) {
        last.gids.push(gid)
        last.chars.push(ch)
        last.width += w
      } else out.push({ font: fi, gids: [gid], chars: [ch], width: w })
    }
    return out
  }

  width(text: string, size: number) {
    return this.runs(text).reduce((s, r) => s + r.width, 0) * size
  }
}

/** 载入写文字要用的字体（会用到的文字里缺的字，从后备字体里找） */
export async function makeShaper(resolver: FontResolver, fontId: string, texts: string[]): Promise<Shaper> {
  const face = resolver.byId(fontId)
  const style = { font: face?.family ?? "", serif: !face || !/hei|yahei|黑|sans/i.test(face.family + (face.familyZh ?? "")) } as CharStyle
  const chain = resolver.fallbackChain(style)
  const first = face ?? chain[0]
  if (!first) return new Shaper([new mupdf.Font("Helvetica")]) // 没有系统字体（不应该发生）
  const fonts = [await resolver.load(first)]
  const need = new Set<number>()
  for (const t of texts) for (const ch of t) need.add(ch.codePointAt(0)!)
  const missing = () => [...need].filter((cp) => cp > 32 && fonts.every((ft) => ft.encodeCharacter(cp) === 0))
  for (const fb of chain) {
    if (!missing().length) break
    if (fb.id === first.id) continue
    const ft = await resolver.load(fb)
    if (missing().some((cp) => ft.encodeCharacter(cp) !== 0)) fonts.push(ft)
  }
  return new Shaper(fonts)
}

/** 页面资源里加一个对象，返回不重名的名字 */
export function addResource(doc: mupdf.PDFDocument, pageObj: mupdf.PDFObject, kind: string, prefix: string, obj: mupdf.PDFObject): string {
  let res = pageObj.get("Resources")
  if (res.isNull()) {
    const inherited = pageObj.getInheritable("Resources")
    res = doc.newDictionary()
    if (!inherited.isNull()) inherited.forEach((v, k) => res.put(k, v))
    pageObj.put("Resources", res)
  }
  let dict = res.get(kind)
  if (dict.isNull()) {
    dict = doc.newDictionary()
    res.put(kind, dict)
  }
  // 多个页面常常共用同一个资源字典：已经放进去的同一个对象直接用原来的名字
  if (obj.isIndirect()) {
    let found = ""
    dict.forEach((v, k) => {
      if (!found && String(k).startsWith(prefix) && v.isIndirect() && v.asIndirect() === obj.asIndirect()) found = String(k)
    })
    if (found) return found
  }
  let i = 1
  while (!dict.get(prefix + i).isNull()) i++
  dict.put(prefix + i, obj)
  return prefix + i
}

/** 记下写进去的字形对应的字（写 ToUnicode，复制文字用） */
function noteText(doc: mupdf.PDFDocument, shaper: Shaper, refs: mupdf.PDFObject[], texts: string[]) {
  const pairs = refs.map(() => [] as [number, string][])
  for (const t of texts) for (const r of shaper.runs(t)) r.gids.forEach((g, i) => pairs[r.font].push([g, r.chars[i]]))
  refs.forEach((ref, i) => noteGlyphs(doc, ref, pairs[i]))
}

/** 把一段内容流加到页面内容的前面或后面；原内容包在 q/Q 里，图形状态互不影响 */
export function addContent(doc: mupdf.PDFDocument, pageObj: mupdf.PDFObject, content: string, behind: boolean) {
  const contents = pageObj.get("Contents")
  const old: mupdf.PDFObject[] = []
  if (contents.isArray()) contents.forEach((v) => old.push(v))
  else if (!contents.isNull()) old.push(contents)
  const arr = doc.newArray()
  const mine = doc.addStream(`q\n${content}Q\n`, {})
  if (behind) arr.push(mine)
  arr.push(doc.addStream("q\n", {}))
  for (const v of old) arr.push(v)
  arr.push(doc.addStream("\nQ\n", {}))
  if (!behind) arr.push(mine)
  pageObj.put("Contents", arr)
}

/** 文字在显示坐标里的绘制命令：(x, y) 是基线起点，angle 逆时针（度） */
function textOps(shaper: Shaper, fontNames: string[], text: string, size: number, x: number, y: number, angle: number, inv: mupdf.Matrix): string {
  const a = (angle * Math.PI) / 180
  const c = Math.cos(a)
  const s = Math.sin(a)
  // 显示坐标 y 向下：文字的 x 轴方向是 (cos, -sin)，向上方向是 (-sin, -cos)
  const m = mupdf.Matrix.concat([c, -s, -s, -c, x, y], inv)
  const out = [`BT ${m.map(f).join(" ")} Tm`]
  for (const r of shaper.runs(text)) out.push(`/${fontNames[r.font]} ${f(size)} Tf <${r.gids.map((g) => g.toString(16).padStart(4, "0")).join("")}> Tj`)
  out.push("ET")
  return out.join("\n") + "\n"
}

export interface WatermarkAssets {
  shaper?: Shaper
  image?: mupdf.Image
}

/** 载入水印需要的字体或图片（异步，在修改文档之前做） */
export async function prepareWatermark(spec: WatermarkSpec, resolver: FontResolver, image?: Uint8Array): Promise<WatermarkAssets> {
  if (spec.type === "image") {
    if (!image?.length) throw new Error("请选择水印图片")
    try {
      return { image: new mupdf.Image(image) }
    } catch {
      throw new Error("无法读取水印图片")
    }
  }
  if (!spec.text.trim()) throw new Error("请填写水印文字")
  return { shaper: await makeShaper(resolver, spec.fontId, [spec.text]) }
}

export function stampWatermark(doc: mupdf.PDFDocument, pages: number[], spec: WatermarkSpec, assets: WatermarkAssets) {
  const fontRefs = assets.shaper?.fonts.map((ft) => embedFont(doc, ft))
  if (assets.shaper && fontRefs) noteText(doc, assets.shaper, fontRefs, [spec.text])
  const imageRef = assets.image ? doc.addImage(assets.image) : null
  const gs = doc.addObject({ Type: "ExtGState", ca: spec.opacity, CA: spec.opacity })
  const a = (spec.angle * Math.PI) / 180
  const c = Math.cos(a)
  const s = Math.sin(a)
  for (const i of pages) {
    const page = doc.loadPage(i)
    const pageObj = page.getObject()
    const b = page.getBounds()
    const pw = b[2] - b[0]
    const ph = b[3] - b[1]
    const inv = mupdf.Matrix.invert(page.getTransform())
    const gsName = addResource(doc, pageObj, "ExtGState", "PTWG", gs)
    const ops: string[] = [`/Artifact <</Type /Pagination /Subtype /Watermark>> BDC\n/${gsName} gs\n`]
    // 一个水印的大小（未旋转）和画法：以 (cx, cy) 为中心
    let w: number
    let h: number
    let draw: (cx: number, cy: number) => string
    if (assets.image && imageRef) {
      const imgName = addResource(doc, pageObj, "XObject", "PTWI", imageRef)
      w = pw * spec.imageWidth
      h = (w * assets.image.getHeight()) / assets.image.getWidth()
      draw = (cx, cy) => {
        // 图片单位正方形 → 显示坐标：左上角在 tl，宽沿 (cos, -sin)，高沿 (sin, cos)
        const tlx = cx - (w / 2) * c - (h / 2) * s
        const tly = cy + (w / 2) * s - (h / 2) * c
        const m = mupdf.Matrix.concat([w * c, -w * s, -h * s, -h * c, tlx + h * s, tly + h * c], inv)
        return `q ${m.map(f).join(" ")} cm /${imgName} Do Q\n`
      }
    } else {
      const shaper = assets.shaper!
      const names = fontRefs!.map((ref) => addResource(doc, pageObj, "Font", "PTWF", ref))
      const size = spec.size
      w = shaper.width(spec.text, size)
      h = size
      const mid = size * 0.36 // 字身中线离基线的高度（大约）
      const [r, g, bl] = spec.color
      ops.push(`${f(r)} ${f(g)} ${f(bl)} rg\n`)
      draw = (cx, cy) => textOps(shaper, names, spec.text, size, cx - c * (w / 2) + s * mid, cy + s * (w / 2) + c * mid, spec.angle, inv)
    }
    if (spec.tile) {
      // 旋转后的外接框，加上间距后铺满整页；隔行错开半格
      const bw = Math.abs(w * c) + Math.abs(h * s)
      const bh = Math.abs(w * s) + Math.abs(h * c)
      const gap = Math.max(h * 1.2, 24)
      const sx = bw + gap
      const sy = bh + gap
      let row = 0
      for (let y = b[1] + sy / 2; y < b[3] + sy / 2; y += sy, row++) {
        for (let x = b[0] + (row % 2 ? sx : sx / 2) - sx; x < b[2] + sx / 2; x += sx) ops.push(draw(x, y))
      }
    } else ops.push(draw(b[0] + pw / 2, b[1] + ph / 2))
    ops.push("EMC\n")
    addContent(doc, pageObj, ops.join(""), spec.behind)
  }
}

/** 页眉页脚某一页上的文字（替换标记） */
export function fillTemplate(t: string, n: number, total: number, spec: HeaderFooterSpec) {
  return t
    .replace(/\{页码\}/g, String(n))
    .replace(/\{总页数\}/g, String(total))
    .replace(/\{文件名\}/g, spec.fileName)
    .replace(/\{日期\}/g, spec.date)
}

export async function prepareHeaderFooter(spec: HeaderFooterSpec, resolver: FontResolver): Promise<Shaper> {
  if (!spec.slots.some((t) => t.trim())) throw new Error("页码、页眉、页脚都是空的")
  // 页码只会用到数字，先放进去，缺字检查才准确
  return makeShaper(resolver, spec.fontId, [...spec.slots.map((t) => fillTemplate(t, 0, 0, spec)), "0123456789"])
}

export function stampHeaderFooter(doc: mupdf.PDFDocument, pages: number[], spec: HeaderFooterSpec, shaper: Shaper) {
  const fontRefs = shaper.fonts.map((ft) => embedFont(doc, ft))
  const total = spec.total ?? spec.start + pages.length - 1
  noteText(doc, shaper, fontRefs, [...spec.slots.map((t) => fillTemplate(t, 0, total, spec)), "0123456789"])
  const size = spec.size
  const [r, g, bl] = spec.color
  pages.forEach((i, k) => {
    const page = doc.loadPage(i)
    const pageObj = page.getObject()
    const b = page.getBounds()
    const inv = mupdf.Matrix.invert(page.getTransform())
    const texts = spec.slots.map((t) => fillTemplate(t, spec.start + k, total, spec).trim())
    if (!texts.some(Boolean)) return
    const names = fontRefs.map((ref) => addResource(doc, pageObj, "Font", "PTHF", ref))
    const ops: string[] = [`${f(r)} ${f(g)} ${f(bl)} rg\n`]
    texts.forEach((t, slot) => {
      if (!t) return
      const header = slot < 3
      const w = shaper.width(t, size)
      const col = slot % 3
      const x = col === 0 ? b[0] + spec.marginH : col === 1 ? (b[0] + b[2]) / 2 - w / 2 : b[2] - spec.marginH - w
      // 页眉：文字顶端离上边 marginV；页脚：基线离下边 marginV
      const y = header ? b[1] + spec.marginV + size * 0.8 : b[3] - spec.marginV
      ops.push(`/Artifact <</Type /Pagination /Subtype /${header ? "Header" : "Footer"}>> BDC\n`)
      ops.push(textOps(shaper, names, t, size, x, y, 0, inv))
      ops.push("EMC\n")
    })
    addContent(doc, pageObj, ops.join(""), false)
  })
}
