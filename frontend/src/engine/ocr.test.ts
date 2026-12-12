import assert from "node:assert/strict"
import { test } from "node:test"
import { fixZeroO, joinOcrText, mergePunct } from "./ocr.ts"

const fix = (s: string) => fixZeroO({ text: s, chars: [...s].map((ch, i) => ({ ch, x0: i, x1: i + 1 })) }).text

test("大写字母旁的 0 改成 O", () => {
  assert.equal(fix("对于扫描件，0CR识别率约为96%"), "对于扫描件，OCR识别率约为96%")
  assert.equal(fix("IS0 9001"), "ISO 9001")
})

test("普通数字不动", () => {
  for (const s of ["2026年", "A01", "10-0", "0.8秒", "Windows10", "A0纸", "0K", "电话：010-12345678", "X0Y"]) assert.equal(fix(s), s)
})

test("区域识别的行拼成段落", () => {
  // 行高 20，行距 30；右边界 300
  const L = (text: string, x0: number, x1: number, y: number) => ({ text, quad: [[x0, y], [x1, y], [x1, y + 20], [x0, y + 20]] as [[number, number], [number, number], [number, number], [number, number]] })
  const text = joinOcrText([
    L("第一段第一行，还没有写", 0, 300, 0),
    L("完。第一段结束。", 0, 120, 30), // 没写满 → 分段
    L("第二段电话010-123456", 0, 300, 60),
    L("78，Windows and", 0, 300, 90),
    L("Linux 都可以。", 0, 140, 120),
    L("行距变大的第三段", 0, 300, 180),
    L("  缩进的第四段", 40, 300, 210),
  ])
  assert.equal(text, "第一段第一行，还没有写完。第一段结束。\n第二段电话010-12345678，Windows and Linux 都可以。\n行距变大的第三段\n  缩进的第四段")
})

test("mergePunct：两次识别只差标点时取并集", () => {
  const r = (text: string) => ({ text, score: 0.9, chars: [...text].map((ch, i, a) => ({ ch, x0: i / a.length, x1: (i + 1) / a.length })) })
  assert.equal(mergePunct(r("华东华南两个区域。"), r("华东、华南两个区域")).text, "华东、华南两个区域。")
  assert.equal(mergePunct(r("分析、系统"), r("分析、系统")).text, "分析、系统")
  // 同一处标点不同：用第一次的
  assert.equal(mergePunct(r("完成，"), r("完成。")).text, "完成，")
  // 文字不一样：用第一次的
  assert.equal(mergePunct(r("华东华南"), r("华东、华西")).text, "华东华南")
  const m = mergePunct(r("ab"), r("a、b"))
  assert.equal(m.chars.length, 3)
  const mid = m.chars.map((c) => (c.x0 + c.x1) / 2)
  assert.ok(mid[0] < mid[1] && mid[1] < mid[2])
})
