// 工具箱的批量处理：合并、拆分等。输入文件在 Worker 里保持打开（加密文件只需输入一次密码），
// 处理结果以新 PDF 的字节返回，由界面写到磁盘。
import * as mupdf from "mupdf"
import { flatOutline, stampPreview, writeOutline, type OutlineWrite } from "./editor.ts"
import type { FontResolver } from "./fonts.ts"
import { prepareHeaderFooter, prepareWatermark, stampHeaderFooter, stampWatermark, type HeaderFooterSpec, type WatermarkSpec } from "./stamp.ts"

// locked：加密文件还没输入正确的密码（mupdf 的 needsPassword() 在认证后仍为 true，要自己记）
const files = new Map<number, { doc: mupdf.PDFDocument; locked: boolean }>()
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
}

function info(fid: number): ToolFileInfo {
  const { doc: d, locked } = entry(fid)
  if (locked) return { fid, needsPassword: true, pages: 0, bookmarks: 0 }
  return { fid, needsPassword: false, pages: d.countPages(), bookmarks: flatOutline(d).filter((o) => o.depth === 0 && o.page >= 0).length }
}

export function openFile(bytes: Uint8Array): ToolFileInfo {
  let d: mupdf.PDFDocument
  try {
    d = new mupdf.PDFDocument(bytes)
  } catch {
    throw new Error("无法读取，不是有效的 PDF 文件")
  }
  const fid = nextFid++
  files.set(fid, { doc: d, locked: d.needsPassword() })
  return info(fid)
}

/** 输入密码；成功后返回文件信息，密码不对返回 null */
export function authFile(fid: number, password: string): ToolFileInfo | null {
  const f = entry(fid)
  if (!f.doc.authenticatePassword(password)) return null
  f.locked = false
  return info(fid)
}

export function closeFile(fid: number) {
  files.get(fid)?.doc.destroy()
  files.delete(fid)
}

const SAVE = "garbage,compress"

/** 把 src 的若干页复制到新文档，并带上落在这些页上的书签（页码重新编号，层级整体上提） */
function pagesWithOutline(out: mupdf.PDFDocument, src: mupdf.PDFDocument, pages: number[], offset: number, depthShift = 0): OutlineWrite[] {
  const map = out.newGraftMap()
  pages.forEach((p, k) => map.graftPage(offset + k, src, p))
  const where = new Map(pages.map((p, k) => [p, offset + k]))
  const items = flatOutline(src).filter((o) => where.has(o.page))
  const minDepth = items.length ? Math.min(...items.map((o) => o.depth)) : 0
  return items.map((o) => ({ title: o.title, page: where.get(o.page)!, depth: o.depth - minDepth + depthShift, open: o.open }))
}

/**
 * 合并：按顺序把各文件的全部页面合成一个新文件。
 * fileBookmarks 为 true 时每个文件加一个以文件名为标题的书签，原有书签放在它下面。
 */
export function merge(list: { fid: number; name: string }[], fileBookmarks: boolean): { bytes: Uint8Array; pages: number } {
  if (list.length < 2) throw new Error("至少要两个文件才能合并")
  const out = new mupdf.PDFDocument()
  try {
    const outline: OutlineWrite[] = []
    for (const f of list) {
      if (entry(f.fid).locked) throw new Error(`「${f.name}」需要密码`)
      const src = file(f.fid)
      const at = out.countPages()
      const pages = [...Array(src.countPages()).keys()]
      if (fileBookmarks) outline.push({ title: f.name.replace(/\.pdf$/i, ""), page: at, depth: 0, open: false })
      outline.push(...pagesWithOutline(out, src, pages, at, fileBookmarks ? 1 : 0))
    }
    if (outline.length) writeOutline(out, outline)
    return { bytes: out.saveToBuffer(SAVE).asUint8Array().slice(), pages: out.countPages() }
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
export function split(fid: number, plan: SplitPlan): { label: string; pages: number; bytes: Uint8Array }[] {
  const src = file(fid)
  return splitParts(fid, plan).map((part) => {
    const out = new mupdf.PDFDocument()
    try {
      const outline = pagesWithOutline(out, src, part.pages, 0)
      if (outline.length) writeOutline(out, outline)
      return { label: part.label, pages: part.pages.length, bytes: out.saveToBuffer(SAVE).asUint8Array().slice() }
    } finally {
      out.destroy()
    }
  })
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
  const buf = f.doc.saveToBuffer("encrypt=none")
  const copy = new mupdf.PDFDocument(buf)
  try {
    if (assets) stampWatermark(copy, list, spec as WatermarkSpec, assets)
    else stampHeaderFooter(copy, list, spec as HeaderFooterSpec, shaper!)
    copy.subsetFonts()
    return { bytes: copy.saveToBuffer(SAVE).asUint8Array().slice(), pages: list.length, encrypted }
  } finally {
    copy.destroy()
    buf.destroy()
  }
}
