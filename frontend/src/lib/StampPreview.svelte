<script lang="ts">
  // 水印 / 页眉页脚的预览图：设置变了之后稍等一下再重新生成
  interface Props {
    render: () => Promise<Uint8Array | null>
    key: string // 影响预览的设置，变了就重新生成
  }
  let { render, key }: Props = $props()
  let url = $state("")
  let err = $state("")
  let loading = $state(false)
  let seq = 0
  let timer: ReturnType<typeof setTimeout> | undefined

  $effect(() => {
    void key
    clearTimeout(timer)
    const s = ++seq
    timer = setTimeout(async () => {
      loading = true
      try {
        const b = await render()
        if (s !== seq) return
        if (url) URL.revokeObjectURL(url)
        url = b ? URL.createObjectURL(new Blob([b as BlobPart], { type: "image/png" })) : ""
        err = ""
      } catch (e) {
        if (s === seq) err = (e as Error).message
      } finally {
        if (s === seq) loading = false
      }
    }, 250)
  })
  $effect(() => () => {
    clearTimeout(timer)
    if (url) URL.revokeObjectURL(url)
  })
</script>

<div class="pv" class:loading>
  {#if url}<img src={url} alt="预览" data-testid="stamp-preview" class:stale={!!err} />{/if}
  {#if err}<p class="err" data-testid="stamp-preview-err">⚠ {err}</p>{:else if !url}<p class="muted">正在生成预览…</p>{/if}
</div>

<style>
  .pv {
    position: relative;
    display: flex;
    flex-direction: column;
    align-items: center;
    justify-content: center;
    min-height: 200px;
    background: var(--canvas);
    border-radius: 4px;
    padding: 10px;
  }
  img {
    max-width: 100%;
    max-height: 460px;
    box-shadow: 0 1px 4px rgba(0, 0, 0, 0.25);
    background: #fff;
  }
  img.stale {
    opacity: 0.4;
  }
  .loading img {
    opacity: 0.75;
  }
  .err {
    color: var(--warn);
    margin: 8px 0 0;
  }
  .muted {
    color: var(--muted);
  }
</style>
