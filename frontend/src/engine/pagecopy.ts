// 把页面从一个文档复制到另一个文档，连同页面上的链接、批注、表单域。
// MuPDF 的 graftPage 只复制正文，批注（高亮、图章、红章）、链接、表单域都会丢掉。
import * as mupdf from "mupdf"
import { DestResolver } from "./links.ts"

type Obj = mupdf.PDFObject

/** 另外处理的键（指向页面、其他批注、上级表单域），不能原样复制：顺着它们会把整个原文件都带过来 */
const SPECIAL = new Set(["P", "Parent", "Kids", "Popup", "IRT", "Dest", "A", "AA", "StructParent"])
/** 能照搬的动作（文档内跳转另外处理；其余的动作会引用别的批注、表单域） */
const ACTIONS = new Set(["URI", "GoToR", "Launch", "Named", "JavaScript"])

const nameOf = (o: Obj, key: string) => {
  const v = o.get(key)
  return v.isName() ? v.asName() : ""
}

/** 顺着引用能不能走到页面、页面树或整个文档 */
function reachesPage(v: Obj, memo: Map<number, boolean>, depth = 0): boolean {
  if (depth > 60) return true
  const num = v.isIndirect() ? v.asIndirect() : 0
  if (num) {
    const m = memo.get(num)
    if (m !== undefined) return m
    memo.set(num, false) // 循环引用：正在看的先当作没有
  }
  let bad = false
  if (v.isArray()) {
    for (let i = 0; i < v.length && !bad; i++) bad = reachesPage(v.get(i), memo, depth + 1)
  } else if (v.isDictionary()) {
    bad = ["Page", "Pages", "Catalog"].includes(nameOf(v, "Type"))
    if (!bad) v.forEach((x) => (bad = bad || reachesPage(x, memo, depth + 1)))
  }
  if (num) memo.set(num, bad)
  return bad
}

/** 把 src 的若干页（可以重复）插到 dst 的 at 位置，连同链接、批注、表单域 */
export function copyPages(dst: mupdf.PDFDocument, src: mupdf.PDFDocument, pages: number[], at: number) {
  const map = dst.newGraftMap() // 多页共用的字体、图片只复制一份
  pages.forEach((p, k) => map.graftPage(at + k, src, p))

  const dests = new DestResolver(src)
  const memo = new Map<number, boolean>()
  const where = new Map<number, number>()
  pages.forEach((p, k) => where.has(p) || where.set(p, at + k))

  const copyKeys = (from: Obj, to: Obj, skip: string[] = []) =>
    from.forEach((v, k) => {
      const key = String(k)
      if (SPECIAL.has(key) || skip.includes(key) || reachesPage(v, memo)) return
      to.put(key, map.graftObject(v))
    })

  // 动作：去掉后面串着的动作（Next），只留能照搬的
  const copyAction = (act: Obj): Obj | null => {
    if (!act.isDictionary() || !ACTIONS.has(nameOf(act, "S")) || reachesPage(act, memo)) return null
    const d = dst.newDictionary()
    act.forEach((v, k) => String(k) !== "Next" && d.put(String(k), map.graftObject(v)))
    return d
  }
  // 链接、按钮的目标。返回 false：跳转的目标页不在复制的页里（或找不到）
  const copyTarget = (from: Obj, to: Obj): boolean => {
    const t = dests.target(from)
    if (t === undefined) {
      const a = copyAction(from.get("A"))
      if (a) to.put("A", a)
      return !!a
    }
    const page = t && where.get(t.page)
    if (!t || page === undefined || page === null) return false
    const d = dst.newArray()
    d.push(dst.findPage(page))
    for (let i = 1; i < t.dest.length; i++) d.push(map.graftObject(t.dest.get(i)))
    to.put("Dest", d)
    return true
  }
  const copyAA = (from: Obj, to: Obj) => {
    const aa = from.get("AA")
    if (!aa.isDictionary()) return
    const d = dst.newDictionary()
    let n = 0
    aa.forEach((v, k) => {
      const a = copyAction(v)
      if (a) {
        d.put(String(k), a)
        n++
      }
    })
    if (n) to.put("AA", d)
  }

  // ---- 表单域 ----
  const srcRoot = src.getTrailer().get("Root")
  const srcForm = srcRoot.isDictionary() ? srcRoot.get("AcroForm") : mupdf.PDFObject.Null
  let dstFields: Obj | null = null
  const names = new Set<string>()
  const form = (): Obj => {
    if (dstFields) return dstFields
    const root = dst.getTrailer().get("Root")
    let f = root.get("AcroForm")
    if (!f.isDictionary()) {
      f = dst.addObject(dst.newDictionary())
      root.put("AcroForm", f)
    }
    if (!f.get("Fields").isArray()) f.put("Fields", dst.newArray())
    dstFields = f.get("Fields")
    for (let i = 0; i < dstFields.length; i++) {
      const t = dstFields.get(i).isDictionary() ? dstFields.get(i).get("T") : mupdf.PDFObject.Null
      if (t.isString()) names.add(t.asString())
    }
    if (srcForm.isDictionary()) {
      const da = srcForm.get("DA")
      if (da.isString() && f.get("DA").isNull()) f.put("DA", map.graftObject(da))
      // 填写时用到的字体等资源：补上没有的
      const dr = srcForm.get("DR")
      if (dr.isDictionary()) {
        if (!f.get("DR").isDictionary()) f.put("DR", dst.newDictionary())
        const to = f.get("DR")
        dr.forEach((cat, ck) => {
          if (!cat.isDictionary()) return
          if (!to.get(ck).isDictionary()) to.put(ck, dst.newDictionary())
          const tc = to.get(ck)
          cat.forEach((v, k) => tc.get(k).isNull() && !reachesPage(v, memo) && tc.put(k, map.graftObject(v)))
        })
      }
    }
    return dstFields
  }
  const addTop = (from: Obj, to: Obj) => {
    const list = form()
    // 同名的域会被当成同一个（填一个另一个跟着变），来自不同文件的要改名
    const t = from.get("T")
    if (t.isString()) {
      const base = t.asString()
      let name = base
      for (let k = 2; names.has(name); k++) name = `${base}_${k}`
      names.add(name)
      if (name !== base) to.put("T", dst.newString(name))
    }
    for (const k of ["DA", "Q"]) if (from.get(k).isNull() && srcForm.isDictionary() && !srcForm.get(k).isNull()) to.put(k, map.graftObject(srcForm.get(k)))
    list.push(to)
  }
  const parents = new Map<number, Obj>()
  const linkParent = (from: Obj, to: Obj, depth = 0) => {
    const p = from.get("Parent")
    if (!p.isDictionary() || !p.isIndirect() || depth > 32) return addTop(from, to)
    let dp = parents.get(p.asIndirect())
    if (!dp) {
      dp = dst.addObject(dst.newDictionary())
      parents.set(p.asIndirect(), dp)
      copyKeys(p, dp, nameOf(p, "FT") === "Sig" ? ["V"] : [])
      copyAA(p, dp)
      dp.put("Kids", dst.newArray())
      linkParent(p, dp, depth + 1)
    }
    to.put("Parent", dp)
    dp.get("Kids").push(to)
  }
  const inherited = (w: Obj, key: string): Obj => {
    let o = w
    for (let d = 0; d < 32 && o.isDictionary(); d++) {
      const v = o.get(key)
      if (!v.isNull()) return v
      o = o.get("Parent")
    }
    return mupdf.PDFObject.Null
  }

  // ---- 每页的批注 ----
  pages.forEach((p, k) => {
    const annots = src.findPage(p).get("Annots")
    if (!annots.isArray() || !annots.length) return
    const page = dst.findPage(at + k)
    const made = new Map<number, Obj>() // 原对象号 → 新批注（弹出框、回复之间互相引用）
    const todo: { from: Obj; to: Obj }[] = []
    for (let i = 0; i < annots.length; i++) {
      const from = annots.get(i)
      if (!from.isDictionary()) continue
      const to = dst.addObject(dst.newDictionary())
      if (from.isIndirect()) made.set(from.asIndirect(), to)
      todo.push({ from, to })
    }
    const list = dst.newArray()
    const peer = (o: Obj) => (o.isIndirect() ? made.get(o.asIndirect()) : undefined)
    for (const { from, to } of todo) {
      const sub = nameOf(from, "Subtype")
      if (sub === "Widget") {
        const ft = inherited(from, "FT")
        const sig = ft.isName() && ft.asName() === "Sig"
        if (sig && inherited(from, "V").isDictionary()) {
          // 签过名的域：换了文件签名必然无效，只留下看得见的章（做成图章批注）
          const ap = from.get("AP")
          const n = ap.isDictionary() ? ap.get("N") : mupdf.PDFObject.Null
          if (!n.isStream() || reachesPage(n, memo)) continue
          to.put("Type", dst.newName("Annot"))
          to.put("Subtype", dst.newName("Stamp"))
          to.put("Rect", map.graftObject(from.get("Rect")))
          to.put("F", 4)
          const nap = dst.newDictionary()
          nap.put("N", map.graftObject(n))
          to.put("AP", nap)
        } else {
          copyKeys(from, to, sig ? ["V"] : [])
          copyTarget(from, to)
          to.delete("Dest") // 按钮的跳转不能直接写在域上
          copyAA(from, to)
          linkParent(from, to)
        }
      } else {
        copyKeys(from, to)
        // 指向没有复制过来的页：链接留着也没有用
        if (!copyTarget(from, to) && sub === "Link") continue
        for (const key of ["Popup", "Parent", "IRT"]) {
          const o = peer(from.get(key))
          if (o) to.put(key, o)
        }
      }
      to.put("P", page)
      list.push(to)
    }
    if (list.length) page.put("Annots", list)
  })
}
