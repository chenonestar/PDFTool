// 真实文件里遇到过的特殊写法：现造一个小 PDF，改字、涂黑后核对（约 5 秒，需先启动 devserver）。
import * as mupdf from "mupdf"
import { EditorDoc } from "../src/engine/editor.ts"
import { FontResolver, httpFontProvider } from "../src/engine/fonts.ts"
import { contentStreams, streamBytes } from "../src/engine/content.ts"

const fonts = new FontResolver(httpFontProvider(process.env.API ?? "http://127.0.0.1:34115"))
await fonts.init()
let failures = 0
const check = (ok: boolean, msg: string) => {
  console.log(ok ? "  ✓" : "  ✗", msg)
  if (!ok) failures++
}
const bytes = (s: string) => Uint8Array.from(s, (c) => c.charCodeAt(0))

/** 一页 A4，内容用 latin1 字节；字体：H 普通、B 是字框没写对的 Type3（A→私用区 U+F0A3，其余为汉字） */
function make(content: string): EditorDoc {
  const doc = new mupdf.PDFDocument()
  const H = doc.addObject({ Type: "Font", Subtype: "Type1", BaseFont: "Helvetica", Encoding: "WinAnsiEncoding" })
  const glyph = doc.addStream("100 0 5 -70 95 8 d1\n5 -70 90 78 re f", {})
  const cmap = `/CIDInit /ProcSet findresource begin 12 dict begin begincmap /CMapName /X def /CMapType 2 def 1 begincodespacerange <00> <FF> endcodespacerange 4 beginbfchar <41> <F0A3> <42> <6D89> <43> <5BC6> <44> <7532> endbfchar endcmap end end`
  const B = doc.addObject({
    Type: "Font", Subtype: "Type3", FontBBox: [0, 0, 1, -1], FontMatrix: [0.01, 0, 0, -0.01, 0, 0], FirstChar: 65, LastChar: 68, Widths: [100, 100, 100, 100],
    CharProcs: { a: glyph }, Encoding: { Type: "Encoding", Differences: [65, doc.newName("a"), doc.newName("a"), doc.newName("a"), doc.newName("a")] }, ToUnicode: doc.addStream(cmap, {}),
  })
  const p = doc.addPage([0, 0, 595, 842], 0, { Font: { H, B } }, bytes(content) as unknown as string)
  doc.insertPage(-1, p)
  const d = new EditorDoc(doc.saveToBuffer("").asUint8Array().slice(), fonts)
  d.ready()
  return d
}
const paras = (d: EditorDoc) => d.paragraphs(0).paragraphs
const find = (d: EditorDoc, head: string) => {
  const p = paras(d).find((x) => x.text.startsWith(head))
  if (!p) throw new Error(`找不到「${head}」：${paras(d).map((x) => x.text).join(" | ")}`)
  return p
}
const crop = (d: EditorDoc, y0: number, y1: number) => {
  const r = d.render(0, 2)
  return Buffer.from(r.data.slice(y0 * 2 * r.width * 4, y1 * 2 * r.width * 4))
}
const darker = (b: Buffer) => b.reduce((n, v, i) => n + (i % 4 === 0 ? 255 - v : 0), 0)

console.log("== 字框高度为 0 的 Type3 字体")
{
  const d = make("BT /B 20 Tf 100 700 Td (BC) Tj /H 20 Tf (keep) Tj ET")
  const p = find(d, "涉密")
  check(p.bbox[3] - p.bbox[1] > 14, `字框按字形重新算出（高 ${(p.bbox[3] - p.bbox[1]).toFixed(1)}）`)
  // 字在底线 y=142 以上；框只画到底线上面一点
  d.redact([{ page: 0, rects: [[98, 125, 139, 140]] }])
  const t = new mupdf.PDFDocument(d.save()).loadPage(0).toStructuredText("").asText()
  check(!/[涉密]/.test(t) && t.includes("keep"), `没框到底线也能真正涂掉，旁边的字还在（剩「${t.trim()}」）`)
}

console.log("== 细描边做的粗体")
{
  const d = make("0.05 w q 8 0 0 8 0 0 cm BT 2 Tr /H 2 Tf 12.5 87.5 Td (Bold by thin stroke) Tj ET Q BT /H 14 Tf 100 600 Td (Edit me) Tj ET")
  const a = crop(d, 120, 160)
  await d.editParagraph(0, find(d, "Edit").id, "Edited")
  const b = crop(d, 120, 160)
  check(Math.abs(darker(b) - darker(a)) < darker(a) * 0.02, `改了别的字，它的粗细不变（墨量 ${darker(a)} → ${darker(b)}）`)
  d.undo()
  d.redact([{ page: 0, rects: [[98, 225, 200, 250]] }])
  check(Math.abs(darker(crop(d, 120, 160)) - darker(a)) < darker(a) * 0.02, "涂黑别处，它的粗细也不变")
}

console.log("== 下面的内容跟着移动")
{
  // 第二行的字框和第一行有重叠（行距小于字高）；内容里有 0x80 以上的字节和 \0
  const d = make("BT /H 14 Tf 100 700 Td (First line of text) Tj 60 -15 Td (Caf\xe9 \x80 no\xebl\x00!) Tj -60 -15 Td (Third one) Tj 395 -600 Td (page) Tj ET 0 0 1 rg 50 100 20 20 re f")
  const extra = "，加上一些字让它多出一行来，看看下面的内容跟不跟着移动，别的字会不会丢掉，再多写几个字凑满一行"
  let last = 0
  const size = () => contentStreams(d.doc.findPage(0)).reduce((n, s) => n + streamBytes(s).length, 0)
  let first = 0
  for (let k = 0; k < 30; k++) {
    const p = find(d, "First")
    const t = Date.now()
    const r = await d.editParagraph(0, p.id, k % 2 ? "First line of text" : "First line of text" + extra)
    last = Date.now() - t
    if (!k) check(r.moved === 1 && Math.abs(find(d, "Caf").bbox[1] - p.bbox[1] - 15 - r.movedBy) < 1, `行距很紧的下一行也一起移动（移动 ${r.movedBy.toFixed(0)} 磅）`)
    if (k === 1) first = size()
  }
  check(find(d, "Café € noël").text.endsWith("Third one"), "特殊字节写的文字没有丢")
  check(size() < first * 1.3 && last < 500, `连着改 30 次：内容从 ${first} 到 ${size()} 字节，最后一次 ${last} ms`)
  for (let k = 0; k < 30; k++) d.undo()
  check(find(d, "First").text === "First line of text" && !d.canUndo(), "全部撤销")
}

console.log("== 换字体写不出来的符号")
{
  const d = make("BT /B 14 Tf 100 700 Td (A) Tj /H 14 Tf 16 0 Td (yes) Tj /B 14 Tf 26 0 Td (A) Tj /H 14 Tf 16 0 Td (no) Tj ET")
  const p = paras(d).find((x) => x.text.includes("yes"))!
  const r = await d.editParagraph(0, p.id, p.text.replace("no", "none"))
  const t = paras(d).map((x) => x.text).join("").replace(/\s/g, "")
  check(!r.missingChars && t === "\uf0a3yes\uf0a3none", `原样保留（${[...t].map((c) => (c === "\uf0a3" ? "□" : c)).join("")}）`)
  const pic = d.render(0, 2)
  const black = d.search(0, "\uf0a3").map(([[x0, y0, x1, y1]]) => pic.data[(Math.round(y0 + y1) * pic.width + Math.round(x0 + x1)) * 4] < 50)
  check(black.length === 2 && black.every(Boolean), "画面上两个方块都在")
  check(d.search(0, "yes").length === 1 && d.search(0, "\uf0a3").length === 2, "没有带进旁边的字")
}

console.log("== 单词之间没有空格字符、叠着画的粗体")
{
  const d = make("BT /H 14 Tf 100 700 Td (Hello) Tj 38 0 Td (World) Tj ET BT /H 14 Tf 100 600 Td (Title) Tj 0.3 0 Td (Title) Tj 0 0.3 Td (Title) Tj ET BT /H 14 Tf 100 500 Td 3 Tc (Spaced) Tj ET")
  check(find(d, "Hello").text === "Hello World", `按间隙补空格（${find(d, "Hello").text}）`)
  check(find(d, "Spaced").text === "Spaced", "字距整体拉开的不补")
  const t = find(d, "Title")
  const P = d.paragraphs(0)
  check(paras(d).filter((p) => p.text.includes("Title")).length === 1 && t.text === "Title" && P.styles[t.textStyles[0]].bold, `画了 3 遍只算一次，认作粗体（${t.text}）`)
  check(d.search(0, "title").length === 1, "搜索只找到一处")
  await d.editParagraph(0, t.id, "Titles")
  check(paras(d).map((p) => p.text).filter((x) => x.includes("Title")).join() === "Titles", "修改后几遍都换掉了")
}

console.log(failures ? `\n失败 ${failures} 项` : "\n全部通过")
process.exit(failures ? 1 : 0)
