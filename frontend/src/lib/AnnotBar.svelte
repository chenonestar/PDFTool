<script lang="ts">
  // 批注工具条：选子工具；设颜色、透明度。选中了批注时，颜色和透明度改的是这个批注。
  import type { AnnotStyle, AnnotView } from "../engine/annots.ts"
  import { annotForm, hexOf, isMarkup, isShape, OPACITIES, PALETTE, rememberAnnot, rgbOf, SUBS, WIDTHS, type AnnotSub } from "./annot.svelte"

  interface Props {
    selected: AnnotView | null
    busy: boolean
    onstyle: (s: AnnotStyle) => void
    ondelete: () => void
    onsub: (s: AnnotSub) => void
  }
  let { selected, busy, onstyle, ondelete, onsub }: Props = $props()

  const sub = $derived(annotForm.sub)
  const tool = $derived(sub === "pointer" ? null : annotForm.styles[sub])
  // 正在设置的颜色 / 透明度：选中的批注，或者当前工具
  const color = $derived(selected ? hexOf(selected.color) : (tool?.color ?? "#000000"))
  const opacity = $derived(selected ? Math.round(selected.opacity * 100) : (tool?.opacity ?? 100))
  const colorOn = $derived(selected ? !selected.locked && !!selected.color : !!tool)
  const opacityOn = $derived(selected ? !selected.locked : !!tool)
  // 线宽：绘图工具，或选中的批注有边框（矩形、直线、画笔等）
  const width = $derived(selected ? selected.width : (tool?.width ?? null))
  const showWidth = $derived(selected ? selected.width !== null && !isMarkup(annotTypeSub(selected.type)) : tool?.width !== undefined)
  function annotTypeSub(t: string): AnnotSub {
    return ({ Highlight: "highlight", Underline: "underline", StrikeOut: "strike", Squiggly: "squiggly" } as Record<string, AnnotSub>)[t] ?? "pointer"
  }
  const groups = [SUBS.slice(0, 1), SUBS.filter((s) => isMarkup(s.id)), SUBS.filter((s) => isShape(s.id))]

  function setColor(hex: string) {
    if (selected) return onstyle({ color: rgbOf(hex) })
    if (!tool) return
    tool.color = hex
    rememberAnnot()
  }
  function setWidth(v: number) {
    if (selected) return onstyle({ width: v })
    if (!tool) return
    tool.width = v
    rememberAnnot()
  }
  function setOpacity(v: number) {
    if (selected) return onstyle({ opacity: v / 100 })
    if (!tool) return
    tool.opacity = v
    rememberAnnot()
  }
  const hint = $derived(
    selected
      ? `已选中：${selected.label}${selected.locked ? "（已锁定，不能修改）" : ""}`
      : sub === "pointer"
        ? "点选页面上的批注"
        : isMarkup(sub)
          ? "拖动鼠标选取要标记的文字"
          : sub === "ink"
            ? "按住鼠标书写"
            : "在页面上拖动绘制",
  )
</script>

<div class="annot-bar" data-testid="annot-bar">
  {#each groups as g, gi (gi)}
    <div class="seg" role="group" aria-label="批注工具">
      {#each g as s (s.id)}
        <button class:on={sub === s.id} title={s.title} onclick={() => onsub(s.id)} data-testid="annot-{s.id}">{s.label}</button>
      {/each}
    </div>
  {/each}
  <span class="sep"></span>
  <span class="swatches" class:off={!colorOn} role="group" aria-label="颜色">
    {#each PALETTE as c (c)}
      <button
        class="sw"
        class:on={color.toLowerCase() === c}
        style="background:{c}"
        title={c}
        aria-label={"颜色 " + c}
        disabled={!colorOn || busy}
        onclick={() => setColor(c)}
        data-testid="annot-color"
        data-color={c}
      ></button>
    {/each}
    <label class="custom" title="其他颜色">
      <input type="color" value={color} disabled={!colorOn || busy} onchange={(e) => setColor((e.target as HTMLInputElement).value)} data-testid="annot-color-custom" />
    </label>
  </span>
  <label class="op" title="不透明度">
    不透明度
    <select value={opacity} disabled={!opacityOn || busy} onchange={(e) => setOpacity(Number((e.target as HTMLSelectElement).value))} data-testid="annot-opacity">
      {#each [...new Set([...OPACITIES, opacity])].sort((a, b) => b - a) as v (v)}
        <option value={v}>{v}%</option>
      {/each}
    </select>
  </label>
  {#if showWidth && width !== null}
    <label class="op" title="线宽（磅）">
      线宽
      <select value={width} disabled={(selected?.locked ?? false) || busy} onchange={(e) => setWidth(Number((e.target as HTMLSelectElement).value))} data-testid="annot-width">
        {#each [...new Set([...WIDTHS, width])].sort((a, b) => a - b) as v (v)}
          <option value={v}>{v}</option>
        {/each}
      </select>
    </label>
  {/if}
  <span class="sep"></span>
  <span class="hint" data-testid="annot-hint">{hint}</span>
  {#if selected}
    <button onclick={ondelete} disabled={busy || selected.locked} title="删除这个批注（Delete）" data-testid="annot-delete">删除</button>
  {/if}
</div>

<style>
  .annot-bar {
    position: absolute;
    top: 10px;
    left: 50%;
    transform: translateX(-50%);
    z-index: 21;
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 6px;
    width: max-content;
    max-width: calc(100% - 24px);
    padding: 5px 8px;
    background: var(--bg);
    border: 1px solid var(--line);
    border-radius: 6px;
    box-shadow: 0 4px 14px rgba(0, 0, 0, 0.15);
    font-size: 13px;
    white-space: nowrap;
  }
  .seg {
    display: inline-flex;
    border: 1px solid var(--line);
    border-radius: 5px;
    overflow: hidden;
  }
  .seg button {
    border: 0;
    border-radius: 0;
    padding: 3px 9px;
  }
  .seg button + button {
    border-left: 1px solid var(--line);
  }
  .seg button.on {
    background: rgba(31, 111, 235, 0.1);
    color: var(--accent);
  }
  .sep {
    width: 1px;
    align-self: stretch;
    background: var(--line);
    margin: 0 2px;
  }
  .swatches {
    display: inline-flex;
    align-items: center;
    gap: 3px;
  }
  .swatches.off {
    opacity: 0.4;
  }
  .sw {
    width: 18px;
    height: 18px;
    padding: 0;
    border-radius: 50%;
    border: 1px solid rgb(0 0 0 / 0.2);
  }
  .sw.on {
    box-shadow:
      0 0 0 2px var(--bg),
      0 0 0 3.5px var(--accent);
  }
  .custom input {
    width: 24px;
    height: 20px;
    padding: 0;
    border: 1px solid var(--line);
    border-radius: 4px;
    background: none;
    cursor: pointer;
  }
  .op select {
    font: inherit;
    font-size: 13px;
  }
  .hint {
    color: var(--muted);
    font-size: 12px;
  }
</style>
