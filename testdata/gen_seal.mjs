// 在 10-红章.pdf 上加三种"批注形式"的红章：图章批注（Stamp）、签名域外观（电子签章）、屏幕批注（Screen）。
// 由 gen_samples.py 调用：node testdata/gen_seal.mjs <样本目录>
import fs from "node:fs"
import path from "node:path"
import * as mupdf from "../frontend/node_modules/mupdf/dist/mupdf.js"

const dir = process.argv[2]
const file = path.join(dir, "10-红章.pdf")
const doc = new mupdf.PDFDocument(fs.readFileSync(file))
const seal = new mupdf.Image(fs.readFileSync(path.join(dir, "seal.png")))
const page = doc.loadPage(0)

// 1. 图章批注（页面坐标，y 向下）
const stamp = page.createAnnotation("Stamp")
stamp.setRect([330, 330, 450, 450])
stamp.setStampImage(seal)
stamp.update()

// 2. 签名域外观（模拟电子签章：带 /V 签名值的 /Sig 字段，外观是红章图片）
const img = doc.addImage(seal)
const ap = doc.addStream("q 116 0 0 116 2 2 cm /Im0 Do Q", {
  Type: "XObject",
  Subtype: "Form",
  BBox: [0, 0, 120, 120],
  Resources: { XObject: { Im0: img } },
})
const sigValue = doc.addObject({ Type: "Sig", Filter: "Adobe.PPKLite", SubFilter: "adbe.pkcs7.detached", Contents: doc.newByteString([0, 0, 0, 0]) })
const pageObj = page.getObject()
const h = page.getBounds()[3]
const widget = doc.addObject({
  Type: "Annot",
  Subtype: "Widget",
  FT: "Sig",
  T: doc.newString("电子签章"),
  F: 4,
  Rect: [330, h - 700, 450, h - 580],
  AP: { N: ap },
  V: sigValue,
  P: pageObj,
})
let annots = pageObj.get("Annots")
if (annots.isNull()) {
  annots = doc.newArray()
  pageObj.put("Annots", annots)
}
annots.push(widget)
// 3. 屏幕批注（Screen）：有的公文把红章放在这种批注的外观里；mupdf 对它不提供 getRect。
//    外观的画法也特别：图片本身是黑色的，只当"形状"（软遮罩），再铺一层红色——导出时要按看到的样子。
const sealPix = seal.toPixmap()
const blackPix = new mupdf.Pixmap(mupdf.ColorSpace.DeviceRGB, [0, 0, sealPix.getWidth(), sealPix.getHeight()], true)
{
  const src = sealPix.getPixels()
  const dst = blackPix.getPixels()
  const n = sealPix.getNumberOfComponents()
  for (let i = 0, j = 0; j < dst.length; i += n, j += 4) dst[j + 3] = src[i + n - 1]
}
const blackImg = doc.addImage(new mupdf.Image(blackPix))
const shape = doc.addStream("q 120 0 0 120 0 0 cm /Im0 Do Q", { Type: "XObject", Subtype: "Form", BBox: [0, 0, 120, 120], Group: { S: "Transparency" }, Resources: { XObject: { Im0: blackImg } } })
const screenAp = doc.addStream("q /G0 gs 0.86 0.12 0.12 rg 0 0 120 120 re f Q", {
  Type: "XObject",
  Subtype: "Form",
  BBox: [0, 0, 120, 120],
  Resources: { ExtGState: { G0: { SMask: { S: "Alpha", G: shape } } } },
})
const screen = doc.addObject({
  Type: "Annot",
  Subtype: "Screen",
  F: 4,
  Rect: [150, h - 570, 270, h - 450],
  AP: { N: screenAp },
  P: pageObj,
})
annots.push(screen)
const root = doc.getTrailer().get("Root")
root.put("AcroForm", doc.addObject({ Fields: [widget], SigFlags: 3 }))
fs.writeFileSync(file, doc.saveToBuffer("garbage,compress").asUint8Array())
fs.rmSync(path.join(dir, "seal.png"))
