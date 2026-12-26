// 生成使用说明：驱动程序截图，嵌进 docs/使用说明.src.html，输出单个文件 frontend/public/help.html。
// 界面变了以后重跑：先 npm run build、启动 devserver、生成过测试样本，再 node scripts/gen-help.mjs
import { createRequire } from "node:module"
import fs from "node:fs"
import path from "node:path"
const { chromium } = createRequire(import.meta.url)("playwright")

const root = path.resolve(import.meta.dirname, "..")
const BASE = process.env.BASE ?? "http://127.0.0.1:34115"
const work = path.join(root, "testdata/out/help")
fs.rmSync(work, { recursive: true, force: true })
fs.mkdirSync(work, { recursive: true })
const copy = (from, to) => {
  const p = path.join(work, to)
  fs.copyFileSync(path.join(root, "testdata/samples", from), p)
  return p
}
const notice = copy("01-通知-混合字体.pdf", "通知.pdf")
const book = copy("07-大文件-600页.pdf", "工作手册.pdf")

const browser = await chromium.launch()
const page = await browser.newPage({ viewport: { width: 1280, height: 760 }, deviceScaleFactor: 1.5 })
const shots = {}
const shot = async (name, clip) => {
  await page.waitForTimeout(400)
  shots[name] = await page.screenshot({ type: "jpeg", quality: 78, clip })
  fs.writeFileSync(path.join(work, name + ".jpg"), shots[name])
}
const open = async (...files) => {
  await page.goto(`${BASE}/?${files.map((f) => "open=" + encodeURIComponent(f)).join("&")}`)
  await page.waitForSelector("canvas[data-rendered]", { timeout: 30000 })
  // 左侧面板打开，看得见缩略图
  if (!(await page.getByTestId("side-thumbs").isVisible().catch(() => false))) {
    await page.getByTestId("view-btn").click()
    await page.getByTestId("sidebar-btn").click()
    await page.keyboard.press("Escape")
    await page.locator(".menu-bg").click().catch(() => {})
  }
}

await open(notice)
await shot("main")

await page.getByTestId("tool-edit").click()
await page.locator('[data-page="0"] .para[aria-label*="特别提醒"]').click()
await page.getByTestId("para-editor").waitFor()
await shot("edit")
await page.keyboard.press("Escape")

await page.getByTestId("tool-redact").click()
await page.getByTestId("redact-word").fill("王五")
await page.getByTestId("redact-mark").click()
await page.getByTestId("redact-word").fill("120万元")
await page.getByTestId("redact-mark").click()
await shot("redact")

await page.getByText("清除标记").click()
await page.getByTestId("tool-annot").click()
await page.getByTestId("annot-highlight").click()
const para = await page.locator('[data-page="0"] canvas').boundingBox()
await page.mouse.move(para.x + para.width * 0.13, para.y + para.height * 0.2)
await page.mouse.down()
await page.mouse.move(para.x + para.width * 0.7, para.y + para.height * 0.2, { steps: 8 })
await page.mouse.up()
await shot("annot")

await page.addInitScript(() => (window.onbeforeunload = null))
await open(book)
const thumbs = page.locator("[data-thumb]")
await thumbs.nth(1).click()
await thumbs.nth(3).click({ modifiers: ["Control"] })
await thumbs.nth(3).click({ button: "right" })
await page.getByTestId("pg-menu").waitFor()
await shot("pages")
await page.keyboard.press("Escape")
await page.mouse.click(700, 400)

await page.getByTestId("toolbox-btn").click()
await page.getByTestId("toolbox").waitFor()
await shot("toolbox")
await browser.close()

const version = /const Version = "([^"]+)"/.exec(fs.readFileSync(path.join(root, "main.go"), "utf8"))[1]
let html = fs.readFileSync(path.join(root, "docs/使用说明.src.html"), "utf8").replaceAll("{{version}}", version)
html = html.replace(/\{\{shot:(\w+)\}\}/g, (_, n) => {
  if (!shots[n]) throw new Error("没有截图 " + n)
  return `<img alt="" width="1280" height="760" src="data:image/jpeg;base64,${shots[n].toString("base64")}">`
})
fs.mkdirSync(path.join(root, "frontend/public"), { recursive: true })
fs.writeFileSync(path.join(root, "frontend/public/help.html"), html)
console.log(`help.html ${(html.length / 1024).toFixed(0)} KB，${Object.keys(shots).length} 张截图`)
