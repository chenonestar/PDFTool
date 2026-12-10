<script lang="ts">
  // 批注层：批注模式下盖在页面上。
  // - 单击选中已有批注；选中后拖动移动、拖控制点缩放
  // - 拖动按当前子工具添加新批注：文字标记拖选文字，绘图工具拖出图形
  import type { AnnotView, Point, ShapeGeom } from "../engine/annots.ts"
  import AnnotEditor from "./AnnotEditor.svelte"
  import { annotForm, boxSpec, isMarkup, isPlace, isShape, type AnnotOps, type AnnotSub } from "./annot.svelte"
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
  const canMove = $derived(!!selView && selView.movable && !selView.locked)
  let hover: number | null = $state(null)
  let drag: Rect4 | null = $state(null) // 移动 / 缩放中的外框
  let draft: ShapeGeom | null = $state(null) // 正在画的图形

  const px = (x: number) => (x - bounds[0]) * zoom
  const py = (y: number) => (y - bounds[1]) * zoom
  const box = (b: Rect4, pad = 0) =>
    `left:${px(b[0]) - pad}px;top:${py(b[1]) - pad}px;width:${(b[2] - b[0]) * zoom + pad * 2}px;height:${(b[3] - b[1]) * zoom + pad * 2}px`

  const inside = (r: Rect4, p: Point, pad: number) => p[0] >= r[0] - pad && p[0] <= r[2] + pad && p[1] >= r[1] - pad && p[1] <= r[3] + pad
  /** 点中的批注：文字标记看它覆盖的各行，其他看外框；重叠时取面积最小的 */
  function hit(p: Point): AnnotView | null {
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

  /** 按下鼠标后的通用流程：移动超过 3 像素算拖动，否则算单击 */
  function track(e: MouseEvent, onmove: (p: Point, ev: MouseEvent) => void, onup: (moved: boolean, p: Point, ev: MouseEvent) => void) {
    let moved = false
    const mv = (ev: MouseEvent) => {
      if (!moved && Math.hypot(ev.clientX - e.clientX, ev.clientY - e.clientY) < 3) return
      moved = true
      onmove(toPage(ev), ev)
    }
    window.addEventListener("mousemove", mv)
    window.addEventListener(
      "mouseup",
      (ev) => {
        window.removeEventListener("mousemove", mv)
        onup(moved, toPage(ev), ev)
      },
      { once: true },
    )
  }

  function clickSelect(p: Point) {
    onselect(null)
    ops.select(index, hit(p))
  }

  function down(e: MouseEvent) {
    if (e.button !== 0 || ops.busy) return
    // 正在输入：文本框点到别处算确定（由输入框失去焦点触发）；便签卡片要点“确定”或“取消”
    if (ops.editing) return
    e.preventDefault()
    const a = toPage(e)
    const handle = (e.target as HTMLElement).dataset?.h
    // 选中的批注：拖控制点缩放，拖本身移动
    if (selView && canMove && (handle || inside(selView.bbox, a, 2 / zoom))) return startMove(e, selView, handle ?? "")
    if (sub === "pointer") {
      const h = hit(a)
      ops.select(index, h)
      onselect(null)
      if (h && h.movable && !h.locked) startMove(e, h, "")
      return
    }
    if (isMarkup(sub)) return startMarkup(e, a)
    if (isShape(sub)) return startShape(e, a)
    if (sub === "textbox") return startTextBox(e, a)
    if (isPlace(sub)) return startPlace(e, a)
    if (sub === "note")
      return track(
        e,
        () => {},
        (moved) => {
          const h = hit(a)
          if (h || moved) return clickSelect(a)
          ops.select(index, null)
          ops.edit({ page: index, kind: "note", id: null, at: a, text: "" })
        },
      )
  }

  // ---- 文本框：拖出一个框，或者点一下（默认宽度） ----
  function startTextBox(e: MouseEvent, a: Point) {
    track(
      e,
      (p) => {
        ops.select(index, null)
        draft = { rect: [Math.min(a[0], p[0]), Math.min(a[1], p[1]), Math.max(a[0], p[0]), Math.max(a[1], p[1])] }
      },
      (moved) => {
        const g = draft
        draft = null
        if (!moved) {
          if (hit(a)) return clickSelect(a)
          ops.select(index, null)
          // 点一下：宽 200 磅（不超出页面右边），高度按文字自动加高
          const w = Math.max(60, Math.min(200, bounds[2] - a[0] - 10))
          return ops.edit({ page: index, kind: "textbox", id: null, rect: [a[0], a[1], a[0] + w, a[1]], text: "", spec: boxSpec() })
        }
        const r = g?.rect
        if (!r || r[2] - r[0] < 8) return
        ops.edit({ page: index, kind: "textbox", id: null, rect: [r[0], r[1], r[2], r[3] - r[1] < 8 ? r[1] : r[3]], text: "", spec: boxSpec() })
      },
    )
  }

  // ---- 图片、签名、图章：点一下（放在点的位置）或拖出一个框（按比例放进框里） ----
  function startPlace(e: MouseEvent, a: Point) {
    const kind = sub
    if (!isPlace(kind)) return
    track(
      e,
      (p) => {
        ops.select(index, null)
        draft = { rect: [Math.min(a[0], p[0]), Math.min(a[1], p[1]), Math.max(a[0], p[0]), Math.max(a[1], p[1])] }
      },
      (moved) => {
        const r = draft?.rect
        draft = null
        if (!moved) {
          if (hit(a)) return clickSelect(a)
          ops.select(index, null)
          return ops.place(index, kind, { at: a })
        }
        if (!r || r[2] - r[0] < 6 || r[3] - r[1] < 6) return
        ops.place(index, kind, { box: r })
      },
    )
  }

  /** 双击：文本框改文字，便签和其他批注改备注 */
  function dblclick(e: MouseEvent) {
    const h = hit(toPage(e))
    if (!h || h.locked) return
    ops.select(index, h)
    if (h.type === "FreeText" && h.box) ops.edit({ page: index, kind: "textbox", id: h.id, rect: h.bbox, text: h.contents, spec: h.box })
    else ops.edit({ page: index, kind: h.type === "Text" ? "note" : "comment", id: h.id, anchor: h.bbox, text: h.contents, label: h.label })
  }

  // ---- 移动、缩放 ----
  function startMove(e: MouseEvent, v: AnnotView, h: string) {
    const from = v.bbox
    const a = toPage(e)
    const min = 4
    track(
      e,
      (p, ev) => {
        const dx = p[0] - a[0]
        const dy = p[1] - a[1]
        if (!h) {
          drag = [from[0] + dx, from[1] + dy, from[2] + dx, from[3] + dy]
          return
        }
        let [x0, y0, x1, y1] = from
        if (h.includes("w")) x0 = Math.min(from[0] + dx, x1 - min)
        if (h.includes("e")) x1 = Math.max(from[2] + dx, x0 + min)
        if (h.includes("n")) y0 = Math.min(from[1] + dy, y1 - min)
        if (h.includes("s")) y1 = Math.max(from[3] + dy, y0 + min)
        // 拖角上的点时保持比例：图片、图章默认保持（按住 Shift 可以自由拉伸），其他按住 Shift 时保持
        if (h.length === 2 && ev.shiftKey !== v.ratio) {
          const k = Math.max((x1 - x0) / (from[2] - from[0]), (y1 - y0) / (from[3] - from[1]))
          const w = (from[2] - from[0]) * k
          const hh = (from[3] - from[1]) * k
          if (h.includes("w")) x0 = x1 - w
          else x1 = x0 + w
          if (h.includes("n")) y0 = y1 - hh
          else y1 = y0 + hh
        }
        drag = [x0, y0, x1, y1]
      },
      (moved) => {
        const to = drag
        drag = null
        if (!moved || !to) return
        if (to.every((x, i) => Math.abs(x - from[i]) < 0.1)) return
        ops.move(index, v.id, to)
      },
    )
  }

  // ---- 文字标记：拖选文字 ----
  function startMarkup(e: MouseEvent, a: Point) {
    const kind = sub
    let last = a
    let pending = false
    let started = false
    track(
      e,
      (p) => {
        last = p
        if (!started) {
          started = true
          ops.select(index, null)
        }
        if (pending) return
        pending = true
        requestAnimationFrame(async () => {
          pending = false
          const r = await engine.select(docId, index, a, last)
          if (started) onselect(r.rects.length ? { page: index, ...r } : null)
        })
      },
      async (moved, p) => {
        if (!moved) return clickSelect(a)
        started = false
        const r = await engine.select(docId, index, a, p)
        onselect(null)
        if (!isMarkup(kind)) return
        if (r.rects.length) ops.addMarkup(index, kind, r.rects)
        else ops.notice("这里没有选中文字（扫描件、图片上的字，或页面本身带旋转时，不能选取文字）")
      },
    )
  }

  // ---- 绘图 ----
  function snap45(a: Point, p: Point): Point {
    const dx = p[0] - a[0]
    const dy = p[1] - a[1]
    const len = Math.hypot(dx, dy)
    const ang = Math.round(Math.atan2(dy, dx) / (Math.PI / 4)) * (Math.PI / 4)
    return [a[0] + len * Math.cos(ang), a[1] + len * Math.sin(ang)]
  }
  function startShape(e: MouseEvent, a: Point) {
    const kind = sub
    if (!isShape(kind)) return
    const stroke: Point[] = [a]
    track(
      e,
      (p, ev) => {
        if (stroke.length === 1) ops.select(index, null)
        if (kind === "ink") {
          const l = stroke[stroke.length - 1]
          if (Math.hypot(p[0] - l[0], p[1] - l[1]) * zoom >= 1.5) stroke.push(p)
          draft = { ink: [stroke.slice()] }
        } else if (kind === "line" || kind === "arrow") {
          draft = { line: [a, ev.shiftKey ? snap45(a, p) : p] }
        } else {
          let w = p[0] - a[0]
          let h = p[1] - a[1]
          if (ev.shiftKey) {
            const m = Math.max(Math.abs(w), Math.abs(h))
            w = Math.sign(w || 1) * m
            h = Math.sign(h || 1) * m
          }
          draft = { rect: [Math.min(a[0], a[0] + w), Math.min(a[1], a[1] + h), Math.max(a[0], a[0] + w), Math.max(a[1], a[1] + h)] }
          stroke.push(p)
        }
      },
      (moved, p) => {
        const g = draft
        draft = null
        if (!moved || !g) return clickSelect(a)
        if (kind === "ink") {
          if (stroke[stroke.length - 1] !== p) stroke.push(p)
          return ops.addShape(index, kind, { ink: [stroke] })
        }
        if (g.rect && (g.rect[2] - g.rect[0] < 2 || g.rect[3] - g.rect[1] < 2)) return
        if (g.line && Math.hypot(g.line[1][0] - g.line[0][0], g.line[1][1] - g.line[0][1]) < 2) return
        ops.addShape(index, kind, g)
      },
    )
  }

  function hoverMove(e: MouseEvent) {
    if (e.buttons) return
    hover = hit(toPage(e))?.id ?? null
  }

  const draftStyle = $derived(sub !== "pointer" ? annotForm.styles[sub] : null)
  const HANDLES = ["nw", "n", "ne", "e", "se", "s", "sw", "w"]
  const CORNERS = ["nw", "ne", "se", "sw"]
  const handlePos = (h: string, b: Rect4) => {
    const x = h.includes("w") ? px(b[0]) : h.includes("e") ? px(b[2]) : (px(b[0]) + px(b[2])) / 2
    const y = h.includes("n") ? py(b[1]) : h.includes("s") ? py(b[3]) : (py(b[1]) + py(b[3])) / 2
    return `left:${x - 4}px;top:${y - 4}px`
  }
  const overSel = $derived(hover !== null && hover === selId && canMove)
</script>

<!-- svelte-ignore a11y_no_static_element_interactions -->
<div
  class="annot-layer"
  class:text={isMarkup(sub) && hover === null}
  class:cross={(isShape(sub) || sub === "textbox" || sub === "note" || isPlace(sub)) && hover === null}
  class:point={hover !== null && !overSel}
  class:moving={overSel || !!drag}
  onmousedown={down}
  ondblclick={dblclick}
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
  {#if selView && !(ops.editing && ops.editing.id === selView.id)}
    <div class="sel" class:ghost={!!drag} style={box(selView.bbox, 3)} data-testid="annot-selected">
      {#if !drag}<span class="tag">{selView.label}{selView.locked ? "（已锁定）" : ""}</span>{/if}
    </div>
    {#if canMove && !drag}
      {#each selView.ratio ? CORNERS : HANDLES as h (h)}
        <div class="hd hd-{h}" data-h={h} style={handlePos(h, [selView.bbox[0] - 3 / zoom, selView.bbox[1] - 3 / zoom, selView.bbox[2] + 3 / zoom, selView.bbox[3] + 3 / zoom])} data-testid="annot-handle-{h}"></div>
      {/each}
    {/if}
  {/if}
  {#if drag}
    <div class="sel" style={box(drag, 3)} data-testid="annot-drag"></div>
  {/if}
  {#if ops.editing && ops.editing.page === index}
    {#key `${ops.editing.kind}-${ops.editing.id}-${ops.editing.rect?.join()}-${ops.editing.at?.join()}`}
      <AnnotEditor edit={ops.editing} {bounds} {zoom} family={ops.fontFamily(ops.editing.spec?.fontId ?? "")} oncommit={ops.commit} oncancel={ops.cancel} />
    {/key}
  {/if}
  {#if draft?.rect && (sub === "textbox" || isPlace(sub))}
    <div class="sel" style={box(draft.rect)}></div>
  {:else if draft && draftStyle}
    {@const sw = Math.max(1, (draftStyle.width ?? 2) * zoom)}
    <svg class="draft" style="opacity:{draftStyle.opacity / 100}">
      <defs>
        <marker id="ah-{index}" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="5" markerHeight="5" orient="auto-start-reverse" markerUnits="strokeWidth">
          <path d="M1,1 L9,5 L1,9" fill="none" stroke={draftStyle.color} stroke-width="1.5" />
        </marker>
      </defs>
      {#if draft.rect && sub === "square"}
        <rect x={px(draft.rect[0]) + sw / 2} y={py(draft.rect[1]) + sw / 2} width={Math.max(0, (draft.rect[2] - draft.rect[0]) * zoom - sw)} height={Math.max(0, (draft.rect[3] - draft.rect[1]) * zoom - sw)} fill="none" stroke={draftStyle.color} stroke-width={sw} />
      {:else if draft.rect}
        <ellipse cx={(px(draft.rect[0]) + px(draft.rect[2])) / 2} cy={(py(draft.rect[1]) + py(draft.rect[3])) / 2} rx={Math.max(0, ((draft.rect[2] - draft.rect[0]) * zoom - sw) / 2)} ry={Math.max(0, ((draft.rect[3] - draft.rect[1]) * zoom - sw) / 2)} fill="none" stroke={draftStyle.color} stroke-width={sw} />
      {:else if draft.line}
        <line x1={px(draft.line[0][0])} y1={py(draft.line[0][1])} x2={px(draft.line[1][0])} y2={py(draft.line[1][1])} stroke={draftStyle.color} stroke-width={sw} stroke-linecap="round" marker-end={sub === "arrow" ? `url(#ah-${index})` : undefined} />
      {:else if draft.ink}
        <polyline points={draft.ink[0].map((p) => `${px(p[0])},${py(p[1])}`).join(" ")} fill="none" stroke={draftStyle.color} stroke-width={sw} stroke-linecap="round" stroke-linejoin="round" />
      {/if}
    </svg>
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
  .annot-layer.cross {
    cursor: crosshair;
  }
  .annot-layer.point {
    cursor: pointer;
  }
  .annot-layer.moving {
    cursor: move;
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
  .sel.ghost {
    opacity: 0.35;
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
  .hd {
    position: absolute;
    width: 8px;
    height: 8px;
    box-sizing: border-box;
    background: #fff;
    border: 1.5px solid var(--accent);
    border-radius: 1px;
  }
  .hd-nw,
  .hd-se {
    cursor: nwse-resize;
  }
  .hd-ne,
  .hd-sw {
    cursor: nesw-resize;
  }
  .hd-n,
  .hd-s {
    cursor: ns-resize;
  }
  .hd-e,
  .hd-w {
    cursor: ew-resize;
  }
  .draft {
    position: absolute;
    inset: 0;
    width: 100%;
    height: 100%;
    pointer-events: none;
    overflow: visible;
  }
</style>
