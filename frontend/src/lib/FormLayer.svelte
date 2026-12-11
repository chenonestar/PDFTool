<script lang="ts">
  // 表单层：点文本框输入，点复选框 / 单选框勾选，点下拉框 / 列表框选择
  import { tick } from "svelte"
  import type { FieldView } from "../engine/forms.ts"
  import type { Engine } from "./engine"
  import type { FormOps, Rect4 } from "./types"

  interface Props {
    engine: Engine
    docId: number
    index: number
    bounds: Rect4
    zoom: number
    version: number
    ops: FormOps
  }
  let { engine, docId, index, bounds, zoom, version, ops }: Props = $props()

  let fields: FieldView[] = $state([])
  let loadedKey = ""
  // 正在输入的文本框 / 打开的选项菜单
  let active: { id: number; value: string; menu: boolean } | null = $state(null)
  let input: HTMLInputElement | HTMLTextAreaElement | null = $state(null)

  $effect(() => {
    const key = `${docId}|${version}`
    if (key === loadedKey) return
    loadedKey = key
    engine.fields(docId, index).then((r) => {
      if (loadedKey === key) fields = r
    })
  })

  const shown = $derived(fields.filter((f) => f.kind !== "button" && f.kind !== "signature"))
  // Tab 键的顺序：从上到下、从左到右
  const order = $derived(
    shown.filter((f) => !f.readOnly).toSorted((a, b) => (Math.abs(a.rect[1] - b.rect[1]) > 4 ? a.rect[1] - b.rect[1] : a.rect[0] - b.rect[0])),
  )

  const box = (b: Rect4) =>
    `left:${(b[0] - bounds[0]) * zoom}px;top:${(b[1] - bounds[1]) * zoom}px;width:${(b[2] - b[0]) * zoom}px;height:${(b[3] - b[1]) * zoom}px`

  const isTextLike = (f: FieldView) => f.kind === "text" || (f.kind === "combo" && f.editable)
  const fontPx = (f: FieldView) => {
    const h = f.rect[3] - f.rect[1]
    const size = f.fontSize || (f.multiline ? 12 : Math.max(6, Math.min(12, h * 0.7)))
    return Math.max(9, size * zoom)
  }
  const shownValue = (f: FieldView) => {
    const i = f.exports.indexOf(f.value)
    return i >= 0 ? f.options[i] : f.value
  }

  async function open(f: FieldView) {
    if (f.readOnly || ops.busy) return
    if (f.kind === "checkbox" || f.kind === "radio") {
      if (f.kind === "radio" && f.checked) return // 单选框不能点掉
      await ops.toggle(index, f.id)
      return
    }
    active = { id: f.id, value: isTextLike(f) ? f.value : shownValue(f), menu: f.kind === "combo" || f.kind === "list" }
    await tick()
    input?.focus()
    if (input && !f.multiline) input.select()
  }

  async function commit(f: FieldView, value = active?.value ?? "") {
    if (!active || active.id !== f.id) return
    active = null
    if (value === f.value) return
    await ops.setValue(index, f.id, value)
  }

  async function next(f: FieldView, back: boolean) {
    await commit(f)
    const i = order.findIndex((x) => x.id === f.id)
    const n = order[(i + (back ? -1 : 1) + order.length) % order.length]
    if (!n) return
    if (isTextLike(n) || n.kind === "combo" || n.kind === "list") open(n)
    else document.querySelector<HTMLElement>(`[data-page="${index}"] [data-field="${n.id}"]`)?.focus()
  }

  function onkey(e: KeyboardEvent, f: FieldView) {
    e.stopPropagation()
    if (e.key === "Escape") {
      e.preventDefault()
      active = null
    } else if (e.key === "Tab") {
      e.preventDefault()
      next(f, e.shiftKey)
    } else if (e.key === "Enter" && (!f.multiline || e.ctrlKey)) {
      e.preventDefault()
      commit(f)
    }
  }

  function pickOption(f: FieldView, i: number) {
    commit(f, f.exports[i] ?? f.options[i])
  }
</script>

<!-- 点菜单以外的地方关闭菜单（点表单域自己时不会传到这里） -->
<svelte:window
  onmousedown={(e) => {
    if (active?.menu && !(e.target as HTMLElement).closest?.(".fmenu")) active = null
  }}
/>

{#each shown as f (f.id)}
  {@const editing = active?.id === f.id}
  {#if editing && isTextLike(f)}
    {#if f.multiline}
      <textarea
        class="finput"
        style="{box(f.rect)};font-size:{fontPx(f)}px"
        bind:value={active!.value}
        bind:this={input}
        maxlength={f.maxLen || undefined}
        onkeydown={(e) => onkey(e, f)}
        onblur={() => commit(f)}
        onmousedown={(e) => e.stopPropagation()}
        data-testid="form-input"
      ></textarea>
    {:else}
      <input
        class="finput"
        type={f.password ? "password" : "text"}
        style="{box(f.rect)};font-size:{fontPx(f)}px;text-align:{['left', 'center', 'right'][f.align] ?? 'left'}"
        bind:value={active!.value}
        bind:this={input}
        maxlength={f.maxLen || undefined}
        onkeydown={(e) => onkey(e, f)}
        onblur={(e) => {
          // 点菜单里的选项时不在这里提交
          if (!(e.relatedTarget as HTMLElement | null)?.closest?.(".fmenu")) commit(f)
        }}
        onmousedown={(e) => e.stopPropagation()}
        data-testid="form-input"
      />
    {/if}
  {:else}
    <button
      class="field {f.kind}"
      class:hl={ops.highlight}
      class:req={ops.highlight && f.required}
      class:ro={f.readOnly}
      class:open={editing}
      style={box(f.rect)}
      title={(f.tooltip || f.name) + (f.readOnly ? "（只读）" : f.required ? "（必填）" : "")}
      disabled={ops.busy && !f.readOnly}
      onmousedown={(e) => {
        e.stopPropagation()
        e.preventDefault()
      }}
      onclick={() => (editing ? (active = null) : open(f))}
      onkeydown={(e) => {
        if (e.key === "Tab") {
          e.preventDefault()
          e.stopPropagation()
          next(f, e.shiftKey)
        }
      }}
      data-field={f.id}
      data-name={f.name}
      data-kind={f.kind}
      data-checked={f.checked}
      data-value={f.value}
      data-testid="form-field"
      aria-label={f.name}
    ></button>
  {/if}
  {#if editing && active?.menu}
    <!-- 选项菜单（可以输入的下拉框，输入框在上面，菜单在下面） -->
    <div
      class="fmenu"
      style="left:{(f.rect[0] - bounds[0]) * zoom}px;top:{(f.rect[3] - bounds[1]) * zoom + 2}px;min-width:{(f.rect[2] - f.rect[0]) * zoom}px;font-size:{Math.max(12, Math.min(16, fontPx(f)))}px"
      role="listbox"
      tabindex="-1"
      onmousedown={(e) => e.stopPropagation()}
      onkeydown={(e) => {
        e.stopPropagation()
        if (e.key === "Escape") active = null
      }}
      data-testid="form-menu"
    >
      {#each f.options as o, i (i)}
        <button
          class="opt"
          class:cur={f.value === f.exports[i] || f.value === o}
          role="option"
          aria-selected={f.value === f.exports[i] || f.value === o}
          onclick={() => pickOption(f, i)}
          data-testid="form-option">{o || "（空）"}</button
        >
      {/each}
      {#if !f.options.length}
        <div class="empty">没有选项</div>
      {/if}
    </div>
  {/if}
{/each}

<style>
  .field {
    position: absolute;
    padding: 0;
    margin: 0;
    border: 1px solid transparent;
    background: transparent;
    border-radius: 1px;
    cursor: text;
    z-index: 2;
  }
  .field.checkbox,
  .field.radio,
  .field.combo,
  .field.list {
    cursor: pointer;
  }
  .field.ro {
    cursor: not-allowed;
  }
  .field:hover:not(.ro),
  .field:focus-visible {
    border-color: var(--accent);
    background: rgba(31, 111, 235, 0.08);
    outline: none;
  }
  .field.hl {
    background: rgba(31, 111, 235, 0.13);
    border-color: rgba(31, 111, 235, 0.45);
  }
  .field.hl.req {
    border-color: #d93025;
    box-shadow: inset 0 0 0 1px #d93025;
  }
  .field.hl.ro {
    background: rgba(0, 0, 0, 0.06);
    border-color: rgba(0, 0, 0, 0.2);
  }
  .field.open {
    border-color: var(--accent);
  }
  .field:disabled {
    cursor: progress;
  }
  .finput {
    position: absolute;
    box-sizing: border-box;
    margin: 0;
    padding: 0 2px;
    border: 1.5px solid var(--accent);
    border-radius: 1px;
    background: #fff;
    color: #111;
    font-family: "Microsoft YaHei", "PingFang SC", "Noto Sans CJK SC", sans-serif;
    line-height: 1.15;
    outline: none;
    z-index: 4;
    resize: none;
  }
  textarea.finput {
    padding: 2px;
  }
  .fmenu {
    position: absolute;
    z-index: 6;
    display: flex;
    flex-direction: column;
    max-height: 240px;
    overflow: auto;
    background: var(--panel, #fff);
    border: 1px solid var(--border, #ccc);
    border-radius: 4px;
    box-shadow: 0 4px 14px rgba(0, 0, 0, 0.18);
    padding: 3px 0;
  }
  .opt {
    text-align: left;
    border: none;
    background: transparent;
    padding: 4px 12px;
    border-radius: 0;
    white-space: nowrap;
    font-size: inherit;
  }
  .opt:hover {
    background: rgba(31, 111, 235, 0.12);
  }
  .opt.cur {
    font-weight: 600;
    color: var(--accent);
  }
  .empty {
    padding: 4px 12px;
    color: #888;
  }
</style>
