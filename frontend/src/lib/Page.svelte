<script lang="ts">
  import { onMount } from "svelte"
  import { EngineGone, type Engine } from "./engine"
  import AnnotLayer from "./AnnotLayer.svelte"
  import type { AnnotOps, AnnotSub } from "./annot.svelte"
  import type { LinkView } from "../engine/links.ts"
  import LinkLayer from "./LinkLayer.svelte"
  import FormEditLayer from "./FormEditLayer.svelte"
  import FormLayer from "./FormLayer.svelte"
  import ImageLayer from "./ImageLayer.svelte"
  import type { CharStyle, EditTarget, FormEditOps, FormOps, ImageOps, NewBlock, ParaView, Rect4, Selection, Tool } from "./types"

  interface Props {
    engine: Engine
    docId: number
    index: number
    bounds: Rect4
    zoom: number
    rotate: number
    version: number
    tool: Tool
    editing: EditTarget | null
    hits: Rect4[][] // 本页的搜索结果
    activeHit: Rect4[] | null // 当前选中的那一处
    selection: Selection | null
    onpick: (t: EditTarget) => void
    onselect: (s: Selection | null) => void
    onadd: (page: number, box: NewBlock) => void
    imageOps: ImageOps
    marks: Rect4[]
    onmark: (page: number, r: Rect4 | null, remove?: number) => void
    crop?: Rect4 | null // 裁剪工具：本页上拖出的保留区域
    oncrop?: (page: number, r: Rect4) => void
    ocrRect?: Rect4 | null // 区域识别：本页上最近框选的区域
    onocr?: (page: number, r: Rect4) => void
    root?: HTMLElement | null // 懒加载用的滚动容器
    annotOps: AnnotOps
    annotSub: AnnotSub
    formOps?: FormOps | null // 有表单的文件才有
    formEditOps?: FormEditOps | null
    onlink: (l: LinkView) => void
  }
  let { engine, docId, index, bounds, zoom, rotate, version, tool, editing, hits, activeHit, selection, onpick, onselect, onadd, imageOps, marks, onmark, crop = null, oncrop, ocrRect = null, onocr, root = null, annotOps, annotSub, formOps = null, formEditOps = null, onlink }: Props = $props()

  let el: HTMLDivElement
  let inner: HTMLDivElement
  let canvas: HTMLCanvasElement
  let visible = $state(false)
  let renderedKey = ""
  let paras: ParaView[] = $state([])
  let styles: CharStyle[] = $state([])
  let parasKey = ""

  const w = $derived((bounds[2] - bounds[0]) * zoom)
  const h = $derived((bounds[3] - bounds[1]) * zoom)
  const sideways = $derived(rotate === 90 || rotate === 270)
  const outerW = $derived(sideways ? h : w)
  const outerH = $derived(sideways ? w : h)
  // 旋转只影响显示：内层按原方向排版，整体用 CSS 旋转
  const innerStyle = $derived(
    `width:${w}px;height:${h}px;transform:translate(${(outerW - w) / 2}px,${(outerH - h) / 2}px) rotate(${rotate}deg)`,
  )
  const canEdit = $derived(tool === "edit" && rotate === 0)
  const canAdd = $derived(tool === "add" && rotate === 0)
  const canRedact = $derived(tool === "redact" && rotate === 0)
  const canCrop = $derived(tool === "crop" && rotate === 0)
  const canOcr = $derived(tool === "ocr" && rotate === 0)

  onMount(() => {
    const io = new IntersectionObserver((es) => (visible = es[0].isIntersecting), { root, rootMargin: "600px 0px" })
    io.observe(el)
    // 离开可见区域较远时释放页面图像：一页图像有几 MB 到几十 MB，大文件一路翻下去会占满内存
    const far = new IntersectionObserver((es) => !es[0].isIntersecting && release(), { root, rootMargin: "3000px 0px" })
    far.observe(el)
    return () => {
      io.disconnect()
      far.disconnect()
    }
  })

  let broken = $state(false) // 这一页渲染失败

  function release() {
    if (!renderedKey || !canvas) return
    renderedKey = ""
    canvas.width = 0
    canvas.height = 0
    delete canvas.dataset.rendered
    parasKey = ""
    paras = []
    styles = []
  }

  // 可见时按需渲染；缩放或内容变化后重新渲染
  $effect(() => {
    const key = `${zoom}|${version}`
    if (!visible || key === renderedKey) return
    renderedKey = key
    const dpr = window.devicePixelRatio || 1
    engine.render(docId, index, zoom * dpr).then((r) => {
      if (renderedKey !== key || !canvas) return // 渲染完时页面可能已经移除
      broken = false
      canvas.width = r.width
      canvas.height = r.height
      canvas.getContext("2d")!.putImageData(new ImageData(r.data as Uint8ClampedArray<ArrayBuffer>, r.width, r.height), 0, 0)
      canvas.dataset.rendered = key
    }, (e) => {
      if (renderedKey === key && !(e instanceof EngineGone)) broken = true
    })
  })

  $effect(() => {
    const key = `${version}`
    if (!visible || !canEdit || key === parasKey) return
    parasKey = key
    engine.paragraphs(docId, index).then((r) => {
      if (parasKey !== key) return
      paras = r.paragraphs
      styles = r.styles
    }, () => {}) // 读不出文字的页不能编辑，页面上已有说明
  })

  const box = (b: Rect4, pad = 0) =>
    `left:${(b[0] - bounds[0]) * zoom - pad}px;top:${(b[1] - bounds[1]) * zoom - pad}px;width:${(b[2] - b[0]) * zoom + pad * 2}px;height:${(b[3] - b[1]) * zoom + pad * 2}px`

  // ---- 拖动选取文字（非编辑模式） ----
  // 鼠标位置换算成页面坐标（考虑旋转）
  function toPage(e: MouseEvent): [number, number] {
    const r = el.getBoundingClientRect()
    const vx = e.clientX - r.left
    const vy = e.clientY - r.top
    let ux = vx
    let uy = vy
    if (rotate === 90) [ux, uy] = [vy, h - vx]
    else if (rotate === 180) [ux, uy] = [w - vx, h - vy]
    else if (rotate === 270) [ux, uy] = [w - vy, vx]
    return [bounds[0] + ux / zoom, bounds[1] + uy / zoom]
  }

  let dragFrom: [number, number] | null = null
  let pending = false
  let last: [number, number] | null = null
  function down(e: MouseEvent) {
    if (canEdit || tool === "image" || tool === "annot" || tool === "form" || e.button !== 0 || (tool === "add" && !canAdd) || (tool === "redact" && !canRedact) || (tool === "crop" && !canCrop) || (tool === "ocr" && !canOcr)) return
    if ((e.target as HTMLElement).closest(".editor,.mark")) return
    e.preventDefault()
    if (canAdd) return startBox(e, "add")
    if (canRedact) return startBox(e, "redact")
    if (canCrop) return startBox(e, "crop")
    if (canOcr) return startBox(e, "ocr")
    dragFrom = toPage(e)
    onselect(null)
    window.addEventListener("mousemove", move)
    window.addEventListener("mouseup", up, { once: true })
  }

  // ---- 添加文字：点一下（宽度到右边距）或拖出一个框 ----
  let draft: Rect4 | null = $state(null)
  function startBox(e: MouseEvent, kind: "add" | "redact" | "crop" | "ocr") {
    const a = toPage(e)
    draft = [a[0], a[1], a[0], a[1]]
    const mv = (ev: MouseEvent) => {
      const b = toPage(ev)
      // 裁剪框限制在页面内
      if (kind === "crop" || kind === "ocr") b.splice(0, 2, Math.min(Math.max(b[0], bounds[0]), bounds[2]), Math.min(Math.max(b[1], bounds[1]), bounds[3]))
      draft = [Math.min(a[0], b[0]), Math.min(a[1], b[1]), Math.max(a[0], b[0]), Math.max(a[1], b[1])]
    }
    window.addEventListener("mousemove", mv)
    window.addEventListener(
      "mouseup",
      () => {
        window.removeEventListener("mousemove", mv)
        const d = draft!
        draft = null
        if (kind === "redact") {
          if (d[2] - d[0] > 2 && d[3] - d[1] > 2) onmark(index, d)
          return
        }
        if (kind === "crop") {
          if (d[2] - d[0] > 10 && d[3] - d[1] > 10) oncrop?.(index, d)
          return
        }
        if (kind === "ocr") {
          if (d[2] - d[0] > 6 && d[3] - d[1] > 6) onocr?.(index, d)
          return
        }
        const right = bounds[2] - 54 // 默认到右边距（约 1.9 厘米）
        const w = d[2] - d[0] > 20 ? d[2] - d[0] : Math.max(100, right - d[0])
        onadd(index, { x: d[0], y: d[1], w: Math.min(w, bounds[2] - d[0] - 4) })
      },
      { once: true },
    )
  }
  function move(e: MouseEvent) {
    if (!dragFrom) return
    last = toPage(e)
    if (pending) return
    pending = true
    requestAnimationFrame(async () => {
      pending = false
      if (!dragFrom || !last) return
      const r = await engine.select(docId, index, dragFrom, last)
      if (dragFrom) onselect(r.rects.length ? { page: index, ...r } : null)
    })
  }
  function up(e: MouseEvent) {
    window.removeEventListener("mousemove", move)
    const a = dragFrom
    dragFrom = null
    if (!a) return
    const b = toPage(e)
    if (Math.hypot(a[0] - b[0], a[1] - b[1]) < 1) return onselect(null)
    engine.select(docId, index, a, b).then((r) => onselect(r.rects.length ? { page: index, ...r } : null))
  }
</script>

<div class="page" bind:this={el} style="width:{outerW}px;height:{outerH}px" data-page={index}>
  <!-- svelte-ignore a11y_no_static_element_interactions -->
  <div class="inner" bind:this={inner} style={innerStyle} class:selectable={tool === "select"} class:adding={canAdd} class:redacting={canRedact || canCrop || canOcr} onmousedown={down}>
    <canvas bind:this={canvas} style="width:{w}px;height:{h}px"></canvas>
    {#if broken}<div class="broken" data-testid="page-broken">第 {index + 1} 页有损坏，显示不出来</div>{/if}
    {#each hits as hit, hi (hi)}
      {#each hit as r, ri (ri)}
        <div class="hit" class:active={!!activeHit && activeHit[0]?.join() === hit[0]?.join()} style={box(r, 1)}></div>
      {/each}
    {/each}
    {#if selection && selection.page === index}
      {#each selection.rects as r, ri (ri)}
        <div class="sel" style={box(r)}></div>
      {/each}
    {/if}
    {#if crop && !draft}
      <!-- 裁剪：保留区域以外调暗 -->
      <div class="shade" style="left:0;top:0;width:{w}px;height:{(crop[1] - bounds[1]) * zoom}px"></div>
      <div class="shade" style="left:0;top:{(crop[3] - bounds[1]) * zoom}px;width:{w}px;bottom:0"></div>
      <div class="shade" style="left:0;top:{(crop[1] - bounds[1]) * zoom}px;width:{(crop[0] - bounds[0]) * zoom}px;height:{(crop[3] - crop[1]) * zoom}px"></div>
      <div class="shade" style="left:{(crop[2] - bounds[0]) * zoom}px;top:{(crop[1] - bounds[1]) * zoom}px;right:0;height:{(crop[3] - crop[1]) * zoom}px"></div>
      <div class="cropbox" style={box(crop)} data-testid="crop-box"></div>
    {/if}
    {#if draft}
      <div class="draft" class:red={tool === "redact"} class:crop={tool === "crop" || tool === "ocr"} style={box(draft)}></div>
    {/if}
    {#if ocrRect && !draft && tool === "ocr"}
      <div class="cropbox" style={box(ocrRect)} data-testid="ocr-box"></div>
    {/if}
    {#each marks as m, mi (mi)}
      <!-- svelte-ignore a11y_click_events_have_key_events, a11y_no_static_element_interactions -->
      <div
        class="mark"
        class:live={canRedact}
        style={box(m)}
        title={canRedact ? "点击取消这处标记" : "待涂黑"}
        onclick={() => canRedact && onmark(index, null, mi)}
        data-mark={mi}
      ></div>
    {/each}
    {#if tool === "image" && rotate === 0 && visible}
      <ImageLayer
        {engine}
        {docId}
        {index}
        {bounds}
        {zoom}
        {version}
        selected={imageOps.selected?.page === index ? imageOps.selected.id : null}
        busy={imageOps.busy}
        onselect={(id, info) => imageOps.select(index, id, info)}
        onmove={(id, to) => imageOps.move(index, id, to)}
        onreplace={(id) => imageOps.replace(index, id)}
        onexport={(id) => imageOps.exportImage(index, id)}
        ondelete={(id) => imageOps.remove(index, id)}
      />
    {/if}
    {#if tool === "select" && visible}
      <LinkLayer {engine} {docId} {index} {bounds} {zoom} {version} {onlink} />
    {/if}
    {#if tool === "select" && formOps && visible}
      <FormLayer {engine} {docId} {index} {bounds} {zoom} {version} ops={formOps} />
    {/if}
    {#if tool === "form" && formEditOps && visible}
      <FormEditLayer {engine} {docId} {index} {bounds} {zoom} {version} ops={formEditOps} {toPage} />
    {/if}
    {#if tool === "annot" && visible}
      <AnnotLayer {engine} {docId} {index} {bounds} {zoom} {version} sub={annotSub} ops={annotOps} {toPage} {onselect} />
    {/if}
    {#if canEdit}
      {#each paras as p (p.id)}
        {#if !(editing && editing.page === index && editing.para?.id === p.id)}
          <button
            class="para"
            style={box(p.bbox, 2)}
            title="点击编辑这段文字"
            data-para={p.id}
            onclick={() => onpick({ page: index, para: p, style: styles[p.style], styles })}
            aria-label={"编辑段落：" + p.text.slice(0, 20)}
          ></button>
        {/if}
      {/each}
    {/if}
  </div>
</div>

<style>
  .broken {
    position: absolute;
    inset: 0;
    display: grid;
    place-items: center;
    color: #b42318;
    background: #fff;
  }
  .page {
    position: relative;
  }
  .inner {
    position: absolute;
    left: 0;
    top: 0;
    transform-origin: center center;
    background: #fff;
    box-shadow: 0 1px 3px rgba(0, 0, 0, 0.18), 0 0 0 1px rgba(0, 0, 0, 0.04);
  }
  .inner.selectable {
    cursor: text;
  }
  .inner.adding,
  .inner.redacting {
    cursor: crosshair;
  }
  .draft.red {
    border-color: #c0392b;
    background: rgba(192, 57, 43, 0.12);
  }
  .shade {
    position: absolute;
    background: rgb(0 0 0 / 0.38);
    pointer-events: none;
  }
  .cropbox,
  .draft.crop {
    position: absolute;
    border: 1.5px dashed var(--accent);
    pointer-events: none;
  }
  .mark {
    position: absolute;
    border: 1.5px solid #c0392b;
    background: rgba(192, 57, 43, 0.22);
    pointer-events: none;
  }
  .mark.live {
    pointer-events: auto;
    cursor: pointer;
  }
  .mark.live:hover {
    background: rgba(192, 57, 43, 0.4);
  }
  .draft {
    position: absolute;
    border: 1.5px dashed var(--accent);
    background: rgba(31, 111, 235, 0.06);
    pointer-events: none;
  }
  canvas {
    display: block;
  }
  .hit {
    position: absolute;
    background: rgba(255, 200, 0, 0.35);
    border-radius: 2px;
    pointer-events: none;
  }
  .hit.active {
    background: rgba(255, 120, 0, 0.45);
    box-shadow: 0 0 0 1.5px rgba(230, 100, 0, 0.9);
  }
  .sel {
    position: absolute;
    background: rgba(31, 111, 235, 0.28);
    pointer-events: none;
  }
  .para {
    position: absolute;
    border: 1px dashed transparent;
    background: transparent;
    border-radius: 2px;
    padding: 0;
    cursor: text;
  }
  .para:hover {
    border-color: var(--accent);
    background: rgba(31, 111, 235, 0.06);
  }
</style>
