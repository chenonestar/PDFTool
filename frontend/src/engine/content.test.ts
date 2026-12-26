import assert from "node:assert/strict"
import test from "node:test"
import * as mupdf from "mupdf"
import { adoptContent, cleanContent, widthsToGs } from "./content.ts"
import { fixChar, isPrivate, Overprints } from "./fixchar.ts"

const bytes = (s: string) => Uint8Array.from(s, (c) => c.charCodeAt(0))
const str = (b: Uint8Array | null) => (b ? String.fromCharCode(...b).replace(/\s+/g, " ").trim() : null)
const none = mupdf.PDFObject.Null

test("线宽指令换成图形状态，字符串、图片数据里的不动", () => {
  const src = "0.05 w q (a 2 w \\) 3 w) Tj <20772077> Tj /w gs BI /W 1 ID 5 w\x00 EI 1.5 w % 9 w\n[1] 0 d Q"
  assert.equal(str(widthsToGs(bytes(src), (v) => "G" + v)), "/G0.05 gs q (a 2 w \\) 3 w) Tj <20772077> Tj /w gs BI /W 1 ID 5 w\x00 EI /G1.5 gs % 9 w [1] 0 d Q")
  assert.equal(widthsToGs(bytes("q (1 w) Tj Q"), String), null)
})

test("清理：去掉什么都不画的部分，合并多余的层次", () => {
  const c = (s: string) => str(cleanContent(bytes(s), none))
  assert.equal(c("q q 0 0 0 rg Q /Span <</MCID 1>> BDC q 1 g BT ET Q EMC BT (a) Tj ET Q"), "q BT (a) Tj ET Q")
  assert.equal(c("q 1 0 0 1 0 5 cm q 2 0 0 2 1 1 cm (a) Tj Q Q"), "q 2 0 0 2 1 6 cm (a) Tj Q")
  assert.equal(c("q /Artifact BMC q 0 0 9 9 re W n EMC (a) Tj Q Q"), "q /Artifact BMC 0 0 9 9 re W n EMC (a) Tj Q", "标记和 q/Q 交叉")
  assert.equal(c("/A BMC q EMC 0 g Q (a) Tj"), "(a) Tj")
  assert.equal(c("q (a) Tj"), "q (a) Tj", "不配对时原样返回")
  assert.equal(c("q (\x00\xff\\)) Tj Q"), "q (\x00\xff\\)) Tj Q", "二进制字符串不变")
})

test("内容并入页面：重名但不同的资源改名", () => {
  const doc = new mupdf.PDFDocument()
  const [f1, f2] = [doc.addObject({ Type: "Font", A: 1 }), doc.addObject({ Type: "Font", A: 2 })]
  const page = doc.newDictionary()
  page.put("Font", { F1: f1, F2: f2 })
  const from = doc.newDictionary()
  from.put("Font", { F1: f2, F2: f2, F3: f1 })
  assert.equal(str(adoptContent(doc, bytes("BT /F1 9 Tf (F1 /F1) Tj /F2 9 Tf /F3 9 Tf ET"), from, page)), "BT /F1_m1 9 Tf (F1 /F1) Tj /F2 9 Tf /F3 9 Tf ET")
  assert.equal(page.get("Font").get("F1_m1").asIndirect(), f2.asIndirect())
  assert.equal(page.get("Font").get("F1").asIndirect(), f1.asIndirect())
})

test("方正字体的错码", () => {
  const fix = (s: string, font = "ABCDEF+E-BZ") => [...s].map((c) => fixChar(c, font)).join("")
  assert.equal(fix("1\u01b04\ua3ac\ua3ae\ua3bb\u01ba"), "1.4，。；…")
  assert.equal(fix("１９７４％Ａ\ue010", "E-BZ-PK74825c"), "1974%A.")
  assert.equal(fix("ư\ua3ac１", "TimesNewRoman"), "ư\ua3ac１", "别的字体不动")
  assert.equal(fix("２０２６，中文", "FZSSK--GBK1-0"), "２０２６，中文")
  assert.ok(isPrivate(0xf0a3) && isPrivate(0xfffd) && !isPrivate(0x4e00))
})

test("叠着画几遍的字只算一个", () => {
  const o = new Overprints<{ c: string; ox: number; oy: number }>()
  const a = { c: "标", ox: 100, oy: 50 }
  assert.equal(o.twin(a, 12), undefined)
  assert.equal(o.twin({ c: "标", ox: 100.4, oy: 50 }, 12), a)
  assert.equal(o.twin({ c: "标", ox: 112, oy: 50 }, 12), undefined)
  assert.equal(o.twin({ c: "题", ox: 100, oy: 50 }, 12), undefined)
})
