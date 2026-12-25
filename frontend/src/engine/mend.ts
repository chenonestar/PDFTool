// 损坏文件的补救：页面清单坏了就重建，读不出来的对象在保存时去掉。
// MuPDF 打开时会自己修复交叉引用表，但页面清单（页面树）缺了、断了它不管，结果是 0 页或某一页读不出来。
import { isFatal } from "./doclife.ts"
import * as mupdf from "mupdf"

type Obj = mupdf.PDFObject

const isName = (o: Obj, n: string) => o.isName() && o.asName() === n
const attempt = <T>(fn: () => T): T | undefined => {
  try {
    return fn()
  } catch (e) {
    if (isFatal(e)) throw e // 引擎崩溃，不能当作普通错误继续
    return undefined
  }
}

/**
 * 检查页面清单，有问题就用还能找到的页面重建（打开文件后、开始记撤销记录之前调用）。
 * 返回给用户看的说明，没有问题时为空串；一页都找不到时抛错。
 */
export function mendPages(doc: mupdf.PDFDocument): string {
  const n = attempt(() => doc.countPages()) ?? -1
  let broken = n <= 0
  for (let i = 0; i < n && !broken; i++)
    broken = !attempt(() => {
      const p = doc.findPage(i)
      // 没写页面大小的，补上 MuPDF 显示时用的默认值（编辑时要读它）
      if (p.isDictionary() && !p.getInheritable("MediaBox").isArray()) p.put("MediaBox", [0, 0, 612, 792])
      return p.isDictionary()
    })
  if (!broken) {
    if (doc.wasRepaired()) for (let i = 0; i < n; i++) attempt(() => dropNullAnnots(doc.findPage(i)))
    return ""
  }

  const pages: Obj[] = []
  const seen = new Set<number>()
  let missing = 0
  const walk = (o: Obj, depth: number) => {
    const d = attempt(() => (o.isDictionary() ? o : null))
    if (!d) {
      missing++
      return
    }
    if (o.isIndirect()) {
      if (seen.has(o.asIndirect())) return
      seen.add(o.asIndirect())
    }
    const kids = o.get("Kids")
    if (kids.isArray()) {
      if (depth < 64) for (let i = 0; i < kids.length; i++) walk(kids.get(i), depth + 1)
    } else if (o.isIndirect() && !isName(o.get("Type"), "Pages")) pages.push(o)
  }
  let root = attempt(() => doc.getTrailer().get("Root"))
  if (root?.isDictionary() && root.get("Pages").isDictionary()) walk(root.get("Pages"), 0)
  if (!pages.length) {
    // 页面清单整个没了（多半是文件没下载完）：按对象编号找出还在的页面
    missing = 0
    for (let i = 1; i < doc.countObjects(); i++) {
      const o = doc.newIndirect(i)
      if (attempt(() => o.isDictionary() && isName(o.get("Type"), "Page"))) pages.push(o)
    }
  }
  if (!pages.length) throw new Error("文件已损坏，里面找不到任何页面")

  if (!root?.isDictionary()) {
    root = doc.addObject({ Type: "Catalog" })
    doc.getTrailer().put("Root", root) // 加过对象后 trailer 可能换成新的，要重新取
  }
  const tree = doc.addObject({ Type: "Pages", Kids: [], Count: pages.length })
  const kids = tree.get("Kids")
  for (const p of pages) {
    for (const k of ["Resources", "MediaBox", "CropBox", "Rotate"]) {
      const v = attempt(() => p.getInheritable(k))
      if (v && !v.isNull()) p.put(k, v)
    }
    if (!p.get("MediaBox").isArray()) p.put("MediaBox", [0, 0, 612, 792])
    p.put("Type", doc.newName("Page"))
    p.put("Parent", tree)
    kids.push(p)
    attempt(() => dropNullAnnots(p))
  }
  root.put("Pages", tree)
  if (attempt(() => doc.countPages()) !== pages.length) throw new Error("文件已损坏，修复不了")
  return `文件有损坏，找回了 ${pages.length} 页${missing ? `，另有 ${missing} 页读不出来` : ""}；请核对内容是否完整`
}

/** 批注清单里指向不存在的对象的项会让涂黑等操作出错，去掉 */
function dropNullAnnots(page: Obj) {
  const a = page.get("Annots")
  if (!a.isArray()) return
  for (let i = a.length - 1; i >= 0; i--) if (!attempt(() => a.get(i).isDictionary())) a.delete(i)
}

/**
 * 去掉读不出来的对象（否则整个文件都保存不了）。
 * 读不出来的对象 MuPDF 当作 null，和本来就空着的编号分不清，所以两种都标成空闲（对后者没有影响）。
 */
export function dropUnreadable(doc: mupdf.PDFDocument) {
  for (let i = 1; i < doc.countObjects(); i++) if (attempt(() => doc.newIndirect(i).resolve().isNull()) !== false) doc.deleteObject(i)
}
