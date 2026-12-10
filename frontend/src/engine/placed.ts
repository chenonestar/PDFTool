// 放在页面上的图片类批注：插入的图片、手写签名、图章。都做成 Stamp 批注，外观由我们自己生成：
// - 图片、签名、图片图章：外观里画一张图片（PNG 的透明部分保持透明）
// - 文字图章（已审核、作废……）：双线圆角框 + 粗体文字，可加日期；用系统中文字体，不会缺字
// 外观的 BBox 是图章的“原始大小”，阅读器按 /Rect 缩放显示，所以拖动缩放只改 /Rect。
import * as mupdf from "mupdf"
import { bakeOpacity } from "./annots.ts"
import { embedFont, noteGlyphs } from "./fonts.ts"
import { translateBox } from "./textbox.ts"
import type { Shaper } from "./stamp.ts"
import type { Rect4, RGB } from "./types.ts"

export type PlaceKind = "image" | "signature" | "stamp"
export const PLACE_LABELS: Record<PlaceKind, string> = { image: "图片", signature: "签名", stamp: "图章" }

/** 文字图章 */
export interface StampSpec {
  text: string // 主文字，如“已审核”
  sub: string // 第二行小字（日期等），可为空
  color: RGB
  fontId: string
}

/** 放在哪里：点一下（at 为中心）或拖出一个框（box，图片按比例放进框里） */
export interface Placement {
  at?: [number, number]
  box?: Rect4
}

const KIND_KEY = "PTKind"
const STAMP_KEY = "PTStamp"
const f = (v: number) => (Math.abs(v) < 1e-6 ? "0" : v.toFixed(3).replace(/\.?0+$/, ""))
const rgbStr = (c: RGB) => c.map(f).join(" ")

export function placeKindOf(a: mupdf.PDFAnnotation): PlaceKind | null {
  if (a.getType() !== "Stamp") return null
  const k = a.getObject().get(KIND_KEY)
  const v = k.isName() ? k.asName() : k.isString() ? k.asString() : ""
  return v === "image" || v === "signature" || v === "stamp" ? v : null
}

export function stampSpecOf(a: mupdf.PDFAnnotation): StampSpec | null {
  const raw = a.getObject().get(STAMP_KEY)
  if (!raw.isString()) return null
  try {
    const s = JSON.parse(raw.asString()) as StampSpec
    return s && typeof s.text === "string" && Array.isArray(s.color) ? s : null
  } catch {
    return null
  }
}

/** 按放置方式算出外框：宽高比 w:h，默认宽 defW（不超过页面的一半） */
function placeRect(bounds: Rect4, p: Placement, w: number, h: number, defW: number): Rect4 {
  const pw = bounds[2] - bounds[0]
  const ph = bounds[3] - bounds[1]
  if (p.box && p.box[2] - p.box[0] > 2 && p.box[3] - p.box[1] > 2) {
    const b = p.box
    const k = Math.min((b[2] - b[0]) / w, (b[3] - b[1]) / h)
    return [b[0], b[1], b[0] + w * k, b[1] + h * k]
  }
  const k = Math.min(defW / w, (pw * 0.5) / w, (ph * 0.5) / h)
  const rw = w * k
  const rh = h * k
  const c = p.at ?? [(bounds[0] + bounds[2]) / 2, (bounds[1] + bounds[3]) / 2]
  // 不超出页面
  const x = Math.min(Math.max(c[0] - rw / 2, bounds[0]), bounds[2] - rw)
  const y = Math.min(Math.max(c[1] - rh / 2, bounds[1]), bounds[3] - rh)
  return [x, y, x + rw, y + rh]
}

/** 外观的矩阵：表单坐标（左下角为原点，y 向上）→ 显示坐标 → PDF 坐标；页面带旋转时图也是正的 */
function apMatrix(page: mupdf.PDFPage, r: Rect4): mupdf.Matrix {
  return mupdf.Matrix.concat([1, 0, 0, -1, r[0], r[3]], mupdf.Matrix.invert(page.getTransform()))
}

function newStamp(pdf: mupdf.PDFDocument, page: mupdf.PDFPage, kind: PlaceKind, r: Rect4, author: string, opacity: number): mupdf.PDFAnnotation {
  const a = page.createAnnotation("Stamp")
  a.setRect(r as unknown as mupdf.Rect)
  if (author) a.setAuthor(author)
  a.setOpacity(Math.min(1, Math.max(0.05, opacity)))
  a.setModificationDate(new Date())
  a.update() // 先让 MuPDF 生成一份（清掉“需要重新生成”的标记），再换成我们自己的
  translateBox(page, a, r) // MuPDF 会按它自己的图章样子改 /Rect 的高度，改回来
  const obj = a.getObject()
  obj.put("Name", pdf.newName("PT" + kind))
  obj.put(KIND_KEY, pdf.newName(kind))
  return a
}

/** 换上新外观；有透明度时再包一层（和修改透明度时一样，见 bakeOpacity） */
function setAP(pdf: mupdf.PDFDocument, a: mupdf.PDFAnnotation, ap: mupdf.PDFObject) {
  const d = pdf.newDictionary()
  d.put("N", ap)
  a.getObject().put("AP", d)
  const op = a.getOpacity()
  if (op < 0.999) bakeOpacity(pdf, a, op)
}

export function loadImage(bytes: Uint8Array): mupdf.Image {
  try {
    return new mupdf.Image(bytes)
  } catch {
    throw new Error("图片无法读取（支持 PNG、JPEG、BMP、GIF 等常见格式）")
  }
}

/** 图片的原始大小（磅）：按图片自带的分辨率，没有时按 96 dpi */
export function imageSize(img: mupdf.Image): [number, number] {
  const dpi = (v: number) => (v > 1 ? v : 96)
  return [(img.getWidth() * 72) / dpi(img.getXResolution()), (img.getHeight() * 72) / dpi(img.getYResolution())]
}

/** 图片、签名、图片图章 */
export function addPicture(
  pdf: mupdf.PDFDocument,
  page: mupdf.PDFPage,
  kind: PlaceKind,
  p: Placement,
  img: mupdf.Image,
  opacity: number,
  author = "",
  name = "",
): mupdf.PDFAnnotation {
  const [nw, nh] = imageSize(img)
  // 默认大小：图片按原始大小（最多页面的一半）；签名宽 120 磅；图章最长边 120 磅
  const defW = kind === "image" ? nw : kind === "signature" ? 120 : nw >= nh ? 120 : (120 * nw) / nh
  const r = placeRect(r4(page.getBounds()), p, nw, nh, defW)
  const a = newStamp(pdf, page, kind, r, author, opacity)
  if (name) a.getObject().put("PTSource", pdf.newString(name)) // 签名库、图章库里的文件名
  writePictureAP(pdf, page, a, r, pdf.addImage(img))
  return a
}

function writePictureAP(pdf: mupdf.PDFDocument, page: mupdf.PDFPage, a: mupdf.PDFAnnotation, r: Rect4, imgRef: mupdf.PDFObject) {
  const w = r[2] - r[0]
  const h = r[3] - r[1]
  const res = pdf.newDictionary()
  const xo = pdf.newDictionary()
  xo.put("Im0", imgRef)
  res.put("XObject", xo)
  const ops = `q ${f(w)} 0 0 ${f(h)} 0 0 cm /Im0 Do Q\n`
  const ap = pdf.addStream(ops, { Type: "XObject", Subtype: "Form", BBox: [0, 0, w, h], Matrix: apMatrix(page, r), Resources: res })
  setAP(pdf, a, ap)
}

/** 文字图章的原始大小（磅） */
const STAMP_SIZE = 22
const SUB_SIZE = 9
function stampLayout(spec: StampSpec, shaper: Shaper) {
  const tw = shaper.width(spec.text, STAMP_SIZE)
  const sw = spec.sub ? shaper.width(spec.sub, SUB_SIZE) : 0
  const padX = 14
  const padY = 8
  const w = Math.max(tw, sw) + padX * 2
  const h = padY * 2 + STAMP_SIZE * 1.05 + (spec.sub ? SUB_SIZE * 1.4 + 2 : 0)
  return { w, h, tw, sw, padY }
}

/** 文字图章：新建时 a 为 null；修改（换颜色）时保持原来的位置 */
export function writeStamp(
  pdf: mupdf.PDFDocument,
  page: mupdf.PDFPage,
  a: mupdf.PDFAnnotation | null,
  p: Placement,
  spec: StampSpec,
  shaper: Shaper,
  opacity: number,
  author = "",
): mupdf.PDFAnnotation {
  const L = stampLayout(spec, shaper)
  let r: Rect4
  if (a) {
    r = r4(a.getRect())
  } else {
    r = placeRect(r4(page.getBounds()), p, L.w, L.h, L.w)
    a = newStamp(pdf, page, "stamp", r, author, opacity)
  }
  a.setContents(spec.sub ? `${spec.text} ${spec.sub}` : spec.text)
  a.setColor(spec.color)
  a.getObject().put(STAMP_KEY, pdf.newString(JSON.stringify(spec)))

  const refs = shaper.fonts.map((ft) => embedFont(pdf, ft))
  const pairs = refs.map(() => [] as [number, string][])
  const res = pdf.newDictionary()
  const fontDict = pdf.newDictionary()
  refs.forEach((ref, i) => fontDict.put("F" + i, ref))
  res.put("Font", fontDict)
  let ops = ""
  const c = rgbStr(spec.color)
  // 双线圆角框
  const round = (x: number, y: number, w: number, h: number, rad: number) => {
    const k = rad * 0.5523
    return (
      `${f(x + rad)} ${f(y)} m ${f(x + w - rad)} ${f(y)} l ${f(x + w - rad + k)} ${f(y)} ${f(x + w)} ${f(y + rad - k)} ${f(x + w)} ${f(y + rad)} c ` +
      `${f(x + w)} ${f(y + h - rad)} l ${f(x + w)} ${f(y + h - rad + k)} ${f(x + w - rad + k)} ${f(y + h)} ${f(x + w - rad)} ${f(y + h)} c ` +
      `${f(x + rad)} ${f(y + h)} l ${f(x + rad - k)} ${f(y + h)} ${f(x)} ${f(y + h - rad + k)} ${f(x)} ${f(y + h - rad)} c ` +
      `${f(x)} ${f(y + rad)} l ${f(x)} ${f(y + rad - k)} ${f(x + rad - k)} ${f(y)} ${f(x + rad)} ${f(y)} c h S\n`
    )
  }
  ops += `${c} RG ${c} rg 2.2 w ` + round(1.1, 1.1, L.w - 2.2, L.h - 2.2, 7)
  ops += `0.7 w ` + round(4, 4, L.w - 8, L.h - 8, 4.5)
  // 文字：填充 + 描边，显得粗一些
  const line = (text: string, size: number, width: number, y: number) => {
    let s = `BT 2 Tr ${f(size * 0.05)} w 1 0 0 1 ${f((L.w - width) / 2)} ${f(y)} Tm`
    for (const run of shaper.runs(text)) {
      s += ` /F${run.font} ${f(size)} Tf <${run.gids.map((g) => g.toString(16).padStart(4, "0")).join("")}> Tj`
      run.gids.forEach((g, i) => pairs[run.font].push([g, run.chars[i]]))
    }
    return s + " ET\n"
  }
  const top = L.h - L.padY
  ops += line(spec.text, STAMP_SIZE, L.tw, top - STAMP_SIZE * 0.88)
  if (spec.sub) ops += line(spec.sub, SUB_SIZE, L.sw, L.padY + SUB_SIZE * 0.3)
  refs.forEach((ref, i) => noteGlyphs(pdf, ref, pairs[i]))
  const ap = pdf.addStream(ops, { Type: "XObject", Subtype: "Form", BBox: [0, 0, L.w, L.h], Matrix: apMatrix(page, [r[0], r[1], r[0] + L.w, r[1] + L.h]), Resources: res })
  setAP(pdf, a, ap)
  return a
}

const r4 = (r: ArrayLike<number>): Rect4 => [r[0], r[1], r[2], r[3]]
