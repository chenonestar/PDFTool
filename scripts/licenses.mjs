// 汇总用到的开源组件的许可，生成 第三方组件许可.txt（放在程序旁边）。
// 用法：node scripts/licenses.mjs <输出文件>（需要已经 npm ci、能运行 go）
import { execFileSync } from "node:child_process"
import fs from "node:fs"
import path from "node:path"

const root = path.resolve(import.meta.dirname, "..")
const out = process.argv[2]
const items = []
const find = (dir) => {
  const f = fs.readdirSync(dir).filter((n) => /^(licen[cs]e|copying|notice)([.-].*)?$/i.test(n)).sort()
  return f.map((n) => fs.readFileSync(path.join(dir, n), "utf8").trim()).join("\n\n")
}
const add = (name, dir) => {
  const text = find(dir)
  if (!text) throw new Error(`找不到 ${name} 的许可文件：${dir}`)
  items.push({ name, text })
}

for (const n of ["mupdf", "svelte"]) {
  const dir = path.join(root, "frontend/node_modules", n)
  add(`${n} ${JSON.parse(fs.readFileSync(path.join(dir, "package.json"), "utf8")).version}`, dir)
}
const go = (...a) => execFileSync("go", a, { cwd: root, encoding: "utf8", env: { ...process.env, GOOS: "windows", GOARCH: "amd64", CGO_ENABLED: "0" } })
const mods = new Set(go("list", "-tags", "desktop,production,wv2runtime.error", "-deps", "-f", "{{with .Module}}{{if not .Main}}{{.Path}}\t{{.Version}}\t{{.Dir}}{{end}}{{end}}", ".").split(/\r?\n/).filter(Boolean))
for (const m of [...mods].sort()) {
  const [p, v, dir] = m.split("\t")
  add(`${p} ${v}`, dir)
}
add(`Go ${go("env", "GOVERSION").trim().replace(/^go/, "")} 标准库`, go("env", "GOROOT").trim())

// 同样内容的许可只印一遍全文
const groups = new Map()
for (const { name, text } of items) groups.set(text, [...(groups.get(text) ?? []), name])
const line = "=".repeat(72)
const body = [...groups].map(([text, names]) => `${line}\n${names.join("\n")}\n${line}\n\n${text}\n`).join("\n")
const head = `PDFTool 用到的开源组件和许可

PDF 引擎 MuPDF（mupdf.js）以 GNU AGPL-3.0 发布，版权归 Artifex Software 所有。
PDFTool 本身也按 AGPL-3.0（或更新版本）发布，见 LICENSE.txt；源代码：https://github.com/chenonestar/PDFTool

ocr 文件夹里的组件：
  onnxruntime.dll                     ONNX Runtime，MIT（见 ocr/onnxruntime-LICENSE.txt）
  det.onnx、rec.onnx、keys.txt        PaddleOCR PP-OCRv4，RapidOCR 转为 ONNX，Apache-2.0
  msvcp140*.dll、vcruntime140*.dll    Microsoft Visual C++ 运行库，微软可再分发组件
可搜索 PDF 的文字层字体来自 Tesseract OCR 的 GlyphLessFont，Apache-2.0。
Apache-2.0 全文见下面 purego 一节，或 https://www.apache.org/licenses/LICENSE-2.0

`
const text = (head + body).replace(/\r?\n/g, "\r\n")
fs.writeFileSync(out, "\ufeff" + text)
console.log(`${items.length} 个组件，${(Buffer.byteLength(text) / 1024).toFixed(0)} KB → ${out}`)
