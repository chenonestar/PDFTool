// 表单：列出表单域、填写。
// MuPDF 自动生成的文本框外观只用内置字体（Helv，中文退回 Mincho），简体中文会缺字。
// 所以值里有 Latin-1 以外的字时，外观由我们自己用系统字体排字生成（同文本框批注），其他情况交给 MuPDF。
import * as mupdf from "mupdf"
import { embedFont, noteGlyphs } from "./fonts.ts"
import type { Shaper } from "./stamp.ts"
import { wrapText } from "./textbox.ts"
import type { Rect4, RGB } from "./types.ts"

export type FieldKind = "text" | "checkbox" | "radio" | "combo" | "list" | "button" | "signature"

export interface FieldView {
  id: number // 控件对象的编号（撤销 / 重做后不变）
  name: string // 完整的域名
  kind: FieldKind
  rect: Rect4 // 页面坐标
  value: string
  options: string[] // 下拉框、列表框的选项（显示的文字）
  exports: string[] // 选项的导出值（没有时同显示的文字）
  multiline: boolean
  password: boolean
  comb: boolean
  maxLen: number // 0 为不限
  readOnly: boolean
  required: boolean
  editable: boolean // 下拉框可以自己输入
  checked: boolean // 复选框、单选框：这个控件是否选中
  onState: string // 复选框、单选框：选中时的值
  tooltip: string // /TU：域的说明
  fontSize: number // 0 为自动
  align: number // 0 左、1 中、2 右
}

const FLAG_HIDDEN = 2
const FLAG_NOVIEW = 32
const FF_READONLY = 1
const FF_REQUIRED = 2
const FF_EDIT = 1 << 18

const r4 = (r: ArrayLike<number>): Rect4 => [r[0], r[1], r[2], r[3]]
const num = (o: mupdf.PDFObject, d = 0) => (o.isNumber() ? Number(o.valueOf()) : d)

/** 页面上的表单控件（隐藏的不算） */
export function widgetList(page: mupdf.PDFPage): mupdf.PDFWidget[] {
  return page.getWidgets().filter((w) => !(w.getFlags() & (FLAG_HIDDEN | FLAG_NOVIEW)))
}

export function findWidget(page: mupdf.PDFPage, id: number): mupdf.PDFWidget {
  const w = page.getWidgets().find((x) => x.getObject().asIndirect() === id)
  if (!w) throw new Error("找不到这个表单域，可能已被删除")
  return w
}

function kindOf(w: mupdf.PDFWidget): FieldKind {
  const t = w.getFieldType()
  if (t === "text") return "text"
  if (t === "checkbox") return "checkbox"
  if (t === "radiobutton") return "radio"
  if (t === "combobox") return "combo"
  if (t === "listbox") return "list"
  if (t === "signature") return "signature"
  return "button"
}

/** 复选框、单选框选中时的外观名（/AP /N 里 Off 以外的那个） */
function onStateOf(w: mupdf.PDFWidget): string {
  let on = ""
  const n = w.getObject().get("AP").get("N")
  if (n.isDictionary() && !n.isStream()) n.forEach((_v, k) => (on = on || (String(k) !== "Off" ? String(k) : "")))
  if (!on) {
    const d = w.getObject().get("AP").get("D")
    if (d.isDictionary() && !d.isStream()) d.forEach((_v, k) => (on = on || (String(k) !== "Off" ? String(k) : "")))
  }
  return on || "Yes"
}

/** 选项：/Opt 里的每一项可以是文字，或 [导出值, 显示文字] */
function optionsOf(w: mupdf.PDFWidget): { shown: string[]; exports: string[] } {
  const opt = w.getObject().getInheritable("Opt")
  const shown: string[] = []
  const exports: string[] = []
  if (opt.isArray()) {
    opt.forEach((v) => {
      if (v.isArray() && v.length >= 2) {
        exports.push(v.get(0).asString())
        shown.push(v.get(1).asString())
      } else if (v.isString()) {
        shown.push(v.asString())
        exports.push(v.asString())
      }
    })
  }
  return { shown, exports }
}

/** 解析 /DA：字号和文字颜色 */
function parseDA(w: mupdf.PDFWidget, doc: mupdf.PDFDocument): { size: number; color: RGB } {
  let da = w.getObject().getInheritable("DA")
  if (!da.isString()) da = doc.getTrailer().get("Root").get("AcroForm").get("DA")
  const s = da.isString() ? da.asString() : ""
  const size = Number(s.match(/([\d.]+)\s+Tf/)?.[1] ?? 0) || 0
  let color: RGB = [0, 0, 0]
  const rg = s.match(/([\d.]+)\s+([\d.]+)\s+([\d.]+)\s+rg/)
  const g = s.match(/(?:^|\s)([\d.]+)\s+g(?:\s|$)/)
  const k = s.match(/([\d.]+)\s+([\d.]+)\s+([\d.]+)\s+([\d.]+)\s+k/)
  if (rg) color = [Number(rg[1]), Number(rg[2]), Number(rg[3])]
  else if (k) color = [0, 1, 2].map((i) => (1 - Number(k[i + 1])) * (1 - Number(k[4]))) as RGB
  else if (g) color = [Number(g[1]), Number(g[1]), Number(g[1])]
  return { size, color }
}

export function fieldView(w: mupdf.PDFWidget, doc: mupdf.PDFDocument): FieldView {
  const kind = kindOf(w)
  const o = w.getObject()
  const ff = w.getFieldFlags()
  const { shown, exports } = kind === "combo" || kind === "list" ? optionsOf(w) : { shown: [], exports: [] }
  const tu = o.getInheritable("TU")
  const as = o.get("AS")
  const isText = kind === "text"
  return {
    id: o.asIndirect(),
    name: w.getName(),
    kind,
    rect: r4(w.getRect()),
    value: w.getValue(),
    options: shown,
    exports,
    multiline: isText && w.isMultiline(),
    password: isText && w.isPassword(),
    comb: isText && w.isComb(),
    maxLen: isText ? w.getMaxLen() : 0,
    readOnly: (ff & FF_READONLY) !== 0,
    required: (ff & FF_REQUIRED) !== 0,
    editable: kind === "combo" && (ff & FF_EDIT) !== 0,
    checked: (kind === "checkbox" || kind === "radio") && as.isName() && as.asName() !== "Off",
    onState: kind === "checkbox" || kind === "radio" ? onStateOf(w) : "",
    tooltip: tu.isString() ? tu.asString() : "",
    fontSize: parseDA(w, doc).size,
    align: num(o.getInheritable("Q")),
  }
}

export function fieldList(page: mupdf.PDFPage, doc: mupdf.PDFDocument): FieldView[] {
  return widgetList(page).map((w) => fieldView(w, doc))
}

/** 值里有内置字体写不出来的字（中文等），要用系统字体自己生成外观 */
export const needsOwnAppearance = (texts: string[]) => texts.some((t) => /[^\u0000-ÿ]/.test(t))

/** 同一个域的其他控件（同名，在这一页上） */
function siblings(page: mupdf.PDFPage, w: mupdf.PDFWidget): mupdf.PDFWidget[] {
  const name = w.getName()
  const id = w.getObject().asIndirect()
  return page.getWidgets().filter((x) => x.getObject().asIndirect() !== id && x.getName() === name)
}

/**
 * 填写文本框、下拉框、列表框。shaper 不为 null 时（值或选项里有中文）自己生成外观。
 * 同一个域在这一页上的其他控件一起更新。
 */
export function setFieldValue(doc: mupdf.PDFDocument, page: mupdf.PDFPage, id: number, value: string, shaper: Shaper | null) {
  const w = findWidget(page, id)
  const kind = kindOf(w)
  if (w.isReadOnly()) throw new Error("这个表单域是只读的，不能填写")
  let ok: number
  if (kind === "text") {
    const max = w.getMaxLen()
    if (max > 0 && [...value].length > max) value = [...value].slice(0, max).join("")
    ok = w.setTextValue(value)
  } else if (kind === "combo" || kind === "list") ok = w.setChoiceValue(value)
  else throw new Error("这个表单域不能输入文字")
  if (ok === 0) throw new Error("填写的内容不符合这个表单域的要求")
  for (const x of [w, ...siblings(page, w)]) {
    x.update()
    if (shaper) writeFieldAP(doc, x, shaper)
  }
  if (shaper) clearNeedAppearances(doc)
}

/** 复选框、单选框：切换选中状态 */
export function toggleField(page: mupdf.PDFPage, id: number) {
  const w = findWidget(page, id)
  const kind = kindOf(w)
  if (kind !== "checkbox" && kind !== "radio") throw new Error("这个表单域不能勾选")
  if (w.isReadOnly()) throw new Error("这个表单域是只读的，不能填写")
  w.toggle()
  for (const x of [w, ...siblings(page, w)]) x.update()
}

/**
 * 文档要求阅读器重新生成外观（/NeedAppearances）时，MuPDF 打开文件会重做全部外观，
 * 我们生成的中文外观就会被换掉；所以写了自己的外观后关掉它。
 */
function clearNeedAppearances(doc: mupdf.PDFDocument) {
  const af = doc.getTrailer().get("Root").get("AcroForm")
  if (af.isDictionary() && !af.get("NeedAppearances").isNull()) af.delete("NeedAppearances")
}

const f = (v: number) => (Math.abs(v) < 1e-6 ? "0" : v.toFixed(3).replace(/\.?0+$/, ""))
const colorOf = (o: mupdf.PDFObject): RGB | null => {
  if (!o.isArray() || o.length === 0) return null
  const c: number[] = []
  o.forEach((v) => c.push(Number(v.valueOf())))
  if (c.length === 1) return [c[0], c[0], c[0]]
  if (c.length === 3) return [c[0], c[1], c[2]]
  if (c.length === 4) return [(1 - c[0]) * (1 - c[3]), (1 - c[1]) * (1 - c[3]), (1 - c[2]) * (1 - c[3])]
  return null
}

/** 自己生成文本框、下拉框、列表框的外观（底色、边框、文字），文字用 shaper 的系统字体 */
export function writeFieldAP(doc: mupdf.PDFDocument, w: mupdf.PDFWidget, shaper: Shaper) {
  const o = w.getObject()
  const mk = o.get("MK")
  if (num(mk.get("R")) % 360 !== 0) return // 控件自己带旋转的少见，交给 MuPDF
  const rect = o.get("Rect")
  const rr = [0, 1, 2, 3].map((i) => num(rect.get(i)))
  const W = Math.abs(rr[2] - rr[0])
  const H = Math.abs(rr[3] - rr[1])
  if (W < 1 || H < 1) return
  const kind = kindOf(w)
  const bg = colorOf(mk.get("BG"))
  const bc = colorOf(mk.get("BC"))
  const bs = o.get("BS")
  let bw = bs.isDictionary() && bs.get("W").isNumber() ? num(bs.get("W")) : 1
  if (!bc) bw = 0
  const style = bs.isDictionary() && bs.get("S").isName() ? bs.get("S").asName() : "S"
  const pad = style === "B" || style === "I" ? bw * 2 : bw
  const da = parseDA(w, doc)
  const align = num(o.getInheritable("Q"))
  const value = w.getValue()

  const refs = shaper.fonts.map((ft) => embedFont(doc, ft))
  const pairs = refs.map(() => [] as [number, string][])
  const res = doc.newDictionary()
  const fontDict = doc.newDictionary()
  refs.forEach((ref, i) => fontDict.put("F" + i, ref))
  res.put("Font", fontDict)

  const ops: string[] = ["/Tx BMC", "q"]
  if (bg) ops.push(`${bg.map(f).join(" ")} rg 0 0 ${f(W)} ${f(H)} re f`)
  if (bw > 0 && bc) {
    ops.push(`${bc.map(f).join(" ")} RG ${f(bw)} w`)
    if (style === "U") ops.push(`0 ${f(bw / 2)} m ${f(W)} ${f(bw / 2)} l S`)
    else ops.push(`${f(bw / 2)} ${f(bw / 2)} ${f(W - bw)} ${f(H - bw)} re S`)
  }
  const ix = pad + 2 // 文字离边框的距离
  const innerW = W - ix * 2
  ops.push(`${f(pad)} ${f(pad)} ${f(W - pad * 2)} ${f(H - pad * 2)} re W n`)

  const color = da.color.map(f).join(" ")
  const run = (text: string, size: number, x: number, y: number) => {
    let s = `1 0 0 1 ${f(x)} ${f(y)} Tm`
    for (const r of shaper.runs(text)) {
      s += ` /F${r.font} ${f(size)} Tf <${r.gids.map((g) => g.toString(16).padStart(4, "0")).join("")}> Tj`
      r.gids.forEach((g, i) => pairs[r.font].push([g, r.chars[i]]))
    }
    return s
  }
  const alignX = (text: string, size: number) => {
    const tw = shaper.width(text, size)
    return align === 1 ? ix + (innerW - tw) / 2 : align === 2 ? ix + innerW - tw : ix
  }

  if (kind === "list") {
    // 列表框：每行一个选项，选中的加底色
    const { shown, exports } = optionsOf(w)
    const size = da.size || 12
    const lh = size * 1.15
    const sel = new Set(value.split("\n"))
    ops.push(`BT ${color} rg`)
    const body: string[] = []
    shown.forEach((t, i) => {
      const top = H - pad - i * lh
      if (top < pad) return
      if (sel.has(exports[i]) || sel.has(t)) ops.splice(ops.length - 1, 0, `0.6 0.75 0.85 rg ${f(pad)} ${f(top - lh)} ${f(W - pad * 2)} ${f(lh)} re f`)
      body.push(run(t, size, alignX(t, size), top - size * 0.95))
    })
    ops.push(...body, "ET")
  } else {
    const multiline = kind === "text" && w.isMultiline()
    let text = value
    if (kind === "text" && w.isPassword()) text = "*".repeat([...value].length)
    if (!multiline) text = text.replace(/\r\n?|\n/g, " ")
    // 字号：/DA 里是 0 时自动——单行按高度、放不下再缩小；多行从 12 开始缩到放得下
    let size = da.size
    const fits = (s: number) => {
      if (multiline) return wrapText(shaper, text, s, innerW).length * s * 1.15 <= H - pad * 2 - 2
      return shaper.width(text, s) <= innerW
    }
    if (!size) {
      size = multiline ? 12 : Math.max(4, Math.min(12, (H - pad * 2) * 0.7))
      while (size > 4 && !fits(size)) size -= 0.5
    }
    ops.push(`BT ${color} rg`)
    if (kind === "text" && w.isComb() && w.getMaxLen() > 0 && !multiline) {
      // 分格：每个字放在一个格子正中
      const cell = W / w.getMaxLen()
      const y = (H - size * 0.7) / 2
      ;[...text].forEach((ch, i) => ops.push(run(ch, size, i * cell + (cell - shaper.width(ch, size)) / 2, y)))
    } else if (multiline) {
      const lines = wrapText(shaper, text, size, innerW)
      const lh = size * 1.15
      lines.forEach((line, i) => {
        if (line) ops.push(run(line, size, alignX(line, size), H - pad - 2 - size * 0.88 - i * lh))
      })
    } else {
      ops.push(run(text, size, alignX(text, size), (H - size * 0.7) / 2))
    }
    ops.push("ET")
  }
  ops.push("Q", "EMC")
  refs.forEach((ref, i) => noteGlyphs(doc, ref, pairs[i]))
  const ap = doc.addStream(ops.join("\n") + "\n", { Type: "XObject", Subtype: "Form", BBox: [0, 0, W, H], Resources: res })
  const apDict = doc.newDictionary()
  apDict.put("N", ap)
  o.put("AP", apDict)
}
