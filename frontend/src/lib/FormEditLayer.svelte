<script lang="ts">
  // 表单编辑层（「表单」工具）：显示全部表单域的框；点选、拖动移动、拖控制点缩放；
  // 选了要添加的类型时，在空白处点一下或拖出一个框添加。
  import type { FieldView } from "../engine/forms.ts"
  import type { Engine } from "./engine"
  import type { FieldAddKind, FormEditOps, Rect4 } from "./types"

  interface Props {
    engine: Engine
    docId: number
    index: number
    bounds: Rect4
    zoom: number
    version: number
    ops: FormEditOps
    toPage: (e: MouseEvent) => [number, number]
  }
  let { engine, docId, index, bounds, zoom, version, ops, toPage }: Props = $props()

  let fields: FieldView[] = $state([])
  let loadedKey = ""
  $effect(() => {
    const key = `${docId}|${version}`
    if (key === loadedKey) return
    loadedKey = key
    engine.fields(docId, index).then((r) => {
      if (loadedKey !== key) return
      fields = r
      // 选中的域的属性可能变了（撤销等）：更新
      const sel = ops.selected
      if (sel && sel.page === index) ops.select(index, r.find((f) => f.id === sel.id) ?? null)
    })
  })

  // 拖动中的框（移动、缩放、新建）
  let drag: { id: number | null; rect: Rect4 } | null = $state(null)

  const box = (b: Rect4) =>
    `left:${(b[0] - bounds[0]) * zoom}px;top:${(b[1] - bounds[1]) * zoom}px;width:${(b[2] - b[0]) * zoom}px;height:${(b[3] - b[1]) * zoom}px`

  // 点一下添加时的默认大小（磅）
  const SIZES: Record<FieldAddKind, [number, number]> = {
    text: [150, 22],
    multiline: [220, 60],
    checkbox: [14, 14],
    radio: [14, 14],
    combo: [150, 22],
    list: [150, 60],
  }
  const LABELS: Record<string, string> = { text: "文本框", checkbox: "复选框", radio: "单选", combo: "下拉框", list: "列表框", button: "按钮", signature: "签名域" }

  const clamp = (r: Rect4): Rect4 => {
    const w = r[2] - r[0]
    const h = r[3] - r[1]
    const x = Math.min(Math.max(r[0], bounds[0]), bounds[2] - w)
    const y = Math.min(Math.max(r[1], bounds[1]), bounds[3] - h)
    return [x, y, x + w, y + h]
  }

  function track(e: MouseEvent, onmove: (p: [number, number], ev: MouseEvent) => void, onup: (moved: boolean) => void) {
    const a = toPage(e)
    let moved = false
    const mv = (ev: MouseEvent) => {
      const p = toPage(ev)
      if (!moved && Math.hypot(p[0] - a[0], p[1] - a[1]) * zoom < 3) return
      moved = true
      onmove(p, ev)
    }
    window.addEventListener("mousemove", mv)
    window.addEventListener(
      "mouseup",
      () => {
        window.removeEventListener("mousemove", mv)
        onup(moved)
      },
      { once: true },
    )
    return a
  }

  // 空白处：添加（选了类型时）或取消选择
  function downBlank(e: MouseEvent) {
    if (e.button !== 0 || ops.busy) return
    e.preventDefault()
    const kind = ops.adding
    if (!kind) {
      ops.select(index, null)
      return
    }
    const a = track(
      e,
      (p) => (drag = { id: null, rect: [Math.min(a[0], p[0]), Math.min(a[1], p[1]), Math.max(a[0], p[0]), Math.max(a[1], p[1])] }),
      (moved) => {
        let r = drag?.rect
        drag = null
        if (!moved || !r || r[2] - r[0] < 4 || r[3] - r[1] < 4) {
          const [w, h] = SIZES[kind]
          r = [a[0], a[1], a[0] + w, a[1] + h]
        } else if (kind === "checkbox" || kind === "radio") {
          // 复选框、单选按钮保持正方形
          const s = Math.min(r[2] - r[0], r[3] - r[1])
          r = [r[0], r[1], r[0] + s, r[1] + s]
        }
        ops.add(index, kind, clamp(r))
      },
    )
  }

  // 点在域上：选中，拖动移动
  function downField(e: MouseEvent, f: FieldView) {
    if (e.button !== 0) return
    e.preventDefault()
    e.stopPropagation()
    ops.select(index, f)
    if (ops.busy) return
    const r0 = f.rect
    const a = track(
      e,
      (p) => (drag = { id: f.id, rect: clamp([r0[0] + p[0] - a[0], r0[1] + p[1] - a[1], r0[2] + p[0] - a[0], r0[3] + p[1] - a[1]]) }),
      (moved) => {
        const r = drag?.rect
        drag = null
        if (moved && r) ops.move(index, f.id, r)
      },
    )
  }

  // 控制点：h 是要动的边（l、t、r、b 的组合）
  function downHandle(e: MouseEvent, f: FieldView, h: string) {
    if (e.button !== 0 || ops.busy) return
    e.preventDefault()
    e.stopPropagation()
    const r0 = f.rect
    const square = f.kind === "checkbox" || f.kind === "radio"
    const a = track(
      e,
      (p) => {
        const dx = p[0] - a[0]
        const dy = p[1] - a[1]
        let [x0, y0, x1, y1] = r0
        if (h.includes("l")) x0 = Math.min(r0[0] + dx, r0[2] - 6)
        if (h.includes("r")) x1 = Math.max(r0[2] + dx, r0[0] + 6)
        if (h.includes("t")) y0 = Math.min(r0[1] + dy, r0[3] - 6)
        if (h.includes("b")) y1 = Math.max(r0[3] + dy, r0[1] + 6)
        if (square) {
          const s = Math.max(x1 - x0, y1 - y0)
          if (h.includes("l")) x0 = x1 - s
          else x1 = x0 + s
          if (h.includes("t")) y0 = y1 - s
          else y1 = y0 + s
        }
        x0 = Math.max(x0, bounds[0])
        y0 = Math.max(y0, bounds[1])
        x1 = Math.min(x1, bounds[2])
        y1 = Math.min(y1, bounds[3])
        drag = { id: f.id, rect: [x0, y0, x1, y1] }
      },
      (moved) => {
        const r = drag?.rect
        drag = null
        if (moved && r) ops.move(index, f.id, r)
      },
    )
  }

  const HANDLES = ["lt", "t", "rt", "r", "rb", "b", "lb", "l"]
  const handlePos = (h: string) => {
    const x = h.includes("l") ? "0%" : h.includes("r") ? "100%" : "50%"
    const y = h.includes("t") ? "0%" : h.includes("b") ? "100%" : "50%"
    return `left:${x};top:${y}`
  }
  const isSel = (f: FieldView) => ops.selected?.page === index && ops.selected.id === f.id
</script>

<!-- svelte-ignore a11y_no_static_element_interactions -->
<div class="layer" class:adding={!!ops.adding} onmousedown={downBlank} data-testid="form-edit-layer">
  {#each fields as f (f.id)}
    {@const r = drag && drag.id === f.id ? drag.rect : f.rect}
    <!-- svelte-ignore a11y_no_static_element_interactions -->
    <div
      class="fbox {f.kind}"
      class:sel={isSel(f)}
      class:req={f.required}
      style={box(r)}
      title="{LABELS[f.kind] ?? ''}：{f.name}{f.required ? '（必填）' : ''}{f.readOnly ? '（只读）' : ''}"
      onmousedown={(e) => downField(e, f)}
      data-testid="form-box"
      data-field={f.id}
      data-name={f.name}
      data-kind={f.kind}
    >
      {#if r[2] - r[0] > 30 || isSel(f)}
        <span class="tag">{f.name}</span>
      {/if}
      {#if isSel(f)}
        {#each HANDLES as h (h)}
          {#if !((f.kind === "checkbox" || f.kind === "radio") && h.length === 1)}
            <!-- svelte-ignore a11y_no_static_element_interactions -->
            <div class="handle h-{h}" style={handlePos(h)} onmousedown={(e) => downHandle(e, f, h)} data-handle={h}></div>
          {/if}
        {/each}
      {/if}
    </div>
  {/each}
  {#if drag && drag.id === null}
    <div class="draft" style={box(drag.rect)}></div>
  {/if}
</div>

<style>
  .layer {
    position: absolute;
    inset: 0;
    z-index: 3;
  }
  .layer.adding {
    cursor: crosshair;
  }
  .fbox {
    position: absolute;
    box-sizing: border-box;
    border: 1px dashed rgba(31, 111, 235, 0.75);
    background: rgba(31, 111, 235, 0.08);
    cursor: move;
  }
  .fbox.req {
    border-color: rgba(217, 48, 37, 0.8);
  }
  .fbox:hover {
    background: rgba(31, 111, 235, 0.16);
  }
  .fbox.sel {
    border: 1.5px solid var(--accent);
    background: rgba(31, 111, 235, 0.14);
  }
  .tag {
    position: absolute;
    left: -1px;
    bottom: 100%;
    max-width: 200px;
    overflow: hidden;
    text-overflow: ellipsis;
    padding: 0 4px;
    font-size: 10px;
    line-height: 14px;
    white-space: nowrap;
    color: #fff;
    background: rgba(31, 111, 235, 0.8);
    border-radius: 2px 2px 0 0;
    pointer-events: none;
  }
  .fbox.sel .tag {
    background: var(--accent);
  }
  .handle {
    position: absolute;
    width: 8px;
    height: 8px;
    margin: -4px 0 0 -4px;
    background: #fff;
    border: 1.5px solid var(--accent);
    border-radius: 1px;
    z-index: 1;
  }
  .h-lt,
  .h-rb {
    cursor: nwse-resize;
  }
  .h-rt,
  .h-lb {
    cursor: nesw-resize;
  }
  .h-t,
  .h-b {
    cursor: ns-resize;
  }
  .h-l,
  .h-r {
    cursor: ew-resize;
  }
  .draft {
    position: absolute;
    border: 1.5px dashed var(--accent);
    background: rgba(31, 111, 235, 0.06);
    pointer-events: none;
  }
</style>
