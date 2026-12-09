<script lang="ts">
  // 水印 / 页码页眉页脚的设置表单（当前文档的对话框和工具箱共用）
  import { fileName, pickImage } from "./backend"
  import { ensureFonts, hfForm, PN_FORMATS, SLOT_NAMES, TOKENS, wmForm } from "./stamp.svelte"
  import type { FontChoice } from "./types"

  interface Props {
    kind: "watermark" | "hf"
    fonts: FontChoice[]
    disabled?: boolean
  }
  let { kind, fonts, disabled = false }: Props = $props()

  $effect(() => ensureFonts(fonts))

  // 页眉页脚：最后一个获得焦点的输入框，点"插入标记"时插到那里
  let lastSlot = $state(4)
  let slotInputs: HTMLInputElement[] = $state([])
  function insertToken(t: string) {
    const i = lastSlot
    const arr = i < 3 ? hfForm.header : hfForm.footer
    const k = i % 3
    const el = slotInputs[i]
    const pos = el?.selectionStart ?? arr[k].length
    arr[k] = arr[k].slice(0, pos) + t + arr[k].slice(el?.selectionEnd ?? pos)
    requestAnimationFrame(() => {
      el?.focus()
      el?.setSelectionRange(pos + t.length, pos + t.length)
    })
  }

  async function chooseImage() {
    const p = await pickImage()
    if (p) wmForm.imagePath = p
  }
</script>

<div class="sf" class:disabled data-testid={"form-" + kind}>
  {#if kind === "watermark"}
    <div class="line">
      <span class="lab">类型</span>
      <label><input type="radio" bind:group={wmForm.type} value="text" {disabled} data-testid="wm-type-text" /> 文字</label>
      <label><input type="radio" bind:group={wmForm.type} value="image" {disabled} data-testid="wm-type-image" /> 图片</label>
    </div>
    {#if wmForm.type === "text"}
      <div class="line">
        <span class="lab">文字</span>
        <input class="grow" bind:value={wmForm.text} {disabled} data-testid="wm-text" />
      </div>
      <div class="line">
        <span class="lab">字体</span>
        <select class="font" bind:value={wmForm.fontId} {disabled}>
          {#each fonts as f (f.id)}<option value={f.id}>{f.name}</option>{/each}
        </select>
        <input class="n" type="number" min="4" max="400" bind:value={wmForm.size} {disabled} title="字号（磅）" data-testid="wm-size" /> 磅
        <input type="color" bind:value={wmForm.color} {disabled} title="颜色" data-testid="wm-color" />
      </div>
    {:else}
      <div class="line">
        <span class="lab">图片</span>
        <span class="path" title={wmForm.imagePath}>{wmForm.imagePath ? fileName(wmForm.imagePath) : "（未选择）"}</span>
        <button class="ghost" onclick={chooseImage} {disabled} data-testid="wm-image">选择图片…</button>
      </div>
      <div class="line">
        <span class="lab">宽度</span>
        <input class="n" type="number" min="1" max="100" bind:value={wmForm.imageWidth} {disabled} /> % 页面宽度
      </div>
    {/if}
    <div class="line">
      <span class="lab">不透明度</span>
      <input type="range" min="5" max="100" step="5" bind:value={wmForm.opacity} {disabled} data-testid="wm-opacity" />
      <span class="val">{wmForm.opacity}%</span>
    </div>
    <div class="line">
      <span class="lab">角度</span>
      <input class="n" type="number" min="-180" max="180" step="5" bind:value={wmForm.angle} {disabled} data-testid="wm-angle" /> 度
      {#each [0, 45, 90, -45] as a (a)}<button class="chip" class:on={wmForm.angle === a} onclick={() => (wmForm.angle = a)} {disabled}>{a}°</button>{/each}
    </div>
    <div class="line">
      <span class="lab">位置</span>
      <label><input type="radio" bind:group={wmForm.tile} value={false} {disabled} /> 页面中央</label>
      <label><input type="radio" bind:group={wmForm.tile} value={true} {disabled} data-testid="wm-tile" /> 平铺</label>
    </div>
    <div class="line">
      <span class="lab">层次</span>
      <label><input type="radio" bind:group={wmForm.behind} value={false} {disabled} /> 在内容上方</label>
      <label title="扫描件、有底色的页面会把水印盖住"><input type="radio" bind:group={wmForm.behind} value={true} {disabled} /> 在内容下方</label>
    </div>
  {:else}
    <div class="line">
      <span class="lab">页码</span>
      <select bind:value={hfForm.pnFormat} {disabled} data-testid="pn-format">
        {#each PN_FORMATS as p (p.t)}<option value={p.t}>{p.label}</option>{/each}
      </select>
      {#if hfForm.pnFormat}
        <select bind:value={hfForm.pnPos} {disabled} data-testid="pn-pos">
          {#each SLOT_NAMES as n, i (n)}<option value={i}>{n}</option>{/each}
        </select>
      {/if}
    </div>
    <div class="line">
      <span class="lab">起始页码</span>
      <input class="n" type="number" min="0" bind:value={hfForm.start} {disabled} data-testid="pn-start" />
      <label><input type="checkbox" bind:checked={hfForm.skipFirst} {disabled} data-testid="hf-skipfirst" /> 首页（封面）不加，从第 2 页开始编号</label>
    </div>
    <div class="slots">
      <span class="lab">页眉</span>
      {#each [0, 1, 2] as k (k)}
        <input
          bind:this={slotInputs[k]}
          bind:value={hfForm.header[k]}
          placeholder={["左", "中", "右"][k]}
          onfocus={() => (lastSlot = k)}
          {disabled}
          data-testid={"hf-slot-" + k}
        />
      {/each}
      <span class="lab">页脚</span>
      {#each [0, 1, 2] as k (k)}
        <input
          bind:this={slotInputs[3 + k]}
          bind:value={hfForm.footer[k]}
          placeholder={["左", "中", "右"][k]}
          onfocus={() => (lastSlot = 3 + k)}
          {disabled}
          data-testid={"hf-slot-" + (3 + k)}
        />
      {/each}
    </div>
    <div class="line tokens">
      <span class="lab"></span>
      <span class="muted">插入：</span>
      {#each TOKENS as t (t)}<button class="chip" onmousedown={(e) => e.preventDefault()} onclick={() => insertToken(t)} {disabled}>{t}</button>{/each}
    </div>
    <div class="line">
      <span class="lab">字体</span>
      <select class="font" bind:value={hfForm.fontId} {disabled}>
        {#each fonts as f (f.id)}<option value={f.id}>{f.name}</option>{/each}
      </select>
      <input class="n" type="number" min="4" max="72" step="0.5" bind:value={hfForm.size} {disabled} title="字号（磅）；五号 = 10.5" /> 磅
      <input type="color" bind:value={hfForm.color} {disabled} title="颜色" />
    </div>
    <div class="line">
      <span class="lab">离纸边</span>
      上下 <input class="n" type="number" min="0" max="100" bind:value={hfForm.marginV} {disabled} data-testid="hf-margin-v" /> 毫米， 左右
      <input class="n" type="number" min="0" max="100" bind:value={hfForm.marginH} {disabled} /> 毫米
    </div>
  {/if}
</div>

<style>
  .sf {
    display: flex;
    flex-direction: column;
    gap: 9px;
  }
  .line {
    display: flex;
    align-items: center;
    gap: 8px;
    flex-wrap: wrap;
  }
  .lab {
    width: 64px;
    flex: none;
    color: var(--muted);
  }
  label {
    display: inline-flex;
    align-items: center;
    gap: 4px;
  }
  input:not([type="radio"]):not([type="checkbox"]):not([type="color"]):not([type="range"]),
  select {
    font: inherit;
    padding: 3px 5px;
    border: 1px solid var(--line);
    border-radius: 4px;
    background: var(--bg);
  }
  .grow {
    flex: 1;
    min-width: 120px;
  }
  .font {
    max-width: 180px;
  }
  input.n {
    width: 58px;
  }
  input[type="color"] {
    width: 34px;
    height: 26px;
    padding: 0 2px;
    border: 1px solid var(--line);
    border-radius: 4px;
    background: var(--bg);
  }
  .path {
    flex: 1;
    min-width: 0;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .val {
    width: 40px;
  }
  .chip {
    padding: 1px 7px;
    border: 1px solid var(--line);
    font-size: 12px;
  }
  .chip.on {
    border-color: var(--accent);
    color: var(--accent);
  }
  .slots {
    display: grid;
    grid-template-columns: 64px 1fr 1fr 1fr;
    gap: 6px 8px;
    align-items: center;
  }
  .slots input {
    min-width: 0;
  }
  .muted {
    color: var(--muted);
    font-size: 13px;
  }
</style>
