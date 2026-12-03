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
    onselect: (id: number | null) => void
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

  /** mode: move 移动，resize 拖右下角缩放（默认保持比例，按住 Shift 自由缩放） */
  function start(e: MouseEvent, im: ImageView, mode: "move" | "resize") {
    if (e.button !== 0 || busy) return
    e.preventDefault()
    e.stopPropagation()
    onselect(im.id)
    const x0 = e.clientX
    const y0 = e.clientY
    const b = im.bbox
    const ratio = (b[2] - b[0]) / (b[3] - b[1])
    let moved = false
    const mv = (ev: MouseEvent) => {
      const dx = (ev.clientX - x0) / zoom
      const dy = (ev.clientY - y0) / zoom
      if (Math.abs(dx) + Math.abs(dy) > 1) moved = true
      if (mode === "move") drag = { id: im.id, rect: [b[0] + dx, b[1] + dy, b[2] + dx, b[3] + dy] }
      else {
        let w = Math.max(8, b[2] - b[0] + dx)
        let h = Math.max(8, b[3] - b[1] + dy)
        if (!ev.shiftKey) {
          // 保持比例：取变化较大的一边
          if (w / ratio > h) h = w / ratio
          else w = h * ratio
        }
        drag = { id: im.id, rect: [b[0], b[1], b[0] + w, b[1] + h] }
      }
    }
    window.addEventListener("mousemove", mv)
    window.addEventListener(
      "mouseup",
      () => {
        window.removeEventListener("mousemove", mv)
        const d = drag
        drag = null
        if (moved && d) onmove(d.id, d.rect)
      },
      { once: true },
    )
  }
</script>

<!-- svelte-ignore a11y_no_static_element_interactions, a11y_click_events_have_key_events -->
<div class="layer" onmousedown={() => onselect(null)}>
  {#each images as im (im.id)}
    <div
      class="img"
      class:sel={selected === im.id}
      style={style(drag?.id === im.id ? drag.rect : im.bbox)}
      onmousedown={(e) => start(e, im, "move")}
      title="拖动移动；拖右下角缩放（按住 Shift 不保持比例）"
      data-image={im.id}
    >
      {#if selected === im.id}
        <div class="handle" onmousedown={(e) => start(e, im, "resize")} data-testid="img-resize"></div>
        {#if !drag}
          <div class="tools" onmousedown={(e) => e.stopPropagation()}>
            <span class="info">{im.w}×{im.h} 像素</span>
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
    right: -6px;
    bottom: -6px;
    width: 11px;
    height: 11px;
    background: #fff;
    border: 1.5px solid var(--accent);
    border-radius: 2px;
    cursor: nwse-resize;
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
