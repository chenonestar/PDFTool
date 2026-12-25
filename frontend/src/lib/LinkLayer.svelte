<script lang="ts">
  // 链接层（「选择」工具）：盖在页面上的透明区域，点一下跳转；从链接上开始拖动仍然是选取文字
  import type { LinkView } from "../engine/links.ts"
  import type { Engine } from "./engine"
  import type { Rect4 } from "./types"

  interface Props {
    engine: Engine
    docId: number
    index: number
    bounds: Rect4
    zoom: number
    version: number
    onlink: (l: LinkView) => void
  }
  let { engine, docId, index, bounds, zoom, version, onlink }: Props = $props()

  let links: LinkView[] = $state([])
  let token = 0
  $effect(() => {
    void version
    const t = ++token
    engine.links(docId, index).then(
      (r) => t === token && (links = r),
      () => {}, // 读不出链接不影响看文件
    )
  })

  let from: [number, number] = [0, 0]
  const box = (b: Rect4) => `left:${(b[0] - bounds[0]) * zoom}px;top:${(b[1] - bounds[1]) * zoom}px;width:${(b[2] - b[0]) * zoom}px;height:${(b[3] - b[1]) * zoom}px`
  const label = (l: LinkView) => (l.uri ? l.uri : l.page >= 0 ? `跳到第 ${l.page + 1} 页` : "链接的目标已不存在")
</script>

{#each links as l, i (i)}
  <button
    class="link"
    style={box(l.rect)}
    title={label(l)}
    aria-label={"链接：" + label(l)}
    data-testid="page-link"
    onmousedown={(e) => (from = [e.clientX, e.clientY])}
    onclick={(e) => {
      // detail 为 0 是键盘回车；鼠标拖动过的是在选文字，不跳转
      if (e.detail && Math.hypot(e.clientX - from[0], e.clientY - from[1]) > 3) return
      onlink($state.snapshot(l) as LinkView)
    }}
  ></button>
{/each}

<style>
  .link {
    position: absolute;
    border: 0;
    padding: 0;
    background: transparent;
    border-radius: 2px;
    cursor: pointer;
  }
  .link:hover {
    background: rgba(31, 111, 235, 0.1);
  }
  .link:focus-visible {
    outline: 2px solid var(--accent);
  }
</style>
