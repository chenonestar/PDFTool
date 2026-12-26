// 真实文件压力测试：对一个文件夹里的每个 PDF 抽几页，把主要功能都做一遍并核对结果。
// 用法（需先启动 devserver）：node scripts/stress.ts <文件夹> [同时处理几个=4]
// 核对：改一段字时别的文字不变、撤销后画面逐像素还原、涂黑的字真的没了、保存后重新打开内容还在、poppler 也能打开。
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { execFileSync, spawn } from "node:child_process"

const LIMIT = 100 // 单个文件最多处理多少秒

if (process.argv[2] !== "--one") {
  const dir = process.argv[2]
  const files = fs.readdirSync(dir).filter((f) => /\.pdf$/i.test(f)).sort()
  const lanes = Number(process.argv[3] ?? 4)
  let next = 0
  let bad = 0
  await Promise.all(
    Array.from({ length: lanes }, async () => {
      while (next < files.length) {
        const f = files[next++]
        const t = Date.now()
        const out = await new Promise<string>((done) => {
          const c = spawn(process.execPath, [import.meta.filename, "--one", path.join(dir, f)], { stdio: ["ignore", "pipe", "ignore"] })
          let s = ""
          c.stdout.on("data", (d) => (s += d))
          const timer = setTimeout(() => ((s += "\n!! 超时\n"), c.kill("SIGKILL")), LIMIT * 1000)
          c.on("close", (code) => (clearTimeout(timer), done(code && !s.includes("超时") ? s + `\n!! 进程退出 ${code}\n` : s)))
        })
        const lines = out.split("\n").filter((l) => l.startsWith("!! "))
        const info = out.split("\n").find((l) => l.startsWith("== ")) ?? ""
        if (lines.length) bad++
        console.log(`${lines.length ? "✗" : "✓"} ${f} ${((Date.now() - t) / 1000).toFixed(0)}s ${info.slice(3)}${lines.map((l) => "\n    " + l.slice(3)).join("")}`)
      }
    }),
  )
  console.log(`\n${files.length} 个文件，${bad} 个有问题`)
  process.exit(bad ? 1 : 0)
}

const mupdf = await import("mupdf")
const { EditorDoc } = await import("../src/engine/editor.ts")
const toolbox = await import("../src/engine/toolbox.ts")
const { FontResolver, httpFontProvider } = await import("../src/engine/fonts.ts")
const { fixChar, Overprints } = await import("../src/engine/fixchar.ts")
const { pdfToDocx } = await import("../src/engine/docx.ts")
const fonts = new FontResolver(httpFontProvider(process.env.API ?? "http://127.0.0.1:34115"))
await fonts.init()

const file = process.argv[3]
const bytes = new Uint8Array(fs.readFileSync(file))
const say = (m: string) => console.log("!! " + m.replace(/\s+/g, " ").slice(0, 400))
const step = async <T>(name: string, fn: () => T | Promise<T>): Promise<T | undefined> => {
  try {
    return await fn()
  } catch (e) {
    const er = e as Error
    say(`${name}：${er.message.slice(0, 200)} @ ${(er.stack ?? "").split("\n").filter((l) => l.includes("/src/")).slice(0, 3).map((l) => l.replace(/.*\/src\//, "").replace(")", "")).join(" < ")}`)
    if (e instanceof WebAssembly.RuntimeError) process.exit(3)
  }
}
const squash = (s: string) => s.replace(/\s+/g, "")
// 页面上的字（叠着画几遍的只算一个，方正字体的错码换成正确的字）
const text = (doc: import("mupdf").Document, i: number) => {
  let out = ""
  const drawn = new Overprints<{ c: string; ox: number; oy: number }>()
  doc.loadPage(i).toStructuredText("inhibit-spaces").walk({
    onChar(c, o, f, size) {
      if (/\S/.test(c) && !drawn.twin({ c, ox: o[0], oy: o[1] }, size)) out += fixChar(c, f.getName())
    },
  })
  return out
}
// 字的多重集合：不受段落顺序变化影响
const bag = (s: string) => {
  const m = new Map<string, number>()
  for (const c of s) m.set(c, (m.get(c) ?? 0) + 1)
  return m
}
const missing = (from: string, to: string) => {
  const b = bag(to)
  let out = ""
  for (const [c, n] of bag(from)) out += c.repeat(Math.max(0, n - (b.get(c) ?? 0)))
  return out
}
const same = (a: Uint8ClampedArray | Uint8Array, b: Uint8ClampedArray | Uint8Array) => a.length === b.length && Buffer.compare(Buffer.from(a), Buffer.from(b)) === 0
const poppler = (b: Uint8Array, want: number, what: string) => {
  const p = path.join(os.tmpdir(), `stress-${process.pid}.pdf`)
  fs.writeFileSync(p, b)
  try {
    const n = Number(execFileSync("pdfinfo", [p], { stdio: ["ignore", "pipe", "ignore"] }).toString().match(/Pages:\s+(\d+)/)?.[1])
    if (n !== want) say(`${what}：poppler 读到 ${n} 页，应为 ${want}`)
  } catch {
    say(`${what}：poppler 打不开`)
  } finally {
    fs.rmSync(p, { force: true })
  }
}

const d = new EditorDoc(bytes.slice(), fonts)
if (d.needsPassword()) {
  console.log("== 需要密码，跳过")
  process.exit(0)
}
const note = d.ready()
const n = d.pageCount
const pages = [...new Set([0, Math.floor(n / 3), Math.floor((2 * n) / 3), n - 1])]
let paras = 0
const chains = { done: 0, full: 0 } // 连续改 16 次的页数；放不下没改的页数
const edited: [number, string][] = []

for (const i of pages) {
  const scale = Math.min(1, 1400 / Math.max(d.pageBounds(i)[2], d.pageBounds(i)[3]))
  const pic = () => d.render(i, scale).data
  const before = await step(`第 ${i + 1} 页显示`, pic)
  if (!before) continue
  const ps = (await step(`第 ${i + 1} 页识别段落`, () => d.paragraphs(i).paragraphs)) ?? []
  paras += ps.length
  const all = text(d.doc, i)
  const lost = missing(squash(ps.map((p) => p.text).join("")), all)
  if (lost.length > 5) say(`第 ${i + 1} 页：段落里的字和页面对不上 ${lost.slice(0, 40)}`)

  // 改字：取最长的一段和中间的一段
  const pick = [...new Set([[...ps].sort((a, b) => b.text.length - a.text.length)[0], ps[Math.floor(ps.length / 2)]].filter(Boolean))]
  for (const p of pick) {
    const mark = "核对甲乙"
    const r = await step(`第 ${i + 1} 页改「${p.text.slice(0, 12)}」`, () => d.editParagraph(i, p.id, p.text + mark))
    if (!r) continue
    const now = text(d.doc, i)
    const gone = missing(all, now)
    if (gone.length) say(`第 ${i + 1} 页改「${p.text.slice(0, 12)}」后少了 ${gone.length} 个字：${gone.slice(0, 40)}`)
    const more = missing(now, all + mark)
    if (more.length) say(`第 ${i + 1} 页改「${p.text.slice(0, 12)}」后多了 ${more.length} 个字：${more.slice(0, 40)}`)
    await step(`第 ${i + 1} 页撤销`, () => d.undo())
    if (!same(before, pic())) say(`第 ${i + 1} 页改「${p.text.slice(0, 12)}」撤销后画面不一样`)
  }
  // 同一段连着改很多次（下面的内容跟着上下移动）：不能越来越慢，别的字不能丢
  if (pick.length) {
    const p0 = pick[0]
    let steps = 0
    let slow = 0
    let full = false
    await step(`第 ${i + 1} 页连续改`, async () => {
      const extra = "再多加上一些字让它多出一行来".repeat(3)
      const head = [...p0.text].slice(0, 6).join("")
      for (let k = 0; k < 16; k++) {
        // 改长以后可能和下一段连成一段：只增删自己加的字
        const now = d.paragraphs(i).paragraphs
        const near = k % 2 ? now.find((p) => p.text.includes(extra)) : now.filter((p) => p.text.startsWith(head)).sort((a, b) => Math.abs(a.bbox[1] - p0.bbox[1]) - Math.abs(b.bbox[1] - p0.bbox[1]))[0]
        if (!near) break
        const t = Date.now()
        // 和界面上一样：放不下就不改（强行写入会和下面的字重叠）
        const r = await d.editParagraph(i, near.id, k % 2 ? near.text.replace(extra, "") : near.text + extra, "check")
        if (!r.applied) {
          full = true
          break
        }
        steps++
        slow = Date.now() - t
      }
    })
    if (full) chains.full++
    else if (steps < 16) chains.full++ // 居中、靠右的行改长后各成一段，不好接着改
    else {
      chains.done++
      if (slow > 1500) say(`第 ${i + 1} 页连续改 16 次后，一次要 ${slow} ms`)
      const now = text(d.doc, i)
      const gone = missing(all, now)
      const more = missing(now, all)
      if (gone.length || more.length) say(`第 ${i + 1} 页连续改 16 次后：少了「${gone.slice(0, 30)}」多了「${more.slice(0, 30)}」`)
    }
    for (let k = 0; k < steps; k++) await step(`第 ${i + 1} 页撤销`, () => d.undo())
    if (steps && !same(before, pic())) say(`第 ${i + 1} 页连续改 ${steps} 次再全部撤销，画面不一样`)
  }
  // 涂黑中间一段的第一行
  const q = ps[Math.floor(ps.length / 2)]
  if (q && q.text.length > 3) {
    const [x0, y0, x1, y1] = q.bbox
    const area: [number, number, number, number] = [x0 - 1, y0 - 1, x1 + 1, y1 + 1]
    const c = await step(`第 ${i + 1} 页涂黑`, () => d.redact([{ page: i, rects: [area] }]))
    if (c !== undefined) {
      // 用字的位置核对：框里不应再有字
      let left = ""
      d.doc.loadPage(i).toStructuredText("inhibit-spaces").walk({
        onChar(ch, _o, _f, _s, quad) {
          const cx = (quad[0] + quad[6]) / 2, cy = (quad[1] + quad[7]) / 2
          if (/\S/.test(ch) && cx > x0 && cx < x1 && cy > y0 && cy < y1) left += ch
        },
      })
      if (left) say(`第 ${i + 1} 页涂黑后框里还有字：${left.slice(0, 40)}`)
      await step(`第 ${i + 1} 页撤销涂黑`, () => d.undo())
      if (!same(before, pic())) say(`第 ${i + 1} 页撤销涂黑后画面不一样`)
    }
  }
  // 留下一处修改和几种批注，保存后核对
  if (pick[0] && (await step(`第 ${i + 1} 页改字（保存用）`, () => d.editParagraph(i, pick[0].id, pick[0].text + "已改")))) edited.push([i, "已改"])
  await step(`第 ${i + 1} 页高亮`, () => d.addMarkup(i, "highlight", [[60, 60, 160, 80]], { color: [1, 1, 0], opacity: 1, width: 1 } as never))
  await step(`第 ${i + 1} 页便签`, () => d.addNote(i, [80, 80], "备注", { color: [1, 1, 0], opacity: 1, width: 1 } as never))
  await step(`第 ${i + 1} 页搜索`, () => ps[0] && !d.search(i, squash(ps[0].text).slice(0, 3)).length && ps[0].text.length > 3 && !/[^\u4e00-\u9fa5]/.test(squash(ps[0].text).slice(0, 3)) && say(`第 ${i + 1} 页搜不到「${ps[0].text.slice(0, 3)}」`))
}

const want = pages.map((i) => text(d.doc, i))
const annots = pages.map((i) => d.annots(i).length)
const saved = await step("保存", () => d.save())
if (saved) {
  const r = new EditorDoc(saved.slice(), fonts)
  const w = r.ready()
  if (w) say("保存后再打开：" + w)
  if (r.pageCount !== n) say(`保存后 ${r.pageCount} 页，应为 ${n}`)
  pages.forEach((i, k) => {
    if (text(r.doc, i) !== want[k]) say(`保存后第 ${i + 1} 页文字变了：少「${missing(want[k], text(r.doc, i)).slice(0, 30)}」多「${missing(text(r.doc, i), want[k]).slice(0, 30)}」`)
    if (r.annots(i).length !== annots[k]) say(`保存后第 ${i + 1} 页批注 ${r.annots(i).length} 个，应为 ${annots[k]}`)
  })
  poppler(saved, n, "保存")
  if (saved.length > bytes.length * 1.3 + 2e6) say(`保存后从 ${(bytes.length / 1e6).toFixed(1)} MB 变成 ${(saved.length / 1e6).toFixed(1)} MB`)
  r.dispose()
}
d.dispose()

// 页面操作
const o = new EditorDoc(bytes.slice(), fonts)
o.ready()
const last = text(o.doc, n - 1)
await step("移动、旋转、删除、插入页面", () => {
  o.rotatePages([0], 90)
  o.movePages([n - 1], 0)
  if (text(o.doc, 0) !== last) say("移到最前面的页内容不对")
  o.insertBlank(1, [595, 842])
  o.insertPDF(2, bytes.slice(), "", [0])
  if (n > 2) o.deletePages([n])
  o.cropPages([0], 0, [50, 50, 300, 400])
})
await step("页面操作后保存", () => poppler(o.save(), n + 2 - (n > 2 ? 1 : 0), "页面操作后保存"))
await step("提取", () => poppler(o.extractPages([0]), 1, "提取"))
o.dispose()

// 工具箱
const a = (await step("工具箱打开", () => toolbox.openFile(bytes.slice())))!
const b = (await step("工具箱打开", () => toolbox.openFile(bytes.slice())))!
if (a && b) {
  await step("合并", async () => {
    const m = await toolbox.merge([{ fid: a.fid, name: "a" }, { fid: b.fid, name: "b" }], true)
    poppler(m.bytes, 2 * n, "合并")
  })
  await step("拆分", async () => {
    const parts = await toolbox.split(a.fid, { mode: "every", n: Math.max(1, Math.ceil(n / 3)) })
    if (parts.reduce((s, p) => s + p.pages, 0) !== n) say("拆分后页数对不上")
    poppler(parts[0].bytes, parts[0].pages, "拆分")
  })
  await step("压缩", async () => {
    const c = await toolbox.compress(a.fid, { dpi: 150, quality: 75 } as never)
    if (c.bytes.length > bytes.length * 1.02 + 2000) say(`压缩后反而变大 ${bytes.length} → ${c.bytes.length}`)
    poppler(c.bytes, n, "压缩")
  })
  await step("转文字", () => toolbox.toText(a.fid, pages, false, false, false))
  await step("转图片", () => toolbox.toImage(a.fid, 0, 100, "png", 90))
  await step("转 Word", async () => {
    const w = await pdfToDocx(new mupdf.PDFDocument(bytes.slice()), pages, "x")
    if (!w.bytes.length) say("转 Word 没有内容")
  })
}
console.log(`== ${n} 页，抽 ${pages.length} 页 ${paras} 段，连续改 ${chains.done} 页（另有 ${chains.full} 页放不下没改）${note ? "，" + note : ""}`)
process.exit(0)
