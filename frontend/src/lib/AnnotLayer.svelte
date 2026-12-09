<script lang="ts">
  // 批注层：批注模式下盖在页面上。单击选中已有批注；拖动按当前子工具添加新批注。
  import type { AnnotView } from "../engine/annots.ts"
  import type { AnnotOps, AnnotSub } from "./annot.svelte"
  import type { Engine } from "./engine"
  import type { Rect4, Selection } from "./types"

  interface Props {
    engine: Engine
    docId: number
    index: number
    bounds: Rect4
    zoom: number
    version: number
    sub: AnnotSub
    ops: AnnotOps
    toPage: (e: MouseEvent) => [number, number]
    onselect: (s: Selection | null) => void
  }
  let { engine, docId, index, bounds, zoom, version, sub, ops, toPage, onselect }: Props = $props()

  let list: AnnotView[] = $state([])
  let loadedKey = ""
  $effect(() => {
    const key = `${version}`
    if (key === loadedKey) return
    loadedKey = key
    engine.annots(docId, index).then((r) => {
      if (loadedKey === key) list = r
    })
  })

  const selId = $derived(ops.selected?.page === index ? ops.selected.id : null)
  const selView = $derived(list.find((a) => a.id === selId) ?? null)
  let hover: number | null = $state(null)

  const box = (b: Rect4, pad = 0) =>
    `left:${(b[0] - bounds[0]) * zoom - pad}px;top:${(b[1] - bounds[1]) * zoom - pad}px;width:${(b[2] - b[0]) * zoom + pad * 2}px;height:${(b[3] - b[1]) * zoom + pad * 2}px`

  const inside = (r: Rect4, p: [number, number], pad: number) => p[0] >= r[0] - pad && p[0] <= r[2] + pad && p[1] >= r[1] - pad && p[1] <= r[3] + pad
  /** 点中的批注：文字标记看它覆盖的各行，其他看外框；重叠时取面积最小的 */
  function hit(p: [number, number]): AnnotView | null {
    const pad = 2 / zoom
    let best: AnnotView | null = null
    let bestArea = Infinity
    for (const a of list) {
      const rs = a.quads.length ? a.quads : [a.bbox]
      if (!rs.some((r) => inside(r, p, pad))) continue
      const area = (a.bbox[2] - a.bbox[0]) * (a.bbox[3] - a.bbox[1])
      if (area < bestArea) {
        best = a
        bestArea = area
      }
    }
    return best
  }

  const isMarkup = $derived(sub !== "pointer")

  function down(e: MouseEvent) {
    if (e.button !== 0 || ops.busy) return
    e.preventDefault()
    const a = toPage(e)
    let moved = false
    let last = a
    let pending = false
    let rects: Rect4[] = []
    const mv = (ev: MouseEvent) => {
      last = toPage(ev)
      if (!moved && Math.hypot(ev.clientX - e.clientX, ev.clientY - e.clientY) < 3) return
      if (!moved) {
        moved = true
        if (isMarkup) ops.select(index, null)
      }
      if (!isMarkup || pending) return
      pending = true
      requestAnimationFrame(async () => {
        pending = false
        const r = await engine.select(docId, index, a, last)
        rects = r.rects
        if (moved) onselect(r.rects.length ? { page: index, ...r } : null)
      })
    }
    window.addEventListener("mousemove", mv)
    window.addEventListener(
      "mouseup",
      async () => {
        window.removeEventListener("mousemove", mv)
        if (!moved) {
          onselect(null)
          ops.select(index, hit(a))
          return
        }
        if (!isMarkup) return
        const r = await engine.select(docId, index, a, last)
        rects = r.rects
        onselect(null)
        if (sub === "pointer") return
        if (rects.length) ops.addMarkup(index, sub, rects)
        else ops.notice("这里没有选中文字（扫描件、图片上的字，或页面本身带旋转时，不能选取文字）")
      },
      { once: true },
    )
  }

  function hoverMove(e: MouseEvent) {
    if (e.buttons) return
    hover = hit(toPage(e))?.id ?? null
  }
</script>

<!-- svelte-ignore a11y_no_static_element_interactions -->
<div
  class="annot-layer"
  class:text={isMarkup && hover === null}
  class:point={hover !== null}
  onmousedown={down}
  onmousemove={hoverMove}
  onmouseleave={() => (hover = null)}
  data-testid="annot-layer"
>
  {#each list as a (a.id)}
    {#if a.id === hover && a.id !== selId}
      {#each a.quads.length ? a.quads : [a.bbox] as r, ri (ri)}
        <div class="hov" style={box(r, 1)}></div>
      {/each}
    {/if}
    <div class="slot" style={box(a.bbox)} data-annot={a.id} data-type={a.type}></div>
  {/each}
  {#if selView}
    <div class="sel" style={box(selView.bbox, 3)} data-testid="annot-selected">
      <span class="tag">{selView.label}{selView.locked ? "（已锁定）" : ""}</span>
    </div>
  {/if}
</div>

<style>
  .annot-layer {
    position: absolute;
    inset: 0;
    cursor: default;
  }
  .annot-layer.text {
    cursor: text;
  }
  .annot-layer.point {
    cursor: pointer;
  }
  .slot {
    position: absolute;
    pointer-events: none;
  }
  .hov {
    position: absolute;
    pointer-events: none;
    outline: 1px solid rgb(31 111 235 / 0.55);
    border-radius: 2px;
  }
  .sel {
    position: absolute;
    pointer-events: none;
    border: 1.5px dashed var(--accent);
    border-radius: 2px;
  }
  .tag {
    position: absolute;
    left: -1.5px;
    bottom: 100%;
    margin-bottom: 2px;
    background: var(--accent);
    color: #fff;
    font-size: 11px;
    line-height: 16px;
    padding: 0 5px;
    border-radius: 3px;
    white-space: nowrap;
  }
</style>
