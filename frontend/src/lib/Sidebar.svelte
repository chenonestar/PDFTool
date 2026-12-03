<script lang="ts">
  import type { Engine } from "./engine"
  import Thumb from "./Thumb.svelte"
  import type { Tab } from "./types"

  interface Props {
    engine: Engine
    tab: Tab
    onjump: (page: number) => void
  }
  let { engine, tab, onjump }: Props = $props()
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

<aside class="sidebar">
  <div class="tabs">
    <button class:on={mode === "thumbs"} onclick={() => (mode = "thumbs")} data-testid="side-thumbs">缩略图</button>
    <button class:on={mode === "outline"} onclick={() => (mode = "outline")} data-testid="side-outline">书签</button>
  </div>
  <div class="list" bind:this={list}>
    {#if mode === "thumbs"}
      {#each tab.bounds as b, i (i)}
        <Thumb {engine} docId={tab.docId} index={i} bounds={b} version={tab.versions[i]} active={tab.page === i} root={list} onclick={() => onjump(i)} />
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

<style>
  .sidebar {
    display: grid;
    grid-template-rows: auto 1fr;
    width: 176px;
    min-width: 0;
    border-right: 1px solid var(--line);
    background: var(--panel);
    overflow: hidden;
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
    overflow: auto;
    padding: 6px 0;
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
