<script lang="ts">
  import { onMount, tick } from "svelte"
  import type { CharStyle, EditTarget, FontChoice, Rect4, RGB, RichChar, StyleSpec } from "./types"

  interface Props {
    target: EditTarget
    bounds: Rect4
    zoom: number
    busy: boolean
    fonts: FontChoice[]
    defaultFace: string // 新增文字的默认字体 id
    onapply: (rich: RichChar[]) => void
    oncancel: () => void
  }
  let { target, bounds, zoom, busy, fonts, defaultFace, onapply, oncancel }: Props = $props()

  // svelte-ignore state_referenced_locally
  const p = target.para
  // svelte-ignore state_referenced_locally
  const styles = target.styles
  const isNew = !p
  const isCell = !!p?.cell

  // ---- 内容模型：每个字一项 ----
  interface MChar {
    c: string
    s?: number // 原样式序号
    ov: StyleSpec // 覆盖
  }
  // 新增文字时"正在输入的样式"
  // svelte-ignore state_referenced_locally
  let typing: StyleSpec = $state({ face: defaultFace, size: 12, color: [0, 0, 0], bold: false })
  let model: MChar[] = p ? [...p.text].map((c, i) => ({ c, s: p.textStyles[i], ov: {} })) : []
  const original = p?.text ?? ""

  const baseOf = (m: MChar): CharStyle =>
    m.s !== undefined && styles[m.s] ? styles[m.s] : { font: "", size: 12, color: [0, 0, 0], bold: false, italic: false, serif: true }
  const eff = (m: MChar) => {
    const b = baseOf(m)
    return { face: m.ov.face, size: m.ov.size ?? b.size, color: m.ov.color ?? b.color, bold: m.ov.bold ?? b.bold, font: b.font, serif: b.serif }
  }
  const cssFamily = (e: ReturnType<typeof eff>) => {
    if (e.face) {
      const f = fonts.find((x) => x.id === e.face)
      if (f) return `"${f.family}","${f.name}",serif`
    }
    if (/kai|楷/i.test(e.font)) return '"KaiTi","楷体",serif'
    if (/hei|yahei|gothic|sans|黑/i.test(e.font)) return '"Microsoft YaHei","SimHei",sans-serif'
    if (e.serif || /song|ming|宋|serif/i.test(e.font)) return '"SimSun","宋体",serif'
    return '"Microsoft YaHei","微软雅黑",sans-serif'
  }
  const rgb = (c: RGB) => `rgb(${c.map((v) => Math.round(v * 255)).join(",")})`
  const hex = (c: RGB) => "#" + c.map((v) => Math.round(v * 255).toString(16).padStart(2, "0")).join("")
  const fromHex = (h: string): RGB => [1, 3, 5].map((i) => parseInt(h.slice(i, i + 2), 16) / 255) as RGB
  const keyOf = (m: MChar) => `${m.s ?? -1}|${JSON.stringify(m.ov)}`

  let ed: HTMLDivElement

  /** 按模型重新生成编辑区内容（同样式的字合成一个 span） */
  function render() {
    ed.textContent = ""
    let i = 0
    while (i < model.length) {
      const k = keyOf(model[i])
      let j = i
      let text = ""
      while (j < model.length && keyOf(model[j]) === k) text += model[j++].c
      const span = document.createElement("span")
      span.dataset.s = String(model[i].s ?? -1)
      span.dataset.ov = JSON.stringify(model[i].ov)
      const e = eff(model[i])
      span.style.cssText = `font-size:${e.size * zoom}px;color:${rgb(e.color)};font-weight:${e.bold ? 700 : 400};font-family:${cssFamily(e)}`
      span.textContent = text
      ed.appendChild(span)
      i = j
    }
  }

  /** 从编辑区读回模型（输入的新字沿用所在 span 的样式） */
  function read(): MChar[] {
    const out: MChar[] = []
    const walk = (node: Node, inherit: MChar | null) => {
      for (const n of node.childNodes) {
        if (n.nodeType === Node.TEXT_NODE) {
          for (const c of n.textContent ?? "") out.push({ c, s: inherit?.s, ov: { ...(inherit?.ov ?? (isNew ? typing : {})) } })
        } else if (n instanceof HTMLBRElement) {
          out.push({ c: "\n", s: inherit?.s, ov: { ...(inherit?.ov ?? {}) } })
        } else if (n instanceof HTMLElement) {
          let here = inherit
          if (n.dataset.s !== undefined) {
            const s = Number(n.dataset.s)
            here = { c: "", s: s >= 0 ? s : undefined, ov: JSON.parse(n.dataset.ov || "{}") }
          }
          if ((n.tagName === "DIV" || n.tagName === "P") && out.length && out[out.length - 1].c !== "\n") out.push({ c: "\n", s: here?.s, ov: { ...(here?.ov ?? {}) } })
          walk(n, here ?? (p ? { c: "", s: p.style, ov: {} } : null))
        }
      }
    }
    walk(ed, p ? { c: "", s: p.style, ov: {} } : null)
    return out
  }

  // ---- 选区（按码点计数） ----
  // 点工具条上的下拉框、颜色等控件时焦点会离开编辑区，所以随时记住最后一次的选区
  let lastSel: [number, number] | null = null
  function selection(): [number, number] | null {
    const sel = getSelection()
    if (!sel || !sel.rangeCount || !ed.contains(sel.anchorNode)) return null
    const r = sel.getRangeAt(0)
    const count = (node: Node, off: number) => {
      const pre = document.createRange()
      pre.setStart(ed, 0)
      pre.setEnd(node, off)
      return [...pre.toString()].length
    }
    return [count(r.startContainer, r.startOffset), count(r.endContainer, r.endOffset)]
  }
  function restore(a: number, b: number) {
    const find = (target: number): [Node, number] => {
      const w = document.createTreeWalker(ed, NodeFilter.SHOW_TEXT)
      let n: Node | null
      let seen = 0
      let last: Node = ed
      while ((n = w.nextNode())) {
        const cps = [...(n.textContent ?? "")]
        if (seen + cps.length >= target) return [n, cps.slice(0, target - seen).join("").length]
        seen += cps.length
        last = n
      }
      return [last, last === ed ? 0 : (last.textContent ?? "").length]
    }
    const [sn, so] = find(a)
    const [en, eo] = find(b)
    const r = document.createRange()
    r.setStart(sn, so)
    r.setEnd(en, eo)
    const sel = getSelection()!
    sel.removeAllRanges()
    sel.addRange(r)
  }

  // ---- 格式工具条 ----
  let fmt = $state({ face: "", size: 12, color: "#000000", bold: false })
  function syncToolbar() {
    const m = read()
    const sel = selection() ?? lastSel
    const at = sel ? Math.min(sel[0], Math.max(0, m.length - 1)) : 0
    const e = m[at] ? eff(m[at]) : { face: typing.face, size: typing.size!, color: typing.color!, bold: typing.bold! }
    fmt = { face: e.face ?? "", size: Math.round(e.size * 10) / 10, color: hex(e.color as RGB), bold: !!e.bold }
  }

  /** 把格式应用到选中的字；没有选中时应用到整段（新增文字时同时改"正在输入的样式"） */
  function apply(spec: StyleSpec) {
    model = read()
    const sel = selection() ?? lastSel
    let [a, b] = sel && sel[1] > sel[0] ? sel : [0, model.length]
    if (isNew && (!sel || sel[0] === sel[1])) typing = { ...typing, ...spec }
    for (let i = a; i < b; i++) model[i].ov = { ...model[i].ov, ...spec }
    if (spec.face === "") for (let i = a; i < b; i++) delete model[i].ov.face
    render()
    autosize()
    ed.focus()
    if (sel) restore(a, b)
    syncToolbar()
  }

  // ---- 外观：背景取页面颜色 ----
  let bg = $state("#ffffff")
  function sampleBackground() {
    const canvas = document.querySelector<HTMLCanvasElement>(`[data-page="${target.page}"] canvas`)
    const ctx = canvas?.getContext("2d", { willReadFrequently: true })
    if (!canvas || !ctx || !canvas.width || !p) return
    const k = canvas.width / (bounds[2] - bounds[0])
    const b = p.bbox
    const pts: number[][] = []
    for (let i = 0; i <= 6; i++) {
      const x = b[0] + ((b[2] - b[0]) * i) / 6
      pts.push([x, b[1] - 1.2], [x, b[3] + 1.2])
    }
    for (const y of [b[1], (b[1] + b[3]) / 2, b[3]]) pts.push([b[0] - 1.2, y], [b[2] + 1.2, y])
    const count = new Map<string, number>()
    for (const [x, y] of pts) {
      const px = Math.round((x - bounds[0]) * k)
      const py = Math.round((y - bounds[1]) * k)
      if (px < 0 || py < 0 || px >= canvas.width || py >= canvas.height) continue
      const d = ctx.getImageData(px, py, 1, 1).data
      const key = `${d[0]},${d[1]},${d[2]}`
      count.set(key, (count.get(key) ?? 0) + 1)
    }
    const best = [...count.entries()].sort((x, y) => y[1] - x[1])[0]
    if (!best) return
    const [r, g, bl] = best[0].split(",").map(Number)
    const st = styles[p.style]
    const lumBg = (0.299 * r + 0.587 * g + 0.114 * bl) / 255
    const lumText = st ? 0.299 * st.color[0] + 0.587 * st.color[1] + 0.114 * st.color[2] : 0
    if (Math.abs(lumBg - lumText) > 0.3) bg = `rgb(${r},${g},${bl})`
  }

  // 位置和大小
  const box = $derived.by(() => {
    if (p) {
      const left = (p.align === "center" || p.align === "right" ? Math.min(p.left, p.bbox[0]) : p.left) - bounds[0]
      const width = Math.max(p.right, p.bbox[2]) - bounds[0] - left
      return { left, top: p.bbox[1] - bounds[1], width }
    }
    const b = target.box!
    return { left: b.x - bounds[0], top: b.y - bounds[1], width: b.w }
  })
  const flip = $derived(box.left > (bounds[2] - bounds[0]) / 2)
  const lineHeight = $derived(p ? p.pitch * zoom : 12 * 1.5 * zoom)

  function autosize() {
    if (isCell) {
      ed.style.width = ""
      if (ed.scrollWidth > ed.clientWidth) ed.style.width = ed.scrollWidth + 8 + "px"
    }
  }

  onMount(() => {
    const onSel = () => {
      const s = selection()
      if (s) lastSel = s
    }
    document.addEventListener("selectionchange", onSel)
    sampleBackground()
    render()
    tick().then(() => {
      autosize()
      ed.focus()
      const r = document.createRange()
      r.selectNodeContents(ed)
      r.collapse(false)
      getSelection()?.removeAllRanges()
      getSelection()?.addRange(r)
      syncToolbar()
    })
    return () => document.removeEventListener("selectionchange", onSel)
  })

  function submit() {
    const m = read()
    onapply(m.map((x) => ({ c: x.c, s: x.s, ov: Object.keys(x.ov).length ? x.ov : undefined })))
  }

  function onkey(e: KeyboardEvent) {
    e.stopPropagation()
    if (e.key === "Escape") {
      e.preventDefault()
      oncancel()
    } else if (e.key === "Enter" && (e.ctrlKey || e.metaKey || isCell)) {
      e.preventDefault()
      submit()
    } else if (e.key === "Enter") {
      e.preventDefault()
      document.execCommand("insertText", false, "\n")
    } else if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "b") {
      e.preventDefault()
      apply({ bold: !fmt.bold })
    }
  }
  function onpaste(e: ClipboardEvent) {
    e.preventDefault()
    const t = e.clipboardData?.getData("text/plain") ?? ""
    document.execCommand("insertText", false, isCell ? t.replace(/\s*\n\s*/g, " ") : t)
  }
  // 文字变了，或者改了格式，都算有修改
  const changed = () => {
    if (isNew) return true
    const m = read()
    return m.map((x) => x.c).join("") !== original || m.some((x) => Object.keys(x.ov).length > 0)
  }
</script>

<div class="editor" style="left:{box.left * zoom - 4}px;top:{box.top * zoom - 4}px;width:{box.width * zoom + 8}px">
  <!-- svelte-ignore a11y_no_static_element_interactions -->
  <div
    class="text"
    class:cell={isCell}
    bind:this={ed}
    contenteditable={!busy}
    spellcheck="false"
    data-testid="para-editor"
    role="textbox"
    tabindex="0"
    aria-multiline={!isCell}
    style="background:{bg};line-height:{lineHeight}px;min-height:{lineHeight}px;text-indent:{p && (p.align === 'left' || p.align === 'justify')
      ? p.firstIndent * zoom
      : 0}px;text-align:{p ? (p.align === 'justify' ? 'justify' : p.align) : 'left'}"
    onkeydown={onkey}
    onpaste={onpaste}
    oninput={autosize}
    onkeyup={syncToolbar}
    onmouseup={syncToolbar}
  ></div>
  <div class="bar" class:flip>
    <div class="fmt">
      <select
        title="字体"
        value={fmt.face}
        onchange={(e) => apply({ face: (e.currentTarget as HTMLSelectElement).value })}
        data-testid="fmt-font"
      >
        {#if !isNew}<option value="">原字体</option>{/if}
        {#each fonts as f (f.id)}<option value={f.id}>{f.name}</option>{/each}
      </select>
      <input
        class="size"
        type="number"
        min="4"
        max="96"
        step="0.5"
        title="字号（磅）"
        value={fmt.size}
        onchange={(e) => {
          const v = Number((e.currentTarget as HTMLInputElement).value)
          if (v >= 4 && v <= 96) apply({ size: v })
        }}
        data-testid="fmt-size"
      />
      <input
        type="color"
        title="颜色"
        value={fmt.color}
        onchange={(e) => apply({ color: fromHex((e.currentTarget as HTMLInputElement).value) })}
        data-testid="fmt-color"
      />
      <button class="b" class:on={fmt.bold} title="粗体 (Ctrl+B)" onmousedown={(e) => e.preventDefault()} onclick={() => apply({ bold: !fmt.bold })} data-testid="fmt-bold">B</button>
    </div>
    <span class="hint">{isNew ? "新文字" : isCell ? "表格单元格" : `${p!.lines} 行`} · 选中文字可单独改格式</span>
    {#if !isNew}
      <button class="ghost danger" onclick={() => onapply([])} disabled={busy} title="删除这一整段" data-testid="para-delete">删除整段</button>
    {/if}
    <button class="ghost" onclick={oncancel} disabled={busy}>取消 <kbd>Esc</kbd></button>
    <button class="primary" onclick={() => changed() && submit()} disabled={busy} data-testid="para-apply">
      {busy ? "正在写入…" : "确定"} <kbd>{isCell ? "Enter" : "Ctrl+Enter"}</kbd>
    </button>
  </div>
</div>

<style>
  .editor {
    position: absolute;
    z-index: 10;
  }
  .text {
    box-sizing: border-box;
    width: 100%;
    padding: 3px;
    border: 1.5px solid var(--accent);
    border-radius: 3px;
    box-shadow: 0 0 0 4px rgba(31, 111, 235, 0.15);
    outline: none;
    white-space: pre-wrap;
    word-break: break-all;
    color: #000;
  }
  .text.cell {
    white-space: pre;
    min-width: 100%;
    width: auto;
  }
  .bar {
    width: max-content;
    min-width: 100%;
    box-sizing: border-box;
    display: flex;
    align-items: center;
    gap: 6px;
    justify-content: flex-end;
    margin-top: 4px;
    padding: 4px;
    font-size: 12px;
    background: var(--bg);
    border: 1px solid var(--line);
    border-radius: 6px;
    box-shadow: 0 4px 12px rgba(0, 0, 0, 0.12);
  }
  .bar.flip {
    position: absolute;
    right: 0;
  }
  .fmt {
    display: flex;
    align-items: center;
    gap: 3px;
    padding-right: 6px;
    border-right: 1px solid var(--line);
  }
  .fmt select,
  .fmt input {
    font: inherit;
    font-size: 12px;
    border: 1px solid var(--line);
    border-radius: 4px;
    padding: 2px 4px;
    background: var(--bg);
  }
  .fmt select {
    max-width: 130px;
  }
  .fmt .size {
    width: 52px;
  }
  .fmt input[type="color"] {
    width: 28px;
    height: 24px;
    padding: 1px;
  }
  .b {
    font-weight: 700;
    padding: 1px 8px;
    border: 1px solid var(--line);
  }
  .b.on {
    background: rgba(31, 111, 235, 0.12);
    color: var(--accent);
    border-color: var(--accent);
  }
  .hint {
    color: var(--muted);
    margin-right: auto;
    padding: 0 6px;
    white-space: nowrap;
  }
  .bar button {
    white-space: nowrap;
  }
  .danger {
    color: #b42318;
  }
  kbd {
    font-family: inherit;
    font-size: 11px;
    opacity: 0.7;
  }
</style>
