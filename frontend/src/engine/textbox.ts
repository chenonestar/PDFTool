// 文本框批注（FreeText）：外观由我们自己排字生成。
// MuPDF 自动生成的外观只用内置字体，简体中文会缺字，所以用系统字体（缺字时用后备字体）排好后写进外观流。
// 设置存在批注的 /PTBox 里（JSON），下次修改时照原样重排；其他软件做的文本框没有这一项，按 /DA 推出字号和颜色。
import * as mupdf from "mupdf"
import { embedFont, noteGlyphs, type FontResolver } from "./fonts.ts"
import { makeShaper, type Shaper } from "./stamp.ts"
import type { Rect4, RGB } from "./types.ts"

export interface TextBoxSpec {
  fontId: string
  size: number // 字号（磅）
  color: RGB // 文字颜色
  border: boolean // 边框（文字颜色，1 磅）
  fill: RGB | null // 底色；null 为透明
  opacity: number // 0–1
}

const BOX_KEY = "PTBox"
const f = (v: number) => (Math.abs(v) < 1e-6 ? "0" : v.toFixed(3).replace(/\.?0+$/, ""))
const rgbStr = (c: RGB) => c.map(f).join(" ")
const hex = (c: RGB) => "#" + c.map((v) => Math.round(Math.min(1, Math.max(0, v)) * 255).toString(16).padStart(2, "0")).join("")

/** 读出文本框的设置；不是我们做的文本框时按 /DA 推出来 */
export function boxSpecOf(a: mupdf.PDFAnnotation, fallbackFont: string): TextBoxSpec {
  const raw = a.getObject().get(BOX_KEY)
  if (raw.isString()) {
    try {
      const s = JSON.parse(raw.asString()) as TextBoxSpec
      if (s && typeof s.size === "number") return { ...s, opacity: a.getOpacity() }
    } catch {
      /* 读不了就按 DA */
    }
  }
  let size = 12
  let color: RGB = [0, 0, 0]
  try {
    const da = a.getDefaultAppearance()
    if (da.size > 0) size = da.size
    const c = da.color as number[]
    if (c.length === 3) color = [c[0], c[1], c[2]]
    else if (c.length === 1) color = [c[0], c[0], c[0]]
  } catch {
    /* 没有 DA */
  }
  let fill: RGB | null = null
  try {
    const c = a.getColor() as number[]
    if (c.length === 3) fill = [c[0], c[1], c[2]]
  } catch {
    /* 没有底色 */
  }
  return { fontId: fallbackFont, size, color, border: a.getBorderWidth() > 0, fill, opacity: a.getOpacity() }
}

// 行首不该出现的标点：放不下时挂在上一行末尾
const CLOSE = /^[，。、；：？！）】」』》〉…,.;:?!)\]}%]/

/** 按宽度断行：中文按字，英文、数字按词；保留原有的换行 */
export function wrapText(shaper: Shaper, text: string, size: number, maxW: number): string[] {
  const lines: string[] = []
  for (const para of text.replace(/\r\n?/g, "\n").split("\n")) {
    const tokens = para.match(/[\x21-\x7eÀ-ɏ]+\s*|\s+|./gu) ?? []
    let cur = ""
    let w = 0
    for (const t of tokens) {
      const tw = shaper.width(t, size)
      const bare = shaper.width(t.trimEnd(), size)
      if (cur && w + bare > maxW && !CLOSE.test(t)) {
        lines.push(cur.trimEnd())
        cur = ""
        w = 0
        if (!t.trim()) continue
      }
      if (!cur && bare > maxW) {
        // 一个词比整行还宽：按字断开
        for (const ch of t) {
          const cw = shaper.width(ch, size)
          if (cur && w + cw > maxW && !CLOSE.test(ch)) {
            lines.push(cur.trimEnd())
            cur = ""
            w = 0
          }
          cur += ch
          w += cw
        }
        continue
      }
      cur += t
      w += tw
    }
    lines.push(cur.trimEnd())
  }
  return lines
}

export const boxPadding = (spec: TextBoxSpec) => 3 + (spec.border ? 1 : 0)
export const lineHeight = (spec: TextBoxSpec) => spec.size * 1.3

export async function prepareBox(resolver: FontResolver, spec: TextBoxSpec, text: string): Promise<Shaper> {
  return makeShaper(resolver, spec.fontId, [text])
}

/**
 * 写文本框：设置文字、样式、位置（rect 为页面坐标；高度不够时向下加高），并生成外观。
 * a 为 null 时新建。返回批注。
 */
export function writeBox(
  pdf: mupdf.PDFDocument,
  page: mupdf.PDFPage,
  a: mupdf.PDFAnnotation | null,
  rect: Rect4,
  text: string,
  spec: TextBoxSpec,
  shaper: Shaper,
  author = "",
): mupdf.PDFAnnotation {
  const w = Math.max(rect[2] - rect[0], spec.size + 8)
  const pad = boxPadding(spec)
  const lines = wrapText(shaper, text, spec.size, w - pad * 2)
  const lh = lineHeight(spec)
  const need = pad * 2 + lines.length * lh
  const h = Math.max(rect[3] - rect[1], need)
  const r: Rect4 = [rect[0], rect[1], rect[0] + w, rect[1] + h]

  if (!a) {
    a = page.createAnnotation("FreeText")
    if (author) a.setAuthor(author)
  }
  a.setRect(r as unknown as mupdf.Rect)
  a.setContents(text)
  a.setDefaultAppearance("Helv", spec.size, spec.color)
  a.setBorderWidth(spec.border ? 1 : 0)
  a.setOpacity(Math.min(1, Math.max(0.05, spec.opacity)))
  if (spec.fill) a.setColor(spec.fill)
  else a.getObject().delete("C")
  a.setModificationDate(new Date())
  a.update() // 先让 MuPDF 生成一份（清掉“需要重新生成”的标记），再换成我们自己的
  const obj = a.getObject()
  translateBox(page, a, r) // MuPDF 会按边框把 Rect 向外扩，改回来，和外观一样大
  obj.put(BOX_KEY, pdf.newString(JSON.stringify({ ...spec, opacity: undefined })))
  const fontName = shaper.fonts[0]?.getName() ?? ""
  obj.put("DS", pdf.newString(`font: ${f(spec.size)}pt '${fontName}'; color: ${hex(spec.color)}`))

  // ---- 外观流（表单坐标：左下角为原点，y 向上） ----
  const refs = shaper.fonts.map((ft) => embedFont(pdf, ft))
  const pairs = refs.map(() => [] as [number, string][])
  const ops: string[] = []
  const res = pdf.newDictionary()
  const fontDict = pdf.newDictionary()
  refs.forEach((ref, i) => fontDict.put("F" + i, ref))
  res.put("Font", fontDict)
  if (spec.opacity < 1) {
    const gs = pdf.newDictionary()
    gs.put("GS0", pdf.addObject({ Type: "ExtGState", ca: spec.opacity, CA: spec.opacity }))
    res.put("ExtGState", gs)
    ops.push("/GS0 gs")
  }
  if (spec.fill) ops.push(`${rgbStr(spec.fill)} rg 0 0 ${f(w)} ${f(h)} re f`)
  if (spec.border) ops.push(`${rgbStr(spec.color)} RG 1 w 0.5 0.5 ${f(w - 1)} ${f(h - 1)} re S`)
  ops.push(`BT ${rgbStr(spec.color)} rg`)
  lines.forEach((line, k) => {
    if (!line) return
    const y = h - pad - spec.size * 0.88 - k * lh
    ops.push(`1 0 0 1 ${f(pad)} ${f(y)} Tm`)
    for (const run of shaper.runs(line)) {
      ops.push(`/F${run.font} ${f(spec.size)} Tf <${run.gids.map((g) => g.toString(16).padStart(4, "0")).join("")}> Tj`)
      run.gids.forEach((g, i) => pairs[run.font].push([g, run.chars[i]]))
    }
  })
  ops.push("ET")
  refs.forEach((ref, i) => noteGlyphs(pdf, ref, pairs[i]))
  // 表单坐标 → 显示坐标（y 向下）→ PDF 坐标；这样页面带旋转时文字也是正的
  const m = mupdf.Matrix.concat([1, 0, 0, -1, r[0], r[3]], mupdf.Matrix.invert(page.getTransform()))
  const ap = pdf.addStream(ops.join("\n") + "\n", { Type: "XObject", Subtype: "Form", BBox: [0, 0, w, h], Matrix: m, Resources: res })
  const apDict = pdf.newDictionary()
  apDict.put("N", ap)
  obj.put("AP", apDict)
  return a
}

/** 只平移（大小不变）：直接改 /Rect，外观随之移动，不用重排 */
export function translateBox(page: mupdf.PDFPage, a: mupdf.PDFAnnotation, to: Rect4) {
  const inv = mupdf.Matrix.invert(page.getTransform())
  const r = mupdf.Rect.transform(to as unknown as mupdf.Rect, inv)
  a.getObject().put("Rect", [r[0], r[1], r[2], r[3]])
}
