<script lang="ts">
  // 侧边栏的批注列表：按页列出全部批注；点击跳转并选中，双击编辑，× 删除；底部可以固化。
  import type { AnnotEntry } from "../engine/annots.ts"
  import { hexOf } from "./annot.svelte"
  import type { Engine } from "./engine"
  import type { Tab } from "./types"

  export interface AnnotListOps {
    busy: boolean
    selected: { page: number; id: number } | null
    pick(e: AnnotEntry): void
    edit(e: AnnotEntry): void
    remove(e: AnnotEntry): void
    flatten(): void
  }
  interface Props {
    engine: Engine
    tab: Tab
    ops: AnnotListOps
  }
  let { engine, tab, ops }: Props = $props()

  let items = $state<AnnotEntry[] | null>(null)
  let filter = $state("")
  let loadedKey = ""
  // 任何一页有改动（versions 变了）就重新读
  $effect(() => {
    const key = `${tab.docId}:${tab.versions.join(",")}`
    if (key === loadedKey) return
    loadedKey = key
    engine.allAnnots(tab.docId).then((r) => {
      if (loadedKey === key) items = r
    })
  })

  const labels = $derived([...new Set((items ?? []).map((a) => a.label))])
  const shown = $derived((items ?? []).filter((a) => !filter || a.label === filter))
  const groups = $derived.by(() => {
    const g: { page: number; list: AnnotEntry[] }[] = []
    for (const a of shown) {
      if (g[g.length - 1]?.page !== a.page) g.push({ page: a.page, list: [] })
      g[g.length - 1].list.push(a)
    }
    return g
  })
  $effect(() => {
    if (filter && !labels.includes(filter)) filter = ""
  })

  const pad = (n: number) => String(n).padStart(2, "0")
  const when = (t: number | null) => {
    if (!t) return ""
    const d = new Date(t)
    return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`
  }
  const swatch = (a: AnnotEntry) => (a.box ? hexOf(a.box.color) : a.color ? hexOf(a.color) : "#9aa0a6")
  const isSel = (a: AnnotEntry) => ops.selected?.page === a.page && ops.selected.id === a.id

  // 选中的批注滚动到可见
  let listEl: HTMLDivElement | undefined = $state()
  $effect(() => {
    const s = ops.selected
    if (!s || !listEl) return
    listEl.querySelector(`[data-page="${s.page}"][data-id="${s.id}"]`)?.scrollIntoView({ block: "nearest" })
  })
</script>

<div class="bar">
  <select bind:value={filter} title="只看某一类批注" data-testid="annot-filter">
    <option value="">全部类型</option>
    {#each labels as l (l)}
      <option value={l}>{l}</option>
    {/each}
  </select>
  <button onclick={ops.flatten} disabled={ops.busy || !items?.length} title="把批注合并进页面内容，变成不能再修改的正文" data-testid="annot-flatten-btn">固化…</button>
</div>
<div class="hint" data-testid="annot-count">
  {items === null ? "正在读取…" : items.length ? `共 ${items.length} 个批注${filter ? `，显示 ${shown.length} 个` : ""}` : "这个文件没有批注"}
</div>
<div class="list" bind:this={listEl} data-testid="annot-list">
  {#each groups as g (g.page)}
    <div class="pg">第 {g.page + 1} 页 <span>{g.list.length}</span></div>
    {#each g.list as a (a.id)}
      <!-- svelte-ignore a11y_click_events_have_key_events -->
      <div
        class="item"
        class:sel={isSel(a)}
        role="option"
        aria-selected={isSel(a)}
        tabindex="-1"
        onclick={() => ops.pick(a)}
        ondblclick={() => !a.locked && ops.edit(a)}
        title={a.contents || a.label}
        data-testid="annot-item"
        data-page={a.page}
        data-id={a.id}
      >
        <span class="dot" style="background:{swatch(a)}"></span>
        <div class="body">
          <div class="top">
            <b>{a.label}</b>{#if a.locked}<span class="lock">已锁定</span>{/if}
          </div>
          {#if a.contents}<div class="text">{a.contents}</div>{/if}
          {#if a.author || a.modified}<div class="meta">{[a.author, when(a.modified)].filter(Boolean).join(" · ")}</div>{/if}
        </div>
        {#if !a.locked}
          <button
            class="x"
            title="删除这个批注"
            disabled={ops.busy}
            onclick={(e) => {
              e.stopPropagation()
              ops.remove(a)
            }}
            data-testid="annot-item-del">×</button
          >
        {/if}
      </div>
    {/each}
  {/each}
</div>

<style>
  .bar {
    display: flex;
    gap: 4px;
    padding: 4px 4px 0;
  }
  .bar select {
    flex: 1;
    min-width: 0;
    font-size: 12px;
  }
  .bar button {
    padding: 3px 6px;
    font-size: 12px;
    white-space: nowrap;
  }
  .hint {
    padding: 3px 6px 4px;
    font-size: 11px;
    color: var(--muted);
    border-bottom: 1px solid var(--line);
  }
  .list {
    flex: 1;
    min-height: 0;
    overflow: auto;
    padding-bottom: 8px;
  }
  .pg {
    position: sticky;
    top: 0;
    z-index: 1;
    background: var(--panel);
    padding: 6px 8px 3px;
    font-size: 11px;
    color: var(--muted);
  }
  .pg span {
    margin-left: 2px;
  }
  .item {
    position: relative;
    display: flex;
    gap: 6px;
    padding: 5px 8px;
    margin: 0 4px 2px;
    border-radius: 4px;
    cursor: pointer;
    font-size: 12px;
    outline: none;
  }
  .item:hover {
    background: rgb(0 0 0 / 0.04);
  }
  .item.sel {
    background: rgba(31, 111, 235, 0.12);
  }
  .dot {
    flex: none;
    width: 8px;
    height: 8px;
    margin-top: 4px;
    border-radius: 50%;
    border: 1px solid rgb(0 0 0 / 0.15);
  }
  .body {
    flex: 1;
    min-width: 0;
  }
  .top b {
    font-weight: 600;
  }
  .lock {
    margin-left: 4px;
    font-size: 11px;
    color: var(--muted);
  }
  .text {
    margin-top: 1px;
    color: var(--fg, #222);
    display: -webkit-box;
    -webkit-line-clamp: 3;
    line-clamp: 3;
    -webkit-box-orient: vertical;
    overflow: hidden;
    word-break: break-all;
    white-space: pre-wrap;
  }
  .meta {
    margin-top: 1px;
    font-size: 11px;
    color: var(--muted);
  }
  .x {
    position: absolute;
    top: 3px;
    right: 4px;
    padding: 0 5px;
    font-size: 13px;
    line-height: 16px;
    border: 0;
    background: none;
    color: var(--muted);
    display: none;
  }
  .item:hover .x {
    display: block;
  }
  .x:hover {
    color: #d33;
  }
</style>
