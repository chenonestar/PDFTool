import * as mupdf from "mupdf"
import { saveBytes } from "./doclife.ts"

/**
 * 数字签名：文件里已签名的签名域个数（/FT /Sig，并且 /V 里有 /ByteRange 和 /Contents）。
 * 只有图片、没有签名值的“签章”不算。
 */
export function countSignatures(doc: mupdf.PDFDocument): number {
  // 空对象（PDFObject.Null）上不能再 get，所以一层层检查
  const root = doc.getTrailer().get("Root")
  if (!root.isDictionary()) return 0
  const form = root.get("AcroForm")
  if (!form.isDictionary()) return 0
  const fields = form.get("Fields")
  if (!fields.isArray()) return 0
  let n = 0
  const seen = new Set<number>()
  const walk = (f: mupdf.PDFObject, ft: string, depth: number) => {
    if (depth > 32 || !f.isDictionary()) return
    if (f.isIndirect()) {
      const num = f.asIndirect()
      if (seen.has(num)) return
      seen.add(num)
    }
    const own = f.get("FT")
    const type = own.isName() ? own.asName() : ft
    const v = f.get("V")
    if (type === "Sig" && v.isDictionary() && v.get("ByteRange").isArray() && v.get("Contents").isString()) n++
    const kids = f.get("Kids")
    if (kids.isArray()) for (let i = 0; i < kids.length; i++) walk(kids.get(i), type, depth + 1)
  }
  for (let i = 0; i < fields.length; i++) walk(fields.get(i), "", 0)
  return n
}

/** 把 src 里的值转成 dst 里的值：间接引用按同样的对象号指向 dst 里的对象 */
function convert(dst: mupdf.PDFDocument, v: mupdf.PDFObject): mupdf.PDFObject {
  if (v.isIndirect()) return dst.newIndirect(v.asIndirect())
  if (v.isArray()) {
    const a = dst.newArray()
    for (let i = 0; i < v.length; i++) a.push(convert(dst, v.get(i)))
    return a
  }
  if (v.isDictionary()) {
    const d = dst.newDictionary()
    v.forEach((x, k) => d.put(k, convert(dst, x)))
    return d
  }
  return dst.graftObject(v)
}

const sameBytes = (a: Uint8Array, b: Uint8Array) => a.length === b.length && a.every((x, i) => x === b[i])

/** 增量保存追加的那一段里写了哪些对象（按 “N G obj” 找；流里偶尔误匹配的号码之后比较时会跳过） */
function writtenObjects(all: Uint8Array, from: number): number[] {
  const tail = new TextDecoder("latin1").decode(all.subarray(from))
  const nums = new Set<number>()
  for (const m of tail.matchAll(/(?:^|[\r\n])(\d+) \d+ obj\b/g)) nums.add(Number(m[1]))
  return [...nums].sort((a, b) => a - b)
}

/** 把 src 的第 i 号对象原样写到 dst 的第 i 号对象上（不同才写），返回是否写了 */
function copyObject(src: mupdf.PDFDocument, dst: mupdf.PDFDocument, i: number): boolean {
  const s = src.newIndirect(i)
  const d = dst.newIndirect(i)
  const sv = s.resolve()
  const dv = d.resolve()
  let raw: Uint8Array | null = null
  if (s.isStream()) {
    const sb = s.readRawStream()
    const a = sb.asUint8Array()
    if (d.isStream()) {
      const db = d.readRawStream()
      if (!sameBytes(a, db.asUint8Array())) raw = a.slice()
      db.destroy()
    } else raw = a.slice()
    sb.destroy()
  }
  if (!raw && String(sv) === String(dv)) return false
  d.writeObject(convert(dst, sv))
  if (raw) {
    d.writeRawStream(raw)
    // writeRawStream 会改写 Length 等键，再按 src 的字典写一遍
    const dict = d.resolve()
    sv.forEach((x, k) => dict.put(k, convert(dst, x)))
  }
  return true
}

const open = (bytes: Uint8Array, password: string) => {
  const doc = new mupdf.PDFDocument(bytes)
  if (doc.needsPassword()) doc.authenticatePassword(password)
  return doc
}

/**
 * 增量保存，并且新嵌入的字体只写子集（否则改一个字就会把整个中文字体嵌进去，文件大十几 MB）。
 * base 是打开（或上次保存）时的文件，原样保留在结果的开头，所以里面的数字签名保持有效。
 * baseObjects 是那时的对象个数：这之前的对象（原文件里的）按改动后的样子写，不做子集化
 * （子集化会把原文件里的字体也重写一遍）；之后新加的对象用子集化后的版本。
 * 注意：MuPDF 保存后会把文档标成“已保存”，live 之后不能再用来增量保存，调用方要重新载入。
 */
export function saveIncremental(live: mupdf.PDFDocument, base: Uint8Array, password: string, baseObjects: number): Uint8Array {
  const all = saveBytes(live, "incremental")
  const nums = writtenObjects(all, base.length)
  const a = open(all, password)
  const c = open(all, password)
  const d = open(base, password)
  try {
    c.subsetFonts()
    const count = a.countObjects()
    for (const i of nums) {
      if (i <= 0 || i >= count) continue
      while (d.countObjects() <= i) d.createObject()
      copyObject(i < baseObjects ? a : c, d, i)
    }
    return saveBytes(d, "incremental,compress")
  } finally {
    a.destroy()
    c.destroy()
    d.destroy()
  }
}
