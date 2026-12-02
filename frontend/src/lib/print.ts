// 浏览器打印：把页面渲染成图片，按每页的实际尺寸排进一个只在打印时显示的区域，
// 再调用 window.print()。WebView2 / Chromium 的打印流程适配各种打印机驱动，
// 并提供打印预览、打印机、页码、份数、方向、缩放等选项。
import type { Engine } from "./engine"
import type { Rect4 } from "./types"

/** 解析 "1-3, 5, 8-" 这样的页码范围（页码从 1 开始），返回从 0 开始的页序号；格式不对返回 null */
export function parseRange(text: string, total: number): number[] | null {
  const out = new Set<number>()
  const parts = text.replace(/，/g, ",").split(",").map((s) => s.trim()).filter(Boolean)
  if (!parts.length) return null
  for (const part of parts) {
    const m = part.match(/^(\d*)\s*[-－~]\s*(\d*)$/) ?? part.match(/^(\d+)$/)
    if (!m) return null
    const a = m[1] ? Number(m[1]) : 1
    const b = m.length > 2 ? (m[2] ? Number(m[2]) : total) : a
    if (a < 1 || b < a || a > total) return null
    for (let p = a; p <= Math.min(b, total); p++) out.add(p - 1)
  }
  return [...out].sort((x, y) => x - y)
}

let cleanup: (() => void) | null = null

/**
 * 准备好打印内容后调用 window.print()。
 * 打印对话框关闭后（afterprint 事件）清理；下一次打印开始前也会先清理上一次的残留。
 */
export async function browserPrint(
  engine: Engine,
  docId: number,
  bounds: Rect4[],
  pages: number[],
  dpi: number,
  onprogress: (done: number, total: number) => void,
  cancelled: () => boolean,
): Promise<boolean> {
  cleanup?.()
  const root = document.createElement("div")
  root.id = "print-root"
  const style = document.createElement("style")
  const urls: string[] = []
  // 每种页面尺寸一个命名页（@page），这样横向、纵向混排的文件每页都按自己的尺寸打印
  const sizes = new Map<string, string>()
  const rules: string[] = []
  cleanup = () => {
    root.remove()
    style.remove()
    for (const u of urls) URL.revokeObjectURL(u)
    window.removeEventListener("afterprint", onAfter)
    cleanup = null
  }
  const onAfter = () => cleanup?.()

  for (let k = 0; k < pages.length; k++) {
    if (cancelled()) {
      cleanup()
      return false
    }
    const i = pages[k]
    const b = bounds[i]
    const w = +(b[2] - b[0]).toFixed(2)
    const h = +(b[3] - b[1]).toFixed(2)
    const key = `${w}x${h}`
    let name = sizes.get(key)
    if (!name) {
      name = `pp${sizes.size}`
      sizes.set(key, name)
      rules.push(`@page ${name} { size: ${w}pt ${h}pt; margin: 0; }`)
    }
    const r = await engine.renderImage(docId, i, dpi / 72, "jpeg", 0, 90)
    const url = URL.createObjectURL(new Blob([r.bytes as BlobPart], { type: "image/jpeg" }))
    urls.push(url)
    const page = document.createElement("div")
    page.className = "print-page"
    page.style.cssText = `page:${name};width:${w}pt;height:${h}pt`
    const img = document.createElement("img")
    img.src = url
    img.alt = ""
    page.appendChild(img)
    root.appendChild(page)
    await img.decode().catch(() => {})
    onprogress(k + 1, pages.length)
  }
  style.textContent = rules.join("\n")
  document.head.appendChild(style)
  document.body.appendChild(root)
  window.addEventListener("afterprint", onAfter)
  window.print()
  return true
}
