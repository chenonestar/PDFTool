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
    selected?: boolean
    drop?: "before" | "after" | null // 拖动排序时的插入位置提示
    root: HTMLElement | null
    onclick: (e: MouseEvent) => void
    [k: string]: unknown // 其余属性（拖动、右键菜单等）直接加到按钮上
  }
  let { engine, docId, index, bounds, version, active, selected = false, drop = null, root, onclick, ...rest }: Props = $props()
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
    // 离得远了就释放图像（几千页的文件缩略图一路翻下去也有几百 MB）
    const far = new IntersectionObserver(
      (es) => {
        if (es[0].isIntersecting || !key || !canvas) return
        key = ""
        canvas.width = 0
        canvas.height = 0
      },
      { root, rootMargin: "4000px 0px" },
    )
    far.observe(el)
    return () => {
      io.disconnect()
      far.disconnect()
    }
  })

  $effect(() => {
    const k = `${version}`
    if (!visible || k === key) return
    key = k
    engine.render(docId, index, scale * (window.devicePixelRatio || 1)).then((r) => {
      if (key !== k || !canvas) return
      canvas.width = r.width
      canvas.height = r.height
      canvas.getContext("2d")!.putImageData(new ImageData(r.data as Uint8ClampedArray<ArrayBuffer>, r.width, r.height), 0, 0)
    }, () => {})
  })
</script>

<button class="thumb" class:active class:selected class:drop-before={drop === "before"} class:drop-after={drop === "after"} bind:this={el} {onclick} {...rest} data-thumb={index} title="第 {index + 1} 页">
  <canvas bind:this={canvas} style="width:{WIDTH}px;height:{height}px"></canvas>
  <span>{index + 1}</span>
</button>

<style>
  .thumb {
    position: relative;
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
  .thumb.selected {
    background: color-mix(in srgb, var(--accent) 14%, transparent);
  }
  .thumb.drop-before::before,
  .thumb.drop-after::after {
    content: "";
    position: absolute;
    left: 8px;
    right: 8px;
    height: 3px;
    border-radius: 2px;
    background: var(--accent);
  }
  .thumb.drop-before::before {
    top: -2px;
  }
  .thumb.drop-after::after {
    bottom: -2px;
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
