// 水印、页码 / 页眉页脚的设置：当前文档的对话框和工具箱共用一份，下次打开还是上次的设置。
import type { HeaderFooterSpec, WatermarkSpec } from "../engine/stamp.ts"
import { readFile } from "./backend"
import type { FontChoice } from "./types"

export interface WatermarkForm {
  type: "text" | "image"
  text: string
  fontId: string
  size: number
  color: string // #rrggbb
  imagePath: string
  imageWidth: number // 占页面宽度的百分比
  opacity: number // 不透明度百分比
  angle: number
  tile: boolean
  behind: boolean
}

export interface HFForm {
  pnFormat: string // 页码格式（模板），空 = 不加页码
  pnPos: number // 页码位置：0–5（页眉左中右、页脚左中右）
  header: string[]
  footer: string[]
  fontId: string
  size: number
  color: string
  marginV: number // 毫米
  marginH: number // 毫米
  start: number
  skipFirst: boolean
}

export const PN_FORMATS = [
  { label: "1、2、3", t: "{页码}" },
  { label: "- 1 -", t: "- {页码} -" },
  { label: "第 1 页", t: "第 {页码} 页" },
  { label: "第 1 页 共 N 页", t: "第 {页码} 页 共 {总页数} 页" },
  { label: "1 / N", t: "{页码} / {总页数}" },
  { label: "不加页码", t: "" },
]
export const SLOT_NAMES = ["页眉左侧", "页眉中间", "页眉右侧", "页脚左侧", "页脚中间", "页脚右侧"]
export const TOKENS = ["{页码}", "{总页数}", "{文件名}", "{日期}"]

const WM_DEFAULT: WatermarkForm = {
  type: "text",
  text: "内部资料",
  fontId: "",
  size: 60,
  color: "#808080",
  imagePath: "",
  imageWidth: 40,
  opacity: 30,
  angle: 45,
  tile: false,
  behind: false,
}
const HF_DEFAULT: HFForm = {
  pnFormat: "第 {页码} 页 共 {总页数} 页",
  pnPos: 4,
  header: ["", "", ""],
  footer: ["", "", ""],
  fontId: "",
  size: 10.5,
  color: "#000000",
  marginV: 15,
  marginH: 25,
  start: 1,
  skipFirst: false,
}

function load<T extends object>(key: string, def: T): T {
  try {
    const v = JSON.parse(localStorage.getItem(key) ?? "null")
    if (v && typeof v === "object") return { ...def, ...v }
  } catch {
    /* 没有保存过或浏览器存储不可用 */
  }
  return { ...def }
}

export const wmForm: WatermarkForm = $state(load("pdftool.watermark", WM_DEFAULT))
export const hfForm: HFForm = $state(load("pdftool.headerfooter", HF_DEFAULT))

/** 记住这次的设置（应用 / 生成之后调用） */
export function rememberForms() {
  try {
    localStorage.setItem("pdftool.watermark", JSON.stringify(wmForm))
    localStorage.setItem("pdftool.headerfooter", JSON.stringify(hfForm))
  } catch {
    /* 存不了就算了 */
  }
}

/** 字体还没选（或上次选的字体这台电脑上没有）时的默认字体：水印用黑体类，页眉页脚用宋体 */
export function ensureFonts(fonts: FontChoice[]) {
  if (!fonts.length) return
  const find = (re: RegExp) => fonts.find((f) => re.test(f.name) || re.test(f.family))?.id
  const cjk = fonts.find((f) => f.cjk)?.id ?? fonts[0].id
  if (!fonts.some((f) => f.id === wmForm.fontId)) wmForm.fontId = find(/^(微软雅黑|Microsoft YaHei|黑体|SimHei)$/i) ?? cjk
  if (!fonts.some((f) => f.id === hfForm.fontId)) hfForm.fontId = find(/^(宋体|SimSun)$/i) ?? cjk
}

const rgb = (hex: string): [number, number, number] => {
  const m = hex.match(/^#?([0-9a-f]{2})([0-9a-f]{2})([0-9a-f]{2})$/i)
  return m ? [parseInt(m[1], 16) / 255, parseInt(m[2], 16) / 255, parseInt(m[3], 16) / 255] : [0, 0, 0]
}
const pt = (mm: number) => (mm * 72) / 25.4
const clamp = (v: number, a: number, b: number) => Math.min(b, Math.max(a, Number(v) || 0))

export function wmSpec(f: WatermarkForm = wmForm): WatermarkSpec {
  return {
    type: f.type,
    text: f.text,
    fontId: f.fontId,
    size: clamp(f.size, 4, 400),
    color: rgb(f.color),
    imageWidth: clamp(f.imageWidth, 1, 100) / 100,
    opacity: clamp(f.opacity, 1, 100) / 100,
    angle: Number(f.angle) || 0,
    tile: f.tile,
    behind: f.behind,
  }
}

/** count：应用范围里的页数（算 {总页数}） */
export function hfSpec(fileName: string, count: number, f: HFForm = hfForm): HeaderFooterSpec {
  const slots = [...f.header, ...f.footer].map((t) => t ?? "")
  if (f.pnFormat && f.pnPos >= 0 && f.pnPos < 6) slots[f.pnPos] = [slots[f.pnPos].trim(), f.pnFormat].filter(Boolean).join("  ")
  const start = Math.max(0, Math.floor(Number(f.start) || 0))
  const d = new Date()
  const p2 = (n: number) => String(n).padStart(2, "0")
  return {
    slots,
    fontId: f.fontId,
    size: clamp(f.size, 4, 72),
    color: rgb(f.color),
    marginV: pt(clamp(f.marginV, 0, 200)),
    marginH: pt(clamp(f.marginH, 0, 200)),
    start,
    total: start + count - 1,
    fileName: fileName.replace(/\.pdf$/i, ""),
    date: `${d.getFullYear()}-${p2(d.getMonth() + 1)}-${p2(d.getDate())}`,
  }
}

/** 页眉页脚的应用范围：去掉首页（如果勾选了"首页不加"） */
export function hfPages(pages: number[], f: HFForm = hfForm): number[] {
  return f.skipFirst ? pages.filter((p) => p !== 0) : pages
}

// 水印图片：按路径缓存文件内容；每次交给 Worker 时复制一份（交出去的 ArrayBuffer 会失效）
const imageCache = new Map<string, ArrayBuffer>()
export async function wmImage(f: WatermarkForm = wmForm): Promise<ArrayBuffer | undefined> {
  if (f.type !== "image" || !f.imagePath) return undefined
  let b = imageCache.get(f.imagePath)
  if (!b) {
    b = await readFile(f.imagePath)
    imageCache.set(f.imagePath, b)
  }
  return b.slice(0)
}
