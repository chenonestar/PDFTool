import * as mupdf from "mupdf"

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
    return p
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
