// 大文件性能：打开、首屏、翻页、跳到末页、缩略图、全文搜索、编辑、保存的用时，以及浏览器进程内存（MB）。
// 用法：先 python3 testdata/gen_large.py 生成大文件、启动 devserver，再 npm run test:perf [pdf...]
// 不给文件时测 testdata/large/ 下的全部文件。
import { createRequire } from "node:module"
const { chromium } = createRequire(import.meta.url)("playwright")
import fs from "node:fs"
import path from "node:path"
import { execSync } from "node:child_process"
const BASE = "http://127.0.0.1:34115"
const LARGE = path.resolve(import.meta.dirname, "../../testdata/large")
const files = process.argv.length > 2 ? process.argv.slice(2).map((f) => path.resolve(f)) : fs.readdirSync(LARGE).filter((f) => f.endsWith(".pdf")).map((f) => path.join(LARGE, f))
const browser = await chromium.launch()
const rss = () => {
  // 所有 chromium 进程 RSS 合计（MB）
  const out = execSync("ps -eo rss,comm | grep -i chrom || true").toString()
  return Math.round(out.split("\n").filter(Boolean).reduce((s, l) => s + Number(l.trim().split(/\s+/)[0]), 0) / 1024)
}
for (const src of files) {
  const work = path.join(path.dirname(src), `perf-${Date.now()}.pdf`)
  fs.copyFileSync(src, work)
  const ctx = await browser.newContext({ viewport: { width: 1536, height: 864 } })
  const page = await ctx.newPage()
  page.on("pageerror", (e) => console.log("PAGE ERROR", e.message))
  page.on("console", (m) => m.type() === "error" && console.log("CONSOLE", m.text()))
  const seq = () => page.getByTestId("status").getAttribute("data-seq").then(Number)
  async function act(fn, re, timeout = 300000) {
    const s0 = await seq()
    await fn()
    await page.waitForFunction(([s0, src]) => {
      const el = document.querySelector('[data-testid="status"]')
      return Number(el.dataset.seq) > s0 && new RegExp(src).test(el.innerText)
    }, [s0, re.source], { timeout })
  }
  const r = {}
  console.log("==", path.basename(src), (fs.statSync(src).size / 1048576).toFixed(1) + "MB")
  let t = Date.now()
  await page.goto(`${BASE}/?open=${encodeURIComponent(work)}`)
  await page.waitForSelector('[data-page="0"] canvas[data-rendered]', { timeout: 120000 })
  r.open = Date.now() - t
  console.log("  open", r.open)
  const n = await page.locator("[data-page]").count()
  r.rssOpen = rss()
  console.log("  rssOpen", r.rssOpen)
  // 连续滚动：一页页往下滚 30 次，看每次渲染的平均时间
  t = Date.now()
  for (let i = 1; i <= 30; i++) {
    await page.locator(`[data-page="${i}"]`).scrollIntoViewIfNeeded()
    await page.waitForSelector(`[data-page="${i}"] canvas[data-rendered]`, { timeout: 60000 })
  }
  r.scroll30 = Date.now() - t
  console.log("  scroll30", r.scroll30)
  t = Date.now()
  await page.getByTestId("page-input").fill(String(n))
  await page.getByTestId("page-input").press("Enter")
  await page.waitForSelector(`[data-page="${n - 1}"] canvas[data-rendered]`, { timeout: 60000 })
  r.jumpEnd = Date.now() - t
  console.log("  jumpEnd", r.jumpEnd)
  t = Date.now()
  await page.getByTestId("side-thumbs").click()
  await page.waitForSelector(`[data-thumb] img, [data-thumb] canvas`, { timeout: 60000 })
  r.thumbs = Date.now() - t
  console.log("  thumbs", r.thumbs)
  // 搜索：全文扫一遍（找不到的词）
  await page.keyboard.press("Control+f")
  t = Date.now()
  await act(async () => {
    await page.getByTestId("search-input").fill("不存在的词语")
    await page.getByTestId("search-input").press("Enter")
  }, /没有找到/)
  r.searchAll = Date.now() - t
  console.log("  searchAll", r.searchAll)
  t = Date.now()
  await act(async () => {
    await page.getByTestId("search-input").fill("第 2 页")
    await page.getByTestId("search-input").press("Enter")
  }, /找到/)
  r.search2 = Date.now() - t
  console.log("  search2", r.search2)
  await page.getByTestId("search-input").press("Escape")
  r.rssSearch = rss()
  console.log("  rssSearch", r.rssSearch)
  // 编辑第 1 页的一个段落
  await page.getByTestId("page-input").fill("1")
  await page.getByTestId("page-input").press("Enter")
  await page.getByTestId("tool-edit").click()
  await page.waitForSelector('[data-page="0"] .para', { timeout: 60000 })
  t = Date.now()
  await page.locator('[data-page="0"] .para').last().click()
  const ta = page.getByTestId("para-editor")
  await ta.waitFor()
  await ta.fill((await ta.innerText()) + "（已修改）")
  await act(() => ta.press("Control+Enter"), /已修改/)
  r.edit = Date.now() - t
  console.log("  edit", r.edit)
  t = Date.now()
  await act(() => page.keyboard.press("Control+s"), /已保存/)
  r.save = Date.now() - t
  console.log("  save", r.save)
  r.rssSave = rss()
  console.log("  rssSave", r.rssSave)
  r.size = (fs.statSync(work).size / 1048576).toFixed(1) + "MB"
  console.log("  size", r.size)
  console.log(JSON.stringify({ pages: n, ...r }))
  await page.screenshot({ path: work.replace(/\.pdf$/, ".png") })
  await ctx.close()
  fs.rmSync(work)
}
await browser.close()
