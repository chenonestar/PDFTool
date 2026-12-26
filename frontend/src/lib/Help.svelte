<script lang="ts">
  // 使用说明（public/help.html，由 scripts/gen-help.mjs 生成）
  interface Props {
    onclose: () => void
  }
  let { onclose }: Props = $props()
  let frame: HTMLIFrameElement
  let closeBtn: HTMLButtonElement

  function keydown(e: KeyboardEvent) {
    e.stopPropagation()
    if (e.key === "Escape" || e.key === "F1") {
      e.preventDefault()
      onclose()
    }
  }
  // 焦点在说明里面时，按键不会传到外面
  function loaded() {
    frame.contentWindow?.addEventListener("keydown", keydown)
    frame.contentWindow?.focus()
  }
  $effect(() => closeBtn.focus())
</script>

<svelte:window onkeydown={keydown} />

<div class="help" role="dialog" aria-modal="true" aria-label="使用说明" data-testid="help">
  <div class="bar">
    <b>使用说明</b>
    <button bind:this={closeBtn} onclick={onclose} data-testid="help-close">关闭 (Esc)</button>
  </div>
  <iframe bind:this={frame} src="./help.html" title="使用说明" onload={loaded}></iframe>
</div>

<style>
  .help {
    position: fixed;
    inset: 0;
    z-index: 110;
    display: flex;
    flex-direction: column;
    background: var(--bg);
  }
  .bar {
    display: flex;
    align-items: center;
    justify-content: space-between;
    padding: 6px 12px;
    background: var(--panel);
    border-bottom: 1px solid var(--line);
  }
  iframe {
    flex: 1;
    width: 100%;
    border: 0;
    background: #fff;
  }
</style>
