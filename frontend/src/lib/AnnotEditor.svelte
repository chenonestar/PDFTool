<script lang="ts">
  // 在页面上输入批注文字：文本框按最终样式（字体、字号、颜色）直接在框里输入；便签、备注用一个小卡片。
  // Ctrl+Enter 确定，Esc 取消；文本框点到别处也算确定。
  import { onMount, tick, untrack } from "svelte"
  import type { AnnotEdit } from "./annot.svelte"
  import type { Rect4 } from "./types"

  interface Props {
    edit: AnnotEdit
    bounds: Rect4
    zoom: number
    family: string
    oncommit: (text: string) => void
    oncancel: () => void
  }
  let { edit, bounds, zoom, family, oncommit, oncancel }: Props = $props()

  let text = $state(untrack(() => edit.text)) // 输入框按 key 重建，只取初始值
  let ta: HTMLTextAreaElement | undefined = $state()
  let done = false
  const px = (x: number) => (x - bounds[0]) * zoom
  const py = (y: number) => (y - bounds[1]) * zoom

  const isBox = $derived(edit.kind === "textbox")
  const spec = $derived(edit.spec)
  const pad = $derived(spec ? 3 + (spec.border ? 1 : 0) : 3)
  const css = (c: number[]) => `rgb(${c.map((v) => Math.round(v * 255)).join(",")})`
  const boxStyle = $derived.by(() => {
    if (!isBox || !edit.rect || !spec) return ""
    const r = edit.rect
    const w = Math.max(r[2] - r[0], spec.size + 8)
    const lh = spec.size * 1.3
    return [
      `left:${px(r[0])}px`,
      `top:${py(r[1])}px`,
      `width:${w * zoom}px`,
      `min-height:${Math.max(r[3] - r[1], lh + pad * 2) * zoom}px`,
      `padding:${pad * zoom}px`,
      `font-family:"${family}"`,
      `font-size:${spec.size * zoom}px`,
      `line-height:${lh * zoom}px`,
      `color:${css(spec.color)}`,
      spec.fill ? `background:${css(spec.fill)}` : "background:rgb(255 255 255 / 0.6)",
    ].join(";")
  })
  // 便签、备注卡片：放在图标 / 批注的右边；太靠右时放到左边
  const cardStyle = $derived.by(() => {
    if (isBox) return ""
    const a = edit.anchor ?? (edit.at ? [edit.at[0] - 10, edit.at[1] - 10, edit.at[0] + 10, edit.at[1] + 10] : [bounds[0], bounds[1], bounds[0], bounds[1]])
    const right = px(a[2]) + 8
    const left = (bounds[2] - bounds[0]) * zoom - right < 260 ? Math.max(4, px(a[0]) - 268) : right
    return `left:${left}px;top:${Math.max(4, py(a[1]))}px`
  })

  function grow() {
    if (!isBox || !ta) return
    ta.style.height = "auto"
    ta.style.height = ta.scrollHeight + "px"
  }
  onMount(async () => {
    await tick()
    grow()
    ta?.focus()
    ta?.setSelectionRange(text.length, text.length)
  })

  function commit() {
    if (done) return
    done = true
    oncommit(text)
  }
  function cancel() {
    if (done) return
    done = true
    oncancel()
  }
  function keydown(e: KeyboardEvent) {
    e.stopPropagation() // 不触发全局快捷键（Delete 删除批注等）
    if (e.key === "Escape") {
      e.preventDefault()
      cancel()
    } else if (e.key === "Enter" && (e.ctrlKey || e.metaKey)) {
      e.preventDefault()
      commit()
    }
  }
</script>

<!-- svelte-ignore a11y_no_static_element_interactions -->
{#if isBox}
  <textarea
    bind:this={ta}
    class="box"
    style={boxStyle}
    bind:value={text}
    oninput={grow}
    onkeydown={keydown}
    onblur={() => setTimeout(commit, 0)}
    onmousedown={(e) => e.stopPropagation()}
    placeholder="输入文字"
    data-testid="annot-textbox-input"
  ></textarea>
{:else}
  <div class="card" style={cardStyle} onmousedown={(e) => e.stopPropagation()} data-testid="annot-note-card">
    <div class="head">{edit.kind === "note" ? "便签" : `备注${edit.label ? "：" + edit.label : ""}`}</div>
    <textarea bind:this={ta} bind:value={text} onkeydown={keydown} rows="5" placeholder={edit.kind === "note" ? "输入便签内容" : "输入备注"} data-testid="annot-note-input"></textarea>
    <div class="acts">
      <span class="hint">Ctrl+Enter 确定</span>
      <button onclick={cancel}>取消</button>
      <button class="primary" onclick={commit} data-testid="annot-note-ok">确定</button>
    </div>
  </div>
{/if}

<style>
  .box {
    position: absolute;
    z-index: 5;
    box-sizing: border-box;
    border: 1.5px dashed var(--accent);
    border-radius: 0;
    outline: none;
    resize: none;
    overflow: hidden;
    white-space: pre-wrap;
    overflow-wrap: anywhere;
  }
  .card {
    position: absolute;
    z-index: 5;
    width: 260px;
    background: #fffbe0;
    border: 1px solid #e3d27a;
    border-radius: 6px;
    box-shadow: 0 6px 18px rgb(0 0 0 / 0.18);
    padding: 8px;
    font-size: 13px;
    cursor: default;
  }
  .head {
    font-weight: 600;
    margin-bottom: 6px;
  }
  .card textarea {
    width: 100%;
    box-sizing: border-box;
    font: inherit;
    font-size: 13px;
    padding: 5px 6px;
    border: 1px solid #d9c96f;
    border-radius: 4px;
    resize: vertical;
    background: #fff;
  }
  .acts {
    display: flex;
    align-items: center;
    gap: 6px;
    margin-top: 6px;
  }
  .hint {
    flex: 1;
    color: var(--muted);
    font-size: 12px;
  }
</style>
