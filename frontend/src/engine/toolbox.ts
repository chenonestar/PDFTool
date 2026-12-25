// 工具箱的批量处理：合并、拆分等。输入文件在 Worker 里保持打开（加密文件只需输入一次密码），
// 处理结果以新 PDF 的字节返回，由界面写到磁盘。
import * as mupdf from "mupdf"
import { copyPages } from "./pagecopy.ts"
import { openError } from "./badfile.ts"
import { dropUnreadable, mendPages } from "./mend.ts"
import { breathe } from "./pause.ts"
import { isFatal, saveBytes, trackPages } from "./doclife.ts"
import { flatOutline, stampPreview, writeOutline, type OutlineWrite } from "./editor.ts"
import { COMPRESS_SAVE, compressImages, dropThumbnails, type CompressOptions } from "./compress.ts"
import type { FontResolver } from "./fonts.ts"
import type { OcrBackend } from "./ocr.ts"
import { applyOcr, ocrPageState, ocrRecognizePage, type PageOcrLine } from "./ocrlayer.ts"
import { pageImage, pageText, textFile } from "./convert.ts"
import { DocxBuilder, type DocxReport } from "./docx.ts"
import { prepareHeaderFooter, prepareWatermark, stampHeaderFooter, stampWatermark, type HeaderFooterSpec, type WatermarkSpec } from "./stamp.ts"

// locked：加密文件还没输入正确的密码（mupdf 的 needsPassword() 在认证后仍为 true，要自己记）
// password：输入过的密码（压缩时保留原来的加密要用）；owner：已用权限密码认证（或文件没有权限限制）
interface ToolFile {
  doc: mupdf.PDFDocument
  locked: boolean
  password: string
  owner: boolean
}
const files = new Map<number, ToolFile>()
let nextFid = 1

function entry(fid: number) {
  const f = files.get(fid)
  if (!f) throw new Error("文件已从列表移除")
  return f
}
function file(fid: number): mupdf.PDFDocument {
  return entry(fid).doc
}

export interface ToolFileInfo {
  fid: number
  needsPassword: boolean
  pages: number
  bookmarks: number // 第一级书签数（按书签拆分用）
  encrypted: boolean // 文件有加密（打开密码或权限密码）
  openPassword: boolean // 有打开密码
  restricted: boolean // 有权限限制（不能打印、复制等）
  owner: boolean // 已输入权限密码，或没有权限限制
  size: number // 文件字节数
}

const PERMS = ["print", "copy", "edit", "annotate", "form", "accessibility", "assemble", "print-hq"] as const
const sizes = new Map<number, number>()

function info(fid: number): ToolFileInfo {
  const f = entry(fid)
  const d = f.doc
  const encrypted = !d.getTrailer().get("Encrypt").isNull()
  const base = { fid, encrypted, openPassword: f.locked || f.password !== "", size: sizes.get(fid) ?? 0 }
  if (f.locked) return { ...base, needsPassword: true, pages: 0, bookmarks: 0, restricted: false, owner: false }
  const restricted = encrypted && PERMS.some((p) => !d.hasPermission(p))
  return {
    ...base,
    needsPassword: false,
    pages: d.countPages(),
    bookmarks: flatOutline(d).filter((o) => o.depth === 0 && o.page >= 0).length,
    restricted,
    owner: f.owner || !restricted,
  }
}

export function openFile(bytes: Uint8Array): ToolFileInfo {
  let d: mupdf.PDFDocument
  try {
    d = trackPages(new mupdf.PDFDocument(bytes))
    if (!d.needsPassword()) mendPages(d)
  } catch (e) {
    if (isFatal(e)) throw e
    throw new Error(openError((e as Error).message, bytes.subarray(0, 1024), bytes.length))
  }
  const fid = nextFid++
  files.set(fid, { doc: d, locked: d.needsPassword(), password: "", owner: false })
  sizes.set(fid, bytes.length)
  return info(fid)
}

/** 输入密码；成功后返回文件信息，密码不对返回 null */
export function authFile(fid: number, password: string): ToolFileInfo | null {
  const f = entry(fid)
  const r = f.doc.authenticatePassword(password)
  if (!r) return null
  mendPages(f.doc)
  f.locked = false
  f.password = password
  if (r & 4) f.owner = true // 打开密码和权限密码相同
  return info(fid)
}

/** 输入权限密码（移除限制、重新加密前要用）；成功返回文件信息，密码不对返回 null */
export function authOwner(fid: number, password: string): ToolFileInfo | null {
  const f = entry(fid)
  const r = f.doc.authenticatePassword(password)
  if (!(r & 4)) {
    f.doc.authenticatePassword(f.password) // 认证失败可能清掉之前的认证，用原来的密码再认证一次
    return null
  }
  f.owner = true
  return info(fid)
}

export function closeFile(fid: number) {
  ocrJobs.delete(fid)
  files.get(fid)?.doc.destroy()
  files.delete(fid)
  sizes.delete(fid)
}

const SAVE = "garbage,compress"

/** 把 src 的若干页复制到新文档（连同链接、批注、表单域），并带上落在这些页上的书签（页码重新编号，层级整体上提） */
function pagesWithOutline(out: mupdf.PDFDocument, src: mupdf.PDFDocument, pages: number[], offset: number, depthShift = 0): OutlineWrite[] {
  copyPages(out, src, pages, offset)
  const where = new Map(pages.map((p, k) => [p, offset + k]))
  const items = flatOutline(src).filter((o) => where.has(o.page))
  const minDepth = items.length ? Math.min(...items.map((o) => o.depth)) : 0
  return items.map((o) => ({ title: o.title, page: where.get(o.page)!, depth: o.depth - minDepth + depthShift, open: o.open }))
}

/**
 * 合并：按顺序把各文件的全部页面合成一个新文件。
 * fileBookmarks 为 true 时每个文件加一个以文件名为标题的书签，原有书签放在它下面。
 */
export async function merge(list: { fid: number; name: string }[], fileBookmarks: boolean): Promise<{ bytes: Uint8Array; pages: number }> {
  if (list.length < 2) throw new Error("至少要两个文件才能合并")
  const out = new mupdf.PDFDocument()
  try {
    const outline: OutlineWrite[] = []
    for (const f of list) {
      await breathe()
      if (entry(f.fid).locked) throw new Error(`「${f.name}」需要密码`)
      const src = file(f.fid)
      const at = out.countPages()
      const pages = [...Array(src.countPages()).keys()]
      if (fileBookmarks) outline.push({ title: f.name.replace(/\.pdf$/i, ""), page: at, depth: 0, open: false })
      outline.push(...pagesWithOutline(out, src, pages, at, fileBookmarks ? 1 : 0))
    }
    if (outline.length) writeOutline(out, outline)
    return { bytes: saveBytes(out, SAVE), pages: out.countPages() }
  } finally {
    out.destroy()
  }
}

export type SplitPlan = { mode: "ranges"; groups: number[][] } | { mode: "every"; n: number } | { mode: "bookmarks" }

/** 按拆分方式算出每一份的页码和名称（不生成文件，界面预览也用它） */
export function splitParts(fid: number, plan: SplitPlan): { label: string; pages: number[] }[] {
  const d = file(fid)
  const total = d.countPages()
  const span = (a: number, b: number) => Array.from({ length: b - a + 1 }, (_, k) => a + k)
  const label = (pages: number[]) => (pages.length === 1 ? `第${pages[0] + 1}页` : `第${pages[0] + 1}-${pages[pages.length - 1] + 1}页`)
  if (plan.mode === "every") {
    const n = Math.max(1, Math.floor(plan.n))
    const parts: { label: string; pages: number[] }[] = []
    for (let a = 0; a < total; a += n) {
      const pages = span(a, Math.min(total, a + n) - 1)
      parts.push({ label: label(pages), pages })
    }
    return parts
  }
  if (plan.mode === "ranges") {
    return plan.groups
      .map((g) => g.filter((p) => p >= 0 && p < total))
      .filter((g) => g.length)
      .map((pages) => {
        // 连续的页写成"第3-5页"，不连续的写成"第1,3,5页"
        const contiguous = pages.every((p, i) => i === 0 || p === pages[i - 1] + 1)
        return { label: contiguous ? label(pages) : `第${pages.map((p) => p + 1).join(",")}页`, pages }
      })
  }
  // 按第一级书签：每个书签从它的页开始，到下一个书签的前一页为止
  const marks = flatOutline(d)
    .filter((o) => o.depth === 0 && o.page >= 0 && o.page < total)
    .sort((a, b) => a.page - b.page)
    .filter((o, i, a) => i === 0 || o.page !== a[i - 1].page)
  if (!marks.length) throw new Error("没有书签，不能按书签拆分")
  const parts: { label: string; pages: number[] }[] = []
  if (marks[0].page > 0) parts.push({ label: "开头", pages: span(0, marks[0].page - 1) })
  marks.forEach((m, i) => parts.push({ label: m.title, pages: span(m.page, (i + 1 < marks.length ? marks[i + 1].page : total) - 1) }))
  return parts
}

/** 拆分：每一份生成一个新文件 */
export async function split(fid: number, plan: SplitPlan): Promise<{ label: string; pages: number; bytes: Uint8Array }[]> {
  const src = file(fid)
  const parts: { label: string; pages: number; bytes: Uint8Array }[] = []
  for (const part of splitParts(fid, plan)) {
    await breathe()
    const out = new mupdf.PDFDocument()
    try {
      const outline = pagesWithOutline(out, src, part.pages, 0)
      if (outline.length) writeOutline(out, outline)
      parts.push({ label: part.label, pages: part.pages.length, bytes: saveBytes(out, SAVE) })
    } finally {
      out.destroy()
    }
  }
  return parts
}

/** 预览：文件的某一页加上水印 / 页眉页脚后的样子 */
export function preview(fid: number, page: number, kind: "watermark" | "hf", spec: WatermarkSpec | HeaderFooterSpec, fonts: FontResolver, scale: number, image?: Uint8Array, k = 0) {
  return stampPreview(file(fid), page, kind, spec, fonts, scale, image, k)
}

/**
 * 加水印 / 页眉页脚，生成新文件（列表里的文件不变，可以反复调整后再生成）。
 * 原文件有密码时，生成的文件没有密码。
 */
export async function stamp(
  fid: number,
  pages: number[],
  kind: "watermark" | "hf",
  spec: WatermarkSpec | HeaderFooterSpec,
  fonts: FontResolver,
  image?: Uint8Array,
): Promise<{ bytes: Uint8Array; pages: number; encrypted: boolean }> {
  const f = entry(fid)
  if (f.locked) throw new Error("需要密码")
  const n = f.doc.countPages()
  const list = [...new Set(pages)].filter((p) => p >= 0 && p < n).sort((a, b) => a - b)
  if (!list.length) throw new Error("页码范围里没有页面")
  // 先准备字体 / 图片，出错时不必复制文档
  const assets = kind === "watermark" ? await prepareWatermark(spec as WatermarkSpec, fonts, image) : null
  const shaper = kind === "hf" ? await prepareHeaderFooter(spec as HeaderFooterSpec, fonts) : null
  const encrypted = !f.doc.getTrailer().get("Encrypt").isNull()
  const buf = copyBytes(f.doc, "encrypt=none")
  const copy = trackPages(new mupdf.PDFDocument(buf))
  try {
    if (assets) stampWatermark(copy, list, spec as WatermarkSpec, assets)
    else stampHeaderFooter(copy, list, spec as HeaderFooterSpec, shaper!)
    copy.subsetFonts()
    return { bytes: saveBytes(copy, SAVE), pages: list.length, encrypted }
  } finally {
    copy.destroy()
    buf.destroy()
  }
}

/** 整个文件存一份；文件里有读不出来的对象时先去掉它们（不然存不了） */
function copyBytes(doc: mupdf.PDFDocument, options: string): mupdf.Buffer {
  try {
    return doc.saveToBuffer(options)
  } catch (e) {
    if (isFatal(e)) throw e
    dropUnreadable(doc)
    return doc.saveToBuffer(options)
  }
}

/** 复制一份可以修改的文档（保留原来的加密，用输入过的密码打开） */
function workingCopy(f: ToolFile): mupdf.PDFDocument {
  const buf = copyBytes(f.doc, "")
  const copy = trackPages(new mupdf.PDFDocument(buf))
  buf.destroy()
  if (copy.needsPassword()) copy.authenticatePassword(f.password)
  return copy
}

/** 压缩：生成新文件；原文件有密码的保留原来的密码和权限 */
export async function compress(fid: number, opts: CompressOptions): Promise<{ bytes: Uint8Array; before: number; after: number; images: number; skipped: number }> {
  const f = entry(fid)
  if (f.locked) throw new Error("需要密码")
  const copy = workingCopy(f)
  try {
    const r = await compressImages(copy, opts)
    dropThumbnails(copy)
    copy.subsetFonts()
    const bytes = saveBytes(copy, COMPRESS_SAVE)
    return { bytes, before: sizes.get(fid) ?? 0, after: bytes.length, ...r }
  } finally {
    copy.destroy()
  }
}

export interface ProtectOptions {
  userPassword: string // 打开密码，可空
  ownerPassword: string // 权限密码，可空（有权限限制时必须有）
  print: boolean
  copy: boolean
  edit: boolean
  annotate: boolean // 批注、填写表单
  method: "aes-256" | "aes-128" | "rc4-128"
}

/** 权限位（PDF 规范 表 22）：没列出的位按规范保留为 1 */
export function permissionBits(o: Pick<ProtectOptions, "print" | "copy" | "edit" | "annotate">): number {
  let p = -3904 // 0xFFFFF0C0：第 3–6、9–12 位为 0
  if (o.print) p |= 4 | 2048
  if (o.edit) p |= 8 | 1024
  if (o.copy) p |= 16 | 512
  if (o.annotate) p |= 32 | 256
  return p
}

const optValue = (v: string) => {
  if (/[,=]/.test(v)) throw new Error("密码里不能有逗号和等号")
  return v
}

/** 加密：生成设置了新密码 / 权限的文件 */
export function protect(fid: number, o: ProtectOptions): { bytes: Uint8Array } {
  const f = entry(fid)
  if (f.locked) throw new Error("需要密码")
  if (!info(fid).owner) throw new Error("需要权限密码")
  if (!o.userPassword && !o.ownerPassword) throw new Error("打开密码和权限密码至少要设一个")
  const limited = !(o.print && o.copy && o.edit && o.annotate)
  if (limited && !o.ownerPassword) throw new Error("限制权限时必须设置权限密码")
  if (o.userPassword && o.userPassword === o.ownerPassword) throw new Error("权限密码不能和打开密码相同")
  const parts = [`encrypt=${o.method}`, `permissions=${permissionBits(o)}`]
  if (o.userPassword) parts.push(`user-password=${optValue(o.userPassword)}`)
  if (o.ownerPassword) parts.push(`owner-password=${optValue(o.ownerPassword)}`)
  return { bytes: saveCopy(f, `${SAVE},${parts.join(",")}`) }
}

/** 移除密码和权限限制 */
export function unprotect(fid: number): { bytes: Uint8Array } {
  const f = entry(fid)
  if (f.locked) throw new Error("需要密码")
  if (!info(fid).owner) throw new Error("需要权限密码")
  return { bytes: saveCopy(f, `${SAVE},encrypt=none`) }
}

/**
 * 在副本上按 opts 保存。直接用加密 / 垃圾回收选项保存打开着的文档会改动它本身
 * （之后再读这个文件会解密出乱码），所以工具箱里的文件只用来读，保存都走副本
 */
function saveCopy(f: ToolFile, opts: string): Uint8Array {
  const copy = workingCopy(f)
  try {
    return saveBytes(copy, opts)
  } finally {
    copy.destroy()
  }
}

// ---- 批量 OCR：界面逐页调用（显示进度、可停止），全部识别完再一次写成新文件 ----

const ocrJobs = new Map<number, { page: number; lines: PageOcrLine[] }[]>()

/** 各页的文字情况（none = 需要识别） */
export function ocrStates(fid: number): ("ocr" | "text" | "none")[] {
  const f = entry(fid)
  if (f.locked) throw new Error("需要密码")
  ocrJobs.set(fid, [])
  return Array.from({ length: f.doc.countPages() }, (_, i) => ocrPageState(f.doc, i))
}

/** 识别一页，结果先记下；返回这页的字数 */
export async function ocrPage(fid: number, page: number, backend: OcrBackend, dict: string[], dpi: number): Promise<number> {
  const f = entry(fid)
  const lines = await ocrRecognizePage(f.doc, page, backend, dict, dpi)
  const job = ocrJobs.get(fid) ?? []
  job.push({ page, lines })
  ocrJobs.set(fid, job)
  return lines.reduce((n, l) => n + l.chars.length, 0)
}

/** 把记下的结果写成文字层，生成新文件（原文件有密码的保留原来的密码） */
export function ocrFinish(fid: number): { bytes: Uint8Array; pages: number; chars: number } {
  const f = entry(fid)
  const job = ocrJobs.get(fid) ?? []
  ocrJobs.delete(fid)
  if (!job.length) throw new Error("没有识别结果")
  const copy = workingCopy(f)
  try {
    const chars = applyOcr(copy, job)
    return { bytes: saveBytes(copy, SAVE), pages: job.length, chars }
  } finally {
    copy.destroy()
  }
}

export function ocrAbort(fid: number) {
  ocrJobs.delete(fid)
}

// ---------- 格式转换 ----------

/** 一页渲染成图片 */
export function toImage(fid: number, page: number, dpi: number, format: "png" | "jpg", quality: number) {
  return pageImage(file(fid), page, dpi, format, quality)
}

/**
 * 导出纯文本：perPage 时每页一个 TXT，否则合成一个（marks 时每页前加「第 N 页」）。
 * 返回各个文件的内容，以及没有文字的页数（扫描件要先识别）
 */
export async function toText(fid: number, pages: number[], keepLines: boolean, perPage: boolean, marks: boolean) {
  const d = file(fid)
  const texts: string[] = []
  for (const p of pages) {
    await breathe()
    texts.push(pageText(d, p, keepLines))
  }
  const empty = texts.filter((t) => !t.trim()).length
  const chars = texts.reduce((s, t) => s + t.replace(/\s/g, "").length, 0)
  const parts = perPage
    ? texts.map((t, k) => ({ label: `第${pages[k] + 1}页`, pages: 1, bytes: textFile(t + "\n") }))
    : [{ label: "", pages: pages.length, bytes: textFile(texts.map((t, k) => (marks ? `—— 第 ${pages[k] + 1} 页 ——\n` : "") + t).join("\n\n") + "\n") }]
  return { parts, empty, chars }
}

// PDF 转 Word：一页一页地加（界面可以显示进度），最后生成 docx
const wordJobs = new Map<number, DocxBuilder>()
let nextWordJob = 1

export function wordBegin(fid: number, title: string): number {
  const job = nextWordJob++
  wordJobs.set(job, new DocxBuilder(file(fid), title))
  return job
}

export function wordPage(job: number, page: number) {
  const b = wordJobs.get(job)
  if (!b) throw new Error("转换已取消")
  b.addPage(page)
}

export async function wordFinish(job: number): Promise<DocxReport> {
  const b = wordJobs.get(job)
  wordJobs.delete(job)
  if (!b) throw new Error("转换已取消")
  return b.finish()
}

export function wordAbort(job: number) {
  wordJobs.delete(job)
}

/** 取出几页存成新 PDF（没有密码；交给 Microsoft Word 转换用） */
export function extractPages(fid: number, pages: number[]): Uint8Array {
  const src = file(fid)
  const out = new mupdf.PDFDocument()
  try {
    const outline = pagesWithOutline(out, src, pages, 0)
    if (outline.length) writeOutline(out, outline)
    return saveBytes(out, SAVE)
  } finally {
    out.destroy()
  }
}
