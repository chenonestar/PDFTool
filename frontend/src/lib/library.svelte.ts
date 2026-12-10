// 签名库、图章库：列表缓存，以及把图片整理成透明背景的 PNG（去白底、裁掉四周空白）
import { libAdd, libDelete, libList, readFile, type LibItem, type LibKind } from "./backend"

export const library = $state({ signatures: [] as LibItem[], stamps: [] as LibItem[], loaded: false })

export async function loadLibrary(force = false) {
  if (library.loaded && !force) return
  const [s, t] = await Promise.all([libList("signatures"), libList("stamps")])
  library.signatures = s
  library.stamps = t
  library.loaded = true
}

export async function addToLibrary(kind: LibKind, name: string, png: Blob): Promise<string> {
  const saved = await libAdd(kind, name, png)
  library[kind] = await libList(kind)
  return saved
}

export async function removeFromLibrary(kind: LibKind, name: string) {
  library[kind] = await libDelete(kind, name)
}

/** 读一张图片文件（路径来自文件对话框） */
export async function decodeImageFile(path: string): Promise<ImageBitmap> {
  const buf = await readFile(path)
  try {
    return await createImageBitmap(new Blob([buf]))
  } catch {
    throw new Error("图片无法读取（支持 PNG、JPEG、BMP、GIF）")
  }
}

/**
 * 整理图片：removeWhite 时把接近白色的背景变透明（扫描的签名、红章）；
 * 再裁掉四周完全透明的部分，留 pad 像素边。返回 PNG。
 */
export async function cleanImage(src: CanvasImageSource & { width: number; height: number }, removeWhite: boolean, pad = 4): Promise<Blob> {
  const w = src.width
  const h = src.height
  const c = document.createElement("canvas")
  c.width = w
  c.height = h
  const g = c.getContext("2d", { willReadFrequently: true })!
  g.drawImage(src, 0, 0)
  const data = g.getImageData(0, 0, w, h)
  const px = data.data
  if (removeWhite) {
    // 亮度 > 235 全透明，200–235 之间渐变，边缘不会有白边
    for (let i = 0; i < px.length; i += 4) {
      const l = 0.299 * px[i] + 0.587 * px[i + 1] + 0.114 * px[i + 2]
      const s = Math.max(px[i], px[i + 1], px[i + 2]) - Math.min(px[i], px[i + 1], px[i + 2]) // 彩色（红章）不算白
      if (s > 60) continue
      const k = l >= 235 ? 0 : l <= 200 ? 1 : (235 - l) / 35
      px[i + 3] = Math.round(px[i + 3] * k)
    }
    g.putImageData(data, 0, 0)
  }
  let x0 = w
  let y0 = h
  let x1 = -1
  let y1 = -1
  for (let y = 0; y < h; y++)
    for (let x = 0; x < w; x++)
      if (px[(y * w + x) * 4 + 3] > 8) {
        if (x < x0) x0 = x
        if (x > x1) x1 = x
        if (y < y0) y0 = y
        if (y > y1) y1 = y
      }
  if (x1 < 0) throw new Error("图片是空白的")
  x0 = Math.max(0, x0 - pad)
  y0 = Math.max(0, y0 - pad)
  x1 = Math.min(w - 1, x1 + pad)
  y1 = Math.min(h - 1, y1 + pad)
  const out = document.createElement("canvas")
  out.width = x1 - x0 + 1
  out.height = y1 - y0 + 1
  out.getContext("2d")!.drawImage(c, x0, y0, out.width, out.height, 0, 0, out.width, out.height)
  return new Promise((resolve, reject) => out.toBlob((b) => (b ? resolve(b) : reject(new Error("生成图片失败"))), "image/png"))
}

/** 图片有没有透明的地方（有的话就不去白底） */
export function hasAlpha(src: CanvasImageSource & { width: number; height: number }): boolean {
  const c = document.createElement("canvas")
  const k = Math.min(1, 400 / Math.max(src.width, src.height))
  c.width = Math.max(1, Math.round(src.width * k))
  c.height = Math.max(1, Math.round(src.height * k))
  const g = c.getContext("2d", { willReadFrequently: true })!
  g.drawImage(src, 0, 0, c.width, c.height)
  const px = g.getImageData(0, 0, c.width, c.height).data
  for (let i = 3; i < px.length; i += 4) if (px[i] < 250) return true
  return false
}

const pad2 = (n: number) => String(n).padStart(2, "0")
export const stamp = (d = new Date()) => `${d.getFullYear()}${pad2(d.getMonth() + 1)}${pad2(d.getDate())}-${pad2(d.getHours())}${pad2(d.getMinutes())}${pad2(d.getSeconds())}`
export const today = (d = new Date()) => `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`
