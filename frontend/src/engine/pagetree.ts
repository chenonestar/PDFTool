// 移动、删除页面：MuPDF 自带的操作会漏掉一些东西，在这里补上
import * as mupdf from "mupdf"
import { clearDict } from "./links.ts"

type Obj = mupdf.PDFObject

/**
 * 按 order 重新排列页面（order 必须包含每一页，各一次）。
 * rearrangePages 是给「挑出部分页面」用的，会把文档目录里表单总表、结构标签、页码标签等都丢掉；
 * 这里页面一页不少，原来的内容全部有效，所以放回去。
 */
export function reorderPages(doc: mupdf.PDFDocument, order: number[]) {
  const root = () => doc.getTrailer().get("Root")
  const kept: [string, Obj][] = []
  root().forEach((v, k) => {
    if (k !== "Pages" && k !== "Type") kept.push([String(k), v])
  })
  doc.rearrangePages(order)
  for (const [k, v] of kept) root().put(k, v)
}

/**
 * 删除页面（pages 从小到大）。文档结构标签、书签等可能还引用着被删的页，页面对象会跟着留在保存的文件里，
 * 所以把页面的内容清空；上面的表单域从表单总表里去掉。
 */
export function removePages(doc: mupdf.PDFDocument, pages: number[]) {
  const gone = pages.map((i) => doc.findPage(i))
  const ids = new Set(gone.map((p) => p.asIndirect()))
  dropAltText(doc, ids)
  for (let k = pages.length - 1; k >= 0; k--) doc.deletePage(pages[k])
  for (const page of gone) {
    const annots = page.get("Annots")
    if (annots.isArray()) {
      const list: Obj[] = []
      for (let i = 0; i < annots.length; i++) if (annots.get(i).isDictionary()) list.push(annots.get(i))
      for (const a of list) if (isName(a.get("Subtype"), "Widget")) detachField(doc, a)
      for (const a of list) clearDict(a)
    }
    clearDict(page)
    page.put("Type", doc.newName("Page")) // 还引用着它的地方看到的是一个空页面
  }
}

const isName = (o: Obj, n: string) => o.isName() && o.asName() === n

/** 从数组里去掉一个间接对象，返回剩下的个数（不是数组时返回 -1） */
function removeRef(arr: Obj, id: number): number {
  if (!arr.isArray()) return -1
  for (let i = arr.length - 1; i >= 0; i--) if (arr.get(i).asIndirect() === id) arr.delete(i)
  return arr.length
}

/** 把一个表单控件从域的层级里去掉；上级域没有别的控件时一起去掉 */
function detachField(doc: mupdf.PDFDocument, widget: Obj) {
  const form = doc.getTrailer().get("Root").get("AcroForm")
  let node = widget
  for (let depth = 0; depth < 32 && node.isIndirect(); depth++) {
    const id = node.asIndirect()
    if (form.isDictionary()) {
      removeRef(form.get("Fields"), id)
      removeRef(form.get("CO"), id)
    }
    const parent = node.get("Parent")
    if (!parent.isDictionary() || removeRef(parent.get("Kids"), id) !== 0) return
    if (node !== widget) clearDict(node)
    node = parent
  }
}

/**
 * 结构标签（无障碍用）里可能存着页面文字的副本（替代文字、实际文字），页面上删掉了，这里还能读出来。
 * 把属于这些页（页面对象编号）的副本删掉；touching 为 true 时，内容跨页的标签只要碰到这些页也删。
 */
export function dropAltText(doc: mupdf.PDFDocument, ids: Set<number>, touching = false) {
  const root = doc.getTrailer().get("Root").get("StructTreeRoot")
  if (!root.isDictionary()) return
  const seen = new Set<number>()
  const join = (a: boolean | null, b: boolean | null) => (a === null ? b : b === null ? a : touching ? a || b : a && b)
  // 返回这个节点下的内容是否都在（touching：有没有碰到）这些页上，没有内容时为 null
  const walk = (o: Obj, pg: number, depth: number): boolean | null => {
    if (depth > 200) return null
    if (o.isNumber()) return pg ? ids.has(pg) : null
    if (o.isArray()) {
      let all: boolean | null = null
      for (let i = 0; i < o.length; i++) all = join(all, walk(o.get(i), pg, depth + 1))
      return all
    }
    if (!o.isDictionary()) return null
    if (o.isIndirect()) {
      if (seen.has(o.asIndirect())) return null
      seen.add(o.asIndirect())
    }
    const p = o.get("Pg")
    if (p.isIndirect()) pg = p.asIndirect()
    if (isName(o.get("Type"), "MCR") || isName(o.get("Type"), "OBJR")) return pg ? ids.has(pg) : null
    let all = walk(o.get("K"), pg, depth + 1)
    if (all === null && p.isIndirect()) all = ids.has(pg)
    if (all) for (const k of ["ActualText", "Alt", "E", "T"]) if (!o.get(k).isNull()) o.delete(k)
    return all
  }
  walk(root.get("K"), 0, 0)
}
