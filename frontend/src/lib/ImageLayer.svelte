<script lang="ts">
  import type { Engine } from "./engine"
  import type { ImageView, Rect4 } from "./types"

  interface Props {
    engine: Engine
    docId: number
    index: number
    bounds: Rect4
    zoom: number
    version: number
    selected: number | null // 选中的图片 id（本页）
    busy: boolean
    onselect: (id: number | null, info?: ImageView) => void
    onmove: (id: number, to: Rect4) => void
    onreplace: (id: number) => void
    onexport: (id: number) => void
    ondelete: (id: number) => void
  }
  let { engine, docId, index, bounds, zoom, version, selected, busy, onselect, onmove, onreplace, onexport, ondelete }: Props = $props()

  let images: ImageView[] = $state([])
  let loadedKey = ""
  $effect(() => {
    const key = `${version}`
    if (key === loadedKey) return
    loadedKey = key
    engine.images(docId, index).then((list) => {
      if (loadedKey === key) images = list.filter((im) => im.bbox[2] - im.bbox[0] > 4 && im.bbox[3] - im.bbox[1] > 4)
    })
  })

  // 拖动中的位置（页面坐标）
  let drag: { id: number; rect: Rect4 } | null = $state(null)
  const style = (b: Rect4) =>
    `left:${(b[0] - bounds[0]) * zoom}px;top:${(b[1] - bounds[1]) * zoom}px;width:${(b[2] - b[0]) * zoom}px;height:${(b[3] - b[1]) * zoom}px`

  type Handle = "nw" | "n" | "ne" | "e" | "se" | "s" | "sw" | "w"
  const HANDLES: Handle[] = ["nw", "n", "ne", "e", "se", "s", "sw", "w"]
  let free = $state(false) // 拖角时按住了 Shift（自由缩放）

  /**
   * mode：move 移动；或拖某个控制点缩放——
   * 拖四个角保持比例（按住 Shift 自由缩放），拖四条边只改宽或高
   */
  function start(e: MouseEvent, im: ImageView, mode: "move" | Handle) {
    if (e.button !== 0 || busy) return
    e.preventDefault()
    e.stopPropagation()
    onselect(im.id, im)
    const x0 = e.clientX
    const y0 = e.clientY
    const b = im.bbox
    const ratio = (b[2] - b[0]) / (b[3] - b[1])
    let moved = false
    const mv = (ev: MouseEvent) => {
      const dx = (ev.clientX - x0) / zoom
      const dy = (ev.clientY - y0) / zoom
      if (Math.abs(dx) + Math.abs(dy) > 1) moved = true
      if (mode === "move") {
        drag = { id: im.id, rect: [b[0] + dx, b[1] + dy, b[2] + dx, b[3] + dy] }
        return
      }
      let [l, t, r, btm] = b
      if (mode.includes("w")) l = Math.min(b[0] + dx, b[2] - 8)
      if (mode.includes("e")) r = Math.max(b[2] + dx, b[0] + 8)
      if (mode.includes("n")) t = Math.min(b[1] + dy, b[3] - 8)
      if (mode.includes("s")) btm = Math.max(b[3] + dy, b[1] + 8)
      const corner = mode.length === 2
      free = corner && ev.shiftKey
      if (corner && !ev.shiftKey) {
        // 保持比例：以变化较大的一边为准，固定对角
        let w = r - l
        let h = btm - t
        if (w / ratio > h) h = w / ratio
        else w = h * ratio
        if (mode.includes("w")) l = r - w
        else r = l + w
        if (mode.includes("n")) t = btm - h
        else btm = t + h
      }
      drag = { id: im.id, rect: [l, t, r, btm] }
    }
    window.addEventListener("mousemove", mv)
    window.addEventListener(
      "mouseup",
      () => {
        window.removeEventListener("mousemove", mv)
        const d = drag
        drag = null
        free = false
        if (moved && d) onmove(d.id, d.rect)
      },
      { once: true },
    )
  }

  const SUB: Record<string, string> = { Stamp: "图章批注", Screen: "屏幕批注", FreeText: "文本框批注", Ink: "手绘批注", FileAttachment: "附件批注", Square: "矩形批注", Widget: "表单控件" }
  const kindLabel = (im: ImageView) => {
    if (im.kind === "content") return "正文图片"
    if (im.kind === "widget") return im.signed ? "电子签章（已签名）" : im.sub === "Sig" ? "签名域（未签名）" : "表单控件外观"
    return `批注中的图片（${SUB[im.sub] ?? im.sub ?? "批注"}）`
  }
  const mm = (pt: number) => Math.round((pt / 72) * 25.4)
</script>

<!-- svelte-ignore a11y_no_static_element_interactions, a11y_click_events_have_key_events -->
<div class="layer" onmousedown={() => onselect(null)}>
  {#each images as im (im.id)}
    <div
      class="img"
      class:sel={selected === im.id}
      style={style(drag?.id === im.id ? drag.rect : im.bbox)}
      onmousedown={(e) => start(e, im, "move")}
      title="拖动移动；拖四角等比缩放（按住 Shift 自由缩放），拖四边只改宽或高"
      data-image={im.id}
      data-kind={im.kind}
    >
      {#if selected === im.id}
        {#each HANDLES as h (h)}
          <div class="handle {h}" onmousedown={(e) => start(e, im, h)} data-testid="img-handle-{h}"></div>
        {/each}
        {#if drag}
          {@const r = drag.rect}
          <div class="size">{mm(r[2] - r[0])} × {mm(r[3] - r[1])} 毫米{free ? " · 自由缩放" : ""}</div>
        {:else}
          <div class="tools" onmousedown={(e) => e.stopPropagation()}>
            <span class="info">{kindLabel(im)} · {im.w}×{im.h} 像素</span>
            <button onclick={() => onreplace(im.id)} disabled={busy} data-testid="img-replace">替换…</button>
            <button onclick={() => onexport(im.id)} disabled={busy} data-testid="img-export">导出…</button>
            <button class="danger" onclick={() => ondelete(im.id)} disabled={busy} data-testid="img-delete">删除</button>
          </div>
        {/if}
      {/if}
    </div>
  {/each}
</div>

<style>
  .layer {
    position: absolute;
    inset: 0;
  }
  .img {
    position: absolute;
    box-sizing: border-box;
    border: 1px dashed rgba(31, 111, 235, 0.6);
    cursor: move;
  }
  .img:hover {
    background: rgba(31, 111, 235, 0.06);
  }
  .img.sel {
    border: 1.5px solid var(--accent);
    box-shadow: 0 0 0 3px rgba(31, 111, 235, 0.15);
  }
  .handle {
    position: absolute;
    width: 10px;
    height: 10px;
    margin: -5px 0 0 -5px;
    background: #fff;
    border: 1.5px solid var(--accent);
    border-radius: 2px;
    box-sizing: border-box;
  }
  .handle.nw { left: 0; top: 0; cursor: nwse-resize; }
  .handle.n { left: 50%; top: 0; cursor: ns-resize; }
  .handle.ne { left: 100%; top: 0; cursor: nesw-resize; }
  .handle.e { left: 100%; top: 50%; cursor: ew-resize; }
  .handle.se { left: 100%; top: 100%; cursor: nwse-resize; }
  .handle.s { left: 50%; top: 100%; cursor: ns-resize; }
  .handle.sw { left: 0; top: 100%; cursor: nesw-resize; }
  .handle.w { left: 0; top: 50%; cursor: ew-resize; }
  .size {
    position: absolute;
    left: 0;
    top: calc(100% + 8px);
    padding: 2px 8px;
    background: rgba(0, 0, 0, 0.75);
    color: #fff;
    border-radius: 4px;
    font-size: 12px;
    white-space: nowrap;
  }
  .tools {
    position: absolute;
    left: 0;
    top: calc(100% + 8px);
    display: flex;
    align-items: center;
    gap: 4px;
    padding: 4px;
    width: max-content;
    background: var(--bg);
    border: 1px solid var(--line);
    border-radius: 6px;
    box-shadow: 0 4px 12px rgba(0, 0, 0, 0.12);
    cursor: default;
    z-index: 5;
    font-size: 12px;
  }
  .info {
    color: var(--muted);
    padding: 0 6px;
  }
  .danger {
    color: #b42318;
  }
</style>
