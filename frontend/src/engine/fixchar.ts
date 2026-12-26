// 方正排版软件导出的 PDF：字体里的标点、小数点对应的文字编码是错的
// （比如小数点取出来是「ư」、逗号是「ꎬ」）。复制、搜索、编辑、转换都要用正确的字。

const FOUNDER = /^(?:E-|FZ|方正)/

/** 方正外文字体（E-BZ、E-HZ、E-B6 等）里确认过的几个 */
const LOW: Record<number, string> = { 0x1b0: ".", 0x1b3: "’", 0x1ba: "…" }

const gbk = new TextDecoder("gbk")

export function fixChar(c: string, font: string): string {
  let cp = c.codePointAt(0)!
  // 绝大多数字不用管
  if (cp < 0x1b0 || (cp >= 0x2000 && cp < 0xa1a1) || (cp > 0xa3fe && cp < 0xe000)) return c
  const name = font.replace(/^[A-Z]{6}\+/, "")
  if (!FOUNDER.test(name)) return c
  if (cp >= 0x100000) cp &= 0xffff
  if (name.startsWith("E-")) {
    // 外文字体里的数字、字母是半角的，编码却写成全角
    if ((cp >= 0xff10 && cp <= 0xff19) || (cp >= 0xff21 && cp <= 0xff3a) || (cp >= 0xff41 && cp <= 0xff5a) || cp === 0xff05) return String.fromCharCode(cp - 0xfee0)
    if (cp === 0xe010) return "." // 另一个版本的小数点
  }
  if (LOW[cp]) return LOW[cp]
  // 把 GBK 编码的两个字节当成了 Unicode
  if (cp >= 0xa1a1 && cp <= 0xa3fe && (cp & 0xff) >= 0xa1) {
    if (cp === 0xa3ae) return "。" // 方正把句号放在全角句点的位置
    const s = gbk.decode(new Uint8Array([cp >> 8, cp & 0xff]))
    if (s.length === 1 && s !== "\ufffd") return s
  }
  return c
}

/** 没有通用含义的编码（私用区、读不出来的字）：换字体写会变成别的字或者空白 */
export function isPrivate(cp: number): boolean {
  return (cp >= 0xe000 && cp <= 0xf8ff) || cp >= 0xf0000 || cp === 0xfffd || cp < 32
}

/** 找叠着画的字：同一个字错开一点点画几遍，是做粗体的一种办法，只能算一个字 */
export class Overprints<T extends { c: string; ox: number; oy: number }> {
  private cells = new Map<number, T[]>()

  /** 已经在（几乎）同一位置画过的同一个字；没有时记下这个字 */
  twin(ch: T, size: number, same: (t: T) => boolean = () => true): T | undefined {
    const d = size * 0.08
    // 只查可能重合的格子（一般就一个）
    const x1 = Math.floor((ch.ox + d) / 4)
    const y1 = Math.floor((ch.oy + d) / 4)
    for (let gx = Math.floor((ch.ox - d) / 4); gx <= x1; gx++)
      for (let gy = Math.floor((ch.oy - d) / 4); gy <= y1; gy++) {
        const cell = this.cells.get(gx * 65536 + gy)
        if (cell) for (const t of cell) if (t.c === ch.c && Math.hypot(t.ox - ch.ox, t.oy - ch.oy) < d && same(t)) return t
      }
    const key = Math.floor(ch.ox / 4) * 65536 + Math.floor(ch.oy / 4)
    const cell = this.cells.get(key)
    if (cell) cell.push(ch)
    else this.cells.set(key, [ch])
  }
}
