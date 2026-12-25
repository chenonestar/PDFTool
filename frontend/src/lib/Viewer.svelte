<script lang="ts">
  import type { LinkView } from "../engine/links.ts"
  import type { AnnotOps, AnnotSub } from "./annot.svelte"
  import { onMount, tick } from "svelte"
  import type { Engine } from "./engine"
  import Page from "./Page.svelte"
  import ParaEditor from "./ParaEditor.svelte"
  import type { EditTarget, FontChoice, FormEditOps, FormOps, ImageOps, NewBlock, Rect4, RichChar, Selection, Tab, Tool } from "./types"

  interface Props {
    engine: Engine
    tab: Tab
    tool: Tool
    editing: EditTarget | null
    busy: boolean
    selection: Selection | null
    fonts: FontChoice[]
    defaultFace: string
    onpick: (t: EditTarget) => void
    onapply: (rich: RichChar[]) => void
    oncancel: () => void
    onselect: (s: Selection | null) => void
    onadd: (page: number, box: NewBlock) => void
    imageOps: ImageOps
    onmark: (page: number, r: Rect4 | null, remove?: number) => void
    crop?: { page: number; rect: Rect4 } | null
    oncrop?: (page: number, r: Rect4) => void
    ocrRect?: { page: number; rect: Rect4 } | null
    onocr?: (page: number, r: Rect4) => void
    annotOps: AnnotOps
    annotSub: AnnotSub
    formOps?: FormOps | null
    formEditOps?: FormEditOps | null
    onlink: (l: LinkView) => void
  }
  let { engine, tab, tool, editing, busy, selection, fonts, defaultFace, onpick, onapply, oncancel, onselect, onadd, imageOps, onmark, crop = null, oncrop, ocrRect = null, onocr, annotOps, annotSub, formOps = null, formEditOps = null, onlink }: Props = $props()

  let scroller: HTMLDivElement = $state()!
  let wraps: HTMLDivElement[] = $state([])
  let vw = $state(0)
  let vh = $state(0)
  const GAP = 16
  const PAD = 20

  const pageSize = (b: Rect4) => {
    const pw = b[2] - b[0]
    const ph = b[3] - b[1]
    return tab.rotate % 180 ? [ph, pw] : [pw, ph]
  }

  onMount(() => {
    const ro = new ResizeObserver(() => {
      vw = scroller.clientWidth
      vh = scroller.clientHeight
    })
    ro.observe(scroller)
    // 切换回这个标签时恢复滚动位置
    requestAnimationFrame(() => {
      if (!scroller) return // 标签刚打开就关掉了
      scroller.scrollTop = tab.scrollTop
      scroller.scrollLeft = tab.scrollLeft
    })
    return () => ro.disconnect()
  })

  // 适合宽度 / 适合页面
  $effect(() => {
    if (!tab.fit || !vw || !vh) return
    const sizes = tab.bounds.map(pageSize)
    const maxW = Math.max(...sizes.map((s) => s[0]))
    const cur = sizes[tab.page] ?? sizes[0]
    let z = (vw - PAD * 2 - 4) / maxW
    if (tab.fit === "page") z = Math.min(z, (vh - PAD * 2) / cur[1])
    z = Math.max(0.1, Math.floor(z * 100) / 100)
    if (Math.abs(z - tab.zoom) > 0.005) setZoomKeepingPosition(z)
  })

  /** 改缩放比例时保持当前看的位置不变 */
  export async function setZoomKeepingPosition(z: number) {
    if (!scroller) {
      tab.zoom = z
      return
    }
    // 停在最顶部时（例如刚打开文件），缩放后仍然停在顶部，而不是以窗口中间为准往下推
    if (scroller.scrollTop <= 1) {
      tab.zoom = z
      await tick()
      scroller.scrollTop = 0
      return
    }
    const ratio = z / tab.zoom
    const cy = scroller.scrollTop + vh / 2
    const cx = scroller.scrollLeft + vw / 2
    tab.zoom = z
    await tick()
    scroller.scrollTop = cy * ratio - vh / 2
    scroller.scrollLeft = cx * ratio - vw / 2
  }

  function onscroll() {
    tab.scrollTop = scroller.scrollTop
    tab.scrollLeft = scroller.scrollLeft
    if (tab.single) return
    // 当前页：视口上方三分之一处所在的页
    const y = scroller.scrollTop + vh / 3
    let lo = 0
    let hi = wraps.length - 1
    while (lo < hi) {
      const mid = (lo + hi + 1) >> 1
      if ((wraps[mid]?.offsetTop ?? 0) <= y) lo = mid
      else hi = mid - 1
    }
    if (tab.page !== lo) tab.page = lo
  }

  /** 跳到某一页；rect 给出时把这块区域滚到可见（例如搜索结果） */
  export async function scrollToPage(i: number, rect?: Rect4) {
    i = Math.max(0, Math.min(tab.bounds.length - 1, i))
    tab.page = i
    await tick()
    const wrap = tab.single ? wraps[0] : wraps[i]
    if (!wrap) return
    let top = wrap.offsetTop - PAD
    if (rect && tab.rotate === 0) top = wrap.offsetTop + (rect[1] - tab.bounds[i][1]) * tab.zoom - vh / 3
    scroller.scrollTop = top
    if (rect && tab.rotate === 0) {
      const x = wrap.offsetLeft + (rect[0] - tab.bounds[i][0]) * tab.zoom
      if (x < scroller.scrollLeft || x > scroller.scrollLeft + vw - 40) scroller.scrollLeft = x - vw / 3
    }
  }

  /** 现在看的位置：页和离页顶的距离（磅，不受缩放影响） */
  export function position(): { page: number; off: number } {
    const wrap = tab.single ? wraps[0] : wraps[tab.page]
    return { page: tab.page, off: wrap ? (scroller.scrollTop - wrap.offsetTop) / tab.zoom : 0 }
  }

  /** 滚到某一页上离页顶 off 磅的位置（链接跳转、返回） */
  export async function scrollToOffset(i: number, off: number) {
    i = Math.max(0, Math.min(tab.bounds.length - 1, i))
    tab.page = i
    await tick()
    const wrap = tab.single ? wraps[0] : wraps[i]
    if (wrap) scroller.scrollTop = wrap.offsetTop + off * tab.zoom
  }

  // 每页的搜索结果
  const hitsByPage = $derived.by(() => {
    const m = new Map<number, Rect4[][]>()
    for (const h of tab.search?.hits ?? []) {
      if (!m.has(h.page)) m.set(h.page, [])
      m.get(h.page)!.push(h.rects)
    }
    return m
  })
  const activeHit = $derived(tab.search && tab.search.current >= 0 ? (tab.search.hits[tab.search.current] ?? null) : null)
  const shown = $derived(tab.single ? [tab.page] : tab.bounds.map((_, i) => i))
</script>

<div class="viewer" bind:this={scroller} {onscroll} data-testid="viewer">
  <div class="pages" style="padding:{PAD}px;gap:{GAP}px">
    {#each shown as i, k (tab.single ? "single" : i)}
      <div class="page-wrap" bind:this={wraps[k]}>
        <Page
          {engine}
          docId={tab.docId}
          index={i}
          bounds={tab.bounds[i]}
          zoom={tab.zoom}
          rotate={tab.rotate}
          version={tab.versions[i]}
          {tool}
          {editing}
          hits={hitsByPage.get(i) ?? []}
          activeHit={activeHit && activeHit.page === i ? activeHit.rects : null}
          {selection}
          {onpick}
          {onselect}
          {onadd}
          {imageOps}
          marks={tab.marks[i] ?? []}
          {onmark}
          crop={crop && crop.page === i ? crop.rect : null}
          {oncrop}
          ocrRect={ocrRect && ocrRect.page === i ? ocrRect.rect : null}
          {onocr}
          root={scroller}
          {annotOps}
          {annotSub}
          {formOps}
          {formEditOps}
          {onlink}
        />
        {#if editing && editing.page === i && tab.rotate === 0}
          <div class="overlay" style="width:{(tab.bounds[i][2] - tab.bounds[i][0]) * tab.zoom}px">
            {#key editing.para ? editing.para.id : `new-${editing.box?.x}-${editing.box?.y}`}
              <ParaEditor target={editing} bounds={tab.bounds[i]} zoom={tab.zoom} {busy} {fonts} {defaultFace} {onapply} {oncancel} />
            {/key}
          </div>
        {/if}
      </div>
    {/each}
  </div>
</div>

<style>
  .viewer {
    overflow: auto;
    background: var(--canvas);
    position: relative;
    height: 100%;
  }
  .pages {
    display: flex;
    flex-direction: column;
    align-items: center;
    width: max-content;
    min-width: 100%;
    box-sizing: border-box;
  }
  .page-wrap {
    position: relative;
  }
  .overlay {
    position: absolute;
    top: 0;
    left: 0;
    height: 0;
  }
</style>
