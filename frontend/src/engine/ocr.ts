// OCR 流程（PP-OCR）：文字检测（DB）→ 取文字行的旋转矩形 → 裁剪拉正 → 文字识别（CRNN/SVTR + CTC）。
// 模型推理由 OcrBackend 提供（程序里是 Go 端的 ONNX Runtime，见 internal/ocr），这里只做前后处理，纯 TS。

export interface OcrImage {
  data: Uint8Array | Uint8ClampedArray // RGBA
  width: number
  height: number
}

/** 模型推理。图片都是 RGB 字节，归一化在推理端做 */
export interface OcrBackend {
  /** 文字检测：w×h（32 的倍数）的图 → 每个像素是文字的概率 ×255 */
  det(rgb: Uint8Array, w: number, h: number): Promise<Uint8Array>
  /** 文字识别：n 张 h×w 的行图 → 每行 T 个时间步概率最大的字（下标 0 = 空白）及其概率 */
  rec(rgb: Uint8Array, n: number, h: number, w: number): Promise<{ T: number; idx: Int32Array; prob: Float32Array }>
}

/** Go 后端的 /api/ocr/ 接口 */
export function httpOcrBackend(base = ""): OcrBackend {
  const post = async (url: string, body: Uint8Array) => {
    const r = await fetch(base + url, { method: "POST", body: body as BodyInit })
    if (!r.ok) throw new Error((await r.text()) || "OCR 失败")
    return r
  }
  return {
    async det(rgb, w, h) {
      const r = await post(`/api/ocr/det?w=${w}&h=${h}`, rgb)
      return new Uint8Array(await r.arrayBuffer())
    },
    async rec(rgb, n, h, w) {
      const r = await post(`/api/ocr/rec?n=${n}&h=${h}&w=${w}`, rgb)
      const T = Number(r.headers.get("X-OCR-T"))
      const buf = await r.arrayBuffer()
      const k = n * T
      if (!T || buf.byteLength !== k * 8) throw new Error("OCR 返回的数据不对")
      return { T, idx: new Int32Array(buf, 0, k), prob: new Float32Array(buf, k * 4, k) }
    },
  }
}

export type Pt = [number, number]

export interface OcrLine {
  text: string
  score: number // 识别的平均置信度
  /** 文字行的四个角，按阅读方向：起点上、终点上、终点下、起点下（原图像素坐标） */
  quad: [Pt, Pt, Pt, Pt]
  angle: number // 文字行的倾斜角（弧度）
  vertical: boolean // 竖排（quad 已转成阅读方向）
  chars: { ch: string; x0: number; x1: number }[] // 每个字在行内的位置（0 到 1，沿阅读方向）
}

export interface OcrOptions {
  detMaxSide?: number // 检测时图片长边最大像素（越大越准、越慢）
  detThresh?: number
  boxThresh?: number
  unclip?: number
  recHeight?: number
  recBatch?: number
  minScore?: number // 识别置信度低于它的行丢掉
  extend?: number // 识别前文字框沿阅读方向两端各延长 行高×它（检测常把行首行尾的标点漏在框外）
  /**
   * 每行再用 行高×它 的裁剪识别一次，两次只差标点时取并集（0 = 不用）。识别模型对小标点（、。）
   * 很敏感，框的位置差一点就会漏；两种裁剪漏的地方不同，合起来稳很多，但识别时间加倍
   */
  vote?: number
}

const DEFAULTS: Required<OcrOptions> = {
  detMaxSide: 1600,
  detThresh: 0.3,
  boxThresh: 0.6,
  unclip: 1.6,
  recHeight: 48,
  recBatch: 8,
  minScore: 0.5,
  extend: 0.3,
  vote: 0,
}

export interface OcrTiming {
  det: number
  post: number
  rec: number
  lines: number
}

/** 识别一张图片里的文字行 */
export async function recognize(img: OcrImage, backend: OcrBackend, dict: string[], opts: OcrOptions = {}, timing?: OcrTiming): Promise<OcrLine[]> {
  const o = { ...DEFAULTS, ...opts }
  let t = performance.now()
  // 1. 检测：缩放到 32 的倍数
  const scale = Math.min(1, o.detMaxSide / Math.max(img.width, img.height))
  const dw = Math.max(32, Math.round((img.width * scale) / 32) * 32)
  const dh = Math.max(32, Math.round((img.height * scale) / 32) * 32)
  const detIn = detInput(img, dw, dh)
  const prob = await backend.det(detIn, dw, dh)
  const now = performance.now()
  if (timing) timing.det += now - t
  t = now
  // 2. 文字行
  const boxes = findBoxes(prob, dw, dh, o).map((b) => ({
    ...b,
    quad: b.quad.map(([x, y]) => [(x * img.width) / dw, (y * img.height) / dh] as Pt) as OcrLine["quad"],
  }))
  if (timing) timing.post += performance.now() - t
  t = performance.now()
  extendBoxes(boxes, img.width, img.height, o.extend)
  // 3. 识别：按宽高比排序后分批
  const results = await recBoxes(img, boxes.map((b) => b.quad), backend, dict, o)
  // 行尾的标点还在框外：检测模型给小标点的概率低，常把它切掉，或者单独框出来却识别不出字。
  // 行尾是右括号、右引号的（标点只占字格左半边，后面的句号离得远），或者行尾后面紧挨着有墨迹的，
  // 把行尾再延长一些重新识别，只多出标点时采用。没识别出字的框（噪点、单独检测到的标点）不挡着
  const valid = boxes.map((_, i) => !!results[i].text.trim() && results[i].score >= o.minScore)
  const cand = boxes.map((_, i) => (valid[i] ? roomAhead(boxes, i, valid, img.width, img.height) : 0))
  const again = boxes.flatMap((b, i) => {
    if (cand[i] <= 1) return []
    if (CLOSERS.has(results[i].text.slice(-1))) return [i]
    return inkAhead(img, b.quad, cand[i]) ? [i] : []
  })
  if (again.length) {
    // 延长两种长度（1.5、0.9 倍行高）：多出来的空白长短不同，识别模型有时会把右括号和句号合成一个
    const tries = again.flatMap((i) => [1.5, 0.9].map((f) => ({ i, quad: extendEnd(boxes[i].quad, Math.min(cand[i], boxGeo(boxes[i].quad).thick * f)) })))
    const more = await recBoxes(img, tries.map((t) => t.quad), backend, dict, o)
    const best = new Map<number, number>()
    tries.forEach((t, k) => {
      const r = more[k].text
      const old = results[t.i].text
      if (r.length <= old.length || !r.startsWith(old) || ![...r.slice(old.length)].every((c) => TRAIL.has(c) || CLOSERS.has(c))) return
      const b = best.get(t.i)
      if (b === undefined || r.length > more[b].text.length) best.set(t.i, k)
    })
    for (const [i, k] of best) {
      results[i] = more[k]
      boxes[i].quad = tries[k].quad
    }
  }
  if (timing) {
    timing.rec += performance.now() - t
    timing.lines += boxes.length
  }
  const lines: OcrLine[] = []
  boxes.forEach((b, i) => {
    const r = results[i]
    if (!r.text.trim() || r.score < o.minScore) return
    const q = b.quad
    const v = isVertical(q)
    lines.push({ text: r.text, score: r.score, quad: v ? [q[1], q[2], q[3], q[0]] : q, angle: b.angle, vertical: v, chars: r.chars })
  })
  return sortLines(lines)
}

const CLOSERS = new Set([..."）)”’」』》〉】〕]"])
const TRAIL = new Set([..."。，、；：！？.,;:!?"])

/** 框 i 的行尾方向还能延长多少：不碰到同一行上其他有效的框，不出图片 */
function roomAhead(boxes: { quad: [Pt, Pt, Pt, Pt] }[], i: number, valid: boolean[], W: number, H: number): number {
  const g = boxGeo(boxes[i].quad)
  const dot = (p: Pt, u: Pt) => p[0] * u[0] + p[1] * u[1]
  let ahead = Infinity
  boxes.forEach((o, j) => {
    if (j === i || !valid[j]) return
    const c = boxGeo(o.quad).c
    if (Math.abs(dot([c[0] - g.c[0], c[1] - g.c[1]], g.s)) > g.thick * 0.6) return
    const ps = o.quad.map((p) => dot([p[0] - g.c[0], p[1] - g.c[1]], g.a))
    const lo = Math.min(...ps)
    if (lo >= g.half - 1) ahead = Math.min(ahead, lo - g.half)
  })
  for (const p of boxes[i].quad)
    for (const [v, max, d] of [
      [p[0], W, g.a[0]],
      [p[1], H, g.a[1]],
    ]) {
      if (d > 1e-6) ahead = Math.min(ahead, (max - v) / d)
      else if (d < -1e-6) ahead = Math.min(ahead, -v / d)
    }
  return Math.max(0, ahead - g.thick * 0.1)
}

/**
 * 框的行尾后面（最多延长 1.5 倍行高、不超过 room）有没有像标点那么大的一团墨迹。
 * 深浅按框里的字定：比纸色和字色的中间值深的算墨迹；零星噪点不够数
 */
function inkAhead(img: OcrImage, q: [Pt, Pt, Pt, Pt], room: number): boolean {
  const g = boxGeo(q)
  const { data, width: W, height: H } = img
  const lum = (t: number, u: number) => {
    const x = Math.round(g.c[0] + g.a[0] * t + g.s[0] * u)
    const y = Math.round(g.c[1] + g.a[1] * t + g.s[1] * u)
    if (x < 0 || y < 0 || x >= W || y >= H) return 255
    const i = (y * W + x) * 4
    return 0.299 * data[i] + 0.587 * data[i + 1] + 0.114 * data[i + 2]
  }
  const band = g.thick * 0.4
  // 框里的纸色、字色
  const inside: number[] = []
  const step = Math.max(1, Math.sqrt((2 * g.half * 2 * band) / 4000))
  for (let t = -g.half; t < g.half; t += step) for (let u = -band; u <= band; u += step) inside.push(lum(t, u))
  inside.sort((a, b) => a - b)
  const ink = inside[Math.floor(inside.length * 0.03)]
  const bg = inside[Math.floor(inside.length * 0.85)]
  if (bg - ink < 40) return false
  const thr = (bg + ink) / 2
  let dark = 0
  const len = Math.min(room, g.thick * 1.5)
  for (let t = g.half + 1; t < g.half + len; t++) for (let u = -band; u <= band; u++) if (lum(t, u) < thr) dark++
  return dark >= (g.thick * 0.08) ** 2
}

/** 框的中心、长边方向 a、短边方向 s、半长、厚度 */
function boxGeo(q: [Pt, Pt, Pt, Pt]) {
  const c: Pt = [(q[0][0] + q[2][0]) / 2, (q[0][1] + q[2][1]) / 2]
  const e1 = [q[1][0] - q[0][0], q[1][1] - q[0][1]]
  const e3 = [q[3][0] - q[0][0], q[3][1] - q[0][1]]
  const l1 = Math.hypot(e1[0], e1[1])
  const l3 = Math.hypot(e3[0], e3[1])
  const [ea, la, es, ls] = l1 >= l3 ? [e1, l1, e3, l3] : [e3, l3, e1, l1]
  return { c, a: [ea[0] / la, ea[1] / la] as Pt, s: [es[0] / ls, es[1] / ls] as Pt, half: la / 2, thick: ls }
}

/** 文字框按长边方向的行尾再延长 d（像素，最多 1.5 倍行高） */
function extendEnd(q: [Pt, Pt, Pt, Pt], d: number): [Pt, Pt, Pt, Pt] {
  const e1 = [q[1][0] - q[0][0], q[1][1] - q[0][1]]
  const e3 = [q[3][0] - q[0][0], q[3][1] - q[0][1]]
  const l1 = Math.hypot(e1[0], e1[1])
  const l3 = Math.hypot(e3[0], e3[1])
  // 横排：q0→q1 是阅读方向，行尾是 q1、q2；竖排：q0→q3，行尾是 q3、q2
  const horiz = l1 >= l3
  const [ux, uy] = horiz ? [e1[0] / l1, e1[1] / l1] : [e3[0] / l3, e3[1] / l3]
  const t = Math.min(d, (horiz ? l3 : l1) * 1.5)
  const mv = (p: Pt): Pt => [p[0] + ux * t, p[1] + uy * t]
  return horiz ? [q[0], mv(q[1]), mv(q[2]), q[3]] : [q[0], q[1], mv(q[2]), mv(q[3])]
}

type RecResult = { text: string; score: number; chars: OcrLine["chars"] }

/** 识别每个框；o.vote 时再用薄一些的裁剪识别一次，合并两次识别出的标点 */
async function recBoxes(img: OcrImage, quads: [Pt, Pt, Pt, Pt][], backend: OcrBackend, dict: string[], o: Required<OcrOptions>): Promise<RecResult[]> {
  if (!(o.vote > 0) || !quads.length) return recOnce(img, quads, backend, dict, o)
  const all = await recOnce(img, [...quads, ...quads.map((q) => scaleThick(q, o.vote))], backend, dict, o)
  return quads.map((_, i) => mergePunct(all[i], all[i + quads.length]))
}

/** 文字框的短边（行高方向）以中线为准缩放 f 倍 */
function scaleThick(q: [Pt, Pt, Pt, Pt], f: number): [Pt, Pt, Pt, Pt] {
  const g = boxGeo(q)
  const c = g.c
  const dot = (p: Pt) => (p[0] - c[0]) * g.s[0] + (p[1] - c[1]) * g.s[1]
  return q.map((p) => {
    const d = dot(p) * (f - 1)
    return [p[0] + g.s[0] * d, p[1] + g.s[1] * d] as Pt
  }) as [Pt, Pt, Pt, Pt]
}

const PUNCT = new Set([..."。，、；：！？.,;:!?"])

/**
 * 两次识别只差标点（去掉标点后完全一样）时取并集：一边有、另一边没有的标点补上；
 * 同一处两边标点不同时用 a 的。文字不一样就用 a
 */
export function mergePunct(a: RecResult, b: RecResult): RecResult {
  if (a.text === b.text) return a
  const A = a.chars
  const B = b.chars
  const bare = (cs: RecResult["chars"]) => cs.filter((c) => !PUNCT.has(c.ch)).map((c) => c.ch).join("")
  if (A.length !== [...a.text].length || B.length !== [...b.text].length || bare(A) !== bare(B)) return a
  const out: RecResult["chars"] = []
  let i = 0
  let j = 0
  while (i < A.length || j < B.length) {
    const pa = i < A.length && PUNCT.has(A[i].ch)
    const pb = j < B.length && PUNCT.has(B[j].ch)
    if (pa) {
      out.push(A[i++])
      if (pb) j++
    } else if (pb) out.push(B[j++])
    else {
      out.push(A[i++])
      j++
    }
  }
  return { text: out.map((c) => c.ch).join(""), score: a.score, chars: out }
}

/** 裁剪出每个框、分批识别 */
async function recOnce(img: OcrImage, quads: [Pt, Pt, Pt, Pt][], backend: OcrBackend, dict: string[], o: Required<OcrOptions>): Promise<RecResult[]> {
  const crops = quads.map((q) => crop(img, q, o.recHeight))
  const order = crops.map((_, i) => i).sort((a, b) => crops[a].width / crops[a].height - crops[b].width / crops[b].height)
  const results: RecResult[] = new Array(crops.length)
  for (let k = 0; k < order.length; k += o.recBatch) {
    const ids = order.slice(k, k + o.recBatch)
    const maxW = Math.max(...ids.map((i) => crops[i].width))
    const w = Math.max(o.recHeight, Math.ceil(maxW / 8) * 8)
    const n = ids.length
    const h = o.recHeight
    const data = new Uint8Array(n * h * w * 3).fill(128) // 右边补中灰（归一化后约为 0）
    ids.forEach((id, j) => {
      const c = crops[id]
      for (let y = 0; y < h; y++) data.set(c.data.subarray(y * c.width * 3, (y + 1) * c.width * 3), ((j * h + y) * w) * 3)
    })
    const out = await backend.rec(data, n, h, w)
    const T = out.T
    ids.forEach((id, j) => {
      // 有效宽度对应的时间步（补白部分不算）
      const used = Math.min(T, Math.ceil((crops[id].width / w) * T))
      results[id] = fixZeroO(ctcDecode(out.idx, out.prob, j * T, used, dict))
    })
  }
  return results
}

/**
 * 文字框沿长边方向两端各延长 行高×k：检测模型给小的标点（。，、）））概率低，行首行尾的标点常落在框外。
 * 不越过同一行上相邻的框（避免重复识别），也不超出图片。CTC 解码对多出来的空白不敏感。
 */
function extendBoxes(boxes: { quad: [Pt, Pt, Pt, Pt] }[], W: number, H: number, k: number) {
  if (k <= 0) return
  const geo = boxes.map(({ quad: q }) => {
    const c: Pt = [(q[0][0] + q[2][0]) / 2, (q[0][1] + q[2][1]) / 2]
    const e1 = [q[1][0] - q[0][0], q[1][1] - q[0][1]]
    const e3 = [q[3][0] - q[0][0], q[3][1] - q[0][1]]
    const l1 = Math.hypot(e1[0], e1[1])
    const l3 = Math.hypot(e3[0], e3[1])
    // a：长边方向（阅读方向，竖排时是竖的）；s：短边方向
    const [ea, la, es, ls] = l1 >= l3 ? [e1, l1, e3, l3] : [e3, l3, e1, l1]
    return { c, a: [ea[0] / la, ea[1] / la] as Pt, s: [es[0] / ls, es[1] / ls] as Pt, half: la / 2, thick: ls }
  })
  const dot = (p: Pt, u: Pt) => p[0] * u[0] + p[1] * u[1]
  boxes.forEach((b, i) => {
    const g = geo[i]
    let ahead = Infinity
    let behind = g.thick * k
    // 同一行上的相邻框：中心在短边方向上离得近
    boxes.forEach((o, j) => {
      if (j === i) return
      if (Math.abs(dot([geo[j].c[0] - g.c[0], geo[j].c[1] - g.c[1]], g.s)) > g.thick * 0.6) return
      const ps = o.quad.map((p) => dot([p[0] - g.c[0], p[1] - g.c[1]], g.a))
      const lo = Math.min(...ps)
      const hi = Math.max(...ps)
      if (lo >= g.half) ahead = Math.min(ahead, lo - g.half)
      else if (hi <= -g.half) behind = Math.min(behind, -g.half - hi)
    })
    // 不超出图片：沿 a 方向移动时四个角都要留在图里
    const room = (dir: number) => {
      let t = Infinity
      for (const p of b.quad)
        for (const [v, max, d] of [
          [p[0], W, g.a[0] * dir],
          [p[1], H, g.a[1] * dir],
        ]) {
          if (d > 1e-6) t = Math.min(t, (max - v) / d)
          else if (d < -1e-6) t = Math.min(t, -v / d)
        }
      return Math.max(0, t)
    }
    ahead = Math.min(g.thick * k, ahead, room(1))
    behind = Math.min(behind, room(-1))
    // 长边上的两个端点：投影为 +half 的一端向前，-half 的一端向后
    b.quad = b.quad.map((p) => {
      const t = dot([p[0] - g.c[0], p[1] - g.c[1]], g.a) > 0 ? ahead : -behind
      return [p[0] + g.a[0] * t, p[1] + g.a[1] * t] as Pt
    }) as [Pt, Pt, Pt, Pt]
  })
}

/** 检测模型的输入：缩放到 dw×dh 的 RGB */
function detInput(img: OcrImage, dw: number, dh: number): Uint8Array {
  const out = new Uint8Array(3 * dw * dh)
  const sx = img.width / dw
  const sy = img.height / dh
  for (let y = 0; y < dh; y++) {
    for (let x = 0; x < dw; x++) {
      const c = sampleArea(img, x * sx, y * sy, sx, sy)
      const i = (y * dw + x) * 3
      out[i] = c[0]
      out[i + 1] = c[1]
      out[i + 2] = c[2]
    }
  }
  return out
}

/** 缩小时取区域平均（避免细笔画丢失），放大时双线性 */
function sampleArea(img: OcrImage, x: number, y: number, sw: number, sh: number): [number, number, number] {
  if (sw <= 1 && sh <= 1) return bilinear(img, x + sw / 2 - 0.5, y + sh / 2 - 0.5)
  const x0 = Math.floor(x)
  const y0 = Math.floor(y)
  const x1 = Math.min(img.width, Math.max(x0 + 1, Math.floor(x + sw)))
  const y1 = Math.min(img.height, Math.max(y0 + 1, Math.floor(y + sh)))
  let r = 0
  let g = 0
  let b = 0
  let n = 0
  const d = img.data
  for (let yy = y0; yy < y1; yy++)
    for (let xx = x0; xx < x1; xx++) {
      const p = (yy * img.width + xx) * 4
      r += d[p]
      g += d[p + 1]
      b += d[p + 2]
      n++
    }
  return [r / n, g / n, b / n]
}

function bilinear(img: OcrImage, x: number, y: number): [number, number, number] {
  const W = img.width
  const H = img.height
  x = Math.min(Math.max(x, 0), W - 1)
  y = Math.min(Math.max(y, 0), H - 1)
  const x0 = Math.floor(x)
  const y0 = Math.floor(y)
  const x1 = Math.min(x0 + 1, W - 1)
  const y1 = Math.min(y0 + 1, H - 1)
  const fx = x - x0
  const fy = y - y0
  const d = img.data
  const p00 = (y0 * W + x0) * 4
  const p01 = (y0 * W + x1) * 4
  const p10 = (y1 * W + x0) * 4
  const p11 = (y1 * W + x1) * 4
  const out: [number, number, number] = [0, 0, 0]
  for (let c = 0; c < 3; c++) {
    const top = d[p00 + c] * (1 - fx) + d[p01 + c] * fx
    const bot = d[p10 + c] * (1 - fx) + d[p11 + c] * fx
    out[c] = top * (1 - fy) + bot * fy
  }
  return out
}

/**
 * DB 后处理：概率图二值化 → 连通区域 → 每个区域用主方向求旋转矩形 → 按 DB 的 unclip 向外扩。
 * 返回检测图坐标下的四边形。
 */
function findBoxes(prob: Uint8Array, W: number, H: number, opts: Required<OcrOptions>): { quad: [Pt, Pt, Pt, Pt]; angle: number }[] {
  // 概率是 ×255 的整数
  const o = { ...opts, detThresh: opts.detThresh * 255, boxThresh: opts.boxThresh * 255 }
  const label = new Int32Array(W * H)
  const out: { quad: [Pt, Pt, Pt, Pt]; angle: number }[] = []
  const stack: number[] = []
  let next = 0
  for (let start = 0; start < W * H; start++) {
    if (label[start] || prob[start] <= o.detThresh) continue
    next++
    label[start] = next
    stack.push(start)
    const xs: number[] = []
    const ys: number[] = []
    let sum = 0
    while (stack.length) {
      const p = stack.pop()!
      const x = p % W
      const y = (p - x) / W
      xs.push(x)
      ys.push(y)
      sum += prob[p]
      // 8 邻域
      for (let dy = -1; dy <= 1; dy++) {
        const yy = y + dy
        if (yy < 0 || yy >= H) continue
        for (let dx = -1; dx <= 1; dx++) {
          const xx = x + dx
          if (xx < 0 || xx >= W) continue
          const q = yy * W + xx
          if (!label[q] && prob[q] > o.detThresh) {
            label[q] = next
            stack.push(q)
          }
        }
      }
    }
    const n = xs.length
    if (n < 6) continue
    if (sum / n < o.boxThresh) continue
    const r = orientedRect(xs, ys)
    if (Math.min(r.w, r.h) < 2) continue
    // unclip：DB 的概率图是缩小过的文字区域，按 面积×比例÷周长 向外扩
    const d = (r.w * r.h * o.unclip) / (2 * (r.w + r.h))
    const w = r.w + 2 * d
    const h = r.h + 2 * d
    if (Math.min(w, h) < 5) continue
    const ux = Math.cos(r.angle)
    const uy = Math.sin(r.angle)
    const vx = -uy
    const vy = ux
    const c: Pt = [r.cx, r.cy]
    const P = (a: number, b: number): Pt => [c[0] + ux * a + vx * b, c[1] + uy * a + vy * b]
    out.push({ quad: [P(-w / 2, -h / 2), P(w / 2, -h / 2), P(w / 2, h / 2), P(-w / 2, h / 2)], angle: r.angle })
  }
  return out
}

/** 像素点集的旋转外接矩形：方向取主轴（PCA），近似正方形的取水平 */
function orientedRect(xs: number[], ys: number[]): { cx: number; cy: number; w: number; h: number; angle: number } {
  const n = xs.length
  let mx = 0
  let my = 0
  for (let i = 0; i < n; i++) {
    mx += xs[i]
    my += ys[i]
  }
  mx /= n
  my /= n
  let sxx = 0
  let syy = 0
  let sxy = 0
  for (let i = 0; i < n; i++) {
    const dx = xs[i] - mx
    const dy = ys[i] - my
    sxx += dx * dx
    syy += dy * dy
    sxy += dx * dy
  }
  let angle = 0.5 * Math.atan2(2 * sxy, sxx - syy)
  // 主轴接近竖直的（竖排文字）保留；横排的角度限制在 ±45°
  const ratio = Math.max(sxx, syy) / Math.max(1e-6, Math.min(sxx, syy))
  if (ratio < 2.5) angle = 0
  const rect = (a: number) => {
    const ux = Math.cos(a)
    const uy = Math.sin(a)
    let a0 = Infinity
    let a1 = -Infinity
    let b0 = Infinity
    let b1 = -Infinity
    for (let i = 0; i < n; i++) {
      const dx = xs[i] - mx
      const dy = ys[i] - my
      const pa = dx * ux + dy * uy
      const pb = -dx * uy + dy * ux
      if (pa < a0) a0 = pa
      if (pa > a1) a1 = pa
      if (pb < b0) b0 = pb
      if (pb > b1) b1 = pb
    }
    // 像素是格子：各边加半个像素
    const w = a1 - a0 + 1
    const h = b1 - b0 + 1
    const ca = (a0 + a1) / 2
    const cb = (b0 + b1) / 2
    return { cx: mx + ux * ca - uy * cb, cy: my + uy * ca + ux * cb, w, h, angle: a }
  }
  let r = rect(angle)
  // 统一成“宽 ≥ 高”的横向表示，angle 在 (-π/2, π/2]
  if (r.h > r.w) r = { ...r, w: r.h, h: r.w, angle: r.angle + Math.PI / 2 }
  if (r.angle > Math.PI / 2) r.angle -= Math.PI
  if (r.angle <= -Math.PI / 2) r.angle += Math.PI
  return r
}

/** 高明显大于宽：竖排文字，转 90° 识别（PaddleOCR 的做法） */
function isVertical(q: OcrLine["quad"]): boolean {
  const len = Math.hypot(q[1][0] - q[0][0], q[1][1] - q[0][1])
  const hgt = Math.hypot(q[3][0] - q[0][0], q[3][1] - q[0][1])
  return hgt >= len * 1.5
}

/** 沿四边形裁剪并拉正成高 h 的 RGB 图（竖排的转成横排） */
function crop(img: OcrImage, quad: OcrLine["quad"], h: number): { data: Uint8Array; width: number; height: number } {
  const [p0, p1, , p3] = isVertical(quad) ? [quad[1], quad[2], quad[3], quad[0]] : quad
  const len = Math.hypot(p1[0] - p0[0], p1[1] - p0[1])
  const hgt = Math.hypot(p3[0] - p0[0], p3[1] - p0[1])
  const w = Math.max(8, Math.min(Math.round((len / Math.max(1, hgt)) * h), 1600))
  const out = new Uint8Array(w * h * 3)
  const ux = (p1[0] - p0[0]) / w
  const uy = (p1[1] - p0[1]) / w
  const vx = (p3[0] - p0[0]) / h
  const vy = (p3[1] - p0[1]) / h
  // 缩小很多时（大字）先按区域平均
  const shrink = Math.max(1, hgt / h)
  for (let y = 0; y < h; y++)
    for (let x = 0; x < w; x++) {
      const sx = p0[0] + ux * (x + 0.5) + vx * (y + 0.5)
      const sy = p0[1] + uy * (x + 0.5) + vy * (y + 0.5)
      const c = shrink > 1.5 ? sampleArea(img, sx - shrink / 2, sy - shrink / 2, shrink, shrink) : bilinear(img, sx - 0.5, sy - 0.5)
      const p = (y * w + x) * 3
      out[p] = c[0]
      out[p + 1] = c[1]
      out[p + 2] = c[2]
    }
  return { data: out, width: w, height: h }
}

/** CTC 解码：每个时间步取最大，去掉重复和空白（0）；记下每个字出现的位置 */
function ctcDecode(idx: Int32Array, prob: Float32Array, base: number, used: number, dict: string[]) {
  let text = ""
  let sum = 0
  let n = 0
  let prev = 0
  const chars: OcrLine["chars"] = []
  for (let t = 0; t < used; t++) {
    const best = idx[base + t]
    const bp = prob[base + t]
    if (best !== 0 && best !== prev) {
      const ch = best - 1 < dict.length ? dict[best - 1] : " "
      text += ch
      sum += bp
      n++
      chars.push({ ch, x0: t / used, x1: (t + 1) / used })
    } else if (best !== 0 && best === prev && chars.length) {
      chars[chars.length - 1].x1 = (t + 1) / used
    }
    prev = best
  }
  return { text, score: n ? sum / n : 0, chars }
}

type QuadLine = { text: string; quad: [Pt, Pt, Pt, Pt] }

const bbox = (q: [Pt, Pt, Pt, Pt]) => {
  const xs = q.map((p) => p[0])
  const ys = q.map((p) => p[1])
  return { x0: Math.min(...xs), y0: Math.min(...ys), x1: Math.max(...xs), y1: Math.max(...ys) }
}

/**
 * 识别出的行（已按阅读顺序）分段，返回每段的行号。
 * 分段依据：上一行明显没写满、下一行缩进、行距明显变大、同一行上的另一块；竖排的行每行一段。
 */
export function ocrParagraphs(lines: QuadLine[]): number[][] {
  if (!lines.length) return []
  const boxes = lines.map((l) => bbox(l.quad))
  const horiz = boxes.map((b) => b.x1 - b.x0 > b.y1 - b.y0)
  const left = Math.min(...boxes.map((b) => b.x0))
  const right = Math.max(...boxes.map((b) => b.x1))
  // 正常行距：相邻两行中心距离的中位数
  const pitches = boxes.slice(1).map((b, k) => (b.y0 + b.y1) / 2 - (boxes[k].y0 + boxes[k].y1) / 2).filter((d) => d > 0)
  pitches.sort((a, b) => a - b)
  const pitch = pitches.length ? pitches[pitches.length >> 1] : 0
  const out: number[][] = [[0]]
  for (let k = 0; k + 1 < lines.length; k++) {
    const a = boxes[k]
    const b = boxes[k + 1]
    const h = a.y1 - a.y0
    const gap = (b.y0 + b.y1) / 2 - (a.y0 + a.y1) / 2
    const newPara =
      !horiz[k] ||
      !horiz[k + 1] ||
      gap < h * 0.5 || // 同一行上的另一块（比如表格的下一格）
      a.x1 < right - h * 1.5 ||
      b.x0 > left + h * 0.8 ||
      (pitches.length > 1 && gap > pitch * 1.25)
    if (newPara) out.push([k + 1])
    else out[out.length - 1].push(k + 1)
  }
  return out
}

/** 一段里的行接成一行文字：西文单词之间补空格；数字被折行拆开的（010-123456 / 78）直接接上 */
export function joinParagraph(texts: string[]): string {
  let out = ""
  texts.forEach((t, k) => {
    if (k) {
      const end = out.slice(-1)
      const start = t.charAt(0)
      if (/[A-Za-z0-9,.;:!?)%]/.test(end) && /[A-Za-z0-9(]/.test(start) && !(/[0-9]/.test(end) && /[0-9]/.test(start))) out += " "
    }
    out += t
  })
  return out
}

/** 识别出的行拼成一段可以复制的文字：同一段里的行直接接上，段与段之间换行 */
export function joinOcrText(lines: QuadLine[]): string {
  return ocrParagraphs(lines)
    .map((p) => joinParagraph(p.map((k) => lines[k].text)))
    .join("\n")
}

/**
 * 模型常把大写字母间的 O 认成 0（OCR → 0CR）。只改紧挨着两个以上大写字母、另一侧不是字母数字的 0，
 * 普通数字（2026、A01、10-0）不动。
 */
export function fixZeroO<T extends { text: string; chars: OcrLine["chars"] }>(r: T): T {
  const cs = r.chars
  const up = (k: number) => k >= 0 && k < cs.length && /^[A-Z]$/.test(cs[k].ch)
  const alnum = (k: number) => k >= 0 && k < cs.length && /^[0-9A-Za-z]$/.test(cs[k].ch)
  let changed = false
  cs.forEach((c, k) => {
    if (c.ch !== "0") return
    if ((up(k + 1) && up(k + 2) && !alnum(k - 1)) || (up(k - 1) && up(k - 2) && !alnum(k + 1))) {
      c.ch = "O"
      changed = true
    }
  })
  if (changed) r.text = cs.map((c) => c.ch).join("")
  return r
}

/** 阅读顺序：从上到下，同一行（中线接近）从左到右 */
function sortLines(lines: OcrLine[]): OcrLine[] {
  const cy = (l: OcrLine) => (l.quad[0][1] + l.quad[2][1]) / 2
  const hh = (l: OcrLine) => Math.hypot(l.quad[3][0] - l.quad[0][0], l.quad[3][1] - l.quad[0][1])
  const sorted = lines.slice().sort((a, b) => cy(a) - cy(b))
  const out: OcrLine[] = []
  let row: OcrLine[] = []
  for (const l of sorted) {
    if (row.length && Math.abs(cy(l) - cy(row[0])) > Math.min(hh(l), hh(row[0])) * 0.5) {
      out.push(...row.sort((a, b) => a.quad[0][0] - b.quad[0][0]))
      row = []
    }
    row.push(l)
  }
  out.push(...row.sort((a, b) => a.quad[0][0] - b.quad[0][0]))
  return out
}
