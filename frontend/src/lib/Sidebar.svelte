<script lang="ts">
  import type { Engine } from "./engine"
  import Thumb from "./Thumb.svelte"
  import type { PageOps, Tab } from "./types"

  interface Props {
    engine: Engine
    tab: Tab
    pageOps: PageOps
    onjump: (page: number) => void
  }
  let { engine, tab, pageOps, onjump }: Props = $props()
  let mode: "thumbs" | "outline" = $state("thumbs")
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

<aside class="sidebar">
  <div class="tabs">
    <button class:on={mode === "thumbs"} onclick={() => (mode = "thumbs")} data-testid="side-thumbs">缩略图</button>
    <button class:on={mode === "outline"} onclick={() => (mode = "outline")} data-testid="side-outline">书签</button>
  </div>
  {#if mode === "thumbs"}
    <div class="pagebar">
      <button onclick={() => doRotate(-90)} disabled={pageOps.busy} title="向左旋转 90°" data-testid="pg-rotl">↺</button>
      <button onclick={() => doRotate(90)} disabled={pageOps.busy} title="向右旋转 90°" data-testid="pg-rotr">↻</button>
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
    </div>
    <div class="hint" data-testid="pg-sel" title="点缩略图选中；Ctrl 点选多页，Shift 连选；拖动调整顺序；右键更多操作">
      {sel.length > 1 ? `已选 ${sel.length} 页` : `第 ${targets[0] + 1} 页`} · 拖动可排序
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
      <p class="empty">这个文件没有书签</p>
    {:else}
      {#each visibleOutline as { item, index } (index)}
        <div class="ol" style="padding-left:{8 + item.depth * 14}px">
          {#if item.hasChildren}
            <button class="caret" onclick={() => toggle(index)} aria-label={collapsed.has(index) ? "展开" : "折叠"}>{collapsed.has(index) ? "▸" : "▾"}</button>
          {:else}
            <span class="caret"></span>
          {/if}
          <button class="title" disabled={item.page < 0} onclick={() => onjump(item.page)} title={item.title} data-outline={index}>{item.title}</button>
          {#if item.page >= 0}<span class="pg">{item.page + 1}</span>{/if}
        </div>
      {/each}
    {/if}
  </div>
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
  .pagebar > button:nth-child(-n + 2) {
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
</style>
