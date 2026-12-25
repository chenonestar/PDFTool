// Go 后端访问：二进制数据走 /api/（AssetServer Handler），对话框、窗口控制走 Wails 绑定。
// 在普通浏览器（开发服务器）里没有 Wails 绑定时退回到简单的替代方式。

interface WailsApp {
  OpenPDFDialog(): Promise<string[] | null>
  SaveAsDialog(name: string): Promise<string>
  SetTitle(t: string): Promise<void>
  SetDirty(d: boolean): Promise<void>
  ConfirmQuit(): Promise<void>
  OpenImageDialog(): Promise<string>
  SaveImageDialog(name: string): Promise<string>
  OpenImagesDialog(title: string): Promise<string[] | null>
  OpenOfficeDialog(title: string): Promise<string[] | null>
  PickPDFDialog(title: string): Promise<string>
  SavePDFDialog(title: string, name: string): Promise<string>
  PickFolderDialog(title: string): Promise<string>
  RevealInFolder(path: string): Promise<void>
  OpenWithDefault(path: string): Promise<void>
  OpenURL(url: string): Promise<void>
  OpenJSONDialog(title: string): Promise<string>
  SaveJSONDialog(title: string, name: string): Promise<string>
}
interface WailsRuntime {
  EventsOn(name: string, cb: (...data: unknown[]) => void): () => void
  OnFileDrop(cb: (x: number, y: number, paths: string[]) => void, useDropTarget: boolean): void
  OnFileDropOff(): void
  ClipboardGetText?(): Promise<string>
}
const wails = (): WailsApp | undefined => (window as unknown as { go?: { main?: { App?: WailsApp } } }).go?.main?.App
const runtime = (): WailsRuntime | undefined => (window as unknown as { runtime?: WailsRuntime }).runtime

export const inWails = () => !!wails()

export interface Settings {
  backupDays: number
  defaultZoom: string // "fit-width" | "fit-page" | 数字字符串
  editMode: boolean
  sidebar: boolean
  zoomStep: number
}

export async function readFile(path: string): Promise<ArrayBuffer> {
  const r = await fetch("/api/file?path=" + encodeURIComponent(path))
  if (!r.ok) throw new Error(`无法打开文件：${await r.text()}`)
  return r.arrayBuffer()
}

export async function saveFile(path: string, bytes: Uint8Array): Promise<{ backup: string }> {
  const r = await fetch("/api/save?path=" + encodeURIComponent(path), { method: "POST", body: bytes as BodyInit })
  if (!r.ok) throw new Error(`保存失败：${await r.text()}`)
  return r.json()
}

export async function startupFiles(): Promise<string[]> {
  const r = await fetch("/api/startup")
  return r.ok ? r.json() : []
}

export async function getSettings(): Promise<Settings> {
  return (await fetch("/api/settings")).json()
}

export async function saveSettings(s: Settings): Promise<Settings> {
  const r = await fetch("/api/settings", { method: "POST", body: JSON.stringify(s) })
  if (!r.ok) throw new Error(`保存设置失败：${await r.text()}`)
  return r.json()
}

export async function recentFiles(): Promise<string[]> {
  const r = await fetch("/api/recent")
  return r.ok ? r.json() : []
}

export async function addRecent(path: string): Promise<string[]> {
  const r = await fetch("/api/recent?path=" + encodeURIComponent(path), { method: "POST" })
  return r.ok ? r.json() : []
}

/** 从最近列表删除一个文件；不给 path 时清空整个列表 */
export async function removeRecent(path?: string): Promise<string[]> {
  const r = await fetch("/api/recent" + (path ? "?path=" + encodeURIComponent(path) : ""), { method: "DELETE" })
  return r.ok ? r.json() : []
}

export async function pickPDFs(): Promise<string[]> {
  const w = wails()
  if (w) return (await w.OpenPDFDialog()) ?? []
  const p = prompt("输入 PDF 文件的完整路径（开发模式）")
  return p ? [p] : []
}

export async function pickSavePath(defaultName: string): Promise<string | null> {
  const w = wails()
  if (w) return (await w.SaveAsDialog(defaultName)) || null
  return prompt("另存为：输入完整路径（开发模式）", defaultName)
}

export function setTitle(t: string) {
  document.title = t
  wails()?.SetTitle(t)
}

/** 告诉 Go 端是否有未保存的文档（关闭窗口时用） */
export function setDirty(d: boolean) {
  wails()?.SetDirty(d)
}

/** 用户确认后退出程序 */
export function confirmQuit() {
  const w = wails()
  if (w) w.ConfirmQuit()
  else window.close()
}

/** 订阅 Go 端事件（close-requested）。浏览器模式下没有这些事件。 */
export function onEvent(name: string, cb: (...data: unknown[]) => void): () => void {
  return runtime()?.EventsOn(name, cb) ?? (() => {})
}

/**
 * 拖进窗口的文件的完整路径（只有 Windows 版有）。
 * 必须由页面调用 Wails 的 OnFileDrop：它在 drop 事件里把文件交给 WebView2 取得路径，
 * 不注册的话 Go 端收不到任何拖放消息。
 */
export function onFileDrop(cb: (paths: string[]) => void): () => void {
  const rt = runtime()
  if (!rt?.OnFileDrop) return () => {}
  // 交给回调的是全部路径：打开文档时只要 PDF，工具箱还接收图片，由回调自己挑
  rt.OnFileDrop((_x, _y, paths) => {
    if (paths?.length) cb(paths)
  }, false)
  return () => rt.OnFileDropOff()
}

export async function copyText(text: string) {
  try {
    await navigator.clipboard.writeText(text)
  } catch {
    const ta = document.createElement("textarea")
    ta.value = text
    document.body.appendChild(ta)
    ta.select()
    document.execCommand("copy")
    ta.remove()
  }
}

/** 读剪贴板文字：Windows 版走 Wails 运行时（不用浏览器的剪贴板权限），浏览器里用 navigator.clipboard */
export async function readClipboard(): Promise<string> {
  const rt = runtime()
  if (rt?.ClipboardGetText) return (await rt.ClipboardGetText()) ?? ""
  return navigator.clipboard.readText()
}

/** 选择一张图片文件（替换图片用） */
export async function pickImage(): Promise<string | null> {
  const w = wails()
  if (w) return (await w.OpenImageDialog()) || null
  return prompt("图片文件的完整路径（开发模式）")
}

/** 导出图片的保存位置 */
export async function pickImageSavePath(defaultName: string): Promise<string | null> {
  const w = wails()
  if (w) return (await w.SaveImageDialog(defaultName)) || null
  return prompt("导出到：输入完整路径（开发模式）", defaultName)
}

/** 选择多张图片（插入图片页） */
export async function pickImages(title = "选择图片"): Promise<string[]> {
  const w = wails()
  if (w) return (await w.OpenImagesDialog(title)) ?? []
  const p = prompt(`${title}：输入图片完整路径，多个用 | 分隔（开发模式）`)
  return p ? p.split("|").map((x) => x.trim()).filter(Boolean) : []
}

/** 选择一个 PDF（插入页面） */
export async function pickPDF(title = "选择 PDF"): Promise<string | null> {
  const w = wails()
  if (w) return (await w.PickPDFDialog(title)) || null
  return prompt(`${title}：输入 PDF 完整路径（开发模式）`)
}

/** 新 PDF 的保存位置（提取页面等） */
export async function pickPDFSavePath(title: string, defaultName: string): Promise<string | null> {
  const w = wails()
  if (w) return (await w.SavePDFDialog(title, defaultName)) || null
  return prompt(`${title}：输入完整路径（开发模式）`, defaultName)
}

/** 写一个新文件（不覆盖已有文件，同名时自动加编号），返回实际写入的路径 */
export async function writeNewFile(path: string, bytes: Uint8Array): Promise<string> {
  const r = await fetch("/api/write?path=" + encodeURIComponent(path), { method: "POST", body: bytes as BodyInit })
  if (!r.ok) throw new Error(`写入失败：${await r.text()}`)
  return (await r.json()).path
}

/** 新建一个文件夹（不和已有的重名，同名时自动加编号），返回实际的路径 */
export async function newFolder(path: string): Promise<string> {
  const r = await fetch("/api/newdir?path=" + encodeURIComponent(path), { method: "POST" })
  if (!r.ok) throw new Error(`无法新建文件夹：${await r.text()}`)
  return (await r.json()).path
}

/** 选择多个 Office 文件（Office 转 PDF） */
export async function pickOffice(title = "选择 Office 文件"): Promise<string[]> {
  const w = wails()
  if (w) return (await w.OpenOfficeDialog(title)) ?? []
  const p = prompt(`${title}：输入完整路径，多个用 | 分隔（开发模式）`)
  return p ? p.split("|").map((x) => x.trim()).filter(Boolean) : []
}

/** Office 转 PDF 能接收的文件 */
export const OFFICE_EXT = /\.(docx?|docm|dotx?|rtf|odt|wps|wpt|xlsx?|xlsm|xlsb|csv|ods|et|ett|pptx?|pptm|ppsx?|odp|dps|dpt)$/i

export type OfficeKind = "word" | "excel" | "ppt"
export interface OfficeEngine {
  id: string
  name: string
  kinds: OfficeKind[]
  paths: Partial<Record<OfficeKind, string>>
  /** 能把 PDF 转成 Word（Microsoft Word 2013 及以上） */
  pdf2word?: boolean
}
/** 电脑上可以用来转换 Office 文件的程序（Microsoft Office、WPS、LibreOffice），以及支持的扩展名 */
export async function officeEngines(): Promise<{ engines: OfficeEngine[]; exts: string[] }> {
  const r = await fetch("/api/office")
  if (!r.ok) throw new Error(await r.text())
  return r.json()
}
/** 把一个 Office 文件转成 PDF，保存到 dir（为空时和原文件放在一起），返回生成的文件和实际用的程序 */
export async function officeConvert(src: string, dir: string, engine: string): Promise<{ path: string; engine: string }> {
  const q = new URLSearchParams({ src, dir, engine })
  const r = await fetch("/api/office/convert?" + q, { method: "POST" })
  if (!r.ok) throw new Error((await r.text()).trim())
  return r.json()
}

/** 用 Microsoft Word 把 PDF（内容）转成 Word 文档，保存为 dst（同名时自动编号），返回实际的文件名 */
export async function wordConvert(pdf: Uint8Array, dst: string): Promise<string> {
  const r = await fetch("/api/office/pdf2word?" + new URLSearchParams({ dst }), { method: "POST", body: pdf as BodyInit })
  if (!r.ok) throw new Error((await r.text()).trim())
  return (await r.json()).path
}

/** 用系统默认的程序打开文件或文件夹 */
export async function openWithDefault(path: string) {
  await wails()?.OpenWithDefault(path)
}

/** 用系统默认的浏览器（邮件程序）打开网址，只接受 http、https、mailto */
export async function openURL(url: string) {
  const w = wails()
  if (w) await w.OpenURL(url)
  else window.open(url, "_blank", "noopener")
}

/** 选择一个 JSON 文件（导入表单数据） */
export async function pickJSON(title: string): Promise<string | null> {
  const w = wails()
  if (w) return (await w.OpenJSONDialog(title)) || null
  return prompt(`${title}：输入 JSON 文件完整路径（开发模式）`)
}

/** JSON 文件的保存位置（导出表单数据） */
export async function pickJSONSavePath(title: string, defaultName: string): Promise<string | null> {
  const w = wails()
  if (w) return (await w.SaveJSONDialog(title, defaultName)) || null
  return prompt(`${title}：输入完整路径（开发模式）`, defaultName)
}

/** 选择文件夹 */
export async function pickFolder(title: string): Promise<string | null> {
  const w = wails()
  if (w) return (await w.PickFolderDialog(title)) || null
  return prompt(`${title}：输入文件夹完整路径（开发模式）`)
}

/** 在资源管理器中显示文件 */
export function revealInFolder(path: string) {
  wails()?.RevealInFolder(path)
}

/** 路径的文件夹部分、文件名部分，以及拼接（Windows 用 \，其他用 /） */
export const dirName = (p: string) => p.replace(/[\\/][^\\/]*$/, "")
export const fileName = (p: string) => p.split(/[\\/]/).pop() || p
export const joinPath = (dir: string, name: string) => dir + (dir.includes("\\") || /^[a-z]:/i.test(dir) ? "\\" : "/") + name

// ---- 签名库、图章库（data/signatures、data/stamps） ----

export type LibKind = "signatures" | "stamps"
export interface LibItem {
  name: string
  size: number
  time: number
}

export async function libList(kind: LibKind): Promise<LibItem[]> {
  const r = await fetch(`/api/lib?kind=${kind}`)
  return r.ok ? r.json() : []
}

/** 库里图片的地址（缩略图直接用） */
export const libURL = (kind: LibKind, name: string) => `/api/lib/file?kind=${kind}&name=${encodeURIComponent(name)}`

export async function libFile(kind: LibKind, name: string): Promise<ArrayBuffer> {
  const r = await fetch(libURL(kind, name))
  if (!r.ok) throw new Error(`读取失败：${name}`)
  return r.arrayBuffer()
}

/** 存一张图片，返回实际的文件名（同名时自动编号） */
export async function libAdd(kind: LibKind, name: string, bytes: Uint8Array | Blob): Promise<string> {
  const r = await fetch(`/api/lib?kind=${kind}&name=${encodeURIComponent(name)}`, { method: "POST", body: bytes as BodyInit })
  if (!r.ok) throw new Error(`保存失败：${await r.text()}`)
  return (await r.json()).name
}

export async function libDelete(kind: LibKind, name: string): Promise<LibItem[]> {
  const r = await fetch(`/api/lib?kind=${kind}&name=${encodeURIComponent(name)}`, { method: "DELETE" })
  if (!r.ok) throw new Error(`删除失败：${await r.text()}`)
  return r.json()
}

export interface AboutInfo {
  version: string
  commit: string
  buildTime: string
  modified: boolean
  go: string
  platform: string
  dataDir: string
  wails: string
  startupMs: number
  startup: { name: string; at: number }[] | null // 启动各阶段结束的时间点（毫秒）
}

/** 界面第一次显示出来时调用一次，后端记下启动用时（“关于”里显示） */
export function reportReady() {
  fetch("/api/ready", { method: "POST" }).catch(() => {})
}

export async function aboutInfo(): Promise<AboutInfo | null> {
  const r = await fetch("/api/about")
  return r.ok ? r.json() : null
}

export interface OcrStatus {
  available: boolean // ocr 文件夹里文件齐全
  loaded: boolean
  version?: string
  error?: string
}

/** OCR 能不能用；load 为 true 时顺便加载运行库和模型（第一次要零点几秒） */
export async function ocrStatus(load = false): Promise<OcrStatus> {
  const r = await fetch("/api/ocr/status" + (load ? "?load=1" : ""))
  if (!r.ok) return { available: false, loaded: false, error: "这个版本不支持文字识别" }
  return r.json()
}
