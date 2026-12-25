// 打不开的文件：把 MuPDF 的英文错误换成看得懂的说明，并认出「改了扩展名」的其他文件

/** 从文件开头认出常见的其他格式，返回说法；认不出时为空串 */
export function sniff(head: Uint8Array): string {
  const hex = [...head.subarray(0, 12)].map((b) => b.toString(16).padStart(2, "0")).join("")
  const text = new TextDecoder("latin1").decode(head.subarray(0, 1024))
  if (/^89504e47|^ffd8ff|^47494638|^424d|^49492a00|^4d4d002a|^52494646.{8}57454250/.test(hex)) return "图片"
  if (hex.startsWith("d0cf11e0")) return "旧版 Office 文件（doc、xls、ppt）"
  if (hex.startsWith("504b0304")) return /word\//.test(text) ? "Word 文件" : /xl\//.test(text) ? "Excel 文件" : /ppt\//.test(text) ? "PowerPoint 文件" : "Office 文件或 ZIP 压缩包"
  if (/^52617221|^377abcaf|^1f8b/.test(hex)) return "压缩包"
  if (/^\s*(<!doctype html|<html)/i.test(text)) return "网页（可能是下载时出错，保存下来的是提示页面）"
  if (/^\s*(<\?xml[^>]*>\s*)?<(svg|ofd:|\w)/i.test(text)) return "网页或 XML 文件"
  if (/^MZ/.test(text)) return "程序"
  return ""
}

/** 打开失败的说明。head 为文件开头的一段，size 为文件大小 */
export function openError(message: string, head: Uint8Array, size: number): string {
  if (!size) return "文件是空的（0 字节），可能没有下载或复制完整"
  if (/unknown encryption handler|unsupported encryption|unknown encryption/i.test(message)) return "这个文件用了证书加密或专用软件的加密方式，本程序打不开，请用原来的软件打开"
  const hasHeader = new TextDecoder("latin1").decode(head.subarray(0, 1024)).includes("%PDF-")
  if (!hasHeader) {
    const kind = sniff(head)
    if (kind) return `这不是 PDF，看起来是${kind}，扩展名可能被改过`
    if (head.every((b) => b === 0)) return "文件内容全是空白，可能没有下载或复制完整"
    return "这不是 PDF 文件，或者已经严重损坏"
  }
  if (/[\u4e00-\u9fff]/.test(message)) return message // 已经是中文说明
  return "文件损坏严重，修复不了（可能没有下载完整，请重新获取）"
}
