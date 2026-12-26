import * as mupdf from "mupdf"
import { keepStrokeWidths, OCR_MARK } from "./content.ts"

// 缺失的对象再往下取，结果仍是「空」（mupdf.js 原来会抛空指针）：损坏的文件常缺中间某一层
const none = mupdf.PDFObject.Null
none.get = () => none
none.getInheritable = () => none

/** 引擎内部状态已经不可靠（内存被写坏等），不能再用；由界面线程结束这个 Worker */
export class EngineBroken extends Error {}

export const isFatal = (e: unknown) => e instanceof WebAssembly.RuntimeError || e instanceof EngineBroken

/**
 * 页面上的图形（Form XObject）有没有互相引用成死循环、或嵌套太深。
 * MuPDF 改写页面内容（涂黑、编辑文字、删图片都要用）、精简字体时会一层层进去处理，遇到这种文件会无限递归，
 * 卡死，或者把自己的内存写坏、之后的行为不可预料。显示页面没有这个问题。
 * done：已检查过没问题的图形（检查很多页时共用）。
 */
function formLoop(page: mupdf.PDFObject, done = new Set<number>()): boolean {
  const path = new Set<number>()
  const visit = (owner: mupdf.PDFObject, depth: number): boolean => {
    const res = depth ? owner.get("Resources") : owner.getInheritable("Resources")
    if (!res.isDictionary()) return false
    const xo = res.get("XObject")
    if (!xo.isDictionary()) return false
    const forms: mupdf.PDFObject[] = []
    xo.forEach((v) => {
      if (v.isIndirect() && v.isStream() && v.get("Subtype").isName() && v.get("Subtype").asName() === "Form") forms.push(v)
    })
    for (const f of forms) {
      const id = f.asIndirect()
      if (path.has(id) || depth > 24) return true
      if (done.has(id)) continue
      path.add(id)
      if (visit(f, depth + 1)) return true
      path.delete(id)
      done.add(id)
    }
    return false
  }
  return visit(page, 0)
}

/**
 * 让 doc.destroy() 真正释放文档：记下打开过的页面（弱引用），destroy 时先释放它们。
 *
 * 页面对象持有文档的引用；mupdf.js 的对象要等 JS 垃圾回收才释放，而 JS 引擎感觉不到 WASM 内存的压力，
 * 很少回收。不这样做的话，关掉的文档（连同嵌入的字体，动辄几十 MB）会一直占着内存，
 * 连续打开、编辑几个文件后 WASM 内存就可能耗尽。
 */
export function trackPages<T extends mupdf.PDFDocument>(doc: T): T {
  let pages: WeakRef<mupdf.PDFPage>[] = []
  const load = doc.loadPage.bind(doc)
  doc.loadPage = (i: number) => {
    const p = load(i)
    if (pages.length > 4096) pages = pages.filter((w) => w.deref())
    pages.push(new WeakRef(p))
    // 所有会改写页面内容的操作都从加「Redact」标记开始
    const create = p.createAnnotation.bind(p)
    p.createAnnotation = (type) => {
      if (type === "Redact") {
        if (formLoop(p.getObject())) throw new Error("这一页的图形互相引用成了死循环（文件有问题），只能查看，不能修改")
        keepStrokeWidths(doc, p.getObject(), (s) => !s.get(OCR_MARK).isNull())
      }
      return create(type)
    }
    return p
  }
  const subset = doc.subsetFonts.bind(doc)
  doc.subsetFonts = () => {
    const done = new Set<number>()
    for (let i = 0; i < doc.countPages(); i++) {
      try {
        if (formLoop(doc.findPage(i), done)) return // 不精简字体，只是文件大一些
      } catch (e) {
        if (isFatal(e)) throw e
      }
    }
    subset()
  }
  // 操作出错后撤不回去，说明撤销记录已经乱了（内存被写坏）：不能再用
  const abandon = doc.abandonOperation.bind(doc)
  doc.abandonOperation = () => {
    try {
      abandon()
    } catch (e) {
      throw new EngineBroken((e as Error).message)
    }
  }
  const destroy = doc.destroy.bind(doc)
  doc.destroy = () => {
    for (const w of pages) w.deref()?.destroy()
    pages = []
    destroy()
  }
  return doc
}

/**
 * 保存成字节：复制一份到 JS，再马上释放 MuPDF 里的缓冲区
 * （不释放的话要等垃圾回收，大文件每保存一次就多占一份文件大小的 WASM 内存）。
 */
export function saveBytes(doc: mupdf.PDFDocument, options: string): Uint8Array {
  const buf = doc.saveToBuffer(options)
  try {
    return buf.asUint8Array().slice()
  } finally {
    buf.destroy()
  }
}
