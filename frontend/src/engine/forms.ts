// 表单：列出表单域、填写。
// MuPDF 自动生成的文本框外观只用内置字体（Helv，中文退回 Mincho），简体中文会缺字。
// 所以值里有 Latin-1 以外的字时，外观由我们自己用系统字体排字生成（同文本框批注），其他情况交给 MuPDF。
import * as mupdf from "mupdf"
import { embedFont, noteGlyphs } from "./fonts.ts"
import type { Shaper } from "./stamp.ts"
import { wrapText } from "./textbox.ts"
import { drawAppearances } from "./annots.ts"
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
  defaultValue: string // /DV：重置时的值（复选框、单选框为选中时的值或 Off）
  fontSize: number // 0 为自动
  align: number // 0 左、1 中、2 右
}

const FLAG_HIDDEN = 2
const FLAG_NOVIEW = 32
const FF_READONLY = 1
const FF_REQUIRED = 2
const FF_EDIT = 1 << 18

/** 值对象转成文字：字符串、名字（按钮的状态），或数组的第一项 */
function textOf(v: mupdf.PDFObject): string {
  if (v.isString()) return v.asString()
  if (v.isName()) return v.asName()
  if (v.isArray() && v.length) return textOf(v.get(0))
  return ""
}

const r4 = (r: ArrayLike<number>): Rect4 => [r[0], r[1], r[2], r[3]]
const num = (o: mupdf.PDFObject, d = 0) => (o.isNumber() ? Number(o.valueOf()) : d)

/** 页面上的表单控件（隐藏的不算） */
export function widgetList(page: mupdf.PDFPage): mupdf.PDFWidget[] {
  return page.getWidgets().filter((w) => !(w.getFlags() & (FLAG_HIDDEN | FLAG_NOVIEW)))
}

/** 能填写的表单域（电子签章的签名域、按钮不算） */
export function isFillable(w: mupdf.PDFWidget): boolean {
  const k = kindOf(w)
  return k !== "signature" && k !== "button"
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
    defaultValue: textOf(o.getInheritable("DV")),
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
  // /MK /R：控件内容的旋转（旋转过的页面上，让字正着显示）
  const R = (((num(mk.get("R")) % 360) + 360) % 360) as 0 | 90 | 180 | 270
  if (R % 90 !== 0) return
  const rect = o.get("Rect")
  const rr = [0, 1, 2, 3].map((i) => num(rect.get(i)))
  let W = Math.abs(rr[2] - rr[0])
  let H = Math.abs(rr[3] - rr[1])
  if (R === 90 || R === 270) [W, H] = [H, W]
  const matrix = { 0: [1, 0, 0, 1, 0, 0], 90: [0, 1, -1, 0, 0, 0], 180: [-1, 0, 0, -1, 0, 0], 270: [0, -1, 1, 0, 0, 0] }[R]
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
  const ap = doc.addStream(ops.join("\n") + "\n", { Type: "XObject", Subtype: "Form", BBox: [0, 0, W, H], Matrix: matrix, Resources: res })
  const apDict = doc.newDictionary()
  apDict.put("N", ap)
  o.put("AP", apDict)
}

// ---------------------------------------------------------------------------
// 创建、修改、删除表单域

export type NewFieldKind = "text" | "checkbox" | "radio" | "combo" | "list"

export interface FieldProps {
  name?: string // 单选框：组名（同名的单选框为一组）
  value?: string // 文本框、下拉框、列表框的默认值
  checked?: boolean // 复选框、单选框：默认选中
  onState?: string // 复选框、单选框：选中时的值
  required?: boolean
  readOnly?: boolean
  multiline?: boolean
  editable?: boolean // 下拉框可以自己输入
  options?: string[]
  fontSize?: number // 0 为自动
  tooltip?: string
  maxLen?: number
}

export const FIELD_LABELS: Record<NewFieldKind, string> = { text: "文本框", checkbox: "复选框", radio: "单选按钮", combo: "下拉框", list: "列表框" }
const NAME_BASE: Record<NewFieldKind, string> = { text: "文本", checkbox: "复选", radio: "单选", combo: "下拉", list: "列表" }

const FF_MULTILINE = 1 << 12
const FF_NOTOGGLEOFF = 1 << 14
const FF_RADIO = 1 << 15
const FF_COMBO = 1 << 17

/** 文档的 /AcroForm，没有时建一个（带 Helv 字体） */
function acroForm(doc: mupdf.PDFDocument): mupdf.PDFObject {
  const root = doc.getTrailer().get("Root")
  let af = root.get("AcroForm")
  if (!af.isDictionary()) {
    af = doc.addObject(doc.newDictionary())
    root.put("AcroForm", af)
  }
  if (!af.get("Fields").isArray()) af.put("Fields", doc.newArray())
  if (!af.get("DA").isString()) af.put("DA", doc.newString("/Helv 0 Tf 0 g"))
  let dr = af.get("DR")
  if (!dr.isDictionary()) {
    dr = doc.newDictionary()
    af.put("DR", dr)
  }
  let fonts = dr.get("Font")
  if (!fonts.isDictionary()) {
    fonts = doc.newDictionary()
    dr.put("Font", fonts)
  }
  if (fonts.get("Helv").isNull()) {
    const helv = doc.addObject(doc.newDictionary())
    helv.put("Type", doc.newName("Font"))
    helv.put("Subtype", doc.newName("Type1"))
    helv.put("BaseFont", doc.newName("Helvetica"))
    helv.put("Encoding", doc.newName("WinAnsiEncoding"))
    fonts.put("Helv", helv)
  }
  if (fonts.get("ZaDb").isNull()) {
    const z = doc.addObject(doc.newDictionary())
    z.put("Type", doc.newName("Font"))
    z.put("Subtype", doc.newName("Type1"))
    z.put("BaseFont", doc.newName("ZapfDingbats"))
    fonts.put("ZaDb", z)
  }
  return af
}

/** 全部页面上的表单控件 */
export function allWidgets(doc: mupdf.PDFDocument): { page: number; w: mupdf.PDFWidget }[] {
  const out: { page: number; w: mupdf.PDFWidget }[] = []
  const n = doc.countPages()
  for (let i = 0; i < n; i++) for (const w of doc.loadPage(i).getWidgets()) out.push({ page: i, w })
  return out
}

/** 控件所属的域（带 /T 的字典）：单选框等是父对象 */
function fieldDict(w: mupdf.PDFWidget): mupdf.PDFObject {
  const o = w.getObject()
  const p = o.get("Parent")
  return o.get("T").isNull() && p.isDictionary() ? p : o
}

function uniqueName(doc: mupdf.PDFDocument, base: string): string {
  const names = new Set(allWidgets(doc).map((x) => x.w.getName()))
  for (let i = 1; ; i++) if (!names.has(base + i)) return base + i
}

/** 从数组里去掉一个对象（按对象编号） */
function removeFrom(arr: mupdf.PDFObject, obj: mupdf.PDFObject) {
  if (!arr.isArray()) return
  const id = obj.asIndirect()
  for (let i = arr.length - 1; i >= 0; i--) if (arr.get(i).asIndirect() === id) arr.delete(i)
}

/** 把域从表单的树里摘掉（父对象没有子项了也一起摘掉） */
function detachField(doc: mupdf.PDFDocument, field: mupdf.PDFObject) {
  const parent = field.get("Parent")
  if (parent.isDictionary()) {
    removeFrom(parent.get("Kids"), field)
    if (!parent.get("Kids").isArray() || parent.get("Kids").length === 0) detachField(doc, parent)
  } else removeFrom(doc.getTrailer().get("Root").get("AcroForm").get("Fields"), field)
}

/** 某个组名的单选框组（父对象），没有返回 null；同名的不是单选框时报错 */
function radioGroup(doc: mupdf.PDFDocument, name: string, except?: number): mupdf.PDFObject | null {
  for (const { w } of allWidgets(doc)) {
    if (w.getName() !== name || w.getObject().asIndirect() === except) continue
    if (w.getFieldType() !== "radiobutton") throw new Error(`已有名为「${name}」的${kindLabel(w)}，换一个名称`)
    const f = fieldDict(w)
    if (f.asIndirect() !== w.getObject().asIndirect()) return f
    // 单个控件自己就是域（其他软件做的）：不合并，避免改坏原有结构
    throw new Error(`「${name}」是其他软件做的单选框，不能加入；换一个组名`)
  }
  return null
}

function kindLabel(w: mupdf.PDFWidget) {
  const k = kindOf(w)
  return k === "button" ? "按钮" : k === "signature" ? "签名域" : FIELD_LABELS[k]
}

function checkName(doc: mupdf.PDFDocument, name: string, except: number) {
  if (!name.trim()) throw new Error("名称不能为空")
  if (/[.]/.test(name)) throw new Error("名称里不能有英文句点“.”")
  for (const { w } of allWidgets(doc))
    if (w.getName() === name && fieldDict(w).asIndirect() !== except) throw new Error(`已有名为「${name}」的表单域，换一个名称`)
}

/** 设置复选框、单选框（同一个域的全部控件）的状态：on 是选中的那个控件的状态名，"Off" 为都不选 */
function setButtonState(doc: mupdf.PDFDocument, field: mupdf.PDFObject, widgets: mupdf.PDFWidget[], on: string, isDefault = false) {
  for (const w of widgets) {
    const st = onStateOf(w)
    w.getObject().put("AS", doc.newName(st === on ? st : "Off"))
  }
  field.put("V", doc.newName(on || "Off"))
  if (isDefault) field.put("DV", doc.newName(on || "Off"))
}

/** 同一个域的全部控件（全部页面） */
function fieldWidgets(doc: mupdf.PDFDocument, w: mupdf.PDFWidget): mupdf.PDFWidget[] {
  const id = fieldDict(w).asIndirect()
  return allWidgets(doc)
    .map((x) => x.w)
    .filter((x) => fieldDict(x).asIndirect() === id)
}

/** 页面的 /Rotate（控件内容跟着转，字才是正的） */
const pageRotate = (page: mupdf.PDFPage) => ((((num(page.getObject().getInheritable("Rotate")) % 360) + 360) % 360) as number)

/** 重新生成外观：shaper 不为 null 时文本类的外观自己写（有中文） */
function refresh(doc: mupdf.PDFDocument, w: mupdf.PDFWidget, shaper: Shaper | null) {
  w.setRect(w.getRect()) // 标记需要重画
  w.update()
  const k = kindOf(w)
  if (shaper && (k === "text" || k === "combo" || k === "list")) {
    writeFieldAP(doc, w, shaper)
    clearNeedAppearances(doc)
  }
}

/** 添加表单域：rect 是页面坐标。返回控件编号 */
export function addField(doc: mupdf.PDFDocument, page: mupdf.PDFPage, kind: NewFieldKind, rect: Rect4, props: FieldProps, shaper: Shaper | null): number {
  const af = acroForm(doc)
  const name = props.name?.trim() || (kind === "radio" ? uniqueName(doc, NAME_BASE.radio + "组") : uniqueName(doc, NAME_BASE[kind]))
  let group: mupdf.PDFObject | null = null
  if (kind === "radio") group = radioGroup(doc, name)
  else checkName(doc, name, -1)

  const a = page.createAnnotation("Widget" as mupdf.PDFAnnotationType)
  const o = a.getObject()
  const size = props.fontSize ?? (kind === "checkbox" || kind === "radio" ? 0 : 12)
  o.put("DA", doc.newString(kind === "checkbox" || kind === "radio" ? "/ZaDb 0 Tf 0 g" : `/Helv ${size} Tf 0 g`))
  const mk = doc.newDictionary()
  mk.put("BC", [0.45, 0.45, 0.45])
  if (kind === "checkbox") mk.put("CA", doc.newString("4")) // ZapfDingbats 的对勾
  if (kind === "radio") mk.put("CA", doc.newString("l")) // 圆点
  const rot = pageRotate(page)
  if (rot) mk.put("R", rot)
  o.put("MK", mk)
  const bs = doc.newDictionary()
  bs.put("W", 1)
  bs.put("S", doc.newName("S"))
  o.put("BS", bs)
  a.setRect(rect as unknown as mupdf.Rect)
  // 新建的批注对象不是 PDFWidget，重新载入页面取控件
  const pid = page.getObject().asIndirect()
  let pageIndex = 0
  for (let i = 0, n = doc.countPages(); i < n; i++) if (doc.findPage(i).asIndirect() === pid) pageIndex = i
  const w = findWidget(doc.loadPage(pageIndex), o.asIndirect())

  if (kind === "radio") {
    if (!group) {
      group = doc.addObject(doc.newDictionary())
      group.put("FT", doc.newName("Btn"))
      group.put("Ff", FF_RADIO | FF_NOTOGGLEOFF)
      group.put("T", doc.newString(name))
      group.put("Kids", doc.newArray())
      group.put("V", doc.newName("Off"))
      af.get("Fields").push(group)
    }
    o.put("Parent", group)
    group.get("Kids").push(o)
    // 选中时的值：默认用序号，组里不重复
    const used = new Set(fieldWidgets(doc, w).filter((x) => x.getObject().asIndirect() !== o.asIndirect()).map(onStateOf))
    let on = props.onState?.trim() || ""
    if (!on) for (let i = 1; !on; i++) if (!used.has(String(i))) on = String(i)
    setOnState(doc, w, on)
  } else {
    o.put("FT", doc.newName(kind === "text" ? "Tx" : kind === "checkbox" ? "Btn" : "Ch"))
    o.put("T", doc.newString(name))
    if (kind === "checkbox") setOnState(doc, w, props.onState?.trim() || "Yes")
    af.get("Fields").push(o)
  }
  applyProps(doc, page, w, kind, props, shaper, true)
  return o.asIndirect()
}

/** 复选框、单选框：选中时的状态名（/AP /N 里的键） */
function setOnState(doc: mupdf.PDFDocument, w: mupdf.PDFWidget, on: string) {
  const o = w.getObject()
  const old = o.get("AS").isName() && o.get("AS").asName() !== "Off"
  const ap = doc.newDictionary()
  const n = doc.newDictionary()
  n.put(on, doc.addStream("", {}))
  n.put("Off", doc.addStream("", {}))
  ap.put("N", n)
  o.put("AP", ap)
  o.put("AS", doc.newName(old ? on : "Off"))
}

/** 设置属性（名称、默认值、必填等）。first：刚创建 */
function applyProps(doc: mupdf.PDFDocument, page: mupdf.PDFPage, w: mupdf.PDFWidget, kind: FieldKind, p: FieldProps, shaper: Shaper | null, first = false) {
  const o = w.getObject()
  let field = fieldDict(w)
  // 名称（单选框：换组）
  if (p.name !== undefined && p.name.trim() !== w.getName()) {
    const name = p.name.trim()
    if (kind === "radio" && field.asIndirect() !== o.asIndirect()) {
      const wasOn = o.get("AS").isName() && o.get("AS").asName() !== "Off"
      let group = radioGroup(doc, name, o.asIndirect())
      if (!group) {
        group = doc.addObject(doc.newDictionary())
        group.put("FT", doc.newName("Btn"))
        group.put("Ff", field.get("Ff").isNumber() ? field.get("Ff") : FF_RADIO | FF_NOTOGGLEOFF)
        group.put("T", doc.newString(name))
        group.put("Kids", doc.newArray())
        group.put("V", doc.newName("Off"))
        doc.getTrailer().get("Root").get("AcroForm").get("Fields").push(group)
      }
      if (wasOn) {
        field.put("V", doc.newName("Off"))
        if (field.get("DV").isName()) field.put("DV", doc.newName("Off"))
      }
      detachField(doc, o)
      o.put("Parent", group)
      group.get("Kids").push(o)
      field = group
      // 新组里只能有一个选中
      const sibs = fieldWidgets(doc, w)
      const st = onStateOf(w)
      if (sibs.some((x) => x.getObject().asIndirect() !== o.asIndirect() && onStateOf(x) === st)) {
        let on = ""
        const used = new Set(sibs.filter((x) => x.getObject().asIndirect() !== o.asIndirect()).map(onStateOf))
        for (let i = 1; !on; i++) if (!used.has(String(i))) on = String(i)
        setOnState(doc, w, on)
      }
      if (wasOn) setButtonState(doc, group, sibs, onStateOf(w), true)
    } else {
      checkName(doc, name, field.asIndirect())
      field.put("T", doc.newString(name))
    }
  }
  // 标志
  let ff = num(field.get("Ff"))
  const flag = (on: boolean | undefined, bit: number) => {
    if (on === undefined) return
    ff = on ? ff | bit : ff & ~bit
  }
  flag(p.required, FF_REQUIRED)
  flag(p.readOnly, FF_READONLY)
  if (kind === "text") flag(p.multiline, FF_MULTILINE)
  if (kind === "combo") {
    ff |= FF_COMBO
    flag(p.editable, FF_EDIT)
  }
  if (first || ff !== num(field.get("Ff"))) field.put("Ff", ff)
  if (p.tooltip !== undefined) {
    if (p.tooltip.trim()) field.put("TU", doc.newString(p.tooltip.trim()))
    else if (!field.get("TU").isNull()) field.delete("TU")
  }
  if (p.maxLen !== undefined && kind === "text") {
    if (p.maxLen > 0) field.put("MaxLen", Math.round(p.maxLen))
    else if (!field.get("MaxLen").isNull()) field.delete("MaxLen")
  }
  if (p.fontSize !== undefined && kind !== "checkbox" && kind !== "radio") {
    const da = parseDA(w, doc)
    const c = da.color.map(f).join(" ")
    o.put("DA", doc.newString(`/Helv ${f(p.fontSize)} Tf ${c} rg`))
    if (field.asIndirect() !== o.asIndirect()) field.put("DA", doc.newString(`/Helv ${f(p.fontSize)} Tf ${c} rg`))
  }
  if (p.options !== undefined && (kind === "combo" || kind === "list")) {
    const opt = doc.newArray()
    for (const t of p.options) if (t.trim()) opt.push(doc.newString(t.trim()))
    field.put("Opt", opt)
  }
  if (p.onState !== undefined && (kind === "checkbox" || kind === "radio") && p.onState.trim() && p.onState.trim() !== onStateOf(w)) {
    const on = p.onState.trim()
    if (on === "Off") throw new Error("选中时的值不能是 Off")
    if (kind === "radio" && fieldWidgets(doc, w).some((x) => x.getObject().asIndirect() !== o.asIndirect() && onStateOf(x) === on))
      throw new Error(`这一组里已有选中值为「${on}」的单选按钮`)
    const wasOn = o.get("AS").isName() && o.get("AS").asName() !== "Off"
    setOnState(doc, w, on)
    if (wasOn) setButtonState(doc, field, fieldWidgets(doc, w), on)
    if (field.get("DV").isName() && field.get("DV").asName() !== "Off" && wasOn) field.put("DV", doc.newName(on))
  }
  // 默认值（同时也是当前值）
  const siblingsAll = fieldWidgets(doc, w)
  if (kind === "checkbox" || kind === "radio") {
    if (p.checked !== undefined) {
      const isOn = o.get("AS").isName() && o.get("AS").asName() !== "Off"
      if (p.checked) setButtonState(doc, field, siblingsAll, onStateOf(w), true)
      else if (isOn || first) setButtonState(doc, field, siblingsAll, "Off", true)
    }
  } else if (p.value !== undefined || first) {
    const v = p.value ?? ""
    if (kind === "text") {
      if (w.setTextValue(v) === 0) throw new Error("默认值不符合这个文本框的要求")
    } else if (v || first) {
      const opts = optionsOf(w)
      if (v && kind === "list" && !opts.shown.includes(v) && !opts.exports.includes(v)) throw new Error("默认值要是选项里的一项")
      if (v) w.setChoiceValue(v)
      else if (!field.get("V").isNull()) field.delete("V")
    }
    if (v) field.put("DV", doc.newString(v))
    else if (!field.get("DV").isNull()) field.delete("DV")
  }
  for (const x of siblingsAll) if (x.getObject().asIndirect() === o.asIndirect() || kind !== "radio") refresh(doc, x, shaper)
  for (const x of siblingsAll) if (kind === "radio" && x.getObject().asIndirect() !== o.asIndirect()) x.update()
  void page
}

export function setFieldProps(doc: mupdf.PDFDocument, page: mupdf.PDFPage, id: number, props: FieldProps, shaper: Shaper | null) {
  const w = findWidget(page, id)
  const kind = kindOf(w)
  if (kind === "button" || kind === "signature") {
    // 按钮、签名域：只能改名称、提示
    applyProps(doc, page, w, kind, { name: props.name, tooltip: props.tooltip, required: props.required, readOnly: props.readOnly }, null)
    return
  }
  applyProps(doc, page, w, kind, props, shaper)
}

/** 移动、缩放表单域 */
export function moveField(doc: mupdf.PDFDocument, page: mupdf.PDFPage, id: number, rect: Rect4, shaper: Shaper | null) {
  const w = findWidget(page, id)
  w.setRect(rect as unknown as mupdf.Rect)
  w.update()
  const k = kindOf(w)
  if (shaper && (k === "text" || k === "combo" || k === "list")) writeFieldAP(doc, w, shaper)
}

/** 删除表单控件（域里没有别的控件时，域也删掉） */
export function deleteField(doc: mupdf.PDFDocument, page: mupdf.PDFPage, id: number) {
  const w = findWidget(page, id)
  const o = w.getObject()
  const field = fieldDict(w)
  const wasOn = o.get("AS").isName() && o.get("AS").asName() !== "Off"
  page.deleteAnnotation(w)
  if (field.asIndirect() !== o.asIndirect()) {
    removeFrom(field.get("Kids"), o)
    if (!field.get("Kids").isArray() || field.get("Kids").length === 0) detachField(doc, field)
    else if (wasOn) field.put("V", doc.newName("Off"))
  } else detachField(doc, o)
}

/** 填写用到的文字（判断要不要自己生成中文外观） */
export function fieldTexts(doc: mupdf.PDFDocument): string[] {
  const out: string[] = []
  for (const { w } of allWidgets(doc)) {
    const k = kindOf(w)
    if (k === "text" || k === "combo" || k === "list") {
      out.push(w.getValue(), textOf(w.getObject().getInheritable("DV")))
      if (k !== "text") out.push(...optionsOf(w).shown)
    }
  }
  return out
}

export function widgetTexts(w: mupdf.PDFWidget): string[] {
  const k = kindOf(w)
  if (k !== "text" && k !== "combo" && k !== "list") return []
  return [w.getValue(), ...(k === "text" ? [] : optionsOf(w).shown)]
}

// ---------------------------------------------------------------------------
// 重置、导入 / 导出、固化

export type FormValue = string | boolean | null
export type FormData = Record<string, FormValue>

/** 导出全部表单域的值：文本类为文字，复选框为 true / false，单选框为选中的值（都没选为 null） */
export function exportForm(doc: mupdf.PDFDocument): FormData {
  const out: FormData = {}
  for (const { w } of allWidgets(doc)) {
    const name = w.getName()
    const k = kindOf(w)
    if (!name || k === "button" || k === "signature") continue
    const as = w.getObject().get("AS")
    const on = as.isName() && as.asName() !== "Off"
    if (k === "checkbox") out[name] = out[name] === true || on
    else if (k === "radio") out[name] = on ? as.asName() : ((out[name] as FormValue) ?? null)
    else if (!(name in out)) out[name] = w.getValue()
  }
  return out
}

/** 导入表单数据：返回填了的个数、文件里没有的域名、只读或值不合适而没填的域名 */
export function importForm(doc: mupdf.PDFDocument, data: FormData, shaper: Shaper | null): { done: number; unknown: string[]; skipped: string[] } {
  const all = allWidgets(doc)
  const byName = new Map<string, mupdf.PDFWidget[]>()
  for (const { w } of all) {
    const k = kindOf(w)
    if (k === "button" || k === "signature") continue
    const list = byName.get(w.getName()) ?? []
    list.push(w)
    byName.set(w.getName(), list)
  }
  let done = 0
  const unknown: string[] = []
  const skipped: string[] = []
  for (const [name, value] of Object.entries(data)) {
    const ws = byName.get(name)
    if (!ws) {
      unknown.push(name)
      continue
    }
    const w = ws[0]
    const k = kindOf(w)
    if (w.isReadOnly()) {
      skipped.push(name)
      continue
    }
    try {
      if (k === "checkbox" || k === "radio") {
        let on = "Off"
        if (k === "checkbox") {
          const want = typeof value === "string" ? value !== "" && value !== "Off" && value.toLowerCase() !== "false" : !!value
          on = want ? onStateOf(w) : "Off"
        } else if (typeof value === "string" && value && value !== "Off") {
          if (!ws.some((x) => onStateOf(x) === value)) throw new Error()
          on = value
        }
        setButtonState(doc, fieldDict(w), ws, on)
        for (const x of ws) x.update()
      } else {
        if (typeof value !== "string" && value !== null) throw new Error()
        const v = value ?? ""
        const ok = k === "text" ? w.setTextValue(v) : w.setChoiceValue(v)
        if (ok === 0) throw new Error()
        for (const x of ws) {
          x.update()
          if (shaper) writeFieldAP(doc, x, shaper)
        }
      }
      done++
    } catch {
      skipped.push(name)
    }
  }
  if (shaper && done) clearNeedAppearances(doc)
  return { done, unknown, skipped }
}

/** 重置表单：全部域回到默认值（/DV），没有默认值的清空 */
export function resetForm(doc: mupdf.PDFDocument, shaper: Shaper | null): number {
  let n = 0
  const seen = new Set<number>()
  for (const { w } of allWidgets(doc)) {
    const field = fieldDict(w)
    const k = kindOf(w)
    if (k === "button" || k === "signature" || seen.has(field.asIndirect())) continue
    seen.add(field.asIndirect())
    const ws = fieldWidgets(doc, w)
    const dv = textOf(w.getObject().getInheritable("DV"))
    if (k === "checkbox" || k === "radio") {
      setButtonState(doc, field, ws, dv && dv !== "Off" && ws.some((x) => onStateOf(x) === dv) ? dv : "Off")
      for (const x of ws) x.update()
    } else {
      if (k === "text") w.setTextValue(dv)
      else if (dv) w.setChoiceValue(dv)
      else if (!field.get("V").isNull()) field.delete("V")
      for (const x of ws) {
        refresh(doc, x, shaper)
      }
    }
    n++
  }
  return n
}

/**
 * 固化表单：把这些页上表单控件的外观画进页面内容，再删掉控件；表单里没有域了就去掉 /AcroForm。
 * shaper 不为 null 时，先给有中文的文本类控件重新生成外观（其他软件填的可能缺字）。
 */
export function flattenForm(doc: mupdf.PDFDocument, pages: number[], shaper: Shaper | null): { done: number; skipped: number } {
  let done = 0
  let skipped = 0
  for (const i of pages) {
    const page = doc.loadPage(i)
    const ws = page.getWidgets()
    if (!ws.length) continue
    const visible: mupdf.PDFWidget[] = []
    for (const w of ws) {
      if (w.getFlags() & (FLAG_HIDDEN | FLAG_NOVIEW)) continue
      if (shaper && needsOwnAppearance(widgetTexts(w))) writeFieldAP(doc, w, shaper)
      visible.push(w)
    }
    const r = drawAppearances(doc, page, visible)
    done += r.gone.length
    skipped += r.skipped
    // 隐藏的、没有外观的控件也删掉：固化后不再有表单
    for (const w of ws) deleteField(doc, page, w.getObject().asIndirect())
  }
  const af = doc.getTrailer().get("Root").get("AcroForm")
  if (af.isDictionary() && (!af.get("Fields").isArray() || af.get("Fields").length === 0)) doc.getTrailer().get("Root").delete("AcroForm")
  return { done, skipped }
}
