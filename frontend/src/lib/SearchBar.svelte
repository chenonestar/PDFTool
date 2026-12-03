<script lang="ts">
  import { onMount } from "svelte"
  import type { SearchState } from "./types"

  interface Props {
    search: SearchState | null
    onsearch: (q: string) => void
    onstep: (dir: 1 | -1) => void
    onclose: () => void
  }
  let { search, onsearch, onstep, onclose }: Props = $props()
  // svelte-ignore state_referenced_locally
  let q = $state(search?.query ?? "")
  let input: HTMLInputElement
  onMount(() => {
    input.focus()
    input.select()
  })
  export function focus() {
    input.focus()
    input.select()
  }
  function key(e: KeyboardEvent) {
    e.stopPropagation()
    if (e.key === "Escape") onclose()
    else if (e.key === "Enter" || e.key === "F3") {
      e.preventDefault()
      if (!search || search.query !== q.trim()) onsearch(q.trim())
      else onstep(e.shiftKey ? -1 : 1)
    }
  }
  const info = $derived.by(() => {
    if (!search || !search.query) return ""
    if (!search.hits.length) return search.running ? "正在搜索…" : "没有找到"
    return `${search.current + 1} / ${search.hits.length}${search.running ? "+" : ""}`
  })
</script>

<div class="search" data-testid="searchbar">
  <input bind:this={input} bind:value={q} onkeydown={key} placeholder="搜索文字，回车查找" data-testid="search-input" />
  <span class="info" data-testid="search-info">{info}</span>
  <button onclick={() => onstep(-1)} disabled={!search?.hits.length} title="上一个 (Shift+Enter)">↑</button>
  <button onclick={() => onstep(1)} disabled={!search?.hits.length} title="下一个 (Enter)">↓</button>
  <button onclick={onclose} title="关闭 (Esc)">×</button>
</div>

<style>
  .search {
    position: absolute;
    top: 10px;
    right: 22px;
    z-index: 20;
    display: flex;
    align-items: center;
    gap: 2px;
    padding: 4px 4px 4px 8px;
    background: var(--bg);
    border: 1px solid var(--line);
    border-radius: 6px;
    box-shadow: 0 4px 14px rgba(0, 0, 0, 0.15);
  }
  input {
    width: 200px;
    border: none;
    outline: none;
    font: inherit;
    font-size: 13px;
    background: transparent;
  }
  .info {
    min-width: 64px;
    text-align: right;
    font-size: 12px;
    color: var(--muted);
    margin-right: 4px;
    font-variant-numeric: tabular-nums;
  }
  button {
    padding: 2px 8px;
  }
</style>
