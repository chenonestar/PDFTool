// 浏览器端到端测试：用 Playwright 驱动 frontend/dist（由 Go 开发服务器提供 /api/）。
import { createRequire } from "node:module"
const { chromium } = createRequire(import.meta.url)("playwright") // 使用环境中预装的 Playwright
import { execFileSync, spawn } from "node:child_process"
import fs from "node:fs"
import path from "node:path"

const ROOT = path.resolve(import.meta.dirname, "../..")
const OUT = path.join(ROOT, "testdata/out/e2e")

// 不带 PART 时：清空输出目录，把各部分平均分给几个进程同时跑，每个进程用自己的开发服务器和数据目录。
// 只跑名称里带某个词的部分：ONLY=涂黑 npm run test:e2e（依赖前面部分的要一起选，见 PLAN）
const PARTS = process.env.ONLY ? 1 : 4
if (process.env.PART === undefined) {
  fs.rmSync(OUT, { recursive: true, force: true })
  fs.mkdirSync(OUT, { recursive: true })
  const server = path.join(OUT, "devserver")
  execFileSync("go", ["build", "-o", server, "./cmd/devserver"], { cwd: ROOT, stdio: "inherit" })
  const codes = await Promise.all(
    Array.from({ length: PARTS }, async (_, k) => {
      const addr = `127.0.0.1:${34120 + k}`
      const srv = spawn(server, ["-addr", addr, "-data", path.join(OUT, `data${k}`)], { cwd: ROOT, stdio: "ignore" })
      for (let i = 0; i < 100 && !(await fetch(`http://${addr}/`).then((r) => r.ok).catch(() => false)); i++) await new Promise((r) => setTimeout(r, 100))
      const child = spawn(process.execPath, [import.meta.filename], { env: { ...process.env, PART: String(k), BASE: `http://${addr}` } })
      let log = ""
      child.stdout.on("data", (d) => (log += d))
      child.stderr.on("data", (d) => (log += d))
      const code = await new Promise((r) => child.on("exit", (c) => r(c ?? 1)))
      srv.kill()
      console.log(log.trimEnd())
      return code
    }),
  )
  console.log(codes.some(Boolean) ? "\n有失败的项目" : "\n全部通过")
  process.exit(codes.some(Boolean) ? 1 : 0)
}
const BASE = process.env.BASE
// 每次用新文件名：开发服务器在一次运行中对同一路径只备份一次
const work = path.join(OUT, `通知-${process.env.PART}-${Date.now()}.pdf`)
fs.copyFileSync(path.join(ROOT, "testdata/samples/01-通知-混合字体.pdf"), work)

let fails = 0
const check = (ok, msg) => {
  console.log(ok ? "  ✓" : "  ✗", msg)
  if (!ok) fails++
}
// 各进程跑哪些部分（按文件里的顺序）。写在一起的有先后依赖：
// “最近打开”要用前面几部分打开过的文件；“水印”“压缩”接着用“合并、拆分”之后的工具箱
const PLAN = [
  ["图片编辑", "红章（正文图片、图章批注、电子签章、屏幕批注）", "涂黑", "打印预览（浏览器打印）", "最近打开、加密、大文件、放不下的选择框", "损坏的文件"],
  ["基本操作", "工具箱：合并、拆分", "水印、页码 / 页眉页脚", "压缩、加密 / 解密", "格式转换：PDF 转图片、PDF 转文字、图片转 PDF"],
  ["页面操作（缩略图面板）", "书签编辑", "裁剪页面", "批注：文字标记", "批注：绘图", "批注：文本框、便签", "批注：图片、签名、图章；关于", "批注：列表、固化", "Office 转 PDF"],
  ["表单：填写", "表单：创建、修改、删除；导入导出、重置、固化", "链接", "带数字签名的文件", "文字识别（OCR）", "PDF 转 Word", "使用说明"],
]
const mine = new Set(process.env.ONLY ? PLAN.flat().filter((n) => n.includes(process.env.ONLY)) : PLAN[Number(process.env.PART)])
let running = "",
  since = Date.now()
const lap = () => running && console.log(`  （${running}：${((Date.now() - since) / 1000).toFixed(1)} 秒）`)
function part(name) {
  if (!PLAN.flat().includes(name)) throw new Error(`「${name}」没有写进 PLAN，不会被运行`)
  if (!mine.delete(name)) return false
  lap()
  running = name
  since = Date.now()
  console.log("== " + name)
  return true
}
const browser = await chromium.launch()
const context = await browser.newContext({ viewport: { width: 1280, height: 900 } })
await context.grantPermissions(["clipboard-read", "clipboard-write"], { origin: BASE })
const page = await context.newPage()
page.on("pageerror", (e) => console.log("PAGE ERROR", e.message))
page.on("console", (m) => m.type() === "error" && console.log("CONSOLE", m.text()))
const ta = page.getByTestId("para-editor")
// 模拟 Windows 版的拖放：Wails 运行时把拖入文件的路径交给页面注册的 OnFileDrop 回调
const fakeDrop = () =>
  page.addInitScript(() => {
    window.runtime = { OnFileDrop: (cb) => (window.__fileDrop = cb), OnFileDropOff() {}, EventsOn: () => () => {} }
  })
const status = () => page.getByTestId("status-msg").innerText()
// "视图"菜单里的项：菜单没打开时先打开
async function viewItem(id) {
  if (!(await page.getByTestId("view-menu").isVisible().catch(() => false))) await page.getByTestId("view-btn").click()
  await page.getByTestId(id).click()
}
const seq = () => page.getByTestId("status").getAttribute("data-seq").then(Number)
// 执行操作并等待状态栏出现新的、匹配的消息
async function act(fn, re, timeout = 30000) {
  const s0 = await seq()
  await fn()
  await page.waitForFunction(
    ([s0, src]) => {
      const el = document.querySelector('[data-testid="status"]')
      return Number(el.dataset.seq) > s0 && new RegExp(src).test(el.innerText)
    },
    [s0, re.source],
    { timeout },
  )
}

if (part("基本操作")) {
  console.log("== 打开与渲染")
  let t = Date.now()
  await page.goto(`${BASE}/?open=${encodeURIComponent(work)}`)
  await page.waitForSelector('[data-page="0"] canvas[data-rendered]', { timeout: 30000 })
  check(true, `首屏渲染 ${Date.now() - t} ms（含加载 WASM）`)
  await page.screenshot({ path: path.join(OUT, "1-打开.png") })

  console.log("== 段落编辑")
  await page.getByTestId("tool-edit").click()
  await page.waitForSelector('[data-page="0"] .para')
  const paraCount = await page.locator('[data-page="0"] .para').count()
  check(paraCount >= 8, `识别到 ${paraCount} 个段落`)
  await page.locator('[data-page="0"] .para[aria-label*="为贯彻落实"]').click()
  await ta.waitFor()
  const orig = await ta.innerText()
  await page.screenshot({ path: path.join(OUT, "2-编辑框.png") })
  await ta.fill(orig.replace("年度工作部署", "2027年度重点工作部署"))
  t = Date.now()
  await act(() => page.getByTestId("para-apply").click(), /已修改/)
  check(true, `应用修改 ${Date.now() - t} ms：${await status()}`)
  await page.waitForSelector('[data-page="0"] canvas[data-rendered$="|1"]')
  await page.screenshot({ path: path.join(OUT, "3-修改后.png") })
  check((await page.title()).startsWith("●"), "标题显示未保存标记")

  console.log("== 用快捷键编辑第二段（Ctrl+Enter）")
  await page.locator('[data-page="0"] .para[aria-label*="特别提醒"]').click()
  await ta.waitFor()
  await ta.press("End")
  // 在段末用右键菜单粘贴（和打字一样，原有的粗体、红字样式保留）
  await page.evaluate(() => navigator.clipboard.writeText("（已阅）"))
  await ta.click({ button: "right", position: { x: 5, y: 5 } })
  await page.keyboard.press("End") // 右键会把光标移到点的位置，移回段末
  await page.getByTestId("em-paste").click()
  await page.waitForFunction(() => document.querySelector('[data-testid="para-editor"]').innerText.includes("（已阅）"))
  check(true, "编辑框右键粘贴")
  await act(() => ta.press("Control+Enter"), /已修改/)
  check(true, "Ctrl+Enter 应用")

  console.log("== 选中部分文字改格式、删除整段、新增文本块")
  const countRed = () =>
    page.evaluate(() => {
      const c = document.querySelector('[data-page="0"] canvas')
      const d = c.getContext("2d").getImageData(0, 0, c.width, c.height).data
      let n = 0
      for (let i = 0; i < d.length; i += 4) if (d[i] > 180 && d[i + 1] < 70 && d[i + 2] < 70) n++
      return n
    })
  await page.waitForTimeout(800) // 等页面重新画完
  const red0 = await countRed()
  await page.locator('[data-page="0"] .para[aria-label*="根据第三方测试报告"]').click()
  await ta.waitFor()
  await ta.press("End")
  for (let k = 0; k < 6; k++) await ta.press("Shift+ArrowLeft")
  await page.getByTestId("fmt-color").fill("#e00000")
  await page.getByTestId("fmt-bold").click()
  await act(() => page.getByTestId("para-apply").click(), /已修改/)
  await page.waitForTimeout(500)
  const red1 = await countRed()
  check(red1 - red0 > 150, `选中的几个字改成红色加粗（红色像素 ${red0} → ${red1}）`)
  const paras0 = await page.locator('[data-page="0"] .para').count()
  await page.locator('[data-page="0"] .para[aria-label="编辑段落：办公室"]').click()
  await act(() => page.getByTestId("para-delete").click(), /已删除这段/)
  await page.waitForFunction((n) => document.querySelectorAll('[data-page="0"] .para').length === n - 1, paras0)
  check(true, "删除整段")
  await page.getByTestId("tool-add").click()
  await page.getByTestId("viewer").evaluate((v) => (v.scrollTop = v.scrollHeight))
  await page.waitForTimeout(200)
  const pb = await page.locator('[data-page="0"] canvas').boundingBox()
  await page.mouse.click(pb.x + pb.width * 0.15, pb.y + pb.height * 0.8)
  await ta.waitFor()
  await page.keyboard.type("这是新加的一行文字")
  await page.getByTestId("fmt-size").fill("16")
  await page.getByTestId("fmt-size").press("Enter")
  await act(() => page.getByTestId("para-apply").click(), /已添加文字/)
  await page.getByTestId("tool-edit").click()
  await page.waitForSelector('[data-page="0"] .para[aria-label*="这是新加的一行文字"]')
  check(true, "在空白处添加文字，之后可以再编辑")
  await page.screenshot({ path: path.join(OUT, "2b-格式与新增.png") })

  console.log("== 撤销 / 重做")
  await page.locator("body").click({ position: { x: 5, y: 5 } }) // 焦点离开编辑区
  let undone = 0
  while (!(await page.getByTestId("undo").isDisabled())) {
    await act(() => page.keyboard.press("Control+z"), /已撤销/)
    undone++
  }
  check(undone === 5, `撤销 ${undone} 步后回到原文`)
  let redone = 0
  while (!(await page.getByTestId("redo").isDisabled())) {
    await act(() => page.keyboard.press("Control+y"), /已重做/)
    redone++
  }
  check(redone === undone, `重做 ${redone} 步后恢复全部修改`)

  console.log("== 保存（覆盖 + 自动备份）")
  const before = fs.readFileSync(work)
  t = Date.now()
  await act(() => page.keyboard.press("Control+s"), /已保存/)
  const msg = await status()
  check(true, `保存 ${Date.now() - t} ms：${msg}`)
  const after = fs.readFileSync(work)
  check(!before.equals(after), "原文件已被覆盖")
  const backup = msg.match(/备份到 (.+)$/)?.[1]
  check(!!backup && fs.readFileSync(backup).equals(before), "备份文件与原文件一致")
  check(!(await page.title()).startsWith("●"), "保存后未保存标记消失")
  check(await page.getByTestId("undo").isDisabled(), "保存后撤销记录清空（撤销按钮变灰）")
  await page.getByTestId("save").isDisabled()
  // 再次修改并保存：本次运行中不应重复备份
  await page.locator('[data-page="0"] .para[aria-label*="这是新加的一行文字"]').click()
  await ta.waitFor()
  await ta.press("End")
  await page.keyboard.type("（第二次修改）")
  await act(() => ta.press("Control+Enter"), /已修改/)
  await act(() => page.keyboard.press("Control+s"), /已保存/)
  check(!(await status()).includes("备份"), "同一文件第二次保存不重复备份")

  console.log("== 阅读：搜索、选取复制")
  await page.getByTestId("tool-select").click()
  await page.keyboard.press("Control+f")
  await page.getByTestId("search-input").fill("文档")
  await page.getByTestId("search-input").press("Enter")
  await page.waitForFunction(() => /\d+ \/ \d+$/.test(document.querySelector('[data-testid="search-info"]').innerText))
  check(true, `搜索「文档」：${await page.getByTestId("search-info").innerText()}`)
  check((await page.locator(".hit").count()) > 0, "搜索结果已高亮")
  await page.getByTestId("search-input").press("Enter")
  check((await page.getByTestId("search-info").innerText()).startsWith("2 /"), "回车跳到下一个结果")
  await page.getByTestId("search-input").press("Escape")
  const box = await page.locator('[data-page="0"] canvas').boundingBox()
  await page.mouse.move(box.x + box.width * 0.2, box.y + box.height * 0.135)
  await page.mouse.down()
  await page.mouse.move(box.x + box.width * 0.6, box.y + box.height * 0.16, { steps: 5 })
  await page.mouse.up()
  await page.getByTestId("copy-btn").waitFor()
  check((await page.locator(".sel").count()) > 0, "拖动选取文字")
  await act(() => page.keyboard.press("Control+c"), /已复制/)
  const clip = await page.evaluate(() => navigator.clipboard.readText())
  check(clip.length > 5, `复制到剪贴板：${clip.slice(0, 20)}…`)
  {
    // 右键菜单：页面上选中了文字时「复制」
    await page.evaluate(() => navigator.clipboard.writeText(""))
    await page.mouse.click(box.x + box.width * 0.4, box.y + box.height * 0.15, { button: "right" })
    await page.getByTestId("em-copy-page").waitFor()
    check((await page.getByTestId("em-cut").count()) === 0, "页面上右键：只有「复制」")
    await act(() => page.getByTestId("em-copy-page").click(), /已复制/)
    check((await page.evaluate(() => navigator.clipboard.readText())) === clip && (await page.locator(".sel").count()) > 0, "右键复制：和 Ctrl+C 复制的一样，选区还在")
    // 输入框：全选、复制、剪切、粘贴
    await page.keyboard.press("Control+f")
    const si = page.getByTestId("search-input")
    await si.fill("关于开展")
    await si.click({ button: "right" })
    check(await page.getByTestId("em-copy").isDisabled(), "输入框右键：没选中文字时「剪切」「复制」不能点")
    await page.getByTestId("em-all").click()
    await si.click({ button: "right" })
    await page.getByTestId("em-copy").click()
    check((await page.evaluate(() => navigator.clipboard.readText())) === "关于开展", "全选后复制")
    await si.click({ button: "right" })
    await page.getByTestId("em-cut").click()
    check((await si.inputValue()) === "" && (await page.evaluate(() => navigator.clipboard.readText())) === "关于开展", "剪切：输入框清空，内容进剪贴板")
    await page.evaluate(() => navigator.clipboard.writeText("文档"))
    await si.click({ button: "right" })
    await page.getByTestId("em-paste").click()
    await page.waitForFunction(() => document.querySelector('[data-testid="search-input"]').value === "文档")
    check(true, "粘贴到输入框")
    await si.click({ button: "right" })
    await page.keyboard.press("Escape")
    check((await page.getByTestId("edit-menu").count()) === 0 && (await si.isVisible()), "Esc 只关菜单，不关搜索栏")
    await si.press("Escape")
  }

  console.log("== 多标签与关闭提醒")
  await page.goto(`${BASE}/?open=${encodeURIComponent(work)}&open=${encodeURIComponent(path.join(ROOT, "testdata/samples/02-表格.pdf"))}`)
  await page.waitForFunction(() => document.querySelectorAll('[data-testid="tab"]').length === 2)
  check(true, "同时打开两个文件")
  await page.waitForSelector('[data-page="0"] canvas[data-rendered]')
  await page.getByTestId("tool-edit").click()
  await page.waitForSelector('[data-page="0"] .para')
  await page.locator('[data-page="0"] .para[aria-label*="笔记本电脑"]').click()
  await ta.waitFor()
  await ta.fill("笔记本")
  await act(() => ta.press("Enter"), /已修改/)
  check((await page.locator('[data-testid="tab"]').nth(1).innerText()).includes("●"), "修改后标签显示未保存标记")
  await page.locator('[data-testid="tab"]').first().click()
  await page.waitForSelector('[data-page="0"] canvas[data-rendered]')
  check((await page.title()).includes("通知"), "切换标签")
  await page.locator('[data-testid="tab"]').nth(1).locator(".x").click()
  await page.getByTestId("close-dialog").waitFor()
  check(true, "关闭未保存的标签时弹出提醒")
  await page.getByTestId("close-cancel").click()
  check((await page.locator('[data-testid="tab"]').count()) === 2, "取消后标签还在")
  await page.locator('[data-testid="tab"]').nth(1).locator(".x").click()
  await page.getByTestId("close-discard").click()
  await page.waitForFunction(() => document.querySelectorAll('[data-testid="tab"]').length === 1)
  check(true, "选择不保存后关闭标签")
  await page.getByTestId("tool-select").click()

  console.log("== 设置")
  await page.getByTestId("settings-btn").click()
  await page.getByTestId("set-backup").fill("7")
  await page.getByTestId("set-zoom").selectOption("1.5")
  await act(() => page.getByTestId("set-save").click(), /设置已保存/)
  const saved = await (await fetch(`${BASE}/api/settings`)).json()
  check(saved.backupDays === 7 && saved.defaultZoom === "1.5", "设置已写入 settings.json")
  await fetch(`${BASE}/api/settings`, { method: "POST", body: JSON.stringify({ ...saved, backupDays: 30, defaultZoom: "fit-width" }) })

}

if (part("图片编辑")) {
  await page.goto(`${BASE}/?open=${encodeURIComponent(path.join(ROOT, "testdata/samples/09-图片.pdf"))}`)
  await page.waitForSelector('[data-page="0"] canvas[data-rendered]')
  await page.getByTestId("tool-image").click()
  await page.waitForFunction(() => document.querySelectorAll("[data-image]").length === 2)
  check(true, "识别到 2 张图片")
  const img0 = page.locator('[data-image="0"]')
  const b0 = await img0.boundingBox()
  await page.mouse.move(b0.x + b0.width / 2, b0.y + b0.height / 2)
  await page.mouse.down()
  await page.mouse.move(b0.x + b0.width / 2 + 60, b0.y + b0.height / 2 + 120, { steps: 6 })
  await act(() => page.mouse.up(), /已移动图片/)
  await page.waitForSelector('[data-image="1"]')
  // 移动后的图片重新编号：按位置找到它
  const moved = await page.evaluate(() => [...document.querySelectorAll("[data-image]")].map((e) => e.getBoundingClientRect().top))
  check(Math.max(...moved) - b0.y > 100, "拖动移动图片")
  await page.locator("[data-image]").last().click()
  const h = page.getByTestId("img-handle-se")
  const hb = await h.boundingBox()
  const before = await page.locator("[data-image]").last().boundingBox()
  await page.mouse.move(hb.x + 3, hb.y + 3)
  await page.mouse.down()
  await page.mouse.move(hb.x - 80, hb.y - 80, { steps: 6 })
  await act(() => page.mouse.up(), /已移动图片/)
  await page.waitForTimeout(300)
  const sizes = await page.evaluate(() => [...document.querySelectorAll("[data-image]")].map((e) => Math.round(e.getBoundingClientRect().width)))
  check(sizes.some((w) => w < before.width - 40), `拖右下角缩小图片（宽 ${Math.round(before.width)} → ${sizes.join("/")}）`)
  // 导出、替换在开发模式下用输入框给路径
  const exportPath = path.join(OUT, "导出的图片.png")
  const replacePath = path.join(ROOT, "build/appicon.png")
  page.on("dialog", (d) => d.accept(d.message().includes("导出") ? exportPath : replacePath))
  await page.locator("[data-image]").first().click()
  await act(() => page.getByTestId("img-export").click(), /已导出图片/)
  check(fs.existsSync(exportPath) && fs.readFileSync(exportPath).subarray(1, 4).toString() === "PNG", "导出为 PNG 文件")
  await page.locator("[data-image]").first().click()
  await act(() => page.getByTestId("img-replace").click(), /已替换图片/)
  check(true, "替换图片")
  await page.locator("[data-image]").first().click()
  await act(() => page.keyboard.press("Delete"), /已删除图片/)
  await page.waitForFunction(() => document.querySelectorAll("[data-image]").length === 1)
  check(true, "选中后按 Delete 删除图片")
  await page.waitForTimeout(800)
  await page.screenshot({ path: path.join(OUT, "7-图片编辑.png") })
  while (!(await page.getByTestId("undo").isDisabled())) await act(() => page.keyboard.press("Control+z"), /已撤销/)
  await page.waitForFunction(() => document.querySelectorAll("[data-image]").length === 2)
  check(true, "全部撤销后图片恢复原样")
  page.removeAllListeners("dialog")
  await page.getByTestId("tool-select").click()
}

if (part("红章（正文图片、图章批注、电子签章、屏幕批注）")) {
  await page.goto(`${BASE}/?open=${encodeURIComponent(path.join(ROOT, "testdata/samples/10-红章.pdf"))}`)
  await page.waitForSelector('[data-page="0"] canvas[data-rendered]')
  await page.getByTestId("tool-image").click()
  await page.waitForFunction(() => document.querySelectorAll("[data-image]").length === 4)
  const kinds = await page.evaluate(() => [...document.querySelectorAll("[data-image]")].map((e) => e.dataset.kind).sort().join(","))
  check(kinds === "annot,annot,content,widget", `识别出四个红章：${kinds}`)
  const box = (sel) => page.locator(sel).boundingBox()
  // 拖右边中间的点：只改宽度
  await page.locator('[data-kind="content"]').click()
  const c0 = await box('[data-kind="content"]')
  const e = await page.getByTestId("img-handle-e").boundingBox()
  await page.mouse.move(e.x + 5, e.y + 5)
  await page.mouse.down()
  await page.mouse.move(e.x + 85, e.y + 5, { steps: 5 })
  await act(() => page.mouse.up(), /已移动图片/)
  await page.waitForTimeout(300)
  const c1 = await box('[data-kind="content"]')
  check(c1.width > c0.width + 50 && Math.abs(c1.height - c0.height) < 3, `拖右边只改宽度（${Math.round(c0.width)}×${Math.round(c0.height)} → ${Math.round(c1.width)}×${Math.round(c1.height)}）`)
  // 按住 Shift 拖角：自由缩放（宽高比改变）
  await page.locator('[data-kind="annot"] >> nth=0').click()
  const a0 = await box('[data-kind="annot"] >> nth=0')
  const se = await page.getByTestId("img-handle-se").boundingBox()
  await page.keyboard.down("Shift")
  await page.mouse.move(se.x + 5, se.y + 5)
  await page.mouse.down()
  await page.mouse.move(se.x + 90, se.y + 5, { steps: 5 })
  await act(() => page.mouse.up(), /已移动图片/)
  await page.keyboard.up("Shift")
  await page.waitForTimeout(300)
  const a1 = await box('[data-kind="annot"] >> nth=0')
  check(a1.width / a1.height > (a0.width / a0.height) * 1.3, `按住 Shift 拖角自由缩放（宽高比 ${(a0.width / a0.height).toFixed(2)} → ${(a1.width / a1.height).toFixed(2)}）`)
  // 屏幕批注（mupdf 不提供 getRect）：拖动移动
  const scr = '[data-kind="annot"] >> nth=1'
  await page.locator(scr).click()
  const s0 = await box(scr)
  await page.mouse.move(s0.x + s0.width / 2, s0.y + s0.height / 2)
  await page.mouse.down()
  await page.mouse.move(s0.x + s0.width / 2 + 60, s0.y + s0.height / 2 + 40, { steps: 5 })
  await act(() => page.mouse.up(), /已移动图片|移动没有生效|Rect/)
  await page.waitForTimeout(300)
  const s1 = await box(scr)
  check(Math.abs(s1.x - s0.x - 60) < 4 && Math.abs(s1.y - s0.y - 40) < 4, `屏幕批注可以移动（${Math.round(s0.x)},${Math.round(s0.y)} → ${Math.round(s1.x)},${Math.round(s1.y)}）`)
  // 删除图章批注：原位置不留副本
  await page.locator('[data-kind="annot"] >> nth=0').click()
  await act(() => page.getByTestId("img-delete").click(), /已删除图片/)
  await page.waitForFunction(() => document.querySelectorAll("[data-image]").length === 3)
  check(true, "删除图章批注，不留副本")
  // 删除电子签章：先提醒
  await page.locator('[data-kind="widget"]').click()
  await page.getByTestId("img-delete").click()
  await page.getByTestId("sig-dialog").waitFor()
  await page.getByTestId("sig-cancel").click()
  check((await page.locator("[data-image]").count()) === 3, "电子签章：取消后不删除")
  await page.locator('[data-kind="widget"]').click()
  await page.getByTestId("img-delete").click()
  await act(() => page.getByTestId("sig-confirm").click(), /已删除图片/)
  await page.waitForFunction(() => document.querySelectorAll("[data-image]").length === 2)
  check(true, "电子签章：确认后删除")
  await page.waitForTimeout(800)
  await page.screenshot({ path: path.join(OUT, "9-红章.png") })
  await page.getByTestId("tool-select").click()
}

if (part("涂黑")) {
  await page.goto(`${BASE}/?open=${encodeURIComponent(path.join(ROOT, "testdata/samples/02-表格.pdf"))}`)
  await page.waitForSelector('[data-page="0"] canvas[data-rendered]')
  await page.getByTestId("tool-redact").click()
  await page.getByTestId("redact-word").fill("笔记本电脑")
  await act(() => page.getByTestId("redact-mark").click(), /已标记/)
  check((await page.getByTestId("redact-count").innerText()).includes("1"), "按关键词标记 1 处")
  const cb = await page.locator('[data-page="0"] canvas').boundingBox()
  const drag = async () => {
    await page.mouse.move(cb.x + cb.width * 0.7, cb.y + cb.height * 0.17)
    await page.mouse.down()
    await page.mouse.move(cb.x + cb.width * 0.85, cb.y + cb.height * 0.19, { steps: 4 })
    await page.mouse.up()
  }
  await drag()
  check((await page.getByTestId("redact-count").innerText()).includes("2"), "框选标记一处区域")
  await page.locator("[data-mark]").last().click()
  check((await page.getByTestId("redact-count").innerText()).includes("1"), "点标记可以取消")
  await drag()
  await page.getByTestId("redact-apply").click()
  await page.getByTestId("redact-dialog").waitFor()
  await act(() => page.getByTestId("redact-confirm").click(), /已涂黑 2 处/)
  check((await page.locator("[data-mark]").count()) === 0, "涂黑后标记清空")
  await page.waitForTimeout(800) // 等主画面重画完
  await page.screenshot({ path: path.join(OUT, "8-涂黑.png") })
  await page.keyboard.press("Control+f")
  await page.getByTestId("search-input").fill("笔记本电脑")
  await page.getByTestId("search-input").press("Enter")
  await page.waitForFunction(() => document.querySelector('[data-testid="search-info"]').innerText.includes("没有找到"))
  check(true, "涂黑的文字已从页面中删除（搜不到）")
  await page.getByTestId("search-input").press("Escape")
  await act(() => page.keyboard.press("Control+z"), /已撤销/)
  await page.keyboard.press("Control+f")
  await page.getByTestId("search-input").fill("笔记本")
  await page.getByTestId("search-input").press("Enter")
  await page.waitForFunction(() => /\d+ \/ \d+$/.test(document.querySelector('[data-testid="search-info"]').innerText))
  check(true, "撤销后文字恢复")
  await page.getByTestId("search-input").press("Escape")
  await page.getByTestId("tool-select").click()
}

if (part("打印预览（浏览器打印）")) {
  const mixed = path.join(ROOT, "testdata/samples/08-横向纵向混排.pdf")
  await page.goto(`${BASE}/?open=${encodeURIComponent(mixed)}`)
  await page.waitForSelector('[data-page="0"] canvas[data-rendered]')
  // headless 下 window.print() 什么也不做；记下调用，再用 page.pdf() 走同一套打印排版生成 PDF 检查
  await page.evaluate(() => {
    window.__printed = 0
    window.print = () => {
      window.__printed++
    }
  })
  await page.keyboard.press("Control+p")
  await page.getByTestId("print-dialog").waitFor()
  await page.getByTestId("print-go").click()
  await page.waitForFunction(() => window.__printed === 1)
  check((await page.locator("#print-root .print-page").count()) === 2, "准备好 2 页打印内容")
  const pdf = await page.pdf({ preferCSSPageSize: true, printBackground: true })
  const mupdf = await import("mupdf")
  const out = mupdf.Document.openDocument(pdf, "application/pdf")
  const sizes = [0, 1].map((i) => out.loadPage(i).getBounds().map((v) => Math.round(v)))
  check(out.countPages() === 2, `打印结果 ${out.countPages()} 页`)
  check(sizes[0][2] === 842 && sizes[0][3] === 595 && sizes[1][2] === 595 && sizes[1][3] === 842, `每页按自己的尺寸：${JSON.stringify(sizes.map((b) => b.slice(2)))}`)
  // 横向页的红色边框应该打印出来（检查页面中间偏左的边框位置有红色像素）
  const pix = out.loadPage(0).toPixmap(mupdf.Matrix.scale(0.5, 0.5), mupdf.ColorSpace.DeviceRGB, false)
  const px = pix.getPixels()
  let red = 0
  for (let i = 0; i < px.length; i += 3) if (px[i] > 150 && px[i + 1] < 80 && px[i + 2] < 80) red++
  check(red > 500, `打印内容完整（红色边框像素 ${red}）`)
  fs.writeFileSync(path.join(OUT, "6-打印结果.pdf"), pdf)
  await page.evaluate(() => window.dispatchEvent(new Event("afterprint")))
  check((await page.locator("#print-root").count()) === 0, "打印结束后清理打印内容")
  // 指定页码
  await page.keyboard.press("Control+p")
  await page.getByTestId("print-range").fill("2")
  await page.getByTestId("print-go").click()
  await page.waitForFunction(() => window.__printed === 2)
  check((await page.locator("#print-root .print-page").count()) === 1, "指定页码「2」只打印 1 页")
  await page.evaluate(() => window.dispatchEvent(new Event("afterprint")))
  await page.keyboard.press("Control+p")
  await page.getByTestId("print-range").fill("3-1")
  await page.getByTestId("print-go").click()
  check((await page.locator(".err").innerText()).includes("页码范围"), "页码范围写错时提示")
  await page.keyboard.press("Escape")
  await page.locator('[data-testid="print-dialog"] button.ghost').click()
}

if (part("最近打开、加密、大文件、放不下的选择框")) {
  console.log("== 最近打开：删除与清空")
  await page.goto(`${BASE}/`)
  await page.waitForSelector(".recent .ritem")
  const n0 = await page.locator(".recent .ritem").count()
  check(n0 >= 3, `首页列出 ${n0} 个最近文件`)
  await page.locator(".recent .ritem").first().hover()
  await page.locator(".recent .ritem .rx").first().click()
  await page.waitForFunction((n) => document.querySelectorAll(".recent .ritem").length === n - 1, n0)
  check(true, "删除一项")
  await page.getByTestId("recent-btn").click()
  await page.getByTestId("recent-clear").click()
  await page.waitForFunction(() => !document.querySelector(".recent"))
  check((await (await fetch(`${BASE}/api/recent`)).json()).length === 0, "清除最近打开")

  console.log("== 加密文件")
  await page.goto(`${BASE}/?open=${encodeURIComponent(path.join(ROOT, "testdata/samples/06-加密-密码1234.pdf"))}`)
  await page.getByTestId("password").fill("0000")
  await page.keyboard.press("Enter")
  await page.waitForSelector("text=密码不正确")
  check(true, "错误密码有提示")
  await page.getByTestId("password").fill("1234")
  await page.keyboard.press("Enter")
  await page.waitForSelector('[data-page="0"] canvas[data-rendered]')
  check(true, "输入正确密码后打开")

  console.log("== 大文件（600 页）")
  let t = Date.now()
  await page.goto(`${BASE}/?open=${encodeURIComponent(path.join(ROOT, "testdata/samples/07-大文件-600页.pdf"))}`)
  await page.waitForSelector('[data-page="0"] canvas[data-rendered]', { timeout: 60000 })
  check(true, `打开并显示第 1 页 ${Date.now() - t} ms：${await status()}`)
  const rendered = await page.locator("canvas[data-rendered]").count()
  check(rendered < 20, `只渲染了可见附近的 ${rendered} 页（按需渲染）`)
  t = Date.now()
  await page.locator('[data-page="599"]').scrollIntoViewIfNeeded()
  await page.waitForSelector('[data-page="599"] canvas[data-rendered]', { timeout: 30000 })
  check(true, `跳到第 600 页并渲染 ${Date.now() - t} ms`)
  await page.waitForFunction(() => !document.querySelector('[data-page="0"] canvas[data-rendered]'))
  check(true, "离得远的页面释放了图像（第 1 页）")
  console.log("== 书签、缩略图、跳页、旋转、单页")
  await page.getByTestId("side-outline").click()
  await page.waitForSelector("[data-outline]")
  check((await page.locator("[data-outline]").count()) === 36, `书签共 ${await page.locator("[data-outline]").count()} 项`)
  await page.locator("[data-outline]", { hasText: "第 3 章" }).click()
  await page.waitForFunction(() => document.querySelector('[data-testid="page-input"]').value === "201")
  check(true, "点书签跳到第 201 页")
  await page.getByTestId("side-thumbs").click()
  await page.waitForSelector('[data-thumb="200"]')
  await page.locator('[data-thumb="201"]').click()
  await page.waitForFunction(() => document.querySelector('[data-testid="page-input"]').value === "202")
  check(true, "点缩略图跳到第 202 页")
  await page.getByTestId("page-input").fill("450")
  await page.getByTestId("page-input").press("Enter")
  await page.waitForSelector('[data-page="449"] canvas[data-rendered]')
  check((await page.getByTestId("page-input").inputValue()) === "450", "输入页码跳到第 450 页")
  await viewItem("rotate-btn")
  check((await page.getByTestId("rotate-btn").innerText()).includes("当前 90°"), "旋转视图 90°")
  await viewItem("rotate-btn")
  await viewItem("rotate-btn")
  await viewItem("rotate-btn")
  await viewItem("single-btn")
  await page.keyboard.press("Escape")
  await page.locator(".menu-bg").click()
  check((await page.locator(".page-wrap").count()) === 1, "单页模式只显示一页")
  const before451 = Number(await page.getByTestId("page-input").inputValue())
  await page.keyboard.press("PageDown")
  await page.waitForFunction((n) => document.querySelector('[data-testid="page-input"]').value === String(n + 1), before451)
  check(true, "单页模式 PageDown 翻到下一页")
  await viewItem("single-btn")
  await page.locator(".menu-bg").click()
  await page.getByTestId("zoom").selectOption("fit-page")
  await page.waitForTimeout(300)
  const pageBox = await page.locator('[data-page="450"]').boundingBox()
  check(pageBox.height < 900, `适合页面：整页高度 ${Math.round(pageBox.height)}px`)

  await page.getByTestId("tool-edit").click()
  await page.locator('[data-page="599"]').scrollIntoViewIfNeeded()
  await page.waitForSelector('[data-page="599"] canvas[data-rendered]', { timeout: 30000 })
  t = Date.now()
  await page.locator('[data-page="599"] .para').first().click()
  await ta.waitFor()
  await ta.fill((await ta.innerText()) + "（已修改）")
  await act(() => ta.press("Control+Enter"), /已修改/)
  check(true, `第 600 页段落编辑 ${Date.now() - t} ms`)
  await page.screenshot({ path: path.join(OUT, "4-大文件.png") })

  console.log("== 本页放不下时的选择框")
  await page.locator('[data-page="1"]').scrollIntoViewIfNeeded()
  await page.waitForSelector('[data-page="1"] .para')
  await page.locator('[data-page="1"] .para').last().click()
  await ta.waitFor()
  const long = (await ta.innerText()) + "这是为了测试页面放不下而加入的很长一段文字。".repeat(40)
  await ta.fill(long)
  await page.getByTestId("para-apply").click()
  await page.getByTestId("fit-dialog").waitFor()
  check(true, "加很多字后弹出选择框")
  check(await page.getByTestId("fit-compress").isDisabled(), "差得太多时不提供压缩")
  await page.screenshot({ path: path.join(OUT, "5-放不下.png") })
  await page.getByTestId("fit-back").click()
  check((await ta.innerText()).replace(/\s/g, "") === long.replace(/\s/g, ""), "返回修改后编辑框内容还在")
  await page.getByTestId("para-apply").click()
  await page.getByTestId("fit-dialog").waitFor()
  await act(() => page.getByTestId("fit-force").click(), /已修改/)
  check((await page.getByTestId("warn").innerText()).includes("重叠"), "仍然修改后提示重叠")

}

if (part("页面操作（缩略图面板）")) {
  await page.goto(`${BASE}/?open=${encodeURIComponent(path.join(ROOT, "testdata/samples/07-大文件-600页.pdf"))}`)
  await page.waitForSelector('[data-page="0"] canvas[data-rendered]')
  await page.getByTestId("side-thumbs").click()
  const thumbs = () => page.locator("[data-thumb]").count()
  check((await thumbs()) === 600, "缩略图 600 页")
  // Ctrl 多选后删除，撤销恢复
  await page.locator('[data-thumb="1"]').click()
  await page.locator('[data-thumb="2"]').click({ modifiers: ["Control"] })
  check((await page.getByTestId("pg-sel").innerText()).includes("已选 2 页"), "Ctrl 多选 2 页")
  await act(() => page.getByTestId("pg-delete").click(), /已删除第 2-3 页/)
  check((await thumbs()) === 598, "删除后剩 598 页")
  await act(() => page.keyboard.press("Control+z"), /已撤销/)
  await page.waitForFunction(() => document.querySelectorAll("[data-thumb]").length === 600)
  check(true, "撤销后恢复 600 页")
  // Shift 连选后按 Delete 键删除
  await page.locator('[data-thumb="4"]').click()
  await page.locator('[data-thumb="6"]').click({ modifiers: ["Shift"] })
  await act(() => page.keyboard.press("Delete"), /已删除第 5-7 页/)
  check((await thumbs()) === 597, "Shift 连选 3 页后按 Delete 删除")
  await act(() => page.keyboard.press("Control+z"), /已撤销/)
  // 旋转第 1 页：页面变成横向
  await page.locator('[data-thumb="0"]').click()
  const w0 = await page.locator('[data-page="0"]').boundingBox()
  await act(() => page.getByTestId("pg-rotr").click(), /已旋转第 1 页/)
  await page.waitForTimeout(300)
  const w1 = await page.locator('[data-page="0"]').boundingBox()
  check(w0.height > w0.width && w1.width > w1.height, `旋转后第 1 页变为横向（${Math.round(w1.width)}×${Math.round(w1.height)}）`)
  await act(() => page.keyboard.press("Control+z"), /已撤销/)
  // 拖动第 3 页到第 1 页前面
  await page.locator('[data-thumb="0"]').scrollIntoViewIfNeeded()
  const src = await page.locator('[data-thumb="2"]').boundingBox()
  const dst = await page.locator('[data-thumb="0"]').boundingBox()
  await act(async () => {
    await page.mouse.move(src.x + src.width / 2, src.y + src.height / 2)
    await page.mouse.down()
    await page.mouse.move(dst.x + dst.width / 2, dst.y + 10, { steps: 8 })
    await page.mouse.up()
  }, /已移动第 3 页/)
  check((await page.getByTestId("pg-sel").innerText()).includes("第 1 页"), "拖动排序：第 3 页移到最前，并选中它")
  await act(() => page.keyboard.press("Control+z"), /已撤销/)
  // 右键菜单插入空白页
  await page.locator('[data-thumb="0"]').click({ button: "right" })
  await page.getByTestId("pg-menu").waitFor()
  await act(() => page.getByTestId("pg-menu").getByText("在后面插入空白页").click(), /插入空白页/)
  check((await thumbs()) === 601, "右键菜单插入空白页")
  // 插入图片页（开发模式下用输入框给路径）
  const imgPath = path.join(OUT, "插入用图片.png")
  await page.screenshot({ path: imgPath, clip: { x: 0, y: 0, width: 400, height: 600 } })
  page.on("dialog", (d) => d.accept(d.message().includes("提取") ? path.join(OUT, "提取.pdf") : imgPath))
  await page.getByTestId("pg-insert").click()
  await act(() => page.getByTestId("pg-ins-image").click(), /已插入 1 张图片页/)
  check((await thumbs()) === 602, "插入图片页")
  // 提取选中的页为新文件
  await page.locator('[data-thumb="0"]').click()
  await page.locator('[data-thumb="2"]').click({ modifiers: ["Control"] })
  await act(() => page.getByTestId("pg-extract").click(), /已把第 1、3 页提取到/)
  const mupdf = await import("mupdf")
  const x = new mupdf.PDFDocument(fs.readFileSync(path.join(OUT, "提取.pdf")))
  check(x.countPages() === 2, `提取出的文件有 ${x.countPages()} 页（第 1 页和插入的图片页）`)
  page.removeAllListeners("dialog")
  await page.screenshot({ path: path.join(OUT, "10-页面操作.png") })
}

if (part("书签编辑")) {
  await page.goto(`${BASE}/?open=${encodeURIComponent(path.join(ROOT, "testdata/samples/07-大文件-600页.pdf"))}`)
  await page.waitForSelector('[data-page="0"] canvas[data-rendered]')
  await page.getByTestId("side-outline").click()
  await page.waitForSelector("[data-outline]")
  const n0 = await page.locator("[data-outline]").count()
  const titleAt = (i) => page.locator(`[data-outline="${i}"]`).innerText()
  // 选中第一个书签，按 F2 改名
  await page.locator('[data-outline="0"]').click()
  await page.keyboard.press("F2")
  await page.getByTestId("ol-input").fill("改过名的第一章")
  await act(() => page.getByTestId("ol-input").press("Enter"), /已改名/)
  check((await titleAt(0)) === "改过名的第一章", "F2 改名")
  // 新增：出现在选中书签（连同子书签）之后，直接进入改名
  await act(() => page.getByTestId("ol-add").click(), /已新增书签/)
  await page.getByTestId("ol-input").fill("测试书签")
  await act(() => page.getByTestId("ol-input").press("Enter"), /已改名/)
  const titles = await page.locator("[data-outline]").allInnerTexts()
  const k = titles.indexOf("测试书签")
  check(k > 0 && titles.length === n0 + 1 && titles[k + 1].startsWith("第 2 章"), `新增书签排在第一章的子书签之后（第 ${k + 1} 个）`)
  // 降级为第一章的子书签
  await act(() => page.getByTestId("ol-indent").click(), /已降级/)
  const pad = async (i) => parseFloat(await page.locator(`[data-outline="${i}"]`).locator("..").evaluate((e) => e.style.paddingLeft))
  check((await pad(k)) > (await pad(0)), "降级后缩进")
  // 上移
  await act(() => page.getByTestId("ol-up").click(), /已上移/)
  check((await titleAt(k - 1)) === "测试书签", "上移一位")
  // 删除第 2 章（连同子书签）
  const c2 = (await page.locator("[data-outline]").allInnerTexts()).findIndex((t) => t.startsWith("第 2 章"))
  await page.locator(`[data-outline="${c2}"]`).click()
  await act(() => page.keyboard.press("Delete"), /已删除书签"第 2 章/)
  check(!(await page.locator("[data-outline]").allInnerTexts()).some((t) => t.startsWith("第 2 章")), "Delete 键删除第 2 章及其子书签")
  // 全部撤销
  while (!(await page.getByTestId("undo").isDisabled())) await act(() => page.keyboard.press("Control+z"), /已撤销/)
  await page.waitForFunction((n) => document.querySelectorAll("[data-outline]").length === n, n0)
  check((await titleAt(0)) !== "改过名的第一章", "全部撤销后书签恢复原样")
  await page.screenshot({ path: path.join(OUT, "11-书签编辑.png") })
}

if (part("裁剪页面")) {
  await page.goto(`${BASE}/?open=${encodeURIComponent(path.join(ROOT, "testdata/samples/08-横向纵向混排.pdf"))}`)
  await page.waitForSelector('[data-page="0"] canvas[data-rendered]')
  await page.getByTestId("tool-crop").click()
  const p0 = await page.locator('[data-page="0"]').boundingBox()
  const p1 = await page.locator('[data-page="1"]').boundingBox()
  // 在第 1 页上拖出保留区域：四周各留出页面宽度的 10%
  const m = p0.width * 0.1
  await page.mouse.move(p0.x + m, p0.y + m)
  await page.mouse.down()
  await page.mouse.move(p0.x + p0.width - m, p0.y + p0.height - m, { steps: 6 })
  await page.mouse.up()
  await page.getByTestId("crop-box").waitFor()
  check((await page.getByTestId("crop-bar").innerText()).includes("保留"), "拖出裁剪框后显示保留区域的大小")
  await act(() => page.getByTestId("crop-apply").click(), /已裁剪第 1 页/)
  await page.waitForTimeout(300)
  const q0 = await page.locator('[data-page="0"]').boundingBox()
  const q1 = await page.locator('[data-page="1"]').boundingBox()
  // "适合宽度"会把裁小的页面放大，所以比较宽高比
  const ratio = (b) => b.height / b.width
  const want = (p0.height - 2 * m) / (p0.width - 2 * m)
  check(Math.abs(ratio(q0) - want) < 0.02 && Math.abs(ratio(q1) - ratio(p1)) < 0.01, `只裁第 1 页：宽高比 ${ratio(p0).toFixed(3)} → ${ratio(q0).toFixed(3)}（应为 ${want.toFixed(3)}），第 2 页不变`)
  // 全部页面恢复原始大小
  await page.getByTestId("crop-scope").selectOption("all")
  await act(() => page.getByTestId("crop-reset").click(), /已把全部页面恢复为原始大小/)
  await page.waitForTimeout(300)
  const r0 = await page.locator('[data-page="0"]').boundingBox()
  check(Math.abs(ratio(r0) - ratio(p0)) < 0.01, "恢复原始大小")
  await act(() => page.keyboard.press("Control+z"), /已撤销/)
  await page.waitForTimeout(300)
  const u0 = await page.locator('[data-page="0"]').boundingBox()
  check(Math.abs(ratio(u0) - ratio(q0)) < 0.01, "撤销恢复操作，回到裁剪后的大小")
  await page.screenshot({ path: path.join(OUT, "12-裁剪.png") })
  await page.getByTestId("tool-select").click()
}

if (part("工具箱：合并、拆分")) {
  const S = (n) => path.join(ROOT, "testdata/samples", n)
  const TB = path.join(OUT, "toolbox")
  fs.rmSync(TB, { recursive: true, force: true })
  fs.mkdirSync(TB, { recursive: true })
  await fakeDrop()
  await page.goto(BASE)
  await page.getByTestId("empty-toolbox").click()
  await page.getByTestId("toolbox").waitFor()
  const rows = page.getByTestId("tb-row")
  const names = () => rows.locator("b").allInnerTexts()
  await page.evaluate((p) => window.__fileDrop(10, 10, p), [S("01-通知-混合字体.pdf"), path.join(ROOT, "build/appicon.png"), S("07-大文件-600页.pdf")])
  await rows.nth(1).waitFor()
  check((await page.locator("[data-page]").count()) === 0 && (await names()).join("|") === "01-通知-混合字体.pdf|07-大文件-600页.pdf", "工具箱开着时，拖入的 PDF 加入列表（不是打开为文档），其他文件忽略")
  // 开发模式下"添加文件""选择文件夹"用输入框给路径
  const queue = [S("06-加密-密码1234.pdf")]
  page.on("dialog", (d) => d.accept(d.message().includes("文件夹") ? TB : queue.shift()))
  await page.getByTestId("tb-add").click()
  await page.getByTestId("password").fill("1234")
  await page.keyboard.press("Enter")
  await rows.nth(2).waitFor()
  check((await rows.count()) === 3 && (await rows.nth(2).innerText()).includes("1 页"), "添加文件（加密文件输入密码后加入）")
  await rows.nth(2).getByTestId("tb-up").click()
  check((await names()).join("|") === "01-通知-混合字体.pdf|06-加密-密码1234.pdf|07-大文件-600页.pdf", "↑ 调整顺序")
  // 拖动第 1 个到最后
  const a = await rows.nth(0).boundingBox()
  const c = await rows.nth(2).boundingBox()
  await page.mouse.move(a.x + 60, a.y + a.height / 2)
  await page.mouse.down()
  await page.mouse.move(c.x + 60, c.y + c.height / 2, { steps: 4 })
  await page.mouse.move(c.x + 60, c.y + c.height - 3, { steps: 4 })
  await page.mouse.up()
  await page.waitForTimeout(200)
  const order = await names()
  check(order.join("|") === "06-加密-密码1234.pdf|07-大文件-600页.pdf|01-通知-混合字体.pdf", `拖动调整顺序：${order.join("、")}`)
  check((await page.getByTestId("tb-merge-name").inputValue()) === "06-加密-密码1234_合并.pdf", "默认文件名跟着第一个文件")
  await page.getByTestId("tb-merge-dir").click()
  await page.getByTestId("tb-run").click()
  await page.getByTestId("tb-result").first().waitFor({ timeout: 60000 })
  const merged = path.join(TB, "06-加密-密码1234_合并.pdf")
  const mupdf = await import("mupdf")
  const m = new mupdf.PDFDocument(fs.readFileSync(merged))
  const top = m.loadOutline().map((o) => o.title)
  check(m.countPages() === 602 && !m.needsPassword(), `合并结果 ${m.countPages()} 页，不加密`)
  check(top.join("|") === "06-加密-密码1234|07-大文件-600页|01-通知-混合字体", `每个文件一个书签：${top.join("、")}`)
  // 打开结果：切到标签页，工具箱隐藏；再回到工具箱时列表还在
  await page.getByTestId("tb-open").click()
  await page.waitForSelector('[data-page="0"] canvas[data-rendered]')
  check(!(await page.getByTestId("toolbox").isVisible()), "打开合并结果")
  await page.evaluate((p) => window.__fileDrop(10, 10, [p]), S("02-表格.pdf"))
  await page.waitForFunction(() => document.querySelectorAll(".tab").length === 2 || document.querySelectorAll("[data-testid=tab]").length === 2)
  check(true, "工具箱关着时，拖入的 PDF 打开为文档")
  await page.getByTestId("toolbox-btn").click()
  check((await rows.count()) === 3, "回到工具箱，文件列表还在")

  // 拆分：只留 600 页的文件
  await page.getByTestId("tb-split").click()
  await rows.nth(2).getByTestId("tb-remove").click()
  await rows.nth(0).getByTestId("tb-remove").click()
  check((await names()).join() === "07-大文件-600页.pdf", "从列表中移除文件")
  await page.getByTestId("tb-ranges").fill("1-3, 10，599-末")
  await page.waitForFunction(() => document.querySelector('[data-testid="tb-parts"]')?.textContent?.includes("3 份"))
  check(true, "按页码范围：预览 3 份")
  await page.getByTestId("tb-split-dir").click()
  await page.getByTestId("tb-run").click()
  await page.waitForFunction(() => document.querySelector('[data-testid="tb-progress"]')?.textContent?.includes("拆分完成"), null, { timeout: 60000 })
  const files = (await page.getByTestId("tb-result").locator("b").allInnerTexts()).join("|")
  check(files === "07-大文件-600页_第1-3页.pdf|07-大文件-600页_第10页.pdf|07-大文件-600页_第599-600页.pdf", `生成 ${files}`)
  const last = new mupdf.PDFDocument(fs.readFileSync(path.join(TB, "07-大文件-600页_第599-600页.pdf")))
  check(last.countPages() === 2, "第 599-末 页的文件有 2 页")
  await page.getByTestId("tb-mode-every").click()
  await page.getByTestId("tb-every").fill("250")
  await page.waitForFunction(() => document.querySelector('[data-testid="tb-parts"]')?.textContent?.includes("3 份"))
  check(true, "每 250 页：预览 3 份")
  await page.getByTestId("tb-mode-bookmarks").click()
  await page.waitForFunction(() => document.querySelector('[data-testid="tb-parts"]')?.textContent?.includes("6 份"))
  await page.getByTestId("tb-run").click()
  await page.waitForFunction(() => document.querySelector('[data-testid="tb-progress"]')?.textContent?.includes("生成 6 个文件"), null, { timeout: 60000 })
  check(fs.readdirSync(TB).filter((f) => f.startsWith("07-")).length === 9, "按书签拆成 6 个文件")
  // 再拆一次：同名文件自动编号，不覆盖
  await page.getByTestId("tb-run").click()
  await page.waitForFunction(() => document.querySelector('[data-testid="tb-progress"]')?.textContent?.includes("生成 6 个文件"), null, { timeout: 60000 })
  const again = await page.getByTestId("tb-result").locator("b").first().innerText()
  check(/ \(2\)\.pdf$/.test(again), `再拆一次不覆盖：${again}`)
  await page.screenshot({ path: path.join(OUT, "13-工具箱.png") })
  page.removeAllListeners("dialog")
}

if (part("水印、页码 / 页眉页脚")) {
  const S = (n) => path.join(ROOT, "testdata/samples", n)
  const TB = path.join(OUT, "toolbox")
  const mupdf = await import("mupdf")
  const text = (file, i) => new mupdf.PDFDocument(fs.readFileSync(file)).loadPage(i).toStructuredText("").asText().replace(/\s+/g, "")
  // 工具箱里列表还剩 600 页的文件：加页码，首页不加
  await page.getByTestId("tb-hf").click()
  await page.getByTestId("stamp-preview").waitFor({ timeout: 30000 })
  check(true, "工具箱：页码预览")
  await page.getByTestId("pn-format").selectOption("第 {页码} 页 共 {总页数} 页")
  await page.getByTestId("hf-skipfirst").check()
  await page.getByTestId("hf-slot-0").fill("PDFTool 测试 ")
  await page.locator("button.chip", { hasText: "{文件名}" }).click()
  check((await page.getByTestId("hf-slot-0").inputValue()) === "PDFTool 测试 {文件名}", "点「{文件名}」插入到页眉输入框")
  await page.getByTestId("tb-run").click()
  await page.waitForFunction(() => document.querySelector('[data-testid="tb-progress"]')?.textContent?.includes("完成"), null, { timeout: 60000 })
  const pn = path.join(TB, "07-大文件-600页_页码.pdf")
  check(fs.existsSync(pn) && text(pn, 1).includes("第1页共599页") && text(pn, 1).includes("PDFTool测试07-大文件-600页") && !text(pn, 0).includes("共599页"), "工具箱：生成「_页码.pdf」，封面不加，第 2 页是第 1 页")
  // 加水印：平铺
  await page.getByTestId("tb-watermark").click()
  await page.getByTestId("wm-text").fill("样本")
  await page.getByTestId("wm-tile").check()
  await page.getByTestId("tb-stamp-range-on").check()
  await page.getByTestId("tb-stamp-range").fill("1-2")
  await page.getByTestId("stamp-preview").waitFor()
  await page.getByTestId("tb-run").click()
  await page.waitForFunction(() => document.querySelector('[data-testid="tb-progress"]')?.textContent?.includes("完成"), null, { timeout: 60000 })
  const wmf = path.join(TB, "07-大文件-600页_水印.pdf")
  check(fs.existsSync(wmf) && text(wmf, 0).includes("样本") && !text(wmf, 2).includes("样本"), "工具箱：只给第 1-2 页加水印")
  await page.screenshot({ path: path.join(OUT, "14-工具箱水印.png") })

  // 当前文档：加水印，可撤销
  await page.goto(`${BASE}/?open=${encodeURIComponent(S("01-通知-混合字体.pdf"))}`)
  await page.waitForSelector('[data-page="0"] canvas[data-rendered]')
  await page.getByTestId("add-btn").click()
  await page.getByTestId("add-watermark").click()
  await page.getByTestId("stamp-dialog").waitFor()
  check((await page.getByTestId("wm-text").inputValue()) === "样本", "上次的水印设置还在")
  await page.getByTestId("wm-type-text").check()
  await page.getByTestId("wm-text").fill("机密")
  await page.getByTestId("stamp-preview").waitFor()
  await page.screenshot({ path: path.join(OUT, "15-水印对话框.png") })
  await act(() => page.getByTestId("stamp-apply").click(), /已添加水印/)
  await act(() => page.keyboard.press("Control+z"), /已撤销/)
  check(!(await page.getByTestId("undo").isEnabled()) && (await page.getByTestId("redo").isEnabled()), "添加水印后可以撤销")
  await act(() => page.keyboard.press("Control+y"), /已重做/)
  // 页码 / 页眉页脚
  await page.getByTestId("add-btn").click()
  await page.getByTestId("add-hf").click()
  await page.getByTestId("hf-skipfirst").uncheck()
  await page.getByTestId("hf-slot-0").fill("")
  await page.getByTestId("pn-format").selectOption("- {页码} -")
  await page.getByTestId("stamp-preview").waitFor()
  await act(() => page.getByTestId("stamp-apply").click(), /已添加页码/)
  // 另存为后检查
  const saveTo = path.join(OUT, "水印页码.pdf")
  fs.rmSync(saveTo, { force: true })
  page.once("dialog", (d) => d.accept(saveTo))
  await act(() => page.keyboard.press("Control+Shift+s"), /已保存/)
  check(text(saveTo, 0).includes("机密") && text(saveTo, 0).includes("-1-"), "另存为后文件里有水印和页码")
}

if (part("压缩、加密 / 解密")) {
  const S = (n) => path.join(ROOT, "testdata/samples", n)
  const TB = path.join(OUT, "toolbox")
  const mupdf = await import("mupdf")
  page.on("dialog", (d) => d.accept(TB))
  await page.getByTestId("toolbox-btn").click()
  if (await page.getByTestId("tb-clear").isVisible()) await page.getByTestId("tb-clear").click()
  const rows = page.getByTestId("tb-row")
  await page.evaluate((p) => window.__fileDrop(1, 1, p), [S("04-扫描件.pdf"), S("01-通知-混合字体.pdf")])
  await rows.nth(1).waitFor()
  await page.getByTestId("tb-compress").click()
  check((await rows.nth(0).innerText()).includes("MB") || (await rows.nth(0).innerText()).includes("KB"), "压缩：列表里显示文件大小")
  await page.getByTestId("tb-compress-dir").click()
  await page.getByTestId("tb-level-high").check()
  await page.getByTestId("tb-run").click()
  await page.waitForFunction(() => /完成|没有生成/.test(document.querySelector('[data-testid="tb-progress"]')?.textContent ?? ""), null, { timeout: 60000 })
  const prog = await page.getByTestId("tb-progress").innerText()
  const cf = path.join(TB, "04-扫描件_压缩.pdf")
  check(fs.existsSync(cf) && fs.statSync(cf).size < fs.statSync(S("04-扫描件.pdf")).size * 0.8, `压缩扫描件：${prog}`)
  check((await page.getByTestId("tb-result").first().innerText()).includes("减少"), "结果里显示压缩前后的大小")

  // 加密：打开密码 + 权限密码，只允许打印
  await page.getByTestId("tb-encrypt").click()
  await rows.nth(1).getByTestId("tb-remove").click()
  await page.getByTestId("tb-user-pw").fill("a1")
  await page.getByTestId("tb-user-pw2").fill("a2")
  await page.getByTestId("tb-owner-pw").fill("b2")
  await page.getByTestId("tb-owner-pw2").fill("b2")
  await page.getByTestId("tb-enc-dir").click()
  await page.getByTestId("tb-run").click()
  check((await page.getByTestId("tb-error").innerText()).includes("两次输入的打开密码不一样"), "两次密码不一样时提示")
  await page.getByTestId("tb-user-pw2").fill("a1")
  await page.getByTestId("tb-run").click()
  await page.waitForFunction(() => document.querySelector('[data-testid="tb-progress"]')?.textContent?.includes("完成"), null, { timeout: 60000 })
  const ef = path.join(TB, "04-扫描件_加密.pdf")
  const e = new mupdf.PDFDocument(fs.readFileSync(ef))
  check(e.needsPassword() && e.authenticatePassword("a1") === 2 && e.hasPermission("print") && !e.hasPermission("copy"), "加密：要打开密码，只能打印")

  // 解密：加入时输打开密码，处理时输权限密码
  await page.getByTestId("tb-clear").click()
  await page.evaluate((p) => window.__fileDrop(1, 1, [p]), ef)
  await page.getByTestId("password").fill("a1")
  await page.keyboard.press("Enter")
  await rows.first().waitFor()
  check((await rows.first().innerText()).includes("有打开密码") && (await rows.first().innerText()).includes("有权限限制"), "列表里标出有打开密码、有权限限制")
  await page.getByTestId("tb-enc-unprotect").check()
  await page.getByTestId("tb-run").click()
  await page.getByTestId("password").fill("错的")
  await page.keyboard.press("Enter")
  await page.waitForSelector("text=权限密码不正确")
  await page.getByTestId("password").fill("b2")
  await page.keyboard.press("Enter")
  await page.waitForFunction(() => document.querySelector('[data-testid="tb-progress"]')?.textContent?.includes("完成"), null, { timeout: 60000 })
  const df = path.join(TB, "04-扫描件_加密_解密.pdf")
  const dd = new mupdf.PDFDocument(fs.readFileSync(df))
  check(!dd.needsPassword() && dd.getTrailer().get("Encrypt").isNull(), "输入权限密码后移除密码和限制")
  await page.screenshot({ path: path.join(OUT, "16-加密解密.png") })
  page.removeAllListeners("dialog")
}

if (part("批注：文字标记")) {
  const mupdf = await import("mupdf")
  const src = path.join(OUT, `批注-${Date.now()}.pdf`)
  fs.copyFileSync(path.join(ROOT, "testdata/samples/01-通知-混合字体.pdf"), src)
  await page.goto(`${BASE}/?open=${encodeURIComponent(src)}`)
  await page.waitForSelector('[data-page="0"] canvas[data-rendered]')
  await page.getByTestId("tool-annot").click()
  await page.getByTestId("annot-bar").waitFor()
  const pb = await page.locator('[data-page="0"]').boundingBox()
  const k = pb.width / 612
  const at = (x, y) => [pb.x + x * k, pb.y + y * k]
  async function drag(a, b) {
    await page.mouse.move(...at(...a))
    await page.mouse.down()
    await page.mouse.move(...at(...b), { steps: 8 })
    await page.mouse.up()
  }
  const slots = (type) => page.locator(`[data-page="0"] [data-testid="annot-layer"] .slot[data-type="${type}"]`)
  // 高亮：拖过第一段第一行
  await page.getByTestId("annot-highlight").click()
  await act(() => drag([100, 118], [420, 118]), /已添加高亮/)
  await slots("Highlight").waitFor()
  check((await slots("Highlight").count()) === 1, "拖选文字后添加高亮")
  // 下划线、波浪线
  await page.getByTestId("annot-underline").click()
  await act(() => drag([100, 162], [500, 162]), /已添加下划线/)
  await page.getByTestId("annot-squiggly").click()
  await page.locator('[data-testid="annot-color"][data-color="#7c3aed"]').click()
  await act(() => drag([100, 226], [300, 226]), /已添加波浪线/)
  await page.getByTestId("annot-strike").click()
  await act(() => drag([150, 300], [450, 300]), /已添加删除线/)
  await page.screenshot({ path: path.join(OUT, "17-文字标记.png") })
  // 点选高亮，改成红色、半透明
  await page.getByTestId("annot-pointer").click()
  await page.mouse.click(...at(200, 118))
  await page.getByTestId("annot-selected").waitFor()
  check((await page.getByTestId("annot-hint").innerText()).includes("已选中：高亮"), "点选已有的高亮")
  await act(() => page.locator('[data-testid="annot-color"][data-color="#e02020"]').click(), /已修改批注/)
  await act(() => page.getByTestId("annot-opacity").selectOption("50"), /已修改批注/)
  check((await page.getByTestId("annot-opacity").inputValue()) === "50", "工具条显示选中批注的不透明度")
  // 选中删除线，按 Delete 删除，再撤销
  await page.mouse.click(...at(300, 300))
  check((await page.getByTestId("annot-hint").innerText()).includes("已选中：删除线"), "点选删除线")
  await act(() => page.keyboard.press("Delete"), /已删除删除线/)
  await page.waitForFunction(() => !document.querySelector('[data-page="0"] .slot[data-type="StrikeOut"]'))
  check(true, "按 Delete 删除批注")
  await act(() => page.keyboard.press("Control+z"), /已撤销/)
  await slots("StrikeOut").waitFor()
  check(true, "撤销后删除线回来了")
  // 在空白处点一下取消选中
  await page.mouse.click(...at(300, 700))
  check(!(await page.getByTestId("annot-selected").isVisible()), "点空白处取消选中")
  await page.screenshot({ path: path.join(OUT, "18-批注选中.png") })
  // 保存后用 MuPDF 检查
  await act(() => page.keyboard.press("Control+s"), /已保存/)
  const d = new mupdf.PDFDocument(fs.readFileSync(src))
  const list = d.loadPage(0).getAnnotations()
  const by = (t) => list.find((a) => a.getType() === t)
  const hl = by("Highlight")
  check(list.length === 4 && hl && hl.getColor()[0] > 0.8 && hl.getColor()[1] < 0.2 && Math.abs(hl.getOpacity() - 0.5) < 0.01, "保存后：高亮为红色、50% 不透明")
  const sq = by("Squiggly")
  check(sq && Math.abs(sq.getColor()[0] - 0x7c / 255) < 0.01 && by("Underline") && by("StrikeOut"), "保存后：下划线、波浪线（紫色）、删除线都在")
  // 再选高亮工具时，上次选的紫色还在波浪线工具上
  await page.getByTestId("annot-squiggly").click()
  check(await page.locator('[data-testid="annot-color"][data-color="#7c3aed"]').evaluate((e) => e.classList.contains("on")), "各工具的颜色分别记住")
}

if (part("批注：绘图")) {
  const mupdf = await import("mupdf")
  const src = path.join(OUT, `绘图-${Date.now()}.pdf`)
  fs.copyFileSync(path.join(ROOT, "testdata/samples/01-通知-混合字体.pdf"), src)
  await page.goto(`${BASE}/?open=${encodeURIComponent(src)}`)
  await page.waitForSelector('[data-page="0"] canvas[data-rendered]')
  await page.getByTestId("tool-annot").click()
  await page.getByTestId("zoom").selectOption("fit-page") // 整页可见，鼠标才能点到页面下半部分
  await page.waitForTimeout(300)
  const pb = await page.locator('[data-page="0"]').boundingBox()
  const k = pb.width / 612
  const at = (x, y) => [pb.x + x * k, pb.y + y * k]
  async function drag(a, b, steps = 8) {
    await page.mouse.move(...at(...a))
    await page.mouse.down()
    await page.mouse.move(...at(...b), { steps })
    await page.mouse.up()
  }
  const slots = (type) => page.locator(`[data-page="0"] [data-testid="annot-layer"] .slot[data-type="${type}"]`)
  await page.getByTestId("annot-square").click()
  check(await page.getByTestId("annot-width").isVisible(), "绘图工具有线宽设置")
  await page.getByTestId("annot-width").selectOption("4")
  await act(() => drag([100, 450], [250, 530]), /已添加矩形/)
  await page.getByTestId("annot-circle").click()
  await page.locator('[data-testid="annot-color"][data-color="#1f6feb"]').click()
  await act(() => drag([300, 450], [450, 530]), /已添加椭圆/)
  await page.getByTestId("annot-line").click()
  await act(() => drag([100, 570], [300, 600]), /已添加直线/)
  await page.getByTestId("annot-arrow").click()
  // 按住 Shift 画水平箭头
  await page.mouse.move(...at(330, 580))
  await page.mouse.down()
  await page.keyboard.down("Shift")
  await page.mouse.move(...at(500, 586), { steps: 8 })
  await page.mouse.up()
  await page.keyboard.up("Shift")
  await page.waitForFunction(() => document.querySelectorAll('[data-page="0"] .slot[data-type="Line"]').length === 2)
  await page.getByTestId("annot-ink").click()
  await page.mouse.move(...at(100, 650))
  await page.mouse.down()
  for (let i = 1; i <= 20; i++) await page.mouse.move(...at(100 + i * 8, 650 + (i % 2 ? 20 : -10)))
  await page.mouse.up()
  await slots("Ink").waitFor()
  check((await slots("Square").count()) === 1 && (await slots("Circle").count()) === 1 && (await slots("Ink").count()) === 1, "画出矩形、椭圆、直线、箭头、画笔")
  await page.screenshot({ path: path.join(OUT, "19-绘图.png") })

  // 选择工具：点矩形选中，拖动移动，拖右下角放大
  await page.getByTestId("annot-pointer").click()
  await page.mouse.click(...at(175, 452))
  check((await page.getByTestId("annot-hint").innerText()).includes("已选中：矩形") && (await page.getByTestId("annot-width").inputValue()) === "4", "点选矩形，显示它的线宽")
  const before = await slots("Square").boundingBox()
  await act(() => drag([175, 452], [175, 352]), /已移动批注/)
  await page.waitForFunction((y) => document.querySelector('[data-page="0"] .slot[data-type="Square"]').getBoundingClientRect().y < y - 50, before.y)
  check(true, "拖动矩形向上移动")
  const h = await page.getByTestId("annot-handle-se").boundingBox()
  await page.mouse.move(h.x + 4, h.y + 4)
  await page.mouse.down()
  await page.mouse.move(h.x + 4 + 60 * k, h.y + 4 + 40 * k, { steps: 6 })
  await page.mouse.up()
  await page.waitForFunction((w) => document.querySelector('[data-page="0"] .slot[data-type="Square"]').getBoundingClientRect().width > w + 40, before.width)
  check(true, "拖右下角放大矩形")
  await act(() => page.getByTestId("annot-width").selectOption("1"), /已修改批注/)
  await page.screenshot({ path: path.join(OUT, "20-移动缩放.png") })
  // 画笔：选中后按 Delete，再撤销
  await page.mouse.click(...at(120, 650))
  check((await page.getByTestId("annot-hint").innerText()).includes("已选中：画笔"), "点选画笔笔迹")
  await act(() => page.keyboard.press("Delete"), /已删除画笔/)
  await act(() => page.keyboard.press("Control+z"), /已撤销/)
  await slots("Ink").waitFor()
  // 保存后检查
  await act(() => page.keyboard.press("Control+s"), /已保存/)
  const list = new mupdf.PDFDocument(fs.readFileSync(src)).loadPage(0).getAnnotations()
  const sq = list.find((a) => a.getType() === "Square")
  const r = sq?.getRect()
  check(list.length === 5 && sq && sq.getBorderWidth() === 1 && r[1] < 360 && r[2] - r[0] > 200, "保存后：5 个图形，矩形已移动、放大、线宽 1")
  const lines = list.filter((a) => a.getType() === "Line")
  const arrow = lines.find((a) => a.getLineEndingStyles().end === "OpenArrow")
  const [p0, p1] = arrow?.getLine() ?? [[0, 0], [0, 1]]
  check(arrow && Math.abs(p0[1] - p1[1]) < 0.5, "按住 Shift 画的箭头是水平的")
  check(list.find((a) => a.getType() === "Circle")?.getColor()[2] > 0.9, "椭圆是蓝色")
}

if (part("批注：文本框、便签")) {
  const mupdf = await import("mupdf")
  const src = path.join(OUT, `文本框-${Date.now()}.pdf`)
  fs.copyFileSync(path.join(ROOT, "testdata/samples/01-通知-混合字体.pdf"), src)
  await page.goto(`${BASE}/?open=${encodeURIComponent(src)}`)
  await page.waitForSelector('[data-page="0"] canvas[data-rendered]')
  await page.getByTestId("tool-annot").click()
  await page.getByTestId("zoom").selectOption("fit-page")
  await page.waitForTimeout(300)
  const pb = await page.locator('[data-page="0"]').boundingBox()
  const k = pb.width / 612
  const at = (x, y) => [pb.x + x * k, pb.y + y * k]
  const slots = (type) => page.locator(`[data-page="0"] [data-testid="annot-layer"] .slot[data-type="${type}"]`)
  const hint = () => page.getByTestId("annot-hint").innerText()
  // 文本框：点一下，输入，点别处确定
  await page.getByTestId("annot-textbox").click()
  check((await page.getByTestId("annot-font").inputValue()) !== "" && (await page.getByTestId("annot-border").isChecked()), "文本框工具有字体、字号、边框、底色设置")
  await page.getByTestId("annot-size").selectOption("14")
  await page.mouse.click(...at(90, 480))
  const ta = page.getByTestId("annot-textbox-input")
  await ta.waitFor()
  const boxText = "请于周五前补充：合同第 3 条、附件 2。Please check."
  await ta.fill(boxText)
  await act(() => page.mouse.click(...at(400, 720)), /已添加文本框/)
  await slots("FreeText").waitFor()
  check((await hint()).includes("已选中：文本框"), "加好的文本框处于选中状态")
  await act(() => page.locator('[data-testid="annot-color"][data-color="#1f6feb"]').click(), /已修改/)
  await act(() => page.getByTestId("annot-fill").selectOption("#fff8c5"), /已修改文本框/)
  check((await page.getByTestId("annot-fill").inputValue()) === "#fff8c5" && (await page.getByTestId("annot-size").inputValue()) === "14", "工具条显示选中文本框的底色、字号")
  // 双击修改文字
  const fb = await slots("FreeText").boundingBox()
  await page.mouse.dblclick(fb.x + 20, fb.y + 8)
  await ta.waitFor()
  check((await ta.inputValue()) === boxText, "双击文本框：输入框里是原来的文字")
  await ta.press("End")
  await page.keyboard.type("（已改）")
  await act(() => ta.press("Control+Enter"), /已修改文本框/)
  await page.screenshot({ path: path.join(OUT, "21-文本框.png") })
  // 拖动移动
  await page.getByTestId("annot-pointer").click()
  const fb2 = await slots("FreeText").boundingBox()
  await page.mouse.move(fb2.x + 30, fb2.y + 10)
  await page.mouse.down()
  await page.mouse.move(fb2.x + 30 + 80 * k, fb2.y + 10 - 40 * k, { steps: 6 })
  await act(() => page.mouse.up(), /已移动批注/)
  // 便签
  await page.getByTestId("annot-note").click()
  await page.mouse.click(...at(520, 150))
  await page.getByTestId("annot-note-input").fill("日期要核对")
  await act(() => page.getByTestId("annot-note-ok").click(), /已添加便签/)
  await slots("Text").waitFor()
  const nb = await slots("Text").boundingBox()
  await page.mouse.dblclick(nb.x + nb.width / 2, nb.y + nb.height / 2)
  check((await page.getByTestId("annot-note-input").inputValue()) === "日期要核对", "双击便签显示内容")
  await page.getByTestId("annot-note-input").fill("日期已核对")
  await act(() => page.getByTestId("annot-note-input").press("Control+Enter"), /已修改便签/)
  // 矩形加备注
  await page.getByTestId("annot-square").click()
  await page.mouse.move(...at(100, 600))
  await page.mouse.down()
  await page.mouse.move(...at(250, 680), { steps: 6 })
  await act(() => page.mouse.up(), /已添加矩形/)
  await page.getByTestId("annot-pointer").click()
  await page.mouse.click(...at(175, 601))
  check((await page.getByTestId("annot-edit").innerText()) === "添加备注", "选中矩形后可以添加备注")
  await page.getByTestId("annot-edit").click()
  await page.getByTestId("annot-note-input").fill("这块要删")
  await act(() => page.getByTestId("annot-note-ok").click(), /已修改备注/)
  // Esc 取消新文本框
  await page.getByTestId("annot-textbox").click()
  await page.mouse.click(...at(300, 300))
  await ta.waitFor()
  await ta.fill("不要了")
  await ta.press("Escape")
  check(!(await ta.isVisible()) && (await slots("FreeText").count()) === 1, "Esc 取消输入，不加文本框")
  await page.screenshot({ path: path.join(OUT, "22-便签.png") })
  // 文本框里的字不会被当成正文段落
  await page.getByTestId("tool-edit").click()
  await page.waitForSelector('[data-page="0"] .para')
  check((await page.locator('[data-page="0"] .para[aria-label*="请于周五前"]').count()) === 0, "编辑文字时文本框不算正文段落")
  await page.getByTestId("tool-annot").click()
  // 保存后检查
  await act(() => page.keyboard.press("Control+s"), /已保存/)
  const list = new mupdf.PDFDocument(fs.readFileSync(src)).loadPage(0).getAnnotations()
  const ft = list.find((a) => a.getType() === "FreeText")
  const box = JSON.parse(ft?.getObject().get("PTBox").asString() ?? "{}")
  check(ft?.getContents() === boxText + "（已改）" && box.size === 14 && box.color[2] > 0.9 && box.fill?.[2] < 0.8, "保存后：文本框的文字、字号、蓝色、浅黄底色")
  const apText = ft.toDisplayList().toStructuredText("").asText().replace(/\s+/g, "")
  check(apText === (boxText + "（已改）").replace(/\s+/g, ""), "保存后：文本框显示的字和内容一致（没有缺字）")
  check(list.find((a) => a.getType() === "Text")?.getContents() === "日期已核对" && list.find((a) => a.getType() === "Square")?.getContents() === "这块要删", "保存后：便签内容、矩形的备注")
}
if (part("批注：图片、签名、图章；关于")) {
  const mupdf = await import("mupdf")
  const zlib = await import("node:zlib")
  // 测试图片：白底红圈（导入图章时白底要去掉）、左红右透明
  const makePNG = (w, h, px) => {
    const raw = Buffer.alloc((w * 4 + 1) * h)
    for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) raw.set(px(x, y), y * (w * 4 + 1) + 1 + x * 4)
    const table = Array.from({ length: 256 }, (_, n) => {
      let c = n
      for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1
      return c >>> 0
    })
    const crc = (b) => {
      let c = 0xffffffff
      for (const x of b) c = table[(c ^ x) & 0xff] ^ (c >>> 8)
      return (c ^ 0xffffffff) >>> 0
    }
    const chunk = (type, data) => {
      const td = Buffer.concat([Buffer.from(type), data])
      const head = Buffer.alloc(4)
      head.writeUInt32BE(data.length)
      const tail = Buffer.alloc(4)
      tail.writeUInt32BE(crc(td))
      return Buffer.concat([head, td, tail])
    }
    const ihdr = Buffer.alloc(13)
    ihdr.writeUInt32BE(w, 0)
    ihdr.writeUInt32BE(h, 4)
    ihdr.set([8, 6, 0, 0, 0], 8)
    return Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk("IHDR", ihdr), chunk("IDAT", zlib.deflateSync(raw)), chunk("IEND", Buffer.alloc(0))])
  }
  const sealPath = path.join(OUT, "测试印章.png")
  fs.writeFileSync(sealPath, makePNG(160, 160, (x, y) => (Math.abs(Math.hypot(x - 80, y - 80) - 60) < 8 ? [210, 20, 20, 255] : [255, 255, 255, 255])))
  const picPath = path.join(OUT, "测试图片.png")
  fs.writeFileSync(picPath, makePNG(200, 100, (x) => (x < 100 ? [30, 120, 220, 255] : [0, 0, 0, 0])))
  // 清空签名库、图章库
  for (const kind of ["signatures", "stamps"]) {
    const items = await (await fetch(`${BASE}/api/lib?kind=${kind}`)).json()
    for (const it of items) await fetch(`${BASE}/api/lib?kind=${kind}&name=${encodeURIComponent(it.name)}`, { method: "DELETE" })
  }
  const answer = (value) => page.once("dialog", (d) => d.accept(value))

  const src = path.join(OUT, `签名-${Date.now()}.pdf`)
  fs.copyFileSync(path.join(ROOT, "testdata/samples/01-通知-混合字体.pdf"), src)
  await page.goto(`${BASE}/?open=${encodeURIComponent(src)}`)
  await page.waitForSelector('[data-page="0"] canvas[data-rendered]')
  await page.getByTestId("tool-annot").click()
  await page.getByTestId("zoom").selectOption("fit-page")
  await page.waitForTimeout(300)
  const pb = await page.locator('[data-page="0"]').boundingBox()
  const k = pb.width / 612
  const at = (x, y) => [pb.x + x * k, pb.y + y * k]
  const stamps = () => page.locator('[data-page="0"] [data-testid="annot-layer"] .slot[data-type="Stamp"]')
  const hint = () => page.getByTestId("annot-hint").innerText()
  const stampCount = async (n) => {
    await page.waitForFunction((n) => document.querySelectorAll('[data-page="0"] [data-testid="annot-layer"] .slot[data-type="Stamp"]').length === n, n, { timeout: 5000 }).catch(() => {})
    return (await stamps().count()) === n
  }

  // 签名：库是空的 → 新建
  await page.getByTestId("annot-signature").click()
  check((await hint()).includes("签名库还是空的"), "签名库为空时提示先新建")
  await page.getByTestId("sig-new").click()
  const cv = await page.getByTestId("sign-canvas").boundingBox()
  const strokes = [
    [[40, 120], [70, 60], [95, 130], [120, 70], [150, 125]],
    [[180, 100], [230, 80], [280, 110], [330, 90]],
  ]
  for (const s of strokes) {
    await page.mouse.move(cv.x + s[0][0], cv.y + s[0][1])
    await page.mouse.down()
    for (const p of s.slice(1)) await page.mouse.move(cv.x + p[0], cv.y + p[1], { steps: 5 })
    await page.mouse.up()
  }
  await page.getByTestId("sign-undo").click()
  await page.mouse.move(cv.x + 180, cv.y + 100)
  await page.mouse.down()
  await page.mouse.move(cv.x + 330, cv.y + 95, { steps: 8 })
  await page.mouse.up()
  await page.screenshot({ path: path.join(OUT, "23-新建签名.png") })
  await act(() => page.getByTestId("sign-save").click(), /已保存到签名库/)
  check((await page.getByTestId("sig-item").count()) === 1 && (await page.locator('[data-testid="sig-item"].on').count()) === 1, "签名存进签名库并选中")
  const sigFiles = await (await fetch(`${BASE}/api/lib?kind=signatures`)).json()
  check(sigFiles.length === 1 && /^签名-\d{8}-\d{6}\.png$/.test(sigFiles[0].name), `签名库文件：${sigFiles[0]?.name}`)
  // 点一下放签名
  await act(() => page.mouse.click(...at(160, 700)), /已添加签名/)
  await stamps().first().waitFor()
  check((await stamps().count()) === 1 && (await hint()).includes("已选中：签名"), "放上签名，处于选中状态")
  check((await page.locator('[data-testid="annot-color"]:disabled').count()) > 0, "签名不能改颜色")
  check((await page.locator('[data-testid^="annot-handle-"]').count()) === 4, "签名只有四个角的控制点（按比例缩放）")
  const s1 = await stamps().boundingBox()
  const ratio = s1.width / s1.height
  const se = await page.getByTestId("annot-handle-se").boundingBox()
  await page.mouse.move(se.x + 4, se.y + 4)
  await page.mouse.down()
  await page.mouse.move(se.x + 4 + 60, se.y + 4 + 5, { steps: 6 })
  await act(() => page.mouse.up(), /已移动批注/)
  const s2 = await stamps().boundingBox()
  check(s2.width > s1.width + 40 && Math.abs(s2.width / s2.height - ratio) < 0.05, `拖角放大签名保持比例（${ratio.toFixed(2)} → ${(s2.width / s2.height).toFixed(2)}）`)
  await act(() => page.getByTestId("annot-opacity").selectOption("75"), /已修改批注/)

  // 文字图章
  await page.getByTestId("annot-stamp").click()
  await page.getByTestId("stamp-preset").filter({ hasText: /^作废$/ }).click()
  check(await page.getByTestId("stamp-date").isChecked(), "默认加日期")
  await act(() => page.mouse.click(...at(450, 620)), /已添加图章/)
  check((await hint()).includes("已选中：图章") && (await page.locator('[data-testid="annot-color"]:disabled').count()) === 0, "文字图章可以改颜色")
  await act(() => page.locator('[data-testid="annot-color"][data-color="#1f6feb"]').click(), /已修改批注/)
  // 导入图章图片（白底去掉），拖出框放置
  answer(sealPath)
  await act(() => page.getByTestId("stamp-import").click(), /已加到图章库/)
  check((await page.locator('[data-testid="stamp-item"].on').count()) === 1, "导入的图章图片加到图章库并选中")
  {
    const btn = await page.locator('[data-testid="stamp-item"].on').boundingBox()
    const img = await page.locator('[data-testid="stamp-item"].on img').boundingBox()
    check(img.y >= btn.y - 0.5 && img.y + img.height <= btn.y + btn.height + 0.5 && img.x >= btn.x - 0.5 && img.x + img.width <= btn.x + btn.width + 0.5, "圆形印章的缩略图在框里，不溢出")
  }
  await page.mouse.move(...at(380, 690))
  await page.mouse.down()
  await page.mouse.move(...at(460, 780), { steps: 6 })
  await act(() => page.mouse.up(), /已添加图章/)
  const seal = await stamps().nth(2).boundingBox()
  check(Math.abs(seal.width - seal.height) < 2 && Math.abs(seal.width - 80 * k) < 3, "图章图片按比例放进拖出的框（正方形，宽 80 磅）")

  // 插入图片
  await page.getByTestId("annot-image").click()
  answer(picPath)
  await act(() => page.mouse.click(...at(300, 560)), /已插入图片/)
  await stamps().nth(3).waitFor({ timeout: 5000 }).catch(() => {}) // 提示先出来，选中框随后刷新
  check((await stamps().count()) === 4 && (await hint()).includes("已选中：图片"), "插入图片")
  await page.screenshot({ path: path.join(OUT, "24-图片签名图章.png") })

  // 撤销、重做
  await act(() => page.keyboard.press("Control+z"), /撤销/)
  check(await stampCount(3), "撤销插入图片")
  await act(() => page.keyboard.press("Control+y"), /重做/)
  check(await stampCount(4), "重做")

  // 删除签名库里的签名：点两次 ×
  await page.getByTestId("annot-signature").click()
  await page.locator(".thumb-wrap").first().hover()
  await page.getByTestId("sig-del").click()
  check((await page.getByTestId("sig-del").innerText()) === "确定删除", "删除签名要再点一次确认")
  await page.getByTestId("sig-del").click()
  await page.waitForFunction(() => !document.querySelector('[data-testid="sig-item"]'))
  check((await (await fetch(`${BASE}/api/lib?kind=signatures`)).json()).length === 0, "签名已从签名库删除（页面上的签名不受影响）")
  check((await stamps().count()) === 4, "页面上的签名还在")

  // 保存后检查
  await act(() => page.keyboard.press("Control+s"), /已保存/)
  const list = new mupdf.PDFDocument(fs.readFileSync(src)).loadPage(0).getAnnotations().filter((a) => a.getType() === "Stamp")
  const kinds = list.map((a) => a.getObject().get("PTKind").asName()).sort().join(",")
  check(kinds === "image,signature,stamp,stamp", `保存后：${kinds}`)
  const word = list.find((a) => a.getObject().get("PTStamp").isString())
  const spec = JSON.parse(word.getObject().get("PTStamp").asString())
  check(spec.text === "作废" && /^\d{4}-\d{2}-\d{2}$/.test(spec.sub) && spec.color[2] > 0.8, `保存后：文字图章「${spec.text} ${spec.sub}」蓝色`)
  const sig = list.find((a) => a.getObject().get("PTKind").asName() === "signature")
  check(Math.abs(sig.getOpacity() - 0.75) < 0.01, "保存后：签名不透明度 75%")

  // 关于
  await page.getByTestId("about-btn").click()
  await page.getByTestId("about-dialog").waitFor()
  await page.waitForFunction(() => document.querySelector('[data-testid="about-data"]'))
  const about = await page.getByTestId("about-dialog").innerText()
  check(about.includes("vdev") && about.includes("cyx_98") && about.includes("MuPDF") && about.includes("AGPL-3.0") && (await page.getByTestId("about-data").innerText()).includes(`data${process.env.PART}`), "关于：版本、作者、开源组件、数据目录")
  await page.screenshot({ path: path.join(OUT, "25-关于.png") })
  await page.keyboard.press("Escape")
  check(!(await page.getByTestId("about-dialog").isVisible().catch(() => false)), "Esc 关闭“关于”")
}
if (part("批注：列表、固化")) {
  const mupdf = await import("mupdf")
  const src = path.join(OUT, `固化-${Date.now()}.pdf`)
  fs.copyFileSync(path.join(ROOT, "testdata/samples/01-通知-混合字体.pdf"), src)
  await page.goto(`${BASE}/?open=${encodeURIComponent(src)}`)
  await page.waitForSelector('[data-page="0"] canvas[data-rendered]')
  await page.getByTestId("tool-annot").click()
  await page.getByTestId("zoom").selectOption("fit-page")
  await page.waitForTimeout(300)
  const pb = await page.locator('[data-page="0"]').boundingBox()
  const k = pb.width / 612
  const at = (x, y) => [pb.x + x * k, pb.y + y * k]
  const slots = (type) => page.locator(`[data-page="0"] [data-testid="annot-layer"] .slot${type ? `[data-type="${type}"]` : ""}`)
  const drag = async (a, b) => {
    await page.mouse.move(...a)
    await page.mouse.down()
    await page.mouse.move(...b, { steps: 8 })
    await page.mouse.up()
  }
  // 加几个批注：高亮、矩形、便签、文本框
  await page.getByTestId("annot-highlight").click()
  await act(() => drag(at(100, 118), at(500, 122)), /已添加高亮/)
  await page.getByTestId("annot-square").click()
  await act(() => drag(at(90, 560), at(250, 640)), /已添加矩形/)
  await page.getByTestId("annot-note").click()
  await page.mouse.click(...at(540, 200))
  await page.getByTestId("annot-note-input").fill("请核对金额")
  await act(() => page.getByTestId("annot-note-ok").click(), /已添加便签/)
  await page.getByTestId("annot-textbox").click()
  await page.mouse.click(...at(300, 660))
  await page.getByTestId("annot-textbox-input").fill("固化测试文字")
  await act(() => page.mouse.click(...at(100, 760)), /已添加文本框/)

  // 批注列表
  await page.getByTestId("side-annots").click()
  const items = page.getByTestId("annot-item")
  await page.waitForFunction(() => document.querySelectorAll('[data-testid="annot-item"]').length === 4)
  check((await page.getByTestId("annot-count").innerText()).includes("共 4 个批注"), "批注列表列出 4 个批注")
  check((await items.filter({ hasText: "请核对金额" }).count()) === 1, "列表里显示便签内容")
  check((await items.filter({ hasText: /\d{4}-\d{2}-\d{2} \d{2}:\d{2}/ }).count()) === 4, "每个批注都显示修改时间")
  await page.screenshot({ path: path.join(OUT, "26-批注列表.png") })
  // 在“选择”工具下点列表：切到批注工具并选中
  await page.getByTestId("tool-select").click()
  await items.filter({ hasText: "矩形" }).click()
  await page.getByTestId("annot-selected").waitFor()
  check((await page.getByTestId("annot-hint").innerText()).includes("已选中：矩形") && (await page.locator('[data-testid="annot-item"].sel').innerText()).includes("矩形"), "点列表里的矩形：切到批注工具并选中")
  // 双击便签：编辑内容
  await items.filter({ hasText: "便签" }).dblclick()
  check((await page.getByTestId("annot-note-input").inputValue()) === "请核对金额", "双击列表里的便签：打开内容")
  await page.getByTestId("annot-note-input").press("Escape")
  // 按类型筛选
  await page.getByTestId("annot-filter").selectOption("高亮")
  check((await items.count()) === 1, "只看高亮")
  await page.getByTestId("annot-filter").selectOption("")
  // 列表里删除
  await items.filter({ hasText: "高亮" }).hover()
  await act(() => items.filter({ hasText: "高亮" }).getByTestId("annot-item-del").click(), /已删除高亮/)
  await page.waitForFunction(() => document.querySelectorAll('[data-testid="annot-item"]').length === 3)
  check(true, "列表里删除高亮")

  // 固化选中的文本框
  await items.filter({ hasText: "固化测试文字" }).click()
  await page.getByTestId("annot-flatten").click()
  await page.getByTestId("flatten-dialog").waitFor()
  check(await page.getByTestId("flatten-selected").isChecked(), "有选中的批注时默认固化选中的")
  await act(() => page.getByTestId("flatten-ok").click(), /已固化 1 个批注/)
  await page.waitForFunction(() => document.querySelectorAll('[data-testid="annot-item"]').length === 2)
  check((await slots("FreeText").count()) === 0, "文本框固化后不再是批注")
  // 固化全部
  await page.getByTestId("annot-flatten-btn").click()
  await page.getByTestId("flatten-all").check()
  await act(() => page.getByTestId("flatten-ok").click(), /已固化 2 个批注/)
  await page.waitForFunction(() => !document.querySelector('[data-testid="annot-item"]'))
  check((await page.getByTestId("annot-count").innerText()).includes("没有批注") && (await slots().count()) === 0, "固化全部后列表为空")
  await page.screenshot({ path: path.join(OUT, "27-固化后.png") })
  // 撤销、重做
  await act(() => page.keyboard.press("Control+z"), /撤销/)
  await page.waitForFunction(() => document.querySelectorAll('[data-testid="annot-item"]').length === 2)
  check(true, "撤销：两个批注回来")
  await act(() => page.keyboard.press("Control+y"), /重做/)
  await page.waitForFunction(() => !document.querySelector('[data-testid="annot-item"]'))
  check(true, "重做：又固化了")
  // 编辑文字时，固化的文本框文字是正文
  await page.getByTestId("tool-edit").click()
  await page.waitForSelector('[data-page="0"] .para')
  check((await page.locator('[data-page="0"] .para[aria-label*="固化测试文字"]').count()) === 1, "固化后的文本框文字成了可编辑的正文")
  await act(() => page.keyboard.press("Control+s"), /已保存/)
  const pg = new mupdf.PDFDocument(fs.readFileSync(src)).loadPage(0)
  check(pg.getAnnotations().length === 0 && pg.toStructuredText("").asText().includes("固化测试文字"), "保存后：没有批注，文字在页面里")
  await page.getByTestId("side-thumbs").click()
}
if (part("表单：填写")) {
  const mupdf = await import("mupdf")
  const src = path.join(OUT, `表单-${Date.now()}.pdf`)
  fs.copyFileSync(path.join(ROOT, "testdata/samples/05-表单.pdf"), src)
  await page.goto(`${BASE}/?open=${encodeURIComponent(src)}`)
  await page.waitForSelector('[data-page="0"] canvas[data-rendered]')
  await page.getByTestId("tool-select").click()
  await page.getByTestId("form-bar").waitFor()
  check((await page.getByTestId("form-bar").innerText()).includes("表单 6 项"), "提示有 6 个表单域")
  const field = (name, k = 0) => page.locator(`[data-page="0"] [data-testid="form-field"][data-name="${name}"]`).nth(k)
  const waitVal = (name, v, k = 0) =>
    page.waitForFunction(([n, v, k]) => document.querySelectorAll(`[data-page="0"] [data-testid="form-field"][data-name="${n}"]`)[k]?.dataset.value === v, [name, v, k])
  check((await page.locator('[data-page="0"] [data-testid="form-field"]').count()) === 6, "页面上 6 个可填写的域")
  check((await field("name").getAttribute("class")).includes("hl"), "默认高亮表单域")
  await page.screenshot({ path: path.join(OUT, "28-表单.png") })

  // 文本框：输入中文，Tab 到下一项（下拉框）
  await field("name").click()
  const input = page.getByTestId("form-input")
  await input.waitFor()
  await input.fill("张三 Zhang 测试")
  await act(() => input.press("Tab"), /已填写表单/)
  await waitVal("name", "张三 Zhang 测试")
  check(true, "文本框填入中文，Tab 提交")
  await page.getByTestId("form-menu").waitFor()
  check((await page.getByTestId("form-option").allInnerTexts()).join("|") === "R&D|Sales|Admin", "Tab 到下拉框：打开选项菜单")
  await act(() => page.getByTestId("form-option").filter({ hasText: "Sales" }).click(), /已填写表单/)
  await waitVal("dept", "Sales")
  check((await page.getByTestId("form-menu").count()) === 0, "下拉框选 Sales，菜单关闭")
  // Esc 取消
  await field("name").click()
  await input.fill("不要的")
  await input.press("Escape")
  check((await input.count()) === 0 && (await field("name").getAttribute("data-value")) === "张三 Zhang 测试", "Esc 取消输入")
  // 单选、复选
  await act(() => field("gender", 1).click(), /已填写表单/)
  await page.waitForFunction(() => document.querySelectorAll('[data-page="0"] [data-name="gender"]')[1]?.dataset.checked === "true")
  check((await field("gender", 0).getAttribute("data-checked")) === "false", "单选框：选“女”，“男”取消")
  await act(() => field("agree").click(), /已填写表单/)
  await page.waitForFunction(() => document.querySelector('[data-page="0"] [data-name="agree"]')?.dataset.checked === "true")
  check(true, "复选框勾选")
  // 多行
  await field("memo").click()
  const ta = page.getByTestId("form-input")
  check((await ta.evaluate((e) => e.tagName)) === "TEXTAREA", "多行文本框用多行输入")
  await ta.fill("第一行备注\n第二行")
  await act(() => ta.press("Control+Enter"), /已填写表单/)
  await waitVal("memo", "第一行备注\n第二行")
  check(true, "多行文本框 Ctrl+Enter 提交")
  await page.waitForTimeout(300)
  await page.screenshot({ path: path.join(OUT, "29-表单填写后.png") })
  // 撤销、重做
  await act(() => page.keyboard.press("Control+z"), /撤销/)
  await waitVal("memo", "")
  check(true, "撤销：多行文本框清空")
  await act(() => page.keyboard.press("Control+y"), /重做/)
  await waitVal("memo", "第一行备注\n第二行")
  check(true, "重做")
  // 关掉高亮
  await page.getByTestId("form-highlight").uncheck()
  check(!(await field("name").getAttribute("class")).includes("hl"), "关掉高亮")
  await page.getByTestId("form-highlight").check()
  // 其他工具下没有表单层
  await page.getByTestId("tool-annot").click()
  check((await page.locator('[data-testid="form-field"]').count()) === 0 && (await page.getByTestId("form-bar").count()) === 0, "批注工具下不显示表单层")
  await page.getByTestId("tool-select").click()

  await act(() => page.keyboard.press("Control+s"), /已保存/)
  const doc = new mupdf.PDFDocument(fs.readFileSync(src))
  const ws = doc.loadPage(0).getWidgets()
  const w = (n) => ws.filter((x) => x.getName() === n)
  check(w("name")[0].getValue() === "张三 Zhang 测试" && w("dept")[0].getValue() === "Sales" && w("memo")[0].getValue() === "第一行备注\n第二行", "保存后：文字值")
  check(w("gender")[1].getObject().get("AS").asName() !== "Off" && w("agree")[0].getObject().get("AS").asName() !== "Off", "保存后：勾选状态")
  check(doc.loadPage(0).toDisplayList(true).toStructuredText("").asText().replace(/\s+/g, "").includes("张三Zhang测试"), "保存后：页面上中文不缺字")

  // 没有表单的文件不显示
  await page.goto(`${BASE}/?open=${encodeURIComponent(work)}`)
  await page.waitForSelector('[data-page="0"] canvas[data-rendered]')
  await page.waitForTimeout(300)
  check((await page.getByTestId("form-bar").count()) === 0, "没有表单的文件不显示表单提示")
}
if (part("表单：创建、修改、删除；导入导出、重置、固化")) {
  const mupdf = await import("mupdf")
  const src = path.join(OUT, `建表单-${Date.now()}.pdf`)
  fs.copyFileSync(path.join(ROOT, "testdata/samples/01-通知-混合字体.pdf"), src)
  await page.goto(`${BASE}/?open=${encodeURIComponent(src)}`)
  await page.waitForSelector('[data-page="0"] canvas[data-rendered]')
  await page.getByTestId("tool-form").click()
  await page.getByTestId("form-tool-bar").waitFor()
  check((await page.getByTestId("form-import").isDisabled()) && (await page.getByTestId("form-flatten").isDisabled()), "没有表单时数据按钮不可用")
  await page.getByTestId("zoom").selectOption("fit-page")
  await page.waitForTimeout(300)
  const pb = await page.locator('[data-page="0"]').boundingBox()
  const k = pb.width / 612
  const at = (x, y) => [pb.x + x * k, pb.y + y * k]
  const boxes = (name) => page.locator(`[data-page="0"] [data-testid="form-box"]${name ? `[data-name="${name}"]` : ""}`)
  const drag = async (a, b) => {
    await page.mouse.move(...a)
    await page.mouse.down()
    await page.mouse.move(...b, { steps: 8 })
    await page.mouse.up()
  }

  // 文本框：点一下添加，改名称、默认值、必填
  await page.getByTestId("form-add-text").click()
  check((await page.getByTestId("form-hint").innerText()).includes("添加文本框"), "提示怎么添加")
  await act(() => page.mouse.click(...at(100, 560)), /已添加文本框/)
  await page.getByTestId("form-props").waitFor()
  check((await page.getByTestId("form-prop-name").inputValue()) === "文本1", "新文本框自动命名“文本1”并选中")
  await page.getByTestId("form-prop-name").fill("姓名")
  await act(() => page.getByTestId("form-prop-name").press("Enter"), /已修改表单域/)
  await page.waitForSelector('[data-page="0"] [data-testid="form-box"][data-name="姓名"]')
  check(true, "改名称")
  await page.getByTestId("form-prop-value").fill("张三")
  await act(() => page.getByTestId("form-prop-value").press("Enter"), /已修改表单域/)
  await act(() => page.getByTestId("form-prop-required").check(), /已修改表单域/)
  check((await boxes("姓名").getAttribute("class")).includes("req"), "设为必填：框变红")
  // 复选框、单选按钮（选中单选按钮时再加的放进同一组）
  await page.getByTestId("form-add-checkbox").click()
  await act(() => page.mouse.click(...at(100, 660)), /已添加复选框/)
  await page.getByTestId("form-add-radio").click()
  await act(() => page.mouse.click(...at(100, 690)), /已添加单选按钮/)
  await act(() => page.mouse.click(...at(140, 690)), /已添加单选按钮/)
  await boxes("单选组1").nth(1).waitFor({ timeout: 5000 }).catch(() => {}) // 等页面上的框刷新
  check((await boxes("单选组1").count()) === 2, "连续加的两个单选按钮是同一组")
  check((await page.getByTestId("form-prop-onstate").inputValue()) === "2", "第二个单选按钮的选中值是 2")
  // 下拉框：拖出一个框，改选项、默认值
  await page.getByTestId("form-add-combo").click()
  await act(() => drag(at(250, 655), at(400, 675)), /已添加下拉框/)
  await page.getByTestId("form-prop-options").fill("研发部\n销售部\n行政部")
  await act(() => page.getByTestId("form-prop-options").blur(), /已修改表单域/)
  await page.waitForFunction(() => document.querySelectorAll('[data-testid="form-prop-default"] option').length === 4)
  await act(() => page.getByTestId("form-prop-default").selectOption("销售部"), /已修改表单域/)
  await page.keyboard.press("Escape") // 结束添加
  check((await page.getByTestId("form-add-none").getAttribute("class")).includes("on"), "Esc 结束添加")
  check((await boxes().count()) === 5, "页面上 5 个表单域")
  await page.waitForTimeout(300)
  await page.screenshot({ path: path.join(OUT, "30-创建表单.png") })

  // 移动、缩放
  const b0 = await boxes("姓名").boundingBox()
  await act(() => drag([b0.x + 20, b0.y + 5], [b0.x + 20 + 60 * k, b0.y + 5 + 20 * k]), /已移动表单域/)
  await page.waitForTimeout(200)
  const b1 = await boxes("姓名").boundingBox()
  check(Math.abs(b1.x - b0.x - 60 * k) < 3 && Math.abs(b1.y - b0.y - 20 * k) < 3, "拖动移动文本框")
  const h = page.locator('[data-page="0"] [data-testid="form-box"][data-name="姓名"] [data-handle="rb"]')
  const hb = await h.boundingBox()
  await act(() => drag([hb.x + 4, hb.y + 4], [hb.x + 4 + 50 * k, hb.y + 4 + 10 * k]), /已移动表单域/)
  await page.waitForTimeout(200)
  const b2 = await boxes("姓名").boundingBox()
  check(Math.abs(b2.width - b1.width - 50 * k) < 3 && Math.abs(b2.height - b1.height - 10 * k) < 3, "拖右下角改大小")
  // 删除复选框
  await boxes("复选1").click()
  await act(() => page.keyboard.press("Delete"), /已删除表单域/)
  // 状态栏先更新，表单域的框随后才刷新
  await page.waitForFunction(() => document.querySelectorAll('[data-page="0"] [data-testid="form-box"]').length === 4, null, { timeout: 3000 }).catch(() => {})
  check((await boxes().count()) === 4 && (await boxes("复选1").count()) === 0, "Delete 删除复选框")
  await act(() => page.keyboard.press("Control+z"), /撤销/)
  await page.waitForFunction(() => document.querySelectorAll('[data-page="0"] [data-testid="form-box"]').length === 5)
  check(true, "撤销删除")

  // 切到“选择”工具填写
  await page.getByTestId("tool-select").click()
  await page.getByTestId("form-bar").waitFor()
  check((await page.getByTestId("form-bar").innerText()).includes("表单 5 项"), "选择工具：提示 5 个表单域")
  const fld = (name, i = 0) => page.locator(`[data-page="0"] [data-testid="form-field"][data-name="${name}"]`).nth(i)
  check((await fld("姓名").getAttribute("data-value")) === "张三", "默认值已填好")
  await fld("姓名").click()
  await page.getByTestId("form-input").fill("李四")
  await act(() => page.getByTestId("form-input").press("Enter"), /已填写表单/)
  await act(() => fld("复选1").click(), /已填写表单/)
  await act(() => fld("单选组1", 0).click(), /已填写表单/)

  // 导出、重置、导入
  await page.getByTestId("tool-form").click()
  const jsonOut = path.join(OUT, `表单数据-${Date.now()}.json`)
  const jsonIn = path.join(OUT, "导入的表单数据.json")
  fs.writeFileSync(jsonIn, JSON.stringify({ fields: { 姓名: "王五", 单选组1: "2", 复选1: false, 下拉1: "行政部", 不存在的域: "x" } }))
  page.on("dialog", (d) => d.accept(d.message().includes("导出") ? jsonOut : jsonIn))
  await act(() => page.getByTestId("form-export").click(), /已导出 4 个表单域的数据/)
  const ex = JSON.parse(fs.readFileSync(jsonOut, "utf8"))
  check(ex.fields.姓名 === "李四" && ex.fields.复选1 === true && ex.fields.单选组1 === "1" && ex.fields.下拉1 === "销售部", `导出的数据：${JSON.stringify(ex.fields)}`)
  await act(() => page.getByTestId("form-reset").click(), /已重置表单/)
  await page.getByTestId("tool-select").click()
  await page.waitForFunction(() => document.querySelector('[data-page="0"] [data-testid="form-field"][data-name="姓名"]')?.dataset.value === "张三")
  check((await fld("复选1").getAttribute("data-checked")) === "false" && (await fld("单选组1", 0).getAttribute("data-checked")) === "false", "重置：回到默认值")
  await page.getByTestId("tool-form").click()
  await act(() => page.getByTestId("form-import").click(), /已导入 4 个表单域的数据.*不存在的域/)
  await page.getByTestId("tool-select").click()
  await page.waitForFunction(() => document.querySelector('[data-page="0"] [data-testid="form-field"][data-name="姓名"]')?.dataset.value === "王五")
  check((await fld("单选组1", 1).getAttribute("data-checked")) === "true" && (await fld("下拉1").getAttribute("data-value")) === "行政部", "导入：值都填上了，文档里没有的域提示出来")
  page.removeAllListeners("dialog")
  await page.waitForTimeout(300)
  await page.screenshot({ path: path.join(OUT, "31-导入后.png") })
  await act(() => page.keyboard.press("Control+s"), /已保存/)
  {
    const doc = new mupdf.PDFDocument(fs.readFileSync(src))
    const ws = doc.loadPage(0).getWidgets()
    const names = [...new Set(ws.map((w) => w.getName()))].sort().join(",")
    check(ws.length === 5 && names === ["下拉1", "单选组1", "复选1", "姓名"].sort().join(","), `保存后：5 个控件（${names}）`)
    check(ws.find((w) => w.getName() === "姓名").getValue() === "王五" && doc.loadPage(0).toDisplayList(true).toStructuredText("").asText().includes("王五"), "保存后：值和外观")
  }

  // 固化
  await page.getByTestId("tool-form").click()
  await page.getByTestId("form-flatten").click()
  await page.getByTestId("form-flatten-dialog").waitFor()
  check(await page.getByTestId("form-flatten-all").isChecked(), "固化默认全部页面")
  await act(() => page.getByTestId("form-flatten-ok").click(), /已固化 5 个表单域/)
  await page.waitForFunction(() => !document.querySelector('[data-testid="form-box"]'))
  await page.waitForFunction(() => document.querySelector('[data-testid="form-import"]')?.disabled)
  check(true, "固化后没有表单域了")
  await page.getByTestId("tool-select").click()
  check((await page.getByTestId("form-bar").count()) === 0, "选择工具下也不再提示表单")
  await act(() => page.keyboard.press("Control+z"), /撤销/)
  await page.getByTestId("form-bar").waitFor()
  check(true, "撤销固化：表单回来")
  await act(() => page.keyboard.press("Control+y"), /重做/)
  await act(() => page.keyboard.press("Control+s"), /已保存/)
  {
    const doc = new mupdf.PDFDocument(fs.readFileSync(src))
    check(doc.loadPage(0).getWidgets().length === 0 && doc.loadPage(0).toStructuredText("").asText().includes("王五"), "保存后：没有表单，填的字在页面里")
  }
}
if (part("损坏的文件")) {
  await fakeDrop()
  const BAD = path.join(ROOT, "testdata/manual/08-损坏文件")
  const dir = path.join(OUT, `坏文件-${Date.now()}`)
  fs.cpSync(BAD, dir, { recursive: true })
  const good = path.join(dir, "00-正常.pdf")
  fs.copyFileSync(path.join(ROOT, "testdata/samples/01-通知-混合字体.pdf"), good)
  const f = (n) => path.join(dir, fs.readdirSync(dir).find((x) => x.startsWith(n)))
  const open = async (...ns) => {
    await page.goto(`${BASE}/?` + ns.map((n) => "open=" + encodeURIComponent(n === "00" ? good : f(n))).join("&"))
  }
  const warn = () => page.getByTestId("warn").innerText().catch(() => "")
  const refuse = async (n, re) => {
    await open(n)
    await page.getByTestId("warn").waitFor()
    const w = await warn()
    check(re.test(w) && (await page.locator('[data-testid="viewer"]').count()) === 0, `${n}：${w}`)
  }
  await refuse("01", /打不开「01-空文件.pdf」.*0 字节/)
  await refuse("02", /看起来是图片/)
  await refuse("03", /看起来是网页/)
  await refuse("04", /损坏/)
  await refuse("08", /证书加密/)
  await page.goto(`${BASE}/?open=${encodeURIComponent(path.join(dir, "没有这个文件.pdf"))}`)
  await page.getByTestId("warn").waitFor()
  check(/找不到文件/.test(await warn()), "不存在的文件：" + (await warn()))

  await open("05")
  await page.waitForSelector('[data-page="0"] canvas[data-rendered]')
  check(true, "05 结尾缺失：能打开")
  await open("06")
  await page.waitForSelector('[data-page="0"] canvas[data-rendered]')
  check((await page.locator("[data-page]").count()) === 3 && /找回了 3 页/.test(await warn()), "06 页面清单丢失：" + (await warn()))
  await open("07")
  await page.waitForSelector('[data-page="0"] canvas[data-rendered]')
  await page.locator('[data-page="1"]').scrollIntoViewIfNeeded()
  await page.getByTestId("page-broken").waitFor()
  await page.locator('[data-page="2"]').scrollIntoViewIfNeeded()
  await page.waitForSelector('[data-page="2"] canvas[data-rendered]')
  check((await page.getByTestId("page-broken").count()) === 1, "07 第 2 页损坏：" + (await page.getByTestId("page-broken").innerText()) + "，其他页正常")
  await page.screenshot({ path: path.join(OUT, "53-一页损坏.png") })

  // 有一处读不出来的文件：改了要能存下来
  await open("10")
  await page.waitForSelector('[data-page="0"] canvas[data-rendered]')
  await page.getByTestId("tool-edit").click()
  await page.locator('[data-page="0"] .para').first().click()
  await page.keyboard.press("End")
  await page.keyboard.type(" OK")
  await act(() => page.keyboard.press("Control+Enter"), /./)
  await act(() => page.keyboard.press("Control+s"), /已保存/)
  check(/损坏内容.*已去掉/.test(await warn()), "10 有一处乱码：能保存，并提示：" + (await warn()))

  // 图形死循环：以前涂黑会让引擎崩溃，现在能看、能存，修改时提示
  const redact = async () => {
    await page.getByTestId("tool-redact").click()
    const pb = await page.locator('[data-page="0"]').boundingBox()
    await page.mouse.move(pb.x + 20, pb.y + 20)
    await page.mouse.down()
    await page.mouse.move(pb.x + 120, pb.y + 80, { steps: 4 })
    await page.mouse.up()
    await page.getByTestId("redact-apply").click()
    await page.getByTestId("redact-confirm").click()
  }
  await open("09")
  await page.waitForSelector('[data-page="0"] canvas[data-rendered]')
  await redact()
  await page.waitForFunction(() => /死循环/.test(document.querySelector('[data-testid="warn"]')?.textContent ?? ""))
  check((await page.getByTestId("crashed").count()) === 0, "09 图形死循环：" + (await warn()))

  // 引擎真的崩溃时（用模拟的）：只影响这一个文件，别的标签页里没保存的修改还在
  await page.addInitScript(() => {
    const post = Worker.prototype.postMessage
    Worker.prototype.postMessage = function (m, t) {
      if (window.__crash === m?.method) this.onmessage({ data: { seq: m.seq, error: "memory access out of bounds", fatal: true } })
      else if (window.__hang !== m?.method) post.call(this, m, t)
    }
  })
  await open("00", "09")
  const tabs = page.locator('[data-testid="tab"]')
  await tabs.nth(1).waitFor()
  await page.waitForSelector('[data-page="0"] canvas[data-rendered]')
  await tabs.nth(0).click()
  await page.waitForSelector('[data-page="0"] canvas[data-rendered]')
  await page.getByTestId("tool-edit").click()
  await page.locator('[data-page="0"] .para').first().click()
  await page.keyboard.press("End")
  await page.keyboard.type("改过")
  await act(() => page.keyboard.press("Control+Enter"), /./)
  await tabs.nth(1).click()
  await page.waitForSelector('[data-page="0"] canvas[data-rendered]')
  await page.evaluate(() => (window.__crash = "redact"))
  await redact()
  await page.getByTestId("crashed").waitFor()
  const ct = await page.getByTestId("crashed").innerText()
  check(/其他打开的文件不受影响/.test(ct) && !/没有保存/.test(ct), "引擎崩溃：" + ct.split("\n").filter(Boolean).slice(0, 2).join("，"))
  await page.screenshot({ path: path.join(OUT, "54-引擎出错.png") })
  await tabs.nth(0).click()
  await page.waitForSelector('[data-page="0"] canvas[data-rendered]')
  await act(() => page.keyboard.press("Control+s"), /已保存「00-正常.pdf」/)
  check(true, "另一个标签页里的修改照常能保存")
  await tabs.nth(1).click()
  await act(() => page.getByTestId("crash-reopen").click(), /已打开「09/)
  await page.waitForSelector('[data-page="0"] canvas[data-rendered]')
  check(true, "崩溃的文件可以重新打开")

  // 打开很久没反应的文件：可以取消。用拦截让引擎一直不答复
  await page.goto(`${BASE}/?open=${encodeURIComponent(good)}`)
  await page.waitForSelector('[data-page="0"] canvas[data-rendered]')
  await page.evaluate(() => (window.__hang = "open"))
  await page.evaluate((p) => window.__fileDrop(10, 10, [p]), f("05"))
  await page.getByTestId("opening").waitFor()
  await act(() => page.getByTestId("opening-cancel").click(), /已取消打开/)
  check((await tabs.count()) === 1, "打开时卡住：可以取消")

  // 工具箱：一个文件处理不了，不影响其他的
  await page.goto(BASE)
  await page.getByTestId("toolbox-btn").click()
  await page.evaluate((l) => window.__fileDrop(10, 10, l), [good, f("02"), f("07"), f("10")])
  await page.waitForFunction(() => document.querySelectorAll('[data-testid="tb-row"]').length === 3)
  await page.waitForTimeout(200)
  check(/「02-其实是图片.pdf」.*看起来是图片/.test(await page.getByTestId("tb-error").innerText()), "工具箱里加入坏文件：" + (await page.getByTestId("tb-error").innerText()))
  await page.getByTestId("tb-toimage").click()
  await page.getByTestId("tb-run").click()
  await page.waitForFunction(() => /^完成/.test(document.querySelector('[data-testid="tb-progress"]')?.textContent ?? ""), null, { timeout: 30000 })
  check(
    (await page.getByTestId("tb-result").count()) === 2 && /「07-第2页损坏.pdf」/.test(await page.getByTestId("tb-error").innerText()),
    "批量处理时一个文件出错，其他照常完成：" + (await page.getByTestId("tb-error").innerText()),
  )
  // 停止：已经生成的保留
  const big = path.join(dir, "大文件.pdf")
  fs.copyFileSync(path.join(ROOT, "testdata/samples/07-大文件-600页.pdf"), big)
  await page.getByTestId("tb-clear").click()
  await page.evaluate((l) => window.__fileDrop(10, 10, l), [big, good])
  await page.waitForFunction(() => document.querySelectorAll('[data-testid="tb-row"]').length === 2)
  await page.getByTestId("tb-run").click()
  await page.waitForFunction(() => /第 [3-9] \/ 600 页/.test(document.querySelector('[data-testid="tb-progress"]')?.textContent ?? ""))
  await page.getByTestId("tb-stop").click()
  await page.waitForFunction(() => /^已停止/.test(document.querySelector('[data-testid="tb-progress"]')?.textContent ?? ""))
  const made = fs.readdirSync(path.join(dir, "大文件_图片")).length
  check(made >= 3 && made < 100 && (await page.getByTestId("tb-stop").count()) === 0, `停止：${await page.getByTestId("tb-progress").innerText()}（文件夹里 ${made} 张）`)
}
if (part("链接")) {
  const src = path.join(OUT, `链接-${Date.now()}.pdf`)
  fs.copyFileSync(path.join(ROOT, "testdata/manual/08-链接.pdf"), src)
  await page.goto(`${BASE}/?open=${encodeURIComponent(src)}`)
  await page.waitForSelector('[data-page="0"] canvas[data-rendered]')
  const link = (title) => page.locator(`[data-page="0"] [data-testid="page-link"][title*="${title}"]`)
  await link("gov.cn").waitFor()
  check((await page.locator('[data-page="0"] [data-testid="page-link"]').count()) === 6, "第 1 页有 6 个链接")
  check((await link("跳到第 5 页").evaluate((e) => getComputedStyle(e).cursor)) === "pointer", "鼠标放在链接上变成手形，提示跳到第几页")
  check((await page.getByTestId("link-back").count()) === 0, "没跳转过时不显示「返回」")
  const top = () => page.getByTestId("viewer").evaluate((e) => e.scrollTop)
  await page.getByTestId("viewer").evaluate((e) => (e.scrollTop = 40))
  await act(() => link("跳到第 5 页").click(), /已跳到第 5 页/)
  // 第四章的标题在页面中间：跳过去后标题在窗口顶部附近
  await page.waitForSelector('[data-page="4"] canvas[data-rendered]')
  const gap = await page.evaluate(() => {
    const v = document.querySelector('[data-testid="viewer"]').getBoundingClientRect()
    return v.top - document.querySelector('[data-page="4"]').getBoundingClientRect().top
  })
  check(gap > 200, `跳到标题的位置，不只是页顶（离页顶 ${Math.round(gap)} 像素）`)
  await page.screenshot({ path: path.join(OUT, "51-链接跳转.png") })
  await page.keyboard.press("Alt+ArrowLeft")
  await page.waitForFunction(() => Math.abs(document.querySelector('[data-testid="viewer"]').scrollTop - 40) < 2)
  check(page.url().includes("open=") && (await page.getByTestId("link-back").count()) === 0, "Alt+← 回到原来的位置")
  await act(() => link("跳到第 3 页").click(), /已跳到第 3 页/)
  await page.getByTestId("link-back").click()
  await page.waitForFunction(() => Math.abs(document.querySelector('[data-testid="viewer"]').scrollTop - 40) < 2)
  check(true, "「返回」按钮回到原来的位置")
  // 从链接上开始拖动：选文字，不跳转
  const lb = await link("跳到第 2 页").boundingBox()
  await page.mouse.move(lb.x + 5, lb.y + lb.height / 2)
  await page.mouse.down()
  await page.mouse.move(lb.x + 120, lb.y + lb.height / 2, { steps: 5 })
  await page.mouse.up()
  await page.waitForSelector('[data-page="0"] .sel')
  check(Math.abs((await top()) - 40) < 2, "在链接上拖动是选取文字，不跳转")
  await page.keyboard.press("Escape")
  // 网址：先确认
  await link("gov.cn").click()
  await page.getByTestId("link-dialog").waitFor()
  check((await page.getByTestId("link-url").innerText()) === "https://www.gov.cn/", "点网址：先显示完整网址")
  await page.screenshot({ path: path.join(OUT, "52-打开网址.png") })
  await page.keyboard.press("Escape")
  check((await page.getByTestId("link-dialog").count()) === 0, "Esc 取消")
  await page.evaluate(() => (window.open = (u) => ((window.__opened = u), null)))
  await link("gov.cn").click()
  await page.getByTestId("link-open").click()
  await page.waitForFunction(() => window.__opened)
  check((await page.evaluate(() => window.__opened)) === "https://www.gov.cn/", "确认后打开")
  await link("notepad").click()
  check((await page.getByTestId("link-open").count()) === 0 && (await page.getByTestId("link-dialog").innerText()).includes("不能打开"), "指向本机程序的链接：不能打开")
  await act(() => page.getByTestId("link-copy").click(), /已复制链接地址/)
  // 转过方向的页面上链接也对得上
  const c = async () => {
    const l = await link("gov.cn").boundingBox()
    const g = await page.locator('[data-page="0"]').boundingBox()
    return [(l.x - g.x) / g.width, (l.y - g.y) / g.height, l.width < l.height]
  }
  const c0 = await c()
  await viewItem("rotate-btn")
  await page.waitForTimeout(300)
  const c1 = await c()
  check(!c0[2] && c1[2] && Math.abs(c1[1] - c0[0]) < 0.02, "旋转视图后链接位置正确")
  await page.locator(".menu-bg").click({ position: { x: 600, y: 600 } }) // 关掉「视图」菜单
  await page.getByTestId("tool-edit").click()
  check((await page.getByTestId("page-link").count()) === 0, "编辑工具下链接不挡文字")
  await page.getByTestId("tool-select").click()
}
if (part("带数字签名的文件")) {
  const mupdf = await import("mupdf")
  const orig = fs.readFileSync(path.join(ROOT, "testdata/manual/08-数字签名.pdf"))
  const src = path.join(OUT, `数字签名-${Date.now()}.pdf`)
  fs.writeFileSync(src, orig)
  const keeps = (f) => {
    const b = fs.readFileSync(f)
    return b.length >= orig.length && orig.every((x, i) => b[i] === x)
  }
  await page.goto(`${BASE}/?open=${encodeURIComponent(src)}`)
  await page.waitForSelector('[data-page="0"] canvas[data-rendered]')
  check(/1 个数字签名，保存时会保留/.test(await status()), "打开时提示有数字签名：" + (await status()))
  check((await page.getByTestId("form-bar").count()) === 0, "签名域不显示表单栏")
  // 涂黑（保不住签名的操作）
  await page.getByTestId("tool-redact").click()
  await page.getByTestId("redact-word").fill("办公室")
  await act(() => page.getByTestId("redact-mark").click(), /已标记/)
  await page.getByTestId("redact-apply").click()
  await page.getByTestId("redact-dialog").waitFor()
  await act(() => page.getByTestId("redact-confirm").click(), /已涂黑 \d+ 处/)
  await page.getByTestId("tool-select").click()
  // 涂黑后保存：先问，取消就不保存
  await page.keyboard.press("Control+s")
  await page.getByTestId("savesig-dialog").waitFor()
  check((await page.getByTestId("savesig-dialog").innerText()).includes("涂黑"), "涂黑后保存：提示签名会失效并说明原因")
  await page.getByTestId("savesig-cancel").click()
  check((await page.getByTestId("savesig-dialog").count()) === 0 && fs.readFileSync(src).equals(orig), "取消：文件没动")
  // 撤销涂黑后保存：不问，签名保留
  await act(() => page.keyboard.press("Control+z"), /撤销/)
  await act(() => page.keyboard.press("Control+s"), /已保存.*数字签名已保留/)
  check((await page.getByTestId("savesig-dialog").count()) === 0 && keeps(src), "直接保存：不弹窗，原文件内容原样保留（签名有效）")
  // 另存为：可以选保留签名或重新整理
  const as1 = path.join(OUT, "数字签名-保留.pdf")
  const as2 = path.join(OUT, "数字签名-重新整理.pdf")
  fs.rmSync(as1, { force: true })
  fs.rmSync(as2, { force: true })
  page.once("dialog", (d) => d.accept(as1))
  await page.keyboard.press("Control+Shift+s")
  await page.getByTestId("savesig-dialog").waitFor()
  await act(() => page.getByTestId("savesig-keep").click(), /已保存.*数字签名已保留/)
  check(fs.readFileSync(as1).subarray(0, orig.length).equals(orig), "另存为选「保留签名」：签名覆盖的内容没动")
  page.once("dialog", (d) => d.accept(as2))
  await page.keyboard.press("Control+Shift+s")
  await page.getByTestId("savesig-dialog").waitFor()
  await page.screenshot({ path: path.join(OUT, "50-另存为带签名文件.png") })
  await act(() => page.getByTestId("savesig-full").click(), /已保存.*数字签名已失效/)
  check(!fs.readFileSync(as2).subarray(0, orig.length).equals(orig) && new mupdf.PDFDocument(fs.readFileSync(as2)).countPages() === 1, "另存为选「重新整理文件」：整个文件重写")
  // 重新整理后就当没有签名了，再保存不再问
  await act(() => page.keyboard.press("Control+s"), /已保存/)
  check(!(await status()).includes("数字签名已"), "重新整理后再保存：不再提数字签名")
}
if (part("文字识别（OCR）")) {
  await fakeDrop()
  const mupdf = await import("mupdf")
  const src = path.join(OUT, `扫描件-${Date.now()}.pdf`)
  fs.copyFileSync(path.join(ROOT, "testdata/samples/04-扫描件.pdf"), src)
  await page.goto(`${BASE}/?open=${encodeURIComponent(src)}`)
  await page.waitForSelector('[data-page="0"] canvas[data-rendered]')
  const st = await (await fetch(BASE + "/api/ocr/status")).json()
  if (!st.available) {
    console.log("  - 跳过：没有 OCR 文件（scripts/fetch-ocr.sh build/ocr linux）")
  } else {
    // 识别前搜不到
    await page.keyboard.press("Control+f")
    await page.getByTestId("search-input").fill("王五")
    await page.getByTestId("search-input").press("Enter")
    await page.waitForFunction(() => /没有找到/.test(document.querySelector('[data-testid="search-info"]')?.innerText ?? ""))
    check(true, "识别前搜不到「王五」：" + (await page.getByTestId("search-info").innerText()))
    await page.keyboard.press("Escape")

    // 框选识别：标题那一行
    await page.getByTestId("ocr-btn").click()
    await page.getByTestId("ocr-area").click()
    await page.getByTestId("ocr-bar").waitFor()
    {
      const c = await page.locator('[data-page="0"] canvas').boundingBox()
      await page.mouse.move(c.x + c.width * 0.2, c.y + c.height * 0.06)
      await page.mouse.down()
      await page.mouse.move(c.x + c.width * 0.8, c.y + c.height * 0.115, { steps: 5 })
      await page.mouse.up()
    }
    await page.getByTestId("ocr-text").waitFor({ timeout: 60000 })
    const areaText = await page.getByTestId("ocr-text").inputValue()
    check(areaText.replace(/\s/g, "") === "扫描件测试第1页", "框选标题识别：" + JSON.stringify(areaText))
    check((await page.getByTestId("ocr-box").count()) === 1, "页面上显示识别框")
    await page.screenshot({ path: path.join(OUT, "43-框选识别.png") })
    await page.getByTestId("ocr-text").fill("扫描件测试 第一页")
    await act(() => page.getByTestId("ocr-copy").click(), /已复制 8 个字/)
    check((await page.evaluate(() => navigator.clipboard.readText())) === "扫描件测试 第一页", "复制的是改过的文字")
    check(!(await page.title()).startsWith("●"), "框选识别不改文档")
    await page.keyboard.press("Escape")
    check((await page.getByTestId("ocr-text").count()) === 0 && (await page.getByTestId("ocr-bar").count()) === 1, "Esc 先关结果")
    // 框一段：行尾句号不丢，段内不断行
    {
      const c = await page.locator('[data-page="0"] canvas').boundingBox()
      await page.mouse.move(c.x + c.width * 0.084, c.y + c.height * 0.2256)
      await page.mouse.down()
      await page.mouse.move(c.x + c.width * 0.94, c.y + c.height * 0.356, { steps: 5 })
      await page.mouse.up()
    }
    await page.getByTestId("ocr-text").waitFor({ timeout: 60000 })
    const paraText = await page.getByTestId("ocr-text").inputValue()
    check(paraText.split("\n").length === 2 && /环境）。$/m.test(paraText) && paraText.endsWith("仍有提升空间。") && paraText.includes("OCR"), "框选两段：" + JSON.stringify(paraText))
    // 识别后编辑：改几个字后转成真实文字，再用「编辑文字」修改
    await page.getByTestId("ocr-text").fill(paraText.replace("OCR识别率", "文字识别率"))
    await act(() => page.getByTestId("ocr-convert").click(), /已转成可编辑文字：2 段/)
    check((await page.getByTestId("ocr-text").count()) === 0 && (await page.title()).startsWith("●"), "转换后结果框关闭，文档变为未保存：" + (await status()))
    await page.waitForSelector('[data-page="0"] canvas[data-rendered$="|1"]')
    await page.screenshot({ path: path.join(OUT, "45-转成可编辑文字.png") })
    await page.getByTestId("tool-edit").click()
    await page.locator('[data-page="0"] .para[aria-label*="根据第三方测试报告"]').click()
    await ta.waitFor()
    check((await ta.innerText()).includes("对于扫描件，文字识别率约为96%"), "转成的文字可以用「编辑文字」点开修改")
    await ta.fill((await ta.innerText()).replace("仍有提升空间", "还能提高"))
    await act(() => page.getByTestId("para-apply").click(), /已修改/)
    await act(() => page.keyboard.press("Control+z"), /撤销/)
    await act(() => page.keyboard.press("Control+z"), /撤销/)
    check(!(await page.title()).startsWith("●"), "撤销两步回到原样")
    await page.getByTestId("tool-select").click()
    await act(() => page.getByTestId("tool-edit").click(), /这一页没有可以编辑的文字/)
    check(true, "扫描页上用「编辑文字」：提示先转成文字")
    await page.getByTestId("ocr-btn").click()
    await page.getByTestId("ocr-area").click()
    await page.keyboard.press("Escape")
    check((await page.getByTestId("ocr-bar").count()) === 0, "再按 Esc 退出框选识别")

    await page.getByTestId("ocr-btn").click()
    await page.getByTestId("ocr-pages").click()
    await page.getByTestId("ocr-dialog").waitFor()
    await page.waitForFunction(() => !document.querySelector('[data-testid="ocr-go"]')?.disabled)
    check(await page.getByTestId("ocr-all").isChecked(), "默认识别全部页")
    check(await page.getByTestId("ocr-skip").isChecked(), "默认跳过已有文字的页")
    await page.screenshot({ path: path.join(OUT, "40-OCR对话框.png") })
    const s0 = await seq()
    await page.getByTestId("ocr-go").click()
    await page.getByTestId("ocr-progress").waitFor()
    await page.screenshot({ path: path.join(OUT, "41-OCR进度.png") })
    await page.waitForFunction(
      (s0) => Number(document.querySelector('[data-testid="status"]').dataset.seq) > s0 && /已识别第 1-2 页/.test(document.querySelector('[data-testid="status"]').innerText),
      s0,
      { timeout: 60000 },
    )
    check(true, await status())
    check((await page.getByTestId("ocr-progress").count()) === 0, "进度框关闭")
    check((await page.title()).startsWith("●"), "文档变为未保存")
    await page.keyboard.press("Control+f")
    await page.getByTestId("search-input").fill("王五")
    await page.getByTestId("search-input").press("Enter")
    await page.waitForFunction(() => /\d+ \/ 4$/.test(document.querySelector('[data-testid="search-info"]')?.innerText ?? ""))
    check(true, "识别后搜到「王五」：" + (await page.getByTestId("search-info").innerText()))
    await page.screenshot({ path: path.join(OUT, "42-OCR后搜索.png") })
    await page.keyboard.press("Escape")

    // 再点识别：都已识别过，提示
    await page.getByTestId("ocr-btn").click()
    await page.getByTestId("ocr-pages").click()
    await page.getByTestId("ocr-dialog").waitFor()
    await page.waitForFunction(() => !document.querySelector('[data-testid="ocr-go"]')?.disabled)
    await page.getByTestId("ocr-go").click()
    await page.getByTestId("ocr-err").waitFor()
    check((await page.getByTestId("ocr-err").innerText()).includes("已经有文字"), "全都识别过时提示：" + (await page.getByTestId("ocr-err").innerText()))
    // 删除当前页的文字层
    await page.getByTestId("ocr-current").check()
    await act(() => page.getByTestId("ocr-remove").click(), /已删除 1 页的 OCR 文字层/)
    check(true, await status())
    await act(() => page.keyboard.press("Control+z"), /撤销/)
    // 缩略图选两页 → 识别按钮带入“选中的页”
    await page.getByTestId("side-thumbs").click().catch(() => {})
    const thumbs = page.locator("[data-thumb]")
    if ((await thumbs.count()) >= 2) {
      await thumbs.nth(0).click()
      await thumbs.nth(1).click({ modifiers: ["Shift"] })
      await thumbs.nth(1).click({ button: "right" })
      await page.getByTestId("pg-ocr").click()
      await page.getByTestId("ocr-dialog").waitFor()
      check(await page.getByTestId("ocr-picked").isChecked(), "缩略图多选后右键「文字识别」：范围是选中的 2 页")
      await page.getByTestId("ocr-skip").uncheck()
      const s1 = await seq()
      await page.getByTestId("ocr-go").click()
      await page.getByTestId("ocr-progress").waitFor()
      await page.getByTestId("ocr-cancel").click()
      await page.waitForFunction((s1) => Number(document.querySelector('[data-testid="status"]').dataset.seq) > s1 && /已取消/.test(document.querySelector('[data-testid="status"]').innerText), s1, {
        timeout: 60000,
      })
      check(/已取消，已识别第 1 页/.test(await status()), "中途停止：已识别的页保留：" + (await status()))
    } else check(false, "缩略图没找到")
    await act(() => page.keyboard.press("Control+s"), /已保存/)
    {
      const doc = new mupdf.PDFDocument(fs.readFileSync(src))
      const txt = [0, 1].map((i) => doc.loadPage(i).toStructuredText("").asText().replace(/\s+/g, ""))
      check(txt.every((x) => x.includes("为贯彻落实年度工作部署")) && txt.every((x) => (x.match(/王五/g) ?? []).length === 2), "保存后：两页都有文字层，文字不重复")
    }

    // 工具箱批量识别：扫描件生成 _OCR.pdf，本来有文字的文件跳过
    const S = (n) => path.join(ROOT, "testdata/samples", n)
    const TB = path.join(OUT, "toolbox-ocr")
    fs.rmSync(TB, { recursive: true, force: true })
    fs.mkdirSync(TB, { recursive: true })
    await page.goto(BASE)
    await page.getByTestId("empty-toolbox").click()
    await page.getByTestId("toolbox").waitFor()
    const rows = page.getByTestId("tb-row")
    await page.evaluate((p) => window.__fileDrop(10, 10, p), [S("04-扫描件.pdf"), S("01-通知-混合字体.pdf")])
    await rows.nth(1).waitFor()
    await page.getByTestId("tb-ocr").click()
    await page.waitForFunction(() => !document.querySelector('[data-testid="tb-run"]')?.disabled)
    check((await page.getByTestId("tb-ocr-skip").isChecked()) && (await page.getByTestId("tb-ocr-missing").count()) === 0, "工具箱 OCR：默认跳过已有文字的页")
    page.on("dialog", (d) => d.accept(TB))
    await page.getByTestId("tb-ocr-dir").click()
    page.removeAllListeners("dialog")
    await page.getByTestId("tb-run").click()
    await page.waitForFunction(() => /完成|没有生成/.test(document.querySelector('[data-testid="tb-progress"]')?.textContent ?? ""), null, { timeout: 90000 })
    const prog = await page.getByTestId("tb-progress").innerText()
    check(/生成 1 个文件，识别 2 页/.test(prog) && /1 个文件已经有文字/.test(prog), "工具箱 OCR：" + prog)
    await page.screenshot({ path: path.join(OUT, "44-工具箱OCR.png") })
    const out = path.join(TB, "04-扫描件_OCR.pdf")
    check(fs.existsSync(out) && !fs.existsSync(path.join(TB, "01-通知-混合字体_OCR.pdf")), "只生成扫描件的 _OCR.pdf")
    if (fs.existsSync(out)) {
      const doc = new mupdf.PDFDocument(fs.readFileSync(out))
      const txt = [0, 1].map((i) => doc.loadPage(i).toStructuredText("").asText().replace(/\s+/g, ""))
      check(doc.countPages() === 2 && txt.every((x) => x.includes("为贯彻落实年度工作部署")), "生成的文件两页都能搜到文字")
    }
  }
}
if (part("格式转换：PDF 转图片、PDF 转文字、图片转 PDF")) {
  await fakeDrop()
  const S = (n) => path.join(ROOT, "testdata/samples", n)
  const CV = path.join(OUT, "convert")
  fs.rmSync(CV, { recursive: true, force: true })
  fs.mkdirSync(CV, { recursive: true })
  const mupdf = await import("mupdf")
  await page.goto(BASE)
  await page.getByTestId("empty-toolbox").click()
  await page.getByTestId("toolbox").waitFor()
  const rows = page.getByTestId("tb-row")
  // 点「开始」并等这一次的结果（上一次的结果先做标记，免得误认）
  const run = async () => {
    await page.evaluate(() => document.querySelectorAll('[data-testid="tb-result"],[data-testid="tb-error"]').forEach((e) => (e.dataset.stale = "1")))
    await page.getByTestId("tb-run").click()
    await page.waitForFunction(
      () =>
        document.querySelector('[data-testid="tb-result"]:not([data-stale]),[data-testid="tb-error"]:not([data-stale])') &&
        !document.querySelector('[data-testid="tb-run"]').disabled,
      null,
      { timeout: 60000 },
    )
  }
  page.on("dialog", (d) => d.accept(CV))
  await page.evaluate((p) => window.__fileDrop(10, 10, p), [S("03-双栏.pdf"), S("08-横向纵向混排.pdf")])
  await rows.nth(1).waitFor()

  // PDF 转图片：每个文件一个文件夹，文件名「第N页.png」
  await page.getByTestId("tb-toimage").click()
  await page.getByTestId("tb-conv-dir").click()
  await page.getByTestId("tb-dpi").selectOption("72")
  await run()
  const d1 = path.join(CV, "08-横向纵向混排_图片")
  const imgs = fs.existsSync(d1) ? fs.readdirSync(d1).sort() : []
  check(imgs.join("|") === "第1页.png|第2页.png" && fs.existsSync(path.join(CV, "03-双栏_图片", "第1页.png")), `PDF 转图片：每个文件一个文件夹（${imgs.join("、")}）`)
  if (imgs.length) {
    const im = new mupdf.Image(fs.readFileSync(path.join(d1, "第1页.png")))
    const b = new mupdf.PDFDocument(fs.readFileSync(S("08-横向纵向混排.pdf"))).loadPage(0).getBounds()
    check(Math.abs(im.getWidth() - (b[2] - b[0])) < 1 && Math.abs(im.getHeight() - (b[3] - b[1])) < 1, `72 DPI：${im.getWidth()}×${im.getHeight()}，和页面大小一样`)
  }
  check((await page.getByTestId("tb-result").count()) === 2 && (await page.getByTestId("tb-result").first().innerText()).includes("（文件夹）"), "结果列出两个文件夹")
  // 再转一次：文件夹自动编号
  await page.getByTestId("tb-fmt-jpg").check()
  await page.getByTestId("tb-conv-range-on").check()
  await page.getByTestId("tb-conv-range").fill("2")
  await rows.nth(0).getByTestId("tb-remove").click()
  await run()
  const d2 = path.join(CV, "08-横向纵向混排_图片 (2)")
  check(fs.existsSync(d2) && fs.readdirSync(d2).join() === "第2页.jpg" && fs.readFileSync(path.join(d2, "第2页.jpg"))[0] === 0xff, "JPG、只转第 2 页、新文件夹自动编号「(2)」")
  // 不建文件夹：「原文件名_第N页」放在一起
  await page.getByTestId("tb-own-folder").uncheck()
  await run()
  check(fs.existsSync(path.join(CV, "08-横向纵向混排_第2页.jpg")), "不建文件夹时文件名「原文件名_第2页.jpg」")
  await page.getByTestId("tb-conv-range").fill("5")
  await run()
  check((await page.getByTestId("tb-error").innerText()).includes("范围"), "页码超出：" + (await page.getByTestId("tb-error").innerText()))
  await page.screenshot({ path: path.join(OUT, "45-PDF转图片.png") })

  // PDF 转文字：一个 TXT，加页码；扫描件提示先做 OCR
  await page.getByTestId("tb-totext").click()
  await page.getByTestId("tb-conv-range").fill("1-2")
  await page.evaluate((p) => window.__fileDrop(10, 10, p), [S("02-表格.pdf"), S("04-扫描件.pdf")])
  await rows.nth(2).waitFor()
  await page.getByTestId("tb-conv-range-on").evaluate((e) => e.closest("div").querySelector('input[value="all"]').click())
  await run()
  const prog = await page.getByTestId("tb-progress").innerText()
  check(/导出 3 个文件/.test(prog) && /2 页没有文字.*OCR/.test(prog), "PDF 转文字：" + prog)
  const t = fs.existsSync(path.join(CV, "02-表格.txt")) ? fs.readFileSync(path.join(CV, "02-表格.txt")) : Buffer.alloc(0)
  check(t[0] === 0xef && t.toString().includes("序号\t项目名称\t数量") && t.toString().includes("\r\n"), "TXT：UTF-8 BOM、表格用 Tab、Windows 换行")
  await page.getByTestId("tb-txt-perpage").check()
  await run()
  const td = path.join(CV, "08-横向纵向混排_文字")
  check(fs.existsSync(td) && fs.readdirSync(td).sort().join() === "第1页.txt,第2页.txt", "每页一个 TXT，放进「原文件名_文字」文件夹")
  await page.screenshot({ path: path.join(OUT, "46-PDF转文字.png") })

  // 图片转 PDF：拖入的全是图片时自动切换；排序、拖动、删除
  const ID = path.join(CV, "图片")
  fs.mkdirSync(ID)
  const mk = (w, h) => {
    const pix = new mupdf.Pixmap(mupdf.ColorSpace.DeviceRGB, [0, 0, w, h], false)
    pix.clear(200)
    return pix
  }
  fs.writeFileSync(path.join(ID, "图10.png"), mk(300, 200).asPNG())
  fs.writeFileSync(path.join(ID, "图2.jpg"), mk(200, 300).asJPEG(80))
  fs.writeFileSync(path.join(ID, "说明.txt"), "x")
  const webp = await page.evaluate(() => {
    const c = document.createElement("canvas")
    c.width = 120
    c.height = 80
    c.getContext("2d").fillRect(0, 0, 60, 40)
    return c.toDataURL("image/webp").split(",")[1]
  })
  fs.writeFileSync(path.join(ID, "图1.webp"), Buffer.from(webp, "base64"))
  await page.getByTestId("tb-merge").click()
  await page.evaluate((p) => window.__fileDrop(10, 10, p), ["图10.png", "图2.jpg", "图1.webp"].map((n) => path.join(ID, n)))
  const cells = page.getByTestId("tb-image")
  await cells.nth(2).waitFor()
  const cnames = async () => (await cells.locator(".cname").allInnerTexts()).map((t) => t.replace(/^\d+\s*/, ""))
  check((await page.getByTestId("tb-img-name").count()) === 1 && (await cnames()).join("|") === "图10.png|图2.jpg|图1.webp", "拖入的全是图片：自动切到「图片转 PDF」")
  check(await cells.nth(2).locator("img").evaluate((i) => i.complete && i.naturalWidth > 0), "WebP 也有缩略图")
  await page.getByTestId("tb-img-sort").click()
  check((await cnames()).join("|") === "图1.webp|图2.jpg|图10.png", "按文件名排序（数字按大小）")
  const cw = (await cells.nth(2).boundingBox()).width
  await cells.nth(0).dragTo(cells.nth(2), { targetPosition: { x: cw - 8, y: 40 } })
  check((await cnames()).join("|") === "图2.jpg|图10.png|图1.webp", "拖动调整顺序：" + (await cnames()).join("、"))
  await page.evaluate((p) => window.__fileDrop(10, 10, p), [path.join(ID, "说明.txt"), S("01-通知-混合字体.pdf")])
  await page.waitForTimeout(300)
  check((await cells.count()) === 3 && (await page.getByTestId("tb-img-name").count()) === 1, "拖入文本文件忽略；PDF 不进图片列表")
  check((await page.getByTestId("tb-img-name").inputValue()) === "图2_等3张.pdf", "默认文件名「图2_等3张.pdf」")
  await page.getByTestId("tb-img-size").selectOption("image")
  await run()
  const outPdf = path.join(ID, "图2_等3张.pdf")
  if (fs.existsSync(outPdf)) {
    const d = new mupdf.PDFDocument(fs.readFileSync(outPdf))
    const sz = [0, 1, 2].map((i) => d.loadPage(i).getBounds().slice(2).map(Math.round).join("×"))
    check(d.countPages() === 3 && sz.join(",") === "150×225,225×150,90×60", "保存在第一张图片的文件夹，页面和图片一样大：" + sz.join("、"))
  } else check(false, "没有生成 " + outPdf + " " + (await page.getByTestId("tb-progress").innerText()))
  await cells.nth(1).getByTestId("tb-img-remove").click()
  await page.getByTestId("tb-img-size").selectOption("a4")
  await page.getByTestId("tb-img-margin").selectOption("10")
  await run()
  {
    const d = new mupdf.PDFDocument(fs.readFileSync(path.join(ID, "图2_等2张.pdf")))
    check(d.countPages() === 2 && Math.round(d.loadPage(1).getBounds()[2]) === 842, "移除一张后：2 页 A4，横图用横向")
  }
  await page.screenshot({ path: path.join(OUT, "47-图片转PDF.png") })
  await page.getByTestId("tb-img-clear").click()
  check((await cells.count()) === 0, "清空图片列表")
  page.removeAllListeners("dialog")
}

if (part("PDF 转 Word")) {
  await fakeDrop()
  const S = (n) => path.join(ROOT, "testdata/samples", n)
  const WD = path.join(OUT, "word")
  fs.rmSync(WD, { recursive: true, force: true })
  fs.mkdirSync(WD, { recursive: true })
  const { execFileSync } = await import("node:child_process")
  const docXml = (f) => execFileSync("unzip", ["-p", f, "word/document.xml"], { maxBuffer: 64 << 20 }).toString()
  await page.goto(BASE)
  await page.getByTestId("empty-toolbox").click()
  await page.getByTestId("toolbox").waitFor()
  page.on("dialog", (d) => d.accept(WD))
  await page.getByTestId("tb-toword").click()
  check((await page.locator("h2").first().innerText()) === "PDF 转 Word", "工具箱里有「PDF 转 Word」")
  await page.evaluate((p) => window.__fileDrop(10, 10, p), [S("03-双栏.pdf"), S("02-表格.pdf"), S("10-红章.pdf"), S("04-扫描件.pdf")])
  await page.getByTestId("tb-row").nth(3).waitFor()
  // 这里没有 Microsoft Word：只能用内置方式
  await page.getByTestId("tb-word-nomsword").waitFor()
  check((await page.getByTestId("tb-word-ms").isDisabled()) && (await page.getByTestId("tb-word-builtin").isChecked()), "没有 Microsoft Word 时只能用内置方式")
  await page.getByTestId("tb-conv-dir").click()
  await page.getByTestId("tb-run").click()
  await page.waitForFunction(() => /完成|出错/.test(document.querySelector('[data-testid="tb-progress"]')?.textContent ?? "") || document.querySelector('[data-testid="tb-error"]'), null, { timeout: 60000 })
  const prog = await page.getByTestId("tb-progress").innerText()
  check(/生成 4 个 Word 文件/.test(prog) && /2 页是扫描件.*OCR/.test(prog), "PDF 转 Word：" + prog)
  const names = fs.readdirSync(WD).sort()
  check(names.join("|") === "02-表格.docx|03-双栏.docx|04-扫描件.docx|10-红章.docx", "生成「原文件名.docx」：" + names.join("、"))
  if (names.length === 4) {
    const two = docXml(path.join(WD, "03-双栏.docx"))
    check(two.includes("双栏排版示例") && two.includes('w:num="2"') && two.includes('w:type="column"'), "双栏：Word 分栏，左栏写完换栏")
    const tbl = docXml(path.join(WD, "02-表格.docx"))
    check(tbl.includes("<w:tbl>") && tbl.includes("笔记本电脑") && (tbl.match(/<w:tr>/g) ?? []).length === 5, "表格转成 Word 表格（5 行）")
    const red = docXml(path.join(WD, "10-红章.docx"))
    check((red.match(/<wp:anchor /g) ?? []).length === 4 && red.includes("2026年12月4日"), "红章：4 个印章浮在原来的位置，下面的日期还是文字")
    check((docXml(path.join(WD, "04-扫描件.docx")).match(/<wp:inline /g) ?? []).length === 2, "扫描件：每页一张图片")
  }
  const res = page.getByTestId("tb-result")
  check((await res.count()) === 4 && (await res.nth(1).innerText()).includes("1 页 · 3 段文字、1 个表格"), "结果列表：" + (await res.nth(1).innerText()).replace(/\s+/g, " "))
  // 再转一次：只转第 1 页，同名文件自动编号
  await page.getByTestId("tb-conv-range-on").check()
  await page.getByTestId("tb-conv-range").fill("1")
  for (let i = 0; i < 3; i++) await page.getByTestId("tb-row").nth(0).getByTestId("tb-remove").click()
  await page.getByTestId("tb-run").click()
  await page.waitForFunction(() => /生成 1 个/.test(document.querySelector('[data-testid="tb-progress"]')?.textContent ?? ""), null, { timeout: 60000 })
  check(fs.existsSync(path.join(WD, "04-扫描件 (2).docx")) && (docXml(path.join(WD, "04-扫描件 (2).docx")).match(/<wp:inline /g) ?? []).length === 1, "只转第 1 页；同名文件自动编号「(2)」")
  await page.screenshot({ path: path.join(OUT, "49-PDF转Word.png") })
  page.removeAllListeners("dialog")
}

if (part("Office 转 PDF")) {
  await fakeDrop()
  const OF = path.join(OUT, "office")
  fs.rmSync(OF, { recursive: true, force: true })
  fs.mkdirSync(OF, { recursive: true })
  const SRC = path.join(ROOT, "testdata/manual/07-Office")
  for (const n of ["通知.docx", "采购清单.xlsx", "工作汇报.pptx"]) fs.copyFileSync(path.join(SRC, n), path.join(OF, n))
  fs.writeFileSync(path.join(OF, "坏.xlsx"), "PK\x03\x04garbage")
  const mupdf = await import("mupdf")
  const engines = (await (await fetch(`${BASE}/api/office`)).json()).engines
  await page.goto(BASE)
  // 工具箱没开时拖入的全是 Office 文件：自动打开「Office 转 PDF」
  await page.evaluate((p) => window.__fileDrop(10, 10, p), ["通知.docx", "采购清单.xlsx", "工作汇报.pptx", "坏.xlsx"].map((n) => path.join(OF, n)))
  const rows = page.getByTestId("tb-office-row")
  await rows.nth(3).waitFor()
  check((await page.getByTestId("toolbox").isVisible()) && (await page.locator("h2").first().innerText()) === "Office 转 PDF", "拖入 Office 文件：自动打开工具箱的「Office 转 PDF」")
  const kinds = await rows.locator(".badge").allInnerTexts()
  check(kinds.join("|") === "Word|Excel|PowerPoint|Excel", "按扩展名识别 Word、Excel、PowerPoint：" + kinds.join("、"))
  await page.evaluate((p) => window.__fileDrop(10, 10, p), [path.join(OF, "通知.docx")])
  await page.waitForTimeout(200)
  check((await rows.count()) === 4, "同一个文件不重复加入：" + (await rows.locator("b").allInnerTexts()).join("、"))
  if (!engines.length) {
    await page.getByTestId("tb-office-none").waitFor()
    check(await page.getByTestId("tb-run").isDisabled(), "没装 Office / WPS / LibreOffice：提示安装，不能转换（本机没有 LibreOffice，跳过转换测试）")
  } else {
    const opts = await page.getByTestId("tb-office-engine").locator("option").allInnerTexts()
    check(opts[0].startsWith("自动") && opts.some((o) => o.startsWith("LibreOffice")), "检测到转换程序：" + opts.join("、"))
    page.on("dialog", (d) => d.accept(path.join(OF, "out")))
    fs.mkdirSync(path.join(OF, "out"))
    await page.getByTestId("tb-office-dir").click()
    page.removeAllListeners("dialog")
    await page.getByTestId("tb-run").click()
    await page.waitForFunction(() => /完成/.test(document.querySelector('[data-testid="tb-progress"]')?.textContent ?? ""), null, { timeout: 180000 })
    const prog = await page.getByTestId("tb-progress").innerText()
    check(/生成 3 个 PDF，1 个失败/.test(prog), "转换：" + prog)
    const err = await page.getByTestId("tb-office-err").innerText()
    check(err.includes("文件打不开"), "坏文件显示原因：" + err)
    const pages = (n) => new mupdf.PDFDocument(fs.readFileSync(path.join(OF, "out", n))).countPages()
    const got = ["通知.pdf", "采购清单.pdf", "工作汇报.pdf"].map((n) => (fs.existsSync(path.join(OF, "out", n)) ? pages(n) : 0))
    check(got[0] === 2 && got[1] === 2 && got[2] === 3, `Word 2 页、Excel 2 个工作表 2 页、PPT 3 页：${got.join("、")}`)
    check(!fs.existsSync(path.join(OF, "out", "坏.pdf")), "失败的文件不留下空的 PDF")
    {
      const doc = new mupdf.PDFDocument(fs.readFileSync(path.join(OF, "out", "通知.pdf")))
      const t = doc.loadPage(0).toStructuredText("").asText().replace(/\s+/g, "")
      check(t.includes("关于开展文档处理效率提升工作的通知") && t.includes("笔记本电脑"), "转换后的文字可以搜索（中文不缺字）")
    }
    const res = await page.getByTestId("tb-result").locator("b").allInnerTexts()
    check(res.join("|") === "通知.pdf|采购清单.pdf|工作汇报.pdf" && (await page.getByTestId("tb-result").first().innerText()).includes("2 页"), "结果列出生成的 PDF 和页数")
    // 再点一次：只转换失败的那个
    await page.getByTestId("tb-run").click()
    await page.waitForFunction(() => /完成/.test(document.querySelector('[data-testid="tb-progress"]')?.textContent ?? "") && !document.querySelector('[data-testid="tb-run"]').disabled, null, { timeout: 60000 })
    check(/生成 0 个 PDF，1 个失败/.test(await page.getByTestId("tb-progress").innerText()) && !fs.existsSync(path.join(OF, "out", "通知 (2).pdf")) && (await page.getByTestId("tb-result").count()) === 3, "再点「开始转换」只转换失败的文件，之前的结果还在")
    await page.screenshot({ path: path.join(OUT, "48-Office转PDF.png") })
    await page.getByTestId("tb-result").first().getByTestId("tb-open").click()
    await page.waitForSelector('[data-page="0"] canvas[data-rendered]')
    check((await page.getByTestId("tab").count()) >= 1, "打开转换结果")
  }
}

if (part("使用说明")) {
  await page.goto(BASE + "/")
  await page.getByTestId("help-btn").waitFor()
  await page.keyboard.press("F1")
  const help = page.frameLocator('[data-testid="help"] iframe')
  await help.locator("h1").waitFor()
  const r = await help.locator("html").evaluate((h) => ({
    pics: [...h.querySelectorAll("img")].filter((i) => i.naturalWidth > 0).length,
    all: h.querySelectorAll("figure").length,
    dead: [...h.querySelectorAll("nav a")].filter((a) => !h.querySelector(a.getAttribute("href"))).length,
    left: /\{\{/.test(h.innerHTML.replace(/base64,[^"]+/g, "")),
    text: h.innerText,
  }))
  const version = /const Version = "([^"]+)"/.exec(fs.readFileSync(path.resolve(import.meta.dirname, "../../main.go"), "utf8"))[1]
  check(r.pics === r.all && r.pics >= 6 && !r.dead && !r.left, `F1 打开，${r.pics} 张图都能显示，目录 ${r.dead ? "有" : "没有"}失效的链接`)
  check(r.text.includes("版本 " + version + " "), "说明里的版本号和程序一致：" + version)
  await page.screenshot({ path: path.join(OUT, "49-使用说明.png") })
  await help.locator("h1").click()
  await page.keyboard.press("Escape")
  await page.getByTestId("help").waitFor({ state: "detached" })
  check(true, "焦点在说明里时按 Esc 也能关闭")
  await page.getByTestId("about-btn").click()
  await page.getByTestId("about-help").click()
  check(await page.getByTestId("help").isVisible(), "从「关于」打开")
  await page.getByTestId("help-close").click()
}

lap()
check(!mine.size, "计划的部分都运行了" + [...mine].join("、"))
await browser.close()
console.log(fails ? `\n失败 ${fails} 项` : "\n全部通过")
process.exit(fails ? 1 : 0)
