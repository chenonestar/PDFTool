// PDF 引擎 Worker：所有 mupdf 操作都在这里执行，界面线程不卡。
import { isFatal } from "./doclife.ts"
import { EditorDoc, type EditMode, type OutlineEntry } from "./editor.ts"
import { FontResolver, httpFontProvider } from "./fonts.ts"
import * as toolbox from "./toolbox.ts"
import { imageThumb, imagesToPdf, type ImagePageOptions } from "./convert.ts"
import type { HeaderFooterSpec, WatermarkSpec } from "./stamp.ts"
import type { AnnotStyle, MarkupKind, Point, ShapeGeom, ShapeKind } from "./annots.ts"
import type { TextBoxSpec } from "./textbox.ts"
import type { PlaceKind, Placement, StampSpec } from "./placed.ts"
import type { FieldProps, FormData, NewFieldKind } from "./forms.ts"
import type { NewBlock, Rect4, RichChar } from "./types.ts"
import { openError } from "./badfile.ts"
import { setStop } from "./pause.ts"
import { httpOcrBackend, joinOcrText } from "./ocr.ts"
import type { PageOcrLine } from "./ocrlayer.ts"

const docs = new Map<number, EditorDoc>()
let nextId = 1
let fontsReady: Promise<FontResolver> | null = null
const fonts = () => {
  if (!fontsReady) {
    const r = new FontResolver(httpFontProvider(""))
    fontsReady = r.init().then(() => r)
  }
  return fontsReady
}

// OCR：推理走 Go 后端；字典只读一次
let lastArea: { id: number; page: number; rect: string; lines: PageOcrLine[] } | null = null
const ocrBackend = httpOcrBackend("")
let ocrDict: Promise<string[]> | null = null
const dict = () => {
  if (!ocrDict) {
    ocrDict = fetch("/api/ocr/keys").then(async (r) => {
      if (!r.ok) throw new Error("读取 OCR 字典失败")
      return (await r.text()).split(/\r?\n/)
    })
    ocrDict.catch(() => (ocrDict = null))
  }
  return ocrDict
}

const state = (d: EditorDoc) => ({ canUndo: d.canUndo(), canRedo: d.canRedo(), dirty: d.dirty })
const get = (id: number) => {
  const d = docs.get(id)
  if (!d) throw new Error("文档已关闭")
  return d
}

/** 只读查询：文件有损坏、某一部分读不出来时当作没有，不影响看其他内容 */
function soft<T>(fn: () => T, empty: T): T {
  try {
    return fn()
  } catch (e) {
    if (isFatal(e)) throw e
    console.warn("read failed", (e as Error).message)
    return empty
  }
}

const methods = {
  /** 要求工具箱正在做的任务停下（false 为清掉上次的要求） */
  tbStop(on: boolean) {
    setStop(on)
  },
  async open(bytes: ArrayBuffer) {
    const f = await fonts()
    const head = new Uint8Array(bytes.slice(0, 1024))
    try {
      const d = new EditorDoc(new Uint8Array(bytes), f)
      const needsPassword = d.needsPassword()
      const note = needsPassword ? "" : d.ready()
      const id = nextId++
      docs.set(id, d)
      return { id, needsPassword, note }
    } catch (e) {
      if (isFatal(e)) throw e
      throw new Error(openError((e as Error).message, head, bytes.byteLength))
    }
  },
  /** 密码不对返回 null，否则返回修复说明（没有损坏时为空串） */
  authenticate(id: number, password: string) {
    const d = get(id)
    return d.authenticate(password) ? { note: d.ready() } : null
  },
  info(id: number) {
    const d = get(id)
    const bounds: Rect4[] = []
    for (let i = 0; i < d.pageCount; i++) bounds.push(soft(() => d.pageBounds(i), [0, 0, 595, 842]))
    return { pages: d.pageCount, bounds, ...state(d) }
  },
  render(id: number, page: number, scale: number, rotate = 0) {
    return get(id).render(page, scale, rotate)
  },
  renderImage(id: number, page: number, scale: number, format: "png" | "jpeg" = "png", rotate = 0, quality = 90) {
    return { bytes: get(id).renderImage(page, scale, format, rotate, quality) }
  },
  paragraphs(id: number, page: number) {
    const { styles, paragraphs } = get(id).paragraphs(page)
    return {
      styles,
      paragraphs: paragraphs.map((p) => ({
        id: p.id,
        bbox: p.bbox,
        text: p.text,
        align: p.align,
        left: p.left,
        right: p.right,
        firstIndent: p.firstIndent,
        pitch: p.pitch,
        size: p.size,
        style: p.textStyles[0] ?? 0,
        textStyles: p.textStyles,
        lines: p.lines.length,
        cell: p.cell && !p.frame,
      })),
    }
  },
  async edit(id: number, page: number, paraId: number, input: string | RichChar[], mode: EditMode = "check") {
    const d = get(id)
    const report = await d.editParagraph(page, paraId, input, mode)
    return { report, ...state(d) }
  },
  async addText(id: number, page: number, box: NewBlock, input: RichChar[]) {
    const d = get(id)
    const report = await d.addTextBlock(page, box, input)
    return { report, ...state(d) }
  },
  /** 可选字体（给界面的字体下拉框） */
  async fontChoices() {
    return (await fonts()).choices().map((f) => ({ id: f.id, name: f.familyZh || f.family, family: f.family, cjk: f.cjk }))
  },
  undo(id: number) {
    const d = get(id)
    if (d.canUndo()) d.undo()
    return state(d)
  },
  redo(id: number) {
    const d = get(id)
    if (d.canRedo()) d.redo()
    return state(d)
  },
  /** 数字签名个数，以及增量保存保不住签名的原因（空串表示可以保留） */
  signatureInfo(id: number) {
    const d = get(id)
    return { signatures: d.signatureCount(), rewrite: d.rewriteReason() }
  },
  save(id: number, mode: "full" | "incremental" = "full") {
    const d = get(id)
    const bytes = d.save(mode)
    return { bytes, dropped: d.dropped, ...state(d) }
  },
  links(id: number, page: number) {
    return soft(() => get(id).links(page), [])
  },
  images(id: number, page: number) {
    return soft(() => get(id).images(page), [])
  },
  exportImage(id: number, page: number, imageId: number) {
    return { bytes: get(id).exportImage(page, imageId) }
  },
  fields(id: number, page: number) {
    return soft(() => get(id).fields(page), [])
  },
  formCounts(id: number) {
    return soft(() => get(id).formCounts(), [])
  },
  async setFieldValue(id: number, page: number, field: number, value: string) {
    const d = get(id)
    const view = await d.setFieldValue(page, field, value)
    return { field: view, ...state(d) }
  },
  toggleField(id: number, page: number, field: number) {
    const d = get(id)
    d.toggleField(page, field)
    return state(d)
  },
  async addField(id: number, page: number, kind: NewFieldKind, rect: Rect4, props: FieldProps = {}) {
    const d = get(id)
    const field = await d.addField(page, kind, rect, props)
    return { field, ...state(d) }
  },
  async setFieldProps(id: number, page: number, field: number, props: FieldProps) {
    const d = get(id)
    const view = await d.setFieldProps(page, field, props)
    return { field: view, ...state(d) }
  },
  async moveField(id: number, page: number, field: number, rect: Rect4) {
    const d = get(id)
    await d.moveField(page, field, rect)
    return state(d)
  },
  deleteField(id: number, page: number, field: number) {
    const d = get(id)
    d.deleteField(page, field)
    return state(d)
  },
  exportForm(id: number) {
    return get(id).exportForm()
  },
  async importForm(id: number, data: FormData) {
    const d = get(id)
    const r = await d.importForm(data)
    return { ...r, ...state(d) }
  },
  async resetForm(id: number) {
    const d = get(id)
    const n = await d.resetForm()
    return { count: n, ...state(d) }
  },
  async flattenForm(id: number, pages: number[]) {
    const d = get(id)
    const r = await d.flattenForm(pages)
    return { ...r, ...state(d) }
  },
  annots(id: number, page: number) {
    return soft(() => get(id).annots(page), [])
  },
  addMarkup(id: number, page: number, kind: MarkupKind, rects: Rect4[], style: AnnotStyle, author = "") {
    const d = get(id)
    const annot = d.addMarkup(page, kind, rects, style, author)
    return { annot, ...state(d) }
  },
  addShape(id: number, page: number, kind: ShapeKind, geom: ShapeGeom, style: AnnotStyle, author = "") {
    const d = get(id)
    const annot = d.addShape(page, kind, geom, style, author)
    return { annot, ...state(d) }
  },
  async moveAnnot(id: number, page: number, annot: number, to: Rect4) {
    const d = get(id)
    await d.moveAnnot(page, annot, to)
    return state(d)
  },
  async setAnnotStyle(id: number, page: number, annot: number, style: AnnotStyle) {
    const d = get(id)
    await d.setAnnotStyle(page, annot, style)
    return state(d)
  },
  async setAnnotContents(id: number, page: number, annot: number, text: string) {
    const d = get(id)
    await d.setAnnotContents(page, annot, text)
    return state(d)
  },
  addNote(id: number, page: number, at: Point, text: string, style: AnnotStyle, author = "") {
    const d = get(id)
    const annot = d.addNote(page, at, text, style, author)
    return { annot, ...state(d) }
  },
  async addTextBox(id: number, page: number, rect: Rect4, text: string, spec: TextBoxSpec, author = "") {
    const d = get(id)
    const annot = await d.addTextBox(page, rect, text, spec, author)
    return { annot, ...state(d) }
  },
  allAnnots(id: number) {
    return soft(() => get(id).allAnnots(), [])
  },
  flattenAnnots(id: number, pages: number[], ids?: number[]) {
    const d = get(id)
    const r = d.flattenAnnots(pages, ids)
    return { ...r, ...state(d) }
  },
  addPicture(id: number, page: number, kind: PlaceKind, place: Placement, bytes: ArrayBuffer, opacity = 1, author = "", name = "") {
    const d = get(id)
    const annot = d.addPicture(page, kind, place, new Uint8Array(bytes), opacity, author, name)
    return { annot, ...state(d) }
  },
  async addStamp(id: number, page: number, place: Placement, spec: StampSpec, opacity = 1, author = "") {
    const d = get(id)
    const annot = await d.addStamp(page, place, spec, opacity, author)
    return { annot, ...state(d) }
  },
  async editTextBox(id: number, page: number, annot: number, patch: { text?: string; spec?: Partial<TextBoxSpec>; rect?: Rect4 }) {
    const d = get(id)
    await d.editTextBox(page, annot, patch)
    return state(d)
  },
  deleteAnnots(id: number, page: number, annots: number[]) {
    const d = get(id)
    d.deleteAnnots(page, annots)
    return state(d)
  },
  deleteImage(id: number, page: number, imageId: number) {
    const d = get(id)
    d.deleteImage(page, imageId)
    return state(d)
  },
  moveImage(id: number, page: number, imageId: number, to: Rect4) {
    const d = get(id)
    const flattened = d.moveImage(page, imageId, to)
    return { flattened, ...state(d) }
  },
  replaceImage(id: number, page: number, imageId: number, bytes: ArrayBuffer) {
    const d = get(id)
    d.replaceImage(page, imageId, new Uint8Array(bytes))
    return state(d)
  },
  redact(id: number, areas: { page: number; rects: Rect4[] }[]) {
    const d = get(id)
    const n = d.redact(areas)
    return { count: n, ...state(d) }
  },
  deletePages(id: number, pages: number[]) {
    const d = get(id)
    d.deletePages(pages)
    return state(d)
  },
  rotatePages(id: number, pages: number[], delta: number) {
    const d = get(id)
    d.rotatePages(pages, delta)
    return state(d)
  },
  movePages(id: number, pages: number[], to: number) {
    const d = get(id)
    const at = d.movePages(pages, to)
    return { at, ...state(d) }
  },
  insertBlank(id: number, at: number, size: [number, number], count = 1) {
    const d = get(id)
    d.insertBlank(at, size, count)
    return state(d)
  },
  /** 插入另一个 PDF；需要密码而没给或密码不对时 needPassword 为 true */
  insertPDF(id: number, at: number, bytes: ArrayBuffer, password = "") {
    const d = get(id)
    try {
      const count = d.insertPDF(at, new Uint8Array(bytes), password)
      return { count, needPassword: false, wrong: false, ...state(d) }
    } catch (e) {
      const m = (e as Error).message
      if (m === "NEED_PASSWORD" || m === "密码不正确") return { count: 0, needPassword: true, wrong: m !== "NEED_PASSWORD", ...state(d) }
      throw e
    }
  },
  insertImages(id: number, at: number, files: ArrayBuffer[]) {
    const d = get(id)
    d.insertImages(at, files.map((b) => new Uint8Array(b)))
    return state(d)
  },
  cropPages(id: number, pages: number[], from: number, rect: Rect4 | null) {
    const d = get(id)
    const r = d.cropPages(pages, from, rect)
    return { ...r, ...state(d) }
  },
  async watermark(id: number, pages: number[], spec: WatermarkSpec, image?: ArrayBuffer) {
    const d = get(id)
    await d.watermark(pages, spec, image ? new Uint8Array(image) : undefined)
    return state(d)
  },
  async headerFooter(id: number, pages: number[], spec: HeaderFooterSpec) {
    const d = get(id)
    await d.headerFooter(pages, spec)
    return state(d)
  },
  async stampPreview(id: number, page: number, kind: "watermark" | "hf", spec: WatermarkSpec | HeaderFooterSpec, scale: number, image?: ArrayBuffer, k = 0) {
    return { bytes: await get(id).stampPreview(page, kind, spec, scale, image ? new Uint8Array(image) : undefined, k) }
  },
  extractPages(id: number, pages: number[]) {
    return { bytes: get(id).extractPages(pages) }
  },
  setOutline(id: number, items: OutlineEntry[]) {
    const d = get(id)
    d.setOutline(items)
    return state(d)
  },
  outline(id: number) {
    return soft(() => get(id).outline(), [])
  },
  search(id: number, page: number, needle: string) {
    return get(id).search(page, needle)
  },
  /** 一次搜索多页（大文件逐页来回传消息太慢），返回和 pages 对应的结果 */
  searchPages(id: number, pages: number[], needle: string) {
    const d = get(id)
    return pages.map((i) => d.search(i, needle))
  },
  select(id: number, page: number, a: [number, number], b: [number, number]) {
    return get(id).select(page, a, b)
  },
  // ---- OCR ----
  ocrStates(id: number, pages: number[]) {
    const d = get(id)
    return pages.map((p) => d.ocrPageState(p))
  },
  async ocrPage(id: number, page: number, dpi = 200, rect?: Rect4) {
    return get(id).ocrPage(page, ocrBackend, await dict(), dpi, rect)
  },
  /** 区域识别：返回拼好段落的文字（结果留着，「转成可编辑文字」时用） */
  async ocrArea(id: number, page: number, dpi: number, rect: Rect4) {
    const lines = await get(id).ocrPage(page, ocrBackend, await dict(), dpi, rect)
    lastArea = { id, page, rect: rect.join(), lines }
    return joinOcrText(lines)
  },
  /** 把框选识别的结果转成真实文字；text 是用户改过的文字（每段一行） */
  async ocrConvert(id: number, page: number, rect: Rect4, text: string) {
    const d = get(id)
    const a = lastArea
    const lines = a && a.id === id && a.page === page && a.rect === rect.join() ? a.lines : await d.ocrPage(page, ocrBackend, await dict(), 300, rect)
    const r = await d.ocrConvert(page, rect, lines, text.split(/\r?\n/))
    lastArea = null
    return { ...r, ...state(d) }
  },
  ocrApply(id: number, results: { page: number; lines: PageOcrLine[] }[]) {
    const d = get(id)
    const chars = d.ocrApply(results)
    return { chars, ...state(d) }
  },
  ocrRemove(id: number, pages: number[]) {
    const d = get(id)
    const n = d.ocrRemove(pages)
    return { n, ...state(d) }
  },
  // ---- 工具箱 ----
  tbOpen(bytes: ArrayBuffer) {
    return toolbox.openFile(new Uint8Array(bytes))
  },
  tbAuth(fid: number, password: string) {
    return toolbox.authFile(fid, password)
  },
  tbClose(fid: number) {
    toolbox.closeFile(fid)
  },
  tbParts(fid: number, plan: toolbox.SplitPlan) {
    return toolbox.splitParts(fid, plan).map((p) => ({ label: p.label, pages: p.pages.length }))
  },
  tbMerge(list: { fid: number; name: string }[], fileBookmarks: boolean) {
    return toolbox.merge(list, fileBookmarks)
  },
  async tbSplit(fid: number, plan: toolbox.SplitPlan) {
    return { parts: await toolbox.split(fid, plan) }
  },
  tbAuthOwner(fid: number, password: string) {
    return toolbox.authOwner(fid, password)
  },
  tbCompress(fid: number, opts: { dpi: number; quality: number }) {
    return toolbox.compress(fid, opts)
  },
  tbProtect(fid: number, opts: toolbox.ProtectOptions) {
    return toolbox.protect(fid, opts)
  },
  tbUnprotect(fid: number) {
    return toolbox.unprotect(fid)
  },
  async tbPreview(fid: number, page: number, kind: "watermark" | "hf", spec: WatermarkSpec | HeaderFooterSpec, scale: number, image?: ArrayBuffer, k = 0) {
    return { bytes: await toolbox.preview(fid, page, kind, spec, await fonts(), scale, image ? new Uint8Array(image) : undefined, k) }
  },
  async tbStamp(fid: number, pages: number[], kind: "watermark" | "hf", spec: WatermarkSpec | HeaderFooterSpec, image?: ArrayBuffer) {
    return toolbox.stamp(fid, pages, kind, spec, await fonts(), image ? new Uint8Array(image) : undefined)
  },
  tbOcrStates(fid: number) {
    return toolbox.ocrStates(fid)
  },
  async tbOcrPage(fid: number, page: number, dpi: number) {
    return toolbox.ocrPage(fid, page, ocrBackend, await dict(), dpi)
  },
  tbOcrFinish(fid: number) {
    return toolbox.ocrFinish(fid)
  },
  tbOcrAbort(fid: number) {
    toolbox.ocrAbort(fid)
  },
  tbImage(fid: number, page: number, dpi: number, format: "png" | "jpg", quality: number) {
    return toolbox.toImage(fid, page, dpi, format, quality)
  },
  tbText(fid: number, pages: number[], keepLines: boolean, perPage: boolean, marks: boolean) {
    return toolbox.toText(fid, pages, keepLines, perPage, marks)
  },
  tbWordBegin(fid: number, title: string) {
    return toolbox.wordBegin(fid, title)
  },
  tbWordPage(job: number, page: number) {
    toolbox.wordPage(job, page)
  },
  tbWordFinish(job: number) {
    return toolbox.wordFinish(job)
  },
  tbWordAbort(job: number) {
    toolbox.wordAbort(job)
  },
  tbExtract(fid: number, pages: number[]) {
    return toolbox.extractPages(fid, pages)
  },
  imageThumb(bytes: ArrayBuffer) {
    const t = imageThumb(new Uint8Array(bytes))
    return { bytes: t.png, width: t.width, height: t.height }
  },
  async imagesToPdf(files: ArrayBuffer[], names: string[], opts: ImagePageOptions) {
    const bytes = await imagesToPdf(
      files.map((b, k) => ({ bytes: new Uint8Array(b), name: names[k] })),
      opts,
    )
    return { bytes, pages: files.length }
  },
  close(id: number) {
    docs.get(id)?.dispose()
    docs.delete(id)
  },
}
export type EngineMethods = typeof methods

self.onmessage = async (e: MessageEvent) => {
  const { seq, method, args } = e.data as { seq: number; method: keyof typeof methods; args: unknown[] }
  try {
    const result = await (methods[method] as (...a: unknown[]) => unknown)(...args)
    const transfer: Transferable[] = []
    const r = result as { data?: Uint8ClampedArray; bytes?: Uint8Array; parts?: { bytes: Uint8Array }[] } | undefined
    if (r?.data?.buffer) transfer.push(r.data.buffer as ArrayBuffer)
    if (r?.bytes?.buffer) transfer.push(r.bytes.buffer as ArrayBuffer)
    for (const p of r?.parts ?? []) if (p.bytes?.buffer) transfer.push(p.bytes.buffer as ArrayBuffer)
    ;(self as unknown as Worker).postMessage({ seq, result }, transfer)
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err)
    // WASM 运行时错误（内存越界、调用栈溢出、内存用完）之后引擎状态已经不可靠，由界面线程结束这个 Worker
    const fatal = isFatal(err)
    // MuPDF 的错误是英文的，几乎都是文件损坏引起的
    const error = fatal || /[\u4e00-\u9fff]/.test(msg) ? msg : `文件的这部分有损坏，处理不了（${msg}）`
    ;(self as unknown as Worker).postMessage({ seq, error, fatal })
  }
}
;(self as unknown as Worker).postMessage({ ready: true })
