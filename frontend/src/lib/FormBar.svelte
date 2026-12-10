<script lang="ts">
  // 表单工具条：第一行选要添加的表单域类型、表单数据操作；第二行是选中的表单域的属性。
  import type { FieldProps, FieldView } from "../engine/forms.ts"
  import type { FieldAddKind } from "./types"

  interface Props {
    selected: FieldView | null
    adding: FieldAddKind | null
    busy: boolean
    count: number // 文档里表单控件的个数
    onadding: (k: FieldAddKind | null) => void
    onprops: (p: FieldProps) => void
    ondelete: () => void
    onimport: () => void
    onexport: () => void
    onreset: () => void
    onflatten: () => void
  }
  let { selected, adding, busy, count, onadding, onprops, ondelete, onimport, onexport, onreset, onflatten }: Props = $props()

  const KINDS: [FieldAddKind, string, string][] = [
    ["text", "文本框", "单行文本框"],
    ["multiline", "多行文本", "多行文本框（自动换行）"],
    ["checkbox", "复选框", "复选框（勾选 / 不勾选）"],
    ["radio", "单选按钮", "单选按钮：同一组名的为一组，只能选一个"],
    ["combo", "下拉框", "下拉框：从选项里选一个"],
    ["list", "列表框", "列表框：列出全部选项，选一个"],
  ]
  const KIND_LABEL: Record<string, string> = { text: "文本框", checkbox: "复选框", radio: "单选按钮", combo: "下拉框", list: "列表框", button: "按钮", signature: "签名域" }
  const FONT_SIZES = [0, 8, 9, 10, 10.5, 11, 12, 14, 16, 18, 20, 24]

  // 属性的草稿：选中的域变了（或它的属性被撤销等改了）时重新读
  let name = $state("")
  let value = $state("")
  let options = $state("")
  let onState = $state("")
  let tooltip = $state("")
  let maxLen = $state(0)
  let lastKey = ""
  $effect(() => {
    const f = selected
    const key = f ? JSON.stringify(f) : ""
    if (key === lastKey) return
    lastKey = key
    if (!f) return
    name = f.name
    value = f.kind === "combo" || f.kind === "list" ? f.value : f.defaultValue || f.value
    options = f.options.join("\n")
    onState = f.onState
    tooltip = f.tooltip
    maxLen = f.maxLen
  })

  const textLike = $derived(selected && (selected.kind === "text" || selected.kind === "combo" || selected.kind === "list"))
  const button = $derived(selected && (selected.kind === "checkbox" || selected.kind === "radio"))
  const choice = $derived(selected && (selected.kind === "combo" || selected.kind === "list"))
  const changed = (a: string, b: string) => a.trim() !== b.trim()
</script>

<div class="form-bar" data-testid="form-tool-bar">
  <div class="row">
    <div class="seg" role="group" aria-label="添加表单域">
      <button class:on={!adding} onclick={() => onadding(null)} title="选择：点选表单域，拖动移动，拖控制点改大小" data-testid="form-add-none">选择</button>
      {#each KINDS as [k, label, tip] (k)}
        <button class:on={adding === k} onclick={() => onadding(adding === k ? null : k)} title="添加{tip}：在页面上点一下或拖出一个框" data-testid="form-add-{k}">{label}</button>
      {/each}
    </div>
    <span class="sep"></span>
    <button onclick={onimport} disabled={busy || !count} title="从 JSON 文件读入各表单域的值" data-testid="form-import">导入数据…</button>
    <button onclick={onexport} disabled={busy || !count} title="把各表单域的值存成 JSON 文件" data-testid="form-export">导出数据…</button>
    <button onclick={onreset} disabled={busy || !count} title="全部表单域回到默认值" data-testid="form-reset">重置表单</button>
    <button onclick={onflatten} disabled={busy || !count} title="把表单域连同填写的内容画进页面，不能再填写" data-testid="form-flatten">固化表单…</button>
  </div>
  {#if selected}
    <div class="row props" data-testid="form-props">
      <span class="kind">{KIND_LABEL[selected.kind] ?? selected.kind}</span>
      <label
        >{selected.kind === "radio" ? "组名" : "名称"}
        <input
          class="name"
          bind:value={name}
          onchange={() => changed(name, selected!.name) && onprops({ name })}
          onkeydown={(e) => e.key === "Enter" && (e.target as HTMLInputElement).blur()}
          title={selected.kind === "radio" ? "同一组名的单选按钮为一组；改成别的组名就移到那一组" : "表单域的名称（导出数据时用它）"}
          data-testid="form-prop-name"
        /></label
      >
      {#if selected.kind === "text"}
        <label
          >默认值
          <input
            class="val"
            bind:value
            onchange={() => onprops({ value })}
            onkeydown={(e) => e.key === "Enter" && (e.target as HTMLInputElement).blur()}
            data-testid="form-prop-value"
          /></label
        >
        <label title="勾选后可以输入多行文字，自动换行"
          ><input type="checkbox" checked={selected.multiline} onchange={(e) => onprops({ multiline: e.currentTarget.checked })} data-testid="form-prop-multiline" />多行</label
        >
        <label title="最多能输入的字数，0 为不限"
          >字数上限 <input class="num" type="number" min="0" max="9999" bind:value={maxLen} onchange={() => onprops({ maxLen: Math.max(0, Math.round(Number(maxLen) || 0)) })} /></label
        >
      {/if}
      {#if choice}
        <label class="opts"
          >选项
          <textarea
            rows="2"
            bind:value={options}
            placeholder="每行一项"
            onchange={() => onprops({ options: options.split("\n").map((s) => s.trim()).filter(Boolean) })}
            onkeydown={(e) => e.stopPropagation()}
            title="每行一个选项"
            data-testid="form-prop-options"
          ></textarea></label
        >
        <label
          >默认值
          <select bind:value onchange={() => onprops({ value })} data-testid="form-prop-default">
            <option value="">（不选）</option>
            {#each selected.options as o, i (i)}
              <option value={selected.exports[i] ?? o}>{o}</option>
            {/each}
          </select></label
        >
        {#if selected.kind === "combo"}
          <label title="除了从选项里选，也可以自己输入"
            ><input type="checkbox" checked={selected.editable} onchange={(e) => onprops({ editable: e.currentTarget.checked })} data-testid="form-prop-editable" />可输入</label
          >
        {/if}
      {/if}
      {#if textLike}
        <label
          >字号
          <select value={selected.fontSize} onchange={(e) => onprops({ fontSize: Number(e.currentTarget.value) })} data-testid="form-prop-size">
            {#each FONT_SIZES as s (s)}
              <option value={s}>{s ? s : "自动"}</option>
            {/each}
            {#if !FONT_SIZES.includes(selected.fontSize)}
              <option value={selected.fontSize}>{selected.fontSize}</option>
            {/if}
          </select></label
        >
      {/if}
      {#if button}
        <label title={selected.kind === "radio" ? "打开文件时（以及重置后）选中这一个" : "打开文件时（以及重置后）是勾选的"}
          ><input type="checkbox" checked={selected.checked} onchange={(e) => onprops({ checked: e.currentTarget.checked })} data-testid="form-prop-checked" />默认选中</label
        >
        <label title="选中时这个表单域的值（导出数据时用）"
          >选中值
          <input
            class="short"
            bind:value={onState}
            onchange={() => changed(onState, selected!.onState) && onprops({ onState })}
            onkeydown={(e) => e.key === "Enter" && (e.target as HTMLInputElement).blur()}
            data-testid="form-prop-onstate"
          /></label
        >
      {/if}
      <span class="sep"></span>
      <label title="必须填写（高亮时标红框）"
        ><input type="checkbox" checked={selected.required} onchange={(e) => onprops({ required: e.currentTarget.checked })} data-testid="form-prop-required" />必填</label
      >
      <label title="只能看，不能填写"
        ><input type="checkbox" checked={selected.readOnly} onchange={(e) => onprops({ readOnly: e.currentTarget.checked })} data-testid="form-prop-readonly" />只读</label
      >
      <label title="鼠标停在表单域上时显示的说明"
        >提示
        <input
          class="val"
          bind:value={tooltip}
          onchange={() => changed(tooltip, selected!.tooltip) && onprops({ tooltip })}
          onkeydown={(e) => e.key === "Enter" && (e.target as HTMLInputElement).blur()}
          data-testid="form-prop-tooltip"
        /></label
      >
      <button class="del" onclick={ondelete} disabled={busy} title="删除这个表单域 (Delete)" data-testid="form-delete">删除</button>
    </div>
  {:else}
    <div class="row hint" data-testid="form-hint">
      {adding ? "在页面上点一下或拖出一个框，添加" + (KINDS.find((k) => k[0] === adding)?.[1] ?? "") + "；Esc 结束添加" : "点选表单域可以改属性、拖动移动、拖控制点改大小；切到「选择」工具就能填写"}
    </div>
  {/if}
</div>

<style>
  .form-bar {
    position: absolute;
    top: 10px;
    left: 50%;
    transform: translateX(-50%);
    z-index: 21;
    display: flex;
    flex-direction: column;
    align-items: flex-start;
    gap: 5px;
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
  .row {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 6px;
  }
  .row label {
    display: inline-flex;
    align-items: center;
    gap: 3px;
  }
  .hint {
    color: #666;
    font-size: 12px;
  }
  .kind {
    font-weight: 600;
    color: var(--accent);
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
  input.name {
    width: 110px;
  }
  input.val {
    width: 120px;
  }
  input.short {
    width: 60px;
  }
  input.num {
    width: 52px;
  }
  textarea {
    width: 120px;
    font: inherit;
    font-size: 12px;
    resize: vertical;
  }
  select {
    font: inherit;
    font-size: 13px;
  }
  .del {
    color: #c0392b;
  }
</style>
