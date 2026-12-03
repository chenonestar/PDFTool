<script lang="ts">
  import { onMount } from "svelte"
  import type { Engine } from "./engine"
  import type { Rect4 } from "./types"

  interface Props {
    engine: Engine
    docId: number
    index: number
    bounds: Rect4
    version: number
    active: boolean
    root: HTMLElement | null
    onclick: () => void
  }
  let { engine, docId, index, bounds, version, active, root, onclick }: Props = $props()
  const WIDTH = 120
  const scale = $derived(WIDTH / (bounds[2] - bounds[0]))
  const height = $derived((bounds[3] - bounds[1]) * scale)
  let el: HTMLButtonElement
  let canvas: HTMLCanvasElement
  let visible = $state(false)
  let key = ""

  onMount(() => {
    const io = new IntersectionObserver((es) => (visible = es[0].isIntersecting), { root, rootMargin: "300px 0px" })
    io.observe(el)
    return () => io.disconnect()
  })

  $effect(() => {
    const k = `${version}`
    if (!visible || k === key) return
    key = k
    engine.render(docId, index, scale * (window.devicePixelRatio || 1)).then((r) => {
      if (key !== k) return
      canvas.width = r.width
      canvas.height = r.height
      canvas.getContext("2d")!.putImageData(new ImageData(r.data as Uint8ClampedArray<ArrayBuffer>, r.width, r.height), 0, 0)
    })
  })
</script>

<button class="thumb" class:active bind:this={el} {onclick} data-thumb={index} title="第 {index + 1} 页">
  <canvas bind:this={canvas} style="width:{WIDTH}px;height:{height}px"></canvas>
  <span>{index + 1}</span>
</button>

<style>
  .thumb {
    display: grid;
    justify-items: center;
    gap: 4px;
    padding: 6px;
    margin: 0 auto;
    border-radius: 4px;
  }
  canvas {
    background: #fff;
    box-shadow: 0 0 0 1px var(--line);
  }
  .thumb.active canvas {
    box-shadow: 0 0 0 2px var(--accent);
  }
  span {
    font-size: 12px;
    color: var(--muted);
  }
  .thumb.active span {
    color: var(--accent);
    font-weight: 600;
  }
</style>
