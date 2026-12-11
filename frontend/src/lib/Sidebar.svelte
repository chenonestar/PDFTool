<script lang="ts">
  import type { Engine } from "./engine"
  import Thumb from "./Thumb.svelte"
  import { tick } from "svelte"
  import type { OutlineEntry, PageOps, Tab } from "./types"
  import AnnotList, { type AnnotListOps } from "./AnnotList.svelte"

  interface Props {
    engine: Engine
    tab: Tab
    pageOps: PageOps
    annotOps: AnnotListOps
    onjump: (page: number) => void
  }
  let { engine, tab, pageOps, annotOps, onjump }: Props = $props()
  let mode: "thumbs" | "outline" | "annots" = $state("thumbs")
  let list: HTMLDivElement | null = $state(null)
  let collapsed: Set<number> = $state(new Set())

  // 书签：第一次切到书签时读取
  $effect(() => {
    if (mode === "outline" && tab.outline === null) {
      const t = tab
      engine.outline(t.docId).then((o) => (t.outline = o))
    }
  })

  // 当前页变化时，让缩略图滚动到可见
  $effect(() => {
    const p = tab.page
    if (mode !== "thumbs" || !list) return
    list.querySelector(`[data-thumb="${p}"]`)?.scrollIntoView({ block: "nearest" })
  })

  // ---------- 页面选择与操作 ----------

  // 选中的页（缩略图里 Ctrl / Shift 多选）；切换文档或页数变化时清空
  let sel: number[] = $state([])
  let anchor = -1
  let selKey = ""
  $effect(() => {
    const k = `${tab.key}:${tab.bounds.length}`
    if (k !== selKey) {
      selKey = k
      sel = []
      anchor = -1
    }
  })
  // 没有多选时，操作对象是当前页（多选的起点也跟着当前页走）
  $effect(() => {
    const p = tab.page
    if (!sel.length) anchor = p
  })
  const targets = $derived(sel.length ? sel : [tab.page])
  const insertAt = $derived(Math.max(...targets) + 1)

  function clickThumb(e: MouseEvent, i: number) {
    if (e.ctrlKey || e.metaKey) {
      const base = sel.length ? sel : [anchor >= 0 ? anchor : tab.page]
      sel = base.includes(i) ? base.filter((x) => x !== i) : [...base, i].sort((a, b) => a - b)
      anchor = i
      return
    }
    if (e.shiftKey) {
      const a = anchor >= 0 ? anchor : tab.page
      const [lo, hi] = a < i ? [a, i] : [i, a]
      sel = Array.from({ length: hi - lo + 1 }, (_, k) => lo + k)
      return
    }
    sel = []
    anchor = i
    onjump(i)
  }

  async function run(op: () => Promise<number[] | null>) {
    menu = null
    insertOpen = false
    if (pageOps.busy) return
    const next = await op()
    if (!next) return
    // 页数可能刚变：等选择被清空后再设
    await Promise.resolve()
    selKey = `${tab.key}:${tab.bounds.length}`
    sel = next.length > 1 ? next : []
    anchor = next[0] ?? -1
    if (next.length) onjump(next[0])
  }
  const doRotate = (d: number) => run(() => pageOps.rotate(targets, d))
  const doRemove = () => run(() => pageOps.remove(targets))
  const doExtract = () => run(() => pageOps.extract(targets))
  const doBlank = () => run(() => pageOps.insertBlank(insertAt))
  const doPDF = () => run(() => pageOps.insertPDF(insertAt))
  const doImages = () => run(() => pageOps.insertImages(insertAt))
  function selectAll() {
    sel = tab.bounds.map((_, i) => i)
  }

  function onListKey(e: KeyboardEvent) {
    if (mode === "outline") return onOutlineKey(e)
    if (mode !== "thumbs") return
    const mod = e.ctrlKey || e.metaKey
    if (e.key === "Delete") doRemove()
    else if (mod && e.key.toLowerCase() === "a") selectAll()
    else if (e.key === "Escape" && (sel.length || menu)) {
      sel = []
      menu = null
    } else return
    e.preventDefault()
    e.stopPropagation()
  }

  // 右键菜单、插入菜单
  let menu: { x: number; y: number } | null = $state(null)
  let insertOpen = $state(false)
  function openMenu(e: MouseEvent, i: number) {
    e.preventDefault()
    if (!targets.includes(i)) {
      sel = []
      anchor = i
      onjump(i)
    }
    menu = { x: Math.min(e.clientX, window.innerWidth - 200), y: Math.max(4, Math.min(e.clientY, window.innerHeight - 330)) }
  }

  // 拖动缩略图调整顺序：拖到某页上半部分插到它前面，下半部分插到它后面
  let dragging: number[] | null = null
  let dropAt: { i: number; side: "before" | "after" } | null = $state(null)
  function dragStart(e: DragEvent, i: number) {
    if (pageOps.busy) return e.preventDefault()
    if (!targets.includes(i) || !sel.length) {
      sel = []
      anchor = i
    }
    dragging = sel.length ? [...sel] : [i]
    e.dataTransfer?.setData("text/x-pdftool-pages", dragging.join(","))
    if (e.dataTransfer) e.dataTransfer.effectAllowed = "move"
  }
  function dragOver(e: DragEvent, i: number) {
    if (!dragging) return
    e.preventDefault()
    const r = (e.currentTarget as HTMLElement).getBoundingClientRect()
    dropAt = { i, side: e.clientY < r.top + r.height / 2 ? "before" : "after" }
  }
  function dropOn(e: DragEvent) {
    if (!dragging || !dropAt) return
    e.preventDefault()
    const pages = dragging
    const to = dropAt.side === "before" ? dropAt.i : dropAt.i + 1
    dragging = null
    dropAt = null
    run(() => pageOps.move(pages, to))
  }
  function dragEnd() {
    dragging = null
    dropAt = null
  }

  // ---------- 书签编辑 ----------

  let osel = $state(-1) // 选中的书签（在 tab.outline 里的序号）
  let renaming = $state(-1)
  let renameValue = $state("")
  let olKey = ""
  $effect(() => {
    const k = `${tab.key}`
    if (k !== olKey) {
      olKey = k
      osel = -1
      renaming = -1
    }
  })
  const items = $derived(tab.outline ?? [])
  /** 书签 i 连同它的子书签占的范围 [i, end) */
  function blockEnd(list: OutlineEntry[], i: number) {
    let j = i + 1
    while (j < list.length && list[j].depth > list[i].depth) j++
    return j
  }
  /** 前一个同级书签的位置，没有时为 -1 */
  function prevSibling(list: OutlineEntry[], i: number) {
    for (let k = i - 1; k >= 0; k--) {
      if (list[k].depth === list[i].depth) return k
      if (list[k].depth < list[i].depth) return -1
    }
    return -1
  }
  const copy = () => items.map((o) => ({ ...o }))

  async function commit(list: OutlineEntry[], label: string, select: number) {
    renaming = -1
    if (!(await pageOps.setOutline(list, label))) return
    collapsed = new Set()
    osel = Math.min(select, items.length - 1)
  }
  async function olAdd() {
    const list = copy()
    const at = osel >= 0 ? blockEnd(list, osel) : list.length
    const depth = osel >= 0 ? list[osel].depth : 0
    list.splice(at, 0, { title: "新书签", page: tab.page, depth, hasChildren: false, ref: 0, open: true })
    await commit(list, `已新增书签（指向第 ${tab.page + 1} 页）`, at)
    startRename(at)
  }
  function olRemove() {
    if (osel < 0) return
    const list = copy()
    const n = blockEnd(list, osel) - osel
    const title = list[osel].title
    list.splice(osel, n)
    commit(list, n > 1 ? `已删除书签"${title}"及其下 ${n - 1} 个子书签` : `已删除书签"${title}"`, Math.max(0, osel - 1))
  }
  function olMove(dir: -1 | 1) {
    if (osel < 0) return
    const list = copy()
    const end = blockEnd(list, osel)
    const block = list.slice(osel, end)
    if (dir < 0) {
      const p = prevSibling(list, osel)
      if (p < 0) return
      list.splice(osel, block.length)
      list.splice(p, 0, ...block)
      commit(list, "已上移书签", p)
    } else {
      if (end >= list.length || list[end].depth !== list[osel].depth) return
      const nextEnd = blockEnd(list, end)
      const next = list.slice(end, nextEnd)
      list.splice(osel, block.length + next.length, ...next, ...block)
      commit(list, "已下移书签", osel + next.length)
    }
  }
  function olIndent(dir: -1 | 1) {
    if (osel < 0) return
    const list = copy()
    if (dir > 0 && prevSibling(list, osel) < 0) return
    if (dir < 0 && list[osel].depth === 0) return
    const end = blockEnd(list, osel)
    for (let k = osel; k < end; k++) list[k].depth += dir
    commit(list, dir > 0 ? "已降级为子书签" : "已升级书签", osel)
  }
  function olRetarget() {
    if (osel < 0) return
    const list = copy()
    list[osel].page = tab.page
    list[osel].ref = 0 // 不再沿用原来的跳转位置
    commit(list, `书签"${list[osel].title}"已改为指向第 ${tab.page + 1} 页`, osel)
  }
  async function startRename(i: number) {
    if (i < 0 || i >= items.length) return
    osel = i
    renaming = i
    renameValue = items[i].title
    await tick()
    const el = list?.querySelector<HTMLInputElement>("input.rename")
    el?.focus()
    el?.select()
  }
  function finishRename(ok: boolean) {
    const i = renaming
    if (i < 0) return
    renaming = -1
    const v = renameValue.trim()
    if (!ok || !v || v === items[i]?.title) return
    const list = copy()
    list[i].title = v
    commit(list, `已改名为"${v}"`, i)
  }
  function onOutlineKey(e: KeyboardEvent) {
    if (renaming >= 0) return
    if (e.key === "Delete") olRemove()
    else if (e.key === "F2") startRename(osel)
    else return
    e.preventDefault()
    e.stopPropagation()
  }

  // 折叠的书签下面的子项不显示
  const visibleOutline = $derived.by(() => {
    const out: { item: NonNullable<Tab["outline"]>[number]; index: number }[] = []
    let hideBelow = Infinity
    ;(tab.outline ?? []).forEach((item, index) => {
      if (item.depth > hideBelow) return
      hideBelow = Infinity
      out.push({ item, index })
      if (item.hasChildren && collapsed.has(index)) hideBelow = item.depth
    })
    return out
  })
  function toggle(i: number) {
    const s = new Set(collapsed)
    if (s.has(i)) s.delete(i)
    else s.add(i)
    collapsed = s
  }
</script>

<svelte:window onmousedown={(e) => insertOpen && !(e.target as HTMLElement).closest(".ins") && (insertOpen = false)} />

<aside class="sidebar" class:wide={mode === "annots"}>
  <div class="tabs">
    <button class:on={mode === "thumbs"} onclick={() => (mode = "thumbs")} data-testid="side-thumbs">缩略图</button>
    <button class:on={mode === "outline"} onclick={() => (mode = "outline")} data-testid="side-outline">书签</button>
    <button class:on={mode === "annots"} onclick={() => (mode = "annots")} data-testid="side-annots">批注</button>
  </div>
  {#if mode === "annots"}
    <AnnotList {engine} {tab} ops={annotOps} />
  {:else}
  {#if mode === "thumbs"}
    <div class="pagebar">
      <button class="ico" onclick={() => doRotate(-90)} disabled={pageOps.busy} title="向左旋转 90°" data-testid="pg-rotl">↺</button>
      <button class="ico" onclick={() => doRotate(90)} disabled={pageOps.busy} title="向右旋转 90°" data-testid="pg-rotr">↻</button>
      <button onclick={doRemove} disabled={pageOps.busy || targets.length >= tab.bounds.length} title="删除页面 (Delete)" data-testid="pg-delete">删除</button>
      <div class="ins">
        <button onclick={() => (insertOpen = !insertOpen)} disabled={pageOps.busy} title="在后面插入页面" data-testid="pg-insert">插入▾</button>
        {#if insertOpen}
          <div class="pop">
            <button onclick={doBlank} data-testid="pg-ins-blank">空白页</button>
            <button onclick={doPDF} data-testid="pg-ins-pdf">其他 PDF 的页面…</button>
            <button onclick={doImages} data-testid="pg-ins-image">图片…</button>
          </div>
        {/if}
      </div>
      <button onclick={doExtract} disabled={pageOps.busy} title="把选中的页提取为新文件" data-testid="pg-extract">提取</button>
      <button onclick={() => pageOps.ocr(targets)} disabled={pageOps.busy} title="文字识别（OCR）：让选中的扫描页可以搜索、复制" data-testid="pg-ocr">识别</button>
    </div>
    <div class="hint" data-testid="pg-sel" title="点缩略图选中；Ctrl 点选多页，Shift 连选；拖动调整顺序；右键更多操作">
      {sel.length > 1 ? `已选 ${sel.length} 页` : `第 ${targets[0] + 1} 页`} · 拖动可排序
    </div>
  {:else if tab.outline !== null}
    <div class="pagebar">
      <button onclick={olAdd} disabled={pageOps.busy} title="在选中的书签后新增一个，指向当前页" data-testid="ol-add">新增</button>
      <button onclick={() => startRename(osel)} disabled={pageOps.busy || osel < 0} title="改名 (F2，或双击书签)" data-testid="ol-rename">改名</button>
      <button onclick={olRemove} disabled={pageOps.busy || osel < 0} title="删除书签及其子书签 (Delete)" data-testid="ol-delete">删除</button>
    </div>
    <div class="pagebar sub">
      <button class="ico" onclick={() => olMove(-1)} disabled={pageOps.busy || osel < 0} title="上移" data-testid="ol-up">↑</button>
      <button class="ico" onclick={() => olMove(1)} disabled={pageOps.busy || osel < 0} title="下移" data-testid="ol-down">↓</button>
      <button class="ico" onclick={() => olIndent(-1)} disabled={pageOps.busy || osel < 0} title="升级（减少缩进）" data-testid="ol-outdent">←</button>
      <button class="ico" onclick={() => olIndent(1)} disabled={pageOps.busy || osel < 0} title="降级为上一个书签的子书签" data-testid="ol-indent">→</button>
      <button onclick={olRetarget} disabled={pageOps.busy || osel < 0} title="改为指向当前页（第 {tab.page + 1} 页）" data-testid="ol-retarget">指向本页</button>
    </div>
  {/if}
  <!-- svelte-ignore a11y_no_noninteractive_tabindex -->
  <div class="list" bind:this={list} tabindex="0" onkeydown={onListKey} role="listbox" aria-label="页面">
    {#if mode === "thumbs"}
      {#each tab.bounds as b, i (i)}
        <Thumb
          {engine}
          docId={tab.docId}
          index={i}
          bounds={b}
          version={tab.versions[i]}
          active={tab.page === i}
          selected={sel.includes(i)}
          drop={dropAt?.i === i ? dropAt.side : null}
          root={list}
          onclick={(e: MouseEvent) => clickThumb(e, i)}
          oncontextmenu={(e: MouseEvent) => openMenu(e, i)}
          draggable="true"
          ondragstart={(e: DragEvent) => dragStart(e, i)}
          ondragover={(e: DragEvent) => dragOver(e, i)}
          ondrop={dropOn}
          ondragend={dragEnd}
        />
      {/each}
    {:else if tab.outline === null}
      <p class="empty">正在读取…</p>
    {:else if tab.outline.length === 0}
      <p class="empty">这个文件没有书签<br />点"新增"为当前页加一个</p>
    {:else}
      {#each visibleOutline as { item, index } (index)}
        <div class="ol" class:sel={osel === index} style="padding-left:{8 + item.depth * 14}px">
          {#if item.hasChildren}
            <button class="caret" onclick={() => toggle(index)} aria-label={collapsed.has(index) ? "展开" : "折叠"}>{collapsed.has(index) ? "▸" : "▾"}</button>
          {:else}
            <span class="caret"></span>
          {/if}
          {#if renaming === index}
            <input
              class="rename"
              bind:value={renameValue}
              onkeydown={(e) => {
                if (e.key === "Enter") finishRename(true)
                else if (e.key === "Escape") finishRename(false)
                else return
                e.preventDefault()
                e.stopPropagation()
              }}
              onblur={() => finishRename(true)}
              data-testid="ol-input"
            />
          {:else}
            <button
              class="title"
              onclick={() => {
                osel = index
                if (item.page >= 0) onjump(item.page)
              }}
              ondblclick={() => startRename(index)}
              title={item.title + (item.page >= 0 ? `（第 ${item.page + 1} 页）` : "（没有目标页）")}
              data-outline={index}>{item.title}</button
            >
          {/if}
          {#if item.page >= 0}<span class="pg">{item.page + 1}</span>{/if}
        </div>
      {/each}
    {/if}
  </div>
  {/if}
</aside>

{#if menu}
  <!-- svelte-ignore a11y_click_events_have_key_events, a11y_no_static_element_interactions -->
  <div class="backdrop" onclick={() => (menu = null)} oncontextmenu={(e) => (e.preventDefault(), (menu = null))}></div>
  <div class="ctx" style="left:{menu.x}px;top:{menu.y}px" data-testid="pg-menu">
    <div class="ctx-title">{targets.length > 1 ? `选中的 ${targets.length} 页` : `第 ${targets[0] + 1} 页`}</div>
    <button onclick={() => doRotate(-90)}>向左旋转 90°</button>
    <button onclick={() => doRotate(90)}>向右旋转 90°</button>
    <button onclick={() => doRotate(180)}>旋转 180°</button>
    <hr />
    <button onclick={doBlank}>在后面插入空白页</button>
    <button onclick={doPDF}>在后面插入其他 PDF 的页面…</button>
    <button onclick={doImages}>在后面插入图片…</button>
    <hr />
    <button onclick={doExtract}>提取为新文件…</button>
    <button onclick={() => ((menu = null), selectAll())}>全选 (Ctrl+A)</button>
    <hr />
    <button class="danger" onclick={doRemove} disabled={targets.length >= tab.bounds.length} data-testid="pg-menu-delete">删除 (Delete)</button>
  </div>
{/if}

<style>
  .sidebar {
    display: flex;
    flex-direction: column;
    width: 176px;
    min-width: 0;
    border-right: 1px solid var(--line);
    background: var(--panel);
    overflow: visible; /* 让"插入"菜单能伸出面板 */
    position: relative;
    z-index: 5;
  }
  .sidebar.wide {
    width: 240px;
  }
  .tabs {
    display: flex;
    border-bottom: 1px solid var(--line);
  }
  .tabs button {
    flex: 1;
    border-radius: 0;
    padding: 6px 0;
    color: var(--muted);
  }
  .tabs button.on {
    color: var(--accent);
    box-shadow: inset 0 -2px 0 var(--accent);
  }
  .list {
    flex: 1;
    min-height: 0;
    overflow: auto;
    padding: 6px 0;
    outline: none;
  }
  .pagebar {
    display: flex;
    gap: 2px;
    padding: 4px 4px 0;
  }
  .pagebar button {
    padding: 3px 4px;
    font-size: 12px;
    white-space: nowrap;
  }
  .pagebar > button.ico {
    font-size: 14px;
    line-height: 1;
    padding: 3px 5px;
  }
  .ins {
    position: relative;
  }
  .pop {
    position: absolute;
    z-index: 20;
    top: 100%;
    left: 0;
    display: grid;
    min-width: 140px;
    padding: 4px;
    background: var(--bg, #fff);
    border: 1px solid var(--line);
    border-radius: 6px;
    box-shadow: 0 4px 14px rgb(0 0 0 / 0.15);
  }
  .pop button,
  .ctx button {
    text-align: left;
    padding: 5px 8px;
    font-size: 12px;
  }
  .hint {
    padding: 3px 6px 4px;
    font-size: 11px;
    color: var(--muted);
    border-bottom: 1px solid var(--line);
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
  }
  .backdrop {
    position: fixed;
    inset: 0;
    z-index: 40;
  }
  .ctx {
    position: fixed;
    z-index: 41;
    display: grid;
    min-width: 190px;
    padding: 4px;
    background: var(--bg, #fff);
    border: 1px solid var(--line);
    border-radius: 6px;
    box-shadow: 0 4px 14px rgb(0 0 0 / 0.18);
  }
  .ctx-title {
    padding: 4px 8px;
    font-size: 11px;
    color: var(--muted);
  }
  .ctx hr {
    border: none;
    border-top: 1px solid var(--line);
    margin: 3px 0;
  }
  .ctx .danger {
    color: #c62828;
  }
  .empty {
    color: var(--muted);
    font-size: 12px;
    text-align: center;
    margin-top: 24px;
  }
  .ol {
    display: flex;
    align-items: center;
    gap: 2px;
    padding-right: 6px;
  }
  .caret {
    width: 16px;
    flex: none;
    padding: 0;
    font-size: 11px;
    color: var(--muted);
  }
  .title {
    flex: 1;
    min-width: 0;
    text-align: left;
    padding: 3px 4px;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
    font-size: 12px;
  }
  .pg {
    font-size: 11px;
    color: var(--muted);
  }
  .ol.sel {
    background: color-mix(in srgb, var(--accent) 14%, transparent);
  }
  .rename {
    flex: 1;
    min-width: 0;
    font-size: 12px;
    padding: 2px 4px;
  }
  .pagebar.sub {
    padding-top: 2px;
    padding-bottom: 4px;
    border-bottom: 1px solid var(--line);
  }
</style>
