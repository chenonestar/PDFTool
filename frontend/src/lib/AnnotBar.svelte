<script lang="ts">
  // 批注工具条：第一行选子工具；第二行设颜色、透明度、线宽、文本框字体等。
  // 选中了批注时，第二行改的是这个批注。
  import type { AnnotStyle, AnnotView } from "../engine/annots.ts"
  import type { TextBoxSpec } from "../engine/textbox.ts"
  import { annotForm, FILLS, hexOf, isMarkup, isPlace, isShape, OPACITIES, PALETTE, PRESET_STAMPS, rememberAnnot, rgbOf, SIZES, SUBS, TEXTS, WIDTHS, type AnnotSub, type StampPick } from "./annot.svelte"
  import { libURL } from "./backend"
  import { library, loadLibrary, removeFromLibrary } from "./library.svelte"
  import type { FontChoice } from "./types"

  interface Props {
    selected: AnnotView | null
    busy: boolean
    fonts: FontChoice[]
    onstyle: (s: AnnotStyle) => void
    onbox: (s: Partial<TextBoxSpec>) => void
    ondelete: () => void
    onedit: () => void
    onsub: (s: AnnotSub) => void
    onnewsig: () => void // 打开“新建签名”
    onimportstamp: () => void // 导入图章图片
    onerror: (msg: string) => void
    onflatten: () => void // 固化
  }
  let { selected, busy, fonts, onstyle, onbox, ondelete, onedit, onsub, onnewsig, onimportstamp, onerror, onflatten }: Props = $props()

  // 签名库、图章库
  $effect(() => {
    if (isPlace(sub)) loadLibrary().catch(() => {})
  })
  // 选中的签名被删掉了（或者第一次用）：选第一个
  $effect(() => {
    const p = annotForm.pick
    if (library.loaded && !library.signatures.some((x) => x.name === p.signature)) {
      p.signature = library.signatures[library.signatures.length - 1]?.name ?? ""
    }
    if (library.loaded && "image" in p.stamp && !library.stamps.some((x) => "image" in p.stamp && x.name === p.stamp.image)) p.stamp = { text: PRESET_STAMPS[0] }
  })
  const pickStamp = (s: StampPick) => {
    annotForm.pick.stamp = s
    rememberAnnot()
  }
  const isPicked = (s: StampPick) => {
    const p = annotForm.pick.stamp
    return "text" in s ? "text" in p && p.text === s.text : "image" in p && p.image === s.image
  }
  let confirmDel = $state("")
  async function delLib(kind: "signatures" | "stamps", name: string) {
    if (confirmDel !== kind + name) {
      confirmDel = kind + name
      setTimeout(() => {
        if (confirmDel === kind + name) confirmDel = ""
      }, 3000)
      return
    }
    confirmDel = ""
    try {
      await removeFromLibrary(kind, name)
    } catch (e) {
      onerror((e as Error).message)
    }
  }
  const stampColor = $derived(annotForm.styles.stamp.color)

  const sub = $derived(annotForm.sub)
  const tool = $derived(sub === "pointer" ? null : annotForm.styles[sub])
  // 文本框：选中的文本框，或者文本框工具
  const box = $derived(selected ? selected.box : sub === "textbox" ? annotForm.styles.textbox : null)
  const boxColor = $derived(selected?.box ? hexOf(selected.box.color) : null)
  // 正在设置的颜色 / 透明度：选中的批注，或者当前工具
  const color = $derived(selected ? (boxColor ?? hexOf(selected.color)) : (tool?.color ?? "#000000"))
  const opacity = $derived(selected ? Math.round(selected.opacity * 100) : (tool?.opacity ?? 100))
  const locked = $derived(selected?.locked ?? false)
  const colorOn = $derived(selected ? !locked && (!!selected.color || !!selected.box) : !!tool && sub !== "image" && sub !== "signature")
  const opacityOn = $derived(selected ? !locked : !!tool)
  // 线宽：绘图工具，或选中的批注有边框（矩形、直线、画笔等）；文本框用“边框”勾选
  const width = $derived(selected ? selected.width : (tool?.width ?? null))
  const showWidth = $derived(selected ? selected.width !== null && !selected.box && !isMarkup(annotTypeSub(selected.type)) : tool?.width !== undefined)
  function annotTypeSub(t: string): AnnotSub {
    return ({ Highlight: "highlight", Underline: "underline", StrikeOut: "strike", Squiggly: "squiggly" } as Record<string, AnnotSub>)[t] ?? "pointer"
  }
  const groups = [SUBS.slice(0, 1), SUBS.filter((s) => isMarkup(s.id)), SUBS.filter((s) => isShape(s.id)), SUBS.filter((s) => TEXTS.includes(s.id)), SUBS.filter((s) => isPlace(s.id))]

  // 文本框的字体、字号、边框、底色
  const boxFont = $derived(selected?.box ? selected.box.fontId : (annotForm.styles.textbox.fontId ?? ""))
  const boxSize = $derived(selected?.box ? selected.box.size : (annotForm.styles.textbox.size ?? 12))
  const boxBorder = $derived(selected?.box ? selected.box.border : (annotForm.styles.textbox.border ?? true))
  const boxFill = $derived(selected?.box ? (selected.box.fill ? hexOf(selected.box.fill) : "") : (annotForm.styles.textbox.fill ?? ""))
  function setBox(patch: { fontId?: string; size?: number; border?: boolean; fill?: string }) {
    if (selected?.box) {
      const p: Partial<TextBoxSpec> = {}
      if (patch.fontId !== undefined) p.fontId = patch.fontId
      if (patch.size !== undefined) p.size = patch.size
      if (patch.border !== undefined) p.border = patch.border
      if (patch.fill !== undefined) p.fill = patch.fill ? rgbOf(patch.fill) : null
      return onbox(p)
    }
    Object.assign(annotForm.styles.textbox, patch)
    rememberAnnot()
  }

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
      ? `已选中：${selected.label}${locked ? "（已锁定，不能修改）" : ""}`
      : sub === "pointer"
        ? "点选页面上的批注；双击修改文字或备注"
        : isMarkup(sub)
          ? "拖动鼠标选取要标记的文字"
          : sub === "ink"
            ? "按住鼠标书写"
            : sub === "textbox"
              ? "点一下或拖出一个框，然后输入文字"
              : sub === "note"
                ? "在要加便签的地方点一下"
                : sub === "image"
                  ? "点一下或拖出一个框，然后选择图片"
                  : sub === "signature"
                    ? library.signatures.length
                      ? "选好签名，在页面上点一下或拖出一个框；拖角上的点调大小"
                      : "签名库还是空的，先新建一个签名"
                    : sub === "stamp"
                      ? "选好图章，在页面上点一下或拖出一个框"
                      : "在页面上拖动绘制",
  )
  const editLabel = $derived(selected ? (selected.box ? "编辑文字" : selected.type === "Text" ? "编辑内容" : selected.contents ? "编辑备注" : "添加备注") : "")
  const fontOptions = $derived(fonts.some((f) => f.id === boxFont) || !boxFont ? fonts : [{ id: boxFont, name: "（原字体）", family: "", cjk: true }, ...fonts])
</script>

<div class="annot-bar" data-testid="annot-bar">
  <div class="row">
    {#each groups as g, gi (gi)}
      <div class="seg" role="group" aria-label="批注工具">
        {#each g as s (s.id)}
          <button class:on={sub === s.id} title={s.title} onclick={() => onsub(s.id)} data-testid="annot-{s.id}">{s.label}</button>
        {/each}
      </div>
    {/each}
  </div>
  <div class="row">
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
        <select value={width} disabled={locked || busy} onchange={(e) => setWidth(Number((e.target as HTMLSelectElement).value))} data-testid="annot-width">
          {#each [...new Set([...WIDTHS, width])].sort((a, b) => a - b) as v (v)}
            <option value={v}>{v}</option>
          {/each}
        </select>
      </label>
    {/if}
    {#if box}
      <select class="font" value={boxFont} disabled={locked || busy} onchange={(e) => setBox({ fontId: (e.target as HTMLSelectElement).value })} title="字体" data-testid="annot-font">
        {#each fontOptions as f (f.id)}
          <option value={f.id}>{f.name}</option>
        {/each}
      </select>
      <select value={boxSize} disabled={locked || busy} onchange={(e) => setBox({ size: Number((e.target as HTMLSelectElement).value) })} title="字号（磅）" data-testid="annot-size">
        {#each [...new Set([...SIZES, boxSize])].sort((a, b) => a - b) as v (v)}
          <option value={v}>{v}</option>
        {/each}
      </select>
      <label class="op" title="文本框加边框（文字颜色）">
        <input type="checkbox" checked={boxBorder} disabled={locked || busy} onchange={(e) => setBox({ border: (e.target as HTMLInputElement).checked })} data-testid="annot-border" />边框
      </label>
      <label class="op" title="文本框底色">
        底色
        <select value={boxFill} disabled={locked || busy} onchange={(e) => setBox({ fill: (e.target as HTMLSelectElement).value })} data-testid="annot-fill">
          {#each FILLS.some((x) => x.value === boxFill) ? FILLS : [...FILLS, { label: "原底色", value: boxFill }] as x (x.value)}
            <option value={x.value}>{x.label}</option>
          {/each}
        </select>
      </label>
    {/if}
    <span class="sep"></span>
    <span class="hint" data-testid="annot-hint">{hint}</span>
    {#if selected}
      <button onclick={onedit} disabled={busy || locked} title="双击批注也可以" data-testid="annot-edit">{editLabel}</button>
      <button onclick={ondelete} disabled={busy || locked} title="删除这个批注（Delete）" data-testid="annot-delete">删除</button>
      <button onclick={onflatten} disabled={busy} title="把批注合并进页面内容，变成不能再修改的正文" data-testid="annot-flatten">固化…</button>
    {/if}
  </div>
  {#if sub === "signature"}
    <div class="row lib" data-testid="sig-lib">
      {#each library.signatures as it (it.name)}
        <span class="thumb-wrap">
          <button
            class="thumb"
            class:on={annotForm.pick.signature === it.name}
            title={it.name}
            onclick={() => {
              annotForm.pick.signature = it.name
              rememberAnnot()
            }}
            data-testid="sig-item"
            data-name={it.name}><img src={libURL("signatures", it.name) + "&t=" + it.time} alt={it.name} /></button
          >
          <button class="x" class:sure={confirmDel === "signatures" + it.name} title="从签名库删除" onclick={() => delLib("signatures", it.name)} data-testid="sig-del"
            >{confirmDel === "signatures" + it.name ? "确定删除" : "×"}</button
          >
        </span>
      {/each}
      <button class="add" onclick={onnewsig} disabled={busy} data-testid="sig-new">＋ 新建签名</button>
    </div>
  {/if}
  {#if sub === "stamp"}
    <div class="row lib" data-testid="stamp-lib">
      {#each PRESET_STAMPS as t (t)}
        <button class="preset" class:on={isPicked({ text: t })} style="color:{stampColor};border-color:{stampColor}" onclick={() => pickStamp({ text: t })} data-testid="stamp-preset">{t}</button>
      {/each}
      <label class="op" title="在图章文字下面加上今天的日期">
        <input
          type="checkbox"
          checked={annotForm.pick.date}
          onchange={(e) => {
            annotForm.pick.date = (e.target as HTMLInputElement).checked
            rememberAnnot()
          }}
          data-testid="stamp-date"
        />加日期
      </label>
    </div>
    <div class="row lib">
      {#each library.stamps as it (it.name)}
        <span class="thumb-wrap">
          <button class="thumb" class:on={isPicked({ image: it.name })} title={it.name} onclick={() => pickStamp({ image: it.name })} data-testid="stamp-item" data-name={it.name}
            ><img src={libURL("stamps", it.name) + "&t=" + it.time} alt={it.name} /></button
          >
          <button class="x" class:sure={confirmDel === "stamps" + it.name} title="从图章库删除" onclick={() => delLib("stamps", it.name)} data-testid="stamp-del"
            >{confirmDel === "stamps" + it.name ? "确定删除" : "×"}</button
          >
        </span>
      {/each}
      <button class="add" onclick={onimportstamp} disabled={busy} title="把一张图片（如扫描的印章）加到图章库，白色背景会自动去掉" data-testid="stamp-import">＋ 导入图章图片</button>
    </div>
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
  .font {
    max-width: 150px;
  }
  .annot-bar select {
    font: inherit;
    font-size: 13px;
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
  .lib {
    max-width: 760px;
    white-space: normal;
  }
  .thumb-wrap {
    position: relative;
    display: inline-flex;
  }
  .thumb {
    width: 86px;
    height: 40px;
    padding: 2px;
    display: grid;
    place-items: center;
    overflow: hidden;
    background: #fff;
    border: 1px solid var(--line);
    border-radius: 4px;
  }
  .thumb img {
    /* 按比例缩小放进框里：圆形印章等高图片不会超出 */
    width: 100%;
    height: 100%;
    min-height: 0;
    object-fit: contain;
  }
  .thumb.on {
    border-color: var(--accent);
    box-shadow: 0 0 0 1px var(--accent);
  }
  .x {
    position: absolute;
    top: -6px;
    right: -6px;
    min-width: 16px;
    height: 16px;
    padding: 0 3px;
    line-height: 14px;
    font-size: 11px;
    border-radius: 8px;
    background: var(--bg);
    border: 1px solid var(--line);
    color: var(--muted);
    display: none;
  }
  .thumb-wrap:hover .x,
  .x.sure {
    display: block;
  }
  .x.sure {
    background: #d33;
    border-color: #d33;
    color: #fff;
    white-space: nowrap;
  }
  .preset {
    padding: 1px 8px;
    border: 1.5px solid;
    border-radius: 4px;
    font-weight: 600;
    background: #fff;
    opacity: 0.55;
  }
  .preset.on {
    opacity: 1;
    box-shadow: 0 0 0 2px rgba(31, 111, 235, 0.35);
  }
  .add {
    font-size: 12px;
  }
</style>
