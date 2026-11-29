<script lang="ts">
  import type { Tab } from "./types"

  interface Props {
    tabs: Tab[]
    active: number
    onselect: (key: number) => void
    onclose: (key: number) => void
    onmove: (from: number, to: number) => void
  }
  let { tabs, active, onselect, onclose, onmove }: Props = $props()
  let dragFrom = -1
  let over = $state(-1)
</script>

<div class="tabbar" role="tablist">
  {#each tabs as t, i (t.key)}
    <div
      class="tab"
      class:active={t.key === active}
      class:over={over === i}
      role="tab"
      tabindex="0"
      aria-selected={t.key === active}
      draggable="true"
      title={t.path || t.name}
      data-testid="tab"
      onclick={() => onselect(t.key)}
      onkeydown={(e) => e.key === "Enter" && onselect(t.key)}
      onauxclick={(e) => e.button === 1 && onclose(t.key)}
      ondragstart={(e) => {
        dragFrom = i
        e.dataTransfer?.setData("text/plain", String(i))
      }}
      ondragover={(e) => {
        if (dragFrom < 0) return
        e.preventDefault()
        over = i
      }}
      ondragleave={() => (over = -1)}
      ondrop={(e) => {
        e.preventDefault()
        if (dragFrom >= 0 && dragFrom !== i) onmove(dragFrom, i)
        dragFrom = -1
        over = -1
      }}
      ondragend={() => {
        dragFrom = -1
        over = -1
      }}
    >
      <span class="name">{t.hist.dirty ? "● " : ""}{t.name}</span>
      <button
        class="x"
        aria-label="关闭"
        title="关闭 (Ctrl+W)"
        onclick={(e) => {
          e.stopPropagation()
          onclose(t.key)
        }}>×</button
      >
    </div>
  {/each}
</div>

<style>
  .tabbar {
    display: flex;
    gap: 2px;
    padding: 4px 8px 0;
    background: var(--panel);
    border-bottom: 1px solid var(--line);
    overflow-x: auto;
    scrollbar-width: thin;
  }
  .tab {
    display: flex;
    align-items: center;
    gap: 4px;
    max-width: 220px;
    padding: 4px 4px 4px 12px;
    border: 1px solid transparent;
    border-bottom: none;
    border-radius: 6px 6px 0 0;
    font-size: 13px;
    color: var(--muted);
    cursor: default;
    user-select: none;
  }
  .tab:hover {
    background: rgba(0, 0, 0, 0.04);
  }
  .tab.active {
    background: var(--bg);
    border-color: var(--line);
    color: var(--text);
    margin-bottom: -1px;
  }
  .tab.over {
    box-shadow: inset 2px 0 0 var(--accent);
  }
  .name {
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .x {
    padding: 0 6px;
    font-size: 15px;
    line-height: 20px;
    color: var(--muted);
  }
</style>
