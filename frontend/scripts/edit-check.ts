// 阶段 0 端到端检查：段落编辑 → 撤销/重做 → 保存 → 重新打开验证，并输出前后对比图。
import { spawn } from "node:child_process"
import fs from "node:fs"
import path from "node:path"
import * as mupdf from "mupdf"
import { EditorDoc, flatOutline } from "../src/engine/editor.ts"
import { openError } from "../src/engine/badfile.ts"
import * as toolbox from "../src/engine/toolbox.ts"
import { FontResolver, httpFontProvider } from "../src/engine/fonts.ts"
import { httpOcrBackend } from "../src/engine/ocr.ts"

// 各部分互不依赖，轮流分给 4 个进程同时跑；PART 是进程自己的编号
const PARTS = 4
if (process.env.PART === undefined) {
  const codes = await Promise.all(
    Array.from({ length: PARTS }, async (_, k) => {
      const child = spawn(process.execPath, [import.meta.filename], { env: { ...process.env, PART: String(k) } })
      let log = ""
      child.stdout.on("data", (d) => (log += d))
      child.stderr.on("data", (d) => (log += d))
      const code = await new Promise<number>((r) => child.on("exit", (c) => r(c ?? 1)))
      console.log(log.trimEnd())
      return code
    }),
  )
  console.log(codes.some(Boolean) ? "\n有失败的项目" : "\n全部通过")
  process.exit(codes.some(Boolean) ? 1 : 0)
}
let nth = 0
let since = Date.now()
function part() {
  if (nth) lap()
  since = Date.now()
  return nth++ % PARTS === Number(process.env.PART)
}
function lap() {
  if ((nth - 1) % PARTS === Number(process.env.PART)) console.log(`  （第 ${nth} 部分：${((Date.now() - since) / 1000).toFixed(1)} 秒）`)
}

const S = "../testdata/samples/"
const OUT = "../testdata/out/"
fs.mkdirSync(OUT, { recursive: true })
const fonts = new FontResolver(httpFontProvider(process.env.API ?? "http://127.0.0.1:34115"))
await fonts.init()

let failures = 0
const check = (ok: boolean, msg: string) => {
  console.log(ok ? "  ✓" : "  ✗", msg)
  if (!ok) failures++
}
const png = (d: EditorDoc, i: number, file: string) => {
  const r = d.render(i, 1.5)
  const pix = new mupdf.Pixmap(mupdf.ColorSpace.DeviceRGB, [0, 0, r.width, r.height], false)
  const dst = pix.getPixels()
  for (let k = 0, j = 0; k < r.data.length; k += 4, j += 3) {
    dst[j] = r.data[k]; dst[j + 1] = r.data[k + 1]; dst[j + 2] = r.data[k + 2]
  }
  fs.writeFileSync(path.join(OUT, file), pix.asPNG())
}
const vectorCount = (d: EditorDoc, i: number) => {
  let n = 0
  const dev = new mupdf.Device({ fillPath() { n++ }, strokePath() { n++ } })
  d.doc.loadPage(i).runPageContents(dev, mupdf.Matrix.identity)
  dev.close()
  return n
}
const pageText = (d: EditorDoc | mupdf.Document, i: number) =>
  (d instanceof EditorDoc ? d.doc : d).loadPage(i).toStructuredText("inhibit-spaces").asText().replace(/\s+/g, "")

// replace 写成 "!删除" 表示删除整段；expect 检查排版结果
interface Case { id: number; find: string; replace: string; note: string; expect?: { moved?: boolean; shrink?: boolean } }

async function run(file: string, cases: Case[], password = "") {
  const name = path.basename(file, ".pdf")
  console.log(`\n== ${name}`)
  const d = new EditorDoc(fs.readFileSync(path.join(S, file)), fonts)
  if (d.needsPassword()) check(d.authenticate(password), "密码认证")
  d.ready()
  png(d, 0, `${name}-前.png`)
  const vec0 = vectorCount(d, 0)
  const before = d.paragraphs(0).paragraphs.map((p) => p.text)
  const expected: string[] = []
  const t0 = performance.now()
  for (const c of cases) {
    // 编辑后段落顺序会变（新文字写在内容流末尾），所以按文字查找段落
    const ps = d.paragraphs(0).paragraphs
    const p = ps.find((x) => x.text === c.find) ?? ps.find((x) => x.text.includes(c.find))
    check(!!p, `找到「${c.find}」`)
    if (!p) continue
    const nt = c.replace === "!删除" ? "" : p.text.replace(c.find, c.replace)
    // 同一段改第二次时，前一次的期望结果作废
    const prev = expected.indexOf(p.text)
    if (prev >= 0) expected.splice(prev, 1)
    const rep = await d.editParagraph(0, p.id, nt)
    if (c.expect?.moved) check(rep.moved > 0, `下方内容随之移动（${rep.moved} 段，${rep.movedBy.toFixed(1)}pt）`)
    if (c.expect?.shrink) check(rep.shrink < 1 && rep.lines === 1, `单元格内缩小字号保持单行（${Math.round(rep.shrink * 100)}%）`)
    expected.push(nt)
    console.log(`    ${c.note}：${rep.lines} 行${rep.overflow ? "（超出原区域）" : ""}；字体 ${rep.fonts.map((f) => f.face + (f.substituted ? "[替换]" : "") + (f.fallbackChars ? `（回退：${f.fallbackChars}）` : "")).join("、")}${rep.synthBold ? "；伪粗体" : ""}${rep.missingChars ? `；无字体可用、已省略：${rep.missingChars}` : ""}`)
    expected[expected.length - 1] = [...nt].filter((ch) => !rep.missingChars.includes(ch)).join("")
  }
  console.log(`    编辑耗时 ${(performance.now() - t0).toFixed(0)} ms`)
  const txt = pageText(d, 0)
  for (const e of expected) if (e) check(txt.includes(e.replace(/\s+/g, "")), `新文字已写入：${e.slice(0, 24)}…`)
  // 未修改的段落应保持不变
  const untouched = before.filter((t) => !cases.some((c) => t.includes(c.find)))
  check(untouched.every((t) => txt.includes(t.replace(/\s+/g, ""))), `未修改的 ${untouched.length} 个段落文字保持不变`)
  check(vectorCount(d, 0) === vec0, `线条/色块数量不变（${vec0}）`)
  png(d, 0, `${name}-后.png`)

  // 撤销 / 重做
  const steps = d.doc.getJournal().steps.length
  for (let k = 0; k < cases.length; k++) d.undo()
  check(pageText(d, 0) === pageText(new EditorDoc(fs.readFileSync(path.join(S, file)), fonts).doc.needsPassword() ? (() => { const x = new EditorDoc(fs.readFileSync(path.join(S, file)), fonts); x.authenticate(password); return x })() : new EditorDoc(fs.readFileSync(path.join(S, file)), fonts), 0), `撤销 ${steps} 步后恢复原文`)
  for (let k = 0; k < cases.length; k++) d.redo()
  check(pageText(d, 0) === txt, "重做后恢复修改")

  // 保存并重新打开
  const t1 = performance.now()
  const bytes = d.save()
  const orig = fs.statSync(path.join(S, file)).size
  console.log(`    保存耗时 ${(performance.now() - t1).toFixed(0)} ms，体积 ${(orig / 1024).toFixed(1)} KB → ${(bytes.length / 1024).toFixed(1)} KB`)
  fs.writeFileSync(path.join(OUT, `${name}-已编辑.pdf`), bytes)
  const re = new mupdf.PDFDocument(bytes)
  if (password) {
    check(re.needsPassword(), "保存后仍然加密")
    re.authenticatePassword(password)
  }
  check(pageText(re, 0) === txt, "重新打开后文字一致")
  check(!d.dirty, "保存后不再标记为未保存")
}

if (part()) await run("01-通知-混合字体.pdf", [
  { id: 0, find: "关于开展文档处理效率提升工作的通知", replace: "关于提升文档效率的通知", note: "居中标题改短" },
  { id: 1, find: "年度工作部署", replace: "2027年度重点工作部署和技术规划", note: "两端对齐段落加长" },
  { id: 3, find: "签字确认", replace: "签字并加盖公章确认", note: "混合样式段落（粗体/红色）" },
  { id: 4, find: "仍有提升空间", replace: "仍有提升空间（含生僻字：𬌗、𫓧、䶮）", note: "楷体段落加生僻字（测试缺字回退）" },
  { id: 6, find: "办公室", replace: "综合办公室", note: "右对齐改长" },
  { id: 0, find: "请各单位于11月30日前", replace: "!删除", note: "删除整段", expect: { moved: true } },
  { id: 0, find: "认真组织实施", replace: "认真组织实施，并于每月底前汇总上报执行情况，由办公室统一督办", note: "段落加长一行", expect: { moved: true } },
])
if (part()) await run("02-表格.pdf", [
  { id: 8, find: "笔记本电脑", replace: "高性能笔记本电脑（含扩展坞）", note: "表格单元格加长", expect: { shrink: true } },
  { id: 10, find: "6,800", replace: "7,200", note: "改数字" },
  { id: 1, find: "金额单位为元", replace: "金额单位为人民币元", note: "表格上方正文" },
])
if (part()) await run("03-双栏.pdf", [
  { id: 2, find: "华东、华南两个区域", replace: "华东、华南、西南三个区域", note: "双栏左栏段落" },
  { id: 12, find: "仍有提升空间", replace: "仍有较大提升空间", note: "双栏右栏段落" },
])
if (part()) await run("06-加密-密码1234.pdf", [
  { id: 1, find: "现将有关事项通知如下", replace: "现将相关事项通知如下", note: "加密文件改字" },
], "1234")

if (part()) {
  console.log("== 红章导出与屏幕批注移动")
  const file = S + "10-红章.pdf"
  // 导出的 PNG 里，红章圆环上的像素应为红色、四角透明
  const ringPixel = (bytes: Uint8Array) => {
    const p = new mupdf.Image(bytes).toPixmap()
    const n = p.getNumberOfComponents(), w = p.getWidth(), h = p.getHeight(), px = p.getPixels()
    // 从左边往中间找第一个不透明像素（圆环外沿）
    const y = h >> 1
    for (let x = 0; x < w >> 1; x++) {
      const i = (y * w + x) * n
      if (n === 4 && px[i + 3] < 200) continue
      return { rgb: [px[i], px[i + 1], px[i + 2]], corner: n === 4 ? px[3] : 255 }
    }
    return { rgb: [0, 0, 0], corner: 255 }
  }
  const d = new EditorDoc(fs.readFileSync(file), fonts)
  d.ready()
  for (const info of d.images(0)) {
    const r = ringPixel(d.exportImage(0, info.id))
    const red = r.rgb[0] > 150 && r.rgb[1] < 90 && r.rgb[2] < 90
    check(red && r.corner === 0, `导出 ${info.kind}/${info.sub || "正文"}：圆环为红色 ${r.rgb}，四角透明 ${r.corner === 0}`)
  }
  // 屏幕批注（mupdf 不提供 getRect）可以移动
  const scr = d.images(0).find((x) => x.sub === "Screen")!
  const b = scr.bbox
  const to: [number, number, number, number] = [b[0] + 40, b[1] + 30, b[2] + 40, b[3] + 30]
  let moved = false
  try {
    d.moveImage(0, scr.id, to)
    moved = d.images(0).some((x) => x.sub === "Screen" && x.bbox.every((v, i) => Math.abs(v - to[i]) < 1.5))
  } catch (e) {
    console.log("   ", (e as Error).message)
  }
  check(moved, "屏幕批注可以移动")
}

if (part()) {
  console.log("== 页面操作")
  const d = new EditorDoc(fs.readFileSync(S + "07-大文件-600页.pdf"), fonts)
  d.ready()
  const head = (i: number) => d.doc.loadPage(i).toStructuredText("").asText().split("\n")[0].trim()
  const label = (i: number) => (head(i).match(/第 (\d+) 页/) ?? [])[1] ?? head(i)
  const n0 = d.pageCount
  // 删除
  d.deletePages([1, 2, 5])
  check(d.pageCount === n0 - 3 && label(1) === "4" && label(2) === "5" && label(3) === "7", `删除第 2、3、6 页：剩 ${d.pageCount} 页，第 2 页现在是原第 ${label(1)} 页`)
  d.undo()
  check(d.pageCount === n0 && label(1) === "2", "撤销删除")
  let threw = false
  try {
    d.deletePages([...Array(n0).keys()])
  } catch {
    threw = true
  }
  check(threw && d.pageCount === n0, "不能删除全部页面")
  // 旋转
  const b0 = d.pageBounds(0)
  d.rotatePages([0], 90)
  const b1 = d.pageBounds(0)
  check(Math.abs(b1[2] - (b0[3] - b0[1])) < 1 && Math.abs(b1[3] - (b0[2] - b0[0])) < 1, `旋转 90°：页面宽高互换（${Math.round(b0[2])}×${Math.round(b0[3])} → ${Math.round(b1[2])}×${Math.round(b1[3])}）`)
  d.rotatePages([0], 270)
  check(d.doc.loadPage(0).getObject().get("Rotate").asNumber() === 0, "再转 270° 回到 0°")
  d.undo()
  d.undo()
  // 移动：把第 5、6 页移到第 2 页前面
  const at = d.movePages([4, 5], 1)
  check(at === 1 && label(0) === "1" && label(1) === "5" && label(2) === "6" && label(3) === "2", `移动第 5、6 页到第 2 页前：顺序 ${[0, 1, 2, 3].map(label).join(",")}`)
  // 移到最后
  d.movePages([0], d.pageCount)
  check(label(d.pageCount - 1) === "1", "移到最后")
  check(d.movePages([3], 3) === -1, "位置不变时不算一次操作")
  d.undo()
  d.undo()
  check([0, 1, 2, 3].map(label).join(",") === "1,2,3,4", "撤销两次移动后恢复原顺序")
  // 书签跟着页面走
  const ch2 = () => d.outline().find((o) => o.title.startsWith("第 2 章"))
  check(ch2()?.page === 100, `书签"${ch2()?.title}"指向第 ${(ch2()?.page ?? -2) + 1} 页`)
  d.movePages([100], 0)
  check(ch2()?.page === 0, "移动页面后书签仍指向同一页")
  d.undo()
  // 插入空白页
  d.insertBlank(1, [300, 400], 2)
  const bb = d.pageBounds(1)
  check(d.pageCount === n0 + 2 && bb[2] === 300 && bb[3] === 400 && head(1) === "" && label(3) === "2", "插入 2 张 300×400 的空白页")
  d.undo()
  // 插入其他 PDF（含加密的）
  const c = d.insertPDF(0, fs.readFileSync(S + "03-双栏.pdf"))
  check(c >= 1 && d.pageCount === n0 + c && head(0).includes("双栏"), `插入其他 PDF 的 ${c} 页到最前面`)
  d.undo()
  let need = ""
  try {
    d.insertPDF(0, fs.readFileSync(S + "06-加密-密码1234.pdf"))
  } catch (e) {
    need = (e as Error).message
  }
  const c2 = d.insertPDF(0, fs.readFileSync(S + "06-加密-密码1234.pdf"), "1234")
  check(need === "NEED_PASSWORD" && c2 >= 1 && d.pageCount === n0 + c2, "插入加密 PDF：先要求密码，给了密码后插入")
  d.undo()
  // 插入图片页
  const img = new mupdf.Pixmap(mupdf.ColorSpace.DeviceRGB, [0, 0, 1600, 900], false)
  img.clear(200)
  d.insertImages(2, [img.asPNG(), img.asJPEG(80, false)])
  const ib = d.pageBounds(2)
  const imgs = d.images(2)
  check(d.pageCount === n0 + 2 && Math.round(ib[2]) === 842 && Math.round(ib[3]) === 595 && imgs.length === 1 && imgs[0].w === 1600, `插入 2 张图片页：横向 A4，图片 ${imgs[0]?.w}×${imgs[0]?.h}`)
  d.undo()
  check(d.pageCount === n0, "撤销插入图片页")
  // 提取
  const out = d.extractPages([0, 9, 99])
  const x = new mupdf.PDFDocument(out)
  const xl = [0, 1, 2].map((i) => (x.loadPage(i).toStructuredText("").asText().match(/第 (\d+) 页/) ?? [])[1])
  check(x.countPages() === 3 && xl.join(",") === "1,10,100" && d.pageCount === n0, `提取第 1、10、100 页为新文件（${(out.length / 1024).toFixed(0)} KB），原文档不变`)
  // 保存后重新打开
  d.deletePages([0])
  d.rotatePages([0], 180)
  const saved = d.save()
  const d2 = new EditorDoc(saved, fonts)
  d2.ready()
  check(d2.pageCount === n0 - 1 && d2.doc.loadPage(0).getObject().getInheritable("Rotate").asNumber() === 180, "删除、旋转后保存，重新打开后一致")
}

if (part()) {
  console.log("== 书签编辑")
  const d = new EditorDoc(fs.readFileSync(S + "07-大文件-600页.pdf"), fonts)
  d.ready()
  const o0 = d.outline()
  check(o0.length > 0 && o0.every((o) => o.ref > 0), `读到 ${o0.length} 个书签，都有对象编号`)
  // 改名、删除第 2 章（连同子书签）、新增一个指向第 50 页的子书签、把最后一章缩进
  const ch2 = o0.findIndex((o) => o.title.startsWith("第 2 章"))
  const ch3 = o0.findIndex((o) => o.title.startsWith("第 3 章"))
  const list = o0.map((o) => ({ ...o }))
  list[0].title = "第一章（改名）"
  const added = { title: "新书签", page: 49, depth: 1, hasChildren: false, ref: 0, open: true }
  const edited = [...list.slice(0, ch2), added, ...list.slice(ch3)]
  d.setOutline(edited)
  const o1 = d.outline()
  check(o1.length === edited.length && o1[0].title === "第一章（改名）" && o1[0].page === 0, `改名后仍指向第 1 页（${o1.length} 个书签）`)
  check(!o1.some((o) => o.title.startsWith("第 2 章")), "删除第 2 章及其子书签")
  const a = o1.find((o) => o.title === "新书签")
  check(a?.page === 49 && a.depth === 1, `新增的子书签指向第 ${(a?.page ?? -2) + 1} 页，层级 ${a?.depth}`)
  check(o1.find((o) => o.title.startsWith("第 3 章"))?.page === 200, "其他书签的目标页不变")
  d.undo()
  check(d.outline().length === o0.length && d.outline()[0].title === o0[0].title, "撤销书签编辑")
  d.redo()
  // 全部删除，再给没有书签的文件新建
  d.setOutline([])
  check(d.outline().length === 0, "删除全部书签")
  d.setOutline([{ title: "从头建的书签", page: 9, depth: 0, hasChildren: false, ref: 0, open: true }])
  const saved = d.save()
  const d2 = new EditorDoc(saved, fonts)
  d2.ready()
  const o2 = d2.outline()
  check(o2.length === 1 && o2[0].title === "从头建的书签" && o2[0].page === 9, "新建书签保存后重新打开一致")
}

if (part()) {
  console.log("== 裁剪页面")
  const d = new EditorDoc(fs.readFileSync(S + "08-横向纵向混排.pdf"), fonts)
  d.ready()
  const sz = (i: number) => {
    const b = d.pageBounds(i)
    return [Math.round(b[2] - b[0]), Math.round(b[3] - b[1])]
  }
  const s0 = [sz(0), sz(1)]
  // 第 1 页四周各留 50、60、70、80 磅的边距
  const b = d.pageBounds(0)
  d.cropPages([0], 0, [b[0] + 50, b[1] + 60, b[2] - 70, b[3] - 80])
  check(sz(0)[0] === s0[0][0] - 120 && sz(0)[1] === s0[0][1] - 140 && sz(1).join() === s0[1].join(), `只裁本页：${s0[0].join("×")} → ${sz(0).join("×")}，第 2 页不变`)
  // 裁剪后页面上的文字位置随之平移（左上角那行字离左边近了 50）
  d.undo()
  check(sz(0).join() === s0[0].join(), "撤销裁剪")
  // 全部页面按同样的边距（第 2 页方向不同）
  d.cropPages([0, 1], 0, [b[0] + 30, b[1] + 30, b[2] - 30, b[3] - 30])
  check(sz(0)[0] === s0[0][0] - 60 && sz(1)[0] === s0[1][0] - 60 && sz(1)[1] === s0[1][1] - 60, `全部页面按同样边距：${sz(0).join("×")}、${sz(1).join("×")}`)
  // 旋转过的页面也按显示方向裁
  d.rotatePages([0], 90)
  const r0 = sz(0)
  const rb = d.pageBounds(0)
  d.cropPages([0], 0, [rb[0] + 100, rb[1], rb[2], rb[3]])
  check(sz(0)[0] === r0[0] - 100 && sz(0)[1] === r0[1], `旋转 90° 后裁掉左边 100：${r0.join("×")} → ${sz(0).join("×")}`)
  // 恢复原始大小
  d.cropPages([0, 1], 0, null)
  check(sz(1).join() === s0[1].join(), "恢复原始大小")
  // 太小的区域
  let msg = ""
  try {
    d.cropPages([0], 0, [0, 0, 5, 5])
  } catch (e) {
    msg = (e as Error).message
  }
  check(msg.includes("太小"), "区域太小时提示")
  d.cropPages([1], 1, [20, 20, 200, 200])
  const d2 = new EditorDoc(d.save(), fonts)
  d2.ready()
  const b2 = d2.pageBounds(1)
  check(Math.round(b2[2] - b2[0]) === 180 && Math.round(b2[3] - b2[1]) === 180, "裁剪后保存，重新打开后一致")
}

if (part()) {
  console.log("== 工具箱：合并、拆分")
  const open = (name: string, pw = "") => {
    const f = toolbox.openFile(fs.readFileSync(S + name))
    return f.needsPassword ? toolbox.authFile(f.fid, pw)! : f
  }
  const a = open("01-通知-混合字体.pdf")
  const b = open("07-大文件-600页.pdf")
  const enc = toolbox.openFile(fs.readFileSync(S + "06-加密-密码1234.pdf"))
  check(enc.needsPassword && toolbox.authFile(enc.fid, "错的") === null, "加密文件需要密码，错的密码不行")
  const c = toolbox.authFile(enc.fid, "1234")!
  check(c.pages >= 1 && b.bookmarks === 6, `输入密码后可用（${c.pages} 页）；600 页文件有 ${b.bookmarks} 个第一级书签`)
  let t = Date.now()
  const m = await toolbox.merge(
    [
      { fid: a.fid, name: "01-通知.pdf" },
      { fid: b.fid, name: "07-大文件.pdf" },
      { fid: c.fid, name: "06-加密.pdf" },
    ],
    true,
  )
  const md = new mupdf.PDFDocument(m.bytes)
  const mo = flatOutline(md)
  const top = mo.filter((o) => o.depth === 0)
  check(md.countPages() === a.pages + b.pages + c.pages && !md.needsPassword(), `合并 3 个文件：${md.countPages()} 页，${(m.bytes.length / 1024).toFixed(0)} KB，${Date.now() - t} ms；结果不加密`)
  check(top.map((o) => o.title).join("|") === "01-通知|07-大文件|06-加密" && top[1].page === a.pages && top[2].page === a.pages + b.pages, `每个文件一个书签：${top.map((o) => `${o.title}→${o.page + 1}`).join("，")}`)
  const ch2 = mo.find((o) => o.title.startsWith("第 2 章"))
  check(ch2?.depth === 1 && ch2.page === a.pages + 100, `原书签放在文件书签下面，页码顺延（第 2 章 → 第 ${(ch2?.page ?? 0) + 1} 页）`)
  const m2 = new mupdf.PDFDocument((await toolbox.merge([{ fid: a.fid, name: "a" }, { fid: b.fid, name: "b" }], false)).bytes)
  check(flatOutline(m2).filter((o) => o.depth === 0).length === 6, "不加文件书签时保留原书签")
  // 拆分
  t = Date.now()
  const r = await toolbox.split(b.fid, { mode: "ranges", groups: [[0, 1, 2], [9], [99, 100, 101, 102], [590, 599, 650]] })
  check(r.map((p) => `${p.label}:${p.pages}`).join(",") === "第1-3页:3,第10页:1,第100-103页:4,第591,600页:2", `按页码范围：${r.map((p) => p.label).join("、")}（超出的页忽略）`)
  const p3 = new mupdf.PDFDocument(r[2].bytes)
  const p3o = flatOutline(p3)
  check(p3o.some((o) => o.title.startsWith("第 2 章") && o.page === 1 && o.depth === 0), "拆出的文件带上落在这些页上的书签")
  const e = await toolbox.split(b.fid, { mode: "every", n: 250 })
  check(e.map((p) => p.pages).join(",") === "250,250,100" && e[2].label === "第501-600页", `每 250 页：${e.map((p) => p.label).join("、")}`)
  const bm = await toolbox.split(b.fid, { mode: "bookmarks" })
  check(bm.length === 6 && bm[0].label.startsWith("第 1 章") && bm.every((p) => p.pages === 100), `按书签：${bm.length} 份，每份 100 页（${Date.now() - t} ms）`)
  let err = ""
  try {
    await toolbox.split(a.fid, { mode: "bookmarks" })
  } catch (x) {
    err = (x as Error).message
  }
  check(err.includes("没有书签"), "没有书签时提示")
  for (const f of [a, b, c]) toolbox.closeFile(f.fid)
}

if (part()) {
  console.log("== 水印、页码 / 页眉页脚")
  // 用 IPAGothic：AR PL UMing 里空格、数字和一些扩展汉字共用字形，复制出来的文字不对（Windows 的宋体没有这个问题）
  const cjk = fonts.choices().find((f) => /^IPAGothic$/.test(f.family)) ?? fonts.choices().find((f) => f.cjk)!
  const latin = fonts.choices().find((f) => !f.cjk && /dejavu sans$|liberation sans$|arial$/i.test(f.family))
  const wm = { type: "text" as const, text: "内部资料 CONFIDENTIAL", fontId: cjk.id, size: 48, color: [0.8, 0, 0] as [number, number, number], imageWidth: 0.4, opacity: 0.3, angle: 45, tile: false, behind: false }
  const d = new EditorDoc(fs.readFileSync(S + "01-通知-混合字体.pdf"), fonts)
  d.ready()
  const before = d.render(0, 1)
  const size0 = d.save().length
  await d.watermark([0], wm)
  const raw = (i: number) => {
    const c = d.doc.loadPage(i).getObject().get("Contents")
    const parts: string[] = []
    if (c.isArray()) c.forEach((v) => parts.push(v.readStream().asString()))
    else parts.push(c.readStream().asString())
    return parts.join("\n")
  }
  check(/\/Artifact <<\/Type \/Pagination \/Subtype \/Watermark>> BDC/.test(raw(0)), "水印内容带 Artifact / Watermark 标记")
  // 页面中心附近的颜色：红色半透明叠在白底上 → 偏红的浅色
  const after = d.render(0, 1)
  let changed = 0
  let reddish = 0
  for (let k = 0; k < after.data.length; k += 4) {
    if (after.data[k] !== before.data[k] || after.data[k + 1] !== before.data[k + 1]) {
      changed++
      if (after.data[k] > 200 && after.data[k + 1] < 200 && after.data[k + 1] > 120) reddish++
    }
  }
  check(changed > 3000 && reddish > 1000, `水印画在页面上（${changed} 个像素变化，其中 ${reddish} 个是半透明的红色）`)
  png(d, 0, "watermark-text.png")
  d.undo()
  check(!raw(0).includes("Watermark"), "撤销后水印去掉")
  await d.watermark([0], { ...wm, size: 36, text: "内部资料", tile: true, behind: true })
  const tiles = (raw(0).match(/ Tj/g) ?? []).length
  check(tiles >= 6 && raw(0).indexOf("Watermark") < raw(0).indexOf("\nQ\n"), `平铺 ${tiles} 个，放在原内容下方`)
  png(d, 0, "watermark-tile.png")
  const saved = d.save()
  check(saved.length - size0 < 120 * 1024, `保存后字体只嵌入用到的字：增加 ${((saved.length - size0) / 1024).toFixed(0)} KB`)
  // 图片水印
  await d.watermark([0], { ...wm, type: "image" }, fs.readFileSync("../build/appicon.png"))
  check(/PTWI\d+ Do/.test(raw(0)), "图片水印")
  png(d, 0, "watermark-image.png")
  // 缺字时用后备字体：英文字体写中文
  if (latin) {
    await d.watermark([0], { ...wm, fontId: latin.id, text: "ABC 机密", tile: false })
    check(pageText(d, 0).includes("机密"), `「${latin.family}」没有中文，自动用中文字体补上`)
  }

  // 页码：跳过封面，从第 2 页开始编号为 1；旋转过的页也是正的
  const big = new EditorDoc(fs.readFileSync(S + "07-大文件-600页.pdf"), fonts)
  big.ready()
  big.rotatePages([2], 90)
  const hf = {
    slots: ["{文件名}", "", "{日期}", "", "第 {页码} 页 共 {总页数} 页", ""],
    fontId: cjk.id,
    size: 10.5,
    color: [0, 0, 0] as [number, number, number],
    marginV: 42.5,
    marginH: 70,
    start: 1,
    fileName: "大文件",
    date: "2026-12-09",
  }
  const pages = Array.from({ length: 599 }, (_, k) => k + 1)
  let t = Date.now()
  await big.headerFooter(pages, hf)
  check(pageText(big, 1).includes("第1页共599页") && pageText(big, 599).includes("第599页共599页") && !pageText(big, 0).includes("共599页"), `页码：第 2 页标为第 1 页，封面不加（599 页 ${Date.now() - t} ms）`)
  check(pageText(big, 1).includes("大文件") && pageText(big, 1).replace(/[\u00ad-]/g, "").includes("20261209"), "页眉：文件名、日期")
  const where = (i: number, needle: string) => {
    const st = JSON.parse(big.doc.loadPage(i).toStructuredText("").asJSON())
    for (const b of st.blocks) for (const l of b.lines ?? []) if (l.text.replace(/\s/g, "").includes(needle)) return { bbox: l.bbox, dir: l.wmode ?? 0, line: l }
    return null
  }
  for (const i of [1, 2]) {
    const bnd = big.pageBounds(i)
    const w = where(i, "共599页")
    const cx = w ? w.bbox.x + w.bbox.w / 2 : 0
    check(!!w && Math.abs(cx - (bnd[0] + bnd[2]) / 2) < 3 && bnd[3] - (w.bbox.y + w.bbox.h) < 50 && w.bbox.w > w.bbox.h * 3, `第 ${i + 1} 页${i === 2 ? "（转过 90°）" : ""}：页码在下边居中、横排（${w ? `${Math.round(cx)}, ${Math.round(w.bbox.y)}` : "没找到"}，页面 ${Math.round(bnd[2])}×${Math.round(bnd[3])}）`)
  }
  png(big, 2, "pagenumber-rotated.png")
  const prev = await big.stampPreview(5, "hf", { ...hf, start: 1, total: 599 }, 1, undefined, 4)
  check(prev.length > 1000 && Buffer.from(prev.subarray(1, 4)).toString() === "PNG", `预览图（${(prev.length / 1024).toFixed(0)} KB）`)

  // AR PL UMing：MuPDF 自己生成的 ToUnicode 把数字、空格映射错，我们写的 ToUnicode 要能正确复制出来；
  // 600 页共用一个资源字典，字体只登记一次
  const uming = fonts.choices().find((f) => /UMing CN/.test(f.family))
  if (uming) {
    const u = new EditorDoc(fs.readFileSync(S + "07-大文件-600页.pdf"), fonts)
    u.ready()
    await u.headerFooter([0, 1, 2], { ...hf, fontId: uming.id, slots: ["", "", "", "", "- {页码} / {总页数} -", ""] })
    const ud = new mupdf.PDFDocument(u.save())
    const fontKeys: string[] = []
    ud.loadPage(1).getObject().getInheritable("Resources").get("Font").forEach((_v, k) => fontKeys.push(String(k)))
    check(pageText(ud, 1).includes("-2/3-"), `UMing 写的页码复制出来正确（${pageText(ud, 1).slice(-12)}）`)
    check(fontKeys.filter((k) => k.startsWith("PTHF")).length === 1, `共用的资源字典里只登记一次字体（${fontKeys.join(",")}）`)
  }

  // 工具箱：加密文件加水印，生成的新文件没有密码，列表里的文件不变
  const enc = toolbox.openFile(fs.readFileSync(S + "06-加密-密码1234.pdf"))
  toolbox.authFile(enc.fid, "1234")
  const r = await toolbox.stamp(enc.fid, [0], "watermark", wm, fonts)
  const out = new mupdf.PDFDocument(r.bytes)
  check(r.encrypted && !out.needsPassword() && pageText(out, 0).includes("内部资料"), "工具箱：加密文件加水印，新文件没有密码")
  const r2 = await toolbox.stamp(enc.fid, [0], "hf", { ...hf, start: 7 }, fonts)
  const out2 = new mupdf.PDFDocument(r2.bytes)
  check(pageText(out2, 0).includes("第7页共7页") && !pageText(out2, 0).includes("内部资料"), "工具箱：再加页码时不带上一次的水印")
  toolbox.closeFile(enc.fid)
}

if (part()) {
  console.log("== 压缩、加密 / 解密")
  const open = (bytes: Uint8Array, pw = "") => {
    const f = toolbox.openFile(bytes)
    return f.needsPassword ? toolbox.authFile(f.fid, pw) : f
  }
  const scan = open(fs.readFileSync(S + "04-扫描件.pdf"))!
  let t = Date.now()
  const c = await toolbox.compress(scan.fid, { dpi: 150, quality: 75 })
  const cd = new mupdf.PDFDocument(c.bytes)
  check(c.after < c.before * 0.7 && cd.countPages() === scan.pages && c.images > 0, `扫描件 150 DPI：${(c.before / 1024).toFixed(0)} KB → ${(c.after / 1024).toFixed(0)} KB，重新编码 ${c.images} 张图（${Date.now() - t} ms）`)
  // 压缩后看起来差不多：渲染成小图比较
  const small = (d: mupdf.PDFDocument) => d.loadPage(0).toPixmap(mupdf.Matrix.scale(0.3, 0.3), mupdf.ColorSpace.DeviceGray, false).getPixels()
  const a = small(new mupdf.PDFDocument(fs.readFileSync(S + "04-扫描件.pdf")))
  const b = small(cd)
  let diff = 0
  for (let i = 0; i < a.length; i++) diff += Math.abs(a[i] - b[i])
  check(a.length === b.length && diff / a.length < 6, `压缩后页面看起来基本一样（平均差 ${(diff / a.length).toFixed(1)}）`)
  fs.writeFileSync(OUT + "compressed-scan.pdf", c.bytes)
  const c2 = await toolbox.compress(scan.fid, { dpi: 72, quality: 50 })
  check(c2.after < c.after, `72 DPI 更小：${(c2.after / 1024).toFixed(0)} KB`)
  const big = open(fs.readFileSync(S + "07-大文件-600页.pdf"))!
  t = Date.now()
  const c3 = await toolbox.compress(big.fid, { dpi: 0, quality: 75 })
  check(new mupdf.PDFDocument(c3.bytes).countPages() === 600 && c3.after <= c3.before, `不处理图片（只清理结构）：600 页 ${(c3.before / 1024).toFixed(0)} KB → ${(c3.after / 1024).toFixed(0)} KB（${Date.now() - t} ms）`)
  const enc = open(fs.readFileSync(S + "06-加密-密码1234.pdf"), "1234")!
  const c4 = new mupdf.PDFDocument((await toolbox.compress(enc.fid, { dpi: 150, quality: 75 })).bytes)
  check(c4.needsPassword() && c4.authenticatePassword("1234") > 0 && enc.openPassword, "压缩加密文件后保留原来的密码")

  // 加密：打开密码 + 权限密码，只允许打印
  const doc = open(fs.readFileSync(S + "01-通知-混合字体.pdf"))!
  const p1 = toolbox.protect(doc.fid, { userPassword: "u1", ownerPassword: "o1", print: true, copy: false, edit: false, annotate: false, method: "aes-256" }).bytes
  const e1 = new mupdf.PDFDocument(p1)
  const u = e1.needsPassword() && e1.authenticatePassword("u1") === 2
  check(u && e1.hasPermission("print") && !e1.hasPermission("copy") && !e1.hasPermission("edit"), "设置打开密码和权限密码：用打开密码打开只能打印")
  const e1o = new mupdf.PDFDocument(p1)
  check((e1o.authenticatePassword("o1") & 4) !== 0 && e1o.hasPermission("copy"), "用权限密码打开有全部权限")
  const err = (fn: () => unknown) => {
    try {
      fn()
      return ""
    } catch (x) {
      return (x as Error).message
    }
  }
  const base = { userPassword: "", ownerPassword: "", print: true, copy: true, edit: true, annotate: true, method: "aes-256" as const }
  check(err(() => toolbox.protect(doc.fid, base)).includes("至少") && err(() => toolbox.protect(doc.fid, { ...base, userPassword: "x", copy: false })).includes("权限密码"), "没设密码、限制权限却没有权限密码时提示")
  for (const method of ["aes-128", "rc4-128"] as const) {
    const e = new mupdf.PDFDocument(toolbox.protect(doc.fid, { ...base, userPassword: "abc", method }).bytes)
    check(e.needsPassword() && e.authenticatePassword("abc") > 0 && pageText(e, 0).includes("通知"), `${method} 加密后能用密码打开`)
  }

  // 只有权限限制的文件：不输密码就能打开，但移除限制要权限密码
  const r = toolbox.openFile(toolbox.protect(doc.fid, { ...base, ownerPassword: "o2", copy: false }).bytes)
  check(!r.needsPassword && r.restricted && !r.owner, "只有权限限制的文件：能打开，标出有限制")
  check(err(() => toolbox.unprotect(r.fid)).includes("权限密码") && toolbox.authOwner(r.fid, "错的") === null, "移除限制要权限密码，错的不行")
  check(toolbox.authOwner(r.fid, "o2")?.owner === true, "输入权限密码后可以移除")
  const plain = new mupdf.PDFDocument(toolbox.unprotect(r.fid).bytes)
  check(plain.getTrailer().get("Encrypt").isNull() && plain.hasPermission("copy"), "移除限制后没有加密")
  // 有打开密码的文件：输入密码后移除
  const d2 = new mupdf.PDFDocument(toolbox.unprotect(enc.fid).bytes)
  check(!d2.needsPassword() && d2.getTrailer().get("Encrypt").isNull(), "有打开密码的文件输入密码后移除加密")
  for (const f of [scan, big, enc, doc, r]) toolbox.closeFile(f.fid)
}

if (part()) {
  console.log("== 批注：文字标记")
  const d = new EditorDoc(fs.readFileSync(S + "01-通知-混合字体.pdf"), fonts)
  d.ready()
  const sel = d.select(0, [100, 118], [420, 118])
  check(sel.rects.length === 1 && sel.text.startsWith("为贯彻"), "选取第一段第一行")
  const hl = d.addMarkup(0, "highlight", sel.rects, { color: [1, 0.83, 0], opacity: 1 }, "测试")
  const two = d.select(0, [100, 162], [200, 182])
  const ul = d.addMarkup(0, "underline", two.rects, { color: [0, 0, 1] })
  let list = d.annots(0)
  const v = list.find((a) => a.id === hl)!
  const near = (a: number[], b: number[], tol = 3) => a.every((x, i) => Math.abs(x - b[i]) < tol)
  check(list.length === 2 && v.type === "Highlight" && v.label === "高亮" && v.author === "测试" && near(v.bbox, sel.rects[0]), "高亮的范围和选中的文字一致")
  check(list.find((a) => a.id === ul)!.quads.length === two.rects.length && two.rects.length === 2, "跨两行的下划线有两段")
  await d.setAnnotStyle(0, hl, { color: [1, 0, 0], opacity: 0.5 })
  const v2 = d.annots(0).find((a) => a.id === hl)!
  check(near(v2.color!, [1, 0, 0], 0.01) && Math.abs(v2.opacity - 0.5) < 0.01, "改颜色、不透明度")
  d.deleteAnnots(0, [ul])
  check(d.annots(0).length === 1, "删除批注")
  d.undo()
  check(d.annots(0).length === 2, "撤销删除")
  d.undo()
  check(near(d.annots(0).find((a) => a.id === hl)!.color!, [1, 0.83, 0], 0.01), "撤销修改颜色")
  d.redo()
  const d2 = new EditorDoc(d.save(), fonts)
  d2.ready()
  list = d2.annots(0)
  check(list.length === 2 && list.some((a) => a.type === "Highlight" && near(a.color!, [1, 0, 0], 0.01)), "保存后批注都在")
  check(pageText(d2.doc, 0) === pageText(new mupdf.PDFDocument(fs.readFileSync(S + "01-通知-混合字体.pdf")), 0), "加批注不改正文文字")

  // 已有批注的文件：图章批注能列出来，链接不算
  const red = new EditorDoc(fs.readFileSync(S + "10-红章.pdf"), fonts)
  red.ready()
  const types = Array.from({ length: red.pageCount }, (_, i) => red.annots(i).map((a) => a.type)).flat()
  check(types.includes("Stamp") && !types.includes("Link") && !types.includes("Popup"), `已有批注：${types.join("、")}`)
}

if (part()) {
  console.log("== 批注：绘图")
  const d = new EditorDoc(fs.readFileSync(S + "01-通知-混合字体.pdf"), fonts)
  d.ready()
  const near = (a: number[], b: number[], tol = 3) => a.length === b.length && a.every((x, i) => Math.abs(x - b[i]) < tol)
  const st = { color: [1, 0, 0] as [number, number, number], opacity: 1, width: 3 }
  const sq = d.addShape(0, "square", { rect: [100, 400, 250, 480] }, st)
  const ci = d.addShape(0, "circle", { rect: [300, 400, 450, 480] }, { ...st, opacity: 0.5 })
  const ln = d.addShape(0, "line", { line: [[100, 520], [300, 560]] }, st)
  const ar = d.addShape(0, "arrow", { line: [[320, 520], [500, 520]] }, st)
  const ink = d.addShape(0, "ink", { ink: [[[100, 600], [120, 620], [140, 600], [160, 630]]] }, { ...st, width: 2 })
  const dot = d.addShape(0, "ink", { ink: [[[200, 600]]] }, st)
  const v = (id: number) => d.annots(0).find((a) => a.id === id)!
  check(["Square", "Circle", "Line", "Line", "Ink", "Ink"].every((t, i) => v([sq, ci, ln, ar, ink, dot][i]).type === t), "画出矩形、椭圆、直线、箭头、画笔（包括单点）")
  check(near(v(sq).bbox, [100, 400, 250, 480], 2.5) && v(sq).width === 3 && v(sq).movable && Math.abs(v(ci).opacity - 0.5) < 0.01, "矩形的位置、线宽，椭圆的不透明度")
  const arrowObj = d.doc.loadPage(0).getAnnotations().find((a) => a.getObject().asIndirect() === ar)!
  check(arrowObj.getLineEndingStyles().end === "OpenArrow", "箭头的终点是箭头")
  // 移动矩形：外框整体平移
  const b0 = v(sq).bbox
  await d.moveAnnot(0, sq, [b0[0] + 50, b0[1] + 20, b0[2] + 50, b0[3] + 20])
  check(near(v(sq).bbox, [b0[0] + 50, b0[1] + 20, b0[2] + 50, b0[3] + 20], 0.5), "移动矩形")
  // 缩放直线：两个端点跟着外框缩放
  const lb = v(ln).bbox
  await d.moveAnnot(0, ln, [lb[0], lb[1], lb[0] + (lb[2] - lb[0]) * 2, lb[3]])
  const lineObj = d.doc.loadPage(0).getAnnotations().find((a) => a.getObject().asIndirect() === ln)!
  const [p0, p1] = lineObj.getLine()
  check(Math.abs(p1[0] - p0[0] - 400) < 10 && Math.abs(p1[1] - p0[1] - 40) < 1, "拉宽直线：横向长度变成两倍")
  // 移动画笔
  const ib = v(ink).bbox
  await d.moveAnnot(0, ink, [ib[0], ib[1] + 100, ib[2], ib[3] + 100])
  check(near(v(ink).bbox, [ib[0], ib[1] + 100, ib[2], ib[3] + 100], 0.5), "移动画笔笔迹")
  // 改线宽
  await d.setAnnotStyle(0, ci, { width: 6 })
  check(v(ci).width === 6, "改线宽")
  // 文字标记不能移动
  const hl = d.addMarkup(0, "highlight", d.select(0, [100, 118], [420, 118]).rects, { color: [1, 1, 0] })
  let err = ""
  try {
    await d.moveAnnot(0, hl, [0, 0, 10, 10])
  } catch (e) {
    err = (e as Error).message
  }
  check(!v(hl).movable && err.includes("不能移动"), "文字标记不能移动")
  d.undo()
  d.undo()
  d.undo()
  d.undo()
  check(near(v(ink).bbox, ib, 0.5) && v(ci).width === 3, "撤销移动和改线宽")
  const d2 = new EditorDoc(d.save(), fonts)
  d2.ready()
  check(d2.annots(0).length === 6 && pageText(d2.doc, 0) === pageText(new mupdf.PDFDocument(fs.readFileSync(S + "01-通知-混合字体.pdf")), 0), "保存后图形都在，正文不变")
}

if (part()) {
  console.log("== 批注：文本框、便签")
  const d = new EditorDoc(fs.readFileSync(S + "01-通知-混合字体.pdf"), fonts)
  d.ready()
  const near = (a: number[], b: number[], tol = 3) => a.length === b.length && a.every((x, i) => Math.abs(x - b[i]) < tol)
  const orig = pageText(new mupdf.PDFDocument(fs.readFileSync(S + "01-通知-混合字体.pdf")), 0)
  const spec = { fontId: "", size: 12, color: [0.8, 0, 0] as [number, number, number], border: true, fill: null, opacity: 1 }
  const text = "请于本周五前补充材料：合同第 3 条、附件 2（扫描件）。Please check the 2026 budget."
  const tb = await d.addTextBox(0, [80, 450, 280, 450], text, spec)
  const v = () => d.annots(0).find((a) => a.id === tb)!
  const h1 = v().bbox[3] - v().bbox[1]
  check(v().type === "FreeText" && near([v().bbox[0], v().bbox[1], v().bbox[2]], [80, 450, 280], 0.5) && h1 > 12 * 1.3 * 3, `文本框自动加高到放下全部文字（${h1.toFixed(0)} 磅高）`)
  check(v().box?.size === 12 && near(v().box!.color, [0.8, 0, 0], 0.01) && v().contents === text, "文本框记下了字号、颜色和文字")
  const png = d.renderImage(0, 1.3)
  fs.writeFileSync(path.join(OUT, "文本框.png"), png)
  // 外观里的字形能还原成原文（ToUnicode 正确）
  const saved = d.save()
  const sd = new mupdf.PDFDocument(saved)
  const a0 = sd.loadPage(0).getAnnotations().find((a) => a.getType() === "FreeText")!
  const apText = a0.toDisplayList().toStructuredText("").asText().replace(/\s+/g, "")
  check(apText === text.replace(/\s+/g, ""), "文本框的字都在（没有缺字），复制出来是原文")
  check(pageText(d, 0) === orig || !pageText(d, 0).includes("请于本周五"), "文本框不算正文（编辑文字时不会被当成段落）")
  // 改文字、改颜色、拉宽、平移
  await d.setAnnotContents(0, tb, "改成一行")
  check(v().contents === "改成一行" && Math.abs(v().bbox[3] - v().bbox[1] - h1) < 0.5, "改文字（框的高度不缩小）")
  await d.setAnnotStyle(0, tb, { color: [0, 0, 1], opacity: 0.6 })
  check(near(v().box!.color, [0, 0, 1], 0.01) && Math.abs(v().opacity - 0.6) < 0.01, "改文字颜色、不透明度")
  const b = v().bbox
  await d.moveAnnot(0, tb, [b[0] + 30, b[1] + 40, b[2] + 30, b[3] + 40])
  check(near(v().bbox, [b[0] + 30, b[1] + 40, b[2] + 30, b[3] + 40], 0.5), "平移文本框")
  await d.setAnnotContents(0, tb, text)
  const b2 = v().bbox
  await d.moveAnnot(0, tb, [b2[0], b2[1], b2[0] + 120, b2[1] + 10])
  check(Math.abs(v().bbox[2] - v().bbox[0] - 120) < 0.01 && v().bbox[3] - v().bbox[1] > h1, "改窄后重新换行，自动加高")
  d.undo()
  check(near(v().bbox, b2, 0.5), "撤销改宽")

  // 便签
  const note = d.addNote(0, [500, 120], "这里的日期要核对", { color: [1, 0.83, 0], opacity: 1 })
  const nv = d.annots(0).find((a) => a.id === note)!
  check(nv.type === "Text" && nv.label === "便签" && nv.contents === "这里的日期要核对", "添加便签")
  await d.setAnnotContents(0, note, "日期已核对")
  check(d.annots(0).find((a) => a.id === note)!.contents === "日期已核对", "改便签内容")
  // 其他批注也能加备注
  const sq = d.addShape(0, "square", { rect: [300, 600, 400, 650] }, { color: [1, 0, 0], width: 2 })
  await d.setAnnotContents(0, sq, "这块要删")
  check(d.annots(0).find((a) => a.id === sq)!.contents === "这块要删", "矩形加备注")

  // 页面带旋转时文本框里的字也是正的
  const r = new EditorDoc(fs.readFileSync(S + "01-通知-混合字体.pdf"), fonts)
  r.doc.loadPage(0).getObject().put("Rotate", 90)
  r.ready()
  const rt = await r.addTextBox(0, [60, 60, 300, 60], "旋转页面上的文本框", spec)
  const rv = r.annots(0).find((a) => a.id === rt)!
  check(Math.abs(rv.bbox[2] - rv.bbox[0] - 240) < 0.5 && rv.bbox[3] - rv.bbox[1] < 30, "旋转的页面：文本框横着放（显示方向）")
  fs.writeFileSync(path.join(OUT, "文本框-旋转页.png"), r.renderImage(0, 1))
  const rl = new mupdf.PDFDocument(r.save()).loadPage(0).getAnnotations().find((a) => a.getType() === "FreeText")!
  const st = rl.toDisplayList().toStructuredText("").asJSON()
  const line = JSON.parse(st).blocks[0].lines[0]
  check(line.text === "旋转页面上的文本框" && line.bbox.w > line.bbox.h * 5, "旋转的页面：文字是横排的")

  // 图章：改不透明度、移动时保留原来的外观
  const red = new EditorDoc(fs.readFileSync(S + "10-红章.pdf"), fonts)
  red.ready()
  const st0 = red.annots(0).find((a) => a.type === "Stamp")!
  const apNum = () => red.doc.loadPage(0).getAnnotations().find((a) => a.getObject().asIndirect() === st0.id)!.getObject().get("AP").get("N")
  const orig0 = apNum().asIndirect()
  await red.setAnnotStyle(0, st0.id, { opacity: 0.4 })
  check(apNum().get("PTWrap").asIndirect() === orig0, "图章改不透明度：原外观包在里面，没有被重新生成")
  await red.setAnnotStyle(0, st0.id, { opacity: 1 })
  check(apNum().asIndirect() === orig0, "改回 100%：还是原来的外观")
  const sb = st0.bbox
  await red.moveAnnot(0, st0.id, [sb[0] + 20, sb[1] + 20, sb[2] + 60, sb[3] + 60])
  check(apNum().asIndirect() === orig0 && near(red.annots(0).find((a) => a.id === st0.id)!.bbox, [sb[0] + 20, sb[1] + 20, sb[2] + 60, sb[3] + 60], 0.5), "图章移动、放大：保留原外观")
  fs.writeFileSync(path.join(OUT, "图章放大.png"), red.renderImage(0, 1))
}

if (part()) {
  console.log("== 批注：图片、签名、图章")
  const zlib = await import("node:zlib")
  // 生成测试用 PNG：左半边不透明的红色，右半边全透明
  const makePNG = (w: number, h: number, px: (x: number, y: number) => number[]) => {
    const raw = Buffer.alloc((w * 4 + 1) * h)
    for (let y = 0; y < h; y++) {
      raw[y * (w * 4 + 1)] = 0
      for (let x = 0; x < w; x++) raw.set(px(x, y), y * (w * 4 + 1) + 1 + x * 4)
    }
    const crcTable = Array.from({ length: 256 }, (_, n) => {
      let c = n
      for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1
      return c >>> 0
    })
    const crc = (b: Buffer) => {
      let c = 0xffffffff
      for (const x of b) c = crcTable[(c ^ x) & 0xff] ^ (c >>> 8)
      return (c ^ 0xffffffff) >>> 0
    }
    const chunk = (type: string, data: Buffer) => {
      const len = Buffer.alloc(4)
      len.writeUInt32BE(data.length)
      const td = Buffer.concat([Buffer.from(type), data])
      const c = Buffer.alloc(4)
      c.writeUInt32BE(crc(td))
      return Buffer.concat([len, td, c])
    }
    const ihdr = Buffer.alloc(13)
    ihdr.writeUInt32BE(w, 0)
    ihdr.writeUInt32BE(h, 4)
    ihdr.set([8, 6, 0, 0, 0], 8)
    return new Uint8Array(Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk("IHDR", ihdr), chunk("IDAT", zlib.deflateSync(raw)), chunk("IEND", Buffer.alloc(0))]))
  }
  const png = makePNG(200, 100, (x) => (x < 100 ? [220, 0, 0, 255] : [0, 0, 255, 0]))
  const near = (a: number[], b: number[], tol = 1) => a.length === b.length && a.every((x, i) => Math.abs(x - b[i]) < tol)
  // 页面上某一点（显示坐标）的颜色
  const pixel = (doc: mupdf.PDFDocument, x: number, y: number) => {
    const pm = doc.loadPage(0).toPixmap(mupdf.Matrix.identity, mupdf.ColorSpace.DeviceRGB, false, true)
    const i = (Math.round(y) * pm.getWidth() + Math.round(x)) * 3
    const px = pm.getPixels()
    return [px[i], px[i + 1], px[i + 2]]
  }
  const isRed = (c: number[]) => c[0] > 180 && c[1] < 80 && c[2] < 80
  const isWhite = (c: number[]) => c.every((v) => v > 235)
  // 外框左边线附近（几个像素里）有没有某种颜色
  const edge = (doc: mupdf.PDFDocument, b: number[], test: (c: number[]) => boolean) => [0, 1, 2, 3].some((k) => test(pixel(doc, b[0] + k, (b[1] + b[3]) / 2)))

  const d = new EditorDoc(fs.readFileSync(S + "01-通知-混合字体.pdf"), fonts)
  d.ready()
  const v = (id: number) => d.annots(0).find((a) => a.id === id)!
  const apOf = (doc: EditorDoc, id: number) => doc.doc.loadPage(0).getAnnotations().find((a) => a.getObject().asIndirect() === id)!.getObject().get("AP").get("N")
  // 插入图片：点一下，按原始大小（96 dpi：200×100 像素 = 150×75 磅）居中放在点的位置
  const im = d.addPicture(0, "image", { at: [300, 650] }, png)
  check(v(im).type === "Stamp" && v(im).label === "图片" && v(im).place === "image" && v(im).ratio && v(im).color === null, "插入图片：做成图章批注，标为“图片”，不能改颜色")
  check(near(v(im).bbox, [225, 612.5, 375, 687.5], 0.5), "图片按原始大小放在点的位置")
  check(isRed(pixel(d.doc, 260, 650)) && isWhite(pixel(d.doc, 340, 650)), "图片的透明部分是透明的（看得到下面的页面）")
  // 签名：拖出的框里按比例放
  const sg = d.addPicture(0, "signature", { box: [80, 560, 280, 700] }, png, 1, "", "签名1.png")
  check(v(sg).label === "签名" && near(v(sg).bbox, [80, 560, 280, 660], 0.5) && v(sg).contents === "" && apOf(d, sg).isStream(), "签名：在拖出的框里按比例放（宽 200 → 高 100）")
  // 点一下放签名：宽 120 磅
  const sg2 = d.addPicture(0, "signature", { at: [500, 740] }, png)
  check(Math.abs(v(sg2).bbox[2] - v(sg2).bbox[0] - 120) < 0.5 && v(sg2).bbox[3] <= 792 + 0.01, "签名默认宽 120 磅，不超出页面")
  // 不透明度、移动缩放保留外观
  const ap0 = apOf(d, sg).asIndirect()
  await d.setAnnotStyle(0, sg, { opacity: 0.5 })
  check(apOf(d, sg).get("PTWrap").asIndirect() === ap0 && Math.abs(v(sg).opacity - 0.5) < 0.01, "签名改不透明度")
  await d.moveAnnot(0, sg, [100, 560, 400, 710])
  check(apOf(d, sg).get("PTWrap").asIndirect() === ap0 && near(v(sg).bbox, [100, 560, 400, 710], 0.5), "签名移动、放大：外观不变")
  let bad = ""
  try {
    d.addPicture(0, "image", { at: [100, 100] }, new Uint8Array([1, 2, 3]))
  } catch (e) {
    bad = (e as Error).message
  }
  check(bad.includes("图片无法读取") && !d.annots(0).some((a) => a.id > sg2 && a.place === "image" && a.id !== im), "图片读不了时报错，不加批注")

  // 文字图章
  const red: [number, number, number] = [0.85, 0.1, 0.1]
  const stp = await d.addStamp(0, { at: [450, 600] }, { text: "已审核", sub: "2026-12-10", color: red, fontId: "" })
  check(v(stp).label === "图章" && v(stp).place === "stamp" && v(stp).stamp?.text === "已审核" && near(v(stp).color!, red, 0.01), "文字图章：记下文字和颜色")
  const sb = v(stp).bbox
  check(Math.abs((sb[0] + sb[2]) / 2 - 450) < 0.5 && Math.abs((sb[1] + sb[3]) / 2 - 600) < 0.5 && sb[2] - sb[0] > sb[3] - sb[1], "文字图章放在点的位置，横长方形")
  const stampText = (doc: mupdf.PDFDocument, id: number) =>
    doc.loadPage(0).getAnnotations().find((a) => a.getObject().asIndirect() === id)!.toDisplayList().toStructuredText("").asText().replace(/\s+/g, "")
  check(stampText(d.doc, stp) === "已审核2026-12-10", "图章上的字都在（没有缺字）")
  check(edge(d.doc, sb, isRed), "图章边框是红色")
  await d.setAnnotStyle(0, stp, { color: [0.1, 0.3, 0.9] })
  check(near(v(stp).stamp!.color, [0.1, 0.3, 0.9], 0.01) && edge(d.doc, sb, (c) => c[2] > 180 && c[0] < 100), "图章改成蓝色（重新生成外观）")
  check(stampText(d.doc, stp) === "已审核2026-12-10" && near(v(stp).bbox, sb, 0.5), "改颜色后文字、位置不变")
  d.undo()
  check(near(v(stp).stamp!.color, red, 0.01) && edge(d.doc, sb, isRed), "撤销后变回红色")
  await d.setAnnotStyle(0, stp, { opacity: 0.5 })
  await d.setAnnotStyle(0, stp, { color: [0, 0.6, 0.2] })
  check(Math.abs(v(stp).opacity - 0.5) < 0.01 && apOf(d, stp).get("PTWrap").isIndirect(), "半透明的图章换颜色后还是半透明")
  fs.writeFileSync(path.join(OUT, "图片签名图章.png"), d.renderImage(0, 1.3))

  // 保存后再打开：类型、文字都在
  const d2 = new EditorDoc(d.save(), fonts)
  d2.ready()
  const kinds = d2.annots(0).map((a) => a.place).filter(Boolean).sort().join(",")
  check(kinds === "image,signature,signature,stamp", `保存后重新打开：${kinds}`)
  check(d2.annots(0).find((a) => a.place === "stamp")?.stamp?.text === "已审核", "保存后：图章文字")

  // 页面带旋转：图片、图章也是正的
  const r = new EditorDoc(fs.readFileSync(S + "01-通知-混合字体.pdf"), fonts)
  r.doc.loadPage(0).getObject().put("Rotate", 90)
  r.ready()
  const ri = r.addPicture(0, "image", { at: [130, 300] }, png)
  const rb = r.annots(0).find((a) => a.id === ri)!.bbox
  check(near(rb, [55, 262.5, 205, 337.5], 0.5), "旋转的页面：图片横着放（显示方向）")
  check(isRed(pixel(r.doc, 90, 300)) && isWhite(pixel(r.doc, 170, 300)), "旋转的页面：图片方向正确（左红右透明）")
  const rs = await r.addStamp(0, { at: [130, 450] }, { text: "作废", sub: "", color: red, fontId: "" })
  const rsb = r.annots(0).find((a) => a.id === rs)!.bbox
  check(rsb[2] - rsb[0] > rsb[3] - rsb[1], "旋转的页面：图章横着放")
  const sj = JSON.parse(r.doc.loadPage(0).getAnnotations().find((a) => a.getObject().asIndirect() === rs)!.toDisplayList().toStructuredText("").asJSON())
  const l0 = sj.blocks.flatMap((b: { lines: { text: string; bbox: { w: number; h: number } }[] }) => b.lines)[0]
  check(l0.text === "作废" && l0.bbox.w > l0.bbox.h, "旋转的页面：图章文字横排")
  fs.writeFileSync(path.join(OUT, "图片-旋转页.png"), r.renderImage(0, 1))
}

if (part()) {
  console.log("== 批注：列表、固化")
  // 页面渲染成像素（含批注），比较固化前后
  const pix = (doc: mupdf.PDFDocument, i = 0) => {
    const pm = doc.loadPage(i).toPixmap(mupdf.Matrix.scale(1.5, 1.5), mupdf.ColorSpace.DeviceRGB, false, true)
    return { w: pm.getWidth(), h: pm.getHeight(), px: pm.getPixels().slice() }
  }
  const diff = (a: ReturnType<typeof pix>, b: ReturnType<typeof pix>) => {
    if (a.w !== b.w || a.h !== b.h) return 1
    let bad = 0
    for (let i = 0; i < a.px.length; i += 3) if (Math.abs(a.px[i] - b.px[i]) + Math.abs(a.px[i + 1] - b.px[i + 1]) + Math.abs(a.px[i + 2] - b.px[i + 2]) > 60) bad++
    return bad / (a.w * a.h)
  }
  const build = async (rotate: number) => {
    const d = new EditorDoc(fs.readFileSync(S + "01-通知-混合字体.pdf"), fonts)
    if (rotate) d.doc.loadPage(0).getObject().put("Rotate", rotate)
    d.ready()
    const sel = d.select(0, [100, 110], [500, 130])
    if (sel.rects.length) d.addMarkup(0, "highlight", sel.rects, { color: [1, 0.85, 0], opacity: 1 })
    d.addShape(0, "square", { rect: [80, 520, 260, 600] }, { color: [1, 0, 0], width: 3 })
    d.addShape(0, "arrow", { line: [[300, 520], [420, 590]] }, { color: [0, 0.4, 1], width: 2 })
    await d.addTextBox(0, [300, 620, 520, 620], "固化后的文本框：中文 English 123", { fontId: "", size: 12, color: [0.8, 0, 0], border: true, fill: [1, 0.97, 0.77], opacity: 1 })
    await d.addStamp(0, { at: [150, 680] }, { text: "已审核", sub: "2026-12-10", color: [0.85, 0.1, 0.1], fontId: "" }, 0.7)
    d.addNote(0, [560, 80], "便签内容", { color: [1, 0.83, 0], opacity: 1 })
    return d
  }
  const d = await build(0)
  const n0 = d.annots(0).length
  const all = d.allAnnots()
  check(all.length === n0 && all.every((a) => a.page === 0) && all.some((a) => a.modified !== null), `批注列表：${all.map((a) => a.label).join("、")}`)
  const before = pix(d.doc)
  // 只固化选中的一个
  const sq = d.annots(0).find((a) => a.type === "Square")!
  const r1 = d.flattenAnnots([0], [sq.id])
  check(r1.done === 1 && d.annots(0).length === n0 - 1 && !d.annots(0).some((a) => a.id === sq.id), "固化选中的矩形：批注少了一个")
  check(diff(before, pix(d.doc)) < 0.001, "固化后页面看起来一样")
  // 固化整页
  const r2 = d.flattenAnnots([0])
  check(r2.done === n0 - 1 && d.annots(0).length === 0, `固化本页全部批注（${r2.done} 个）`)
  const after = pix(d.doc)
  const df = diff(before, after)
  check(df < 0.002, `固化全部后页面看起来一样（不同的像素 ${(df * 100).toFixed(3)}%）`)
  fs.writeFileSync(path.join(OUT, "固化后.png"), d.renderImage(0, 1.3))
  let err = ""
  try {
    d.flattenAnnots([0])
  } catch (e) {
    err = (e as Error).message
  }
  check(err.includes("没有可以固化的批注"), "没有批注时提示")
  // 撤销、重做（保存会清空撤销记录，所以先测）
  d.undo()
  check(d.annots(0).length === n0 - 1, "撤销固化全部：批注回来")
  d.undo()
  check(d.annots(0).length === n0 && diff(before, pix(d.doc)) < 0.001, "再撤销：矩形也回来")
  d.redo()
  d.redo()
  check(d.annots(0).length === 0, "重做两步")
  // 保存后：没有批注，文本框的字成了正文
  const sd = new EditorDoc(d.save(), fonts)
  sd.ready()
  check(sd.annots(0).length === 0 && pageText(sd, 0).replace(/\s+/g, "").includes("固化后的文本框：中文English123"), "保存后：没有批注，文本框的字成了页面上的文字")
  check(diff(before, pix(sd.doc)) < 0.002, "保存后重新打开看起来还一样")

  // 页面带旋转
  const r = await build(90)
  const rb = pix(r.doc)
  const rr = r.flattenAnnots([0])
  check(rr.done > 3 && r.annots(0).length === 0 && diff(rb, pix(r.doc)) < 0.002, "旋转的页面：固化后看起来一样")

  // 其他软件做的图章（原文件里的红章）
  const red = new EditorDoc(fs.readFileSync(S + "10-红章.pdf"), fonts)
  red.ready()
  const pages = Array.from({ length: red.pageCount }, (_, i) => i)
  const hasAnn = pages.filter((i) => red.annots(i).length)
  const rbs = hasAnn.map((i) => pix(red.doc, i))
  const rf = red.flattenAnnots(pages)
  check(rf.done > 0 && hasAnn.every((i, k) => red.annots(i).length === 0 && diff(rbs[k], pix(red.doc, i)) < 0.002), `原文件的图章固化后看起来一样（${rf.done} 个）`)
  check(red.allAnnots().length === 0, "固化后批注列表为空")
}

if (part()) {
  console.log("== 表单：填写")
  const d = new EditorDoc(fs.readFileSync(S + "05-表单.pdf"), fonts)
  d.ready()
  // 测试用：直接改文件（要在一次操作里）
  const tweak = (doc: mupdf.PDFDocument, fn: () => void) => {
    doc.beginOperation("测试")
    fn()
    doc.endOperation()
  }
  // 模拟要求阅读器重新生成外观的文件
  tweak(d.doc, () => d.doc.getTrailer().get("Root").get("AcroForm").put("NeedAppearances", true))
  const counts = d.formCounts()
  check(counts.length === d.pageCount && counts[0] === 6, `每页表单域个数（${counts.join(",")}）`)
  const fs0 = d.fields(0)
  const by = (name: string, k = 0) => fs0.filter((f) => f.name === name)[k]
  check(by("name").kind === "text" && by("dept").kind === "combo" && by("gender").kind === "radio" && by("agree").kind === "checkbox", "表单域类型")
  check(by("memo").multiline && by("dept").options.join("|") === "R&D|Sales|Admin" && by("dept").value === "R&D", "多行、下拉选项、当前值")
  check(by("gender", 0).checked && !by("gender", 1).checked && !by("agree").checked, "单选、复选的初始状态")
  const apText = (doc: mupdf.PDFDocument, id: number, page = 0) => {
    const w = doc.loadPage(page).getWidgets().find((x) => x.getObject().asIndirect() === id)!
    return w.toDisplayList().toStructuredText("").asText().replace(/\s+/g, "")
  }

  const v1 = await d.setFieldValue(0, by("name").id, "张三 Zhang 测试")
  check(v1.value === "张三 Zhang 测试", "文本框填入中文")
  check(apText(d.doc, by("name").id) === "张三Zhang测试", `文本框外观里的字不缺（${apText(d.doc, by("name").id)}）`)
  check(d.doc.getTrailer().get("Root").get("AcroForm").get("NeedAppearances").isNull(), "写了自己的外观后去掉 NeedAppearances")
  const memo = "备注：第一行很长很长的中文内容，用来测试自动换行是否正确，English words mixed in.\n第二行"
  await d.setFieldValue(0, by("memo").id, memo)
  const mt = apText(d.doc, by("memo").id)
  check(mt === memo.replace(/\s+/g, ""), `多行文本框换行且不缺字（${mt}）`)
  const ml = d.doc.loadPage(0).getWidgets().find((x) => x.getObject().asIndirect() === by("memo").id)!.toDisplayList().toStructuredText("").asText().trim().split("\n").length
  check(ml >= 3, `多行文本框分成了 ${ml} 行`)
  await d.setFieldValue(0, by("dept").id, "Sales")
  check(d.fields(0).find((f) => f.name === "dept")!.value === "Sales" && apText(d.doc, by("dept").id) === "Sales", "下拉框选择")
  d.toggleField(0, by("gender", 1).id)
  let g = d.fields(0).filter((f) => f.name === "gender")
  check(!g[0].checked && g[1].checked, "单选框：选第二个，第一个取消")
  d.toggleField(0, by("agree").id)
  check(d.fields(0).find((f) => f.name === "agree")!.checked, "复选框勾选")
  d.undo()
  check(!d.fields(0).find((f) => f.name === "agree")!.checked, "撤销勾选")
  d.redo()
  check(d.fields(0).find((f) => f.name === "agree")!.checked, "重做勾选")
  let err = ""
  try {
    await d.setFieldValue(0, by("agree").id, "x")
  } catch (e) {
    err = (e as Error).message
  }
  check(err.includes("不能输入文字"), "复选框不能填文字")
  // 只读
  tweak(d.doc, () => d.doc.loadPage(0).getWidgets().find((x) => x.getName() === "name")!.getObject().put("Ff", 1))
  err = ""
  try {
    await d.setFieldValue(0, by("name").id, "李四")
  } catch (e) {
    err = (e as Error).message
  }
  check(err.includes("只读") && d.fields(0).find((f) => f.name === "name")!.readOnly, "只读的文本框不能填")
  tweak(d.doc, () => d.doc.loadPage(0).getWidgets().find((x) => x.getName() === "name")!.getObject().put("Ff", 0))

  png(d, 0, "表单-填写.png")
  const sd = new EditorDoc(d.save(), fonts)
  sd.ready()
  const sf = sd.fields(0)
  const sb = (n: string, k = 0) => sf.filter((f) => f.name === n)[k]
  check(sb("name").value === "张三 Zhang 测试" && sb("memo").value === memo && sb("dept").value === "Sales", "保存后：文字值都在")
  check(!sb("gender", 0).checked && sb("gender", 1).checked && sb("agree").checked, "保存后：勾选状态都在")
  check(apText(sd.doc, sb("name").id) === "张三Zhang测试" && apText(sd.doc, sb("memo").id) === memo.replace(/\s+/g, ""), "保存后：中文外观还在")
  check(sd.doc.loadPage(0).toDisplayList(true).toStructuredText("").asText().replace(/\s+/g, "").includes("张三Zhang测试"), "保存后：页面上能看到填的字")

  // 下拉框选项是中文
  const c = new EditorDoc(fs.readFileSync(S + "05-表单.pdf"), fonts)
  c.ready()
  const dept = c.doc.loadPage(0).getWidgets().find((x) => x.getName() === "dept")!
  tweak(c.doc, () => {
    const opt = c.doc.newArray()
    opt.push(c.doc.newString("研发部"))
    opt.push(c.doc.newString("销售部"))
    dept.getObject().put("Opt", opt)
  })
  const cid = dept.getObject().asIndirect()
  check(c.fields(0).find((f) => f.id === cid)!.options.join("|") === "研发部|销售部", "中文选项")
  await c.setFieldValue(0, cid, "销售部")
  check(apText(c.doc, cid) === "销售部", "下拉框选中文选项，外观不缺字")
  // 没有表单的文件
  const n = new EditorDoc(fs.readFileSync(S + "01-通知-混合字体.pdf"), fonts)
  n.ready()
  check(n.formCounts().length === 0, "没有表单的文件")
  // 电子签章（签名域）也是表单域，但没有可填的内容，不算表单
  const sig = new EditorDoc(fs.readFileSync(S + "10-红章.pdf"), fonts)
  sig.ready()
  check(sig.formCounts().length === 0, "只有电子签章（签名域）的文件不算有表单")
}

if (part()) {
  console.log("== 表单：创建、修改、删除")
  const d = new EditorDoc(fs.readFileSync(S + "01-通知-混合字体.pdf"), fonts)
  d.ready()
  const fv = (id: number, page = 0) => d.fields(page).find((f) => f.id === id)!
  const apText = (doc: mupdf.PDFDocument, id: number, page = 0) =>
    doc.loadPage(page).getWidgets().find((x) => x.getObject().asIndirect() === id)!.toDisplayList().toStructuredText("").asText().replace(/\s+/g, "")
  const near = (a: number[], b: number[], tol = 0.6) => a.every((v, i) => Math.abs(v - b[i]) <= tol)
  const t = await d.addField(0, "text", [100, 100, 250, 120], { name: "姓名", value: "张三" })
  check(fv(t).kind === "text" && fv(t).name === "姓名" && fv(t).value === "张三" && fv(t).defaultValue === "张三", "添加文本框：名称、默认值")
  check(near(fv(t).rect, [100, 100, 250, 120]), "文本框位置")
  check(apText(d.doc, t) === "张三", "文本框默认值是中文，外观不缺字")
  check(d.formCounts()[0] === 1, "没有表单的文件加了表单域")
  const c = await d.addField(0, "checkbox", [100, 140, 114, 154], { checked: true })
  check(fv(c).kind === "checkbox" && fv(c).name === "复选1" && fv(c).checked && fv(c).onState === "Yes", "添加复选框：自动命名，默认选中")
  const r1 = await d.addField(0, "radio", [300, 140, 314, 154], { name: "性别", onState: "男" })
  const r2 = await d.addField(0, "radio", [340, 140, 354, 154], { name: "性别", onState: "女", checked: true })
  check(fv(r1).name === "性别" && fv(r2).name === "性别" && !fv(r1).checked && fv(r2).checked && fv(r1).onState === "男", "添加单选按钮：同组名为一组，默认选第二个")
  const r3 = await d.addField(0, "radio", [380, 140, 394, 154])
  check(fv(r3).name === "单选组1" && fv(r3).onState === "1", "不给组名：新的一组")
  const k = await d.addField(0, "combo", [100, 170, 250, 190], { options: ["研发部", "销售部"], value: "销售部" })
  check(fv(k).kind === "combo" && fv(k).options.join("|") === "研发部|销售部" && fv(k).value === "销售部", "添加下拉框：选项、默认值")
  check(apText(d.doc, k) === "销售部", "下拉框中文外观不缺字")
  const l = await d.addField(0, "list", [100, 200, 250, 250], { options: ["A", "B", "C"], value: "B" })
  check(fv(l).kind === "list" && fv(l).value === "B", "添加列表框")
  let err = ""
  try {
    await d.addField(0, "text", [100, 260, 250, 280], { name: "姓名" })
  } catch (e) {
    err = (e as Error).message
  }
  check(err.includes("已有名为「姓名」"), "名称重复时报错")
  err = ""
  try {
    await d.addField(0, "radio", [100, 260, 114, 274], { name: "姓名" })
  } catch (e) {
    err = (e as Error).message
  }
  check(err.includes("已有名为「姓名」"), "单选组名和文本框重名时报错")
  check(d.fields(0).length === 7, "共 7 个控件")

  // 修改属性
  await d.setFieldProps(0, t, { name: "名字", required: true, multiline: true, tooltip: "填写真实姓名", fontSize: 10 })
  check(fv(t).name === "名字" && fv(t).required && fv(t).multiline && fv(t).tooltip === "填写真实姓名" && fv(t).fontSize === 10, "改名称、必填、多行、提示、字号")
  await d.setFieldProps(0, t, { value: "张三丰" })
  check(fv(t).value === "张三丰" && fv(t).defaultValue === "张三丰" && apText(d.doc, t) === "张三丰", "改默认值")
  await d.setFieldProps(0, r3, { name: "性别" })
  const g = d.fields(0).filter((f) => f.name === "性别")
  check(g.length === 3 && new Set(g.map((x) => x.onState)).size === 3, `单选按钮改组名：加入“性别”组，选中值不重复（${g.map((x) => x.onState).join(",")}）`)
  await d.setFieldProps(0, r1, { checked: true })
  check(fv(r1).checked && !fv(r2).checked, "设为默认选中：同组其他的取消")
  await d.setFieldProps(0, c, { checked: false, onState: "同意" })
  check(!fv(c).checked && fv(c).onState === "同意", "复选框：取消默认选中、改选中值")
  await d.setFieldProps(0, k, { options: ["研发部", "销售部", "行政部"], editable: true })
  check(fv(k).options.length === 3 && fv(k).editable, "下拉框：改选项、可输入")
  await d.setFieldProps(0, t, { readOnly: true })
  check(fv(t).readOnly, "设为只读")
  await d.setFieldProps(0, t, { readOnly: false })

  // 移动、删除
  await d.moveField(0, t, [120, 300, 320, 340])
  check(near(fv(t).rect, [120, 300, 320, 340]) && apText(d.doc, t) === "张三丰", "移动、缩放文本框，中文外观还在")
  d.deleteField(0, r3)
  check(d.fields(0).filter((f) => f.name === "性别").length === 2, "删除一个单选按钮")
  d.deleteField(0, l)
  check(!d.fields(0).some((f) => f.kind === "list"), "删除列表框")
  const fieldsArr = d.doc.getTrailer().get("Root").get("AcroForm").get("Fields")
  check(fieldsArr.length === 4, `表单的域列表跟着更新（${fieldsArr.length}）`)
  d.undo()
  check(d.fields(0).some((f) => f.kind === "list"), "撤销删除")
  d.redo()

  // 旋转的页面
  const rd = new EditorDoc(fs.readFileSync(S + "01-通知-混合字体.pdf"), fonts)
  rd.doc.loadPage(0).getObject().put("Rotate", 90)
  rd.ready()
  const rt = await rd.addField(0, "text", [100, 100, 300, 125], { value: "旋转页中文" })
  const sj = JSON.parse(rd.doc.loadPage(0).getWidgets()[0].toDisplayList().toStructuredText("").asJSON())
  const l0 = sj.blocks.flatMap((b: { lines: { text: string; bbox: { w: number; h: number } }[] }) => b.lines)[0]
  check(l0?.text === "旋转页中文" && l0.bbox.w > l0.bbox.h, "旋转的页面：文字横排、不缺字")
  check(near(rd.fields(0).find((f) => f.id === rt)!.rect, [100, 100, 300, 125]), "旋转的页面：位置对")
  fs.writeFileSync(path.join(OUT, "表单-旋转页.png"), rd.renderImage(0, 1))

  png(d, 0, "表单-创建.png")
  // 保存后重新打开
  const sd = new EditorDoc(d.save(), fonts)
  sd.ready()
  const sf = sd.fields(0)
  check(sf.length === 5 && sf.find((f) => f.name === "名字")?.value === "张三丰" && sf.find((f) => f.name === "性别" && f.checked)?.onState === "男", "保存后：表单域和值都在")
  check(apText(sd.doc, sf.find((f) => f.name === "名字")!.id) === "张三丰", "保存后：中文外观还在")
}

if (part()) {
  console.log("== 表单：重置、导入导出、固化")
  const d = new EditorDoc(fs.readFileSync(S + "05-表单.pdf"), fonts)
  d.ready()
  const by = (n: string, k = 0) => d.fields(0).filter((f) => f.name === n)[k]
  const ex0 = d.exportForm()
  check(JSON.stringify(ex0) === JSON.stringify({ name: "", dept: "R&D", gender: "m", agree: false, memo: "" }), `导出：${JSON.stringify(ex0)}`)
  await d.setFieldValue(0, by("name").id, "张三")
  d.toggleField(0, by("agree").id)
  d.toggleField(0, by("gender", 1).id)
  const ex = d.exportForm()
  check(ex.name === "张三" && ex.agree === true && ex.gender !== "m" && typeof ex.gender === "string", "导出填写后的值")
  const fem = ex.gender as string
  const n = await d.resetForm()
  check(n === 5, `重置 ${n} 个域`)
  // 示例文件里“性别”没有默认值（/DV），重置后都不选
  check(by("name").value === "" && !by("agree").checked && !by("gender", 0).checked && !by("gender", 1).checked && by("dept").value === "R&D", "重置后回到默认值")
  d.undo()
  check(by("name").value === "张三" && by("agree").checked, "撤销重置")
  const r = await d.importForm({ name: "王五", agree: false, gender: fem, memo: "导入的备注\n第二行", 不存在: "x", dept: "Sales" })
  check(r.done === 5 && r.unknown.join() === "不存在" && r.skipped.length === 0, `导入：填了 ${r.done} 个，未知 ${r.unknown.join()}`)
  check(by("name").value === "王五" && !by("agree").checked && by("gender", 1).checked && by("dept").value === "Sales" && by("memo").value === "导入的备注\n第二行", "导入后的值")
  const wt = d.doc.loadPage(0).getWidgets().find((x) => x.getName() === "name")!.toDisplayList().toStructuredText("").asText().trim()
  check(wt === "王五", "导入的中文外观不缺字")
  const bad = await d.importForm({ gender: "不存在的值", name: "赵六" })
  check(bad.done === 1 && bad.skipped.join() === "gender", "导入：单选值不对的跳过")
  let err = ""
  try {
    await d.importForm({ 没有: "x" })
  } catch (e) {
    err = (e as Error).message
  }
  check(err.includes("对不上"), "导入：名称都对不上时报错")

  // 给手工测试用的示例数据
  {
    const e = new EditorDoc(fs.readFileSync(S + "05-表单.pdf"), fonts)
    e.ready()
    const sample = JSON.parse(fs.readFileSync("../testdata/manual/05-表单数据示例.json", "utf8")).fields
    const sr = await e.importForm(sample)
    const v = e.exportForm()
    check(sr.done === 5 && sr.unknown.join() === "不存在的域" && v.gender === "f" && v.agree === true && v.name === "李小明", "示例数据文件可以导入")
  }

  // 固化
  const pix = (doc: mupdf.PDFDocument) => doc.loadPage(0).toPixmap(mupdf.Matrix.scale(1.5, 1.5), mupdf.ColorSpace.DeviceRGB, false, true).getPixels().slice()
  const before = pix(d.doc)
  const fr = await d.flattenForm([0])
  const after = pix(d.doc)
  let diffN = 0
  for (let i = 0; i < before.length; i += 3) if (Math.abs(before[i] - after[i]) + Math.abs(before[i + 1] - after[i + 1]) + Math.abs(before[i + 2] - after[i + 2]) > 60) diffN++
  check(fr.done === 6 && d.fields(0).length === 0, `固化 ${fr.done} 个控件，页面上没有表单了`)
  check(diffN / (before.length / 3) < 0.002, `固化后看起来一样（差异 ${((diffN / (before.length / 3)) * 100).toFixed(3)}%）`)
  check(d.doc.getTrailer().get("Root").get("AcroForm").isNull() && d.formCounts().length === 0, "没有表单域了：去掉 AcroForm")
  check(pageText(d, 0).includes("赵六"), "填的字成了页面内容")
  d.undo()
  check(d.fields(0).length === 6 && by("name").value === "赵六", "撤销固化")
  d.redo()
  const sd = new EditorDoc(d.save(), fonts)
  sd.ready()
  check(sd.fields(0).length === 0 && pageText(sd, 0).includes("赵六"), "保存后：没有表单，字在页面里")
}

if (part()) {
  console.log("== 格式转换：PDF 转图片、PDF 转文字、图片转 PDF")
  const { pageText, pageImage, imagesToPdf, imageThumb, exifOrientation, DEFAULT_IMAGE_PAGE } = await import("../src/engine/convert.ts")
  // 文字：双栏先左后右，段内的行合成一行
  const two = new mupdf.PDFDocument(fs.readFileSync(path.join(S, "03-双栏.pdf")))
  const tt = pageText(two, 0, false)
  const L = tt.split("\n")
  check(L[0] === "双栏排版示例" && L[1].startsWith("为贯彻落实") && L[1].endsWith("按期完成。") && tt.indexOf("负责需求分析") < tt.indexOf("视为无异议"), "双栏：按阅读顺序，段内的行合成一行")
  check(L.length === 13 && !L.some((x) => x.endsWith("通知如")) && L[9].includes("通知如下。各部门"), "从左栏底部接到右栏顶部的段落合成一段")
  const kept = pageText(two, 0, true).split("\n")
  check(kept[1] === "为贯彻落实年度工作部署，进一步提" && kept.length > L.length * 2, "保留原来的换行：" + kept[1])
  const table = pageText(new mupdf.PDFDocument(fs.readFileSync(path.join(S, "02-表格.pdf"))), 0, false)
  check(table.includes("序号\t项目名称\t数量\t单价\t备注\n1\t笔记本电脑\t12\t6,800\t研发部使用\n"), "表格：同一行的单元格用 Tab 隔开")
  // 工具箱：合成一个 TXT（UTF-8 BOM、Windows 换行、页码标记），或每页一个；扫描页没有文字
  const tfid = toolbox.openFile(new Uint8Array(fs.readFileSync(path.join(S, "08-横向纵向混排.pdf")))).fid
  const tn = toolbox.openFile(new Uint8Array(fs.readFileSync(path.join(S, "08-横向纵向混排.pdf")))).pages
  const one = await toolbox.toText(tfid, [0, 1], false, false, true)
  const bytes = one.parts[0].bytes
  const str = new TextDecoder().decode(bytes.subarray(3))
  check(bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf && str.includes("\r\n") && !/[^\r]\n/.test(str), "TXT：UTF-8 带 BOM，Windows 换行")
  check(one.parts.length === 1 && str.startsWith("—— 第 1 页 ——\r\n") && str.includes("—— 第 2 页 ——"), `合成一个 TXT，每页前有页码（共 ${tn} 页，导出 2 页）`)
  const per = await toolbox.toText(tfid, [0, 1], false, true, true)
  check(per.parts.length === 2 && per.parts[1].label === "第2页" && !new TextDecoder().decode(per.parts[1].bytes).includes("——"), "每页一个 TXT，不加页码标记")
  toolbox.closeFile(tfid)
  const sfid = toolbox.openFile(new Uint8Array(fs.readFileSync(path.join(S, "04-扫描件.pdf")))).fid
  check((await toolbox.toText(sfid, [0], false, false, false)).empty === 1, "扫描件（没识别过）：报告 1 页没有文字")
  toolbox.closeFile(sfid)
  // 图片：A4 在 150 DPI 下 1240×1754，PNG 带分辨率；JPG 更小
  const notice = new mupdf.PDFDocument(fs.readFileSync(path.join(S, "01-通知-混合字体.pdf")))
  const png = pageImage(notice, 0, 150, "png")
  const jpg = pageImage(notice, 0, 150, "jpg", 80)
  const back = new mupdf.Image(png.bytes)
  // 01 是 Letter 纸（612×792 磅）：150 DPI 下 1275×1650
  check(png.width === 1275 && png.height === 1650 && Math.round(back.getXResolution()) === 150, `PDF 转 PNG：${png.width}×${png.height}，${Math.round(back.getXResolution())} DPI`)
  check(jpg.bytes[0] === 0xff && jpg.bytes[1] === 0xd8 && jpg.bytes.length < png.bytes.length, `JPG 比 PNG 小：${Math.round(jpg.bytes.length / 1024)} KB / ${Math.round(png.bytes.length / 1024)} KB`)
  {
    // 有批注的页：批注也画进图片
    const red = new mupdf.PDFDocument(fs.readFileSync(path.join(S, "10-红章.pdf")))
    const withAnnots = pageImage(red, 0, 72, "png")
    const pix = red.loadPage(0).toPixmap(mupdf.Matrix.identity, mupdf.ColorSpace.DeviceRGB, false, false)
    check(!Buffer.from(withAnnots.bytes).equals(Buffer.from(pix.asPNG())) || red.loadPage(0).getAnnotations().length === 0, "批注、印章也画进图片")
  }
  let bigErr = ""
  try {
    pageImage(new mupdf.PDFDocument(fs.readFileSync(path.join(S, "08-横向纵向混排.pdf"))), 0, 3000, "png")
  } catch (e) {
    bigErr = (e as Error).message
  }
  check(bigErr.includes("请降低 DPI"), "分辨率太大时提示：" + bigErr)

  // 图片转 PDF：测试图片用 mupdf 生成，JPG 里插入 EXIF 方向
  const mkImg = (w: number, h: number, fmt: "png" | "jpg", orientation = 1, dpi = 96) => {
    const pix = new mupdf.Pixmap(mupdf.ColorSpace.DeviceRGB, [0, 0, w, h], false)
    pix.clear(255)
    // 左上角一块黑（用来检查方向）
    const px = pix.getPixels()
    for (let y = 0; y < h / 4; y++) for (let x = 0; x < w / 3; x++) px.fill(0, (y * w + x) * 3, (y * w + x) * 3 + 3)
    pix.setResolution(dpi, dpi)
    let b = (fmt === "png" ? pix.asPNG() : pix.asJPEG(90)).slice()
    if (fmt === "jpg" && orientation !== 1) {
      // APP1：Exif\0\0 + 小端 TIFF 头 + 1 个 IFD 项（0x0112 方向）
      const tiff = [0x49, 0x49, 0x2a, 0, 8, 0, 0, 0, 1, 0, 0x12, 0x01, 3, 0, 1, 0, 0, 0, orientation, 0, 0, 0, 0, 0, 0, 0]
      const seg = [0x45, 0x78, 0x69, 0x66, 0, 0, ...tiff]
      const app1 = [0xff, 0xe1, (seg.length + 2) >> 8, (seg.length + 2) & 255, ...seg]
      const out = new Uint8Array(b.length + app1.length)
      out.set(b.subarray(0, 2))
      out.set(app1, 2)
      out.set(b.subarray(2), 2 + app1.length)
      b = out
    }
    return b
  }
  const photo = mkImg(400, 300, "jpg", 6, 72) // 像素是横的，EXIF 说要转 90°：摆正后是竖的
  check(exifOrientation(photo) === 6 && exifOrientation(mkImg(40, 30, "jpg")) === 1, "读出 JPG 的 EXIF 方向")
  const th = imageThumb(photo, 100)
  check(th.width === 300 && th.height === 400, `缩略图按方向摆正：${th.width}×${th.height}`)
  const small = mkImg(120, 90, "png") // 96 DPI：90×67.5 磅
  const big = mkImg(3000, 2000, "png", 1, 96)
  const files = [
    { bytes: photo, name: "照片.jpg" },
    { bytes: small, name: "小图.png" },
    { bytes: big, name: "大图.png" },
  ]
  const pdfA4 = new mupdf.PDFDocument(await imagesToPdf(files, DEFAULT_IMAGE_PAGE))
  const sizes = [0, 1, 2].map((i) => pdfA4.loadPage(i).getBounds().map((v) => Math.round(v)))
  check(pdfA4.countPages() === 3 && sizes[0][3] === 842 && sizes[1][2] === 842 && sizes[2][2] === 842, "A4、方向跟着图片：竖、横、横 " + JSON.stringify(sizes))
  // 照片：摆正后竖着，左上角的黑块转到右上角
  {
    const pix = pdfA4.loadPage(0).toPixmap(mupdf.Matrix.scale(0.5, 0.5), mupdf.ColorSpace.DeviceGray, false)
    const w = pix.getWidth()
    const h = pix.getHeight()
    const g = pix.getPixels()
    // 图片按比例缩到 A4 内居中；找黑块的中心
    let sx = 0
    let sy = 0
    let n = 0
    for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) if (g[y * w + x] < 60) (sx += x, sy += y, n++)
    check(n > 0 && sx / n > w / 2 && sy / n < h / 2, `手机照片按 EXIF 方向摆正（黑块在右上：${Math.round(sx / n)}, ${Math.round(sy / n)} / ${w}×${h}）`)
  }
  // 小图不放大：页面中间 90×67.5 磅
  const smallImg = await (async () => {
    let r: number[] = []
    new mupdf.PDFDocument(await imagesToPdf([files[1]], DEFAULT_IMAGE_PAGE)).loadPage(0).run(
      new mupdf.Device({ fillImage: (_i, ctm) => (r = ctm) }),
      mupdf.Matrix.identity,
    )
    return r
  })()
  check(Math.abs(smallImg[0] - 90) < 0.5 && Math.abs(smallImg[4] - (841.89 - 90) / 2) < 0.5, `小图片不放大，居中（宽 ${smallImg[0]?.toFixed(1)} 磅）`)
  const enlarged = new mupdf.PDFDocument(await imagesToPdf([files[1]], { ...DEFAULT_IMAGE_PAGE, margin: 10, enlarge: true }))
  let ew = 0
  enlarged.loadPage(0).run(new mupdf.Device({ fillImage: (_i, ctm) => (ew = ctm[0]) }), mupdf.Matrix.identity)
  // 横向 A4 去掉 10 毫米边距后高 538.6 磅，4:3 的图宽 718.1 磅
  check(Math.abs(ew - ((595.28 - 2 * 28.35) * 4) / 3) < 1, `放大到铺满（10 毫米边距）：宽 ${ew.toFixed(1)} 磅`)
  const asImage = new mupdf.PDFDocument(await imagesToPdf([files[0], files[2]], { ...DEFAULT_IMAGE_PAGE, size: "image" }))
  const b0 = asImage.loadPage(0).getBounds()
  const b1 = asImage.loadPage(1).getBounds()
  check(Math.round(b0[2]) === 300 && Math.round(b0[3]) === 400 && Math.round(b1[2]) === 2250 && Math.round(b1[3]) === 1500, `和图片一样大（按图片的 DPI）：${Math.round(b0[2])}×${Math.round(b0[3])}、${Math.round(b1[2])}×${Math.round(b1[3])}`)
  const land = new mupdf.PDFDocument(await imagesToPdf([files[0]], { ...DEFAULT_IMAGE_PAGE, size: "letter", orient: "landscape" }))
  check(Math.round(land.loadPage(0).getBounds()[2]) === 792, "指定横向 Letter")
  {
    // JPG 原样放进去，不重新压缩
    const one = Buffer.from(await imagesToPdf([files[0]], DEFAULT_IMAGE_PAGE))
    const tail = Buffer.from(photo.subarray(photo.length - 600))
    check(one.includes(tail) && one.includes("/DCTDecode"), `JPG 原样放进 PDF，不重新压缩（${photo.length} → PDF ${one.length} 字节）`)
  }
  let bad = ""
  try {
    await imagesToPdf([{ bytes: new Uint8Array([1, 2, 3, 4]), name: "坏.png" }], DEFAULT_IMAGE_PAGE)
  } catch (e) {
    bad = (e as Error).message
  }
  check(bad.includes("坏.png") && bad.includes("无法读取"), "读不了的图片：" + bad)
}

if (part()) {
  console.log("== OCR：可搜索 PDF、区域识别")
  const API = process.env.API ?? "http://127.0.0.1:34115"
  const st = await (await fetch(API + "/api/ocr/status?load=1")).json()
  if (!st.available) {
    console.log("  - 跳过：没有 OCR 文件（scripts/fetch-ocr.sh build/ocr linux）", st.error)
  } else {
    const be = httpOcrBackend(API)
    const dict = (await (await fetch(API + "/api/ocr/keys")).text()).split(/\r?\n/)
    const d = new EditorDoc(fs.readFileSync(path.join(S, "04-扫描件.pdf")), fonts)
    d.ready()
    check(d.ocrPageState(0) === "none", "扫描页没有文字")
    const PARAS = [
      "为贯彻落实年度工作部署，进一步提升文档处理效率，现将有关事项通知如下。各部门应结合实际情况，认真组织实施，确保各项任务按期完成。",
      "本项目于2026年3月启动，计划投入资金约120万元，覆盖华东、华南两个区域。项目组由张三、李四等8人组成，负责需求分析、系统设计与上线运维（含Windows10/11环境）。",
      "根据第三方测试报告，系统在100页以内文档的平均打开时间为0.8秒，PDF渲染准确率达到99.5%。对于扫描件，OCR识别率约为96%，仍有提升空间。",
      "请各单位于11月30日前将书面材料报送至办公室，联系人：王五，电话：010-12345678。逾期未报送的，视为无异议。",
    ]
    const want = ("扫描件测试第1页" + PARAS.join("") + PARAS.join("")).replace(/\s+/g, "")
    const dist = (a: string[], b: string[]) => {
      let prev = Array.from({ length: b.length + 1 }, (_, i) => i)
      for (let i = 1; i <= a.length; i++) {
        const cur = [i]
        for (let j = 1; j <= b.length; j++) cur[j] = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1))
        prev = cur
      }
      return prev[b.length]
    }
    const acc = (got: string) => 1 - dist([...got], [...want]) / want.length
    let t = performance.now()
    const lines = await d.ocrPage(0, be, dict)
    const ms = performance.now() - t
    const got = lines.map((l) => l.text).join("").replace(/\s+/g, "")
    check(acc(got) > 0.98, `识别 ${lines.length} 行，字准确率 ${(acc(got) * 100).toFixed(2)}%（${ms.toFixed(0)} ms）`)
    const title = lines[0]
    check(title.text.includes("扫描件测试第1页"), "第一行是标题：" + title.text)
    const pix = (doc: mupdf.PDFDocument) => doc.loadPage(0).toPixmap(mupdf.Matrix.scale(1, 1), mupdf.ColorSpace.DeviceRGB, false, true).getPixels().slice()
    const before = pix(d.doc)
    const chars = d.ocrApply([{ page: 0, lines }])
    const after = pix(d.doc)
    let diff = 0
    for (let i = 0; i < before.length; i++) if (before[i] !== after[i]) diff++
    check(diff === 0, `加文字层后看起来完全不变（${diff} 个像素不同），写入 ${chars} 个字`)
    check(d.ocrPageState(0) === "ocr" && pageText(d, 0).includes("为贯彻落实年度工作部署"), "页面上有了文字，状态为已 OCR")
    // 搜索命中位置和图上的字对得上
    const bboxOf = (q: [number, number][]) => [Math.min(...q.map((p) => p[0])), Math.min(...q.map((p) => p[1])), Math.max(...q.map((p) => p[0])), Math.max(...q.map((p) => p[1]))]
    const tb = bboxOf(title.quad)
    const hit = d.search(0, "扫描件测试")[0]
    const inside = !!hit && hit.every((r) => r[0] >= tb[0] - 2 && r[2] <= tb[2] + 2 && r[1] >= tb[1] - 2 && r[3] <= tb[3] + 2)
    check(inside, `搜索「扫描件测试」命中在标题行的位置 ${JSON.stringify(hit?.map((r) => r.map(Math.round)))} ⊂ ${JSON.stringify(tb.map(Math.round))}`)
    const sel = d.select(0, [tb[0] + 1, (tb[1] + tb[3]) / 2], [tb[2] - 1, (tb[1] + tb[3]) / 2])
    check(sel.text.replace(/\s+/g, "").includes("扫描件测试第1页"), "拖选标题行复制得到：" + sel.text)
    // 撤销 / 重做
    d.undo()
    check(d.ocrPageState(0) === "none", "撤销后文字层没了")
    d.redo()
    check(d.ocrPageState(0) === "ocr", "重做后又有了")
    // 保存（会做字体子集化）后重新打开
    const saved = d.save()
    const sd = new EditorDoc(saved, fonts)
    sd.ready()
    check(acc(pageText(sd, 0)) > 0.98 && sd.search(0, "王五").length === 2, "保存后重新打开：文字还在，能搜到「王五」2 处")
    const other = new mupdf.PDFDocument(saved)
    const font = other.loadPage(0).getObject().get("Resources").get("Font")
    let fname = ""
    font.forEach((v) => (fname = v.get("BaseFont").asName()))
    check(fname.endsWith("PDFToolGlyphLess"), "文字层字体：" + fname)
    // 重新识别：替换旧的文字层，不重复
    d.ocrApply([{ page: 0, lines }])
    check((pageText(d, 0).match(/为贯彻落实/g) ?? []).length === 2, "重新识别后文字不重复")
    const marks = (() => {
      let n = 0
      d.doc.loadPage(0).getObject().get("Contents").forEach((v) => (n += v.get("PDFToolOCR").asBoolean() ? 1 : 0))
      return n
    })()
    check(marks === 1, "页面上只有一个文字层")
    check(d.ocrRemove([0]) === 1 && d.ocrPageState(0) === "none", "删除文字层")
    // 区域识别：只框标题
    const region = await d.ocrPage(0, be, dict, 200, [tb[0] - 4, tb[1] - 4, tb[2] + 4, tb[3] + 4])
    check(region.length === 1 && region[0].text.includes("扫描件测试第1页"), "区域识别：" + region.map((l) => l.text).join(" / "))
    // 框选一段（300 DPI）：行尾的句号不丢；框边切过的字按整字识别；OCR 不认成 0CR
    const para = (await d.ocrPage(0, be, dict, 300, [50, 190, 560, 300])).map((l) => l.text)
    check(para.length === 4 && para[1] === "1环境）。" && para[3].endsWith("仍有提升空间。") && para[3].includes("OCR"), "框选段落：" + para.join(" / "))
    const half = (await d.ocrPage(0, be, dict, 300, [300, 190, 560, 300])).map((l) => l.text)
    check(half[1]?.startsWith("档的平均打开时间"), "框边切过的字：" + half.join(" / "))
    // 「）。」在行尾：句号离右括号远，框的位置不同时容易漏（之前约 1/4 的框会漏）
    let periods = 0
    const frames = [[40, 158, 400, 245], [40, 172, 545, 245], [52, 158, 545, 245], [40, 165, 400, 245], [52, 172, 570, 245], [58, 165, 545, 250]]
    for (const fr of frames) {
      const ls = await d.ocrPage(0, be, dict, 300, fr as [number, number, number, number])
      if (ls.find((l) => l.text.includes("环境"))?.text.endsWith("环境）。")) periods++
    }
    check(periods === frames.length, `「环境）。」的句号：${periods}/${frames.length} 个框识别出来`)
    {
      // 随机框每一段（框的位置差一点，小标点「、」「。」就可能漏）：段尾句号都要有，整段完全正确的占绝大多数
      const Y = [[118, 163], [173, 240], [250, 295], [305, 349], [360, 404], [415, 482], [492, 536], [546, 590]]
      let seed = 3
      const rnd = () => (seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648
      const U = (a: number, b: number) => a + rnd() * (b - a)
      let exact = 0
      let ends = 0
      const bad: string[] = []
      for (let k = 0; k < 16; k++) {
        const i = k % 8
        const fr: [number, number, number, number] = [U(30, 53), Y[i][0] - U(1, 14), U(543, 580), Y[i][1] + U(1, 14)]
        const got = (await d.ocrPage(0, be, dict, 300, fr)).map((l) => l.text).join("")
        const want = PARAS[i % 4]
        if (got === want) exact++
        else bad.push(got)
        if (got.endsWith(want.slice(-3))) ends++
      }
      check(ends === 16 && exact >= 14, `随机框 16 次：段尾标点 ${ends}/16，整段完全正确 ${exact}/16` + (bad.length ? "（" + bad.join(" | ") + "）" : ""))
    }
    // 旋转过的页面：文字层仍对得上
    d.rotatePages([1], 90)
    const rl = await d.ocrPage(1, be, dict)
    const rgot = rl.map((l) => l.text).join("").replace(/\s+/g, "")
    check(rgot.includes("为贯彻落实年度工作部署"), `旋转 90° 的页识别 ${rl.length} 行`)
    d.ocrApply([{ page: 1, lines: rl }])
    const rt = rl.find((l) => l.text.includes("扫描件测试"))!
    const rb = bboxOf(rt.quad)
    const rh = d.search(1, "扫描件测试")[0]
    check(!!rh && rh.every((r) => r[0] >= rb[0] - 2 && r[2] <= rb[2] + 2 && r[1] >= rb[1] - 2 && r[3] <= rb[3] + 2), "旋转页上搜索命中位置对得上")
    check(new EditorDoc(fs.readFileSync(path.join(S, "01-通知-混合字体.pdf")), fonts).ocrPageState(0) === "text", "有正文的页判断为已有文字")

    // 工具箱批量识别：加了打开密码的扫描件，生成的文件保留密码；原文件不变
    const plain = toolbox.openFile(fs.readFileSync(path.join(S, "04-扫描件.pdf")))
    const encBytes = toolbox.protect(plain.fid, { method: "aes-256", userPassword: "abc", ownerPassword: "", print: true, copy: true, edit: true, annotate: true }).bytes
    toolbox.closeFile(plain.fid)
    const ef = toolbox.openFile(encBytes)
    toolbox.authFile(ef.fid, "abc")
    check(toolbox.ocrStates(ef.fid).join() === "none,none", "工具箱：两页都需要识别")
    const n1 = await toolbox.ocrPage(ef.fid, 1, be, dict, 200)
    toolbox.ocrAbort(ef.fid)
    let threw = false
    try {
      toolbox.ocrFinish(ef.fid)
    } catch {
      threw = true
    }
    check(n1 > 400 && threw, "停止后结果作废")
    toolbox.ocrStates(ef.fid)
    let tbChars = 0
    for (const p of [0, 1]) tbChars += await toolbox.ocrPage(ef.fid, p, be, dict, 200)
    const out = toolbox.ocrFinish(ef.fid)
    check(out.pages === 2 && out.chars === tbChars && tbChars > 1000, `工具箱：识别 ${out.pages} 页 ${out.chars} 个字`)
    check(toolbox.ocrStates(ef.fid).join() === "none,none", "原文件没有被改")
    toolbox.closeFile(ef.fid)
    const od = new mupdf.PDFDocument(out.bytes)
    check(od.needsPassword() && od.authenticatePassword("abc") > 0, "生成的文件仍要打开密码")
    check([0, 1].every((i) => od.loadPage(i).toStructuredText("").asText().replace(/\s+/g, "").includes("王五")), "生成的文件两页都有文字")

    console.log("== OCR：识别后编辑（转成真实文字）、文字层不被涂黑破坏")
    const cv = new EditorDoc(fs.readFileSync(path.join(S, "04-扫描件.pdf")), fonts)
    cv.ready()
    cv.ocrApply([{ page: 0, lines: await cv.ocrPage(0, be, dict) }])
    const flat = () => pageText(cv, 0).replace(/\s+/g, "")
    const count = (w: string) => flat().split(w).length - 1
    check((cv as any).paragraphs(0).paragraphs.length === 0, "OCR 文字层不当作可编辑的段落")
    const rect: [number, number, number, number] = [50, 190, 560, 300]
    // 两段之间空白处的纸张底纹（均值、起伏）：转换后应当和原来差不多，不是一块平平的纯色
    const paper = () => {
      const k = 150 / 72
      const pix = cv.doc.loadPage(0).toPixmap(mupdf.Matrix.scale(k, k), mupdf.ColorSpace.DeviceGray, false)
      const px = pix.getPixels()
      const st = pix.getStride()
      let s = 0
      let s2 = 0
      let n = 0
      for (let y = Math.round(241 * k); y < 251 * k; y++)
        for (let x = Math.round(60 * k); x < 540 * k; x++) {
          s += px[y * st + x]
          s2 += px[y * st + x] ** 2
          n++
        }
      return [s / n, Math.sqrt(s2 / n - (s / n) ** 2)]
    }
    const paper0 = paper()
    const al = await cv.ocrPage(0, be, dict, 300, rect)
    const j0 = cv.doc.getJournal().position
    const edited = ["组由张三、李四等8人组成，负责需求分析、系统设计与上线运维（含Windows10/11环境）。", "根据第三方测试报告，系统在100页以内文档的平均打开时间为0.8秒，PDF渲染准确率达到99.5%。对于扫描件，文字识别率约为96%，仍有提升空间。"]
    const cr = await cv.ocrConvert(0, rect, al, edited)
    const cps = (cv as any).paragraphs(0).paragraphs
    check(cr.paras === 2 && cv.doc.getJournal().position === j0 + 1, `转成 ${cr.paras} 段 ${cr.chars} 个字，一步操作`)
    check(cps.length === 2 && cps[1].text.replace(/\s+/g, "").includes("文字识别率约为96%"), "页面上有了可编辑的段落，用的是改过的文字")
    check(cps.every((p: any) => Math.abs(p.size - 12.96) < 0.6), "字号接近扫描件（12.96 磅）：" + cps.map((p: any) => p.size).join("、"))
    check(count("仍有提升空间") === 2 && count("1环境") === 2 && count("王五") === 2 && count("贯彻落实") === 2, "框里的 OCR 文字删掉了，换成真实文字（样本每段出现两次，数目不变、不重复）")
    check(cv.ocrPageState(0) === "ocr", "文字层还在（可以删除、重新识别）")
    {
      // 原来的字被盖住：框里文字以外的地方是纸色，没有残留的黑点
      const pix = cv.doc.loadPage(0).toPixmap(mupdf.Matrix.identity, mupdf.ColorSpace.DeviceGray, false)
      const px = pix.getPixels()
      const st = pix.getStride()
      let dark = 0
      for (let y = 240; y < 252; y++) for (let x = 60; x < 540; x++) if (px[y * st + x] < 120) dark++
      check(dark < 5, `两段之间的空白处没有残留（暗点 ${dark}）`)
      const p1 = paper()
      check(Math.abs(p1[0] - paper0[0]) < 2 && p1[1] > paper0[1] * 0.7 && p1[1] < paper0[1] * 1.4, `盖住的地方有纸张底纹：亮度 ${p1[0].toFixed(1)}（原 ${paper0[0].toFixed(1)}），起伏 ${p1[1].toFixed(2)}（原 ${paper0[1].toFixed(2)}）`)
    }
    {
      // 笔画粗细：扫描件的字比电脑字体粗，转成的文字描一点边，墨量和原来差不多；不当作粗体
      const sts = (cv as any).paragraphs(0).styles.filter((s: any) => s.stroke)
      check(sts.length > 0 && sts.every((s: any) => s.stroke >= 0.002 && s.stroke < 0.016 && !s.bold), "转成的文字轻微加粗（描边 / 字号）：" + sts.map((s: any) => s.stroke).join("、"))
    }
    const ep = await cv.editParagraph(0, cps[1].id, "根据测试报告，扫描件文字识别率约为96%。")
    check(ep.applied && flat().includes("根据测试报告，扫描件文字识别率约为96%。"), "转成的文字可以用「编辑文字」修改")
    {
      const p1 = (cv as any).paragraphs(0).paragraphs.find((p: any) => p.text.includes("根据测试报告"))
      const st1 = (cv as any).paragraphs(0).styles[p1.textStyles[0]]
      check(st1.stroke > 0 && !st1.bold, `编辑后仍是同样的粗细（描边 ${st1.stroke}）`)
    }
    cv.undo()
    cv.undo()
    check((cv as any).paragraphs(0).paragraphs.length === 0 && count("仍有提升空间") === 2, "撤销两步：回到转换前")
    cv.redo()
    check((cv as any).paragraphs(0).paragraphs.length === 2, "重做：转换回来")
    const cvSaved = new EditorDoc(cv.save(), fonts)
    cvSaved.ready()
    check((cvSaved as any).paragraphs(0).paragraphs.length === 2 && cvSaved.ocrPageState(0) === "ocr", "保存后：段落和文字层都在")
    // 涂黑一处「王五」：文字层保留（标记不丢），只删掉框里的字
    const cvHit = cv.search(0, "王五")[0]
    cv.redact([{ page: 0, rects: [cvHit[0] as [number, number, number, number]] }])
    check(cv.ocrPageState(0) === "ocr" && count("王五") === 1, "涂黑后文字层还在，只删了框里的字")
    check(cv.ocrRemove([0]) === 1 && count("王五") === 0 && (cv as any).paragraphs(0).paragraphs.length === 2, "涂黑后仍能删除文字层；转成的文字不受影响")
  }
}

if (part()) {
  console.log("== PDF 转 Word")
  const { pdfToDocx } = await import("../src/engine/docx.ts")
  const zlib = await import("node:zlib")
  const os = await import("node:os")
  const { spawnSync } = await import("node:child_process")
  // 读 zip：中央目录里的每个文件（自己生成的，只有存储和 deflate 两种）
  const unzip = (b: Uint8Array) => {
    const buf = Buffer.from(b)
    const end = buf.lastIndexOf(Buffer.from([0x50, 0x4b, 0x05, 0x06]))
    const n = buf.readUInt16LE(end + 10)
    let at = buf.readUInt32LE(end + 16)
    const out = new Map<string, Buffer>()
    for (let i = 0; i < n; i++) {
      const method = buf.readUInt16LE(at + 10)
      const size = buf.readUInt32LE(at + 20)
      const nameLen = buf.readUInt16LE(at + 28)
      const extra = buf.readUInt16LE(at + 30) + buf.readUInt16LE(at + 32)
      const off = buf.readUInt32LE(at + 42)
      const name = buf.subarray(at + 46, at + 46 + nameLen).toString()
      const start = off + 30 + buf.readUInt16LE(off + 26) + buf.readUInt16LE(off + 28)
      const raw = buf.subarray(start, start + size)
      out.set(name, method === 8 ? zlib.inflateRawSync(raw) : raw)
      at += 46 + nameLen + extra
    }
    return out
  }
  // XML 标签成对（不验证语义，只防止拼错）
  const wellFormed = (xml: string) => {
    const stack: string[] = []
    for (const m of xml.replace(/<\?[^>]*\?>/g, "").matchAll(/<(\/?)([\w:]+)[^>]*?(\/?)>/g)) {
      if (m[3]) continue
      if (!m[1]) stack.push(m[2])
      else if (stack.pop() !== m[2]) return false
    }
    return stack.length === 0
  }
  const conv = async (name: string, pages?: number[]) => {
    const d = new mupdf.PDFDocument(fs.readFileSync(path.join(S, name)))
    const r = await pdfToDocx(d, pages ?? [...Array(d.countPages()).keys()], name)
    const files = unzip(r.bytes)
    return { r, files, xml: files.get("word/document.xml")?.toString() ?? "" }
  }
  const all = await Promise.all(["01-通知-混合字体.pdf", "02-表格.pdf", "03-双栏.pdf", "08-横向纵向混排.pdf", "09-图片.pdf", "10-红章.pdf"].map((n) => conv(n)))
  check(
    all.every((x) => ["[Content_Types].xml", "_rels/.rels", "word/document.xml", "word/styles.xml", "word/_rels/document.xml.rels"].every((k) => x.files.has(k)) && wellFormed(x.xml)),
    "生成的 docx 结构完整，XML 标签成对",
  )
  const [notice, table, two, mixed, pics, red] = all
  check(notice.xml.includes("关于开展文档处理效率提升工作的通知") && notice.xml.includes('<w:color w:val="') && notice.xml.includes("<w:b/>"), "通知：文字、颜色、粗体")
  check(notice.xml.includes('w:eastAsia="楷体"') || notice.xml.includes('w:eastAsia="仿宋"') || notice.xml.includes('w:eastAsia="黑体"'), "中文字体对应到 Word 里的字体")
  check((table.xml.match(/<w:tr>/g) ?? []).length === 5 && (table.xml.match(/<w:gridCol /g) ?? []).length === 5 && table.r.tables === 1, "表格：5 行 5 列的 Word 表格")
  check(!/<wp:anchor [^>]*behindDoc="1"/.test(table.xml), "表格的框线不再画成图（Word 表格自己有框线）")
  const left = two.xml.indexOf("双栏排版示例")
  const right = two.xml.indexOf("下。各部门应结合实际情况")
  check(two.xml.includes('<w:cols w:num="2"') && two.xml.includes('<w:br w:type="column"/>') && left >= 0 && left < right, "双栏：Word 分栏，先左栏后右栏")
  check((mixed.xml.match(/<w:pgSz /g) ?? []).length === 2 && (mixed.xml.match(/w:orient="landscape"/g) ?? []).length === 1, "横向、纵向混排：每页一节，方向跟原文一样")
  check(/<wp:anchor [^>]*behindDoc="1"/.test(mixed.xml), "页面上的红框画成图衬在文字下面")
  check(pics.r.images === 2 && [...pics.files.keys()].filter((k) => k.startsWith("word/media/")).length === 2, "图片：2 张")
  check((red.xml.match(/<wp:anchor /g) ?? []).length === 4 && red.xml.includes("2026年12月4日"), "红章：正文图片、图章批注、屏幕批注、电子签章 4 个都在，压着的日期是文字")
  {
    // 印章是红的（透明蒙版合成对了）
    const png = [...red.files.entries()].find(([k]) => k.startsWith("word/media/"))![1]
    const pix = new mupdf.Image(new Uint8Array(png)).toPixmap()
    const px = pix.getPixels()
    const n = pix.getNumberOfComponents()
    let redPx = 0
    for (let i = 0; i < px.length; i += n) if (px[i] > 180 && px[i + 1] < 90 && px[i + 2] < 90 && (n < 4 || px[i + 3] > 128)) redPx++
    check(redPx > 1000, `印章图片是红色的（${redPx} 个红色像素）`)
  }
  {
    const scan = await conv("04-扫描件.pdf", [1])
    check(scan.r.scanned === 1 && scan.r.pages === 1 && (scan.xml.match(/<wp:inline /g) ?? []).length === 1, "扫描件：只转第 2 页，整页一张图片")
    const t0 = performance.now()
    const big = await conv("07-大文件-600页.pdf")
    const media = [...big.files.keys()].filter((k) => k.startsWith("word/media/"))
    check(big.r.pages === 600 && media.length <= 1 && big.r.bytes.length < 2_000_000, `600 页：${((performance.now() - t0) / 1000).toFixed(1)} 秒，${Math.round(big.r.bytes.length / 1024)} KB，每页一样的边框只存一份`)
  }
  // 用 LibreOffice 打开生成的 docx，页数要和原文一样（没装 LibreOffice 时跳过）
  const soffice = process.env.PDFTOOL_SOFFICE ?? "soffice"
  if (spawnSync(soffice, ["--version"]).status === 0) {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "pdftool-docx-"))
    try {
      const names = ["01-通知-混合字体", "02-表格", "03-双栏", "08-横向纵向混排", "09-图片", "10-红章"]
      names.forEach((n, i) => fs.writeFileSync(path.join(tmp, n + ".docx"), all[i].r.bytes))
      spawnSync(soffice, [`-env:UserInstallation=file://${tmp}/profile`, "--headless", "--convert-to", "pdf", "--outdir", tmp, ...names.map((n) => path.join(tmp, n + ".docx"))], { timeout: 180000 })
      const counts = names.map((n) => {
        const f = path.join(tmp, n + ".pdf")
        if (!fs.existsSync(f)) return "无"
        const a = new mupdf.PDFDocument(fs.readFileSync(path.join(S, n + ".pdf"))).countPages()
        const b = new mupdf.PDFDocument(fs.readFileSync(f)).countPages()
        return a === b ? "同" : `${a}→${b}`
      })
      check(counts.every((c) => c === "同"), "LibreOffice 打开生成的 Word 文件，页数和原文一样：" + counts.join(" "))
      // Office 导出的 PDF：编号列表一条一段，"1." 和后面的文字不拆开
      const off = path.join(S, "../manual/07-Office/通知.docx")
      spawnSync(soffice, [`-env:UserInstallation=file://${tmp}/profile`, "--headless", "--convert-to", "pdf", "--outdir", tmp, off], { timeout: 120000 })
      const op = path.join(tmp, "通知.pdf")
      if (fs.existsSync(op)) {
        const d = new mupdf.PDFDocument(fs.readFileSync(op))
        const x = unzip((await pdfToDocx(d, [0], "通知")).bytes).get("word/document.xml")!.toString()
        const items = [...x.matchAll(/<w:p>(.*?)<\/w:p>/g)].map((m) => [...m[1].matchAll(/<w:t[^>]*>([^<]*)<\/w:t>/g)].map((t) => t[1]).join(""))
        const list = items.filter((t) => /^\d+\.\s*第\s*\d+\s*周/.test(t))
        check(list.length === 15 && list[0].replace(/\s/g, "") === "1.第1周：完成第1阶段的工作，并提交周报。", `Office 导出的编号列表：每条一段（${list.length} 条，第一条「${list[0]}」）`)
        check(!x.includes("<w:tbl>") || x.indexOf("序号") > x.indexOf("<w:tbl>"), "表头在表格里，不和上面的小标题连成一段")
      } else check(false, "LibreOffice 没有生成 通知.pdf")
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true })
    }
  } else console.log("  （没有 LibreOffice，跳过往返检查）")
}

if (part()) {
  console.log("== 数字签名：增量保存保留签名")
  const file = fs.readFileSync(path.join(S, "../manual/08-数字签名.pdf"))
  const orig = new Uint8Array(file)
  // 原文件的字节原样在开头 = 签名覆盖的内容没动，签名保持有效
  const keeps = (out: Uint8Array) => out.length >= orig.length && orig.every((b, i) => out[i] === b)
  const open = () => {
    const d = new EditorDoc(new Uint8Array(file), fonts)
    d.ready()
    return d
  }
  const d = open()
  check(d.signatureCount() === 1 && d.rewriteReason() === "", "认出 1 个数字签名，可以增量保存")
  check(d.formCounts().length === 0, "签名域不算表单")
  const p = d.paragraphs(0).paragraphs.find((x) => x.text.length > 10)!
  await d.editParagraph(0, p.id, p.text + "（已修改）")
  const out = d.save("incremental")
  check(keeps(out), "改段落后增量保存：原文件内容原样保留")
  check(out.length - orig.length < 60 * 1024, `新嵌入的字体只写子集（增加 ${((out.length - orig.length) / 1024).toFixed(0)} KB）`)
  const back = new mupdf.PDFDocument(out)
  check(back.loadPage(0).toStructuredText("").asText().includes("（已修改）"), "增量保存的结果里有改动后的文字")
  check(d.signatureCount() === 1 && !d.dirty, "保存后签名还在，状态为已保存")
  // 再改一次、再保存：在上次保存的结果后面继续追加
  const q = d.paragraphs(0).paragraphs.find((x) => x.text.length > 10)!
  await d.editParagraph(0, q.id, q.text + "再改")
  const out2 = d.save("incremental")
  check(out.every((b, i) => out2[i] === b) && new mupdf.PDFDocument(out2).loadPage(0).toStructuredText("").asText().includes("再改"), "第二次增量保存接在第一次后面")
  // 涂黑：必须重写整个文件，撤销涂黑后又可以保留
  const r = open()
  r.redact([{ page: 0, rects: [[60, 60, 300, 120]] }])
  check(r.rewriteReason().includes("涂黑"), "涂黑后保不住签名，给出原因")
  r.undo()
  check(r.rewriteReason() === "", "撤销涂黑后又可以保留签名")
  const f = open()
  check(!keeps(f.save("full")), "重新整理文件：整个文件重写")
  // 没有数字签名的文件（包括只有图片、没有签名值的红章）：照常整个重写
  const plain = new EditorDoc(fs.readFileSync(S + "10-红章.pdf"), fonts)
  plain.ready()
  check(plain.signatureCount() === 0 && plain.rewriteReason() === "", "只有红章图片、没有签名值的不算数字签名")
}

if (part()) {
  console.log("== 损坏的文件")
  const D = path.join(S, "../manual/08-损坏文件")
  const bytes = (n: string) => new Uint8Array(fs.readFileSync(path.join(D, fs.readdirSync(D).find((f) => f.startsWith(n))!)))
  const failOpen = (n: string) => {
    const b = bytes(n)
    try {
      new EditorDoc(b.slice(), fonts).ready()
      return "（打开了）"
    } catch (e) {
      return openError((e as Error).message, b.subarray(0, 1024), b.length)
    }
  }
  for (const [n, want] of [["01", "0 字节"], ["02", "图片"], ["03", "网页"], ["04", "损坏"], ["08", "证书加密"]]) check(failOpen(n).includes(want), `${n}：${failOpen(n)}`)
  const open = (n: string) => {
    const d = new EditorDoc(bytes(n), fonts)
    return { d, note: d.ready() }
  }
  const m = open("06")
  check(m.d.pageCount === 3 && m.note.includes("找回了 3 页") && pageText(m.d, 2).replace(/\s/g, "").includes("PageThree"), "页面清单丢失：" + m.note)
  const again = new mupdf.PDFDocument(m.d.save())
  check(again.countPages() === 3 && !again.wasRepaired(), "修复后保存，得到完好的文件")
  const t = open("10")
  const para = t.d.paragraphs(0).paragraphs[0]
  await t.d.editParagraph(0, para.id, "Save me 改过")
  check(pageText(new mupdf.PDFDocument(t.d.save()), 0).includes("改过") && t.d.dropped, "有读不出来的对象：改了能存下来")
  const loop = open("09")
  let err = ""
  try {
    loop.d.redact([{ page: 0, rects: [[10, 10, 60, 60]] }])
  } catch (e) {
    err = (e as Error).message
  }
  check(err.includes("死循环") && !loop.d.canUndo(), "图形死循环：" + err)
  loop.d.render(0, 1)
  check(new mupdf.PDFDocument(loop.d.save()).countPages() === 1, "图形死循环的文件：能看、能另存，不卡死")
  const f = toolbox.openFile(bytes("10"))
  check((await toolbox.compress(f.fid, { dpi: 150, quality: 80 })).bytes.length > 0, "工具箱也能处理有损坏的文件")
  toolbox.closeFile(f.fid)
}

if (part()) {
  console.log("== 链接：读取、改文字时跟着走")
  const file = path.join(S, "../manual/08-链接.pdf")
  const load = (f = file) => {
    const d = new EditorDoc(new Uint8Array(fs.readFileSync(f)), fonts)
    d.ready()
    return d
  }
  /** 链接框里盖住的文字（按字的中心算） */
  const under = (d: EditorDoc, i: number, r: number[]) =>
    d.paragraphs(i).paragraphs.flatMap((p) => p.lines.flatMap((l) => l.chars)).filter((c) => {
      const x = (c.bbox[0] + c.bbox[2]) / 2
      const y = (c.bbox[1] + c.bbox[3]) / 2
      return x >= r[0] && x <= r[2] && y >= r[1] && y <= r[3]
    }).map((c) => c.c).join("").replace(/\s/g, "")
  const d = load()
  const web = () => d.links(0).filter((l) => l.uri.includes("gov.cn"))
  const toc = () => d.links(0).filter((l) => l.page >= 0).sort((a, b) => a.page - b.page)
  const tocText = () => toc().map((l) => under(d, 0, l.rect).slice(0, 3)).join("|")
  check(toc().map((l) => l.page).join() === "1,2,3,4" && tocText() === "第一章|第二章|第三章|第四章", "目录 4 条，指向第 2～5 页")
  check(toc().every((l) => l.y !== null) && toc()[3].y! > toc()[0].y! + 100, "目标在页面上的高度")
  check(web().length === 1 && under(d, 0, web()[0].rect) === "中国政府网" && web()[0].uri === "https://www.gov.cn/", "网址链接")
  const para = () => d.paragraphs(0).paragraphs.find((p) => p.text.includes("网站每个工作日"))!
  const edit = async (f: (t: string) => string) => d.editParagraph(0, para().id, f(para().text))
  const at = web()[0].rect.join()
  await edit((t) => t.replace("工作日更新", "工作日都更新"))
  check(web()[0].rect.every((v, i) => Math.abs(v - Number(at.split(",")[i])) < 1), "改后面的字：链接不动")
  await edit((t) => "需要的话，" + t)
  check(web().length === 1 && under(d, 0, web()[0].rect) === "中国政府网", "前面加字：链接跟着字走")
  check(d.links(0).length === 6 && tocText() === "第一章|第二章|第三章|第四章", "其他链接不受影响")
  // 逐个加字，直到链接折成两行
  let n = 0
  while (web().length === 1 && n++ < 30) await edit((t) => "字" + t)
  check(web().length === 2 && web().map((l) => under(d, 0, l.rect)).join("") === "中国政府网", `链接折成两行：每行一个（${web().map((l) => under(d, 0, l.rect)).join("/")}）`)
  await edit((t) => t.replace("中国政府网", "国务院网站"))
  check(web().map((l) => under(d, 0, l.rect)).join("") === "国务院网站", "换掉链接的字：新的字还是链接")
  const saved = new mupdf.PDFDocument(d.save())
  check(saved.loadPage(0).getLinks().length === d.links(0).length, "保存后链接还在")
  await edit((t) => t.replace("国务院网站", ""))
  check(web().length === 0 && d.links(0).length === 5, "链接的字删掉：链接也删掉")
  d.undo()
  check(web().map((l) => under(d, 0, l.rect)).join("") === "国务院网站", "撤销：链接回来")
  // 上面的段落变高，下面的链接跟着下移
  const e = load()
  const before = e.links(0).find((l) => l.uri.includes("gov.cn"))!.rect[1]
  const last = e.paragraphs(0).paragraphs.find((p) => p.text.startsWith("第四章"))!
  await e.editParagraph(0, last.id, last.text + "\n第五章")
  const after = e.links(0).find((l) => l.uri.includes("gov.cn"))!
  check(after.rect[1] > before + 8 && under(e, 0, after.rect) === "中国政府网", `下方内容下移 ${(after.rect[1] - before).toFixed(1)}，链接一起移动`)
  // 涂黑的地方链接要一起删掉
  const r = load()
  r.redact([{ page: 0, rects: [r.links(0).find((l) => l.uri.includes("gov.cn"))!.rect] }])
  check(!r.links(0).some((l) => l.uri.includes("gov.cn")) && r.links(0).length === 5, "涂黑：链接（网址）一起删掉")
  check(!Buffer.from(r.save()).includes("www.gov.cn"), "保存后文件里没有这个网址")

  // 无障碍标签里的文字副本也要删掉
  const tag = load()
  const alt = (x: mupdf.PDFDocument, page: number) => {
    const id = x.findPage(page).asIndirect()
    const out: string[] = []
    for (let i = 1; i < x.countObjects(); i++) {
      const o = x.newIndirect(i).resolve()
      if (o.isDictionary() && o.get("Pg").isIndirect() && o.get("Pg").asIndirect() === id && o.get("ActualText").isString()) out.push(o.get("ActualText").asString())
    }
    return out
  }
  tag.doc.beginOperation("准备")
  for (const page of [1, 2]) {
    const id = tag.doc.findPage(page).asIndirect()
    for (let i = 1; i < tag.doc.countObjects(); i++) {
      const o = tag.doc.newIndirect(i)
      if (o.isDictionary() && o.get("Pg").isIndirect() && o.get("Pg").asIndirect() === id && !o.get("S").isNull()) o.put("ActualText", tag.doc.newString("机密内容"))
    }
  }
  tag.doc.endOperation()
  check(alt(tag.doc, 1).length > 0 && alt(tag.doc, 2).length > 0, "准备：两页的标签里都有文字副本")
  tag.redact([{ page: 1, rects: [[60, 60, 300, 120]] }])
  const tagOut = new mupdf.PDFDocument(tag.save())
  check(alt(tagOut, 1).length === 0 && alt(tagOut, 2).length > 0, "涂黑：这一页无障碍标签里的文字副本也删掉，别的页不动")

  console.log("== 复制页面：链接、批注、表单都带上")
  const formFile = path.join(S, "../manual/05-表单.pdf")
  const sealFile = path.join(S, "../manual/07-红章.pdf")
  const bytes = (f: string) => new Uint8Array(fs.readFileSync(f))
  const pix = (doc: mupdf.PDFDocument, i: number) => doc.loadPage(i).toPixmap([1, 0, 0, 1, 0, 0], mupdf.ColorSpace.DeviceRGB, false, true).getPixels().slice()
  const looksSame = (a: Uint8ClampedArray, b: Uint8ClampedArray) => a.length === b.length && a.every((v, i) => Math.abs(v - b[i]) < 40)
  const note = load(S + "01-通知-混合字体.pdf")
  const np = note.doc.loadPage(0)
  const hl = np.createAnnotation("Highlight")
  hl.setQuadPoints([[100, 100, 300, 100, 100, 120, 300, 120]])
  hl.setContents("这里要改")
  hl.update()
  const files = [bytes(file), bytes(formFile), bytes(formFile), bytes(sealFile), note.save()]
  const fids = files.map((b) => toolbox.openFile(b).fid)
  const merged = new EditorDoc((await toolbox.merge(fids.map((fid, i) => ({ fid, name: `${i}.pdf` })), true)).bytes, fonts)
  merged.ready()
  check(merged.links(0).filter((l) => l.page >= 0).map((l) => l.page).sort().join() === "1,2,3,4", "合并：目录链接仍指向各章")
  const f1 = merged.fields(5)
  const f2 = merged.fields(6)
  check(f1.length === 6 && f2.length === 6, "合并：两份表单都还能填")
  check(!f1.some((x) => f2.some((y) => y.name === x.name)), `合并：同名的域已改名，互不影响（${f2.map((f) => f.name).slice(0, 2).join("、")}…）`)
  const text = f1.find((f) => f.kind === "text")!
  await merged.setFieldValue(5, text.id, "李雷")
  check(merged.fields(5).find((f) => f.id === text.id)!.value === "李雷" && !merged.fields(6).some((f) => f.value === "李雷"), "合并后填写第一份，第二份不变")
  const mdoc = new mupdf.PDFDocument(merged.save())
  files.forEach((b, i) => {
    if (i === 1) return // 刚填过
    const src = new mupdf.PDFDocument(b)
    const page = [0, 0, 6, 7, 8][i]
    check(looksSame(pix(src, 0), pix(mdoc, page)), `合并后第 ${page + 1} 页（含${["链接", "", "表单", "红章", "高亮"][i]}）看起来和原来一样`)
  })
  check(mdoc.loadPage(8).getAnnotations()[0]?.getContents() === "这里要改", "高亮的备注还在")
  fids.forEach((f) => toolbox.closeFile(f))
  // 拆分：指向别的部分的链接去掉，网址保留
  const one = toolbox.openFile(bytes(file)).fid
  const parts = (await toolbox.split(one, { mode: "ranges", groups: [[0, 2], [1]] })).map((x) => new EditorDoc(x.bytes, fonts))
  parts.forEach((x) => x.ready())
  check(parts[0].links(0).filter((l) => l.page >= 0).map((l) => l.page).join() === "1" && parts[0].links(0).some((l) => l.uri.includes("gov.cn")), "拆分：指向没拆出来的页的链接去掉，其余保留")
  toolbox.closeFile(one)
  // 插入、提取
  const ins = load(S + "02-表格.pdf")
  const base = ins.pageCount
  ins.insertPDF(base, bytes(formFile))
  check(ins.fields(base).length === 6, "插入页面：表单带过来")
  ins.undo()
  check(ins.pageCount === base && ins.formCounts().length === 0, "撤销插入：表单也撤掉")
  ins.redo()
  const ex = new EditorDoc(ins.extractPages([base]), fonts)
  ex.ready()
  check(ex.fields(0).length === 6 && ex.fields(0).map((f) => f.name).join() === ins.fields(base).map((f) => f.name).join(), "提取页面：表单带上，名称不变")
  // 移动页面：文档目录里的内容一样不少
  const rootKeys = (x: mupdf.PDFDocument) => {
    const k: string[] = []
    x.getTrailer().get("Root").forEach((_v, n) => k.push(String(n)))
    return k.sort().join()
  }
  const mv = load()
  mv.insertPDF(5, bytes(formFile))
  const keys0 = rootKeys(mv.doc)
  mv.movePages([0], 3)
  const mv2 = new EditorDoc(mv.save(), fonts)
  mv2.ready()
  check(keys0.includes("AcroForm") && keys0.includes("StructTreeRoot") && rootKeys(mv2.doc) === keys0, "移动页面：表单总表、结构标签等都还在")
  check(mv2.links(2).filter((l) => l.page >= 0).map((l) => l.page).sort().join() === "0,1,3,4", "移动页面：目录链接跟着页面走")
  const mf = mv2.fields(5).find((f) => f.kind === "text")!
  await mv2.setFieldValue(5, mf.id, "移动后填写")
  check(mv2.fields(5).find((f) => f.id === mf.id)!.value === "移动后填写", "移动页面后表单还能填")
  // 删除页面：内容真正从文件里去掉
  await mv2.setFieldValue(5, mf.id, "SECRET-VALUE")
  const count = (x: mupdf.PDFDocument) => {
    let left = 0
    let secret = 0
    for (let i = 1; i < x.countObjects(); i++) {
      const o = x.newIndirect(i).resolve()
      if (!o.isDictionary()) continue
      if (o.get("Type").isName() && o.get("Type").asName() === "Page" && !o.get("Contents").isNull()) left++
      if (o.get("V").isString() && o.get("V").asString() === "SECRET-VALUE") secret++
    }
    return [left, secret]
  }
  const rm = new EditorDoc(mv2.save(), fonts)
  rm.ready()
  check(count(rm.doc).join() === "6,1", "删除前：6 页内容、1 个填好的域")
  rm.deletePages([1, 5])
  const gone = new mupdf.PDFDocument(rm.save())
  check(count(gone).join() === "4,0", `删除第 2、6 页并保存：页面内容和填写的值都不留在文件里（${count(gone)}）`)
  check(gone.getTrailer().get("Root").get("AcroForm").get("Fields").length === 0, "删除页面：上面的域从表单总表里去掉")
  const un = new EditorDoc(mv2.save(), fonts)
  un.ready()
  const p5 = pix(un.doc, 5)
  const p1 = pix(un.doc, 1)
  un.deletePages([1, 5])
  un.undo()
  check(un.pageCount === 6 && un.fields(5).length === 6 && looksSame(p5, pix(un.doc, 5)) && looksSame(p1, pix(un.doc, 1)), "撤销删除页面：内容和表单都回来")
  // 签过名的域：签名必然失效，只留看得见的章
  const sg = new mupdf.PDFDocument(bytes(path.join(S, "../manual/08-数字签名.pdf")))
  const sd = load(S + "02-表格.pdf")
  sd.insertPDF(0, bytes(path.join(S, "../manual/08-数字签名.pdf")))
  check(sd.signatureCount() === 0 && looksSame(pix(sg, 0), pix(sd.doc, 0)), "插入签过名的页：章看得见，不再带失效的签名")
}

lap()
console.log(failures ? `\n失败 ${failures} 项` : "\n全部通过")
process.exit(failures ? 1 : 0)
