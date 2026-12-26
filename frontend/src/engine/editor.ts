// 文档编辑核心：在 Worker 中运行，也可以在 Node 中直接测试。
import * as mupdf from "mupdf"
import {
  addMarkup,
  addNote,
  addShape,
  annotList,
  deleteAnnots,
  entryOf,
  findAnnot,
  flattenAnnots,
  MARKUP_LABELS,
  moveAnnot,
  setAnnotContents,
  setAnnotStyle,
  SHAPE_LABELS,
  viewOf,
  type AnnotEntry,
  type AnnotStyle,
  type AnnotView,
  type MarkupKind,
  type Point,
  type ShapeGeom,
  type ShapeKind,
} from "./annots.ts"
import { boxSpecOf, prepareBox, translateBox, writeBox, type TextBoxSpec } from "./textbox.ts"
import { addPicture, loadImage, PLACE_LABELS, stampSpecOf, writeStamp, type PlaceKind, type Placement, type StampSpec } from "./placed.ts"
import { embedFont, FontResolver, isLiveFont, noteGlyphs } from "./fonts.ts"
import { DEFAULT_IMAGE_PAGE, exifOrientation, imagePage, readImage } from "./convert.ts"
import type { OcrBackend } from "./ocr.ts"
import { applyOcr, backgroundBand, inkStats, isOcrStream, keepOcrLayer, ocrBlocks, ocrPageState, ocrRecognizePage, removeOcrLayer, sampleColors, type PageOcrLine } from "./ocrlayer.ts"
import { EngineBroken, isFatal, saveBytes, trackPages } from "./doclife.ts"
import { countSignatures, saveIncremental } from "./signatures.ts"
import { clearDict, followText, holdLinks, linkObjects, overlap, pageLinks, transformRect, type LinkView, type PlacedGlyph } from "./links.ts"
import { dropUnreadable, mendPages, mendType3 } from "./mend.ts"
import { adoptContent, cleanContent, contentStreams, joinBytes, ownResources, streamBytes } from "./content.ts"
import { fixChar, isPrivate, Overprints } from "./fixchar.ts"
import { dropAltText, removePages, reorderPages } from "./pagetree.ts"
import { copyPages } from "./pagecopy.ts"
import { justifySpacing, layoutParagraph, SPACER, type LayoutChar } from "./layout.ts"
import { extractLines, groupParagraphs, LIGHT_STROKE, readingOrder, STEXT_OPTIONS } from "./paragraphs.ts"
import {
  addField,
  deleteField,
  exportForm,
  fieldList,
  fieldTexts,
  findWidget,
  flattenForm,
  importForm,
  moveField,
  needsOwnAppearance,
  resetForm,
  setFieldProps,
  setFieldValue,
  toggleField,
  widgetList,
  isFillable,
  widgetTexts,
  FIELD_LABELS,
  type FieldProps,
  type FieldView,
  type FormData,
  type NewFieldKind,
} from "./forms.ts"
import { addResource, makeShaper, prepareHeaderFooter, prepareWatermark, stampHeaderFooter, stampWatermark, type HeaderFooterSpec, type WatermarkSpec } from "./stamp.ts"
import type { CharStyle, EditReport, FontFace, NewBlock, PageParagraphs, PChar, Paragraph, Rect4, RichChar } from "./types.ts"

export interface RenderResult {
  width: number
  height: number
  data: Uint8ClampedArray // RGBA
}

interface RunStyle {
  face: FontFace
  font: mupdf.Font
  size: number
  baseSize: number // 缩小（单元格放不下、压缩以适应）之前的字号
  color: [number, number, number]
  synthBold: boolean
  stroke: number // 轻微加粗的描边线宽 / 字号（伪粗体时不用）
  hscale: number // 横向缩放（1 = 不缩放）
  /** 换字体写不出来的原有的字（特殊符号等）：原样搬过去。piece 是截取下来的这个字 */
  keep?: { src: PChar; piece?: Piece }
}

/** 从页面上截取下来的文字：内容和它用的资源；box 是整页范围（内容并不进页面时，包成图形用） */
interface Piece {
  content: Uint8Array
  res: mupdf.PDFObject
  box: mupdf.Rect
}

/** 新旧文本做前后缀比对，把原样式映射到新文本上：没改动的字保留原样式，新插入的字沿用前一个字的样式 */
export function mapStyles(oldText: string, oldStyles: number[], newText: string): number[] {
  const a = [...oldText]
  const b = [...newText]
  let p = 0
  while (p < a.length && p < b.length && a[p] === b[p]) p++
  let s = 0
  while (s < a.length - p && s < b.length - p && a[a.length - 1 - s] === b[b.length - 1 - s]) s++
  const out: number[] = []
  for (let i = 0; i < p; i++) out.push(oldStyles[i])
  const fill = oldStyles[p - 1] ?? oldStyles[p] ?? oldStyles[0] ?? 0
  for (let i = p; i < b.length - s; i++) out.push(fill)
  for (let i = a.length - s; i < a.length; i++) out.push(oldStyles[i])
  return out
}

/**
 * 两张同尺寸 RGBA 图（预乘）看起来是否明显不同：在任一张不透明的像素里，
 * 超过 10% 的颜色或透明度相差较大，就算不同。
 */
export function looksDifferent(a: mupdf.Pixmap, b: mupdf.Pixmap): boolean {
  const pa = a.getPixels()
  const pb = b.getPixels()
  const n = Math.min(pa.length, pb.length) / 4
  let seen = 0
  let diff = 0
  for (let i = 0; i < n; i++) {
    const k = i * 4
    if (pa[k + 3] < 128 && pb[k + 3] < 128) continue
    seen++
    const d = Math.max(Math.abs(pa[k] - pb[k]), Math.abs(pa[k + 1] - pb[k + 1]), Math.abs(pa[k + 2] - pb[k + 2]), Math.abs(pa[k + 3] - pb[k + 3]))
    if (d > 60) diff++
  }
  return seen > 0 && diff / seen > 0.1
}

export class EditorDoc {
  doc: mupdf.PDFDocument
  private password = ""
  private paraCache = new Map<number, { edit?: PageParagraphs; all?: PageParagraphs }>()
  private fontRefs = new Map<string, mupdf.PDFObject>()
  private savedPosition = 0
  /** 打开（或上次保存）时的对象个数：增量保存只把这之后新加的对象换成子集化后的版本 */
  private baseObjects = 0
  /** 打开时就不能增量保存（文件损坏后修复过等）：保存会重写整个文件 */
  private repaired = false
  /** 打开（或上次保存）时的文件内容，增量保存从它开始追加；没有数字签名的文件不留（省内存） */
  private baseBytes: Uint8Array | null

  private fonts: FontResolver

  constructor(bytes: Uint8Array, fonts: FontResolver) {
    this.fonts = fonts
    this.doc = trackPages(new mupdf.PDFDocument(bytes))
    this.baseBytes = bytes
  }

  /** 关闭文档：释放页面、缓存的文字和文档本身（WASM 内存不会因为 JS 垃圾回收不及时而越积越多） */
  dispose() {
    for (const r of this.fontRefs.values()) r.destroy()
    this.fontRefs.clear()
    for (const st of this.textCache.values()) st.destroy()
    this.textCache.clear()
    this.paraCache.clear()
    this.imageCache.clear()
    this.doc.destroy()
  }

  needsPassword() {
    return this.doc.needsPassword()
  }

  authenticate(pw: string): boolean {
    const ok = this.doc.authenticatePassword(pw) !== 0
    if (ok) this.password = pw
    return ok
  }

  /** 认证（如需要）后调用；返回修复说明（文件没有损坏时为空串） */
  ready(): string {
    const note = mendPages(this.doc)
    this.repaired = !!note || !this.doc.canBeSavedIncrementally()
    this.doc.enableJournal()
    this.savedPosition = this.doc.getJournal().position
    this.baseObjects = this.doc.countObjects()
    if (!this.signatureCount()) this.baseBytes = null
    return note
  }

  /** 已签名的数字签名个数 */
  signatureCount(): number {
    return countSignatures(this.doc)
  }

  /**
   * 增量保存保不住签名（或不该增量保存）的原因，空串表示可以增量保存。
   * 涂黑：增量保存时被涂掉的内容还留在文件的旧版本里，能被恢复，所以必须重写整个文件。
   * （段落编辑内部也用了 MuPDF 的涂黑，canBeSavedIncrementally 会变成 false，但那种情况增量保存没问题，
   * 所以这里看撤销记录里有没有用户的「涂黑」操作。）
   */
  rewriteReason(): string {
    if (!this.baseBytes) return "" // 没有数字签名，不需要增量保存
    if (this.repaired) return "这个文件有损坏，打开时修复过，只能整个文件重写"
    const j = this.doc.getJournal()
    const steps = j.steps.slice(0, j.position)
    if (steps.includes("删除页面")) return "你删除过页面，要整个文件重写，被删的页才会真正去掉（只把修改追加在末尾的话，旧内容还留在文件里，能被恢复）"
    if (steps.includes("涂黑")) return "你涂黑过内容，要整个文件重写，被涂掉的内容才会真正删除（只把修改追加在末尾的话，旧内容还留在文件里，能被恢复）"
    return ""
  }

  get pageCount() {
    return this.doc.countPages()
  }

  pageBounds(i: number): Rect4 {
    // 用完马上释放页面对象（几千页的文件逐页取大小，不释放的话要等垃圾回收）
    const page = this.doc.loadPage(i)
    const b = page.getBounds()
    page.destroy()
    // 大小写错（0、无穷大）的页按 A4 算，不然整个文件都显示不了
    if (!b.every(Number.isFinite) || b[2] - b[0] < 1 || b[3] - b[1] < 1) return [0, 0, 595, 842]
    return [b[0], b[1], b[2], b[3]]
  }

  /** rotate：额外旋转的角度（打印时把横向页面转成适合纸张的方向） */
  render(i: number, scale: number, rotate = 0): RenderResult {
    const page = this.doc.loadPage(i)
    const m = rotate ? mupdf.Matrix.concat(mupdf.Matrix.scale(scale, scale), mupdf.Matrix.rotate(rotate)) : mupdf.Matrix.scale(scale, scale)
    const pix = page.toPixmap(m, mupdf.ColorSpace.DeviceRGB, false, true)
    page.destroy()
    const w = pix.getWidth()
    const h = pix.getHeight()
    const n = pix.getNumberOfComponents()
    if (!(w > 0 && h > 0 && w * h < 400e6)) throw new EngineBroken(`渲染结果不正常：${w}×${h}`)
    const stride = pix.getStride()
    const src = pix.getPixels()
    const data = new Uint8ClampedArray(w * h * 4)
    for (let y = 0; y < h; y++) {
      let si = y * stride
      let di = y * w * 4
      for (let x = 0; x < w; x++, si += n, di += 4) {
        data[di] = src[si]
        data[di + 1] = src[si + 1]
        data[di + 2] = src[si + 2]
        data[di + 3] = 255
      }
    }
    pix.destroy()
    return { width: w, height: h, data }
  }

  /** 渲染成图片文件（打印用）：PNG 无损，JPEG 体积小得多（适合多页） */
  renderImage(i: number, scale: number, format: "png" | "jpeg" = "png", rotate = 0, quality = 90): Uint8Array {
    const page = this.doc.loadPage(i)
    const m = rotate ? mupdf.Matrix.concat(mupdf.Matrix.scale(scale, scale), mupdf.Matrix.rotate(rotate)) : mupdf.Matrix.scale(scale, scale)
    const pix = page.toPixmap(m, mupdf.ColorSpace.DeviceRGB, false, true)
    const out = (format === "jpeg" ? pix.asJPEG(quality) : pix.asPNG()).slice()
    pix.destroy()
    return out
  }

  /** 可编辑的段落（不含 OCR 的不可见文字层） */
  paragraphs(i: number, withOcr = false): PageParagraphs {
    let c = this.paraCache.get(i)
    if (!c) this.paraCache.set(i, (c = {}))
    const key = withOcr ? "all" : "edit"
    let p = c[key]
    if (!p) {
      const page = this.doc.loadPage(i)
      const b = page.getBounds()
      p = c[key] = groupParagraphs(extractLines(page, !withOcr), [b[0], b[1], b[2], b[3]])
    }
    return p
  }

  private async resolveRunStyle(style: CharStyle): Promise<{ face: FontFace; font: mupdf.Font; synthBold: boolean; substituted: boolean }> {
    const picked = this.fonts.pick(style)
    let face = picked.face
    if (!face) throw new Error("系统中没有可用的中文字体")
    let synthBold = false
    if (style.bold && !face.bold) {
      const b = this.fonts.boldOf(face)
      if (b) face = b
      else synthBold = true
    }
    return { face, font: await this.fonts.load(face), synthBold, substituted: picked.substituted }
  }

  /** 按"有效样式"（原样式 + 覆盖）解析字体；faceId 指定时直接用该系统字体 */
  private async resolveEffective(style: CharStyle, faceId?: string) {
    if (!faceId) return this.resolveRunStyle(style)
    let face = this.fonts.byId(faceId)
    if (!face) return this.resolveRunStyle(style)
    let synthBold = false
    if (style.bold && !face.bold) {
      const b = this.fonts.boldOf(face)
      if (b) face = b
      else synthBold = true
    }
    return { face, font: await this.fonts.load(face), synthBold, substituted: false }
  }

  /**
   * 段落编辑：提取 → 只删文字 → 排版 → 写回。整个过程是一次可撤销操作。
   * input 可以是纯文本（按前后缀比对沿用原样式），也可以是逐字带样式的内容。
   * mode：
   * - "check"：本页放得下就直接修改；放不下时不修改，返回 applied=false 和可选的处理方式
   * - "compress"：放不下时缩小本段字号和行距（最多到 85%）再写入
   * - "force"：放不下也照样写入（会与下方内容重叠）
   */
  async editParagraph(pageIndex: number, paraId: number, input: string | RichChar[], mode: EditMode = "force"): Promise<EditReport> {
    const { styles, paragraphs } = this.paragraphs(pageIndex)
    const para = paragraphs.find((p) => p.id === paraId)
    if (!para) throw new Error("段落不存在")
    let rich: RichChar[]
    if (typeof input === "string") {
      const chars = [...input.replace(/\r\n?/g, "\n")]
      const cs = mapStyles(para.text, para.textStyles, chars.join(""))
      rich = chars.map((c, i) => ({ c, s: cs[i] }))
    } else rich = input
    return this.compose(pageIndex, para, styles, rich, mode, false)
  }

  /** 在页面上新增一个文本块（左上角 x,y，宽 w）。每个字都要给出完整样式（字体、字号、颜色、粗细）。 */
  async addTextBlock(pageIndex: number, box: NewBlock, input: RichChar[]): Promise<EditReport> {
    const size = Math.max(...input.map((c) => c.ov?.size ?? 12), 1)
    const baseline = box.y + size * 0.88
    const line = { chars: [], bbox: [box.x, box.y, box.x + box.w, box.y + size * 1.2] as Rect4, baseline, size }
    const para: Paragraph = {
      id: -1,
      lines: [line],
      bbox: line.bbox,
      text: "",
      textStyles: [],
      align: "left",
      left: box.x,
      right: box.x + box.w,
      firstIndent: box.indent ?? 0,
      pitch: box.pitch ?? size * 1.5,
      size,
      cell: false,
      autospace: 0,
    }
    const r = await this.compose(pageIndex, para, this.paragraphs(pageIndex).styles, input, "force", true)
    if (r.lines * para.pitch + box.y > this.pageBounds(pageIndex)[3]) r.overflow = true
    return r
  }

  private async compose(pageIndex: number, para: Paragraph, styles: CharStyle[], rich: RichChar[], mode: EditMode, isNew: boolean): Promise<EditReport> {
    const chars = rich.map((r) => (r.c === "\r" ? "\n" : r.c))
    const defaultStyle: CharStyle = styles[para.textStyles[0]] ?? { font: "", size: para.size || 12, color: [0, 0, 0], bold: false, italic: false, serif: true }

    // 1. 每个字的有效样式 → 字体；缺字时找回退字体
    const resolved = new Map<string, { style: CharStyle; r: Awaited<ReturnType<EditorDoc["resolveRunStyle"]>>; fallback: string }>()
    const runStyles: RunStyle[] = []
    const runIndex = new Map<string, number>()
    let missing = ""
    const layoutChars: LayoutChar[] = []
    const layoutSrc: number[] = [] // 每个排版字对应 rich 里的第几个字
    const keepOriginal = (src: PChar, i: number, st: CharStyle) => {
      const key = `keep|${src.c}|${src.style}|${st.size}`
      let ri = runIndex.get(key)
      if (ri === undefined) {
        const r = [...resolved.values()][0].r
        ri = runStyles.length
        const baseSize = styles[src.style].size
        runStyles.push({ face: r.face, font: r.font, size: st.size, baseSize, color: st.color, synthBold: false, stroke: 0, hscale: 1, keep: { src } })
        runIndex.set(key, ri)
      }
      layoutChars.push({ ch: chars[i], style: ri })
      layoutSrc.push(i)
    }
    for (let i = 0; i < rich.length; i++) {
      const ch = chars[i]
      const base = rich[i].s !== undefined && rich[i].s! >= 0 ? styles[rich[i].s!] : defaultStyle
      const ov = rich[i].ov ?? {}
      const st: CharStyle = { ...base, size: ov.size ?? base.size, color: ov.color ?? base.color, bold: ov.bold ?? base.bold, stroke: ov.stroke ?? base.stroke }
      const rkey = `${ov.face ?? ""}|${st.font}|${st.bold}|${st.size}|${st.color.join(",")}`
      let entry = resolved.get(rkey)
      if (!entry) {
        entry = { style: st, r: await this.resolveEffective(st, ov.face), fallback: "" }
        resolved.set(rkey, entry)
      }
      let { face, font, synthBold } = entry.r
      const cp = ch.codePointAt(0)!
      // 特殊符号（私用区编码，如 Wingdings 的方框）：不同字体里是不同的字，原文里有的就原样搬过去
      const original = rich[i].s !== undefined ? findChar(para, ch, rich[i].s!) : undefined
      if (original && isPrivate(cp)) {
        keepOriginal(original, i, st)
        continue
      }
      if (ch !== "\n" && font.encodeCharacter(cp) === 0) {
        let found = false
        // 缺字回退：只用 TrueType 字体（CFF 字体无法子集化，嵌入后文件会大几十 MB）
        for (const f of this.fonts.fallbackChain(st)) {
          if (f.outline === "cff") continue
          const ff = await this.fonts.load(f)
          if (ff.encodeCharacter(cp) !== 0) {
            face = f
            font = ff
            synthBold = st.bold && !f.bold
            entry.fallback += ch
            found = true
            break
          }
        }
        if (!found && original) {
          keepOriginal(original, i, st)
          continue
        }
        if (!found) {
          missing += ch
          continue
        }
      }
      const stroke = synthBold || st.bold ? 0 : (st.stroke ?? 0)
      const hscale = st.hscale ?? 1
      const key = `${face.id}|${st.size}|${st.color.join(",")}|${synthBold}|${stroke}|${hscale}`
      let ri = runIndex.get(key)
      if (ri === undefined) {
        ri = runStyles.length
        runStyles.push({ face, font, size: st.size, baseSize: st.size, color: st.color, synthBold, stroke, hscale })
        runIndex.set(key, ri)
      }
      layoutChars.push({ ch, style: ri })
      layoutSrc.push(i)
    }

    // 原文中英文之间有额外间距时，重排后在交界处补上同样的间隔（占位符只占宽度、不输出字符）
    if (para.autospace > 0) {
      const cjk = (c: string) => /[\u3000-\u303f\u3400-\u9fff\uf900-\ufaff\uff00-\uffef]/.test(c)
      const latin = (c: string) => /[A-Za-z0-9]/.test(c)
      for (let i = layoutChars.length - 1; i > 0; i--) {
        const a = layoutChars[i - 1].ch
        const b = layoutChars[i].ch
        if ((cjk(a) && latin(b)) || (latin(a) && cjk(b))) {
          layoutChars.splice(i, 0, { ch: SPACER, style: layoutChars[i - 1].style })
          layoutSrc.splice(i, 0, -1)
        }
      }
    }

    // 2. 排版
    const measure = (ch: string, ri: number) => {
      const rs = runStyles[ri]
      if (ch === SPACER) return para.autospace * (rs.size / rs.baseSize)
      if (rs.keep) return keptAdvance(para, rs.keep.src) * (rs.size / rs.baseSize)
      return rs.font.advanceGlyph(rs.font.encodeCharacter(ch.codePointAt(0)!)) * rs.size * rs.hscale
    }
    const width = para.right - para.left
    const indent = para.align === "left" || para.align === "justify" ? para.firstIndent : 0
    const kern = kernsPunct(para)
    const { breaks: keep, lines: keptLines } = isNew ? { breaks: new Set<LayoutChar>(), lines: [] } : keptBreaks(para, rich, layoutChars, layoutSrc)
    // 替代字体比原字体宽多少：拿没改动的行，比较用现在的字体排出来的宽度和原来的宽度
    let fit = 1
    for (const [a, b, j] of keptLines) {
      const l = para.lines[j]
      // 两端对齐时被拉宽的行算出来偏小，不影响取最大值
      const nat = layoutChars.slice(a, b + 1).reduce((t, c) => t + measure(c.ch, c.style), 0)
      const orig = l.bbox[2] - l.bbox[0]
      if (orig > 0) fit = Math.max(fit, nat / orig)
    }
    fit = Math.min(fit, 1.1)
    // 没改动的行按原来的宽度排（保留原来的字距、撑满的照样撑满）
    const keptWidth = new Map(keptLines.map(([, , j]) => [j, { w: para.lines[j].bbox[2] - para.lines[j].bbox[0], n: para.lines[j].chars.filter((c) => !/\s/.test(c.c)).length }]))
    // 最后一行也原样保留（只是改了前面、或者原样写回）
    const lastKept = keptLines[keptLines.length - 1]
    const tail = !!lastKept && lastKept[2] === para.lines.length - 1 && layoutChars.slice(lastKept[1] + 1).every((c) => /\s/.test(c.ch))
    let lines = layoutParagraph(layoutChars, measure, width, indent, kern, para.align === "justify", keep, fit, tail)

    // 表格单元格：一行放不下时缩小字号，保持单行，不写到下一格
    const cell = para.cell && !para.frame
    let shrink = 1
    if (cell && para.lines.length === 1 && lines.length > 1 && !chars.includes("\n")) {
      const natural = layoutChars.reduce((w, c) => w + measure(c.ch, c.style), 0)
      shrink = Math.max(0.4, Math.min(1, ((width - indent) / natural) * 0.995))
      for (const rs of runStyles) rs.size *= shrink
      lines = layoutParagraph(layoutChars, measure, width, indent, kern, para.align === "justify", keep, fit, tail)
    } else if (cell && lines.length > para.lines.length) {
      // 多行的格子：缩小字号，保持原来的行数（不再沿用原断行，让字重新分配到各行）
      const base = runStyles.map((r) => r.size)
      for (let k = 98; k >= 40; k -= 2) {
        shrink = k / 100
        runStyles.forEach((r, i) => (r.size = base[i] * shrink))
        lines = layoutParagraph(layoutChars, measure, width, indent, kern, para.align === "justify", new Set(), fit)
        if (lines.length <= para.lines.length) break
      }
    }

    // 段落高度变了：下方内容跟着上移 / 下移（表格单元格除外）
    const empty = chars.every((c) => /\s/.test(c))
    const last = para.lines[para.lines.length - 1]
    const descent = last.bbox[3] - last.baseline
    const bottomOf = (bl: number[], sc: number) => bl[bl.length - 1] + descent * sc
    let scale = 1
    let baselines = lineBaselines(para, lines.length, 1)
    let plan = cell || isNew ? null : this.planShift(pageIndex, para, empty ? null : bottomOf(baselines, 1))
    const fits = (pl: ShiftPlan | null) => !pl || pl.delta <= pl.room + 0.5

    if (!fits(plan)) {
      // 找能放下的最大缩小比例（字号和行距一起缩，最多到 85%）
      const baseSizes = runStyles.map((r) => r.size)
      const relayout = (sc: number) => {
        runStyles.forEach((r, i) => (r.size = baseSizes[i] * sc))
        lines = layoutParagraph(layoutChars, measure, width, indent, kern, para.align === "justify", keep, fit, tail)
        baselines = lineBaselines(para, lines.length, sc)
      }
      let compressScale: number | null = null
      for (let k = 99; k >= MIN_COMPRESS * 100; k--) {
        relayout(k / 100)
        if (bottomOf(baselines, k / 100) - para.bbox[3] <= plan!.room + 0.5) {
          compressScale = k / 100
          break
        }
      }
      if (mode === "compress" && compressScale) {
        scale = compressScale
        relayout(scale)
        plan = this.planShift(pageIndex, para, bottomOf(baselines, scale))
      } else {
        relayout(1)
        if (mode === "check") {
          const over = plan!.delta - plan!.room
          return {
            ...emptyReport(),
            applied: false,
            lines: lines.length,
            extraLines: Math.max(1, Math.ceil(over / para.pitch - 0.05)),
            compressScale,
          }
        }
        plan!.blocked = "下方空间不够，后面的内容没有移动，与下方内容重叠"
      }
    }

    // 3–4. 删除原文字并写回新文字（一次 journal 操作）
    this.doc.beginOperation(isNew ? "添加文字" : "编辑段落")
    try {
      const move = plan && !plan.blocked && plan.members.length ? plan : null
      const piece = move ? this.captureRegion(pageIndex, move.core) : null
      for (const rs of runStyles) if (rs.keep) {
        const { src } = rs.keep
        rs.keep.piece = this.captureRegion(pageIndex, [src.bbox[0], src.bbox[1], src.wide ?? src.bbox[2], src.bbox[3]])
      }
      const write = (): PlacedGlyph[] => {
        if (empty) return []
        lines.forEach((l, li) => {
          const k = keptWidth.get(li)
          if (k && l.chars.filter((c) => c.ch !== SPACER && !/\s/.test(c.ch)).length === k.n) l.target = k.w
        })
        return this.writeLines(pageIndex, para, lines, runStyles, baselines)
      }
      if (isNew) write()
      else
        holdLinks(this.doc, this.doc.loadPage(pageIndex), (links) => {
          this.redactParagraph(pageIndex, para, move)
          const placed = write()
          // 排版时缺字的已经去掉，所以新文字按实际写上去的字算
          const next = empty ? [] : layoutChars.filter((c) => c.ch !== SPACER && !/\s/.test(c.ch)).map((c) => c.ch)
          if (links.length) followText(links, para, next, placed, move ? { region: move.region, delta: move.delta } : null)
        })
      if (move && piece) {
        const page = this.doc.loadPage(pageIndex)
        appendContent(this.doc, page.getObject(), this.placePiece(page, piece, mupdf.Matrix.translate(0, move.delta)))
      }
      this.doc.endOperation()
    } catch (e) {
      this.doc.abandonOperation()
      throw e
    }
    this.paraCache.delete(pageIndex)
    this.imageCache.delete(pageIndex)
    this.dropText(pageIndex)

    const moved = plan && !plan.blocked ? plan.members.length : 0
    return {
      applied: true,
      extraLines: 0,
      compressScale: null,
      compressed: scale,
      lines: lines.length,
      overflow: !!plan?.blocked,
      shrink,
      moved,
      movedBy: moved ? plan!.delta : 0,
      shiftBlocked: plan?.blocked ?? "",
      fonts: [...resolved.values()].map((e) => ({ style: e.style, face: e.r.face.fullZh || e.r.face.full || e.r.face.family, fallbackChars: e.fallback, substituted: e.r.substituted })),
      synthBold: runStyles.some((r) => r.synthBold),
      missingChars: missing,
    }
  }

  /**
   * 计算段落高度变化后，下方需要移动的内容：同一栏里、紧接着的段落，
   * 遇到线条 / 图片 / 色块、跨栏内容或很大的空白（页脚）就停下。
   */
  private planShift(pageIndex: number, para: Paragraph, newBottom: number | null): ShiftPlan {
    const { paragraphs, obstacles } = this.paragraphs(pageIndex)
    const colL = Math.min(para.left, para.bbox[0])
    const colR = Math.max(para.right, para.bbox[2])
    const xOverlap = (b: Rect4) => Math.min(b[2], colR) - Math.max(b[0], colL)
    // 行距紧的时候上下两行的字框会有一点重叠：看基线
    const base = para.lines[para.lines.length - 1].baseline
    const under = (p: Paragraph) => p.bbox[1] >= para.bbox[3] - 1 || p.lines[0].baseline - base > para.size * 0.8
    const below = paragraphs.filter((p) => p.id !== para.id && under(p)).sort((a, b) => a.bbox[1] - b.bbox[1])
    const inCol = below.filter((p) => xOverlap(p.bbox) > (p.bbox[2] - p.bbox[0]) * 0.5)
    // 障碍：线条/图片（包住本段的背景色块除外）、横跨本栏但不属于本栏的段落
    const obs: Rect4[] = obstacles.filter((o) => xOverlap(o) > 0 && o[3] > para.bbox[3] && !(o[1] <= para.bbox[1] + 1 && o[3] >= para.bbox[3] - 1))
    for (const p of below) if (!inCol.includes(p) && xOverlap(p.bbox) > 0) obs.push(p.bbox)

    const members: Paragraph[] = []
    let bottom = para.bbox[3]
    // 下边界：不占用页面下边距（按约 2.5 厘米估计）；原有内容本来就更靠下时以原有内容为准
    const contentBottom = Math.max(...paragraphs.map((p) => p.bbox[3]))
    let limit = Math.max(contentBottom, this.pageBounds(pageIndex)[3] - 72)
    for (const p of inCol) {
      const gap = p.bbox[1] - bottom
      if (gap > Math.max(p.size * 4, 40) || obs.some((o) => o[1] < p.bbox[3] && o[3] > bottom)) {
        limit = Math.min(limit, p.bbox[1])
        break
      }
      members.push(p)
      bottom = p.bbox[3]
    }
    for (const o of obs) if (o[1] >= bottom - 0.5) limit = Math.min(limit, o[1])

    // 整段删除时下方内容上移到本段原来的位置；否则按新的段落底部计算
    const delta = newBottom === null ? (members.length ? -(members[0].bbox[1] - para.bbox[1]) : 0) : newBottom - para.bbox[3]
    // 本段（以及要跟着下移的内容）最多还能往下长多少
    // （下方内容已经贴着页面底部时为 0：不能再长，但原样大小总是放得下）
    const room = Math.max(0, limit - 1 - bottom)
    if (Math.abs(delta) < 0.5 || !members.length) return { members: [], region: [0, 0, 0, 0], core: [0, 0, 0, 0], delta, room }

    const x0 = Math.min(colL, ...members.map((m) => m.bbox[0])) - 2
    const x1 = Math.max(colR, ...members.map((m) => m.bbox[2])) + 2
    const y0 = (para.bbox[3] + members[0].bbox[1]) / 2
    const y1 = Math.min(bottom + 2, (bottom + limit) / 2)
    const lines = members.flatMap((m) => m.lines)
    const top = Math.min(...lines.map((l) => l.bbox[1]))
    const end = Math.max(...lines.map((l) => l.bbox[3]))
    return { members, region: [x0, y0, x1, y1], core: [x0, Math.min(y0, top), x1, Math.max(y1, end)], delta, room }
  }

  /** 截取页面上 region 区域内的文字（保留原字体） */
  private captureRegion(pageIndex: number, region: Rect4): Piece {
    const page = this.doc.loadPage(pageIndex)
    const pageObj = page.getObject()
    const mb = pageObj.getInheritable("MediaBox")
    const mediabox = [0, 1, 2, 3].map((i) => mb.get(i).asNumber()) as mupdf.Rect
    // 资源复制两层，避免临时页面上的 redaction 改到原页面共用的资源
    const res = this.doc.newDictionary()
    const src = pageObj.getInheritable("Resources")
    if (!src.isNull())
      src.forEach((v, k) => {
        const r = v.resolve()
        if (r.isDictionary()) {
          const d = this.doc.newDictionary()
          r.forEach((vv, kk) => d.put(kk, vv))
          res.put(k, d)
        } else res.put(k, v)
      })
    // 不带 OCR 文字层（它不跟着移动；文字层按原位置保留）
    const tmpRef = this.doc.addPage(mediabox, 0, res, readContents(pageObj, true) as unknown as string)
    this.doc.insertPage(-1, tmpRef)
    const ti = this.doc.countPages() - 1
    try {
      const tp = this.doc.loadPage(ti)
      const toTmp = mupdf.Matrix.concat(mupdf.Matrix.invert(page.getTransform()), tp.getTransform())
      // 留一点余量：碰到边的字也会被删
      const [rx0, ry0, rx1, ry1] = transformRect([region[0] - 0.3, region[1] - 0.3, region[2] + 0.3, region[3] + 0.3], toTmp)
      // 页面外面也可能有（看不见的）字，一起去掉
      const far = 1e4
      const [px0, py0, px1, py1] = tp.getBounds()
      const [bx0, by0, bx1, by1] = [px0 - far, py0 - far, px1 + far, py1 + far]
      const quads: number[][] = []
      const add = (a: number, b: number, c: number, d: number) => {
        if (c - a > 0.1 && d - b > 0.1) quads.push([a, b, c, b, a, d, c, d])
      }
      add(bx0, by0, bx1, ry0)
      add(bx0, ry1, bx1, by1)
      add(bx0, ry0, rx0, ry1)
      add(rx1, ry0, bx1, ry1)
      const wipe = (qs: number[][], images: number, art: number, text: number) => {
        const annot = tp.createAnnotation("Redact")
        annot.setRect([bx0, by0, bx1, by1])
        annot.setQuadPoints(qs as unknown as mupdf.Quad[])
        annot.applyRedaction(0, images as 0, art as 0, text as 0)
      }
      // 只要文字：要移动的范围里本来就没有线条、图片（有的话不会移动），铺在底下的大色块留在原处
      wipe([[bx0, by0, bx1, by0, bx0, by1, bx1, by1]], mupdf.PDFPage.REDACT_IMAGE_REMOVE, mupdf.PDFPage.REDACT_LINE_ART_REMOVE_IF_TOUCHED, mupdf.PDFPage.REDACT_TEXT_NONE)
      if (quads.length) wipe(quads, mupdf.PDFPage.REDACT_IMAGE_NONE, mupdf.PDFPage.REDACT_LINE_ART_NONE, mupdf.PDFPage.REDACT_TEXT_REMOVE)
      const tpObj = this.doc.loadPage(ti).getObject()
      const own = tpObj.get("Resources")
      return { content: cleanContent(readContents(tpObj), own), res: own, box: mediabox }
    } finally {
      this.doc.deletePage(ti)
    }
  }

  /**
   * 把截取下来的文字按 move（页面坐标）变换后画到页面上的内容。
   * 直接并进页面内容，不包成图形（Form XObject）：同一页改很多次时图形会一层套一层，数量成倍增长
   */
  private placePiece(page: mupdf.PDFPage, piece: Piece, move: mupdf.Matrix): Uint8Array {
    const res = ownResources(this.doc, page.getObject())
    const ctm = page.getTransform()
    const m = mupdf.Matrix.concat(mupdf.Matrix.concat(ctm, move), mupdf.Matrix.invert(ctm))
    const f = (v: number) => (Math.abs(v) < 1e-6 ? "0" : v.toFixed(5).replace(/\.?0+$/, ""))
    let body = adoptContent(this.doc, piece.content, piece.res, res)
    if (!body) {
      // 内容结构不规整，没法直接并进来：包成图形
      let xo = res.get("XObject")
      if (xo.isNull()) {
        xo = this.doc.newDictionary()
        res.put("XObject", xo)
      }
      let i = 1
      while (!xo.get("PTX" + i).isNull()) i++
      xo.put("PTX" + i, this.doc.addStream(piece.content, { Type: "XObject", Subtype: "Form", BBox: piece.box, Resources: piece.res }))
      body = new TextEncoder().encode(`/PTX${i} Do`)
    }
    const enc = new TextEncoder()
    return joinBytes([enc.encode(`q ${m.map(f).join(" ")} cm`), body, enc.encode("Q")])
  }

  /** 用 redaction 删除段落文字：只删文字，不动图片和线条 */
  private redactParagraph(pageIndex: number, para: Paragraph, move?: ShiftPlan | null) {
    const page = this.doc.loadPage(pageIndex)
    const annot = page.createAnnotation("Redact")
    const quads: number[][] = []
    const others = this.paragraphs(pageIndex).paragraphs.filter((p) => p.id !== para.id).flatMap((p) => p.lines)
    for (const l of para.lines) {
      // 只覆盖每行中间一条带，避免误删上下相邻行的字
      const h = l.bbox[3] - l.bbox[1]
      let x0 = l.bbox[0] - 0.5
      let x1 = l.bbox[2] + 0.5
      // 左右紧挨着的别的字（字框和这一行有重叠）不能碰到：让开它，但仍要碰到自己的首尾字
      const first = l.chars[0]
      const last = l.chars[l.chars.length - 1]
      const right = (c: PChar) => c.wide ?? c.bbox[2]
      for (const o of others) {
        if (Math.abs(o.baseline - l.baseline) > l.size * 0.5 || o.ocr) continue
        for (const c of o.chars) {
          if (c.ox < first.ox && right(c) > x0) x0 = Math.min(right(c), right(first) - (right(first) - first.bbox[0]) * 0.3)
          if (c.ox > last.ox && c.bbox[0] < x1) x1 = Math.max(c.bbox[0], last.bbox[0] + (right(last) - last.bbox[0]) * 0.3)
        }
      }
      const y0 = l.bbox[1] + h * 0.3
      const y1 = l.bbox[3] - h * 0.3
      quads.push([x0, y0, x1, y0, x0, y1, x1, y1])
    }
    // 要移动的区域：原位置的文字也删掉（之后由复制出的 Form 在新位置绘制）。
    // 从第一行的中间到最后一行的中间，免得碰到上下没有移动的字
    let extra: Rect4 | undefined
    if (move) {
      const ls = move.members.flatMap((m) => m.lines)
      const mid = ls.map((l) => (l.bbox[1] + l.bbox[3]) / 2)
      extra = [move.region[0], Math.min(...mid) - 0.5, move.region[2], Math.max(...mid) + 0.5]
      quads.push([extra[0], extra[1], extra[2], extra[1], extra[0], extra[3], extra[2], extra[3]])
    }
    const all = extra ? [Math.min(para.bbox[0], extra[0]), Math.min(para.bbox[1], extra[1]), Math.max(para.bbox[2], extra[2]), Math.max(para.bbox[3], extra[3])] : para.bbox
    annot.setRect(all as unknown as mupdf.Rect)
    annot.setQuadPoints(quads as unknown as mupdf.Quad[])
    keepOcrLayer(this.doc, page, () => annot.applyRedaction(0, mupdf.PDFPage.REDACT_IMAGE_NONE, mupdf.PDFPage.REDACT_LINE_ART_NONE, mupdf.PDFPage.REDACT_TEXT_REMOVE))
    // 删完文字剩下的空壳清理掉（MuPDF 已把正文合成一个内容流）
    const pageObj = this.doc.loadPage(pageIndex).getObject()
    const list = contentStreams(pageObj)
    const body = list.filter((s) => !isOcrStream(s))
    if (body.length !== 1) return
    const arr = this.doc.newArray()
    for (const s of list) arr.push(s === body[0] ? this.doc.addStream(cleanContent(streamBytes(s), pageObj.getInheritable("Resources")), {}) : s)
    pageObj.put("Contents", arr)
  }

  private fontRef(rs: RunStyle): mupdf.PDFObject {
    // 撤销可能把之前加入的字体对象去掉了，所以每次都检查一下
    let ref = this.fontRefs.get(rs.face.id)
    if (!isLiveFont(ref)) {
      ref = embedFont(this.doc, rs.font)
      this.fontRefs.set(rs.face.id, ref)
    }
    return ref!
  }

  private writeLines(pageIndex: number, para: Paragraph, lines: ReturnType<typeof layoutParagraph>, runStyles: RunStyle[], baselines: number[]): PlacedGlyph[] {
    const page = this.doc.loadPage(pageIndex)
    const pageObj = page.getObject()
    const res = ownResources(this.doc, pageObj)
    let fontDict = res.get("Font")
    if (fontDict.isNull()) {
      fontDict = this.doc.newDictionary()
      res.put("Font", fontDict)
    }
    const used = new Set<string>()
    fontDict.forEach((_v, k) => used.add(String(k)))
    const names = new Map<string, string>()
    const nameFor = (rs: RunStyle) => {
      let n = names.get(rs.face.id)
      if (!n) {
        let i = 1
        while (used.has("PTF" + i)) i++
        n = "PTF" + i
        used.add(n)
        fontDict.put(n, this.fontRef(rs))
        names.set(rs.face.id, n)
      }
      return n
    }

    // 伪粗体的描边线宽：用 ExtGState（/LW）设置。直接写 w 操作符会在之后的 redaction 内容过滤中被丢掉。
    let gsDict = res.get("ExtGState")
    if (gsDict.isNull()) {
      gsDict = this.doc.newDictionary()
      res.put("ExtGState", gsDict)
    }
    const gsUsed = new Set<string>()
    gsDict.forEach((_v, k) => gsUsed.add(String(k)))
    const gsNames = new Map<string, string>()
    const boldGs = (lwPt: number) => {
      const lw = lwPt.toFixed(3)
      let n = gsNames.get(lw)
      if (!n) {
        let i = 1
        while (gsUsed.has("PTB" + i)) i++
        n = "PTB" + i
        gsUsed.add(n)
        gsDict.put(n, this.doc.addObject({ Type: "ExtGState", LW: Number(lw) }))
        gsNames.set(lw, n)
      }
      return n
    }

    const inv = mupdf.Matrix.invert(page.getTransform())
    const f = (v: number) => (Math.abs(v) < 1e-6 ? "0" : v.toFixed(3).replace(/\.?0+$/, ""))
    const enc = new TextEncoder()
    const out: (string | Uint8Array)[] = []
    const placed: PlacedGlyph[] = []
    lines.forEach((line, li) => {
      if (!line.chars.length) return
      const baseline = baselines[li]
      let x0: number
      // 没改动的行：按原来的宽度（字距相差太多时不管，按正常排）
      const n = line.chars.length
      const tsp = line.target !== undefined && n > 1 ? (line.target - line.width) / (n - 1) : NaN
      const useTarget = Number.isFinite(tsp) && Math.abs(tsp) < para.size * 0.6
      // 收紧了字距的行，实际宽度就是可用宽度
      const lw = useTarget ? line.target! : line.squeezed ? para.right - para.left - line.indent : line.width
      if (para.align === "center") x0 = (para.left + para.right) / 2 - lw / 2
      else if (para.align === "right") x0 = para.right - lw
      else x0 = para.left + line.indent
      const spacing = useTarget ? tsp : para.align === "justify" || line.squeezed ? justifySpacing(line, para.right - para.left) : 0
      line.chars.forEach((c, i) => {
        if (c.ch === SPACER || /\s/.test(c.ch)) return
        const x = x0 + c.x + i * spacing
        placed.push({ n: placed.length, line: li, x0: x, x1: x + c.w, baseline, size: runStyles[c.style].size })
      })
      // 按样式分组输出
      let k = 0
      while (k < line.chars.length) {
        if (line.chars[k].ch === SPACER) {
          k++
          continue
        }
        const ri = line.chars[k].style
        let e = k
        const rs = runStyles[ri]
        if (rs.keep) {
          // 原样搬过去的字：以基线上的原点对齐，字号变了跟着缩放
          const { src, piece } = rs.keep
          const s = rs.size / rs.baseSize
          const x = x0 + line.chars[k].x + k * spacing
          out.push(this.placePiece(page, piece!, [s, 0, 0, s, x - src.ox * s, baseline - src.oy * s]))
          k++
          continue
        }
        const adv = (c: { ch: string }) => rs.font.advanceGlyph(rs.font.encodeCharacter(c.ch.codePointAt(0)!)) * rs.size * rs.hscale
        // 挤压过的标点处另起一段（位置和字体本身的字宽对不上）
        while (
          e < line.chars.length &&
          line.chars[e].style === ri &&
          line.chars[e].ch !== SPACER &&
          (e === k || Math.abs(line.chars[e].x - line.chars[e - 1].x - adv(line.chars[e - 1])) < 0.01)
        )
          e++
        const x = x0 + line.chars[k].x + k * spacing
        const m = mupdf.Matrix.concat([1, 0, 0, -1, x, baseline], inv)
        const gids = line.chars.slice(k, e).map((c) => rs.font.encodeCharacter(c.ch.codePointAt(0)!))
        const hex = gids.map((g) => g.toString(16).padStart(4, "0")).join("")
        noteGlyphs(this.doc, this.fontRef(rs), gids.map((g, j) => [g, line.chars[k + j].ch] as [number, string]))
        const [r, g, b] = rs.color
        // 伪粗体：描边线宽为字号的 3%；轻微加粗：按样式里的比例
        const lw = rs.synthBold ? rs.size * 0.03 : rs.stroke * rs.size
        if (lw > 0) out.push(`q /${boldGs(lw)} gs ${f(r)} ${f(g)} ${f(b)} RG`)
        out.push("BT")
        out.push(`/${nameFor(rs)} ${f(rs.size)} Tf`)
        out.push(`${f(r)} ${f(g)} ${f(b)} rg`)
        out.push(lw > 0 ? "2 Tr" : "0 Tr")
        // 横向缩放也作用在字距上，字距要除回去
        out.push(`${f(rs.hscale * 100)} Tz`)
        out.push(`${f(spacing / rs.hscale)} Tc`)
        out.push(`${m.map(f).join(" ")} Tm`)
        out.push(`<${hex}> Tj`)
        out.push("ET")
        if (lw > 0) out.push("Q")
        k = e
      }
    })
    if (out.length) appendContent(this.doc, pageObj, joinBytes(out.map((v) => (typeof v === "string" ? enc.encode(v) : v))))
    return placed
  }

  canUndo() {
    return this.doc.canUndo()
  }
  canRedo() {
    return this.doc.canRedo()
  }
  undo() {
    if (!this.doc.canUndo()) return
    this.doc.undo()
    this.afterHistoryChange()
  }
  redo() {
    if (!this.doc.canRedo()) return
    this.doc.redo()
    this.afterHistoryChange()
  }
  private afterHistoryChange() {
    this.paraCache.clear()
    this.imageCache.clear()
    this.dropText()
    this.fontRefs.clear()
  }

  // ---- 图片编辑 ----

  private imageCache = new Map<number, ImageInfo[]>()

  /** 运行一个绘制过程，按顺序回调其中的图片；fn 返回 true 时停止 */
  private runImages(run: (dev: mupdf.Device) => void, fn: (k: number, image: mupdf.Image, ctm: mupdf.Matrix) => boolean | void) {
    let k = 0
    let stop = false
    const dev = new mupdf.Device({
      fillImage(image, ctm) {
        if (stop) return
        if (fn(k++, image, ctm) === true) stop = true
      },
    })
    try {
      run(dev)
    } finally {
      dev.close()
      dev.destroy()
    }
  }

  /** 页面上的批注和表单控件（签名域等），按 kind 取 */
  private annotList(page: mupdf.PDFPage, kind: "annot" | "widget"): mupdf.PDFAnnotation[] {
    return kind === "annot" ? page.getAnnotations() : page.getWidgets()
  }

  /**
   * 页面上的图片：正文里的、批注（如图章批注）外观里的、表单控件（如电子签章的签名域）外观里的。
   * 公文的红章常常是批注或签名域，不在正文里，编辑时要改批注本身。
   */
  images(pageIndex: number): ImageInfo[] {
    let list = this.imageCache.get(pageIndex)
    if (list) return list
    const out: ImageInfo[] = []
    const page = this.doc.loadPage(pageIndex)
    const add = (kind: ImageInfo["kind"], ref: number, signed: boolean, sub: string) => (k: number, image: mupdf.Image, ctm: mupdf.Matrix) => {
      out.push({ id: out.length, kind, ref, local: k, signed, sub, bbox: transformRect([0, 0, 1, 1], ctm), w: image.getWidth(), h: image.getHeight() })
    }
    const subOf = (a: mupdf.PDFAnnotation) => {
      const v = a.getObject().get("Subtype")
      return v.isName() ? v.asName() : ""
    }
    this.runImages((dev) => page.runPageContents(dev, mupdf.Matrix.identity), add("content", -1, false, ""))
    page.getAnnotations().forEach((a, ai) => this.runImages((dev) => a.run(dev, mupdf.Matrix.identity), add("annot", ai, false, subOf(a))))
    page.getWidgets().forEach((w, wi) => {
      const o = w.getObject()
      const sig = w.getFieldType() === "signature"
      const signed = sig && !o.get("V").isNull()
      this.runImages((dev) => w.run(dev, mupdf.Matrix.identity), add("widget", wi, signed, sig ? "Sig" : subOf(w)))
    })
    this.imageCache.set(pageIndex, out)
    return out
  }

  private imageInfo(pageIndex: number, id: number): ImageInfo {
    const info = this.images(pageIndex).find((x) => x.id === id)
    if (!info) throw new Error("图片不存在（页面可能已经改变）")
    return info
  }

  private withImage<T>(pageIndex: number, id: number, fn: (image: mupdf.Image, ctm: mupdf.Matrix) => T): T {
    const info = this.imageInfo(pageIndex, id)
    const page = this.doc.loadPage(pageIndex)
    const run =
      info.kind === "content"
        ? (dev: mupdf.Device) => page.runPageContents(dev, mupdf.Matrix.identity)
        : (dev: mupdf.Device) => this.annotList(page, info.kind as "annot" | "widget")[info.ref].run(dev, mupdf.Matrix.identity)
    let result: { v: T } | null = null
    this.runImages(run, (k, image, ctm) => {
      if (k !== info.local) return
      result = { v: fn(image, ctm) }
      return true
    })
    if (!result) throw new Error("图片不存在（页面可能已经改变）")
    return (result as { v: T }).v
  }

  /** 删除图片所在的批注；签名域还要从表单字段列表里去掉 */
  private deleteAnnotOf(pageIndex: number, info: ImageInfo) {
    const page = this.doc.loadPage(pageIndex)
    const annot = this.annotList(page, info.kind as "annot" | "widget")[info.ref]
    if (info.kind === "widget") {
      const num = annot.getObject().asIndirect()
      const fields = this.doc.getTrailer().get("Root").get("AcroForm").get("Fields")
      if (fields.isArray()) {
        for (let i = fields.length - 1; i >= 0; i--) if (fields.get(i).asIndirect() === num) fields.delete(i)
      }
    }
    page.deleteAnnotation(annot)
  }

  /**
   * 移动 / 缩放批注：先直接改它在页面上的矩形（外观随之缩放，不重新生成外观），
   * 再重新绘制检查图片是否真的到了新位置。有些批注改 /Rect 不起作用（例如外观由阅读器
   * 按其他属性重新生成），这时把批注的整个外观按新位置画进正文，并删掉原批注。
   */
  private moveAnnotOf(pageIndex: number, info: ImageInfo, to: Rect4, forceFlatten = false): boolean {
    const page = this.doc.loadPage(pageIndex)
    const annot = this.annotList(page, info.kind as "annot" | "widget")[info.ref]
    const b = info.bbox
    const sx = (to[2] - to[0]) / Math.max(b[2] - b[0], 1e-6)
    const sy = (to[3] - to[1]) / Math.max(b[3] - b[1], 1e-6)
    const t = mupdf.Matrix.concat(mupdf.Matrix.concat(mupdf.Matrix.translate(-b[0], -b[1]), mupdf.Matrix.scale(sx, sy)), mupdf.Matrix.translate(to[0], to[1]))
    const inv = mupdf.Matrix.invert(page.getTransform())
    const obj = annot.getObject()
    const oldRect = obj.get("Rect")
    if (!oldRect.isArray() || oldRect.length < 4) throw new Error("这个批注没有位置矩形（/Rect），无法移动")
    const oldRectCopy = [0, 1, 2, 3].map((i) => oldRect.get(i).asNumber())
    // 直接读 /Rect：mupdf 对部分批注类型（如 Screen 屏幕批注）的 getRect() 会报错
    const r0: Rect4 = [Math.min(oldRectCopy[0], oldRectCopy[2]), Math.min(oldRectCopy[1], oldRectCopy[3]), Math.max(oldRectCopy[0], oldRectCopy[2]), Math.max(oldRectCopy[1], oldRectCopy[3])]
    const newRect = transformRect(transformRect(transformRect(r0, page.getTransform()), t), inv)
    if (!forceFlatten) {
      obj.put("Rect", newRect.map((v) => Math.round(v * 1000) / 1000))
      if (this.annotImageAt(pageIndex, info, to)) return false
      // 改 /Rect 没有效果：恢复原值，改用"画进正文"
      obj.put("Rect", oldRectCopy)
    }
    this.flattenAnnotTo(pageIndex, info, newRect)
    return true
  }

  /** 重新绘制批注，看它里面的图片是否在目标位置（容差 1.5 磅） */
  private annotImageAt(pageIndex: number, info: ImageInfo, to: Rect4): boolean {
    const page = this.doc.loadPage(pageIndex)
    const annot = this.annotList(page, info.kind as "annot" | "widget")[info.ref]
    let ok = false
    this.runImages(
      (dev) => annot.run(dev, mupdf.Matrix.identity),
      (k, _img, ctm) => {
        if (k !== info.local) return
        const r = transformRect([0, 0, 1, 1], ctm)
        ok = r.every((v, i) => Math.abs(v - to[i]) < 1.5)
        return true
      },
    )
    return ok
  }

  /**
   * 把批注的外观（/AP /N 的 Form）按新位置画进页面正文，然后删掉批注。
   * 放置方式与阅读器绘制批注相同：外观 BBox 经过其 /Matrix 后，映射到新的矩形 rectPdf（PDF 坐标）。
   */
  private flattenAnnotTo(pageIndex: number, info: ImageInfo, rectPdf: Rect4) {
    const page = this.doc.loadPage(pageIndex)
    const annot = this.annotList(page, info.kind as "annot" | "widget")[info.ref]
    const obj = annot.getObject()
    let ap = obj.get("AP").get("N")
    if (!ap.isNull() && !ap.isStream()) ap = ap.get(obj.get("AS")) // 有多种状态的外观，取当前状态
    if (ap.isNull() || !ap.isStream()) throw new Error("这个批注没有可用的外观，无法移动")
    const bb = ap.get("BBox")
    const box = [0, 1, 2, 3].map((i) => bb.get(i).asNumber())
    const mm = ap.get("Matrix")
    const m = mm.isArray() ? ([0, 1, 2, 3, 4, 5].map((i) => mm.get(i).asNumber()) as mupdf.Matrix) : mupdf.Matrix.identity
    const tb = transformRect(box, m)
    const sx = (rectPdf[2] - rectPdf[0]) / Math.max(tb[2] - tb[0], 1e-6)
    const sy = (rectPdf[3] - rectPdf[1]) / Math.max(tb[3] - tb[1], 1e-6)
    const cm: mupdf.Matrix = [sx, 0, 0, sy, rectPdf[0] - tb[0] * sx, rectPdf[1] - tb[1] * sy]
    const pageObj = page.getObject()
    const res = ownResources(this.doc, pageObj)
    let xo = res.get("XObject")
    if (xo.isNull()) {
      xo = this.doc.newDictionary()
      res.put("XObject", xo)
    }
    let i = 1
    while (!xo.get("PTA" + i).isNull()) i++
    xo.put("PTA" + i, ap)
    const f = (v: number) => (Math.abs(v) < 1e-6 ? "0" : v.toFixed(4).replace(/\.?0+$/, ""))
    appendContent(this.doc, pageObj, `q ${cm.map(f).join(" ")} cm /PTA${i} Do Q\n`)
    this.deleteAnnotOf(pageIndex, info)
  }

  /**
   * 移动后自检：重新列出页面图片，确认同尺寸的图片到了目标位置、原位置不再有它。
   * 不满足就抛错（外层会撤回这次操作），错误里带上批注的结构信息，便于排查。
   */
  private checkMoved(pageIndex: number, info: ImageInfo, to: Rect4, diag: string) {
    this.imageCache.delete(pageIndex)
    const list = this.images(pageIndex).filter((x) => x.w === info.w && x.h === info.h)
    const near = (a: Rect4, b: Rect4, tol: number) => a.every((v, i) => Math.abs(v - b[i]) < tol)
    const arrived = list.some((x) => near(x.bbox, to, 2))
    const stayed = !near(info.bbox, to, 2) && list.some((x) => near(x.bbox, info.bbox, 2))
    if (arrived && !stayed) return
    const r = (b: Rect4) => "[" + b.map((v) => Math.round(v)).join(",") + "]"
    const where = list.map((x) => `${x.kind}${r(x.bbox)}`).join(" ") || "无"
    throw new Error(
      `移动没有生效，已撤回（${arrived ? "新位置有了，但原位置还留着一份" : "新位置没有出现这张图"}）。诊断：${diag}；目标${r(to)}；移动后同尺寸图片：${where}`,
    )
  }

  /** 批注的结构摘要（类型、标志、矩形、外观），用于移动失败时的诊断信息 */
  private annotDiag(pageIndex: number, info: ImageInfo): string {
    try {
      const page = this.doc.loadPage(pageIndex)
      const annot = this.annotList(page, info.kind as "annot" | "widget")[info.ref]
      const o = annot.getObject()
      const num = (v: mupdf.PDFObject) => (v.isNumber() ? String(Math.round(v.asNumber() * 10) / 10) : v.toString())
      const arr = (v: mupdf.PDFObject) => (v.isArray() ? "[" + Array.from({ length: v.length }, (_, i) => num(v.get(i))).join(",") + "]" : v.isNull() ? "无" : v.toString())
      const parts = [
        `${info.kind === "widget" ? "控件" : "批注"} ${o.get("Subtype").toString()}`,
        `F=${o.get("F").isNull() ? "无" : o.get("F").asNumber()}`,
        `Rect=${arr(o.get("Rect"))}`,
        `页面旋转=${page.getObject().getInheritable("Rotate").isNull() ? 0 : page.getObject().getInheritable("Rotate").asNumber()}`,
      ]
      const ap = o.get("AP")
      if (ap.isNull()) parts.push("无AP")
      else {
        const keys: string[] = []
        ap.forEach((_v, k) => keys.push(String(k)))
        parts.push(`AP键=${keys.join("/")}`)
        let n = ap.get("N")
        if (!n.isNull() && !n.isStream()) {
          const st: string[] = []
          n.forEach((_v, k) => st.push(String(k)))
          parts.push(`N为状态字典(${st.join("/")}) AS=${o.get("AS").toString()}`)
          n = n.get(o.get("AS"))
        }
        if (n.isStream()) parts.push(`BBox=${arr(n.get("BBox"))} Matrix=${arr(n.get("Matrix"))}`)
      }
      for (const k of ["IT", "Name", "Rotate", "Popup", "Parent", "OC"]) if (!o.get(k).isNull()) parts.push(`${k}=${o.get(k).isIndirect() ? "引用" : o.get(k).toString()}`)
      return parts.join(" ")
    } catch (e) {
      return "读取批注结构失败：" + (e as Error).message
    }
  }

  /** 测试用：强制走"画进正文"的移动方式 */
  moveImageFlatten(pageIndex: number, id: number, to: Rect4) {
    const info = this.imageInfo(pageIndex, id)
    if (info.kind === "content") throw new Error("只用于批注")
    this.imageOp(pageIndex, "移动图片", () => this.moveAnnotOf(pageIndex, info, to, true))
  }

  /**
   * 导出图片为 PNG。
   * ① PDF 里带透明背景的图片（如红章）颜色和透明度分开存：透明度在单独的遮罩（SMask）里，
   *   透明处的颜色数据通常是黑色。所以把遮罩合成为 PNG 的透明通道，否则会变成黑底。
   * ② 批注里的图片有时只是"形状"：外观先把它当软遮罩，再铺一层红色，图片本身是黑的。
   *   这时按屏幕上看到的样子（只画这个批注，透明背景）导出，否则会导出黑色的章。
   */
  exportImage(pageIndex: number, id: number): Uint8Array {
    const info = this.imageInfo(pageIndex, id)
    const { raw, ctm } = this.withImage(pageIndex, id, (image, ctm) => ({ raw: this.imageRGBA(image), ctm }))
    if (info.kind !== "content") {
      const seen = this.renderAnnotImage(pageIndex, info, ctm, raw.getWidth(), raw.getHeight())
      if (seen && looksDifferent(raw, seen)) return seen.asPNG().slice()
    }
    return raw.asPNG().slice()
  }

  /** 图片的像素：RGB + 透明通道（来自 SMask），预乘透明度（mupdf 的像素格式） */
  private imageRGBA(image: mupdf.Image): mupdf.Pixmap {
    let pix = image.toPixmap()
    if (!pix.getColorSpace()?.isRGB()) pix = pix.convertToColorSpace(mupdf.ColorSpace.DeviceRGB, !!pix.getAlpha())
    const w = pix.getWidth()
    const h = pix.getHeight()
    const src = pix.getPixels()
    const sn = pix.getNumberOfComponents()
    const mask = image.getMask()
    if (!mask && sn === 4) return pix
    let mp = mask?.toPixmap()
    if (mp && mp.getNumberOfComponents() - mp.getAlpha() > 1) mp = mp.convertToColorSpace(mupdf.ColorSpace.DeviceGray)
    const mw = mp?.getWidth() ?? 1
    const mh = mp?.getHeight() ?? 1
    const mn = mp?.getNumberOfComponents() ?? 1
    const mpx = mp?.getPixels()
    const out = new mupdf.Pixmap(mupdf.ColorSpace.DeviceRGB, [0, 0, w, h], true)
    const dst = out.getPixels()
    // 遮罩可能和图片尺寸不同：按比例取最近的点
    for (let y = 0; y < h; y++) {
      const my = Math.min(mh - 1, Math.floor((y * mh) / h))
      for (let x = 0; x < w; x++) {
        const mx = Math.min(mw - 1, Math.floor((x * mw) / w))
        const si = (y * w + x) * sn
        const di = (y * w + x) * 4
        let a = mpx ? mpx[(my * mw + mx) * mn] : 255
        if (sn === 4) a = Math.round((a * src[si + 3]) / 255)
        const c = sn === 4 ? 255 / Math.max(src[si + 3], 1) : 1 // 原图已预乘时先还原
        // asPNG 会把预乘的颜色还原，所以这里写入预乘后的值
        dst[di] = Math.round(Math.min(255, src[si] * c) * a / 255)
        dst[di + 1] = Math.round(Math.min(255, src[si + 1] * c) * a / 255)
        dst[di + 2] = Math.round(Math.min(255, src[si + 2] * c) * a / 255)
        dst[di + 3] = a
      }
    }
    return out
  }

  /** 按屏幕上的样子画出批注里这张图所在的区域（只画这个批注，透明背景），尺寸与原图一致 */
  private renderAnnotImage(pageIndex: number, info: ImageInfo, ctm: mupdf.Matrix, w: number, h: number): mupdf.Pixmap | null {
    try {
      const page = this.doc.loadPage(pageIndex)
      const annot = this.annotList(page, info.kind as "annot" | "widget")[info.ref]
      // 页面坐标 → 图片的单位方块 → 像素
      const m = mupdf.Matrix.concat(mupdf.Matrix.invert(ctm), mupdf.Matrix.scale(w, h))
      const pix = new mupdf.Pixmap(mupdf.ColorSpace.DeviceRGB, [0, 0, w, h], true)
      pix.clear()
      const dev = new mupdf.DrawDevice(mupdf.Matrix.identity, pix)
      try {
        annot.run(dev, m)
        dev.close()
      } finally {
        dev.destroy()
      }
      return pix
    } catch {
      return null
    }
  }

  /**
   * 删除图片：只删图片的 redaction（文字和线条不动）。
   * 加在这张图片上的链接：to 为 null（删除图片）时一起删掉，给出新位置时跟着移动，不给则留在原处；其他链接不受影响。
   */
  private redactImage(pageIndex: number, bbox: Rect4, to?: Rect4 | null) {
    const page = this.doc.loadPage(pageIndex)
    // 只覆盖图片中间部分，避免碰到相邻的图片
    const ix = Math.min((bbox[2] - bbox[0]) * 0.2, 6)
    const iy = Math.min((bbox[3] - bbox[1]) * 0.2, 6)
    const r: Rect4 = [bbox[0] + ix, bbox[1] + iy, bbox[2] - ix, bbox[3] - iy]
    holdLinks(this.doc, page, (links) => {
      const annot = page.createAnnotation("Redact")
      annot.setRect(r as unknown as mupdf.Rect)
      keepOcrLayer(this.doc, page, () => annot.applyRedaction(0, mupdf.PDFPage.REDACT_IMAGE_REMOVE, mupdf.PDFPage.REDACT_LINE_ART_NONE, mupdf.PDFPage.REDACT_TEXT_NONE))
      if (to === undefined) return
      const size = (q: Rect4) => (q[2] - q[0]) * (q[3] - q[1])
      const kx = to ? (to[2] - to[0]) / Math.max(bbox[2] - bbox[0], 1e-6) : 0
      const ky = to ? (to[3] - to[1]) / Math.max(bbox[3] - bbox[1], 1e-6) : 0
      for (const l of links) {
        const both = overlap(l.rect, bbox)
        // 大致盖住整张图的才算图片的链接（图片是整页背景时，上面那些小链接是文字的）
        if (both < size(l.rect) * 0.6 || both < size(bbox) * 0.5) continue
        l.pieces = to ? [[to[0] + (l.rect[0] - bbox[0]) * kx, to[1] + (l.rect[1] - bbox[1]) * ky, to[0] + (l.rect[2] - bbox[0]) * kx, to[1] + (l.rect[3] - bbox[1]) * ky]] : []
      }
    })
  }

  /**
   * 在页面上画一张图片。m 是"图片单位方块 → 页面坐标（y 向下）"的矩阵，采用 MuPDF 设备的约定：
   * (0,0) 是图片左上角。PDF 解析图片时会自己再乘一次上下翻转 [1,0,0,-1,0,1]，所以写入前先抵消它。
   */
  private drawImage(pageIndex: number, ref: mupdf.PDFObject, m: mupdf.Matrix) {
    const page = this.doc.loadPage(pageIndex)
    const pageObj = page.getObject()
    const res = ownResources(this.doc, pageObj)
    let xo = res.get("XObject")
    if (xo.isNull()) {
      xo = this.doc.newDictionary()
      res.put("XObject", xo)
    }
    let i = 1
    while (!xo.get("PTI" + i).isNull()) i++
    xo.put("PTI" + i, ref)
    const pm = mupdf.Matrix.concat(mupdf.Matrix.concat([1, 0, 0, -1, 0, 1], m), mupdf.Matrix.invert(page.getTransform()))
    const f = (v: number) => (Math.abs(v) < 1e-6 ? "0" : v.toFixed(4).replace(/\.?0+$/, ""))
    appendContent(this.doc, pageObj, `q ${pm.map(f).join(" ")} cm /PTI${i} Do Q\n`)
  }

  private imageOp<T>(pageIndex: number, name: string, fn: () => T): T {
    this.doc.beginOperation(name)
    try {
      const r = fn()
      this.doc.endOperation()
      return r
    } catch (e) {
      this.doc.abandonOperation()
      throw e
    } finally {
      this.paraCache.delete(pageIndex)
      this.imageCache.delete(pageIndex)
      this.dropText(pageIndex)
    }
  }

  deleteImage(pageIndex: number, id: number) {
    const info = this.imageInfo(pageIndex, id)
    this.imageOp(pageIndex, "删除图片", () => {
      if (info.kind === "content") this.redactImage(pageIndex, info.bbox, null)
      else this.deleteAnnotOf(pageIndex, info)
    })
  }

  /**
   * 移动 / 缩放：正文图片保持原方向重画到新位置；批注里的图片直接移动批注。
   * 返回 true 表示批注改为画进了正文（批注本身移动不了时）。
   */
  moveImage(pageIndex: number, id: number, to: Rect4): boolean {
    const info = this.imageInfo(pageIndex, id)
    const b = info.bbox
    return this.imageOp(pageIndex, "移动图片", () => {
      if (info.kind !== "content") {
        const diag = this.annotDiag(pageIndex, info)
        const flattened = this.moveAnnotOf(pageIndex, info, to)
        this.checkMoved(pageIndex, info, to, diag + (flattened ? "；已尝试画进正文" : "；已改 /Rect"))
        return flattened
      }
      const { ref, ctm } = this.withImage(pageIndex, id, (image, ctm) => ({ ref: this.doc.addImage(image), ctm }))
      this.redactImage(pageIndex, b, to)
      const sx = (to[2] - to[0]) / Math.max(b[2] - b[0], 1e-6)
      const sy = (to[3] - to[1]) / Math.max(b[3] - b[1], 1e-6)
      const t = mupdf.Matrix.concat(mupdf.Matrix.concat(mupdf.Matrix.translate(-b[0], -b[1]), mupdf.Matrix.scale(sx, sy)), mupdf.Matrix.translate(to[0], to[1]))
      this.drawImage(pageIndex, ref, mupdf.Matrix.concat(ctm, t))
      return false
    })
  }

  /** 替换：新图片按原位置等比缩放、居中放入正文（原来是批注的，删掉批注） */
  replaceImage(pageIndex: number, id: number, bytes: Uint8Array) {
    const info = this.imageInfo(pageIndex, id)
    let img: mupdf.Image
    try {
      img = new mupdf.Image(bytes)
    } catch {
      throw new Error("无法读取这张图片（支持 PNG、JPEG 等常见格式）")
    }
    const b = info.bbox
    this.imageOp(pageIndex, "替换图片", () => {
      const ref = this.doc.addImage(img)
      if (info.kind === "content") this.redactImage(pageIndex, b)
      else this.deleteAnnotOf(pageIndex, info)
      const bw = b[2] - b[0]
      const bh = b[3] - b[1]
      const k = Math.min(bw / img.getWidth(), bh / img.getHeight())
      const w = img.getWidth() * k
      const h = img.getHeight() * k
      this.drawImage(pageIndex, ref, [w, 0, 0, h, b[0] + (bw - w) / 2, b[1] + (bh - h) / 2])
    })
  }

  // ---- 涂黑（真正删除内容） ----

  /**
   * 涂黑：删除区域内的文字、图片像素和线条，并盖上黑框。所有页面作为一步操作，可撤销。
   * 返回涂黑的区域数。
   */
  redact(areas: { page: number; rects: Rect4[] }[]): number {
    let n = 0
    this.doc.beginOperation("涂黑")
    try {
      // 有数字签名的文件打开时没有修正字框，这时要先修正，否则有的字删不掉
      if (this.signatureCount()) {
        mendType3(this.doc)
        mupdf.emptyStore()
        this.dropText()
      }
      for (const a of areas) {
        if (!a.rects.length) continue
        const page = this.doc.loadPage(a.page)
        for (const r of a.rects) {
          const annot = page.createAnnotation("Redact")
          annot.setRect(r as unknown as mupdf.Rect)
          n++
        }
        const linksBefore = linkObjects(page)
        // 线条只删完全落在框里的（碰到就删会把整条表格线甚至整个表格框删掉），其余部分被黑框盖住
        // OCR 文字层单独处理：框里的字删掉，其余保留（并保持可删除、可重新识别）
        keepOcrLayer(
          this.doc,
          page,
          () => page.applyRedactions(true, mupdf.PDFPage.REDACT_IMAGE_PIXELS, mupdf.PDFPage.REDACT_LINE_ART_REMOVE_IF_COVERED, mupdf.PDFPage.REDACT_TEXT_REMOVE),
          a.rects,
        )
        // 框里的链接 MuPDF 已从页面上去掉，但文档结构（无障碍标签）可能还引用着它，网址会留在文件里：把内容清空
        const left = new Set(linkObjects(page).map((l) => l.asIndirect()))
        for (const l of linksBefore) if (!left.has(l.asIndirect())) clearDict(l)
        this.paraCache.delete(a.page)
        this.imageCache.delete(a.page)
        this.dropText(a.page)
      }
      // 无障碍标签里的文字副本分不清对应哪几个字，涂过的页整页去掉（不影响显示、复制和搜索）
      const ids = areas.filter((a) => a.rects.length).map((a) => this.doc.findPage(a.page).asIndirect())
      if (ids.length) dropAltText(this.doc, new Set(ids), true)
      this.doc.endOperation()
    } catch (e) {
      this.doc.abandonOperation()
      throw e
    }
    return n
  }

  // ---- 阅读功能：书签、搜索、选取文字 ----

  /** 一页上的链接（目录跳转、网址） */
  links(i: number): LinkView[] {
    return pageLinks(this.doc, i)
  }

  private textCache = new Map<number, mupdf.StructuredText>()

  private stext(i: number): mupdf.StructuredText {
    let st = this.textCache.get(i)
    if (!st) {
      const page = this.doc.loadPage(i)
      st = page.toStructuredText(STEXT_OPTIONS)
      page.destroy()
      this.textCache.set(i, st)
      // 只缓存少量页面，避免大文件占用太多内存
      if (this.textCache.size > 30) {
        const [k, v] = this.textCache.entries().next().value!
        v.destroy()
        this.textCache.delete(k)
      }
    }
    return st
  }

  private dropText(page?: number) {
    for (const [k, v] of this.textCache) {
      if (page === undefined || k === page) {
        v.destroy()
        this.textCache.delete(k)
      }
    }
  }

  // ---- 页面操作（都记入撤销记录） ----

  private pageOp<T>(name: string, fn: () => T): T {
    this.doc.beginOperation(name)
    try {
      const r = fn()
      this.doc.endOperation()
      return r
    } catch (e) {
      this.doc.abandonOperation()
      throw e
    } finally {
      this.afterHistoryChange()
    }
  }

  /** 去重、排序并检查页码 */
  private pageList(pages: number[]): number[] {
    const n = this.pageCount
    const list = [...new Set(pages)].sort((a, b) => a - b)
    if (!list.length) throw new Error("没有选中页面")
    if (list.some((i) => !Number.isInteger(i) || i < 0 || i >= n)) throw new Error("页码超出范围")
    return list
  }

  deletePages(pages: number[]) {
    const list = this.pageList(pages)
    if (list.length >= this.pageCount) throw new Error("不能删除全部页面，至少要留一页")
    this.pageOp("删除页面", () => removePages(this.doc, list))
  }

  /** 旋转页面（改页面本身的 /Rotate，保存后生效）；delta 为 90 的倍数 */
  rotatePages(pages: number[], delta: number) {
    const list = this.pageList(pages)
    this.pageOp("旋转页面", () => {
      for (const i of list) {
        const obj = this.doc.loadPage(i).getObject()
        const cur = obj.getInheritable("Rotate")
        const r = cur.isNumber() ? cur.asNumber() : 0
        obj.put("Rotate", (((Math.round((r + delta) / 90) * 90) % 360) + 360) % 360)
      }
    })
  }

  /**
   * 把选中的页移到 to 之前（to 为原来的页序号；等于页数表示移到最后），选中的页保持原来的先后顺序。
   * 返回移动后它们的新位置（第一页的序号）；位置没变时返回 -1。
   */
  movePages(pages: number[], to: number): number {
    const list = this.pageList(pages)
    const n = this.pageCount
    const sel = new Set(list)
    const rest: number[] = []
    for (let i = 0; i < n; i++) if (!sel.has(i)) rest.push(i)
    const pos = rest.filter((i) => i < to).length
    const order = [...rest.slice(0, pos), ...list, ...rest.slice(pos)]
    if (order.every((v, i) => v === i)) return -1
    this.pageOp("移动页面", () => reorderPages(this.doc, order))
    return pos
  }

  /** 在 at 位置插入空白页，大小为 size（宽、高，磅） */
  insertBlank(at: number, size: [number, number], count = 1) {
    at = Math.max(0, Math.min(this.pageCount, at))
    this.pageOp("插入空白页", () => {
      for (let k = 0; k < count; k++) this.doc.insertPage(at + k, this.doc.addPage([0, 0, size[0], size[1]], 0, {}, ""))
    })
  }

  /** 插入另一个 PDF 的页面（pages 为空时插入全部）；返回插入的页数 */
  insertPDF(at: number, bytes: Uint8Array, password = "", pages: number[] = []): number {
    let src: mupdf.PDFDocument
    try {
      src = trackPages(new mupdf.PDFDocument(bytes))
    } catch {
      throw new Error("无法读取这个 PDF 文件")
    }
    try {
      if (src.needsPassword() && !src.authenticatePassword(password)) throw new Error(password ? "密码不正确" : "NEED_PASSWORD")
      const total = src.countPages()
      const list = pages.length ? pages.filter((i) => i >= 0 && i < total) : [...Array(total).keys()]
      if (!list.length) throw new Error("没有可插入的页面")
      at = Math.max(0, Math.min(this.pageCount, at))
      this.pageOp("插入页面", () => copyPages(this.doc, src, list, at))
      return list.length
    } finally {
      src.destroy()
    }
  }

  /**
   * 把图片插入为新页面：每张图一页，A4 大小（方向随图片），图片居中、按比例缩到页面内，
   * 不会放大到超过原始尺寸（按图片自带的分辨率，没有时按 96 dpi）；手机照片按 EXIF 方向摆正。
   */
  insertImages(at: number, files: Uint8Array[]) {
    const imgs = files.map((b, k) => ({ img: readImage(b, `第 ${k + 1} 张图片`), o: exifOrientation(b) }))
    at = Math.max(0, Math.min(this.pageCount, at))
    this.pageOp("插入图片页", () => {
      imgs.forEach(({ img, o }, k) => this.doc.insertPage(at + k, imagePage(this.doc, img, o, DEFAULT_IMAGE_PAGE)))
    })
  }

  /**
   * 裁剪页面（设置 /CropBox，只改可见区域，不删除内容）。
   * rect 为第 from 页上要保留的区域（页面显示坐标）；其他页按同样的上下左右页边距裁剪。
   * rect 为 null 时恢复为原始大小（CropBox = MediaBox）。返回实际裁剪的页数和因页面太小跳过的页数。
   */
  cropPages(pages: number[], from: number, rect: Rect4 | null): { done: number; skipped: number } {
    const list = this.pageList(pages)
    let done = 0
    let skipped = 0
    const box = (o: mupdf.PDFObject): Rect4 | null => {
      if (!o.isArray() || o.length < 4) return null
      const v = [0, 1, 2, 3].map((i) => o.get(i).asNumber())
      return [Math.min(v[0], v[2]), Math.min(v[1], v[3]), Math.max(v[0], v[2]), Math.max(v[1], v[3])]
    }
    const round = (r: Rect4) => r.map((v) => Math.round(v * 100) / 100)
    let margins: number[] | null = null
    if (rect) {
      const b = this.pageBounds(from)
      margins = [rect[0] - b[0], rect[1] - b[1], b[2] - rect[2], b[3] - rect[3]].map((v) => Math.max(0, v))
    }
    this.pageOp(rect ? "裁剪页面" : "恢复页面大小", () => {
      for (const i of list) {
        const page = this.doc.loadPage(i)
        const obj = page.getObject()
        const media = box(obj.getInheritable("MediaBox"))
        if (!media) {
          skipped++
          continue
        }
        if (!margins) {
          obj.put("CropBox", round(media))
          done++
          continue
        }
        const b = this.pageBounds(i)
        const keep: Rect4 = [b[0] + margins[0], b[1] + margins[1], b[2] - margins[2], b[3] - margins[3]]
        if (keep[2] - keep[0] < 10 || keep[3] - keep[1] < 10) {
          skipped++
          continue
        }
        // 显示坐标 → PDF 坐标，并限制在 MediaBox 内
        const r = transformRect(keep, mupdf.Matrix.invert(page.getTransform()))
        const c: Rect4 = [Math.max(r[0], media[0]), Math.max(r[1], media[1]), Math.min(r[2], media[2]), Math.min(r[3], media[3])]
        if (c[2] - c[0] < 10 || c[3] - c[1] < 10) {
          skipped++
          continue
        }
        obj.put("CropBox", round(c))
        done++
      }
      if (!done) throw new Error(rect ? "裁剪区域太小，或所选页面比这个区域小，没有页面被裁剪" : "没有可恢复的页面")
    })
    return { done, skipped }
  }

  /** 加水印（可撤销） */
  async watermark(pages: number[], spec: WatermarkSpec, image?: Uint8Array) {
    const list = this.pageList(pages)
    const assets = await prepareWatermark(spec, this.fonts, image)
    this.pageOp("添加水印", () => stampWatermark(this.doc, list, spec, assets))
  }

  /** 加页码 / 页眉页脚（可撤销） */
  async headerFooter(pages: number[], spec: HeaderFooterSpec) {
    const list = this.pageList(pages)
    const shaper = await prepareHeaderFooter(spec, this.fonts)
    this.pageOp("添加页码 / 页眉页脚", () => stampHeaderFooter(this.doc, list, spec, shaper))
  }

  /** 预览：把一页复制到临时文档，加上水印或页眉页脚后渲染成 PNG（不改当前文档） */
  async stampPreview(pageIndex: number, kind: "watermark" | "hf", spec: WatermarkSpec | HeaderFooterSpec, scale: number, image?: Uint8Array, k = 0) {
    return stampPreview(this.doc, pageIndex, kind, spec, this.fonts, scale, image, k)
  }

  /** 把选中的页提取为一个新的 PDF 文件（不改当前文档） */
  extractPages(pages: number[]): Uint8Array {
    const list = this.pageList(pages)
    const out = new mupdf.PDFDocument()
    try {
      copyPages(out, this.doc, list, 0)
      return saveBytes(out, "garbage,compress")
    } finally {
      out.destroy()
    }
  }

  /** 书签目录，展开成带层级的列表 */
  outline(): OutlineEntry[] {
    const out: OutlineEntry[] = flatOutline(this.doc).map((o) => ({ ...o, ref: 0 }))
    // 对应的书签对象（按同样的顺序遍历 /Outlines），编辑时用来沿用原来的跳转位置
    const refs: number[] = []
    const seen = new Set<number>()
    const walkObj = (first: mupdf.PDFObject) => {
      for (let it = first; it.isDictionary() && refs.length <= out.length; it = it.get("Next")) {
        const num = it.asIndirect()
        if (!num || seen.has(num)) break // 损坏的书签链（循环引用）
        seen.add(num)
        refs.push(num)
        walkObj(it.get("First"))
      }
    }
    const outlines = this.doc.getTrailer().get("Root").get("Outlines")
    if (outlines.isDictionary()) walkObj(outlines.get("First"))
    if (refs.length === out.length) out.forEach((o, i) => (o.ref = refs[i]))
    return out
  }

  /**
   * 按编辑后的书签列表（带层级）重写整个书签目录。ref 不为 0 的书签沿用原对象的跳转位置
   * （/Dest 或 /A）和颜色、样式；其余的跳到 page 页顶部。记入撤销记录。
   */
  setOutline(items: OutlineEntry[]) {
    this.pageOp("编辑书签", () =>
      writeOutline(
        this.doc,
        items.map((e) => ({ ...e, src: e.ref > 0 ? this.doc.newIndirect(e.ref).resolve() : undefined })),
      ),
    )
  }

  /** 在一页中搜索，返回每处结果的矩形（一处可能跨行，有多个矩形） */
  search(i: number, needle: string): Rect4[][] {
    // 不管空白：原文"2026 年度"（中英文之间的空格、排版留的空隙）搜"2026年度"也能找到，跨行的词也能找到；不分大小写
    const want = [...needle.replace(/\s+/g, "").toLowerCase()]
    if (!want.length) return []
    const chars: { c: string; r: Rect4; line: number }[] = []
    let line = 0
    const drawn = new Overprints<{ c: string; ox: number; oy: number }>()
    this.stext(i).walk({
      endLine: () => void line++,
      onChar: (c, o, f, size, q) => {
        if (/\s/.test(c) || drawn.twin({ c, ox: o[0], oy: o[1] }, size)) return
        chars.push({ c: (/[!-~\u4e00-\u9fff]/.test(c) ? c : fixChar(c, f.getName())).toLowerCase(), r: quadRect(q), line })
      },
    })
    const out: Rect4[][] = []
    for (let k = 0; k + want.length <= chars.length; k++) {
      if (want.some((c, j) => chars[k + j].c !== c)) continue
      // 同一行上的字合成一个矩形
      const rects: Rect4[] = []
      let cur: Rect4 | null = null
      let curLine = -1
      for (let j = k; j < k + want.length; j++) {
        const { r, line } = chars[j]
        if (cur && line === curLine) cur = [Math.min(cur[0], r[0]), Math.min(cur[1], r[1]), Math.max(cur[2], r[2]), Math.max(cur[3], r[3])]
        else {
          if (cur) rects.push(cur)
          cur = [...r] as Rect4
          curLine = line
        }
      }
      if (cur) rects.push(cur)
      out.push(rects)
      k += want.length - 1
    }
    return out
  }

  /**
   * 拖动选取：从点 a 到点 b 之间的文字。按版面的阅读顺序（而不是内容流的顺序）确定范围，
   * 这样改过的段落（新文字写在内容流末尾）复制时也在正确的位置。
   */
  select(i: number, a: [number, number], b: [number, number]): { rects: Rect4[]; text: string } {
    const order = readingOrder(this.paragraphs(i, true).paragraphs)
    // 按阅读顺序展开成字，记下所在的行
    const chars: { c: string; bbox: Rect4; line: number; para: number }[] = []
    let lineNo = 0
    order.forEach((p, pi) => {
      for (const l of p.lines) {
        for (const ch of l.chars) chars.push({ c: ch.c, bbox: ch.bbox, line: lineNo, para: pi })
        lineNo++
      }
    })
    if (!chars.length) return { rects: [], text: "" }
    // 离点最近的字：先看点所在的行（纵向落在行内），再看左右距离
    const nearest = (pt: [number, number]) => {
      let best = 0
      let bestD = Infinity
      chars.forEach((c, k) => {
        const dy = pt[1] < c.bbox[1] ? c.bbox[1] - pt[1] : pt[1] > c.bbox[3] ? pt[1] - c.bbox[3] : 0
        const dx = pt[0] < c.bbox[0] ? c.bbox[0] - pt[0] : pt[0] > c.bbox[2] ? pt[0] - c.bbox[2] : 0
        const d = dy * 4 + dx
        if (d < bestD) {
          bestD = d
          best = k
        }
      })
      // 点在字的右半边时，从下一个字算起（选取的是两字之间的位置）
      const c = chars[best]
      return pt[0] > (c.bbox[0] + c.bbox[2]) / 2 ? best + 1 : best
    }
    // 点在所有文字的上方 / 下方时，算作页首 / 页尾（框选整页时，右下角离最后一栏的末尾不一定最近）
    const top = Math.min(...chars.map((c) => c.bbox[1]))
    const bottom = Math.max(...chars.map((c) => c.bbox[3]))
    const at = (pt: [number, number]) => (pt[1] < top ? 0 : pt[1] > bottom ? chars.length : nearest(pt))
    let s = at(a)
    let e = at(b)
    if (s > e) [s, e] = [e, s]
    if (s === e) return { rects: [], text: "" }
    const sel = chars.slice(s, e)
    const rects: Rect4[] = []
    let text = ""
    sel.forEach((c, k) => {
      const prev = sel[k - 1]
      if (prev && prev.line !== c.line) text += "\n"
      text += c.c
      const r = rects[rects.length - 1]
      if (prev && prev.line === c.line && r) {
        r[0] = Math.min(r[0], c.bbox[0])
        r[1] = Math.min(r[1], c.bbox[1])
        r[2] = Math.max(r[2], c.bbox[2])
        r[3] = Math.max(r[3], c.bbox[3])
      } else rects.push([...c.bbox] as Rect4)
    })
    return { rects, text }
  }

  // ---- 批注（都记入撤销记录） ----

  private annotOp<T>(pageIndex: number, name: string, fn: (page: mupdf.PDFPage) => T): T {
    this.doc.beginOperation(name)
    try {
      const r = fn(this.doc.loadPage(pageIndex))
      this.doc.endOperation()
      return r
    } catch (e) {
      this.doc.abandonOperation()
      throw e
    } finally {
      this.imageCache.delete(pageIndex) // 图片列表里含批注里的图片
    }
  }

  annots(i: number): AnnotView[] {
    return annotList(this.doc.loadPage(i)).map(viewOf)
  }

  addMarkup(i: number, kind: MarkupKind, rects: Rect4[], style: AnnotStyle, author = ""): number {
    return this.annotOp(i, "添加" + MARKUP_LABELS[kind], (p) => addMarkup(p, kind, rects, style, author))
  }

  addShape(i: number, kind: ShapeKind, geom: ShapeGeom, style: AnnotStyle, author = ""): number {
    return this.annotOp(i, "添加" + SHAPE_LABELS[kind], (p) => addShape(p, kind, geom, style, author))
  }

  async moveAnnot(i: number, id: number, to: Rect4) {
    const a = findAnnot(this.doc.loadPage(i), id)
    if (a.getType() === "FreeText") {
      const v = viewOf(a)
      if (v.locked) throw new Error("这个批注已被锁定，不能移动")
      const b = v.bbox
      // 只是平移：直接挪外观；大小变了要重新排字
      if (Math.abs(to[2] - to[0] - (b[2] - b[0])) < 0.5 && Math.abs(to[3] - to[1] - (b[3] - b[1])) < 0.5)
        return this.annotOp(i, "移动批注", (p) => translateBox(p, findAnnot(p, id), to))
      return this.editTextBox(i, id, { rect: to }, "调整文本框")
    }
    this.annotOp(i, "移动批注", (p) => moveAnnot(this.doc, p, id, to))
  }

  async setAnnotStyle(i: number, id: number, style: AnnotStyle) {
    if (findAnnot(this.doc.loadPage(i), id).getType() === "FreeText") {
      const spec: Partial<TextBoxSpec> = {}
      if (style.color) spec.color = style.color
      if (style.opacity !== undefined) spec.opacity = style.opacity
      if (style.width !== undefined) spec.border = style.width > 0
      return this.editTextBox(i, id, { spec }, "修改批注")
    }
    const stamp = stampSpecOf(findAnnot(this.doc.loadPage(i), id))
    if (stamp && style.color) {
      // 文字图章换颜色：重新生成外观
      const spec = { ...stamp, color: style.color }
      const shaper = await makeShaper(this.fonts, spec.fontId, [spec.text, spec.sub])
      return this.annotOp(i, "修改批注", (p) => {
        setAnnotStyle(this.doc, p, id, style)
        writeStamp(this.doc, p, findAnnot(p, id), {}, spec, shaper, 1)
      })
    }
    this.annotOp(i, "修改批注", (p) => setAnnotStyle(this.doc, p, id, style))
  }

  /** 改备注文字；文本框改的是框里的文字 */
  async setAnnotContents(i: number, id: number, text: string) {
    if (findAnnot(this.doc.loadPage(i), id).getType() === "FreeText") return this.editTextBox(i, id, { text }, "修改文本框")
    this.annotOp(i, "修改备注", (p) => setAnnotContents(this.doc, p, id, text))
  }

  addNote(i: number, at: Point, text: string, style: AnnotStyle, author = ""): number {
    return this.annotOp(i, "添加便签", (p) => addNote(p, at, text, style, author))
  }

  /** 文本框：rect 的高度不够时向下加高 */
  async addTextBox(i: number, rect: Rect4, text: string, spec: TextBoxSpec, author = ""): Promise<number> {
    if (!text.trim()) throw new Error("文本框是空的")
    const shaper = await prepareBox(this.fonts, spec, text)
    return this.annotOp(i, "添加文本框", (p) => writeBox(this.doc, p, null, rect, text, spec, shaper, author).getObject().asIndirect())
  }

  async editTextBox(i: number, id: number, patch: { text?: string; spec?: Partial<TextBoxSpec>; rect?: Rect4 }, name = "修改文本框") {
    const a = findAnnot(this.doc.loadPage(i), id)
    const v = viewOf(a)
    if (v.locked) throw new Error("这个批注已被锁定，不能修改")
    const spec = { ...boxSpecOf(a, ""), ...patch.spec }
    const text = patch.text ?? a.getContents()
    if (!text.trim()) throw new Error("文本框是空的")
    const rect = patch.rect ?? v.bbox
    const shaper = await prepareBox(this.fonts, spec, text)
    this.annotOp(i, name, (p) => writeBox(this.doc, p, findAnnot(p, id), rect, text, spec, shaper))
  }

  /** 图片、签名、图片图章：bytes 是图片文件，name 记在批注的内容里（签名库、图章库里的名字） */
  addPicture(i: number, kind: PlaceKind, place: Placement, bytes: Uint8Array, opacity = 1, author = "", name = ""): number {
    const img = loadImage(bytes)
    return this.annotOp(i, "添加" + PLACE_LABELS[kind], (p) => addPicture(this.doc, p, kind, place, img, opacity, author, name).getObject().asIndirect())
  }

  /** 文字图章 */
  async addStamp(i: number, place: Placement, spec: StampSpec, opacity = 1, author = ""): Promise<number> {
    if (!spec.text.trim()) throw new Error("图章文字是空的")
    const shaper = await makeShaper(this.fonts, spec.fontId, [spec.text, spec.sub])
    return this.annotOp(i, "添加图章", (p) => writeStamp(this.doc, p, null, place, spec, shaper, opacity, author).getObject().asIndirect())
  }

  /** 全部页面的批注（批注列表用） */
  allAnnots(): AnnotEntry[] {
    const out: AnnotEntry[] = []
    for (let i = 0; i < this.pageCount; i++) for (const a of annotList(this.doc.loadPage(i))) out.push(entryOf(a, i))
    return out
  }

  /** 固化批注：ids 只用于一页（固化选中的批注）；不给时固化这些页上的全部批注 */
  flattenAnnots(pages: number[], ids?: number[]): { done: number; skipped: number } {
    const list = this.pageList(pages)
    if (ids && list.length !== 1) throw new Error("固化选中的批注时只能是一页")
    return this.pageOp("固化批注", () => {
      let done = 0
      let skipped = 0
      for (const i of list) {
        const r = flattenAnnots(this.doc, this.doc.loadPage(i), ids)
        done += r.done
        skipped += r.skipped
        this.imageCache.delete(i)
      }
      if (!done) throw new Error(skipped ? "这些批注没有外观，无法固化" : "没有可以固化的批注")
      return { done, skipped }
    })
  }

  // ---- 表单（填写记入撤销记录） ----

  /** 一页上的表单域 */
  fields(i: number): FieldView[] {
    return fieldList(this.doc.loadPage(i), this.doc)
  }

  /** 每页表单域的个数（没有表单时为空数组） */
  formCounts(): number[] {
    const af = this.doc.getTrailer().get("Root").get("AcroForm")
    if (!af.isDictionary() || !af.get("Fields").isArray() || af.get("Fields").length === 0) return []
    const out: number[] = []
    // 只数能填写的：电子签章（签名域）、按钮也是表单域，但没有可填的内容，不提示「表单」
    for (let i = 0; i < this.pageCount; i++) {
      const page = this.doc.loadPage(i)
      out.push(widgetList(page).filter(isFillable).length)
      page.destroy()
    }
    return out.some((n) => n) ? out : []
  }

  /** 表单外观用的字体：优先无衬线（微软雅黑、黑体） */
  private formFontId(): string {
    return this.fonts.fallbackChain({ font: "Microsoft YaHei", serif: false } as CharStyle)[0]?.id ?? ""
  }

  /** 填写文本框、下拉框、列表框（列表框多选时用换行分隔） */
  async setFieldValue(i: number, id: number, value: string): Promise<FieldView> {
    const w = findWidget(this.doc.loadPage(i), id)
    const kind = w.getFieldType()
    const texts = [value]
    if (kind === "listbox" || kind === "combobox") texts.push(...fieldList(this.doc.loadPage(i), this.doc).find((f) => f.id === id)!.options)
    const shaper = needsOwnAppearance(texts) ? await makeShaper(this.fonts, this.formFontId(), texts) : null
    return this.annotOp(i, "填写表单", (p) => {
      setFieldValue(this.doc, p, id, value, shaper)
      return fieldList(p, this.doc).find((f) => f.id === id)!
    })
  }

  /** 勾选 / 取消复选框，选中单选框 */
  toggleField(i: number, id: number) {
    this.annotOp(i, "填写表单", (p) => toggleField(p, id))
  }

  /** 文字里有中文时载入系统字体（自己生成表单外观用），否则 null */
  private async formShaper(texts: string[]) {
    return needsOwnAppearance(texts) ? makeShaper(this.fonts, this.formFontId(), texts) : null
  }

  private fieldView(i: number, id: number): FieldView {
    const v = this.fields(i).find((f) => f.id === id)
    if (!v) throw new Error("找不到这个表单域")
    return v
  }

  /** 添加表单域，返回控件编号 */
  async addField(i: number, kind: NewFieldKind, rect: Rect4, props: FieldProps = {}): Promise<number> {
    const shaper = await this.formShaper([props.value ?? "", ...(props.options ?? [])])
    return this.annotOp(i, "添加" + FIELD_LABELS[kind], (p) => addField(this.doc, p, kind, rect, props, shaper))
  }

  async setFieldProps(i: number, id: number, props: FieldProps): Promise<FieldView> {
    const cur = this.fieldView(i, id)
    const shaper = await this.formShaper([props.value ?? cur.value, ...(props.options ?? cur.options)])
    return this.annotOp(i, "修改表单域", (p) => {
      setFieldProps(this.doc, p, id, props, shaper)
      return fieldList(p, this.doc).find((f) => f.id === id)!
    })
  }

  async moveField(i: number, id: number, rect: Rect4) {
    const shaper = await this.formShaper(widgetTexts(findWidget(this.doc.loadPage(i), id)))
    this.annotOp(i, "移动表单域", (p) => moveField(this.doc, p, id, rect, shaper))
  }

  deleteField(i: number, id: number) {
    this.annotOp(i, "删除表单域", (p) => deleteField(this.doc, p, id))
  }

  /** 导出表单数据（域名 → 值） */
  exportForm(): FormData {
    return exportForm(this.doc)
  }

  async importForm(data: FormData) {
    const texts = Object.values(data).filter((v): v is string => typeof v === "string")
    const shaper = await this.formShaper(texts)
    return this.pageOp("导入表单数据", () => {
      const r = importForm(this.doc, data, shaper)
      // 什么也没填：抛出错误，操作作废，不留撤销记录
      if (!r.done) throw new Error(r.unknown.length ? "文件里的表单域名称和这个文档对不上" : "没有可以填写的表单域")
      return r
    })
  }

  async resetForm() {
    const shaper = await this.formShaper(fieldTexts(this.doc))
    const n = this.pageOp("重置表单", () => resetForm(this.doc, shaper))
    if (!n) throw new Error("没有表单域")
    return n
  }

  async flattenForm(pages: number[]) {
    const list = this.pageList(pages)
    const shaper = await this.formShaper(fieldTexts(this.doc))
    return this.pageOp("固化表单", () => {
      const r = flattenForm(this.doc, list, shaper)
      if (!r.done && !r.skipped) throw new Error("这些页上没有表单域")
      return r
    })
  }

  deleteAnnots(i: number, ids: number[]) {
    this.annotOp(i, "删除批注", (p) => deleteAnnots(p, ids))
  }

  // ---- OCR ----

  /** 页面上的文字情况：ocr = 已有 OCR 文字层；text = 有正文；none = 没有文字（扫描件） */
  ocrPageState(i: number) {
    return ocrPageState(this.doc, i)
  }

  /** 识别一页（不改文档）；rect：只识别页面上的这块区域（区域识别） */
  ocrPage(i: number, backend: OcrBackend, dict: string[], dpi = 200, rect?: Rect4): Promise<PageOcrLine[]> {
    return ocrRecognizePage(this.doc, i, backend, dict, dpi, rect)
  }

  /** 把识别结果写成不可见的文字层（一步撤销）；lines 为空的页只删掉旧的文字层 */
  ocrApply(results: { page: number; lines: PageOcrLine[] }[]) {
    if (!results.length) throw new Error("没有识别结果")
    this.pageList(results.map((r) => r.page))
    return this.pageOp("OCR 文字识别", () => {
      return applyOcr(this.doc, results)
    })
  }

  /**
   * 识别后编辑：把框里识别出的文字转成真实文字。
   * 删掉框里原有的文字（含 OCR 文字层），用纸张底色盖住图上的字，再按段放上文字（字号、行距、缩进按扫描件估计）。
   * texts：用户改过的文字（按段一行）。整个过程是一步操作，可撤销。
   */
  async ocrConvert(i: number, rect: Rect4, lines: PageOcrLine[], texts?: string[]): Promise<{ paras: number; chars: number }> {
    const blocks = ocrBlocks(lines, texts)
    if (!blocks.length) throw new Error("框里没有识别出文字")
    const page = this.doc.loadPage(i)
    const { bg, fg } = sampleColors(page, rect)
    // 要盖住的范围：每行文字的框（稍微放大），不超出用户框的范围
    const covers: Rect4[] = []
    for (const l of lines) {
      if (!l.chars.some((c) => c.ch.trim())) continue
      const xs = l.quad.map((p) => p[0])
      const ys = l.quad.map((p) => p[1])
      const h = Math.max(...ys) - Math.min(...ys)
      // 行首行尾多盖一点：识别给出的字的位置偏窄
      const r: Rect4 = [Math.max(rect[0], Math.min(...xs) - h * 0.6), Math.max(rect[1], Math.min(...ys) - h * 0.1), Math.min(rect[2], Math.max(...xs) + h * 0.6), Math.min(rect[3], Math.max(...ys) + h * 0.1)]
      if (r[2] > r[0] && r[3] > r[1]) covers.push(r)
    }
    // 原来的字有多少“墨”：转成的文字要差不多（扫描件的字常常比电脑字体粗）
    const inkBefore = inkStats(page, covers, bg, fg).mass
    let chars = 0
    this.doc.beginOperation("转成可编辑文字")
    try {
      // 1. 框里原有的文字（包括 OCR 文字层里的）删掉，避免搜索时重复
      holdLinks(this.doc, page, () => {
        const annot = page.createAnnotation("Redact")
        annot.setRect(rect as unknown as mupdf.Rect)
        keepOcrLayer(this.doc, page, () => annot.applyRedaction(0, mupdf.PDFPage.REDACT_IMAGE_NONE, mupdf.PDFPage.REDACT_LINE_ART_NONE, mupdf.PDFPage.REDACT_TEXT_REMOVE), [rect])
      })
      // 2. 盖住图上的字（不改图片本身：改像素要重新编码整张图，文件会大好几倍）。
      //    用页面上一条空白横带（纸张底纹）平铺，比纯色更像原来的纸；每一排随机错开，避免噪点排成竖线
      const pg = this.doc.loadPage(i)
      const inv = mupdf.Matrix.invert(pg.getTransform())
      const f = (v: number) => (Math.abs(v) < 1e-6 ? "0" : v.toFixed(3).replace(/\.?0+$/, ""))
      const cx0 = Math.min(...covers.map((r) => r[0]))
      const cx1 = Math.max(...covers.map((r) => r[2]))
      const bandX0 = cx0 - (cx1 - cx0) * 0.5
      const band = backgroundBand(pg, bandX0, cx1 + (cx1 - cx0) * 0.5, (rect[1] + rect[3]) / 2)
      const out: string[] = [`q ${bg.map(f).join(" ")} rg`]
      let name = ""
      if (band) name = addResource(this.doc, pg.getObject(), "XObject", "PTBG", this.doc.addImage(new mupdf.Image(band.jpeg)))
      for (const r of covers) {
        const [x0, y0, x1, y1] = transformRect(r, inv)
        const clip = `${f(x0)} ${f(y0)} ${f(x1 - x0)} ${f(y1 - y0)} re`
        if (!band) {
          out.push(`${clip} f`)
          continue
        }
        out.push(`q ${clip} W n ${clip} f`)
        for (let y = r[1]; y < r[3]; y += band.h * 0.999) {
          // 每一排随机左右错开：横带比要盖的地方宽就整条放下（没有接缝），否则横向平铺
          const xs: number[] = []
          if (band.w >= r[2] - r[0]) xs.push(r[2] - band.w + Math.random() * (band.w - (r[2] - r[0])))
          else for (let x = r[0] - Math.random() * band.w; x < r[2]; x += band.w * 0.999) xs.push(x)
          for (const x of xs) {
            const m = mupdf.Matrix.concat(mupdf.Matrix.concat([1, 0, 0, -1, 0, 1], [band.w, 0, 0, band.h, x, y]), inv)
            out.push(`q ${m.map(f).join(" ")} cm /${name} Do Q`)
          }
        }
        out.push("Q")
      }
      out.push("Q\n")
      appendContent(this.doc, pg.getObject(), out.join("\n"))
      this.paraCache.delete(i)
      this.imageCache.delete(i)
      this.dropText(i)
      // 3. 按段放上文字
      const covered = pg.getObject().get("Contents")
      const place = async (stroke: number) => {
        chars = 0
        for (const b of blocks) {
          const rich: RichChar[] = [...b.text].map((c) => ({ c, ov: { size: Math.round(b.size * 10) / 10, color: fg, ...(stroke ? { stroke } : {}) } }))
          await this.addTextBlock(i, { x: b.x, y: b.y, w: b.w, pitch: b.pitch, indent: b.indent }, rich)
          chars += rich.filter((r) => r.c.trim()).length
        }
      }
      await place(0)
      // 4. 比原来的字细、淡：描一点边加粗，重新放。墨量 ∝ 笔画粗细，描边线宽 w 大约让笔画粗 w：
      //    先按笔画粗细估一个线宽，放上去再量一次，按两次的墨量线性插值修正
      const ink0 = inkStats(this.doc.loadPage(i), covers, bg, fg)
      const size = blocks.map((b) => b.size).sort((a, b) => a - b)[blocks.length >> 1]
      const cap = LIGHT_STROKE - 0.001
      const round = (v: number) => Math.round(Math.min(cap, v) * 1000) / 1000
      const replace = async (stroke: number) => {
        pg.getObject().put("Contents", covered)
        this.paraCache.delete(i)
        this.dropText(i)
        await place(stroke)
      }
      if (inkBefore > ink0.mass * 1.05) {
        const s1 = round((ink0.thick * (inkBefore / ink0.mass - 1)) / size)
        if (s1 >= 0.002) {
          await replace(s1)
          const m1 = inkStats(this.doc.loadPage(i), covers, bg, fg).mass
          if (m1 > ink0.mass * 1.01 && s1 < cap) {
            const s2 = round((s1 * (inkBefore - ink0.mass)) / (m1 - ink0.mass))
            if (Math.abs(s2 - s1) >= 0.001) await replace(s2)
          }
        }
      }
      this.doc.endOperation()
    } catch (e) {
      this.doc.abandonOperation()
      throw e
    } finally {
      this.paraCache.delete(i)
      this.imageCache.delete(i)
      this.dropText(i)
    }
    return { paras: blocks.length, chars }
  }

  /** 删除这些页上的 OCR 文字层，返回删了几页 */
  ocrRemove(pages: number[]) {
    const list = this.pageList(pages)
    return this.pageOp("删除 OCR 文字层", () => {
      let n = 0
      for (const i of list) if (removeOcrLayer(this.doc, this.doc.loadPage(i).getObject())) n++
      if (!n) throw new Error("这些页上没有 OCR 文字层")
      return n
    })
  }

  get dirty() {
    return this.doc.getJournal().position !== this.savedPosition
  }

  /**
   * 保存。
   * full：在副本上做字体子集化和垃圾回收，重写整个文件（文件最小，数字签名会失效）。
   * incremental：增量保存，原文件的字节一个不动，修改追加在文件末尾，数字签名保持有效；
   * 新嵌入的字体先在副本上子集化，再拷回来（否则会嵌入整个中文字体，文件大十几 MB）。
   */
  /** 临时副本不压缩，更快。文件里有读不出来的对象时 MuPDF 会拒绝保存，去掉它们再试，不能让用户的修改存不下来 */
  private saveCopy(): mupdf.Buffer {
    try {
      return this.doc.saveToBuffer("")
    } catch (e) {
      if (isFatal(e)) throw e
      this.doc.beginOperation("去掉损坏的内容")
      dropUnreadable(this.doc)
      this.doc.endOperation()
      this.dropped = true
      return this.doc.saveToBuffer("")
    }
  }

  /** 上次保存时去掉过读不出来的内容（文件有损坏） */
  dropped = false

  save(mode: "full" | "incremental" = "full"): Uint8Array {
    this.dropped = false
    let out: Uint8Array
    if (mode === "incremental" && this.baseBytes && !this.repaired) {
      out = saveIncremental(this.doc, this.baseBytes, this.password, this.baseObjects)
    } else {
      const tmp = this.saveCopy()
      const copy = trackPages(new mupdf.PDFDocument(tmp))
      try {
        if (copy.needsPassword()) copy.authenticatePassword(this.password)
        copy.subsetFonts()
        out = saveBytes(copy, "garbage,compress")
      } finally {
        copy.destroy()
        tmp.destroy()
      }
    }
    // 保存会让 MuPDF 的撤销记录失效（撤销保存前的修改不再起作用），所以用保存结果重新载入，
    // 撤销记录从这里重新开始；之后的修改照常可以撤销
    const fresh = trackPages(new mupdf.PDFDocument(out))
    if (fresh.needsPassword()) fresh.authenticatePassword(this.password)
    this.repaired = !fresh.canBeSavedIncrementally()
    fresh.enableJournal()
    for (const r of this.fontRefs.values()) r.destroy()
    this.doc.destroy()
    this.doc = fresh
    this.savedPosition = this.doc.getJournal().position
    this.baseObjects = this.doc.countObjects()
    // 留一份副本：out 会被转交给界面线程（转交后这边就不能再用了）
    this.baseBytes = this.signatureCount() ? out.slice() : null
    this.paraCache.clear()
    this.imageCache.clear()
    this.dropText()
    this.fontRefs.clear()
    return out
  }
}

export type EditMode = "check" | "compress" | "force"

export interface ImageInfo {
  id: number
  kind: "content" | "annot" | "widget" // 正文 / 批注外观 / 表单控件外观（如签名域）
  ref: number // 批注或控件在页面上的序号（正文为 -1）
  local: number // 在所属绘制过程里的图片序号
  signed: boolean // 已签名的签名域（电子签章），改动会让数字签名失效
  sub: string // 批注 / 控件的类型（Stamp、Screen、Widget 等；正文为空）
  bbox: Rect4
  w: number // 原图像素宽
  h: number
}

export interface OutlineEntry {
  title: string
  page: number // -1 表示没有对应页面（例如外部链接）
  depth: number
  hasChildren: boolean
  ref: number // 书签对象的编号（新建或改了目标页的书签为 0）；保存时沿用原书签的跳转位置
  open: boolean // 在阅读器里默认展开
}

function quadRect(q: number[]): Rect4 {
  const xs = [q[0], q[2], q[4], q[6]]
  const ys = [q[1], q[3], q[5], q[7]]
  return [Math.min(...xs), Math.min(...ys), Math.max(...xs), Math.max(...ys)]
}

/** "压缩以适应"时字号和行距最多缩小到的比例 */
export const MIN_COMPRESS = 0.85

interface ShiftPlan {
  members: Paragraph[]
  region: Rect4
  /** 要移动的那些行的范围（截取时外面的字去掉，里面的留下） */
  core: Rect4
  delta: number
  room: number
  blocked?: string
}

/** 每一行的基线位置：沿用原段落的行距；scale<1 时（压缩）以段落顶部为准按比例缩小 */
function lineBaselines(para: Paragraph, n: number, scale: number): number[] {
  const out: number[] = []
  const orig = para.lines.length
  const top = para.bbox[1]
  const b0 = top + (para.lines[0].baseline - top) * scale
  for (let i = 0; i < Math.max(n, 1); i++) {
    if (scale === 1) out.push(i < orig ? para.lines[i].baseline : para.lines[orig - 1].baseline + para.pitch * (i - orig + 1))
    else out.push(b0 + para.pitch * scale * i)
  }
  return out
}

function emptyReport(): EditReport {
  return {
    applied: true, extraLines: 0, compressScale: null, compressed: 1, lines: 0, overflow: false, shrink: 1,
    moved: 0, movedBy: 0, shiftBlocked: "", fonts: [], synthBold: false, missingChars: "",
  }
}

/** 文档的书签，展开成带层级的列表（不含对象编号） */
/**
 * 原文有没有做标点挤压：看连着的两个标点（如"），"）之间的距离。没有这样的标点时按挤压处理（中文排版的常见做法）
 */
/**
 * 改动前面那些没变的行，沿用原来的断行位置（原样写回时和原文一模一样，改一处只影响后面的行）。
 * 返回要在它前面换行的排版字
 */
function keptBreaks(para: Paragraph, rich: RichChar[], layoutChars: LayoutChar[], layoutSrc: number[]): { breaks: Set<LayoutChar>; lines: [number, number, number][] } {
  const breaks = new Set<LayoutChar>()
  const lines: [number, number, number][] = [] // 没改动的行：[第一个排版字, 最后一个排版字, 原来第几行]
  // 原文、新文字去掉空白后的字（带样式）；从头比较，找到第一个不同的地方
  const old: { c: string; s: number }[] = []
  const oldCps = [...para.text]
  oldCps.forEach((c, k) => /\s/.test(c) || old.push({ c, s: para.textStyles[k] }))
  const nw: number[] = [] // 新文字里非空白字在 rich 中的位置
  rich.forEach((r, k) => /\s/.test(r.c) || nw.push(k))
  let same = 0
  while (same < old.length && same < nw.length) {
    const r = rich[nw[same]]
    if (r.c !== old[same].c || (r.s ?? -1) !== old[same].s || r.ov) break
    same++
  }
  const layoutOf = new Map<number, number>()
  layoutSrc.forEach((src, k) => src >= 0 && layoutOf.set(src, k))
  // 每行结束时累计的字数（不算空白）
  let cum = 0
  for (let j = 0; j < para.lines.length; j++) {
    const prev = cum
    cum += para.lines[j].chars.filter((c) => !/\s/.test(c.c)).length
    if (cum > same || cum > nw.length) break
    const a = layoutOf.get(nw[prev])
    const b = layoutOf.get(nw[cum - 1])
    if (cum > prev && a !== undefined && b !== undefined) lines.push([a, b, j])
    if (j + 1 < para.lines.length && cum < nw.length) {
      const k = layoutOf.get(nw[cum])
      if (k !== undefined) breaks.add(layoutChars[k])
    }
  }
  return { breaks, lines }
}

function kernsPunct(para: Paragraph): boolean {
  let pairs = 0
  let tight = 0
  for (const l of para.lines)
    for (let i = 0; i + 1 < l.chars.length; i++) {
      const a = l.chars[i]
      const b = l.chars[i + 1]
      if (!"，。、）】》」』〕〉”’".includes(a.c) || !"，。、）】》」』〕〉”’（【《「『〔〈“‘；：？！".includes(b.c)) continue
      pairs++
      if (b.ox - a.ox < para.size * 0.75) tight++
    }
  return pairs === 0 || tight * 2 >= pairs
}

export function flatOutline(doc: mupdf.PDFDocument): Omit<OutlineEntry, "ref">[] {
  const out: Omit<OutlineEntry, "ref">[] = []
  type Item = NonNullable<ReturnType<mupdf.PDFDocument["loadOutline"]>>[number]
  const walk = (items: Item[] | null | undefined, depth: number) => {
    for (const it of items ?? []) {
      let page = it.page
      if (page === undefined && it.uri) {
        try {
          page = doc.resolveLink(it.uri)
        } catch {
          page = undefined
        }
      }
      out.push({ title: (it.title ?? "").trim() || "（无标题）", page: page ?? -1, depth, hasChildren: !!it.down?.length, open: it.open })
      walk(it.down, depth + 1)
    }
  }
  let items: Item[] | null = null
  try {
    items = doc.loadOutline()
  } catch {
    items = null // 损坏的书签不影响其他功能
  }
  walk(items, 0)
  return out
}

/** 要写入的书签：src 为原书签对象时沿用它的跳转位置（/Dest 或 /A）和颜色、样式 */
export interface OutlineWrite {
  title: string
  page: number
  depth: number
  open: boolean
  src?: mupdf.PDFObject
}

/** 按带层级的列表重写整个书签目录（空列表表示删除全部书签） */
export function writeOutline(doc: mupdf.PDFDocument, items: OutlineWrite[]) {
  const root = doc.getTrailer().get("Root")
  if (!items.length) {
    root.delete("Outlines")
    return
  }
  // 按层级建树
  type Node = { e: OutlineWrite; kids: Node[]; obj?: mupdf.PDFObject }
  const top: Node[] = []
  const stack: Node[] = []
  for (const e of items) {
    const n: Node = { e, kids: [] }
    const depth = Math.min(Math.max(0, e.depth), stack.length)
    stack.length = depth
    ;(depth ? stack[depth - 1].kids : top).push(n)
    stack.push(n)
  }
  const pages = doc.countPages()
  const write = (list: Node[], parent: mupdf.PDFObject): number => {
    let visible = 0
    list.forEach((n) => {
      const o = doc.addObject(doc.newDictionary())
      n.obj = o
      o.put("Title", doc.newString(n.e.title))
      o.put("Parent", parent)
      const old = n.e.src
      if (old?.isDictionary() && (!old.get("Dest").isNull() || !old.get("A").isNull())) {
        for (const k of ["Dest", "A", "C", "F", "SE"]) if (!old.get(k).isNull()) o.put(k, old.get(k))
      } else if (n.e.page >= 0 && n.e.page < pages) {
        const dest = doc.newArray()
        dest.push(doc.findPage(n.e.page))
        dest.push(doc.newName("XYZ"))
        dest.push(doc.newNull())
        dest.push(doc.newNull())
        dest.push(doc.newNull())
        o.put("Dest", dest)
      }
    })
    list.forEach((n, i) => {
      const o = n.obj!
      if (i > 0) o.put("Prev", list[i - 1].obj!)
      if (i < list.length - 1) o.put("Next", list[i + 1].obj!)
      if (n.kids.length) {
        const below = write(n.kids, o)
        o.put("First", n.kids[0].obj!)
        o.put("Last", n.kids[n.kids.length - 1].obj!)
        // Count：展开时为可见的子孙数，折叠时为负数
        o.put("Count", n.e.open ? below : -below)
        if (n.e.open) visible += below
      }
      visible++
    })
    return visible
  }
  let outlines = root.get("Outlines")
  if (!outlines.isDictionary()) {
    outlines = doc.addObject(doc.newDictionary())
    outlines.put("Type", doc.newName("Outlines"))
    root.put("Outlines", outlines)
  }
  const count = write(top, outlines)
  outlines.put("First", top[0].obj!)
  outlines.put("Last", top[top.length - 1].obj!)
  outlines.put("Count", count)
}

/**
 * 预览水印 / 页眉页脚：复制一页到临时文档上加，渲染成 PNG。
 * k：这一页在应用范围里是第几页（预览页码用）
 */
export async function stampPreview(
  doc: mupdf.PDFDocument,
  pageIndex: number,
  kind: "watermark" | "hf",
  spec: WatermarkSpec | HeaderFooterSpec,
  fonts: FontResolver,
  scale: number,
  image?: Uint8Array,
  k = 0,
): Promise<Uint8Array> {
  const out = trackPages(new mupdf.PDFDocument())
  try {
    out.graftPage(0, doc, pageIndex)
    if (kind === "watermark") {
      const s = spec as WatermarkSpec
      stampWatermark(out, [0], s, await prepareWatermark(s, fonts, image))
    } else {
      // 预览范围里第 k 页：页码顺延（总页数由界面按范围算好放在 spec.total 里）
      const s = { ...(spec as HeaderFooterSpec) }
      s.start += k
      stampHeaderFooter(out, [0], s, await prepareHeaderFooter(s, fonts))
    }
    const pix = out.loadPage(0).toPixmap(mupdf.Matrix.scale(scale, scale), mupdf.ColorSpace.DeviceRGB, false, true)
    const png = pix.asPNG().slice()
    pix.destroy()
    return png
  } finally {
    out.destroy()
  }
}

/** 页面自己的 Resources（继承来的先复制一份到页面上） */
function readContents(pageObj: mupdf.PDFObject, skipOcr = false): Uint8Array {
  return joinBytes(contentStreams(pageObj).filter((v) => !(skipOcr && isOcrStream(v))).map(streamBytes))
}

/** 段落里原来的某个字（同样的样式） */
function findChar(para: Paragraph, c: string, style: number): PChar | undefined {
  for (const l of para.lines) for (const ch of l.chars) if (ch.c === c && ch.style === style) return ch
}

/** 原样搬过去的字占多宽：到同一行下一个字的距离（挨着的话），否则按字框 */
function keptAdvance(para: Paragraph, src: PChar): number {
  const w = src.bbox[2] - src.bbox[0]
  const l = para.lines.find((x) => x.chars.includes(src))
  const next = l?.chars[l.chars.indexOf(src) + 1]
  const d = next ? next.ox - src.ox : w
  return d > w * 0.5 && d < w * 1.3 ? d : w
}

/** 在页面内容末尾追加一段内容流；原内容包在 q/Q 里，避免图形状态影响新内容 */
function appendContent(doc: mupdf.PDFDocument, pageObj: mupdf.PDFObject, content: string | Uint8Array) {
  const contents = pageObj.get("Contents")
  const arr = doc.newArray()
  arr.push(doc.addStream("q\n", {}))
  if (contents.isArray()) contents.forEach((v) => arr.push(v))
  else if (!contents.isNull()) arr.push(contents)
  arr.push(doc.addStream("\nQ\n", {}))
  arr.push(doc.addStream(content, {}))
  pageObj.put("Contents", arr)
}

export type { Rect4 }
