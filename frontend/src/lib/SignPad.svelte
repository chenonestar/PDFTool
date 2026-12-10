<script lang="ts">
  // 新建签名：用鼠标或手写板写，或者导入一张签名图片；保存到签名库（data/signatures）。
  import { onMount } from "svelte"
  import { pickImage } from "./backend"
  import { addToLibrary, cleanImage, decodeImageFile, hasAlpha, stamp } from "./library.svelte"

  interface Props {
    onsaved: (name: string) => void
    onclose: () => void
  }
  let { onsaved, onclose }: Props = $props()

  const W = 560
  const H = 200
  const SCALE = 3 // 画布按 3 倍分辨率保存，放大后也清楚
  const COLORS = [
    { label: "黑", value: "#111111" },
    { label: "蓝", value: "#1a3a8f" },
    { label: "红", value: "#c8161d" },
  ]
  const WIDTHS = [
    { label: "细", value: 2 },
    { label: "中", value: 3.2 },
    { label: "粗", value: 4.8 },
  ]

  type Pt = { x: number; y: number; p: number }
  let strokes: { color: string; width: number; pts: Pt[] }[] = $state([])
  let color = $state(COLORS[0].value)
  let width = $state(WIDTHS[1].value)
  let canvas: HTMLCanvasElement | undefined = $state()
  // 导入的图片
  let imported: ImageBitmap | null = $state(null)
  let importedAlpha = $state(false)
  let removeWhite = $state(true)
  let preview = $state("")
  let busy = $state(false)
  let error = $state("")

  const empty = $derived(imported ? false : strokes.length === 0)

  function draw(g: CanvasRenderingContext2D, k: number) {
    g.lineCap = "round"
    g.lineJoin = "round"
    for (const s of strokes) {
      g.strokeStyle = s.color
      g.fillStyle = s.color
      const pts = s.pts
      if (pts.length === 1) {
        g.beginPath()
        g.arc(pts[0].x * k, pts[0].y * k, (s.width * pts[0].p * k) / 2, 0, Math.PI * 2)
        g.fill()
        continue
      }
      // 相邻两点的中点之间用二次曲线连接，线条圆滑；手写板按压力改粗细
      for (let i = 1; i < pts.length; i++) {
        const a = pts[i - 1]
        const b = pts[i]
        const m0 = i === 1 ? a : { x: (pts[i - 2].x + a.x) / 2, y: (pts[i - 2].y + a.y) / 2 }
        const m1 = { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 }
        g.lineWidth = s.width * ((a.p + b.p) / 2) * k
        g.beginPath()
        g.moveTo(m0.x * k, m0.y * k)
        g.quadraticCurveTo(a.x * k, a.y * k, (i === pts.length - 1 ? b : m1).x * k, (i === pts.length - 1 ? b : m1).y * k)
        g.stroke()
      }
    }
  }

  function redraw() {
    if (!canvas) return
    const g = canvas.getContext("2d")!
    g.clearRect(0, 0, canvas.width, canvas.height)
    draw(g, canvas.width / W)
  }

  onMount(() => {
    if (canvas) {
      const dpr = window.devicePixelRatio || 1
      canvas.width = W * dpr
      canvas.height = H * dpr
    }
    redraw()
  })

  let cur: Pt[] | null = null
  const pt = (e: PointerEvent): Pt => {
    const r = canvas!.getBoundingClientRect()
    // 手写板有压力；鼠标没有（pressure 固定 0.5），按 1 处理
    const p = e.pointerType === "pen" && e.pressure > 0 ? 0.35 + e.pressure * 1.1 : 1
    return { x: ((e.clientX - r.left) / r.width) * W, y: ((e.clientY - r.top) / r.height) * H, p }
  }
  function down(e: PointerEvent) {
    if (e.button !== 0 || imported) return
    canvas!.setPointerCapture(e.pointerId)
    cur = [pt(e)]
    strokes.push({ color, width, pts: cur })
    redraw()
  }
  function move(e: PointerEvent) {
    if (!cur) return
    const events = e.getCoalescedEvents?.() ?? [e]
    for (const ev of events) {
      const p = pt(ev)
      const l = cur[cur.length - 1]
      if (Math.hypot(p.x - l.x, p.y - l.y) >= 0.8) cur.push(p)
    }
    strokes[strokes.length - 1].pts = cur.slice()
    redraw()
  }
  function up() {
    cur = null
  }

  function undo() {
    strokes.pop()
    redraw()
  }
  function clear() {
    strokes = []
    imported = null
    preview = ""
    error = ""
    queueMicrotask(redraw)
  }

  async function importImage() {
    error = ""
    const path = await pickImage()
    if (!path) return
    try {
      const img = await decodeImageFile(path)
      imported = img
      importedAlpha = hasAlpha(img)
      strokes = []
      await updatePreview()
    } catch (e) {
      error = (e as Error).message
    }
  }

  async function updatePreview() {
    if (!imported) return
    if (preview) URL.revokeObjectURL(preview)
    try {
      preview = URL.createObjectURL(await cleanImage(imported, removeWhite && !importedAlpha))
    } catch (e) {
      error = (e as Error).message
      preview = ""
    }
  }

  async function save() {
    if (empty || busy) return
    busy = true
    error = ""
    try {
      let png: Blob
      if (imported) png = await cleanImage(imported, removeWhite && !importedAlpha)
      else {
        const c = document.createElement("canvas")
        c.width = W * SCALE
        c.height = H * SCALE
        draw(c.getContext("2d")!, SCALE)
        png = await cleanImage(c, false, 6)
      }
      const name = await addToLibrary("signatures", `签名-${stamp()}.png`, png)
      onsaved(name)
    } catch (e) {
      error = (e as Error).message
    } finally {
      busy = false
    }
  }

  function keydown(e: KeyboardEvent) {
    e.stopPropagation()
    if (e.key === "Escape") onclose()
    else if (e.key === "z" && (e.ctrlKey || e.metaKey)) undo()
  }
</script>

<svelte:window onkeydown={keydown} />

<div class="bg">
  <div class="dlg" role="dialog" aria-modal="true" aria-labelledby="sp-title" tabindex="-1" data-testid="sign-pad">
    <h3 id="sp-title">新建签名</h3>
    <p class="tip">在下面的框里用鼠标或手写板写上签名；也可以导入一张签名图片（白色背景会自动去掉）。保存后放在签名库里，以后可以直接用。</p>
    <div class="pad" class:hidden={!!imported}>
      <canvas
        bind:this={canvas}
        style="width:{W}px;height:{H}px"
        onpointerdown={down}
        onpointermove={move}
        onpointerup={up}
        onpointercancel={up}
        data-testid="sign-canvas"
      ></canvas>
      {#if !strokes.length}<span class="ph">在这里签名</span>{/if}
      <span class="base"></span>
    </div>
    {#if imported}
      <div class="pad img" style="width:{W}px;height:{H}px">
        {#if preview}<img src={preview} alt="导入的签名" data-testid="sign-preview" />{/if}
      </div>
    {/if}
    <div class="row">
      {#if !imported}
        <span class="group" role="group" aria-label="颜色">
          {#each COLORS as c (c.value)}
            <button class="sw" class:on={color === c.value} style="background:{c.value}" title={c.label} aria-label={"颜色 " + c.label} onclick={() => (color = c.value)} data-testid="sign-color"></button>
          {/each}
        </span>
        <span class="group seg" role="group" aria-label="粗细">
          {#each WIDTHS as w (w.value)}
            <button class:on={width === w.value} onclick={() => (width = w.value)}>{w.label}</button>
          {/each}
        </span>
        <button onclick={undo} disabled={!strokes.length} title="撤销一笔（Ctrl+Z）" data-testid="sign-undo">撤销一笔</button>
      {:else}
        <label class="chk" title={importedAlpha ? "图片本身是透明背景" : ""}>
          <input type="checkbox" bind:checked={removeWhite} disabled={importedAlpha} onchange={updatePreview} data-testid="sign-white" />去掉白色背景{importedAlpha ? "（图片已是透明背景）" : ""}
        </label>
      {/if}
      <button onclick={clear} disabled={empty} data-testid="sign-clear">{imported ? "改为手写" : "清空"}</button>
      <button onclick={importImage} data-testid="sign-import">导入图片…</button>
    </div>
    {#if error}<p class="err">{error}</p>{/if}
    <div class="row end">
      <button class="ghost" onclick={onclose} data-testid="sign-cancel">取消</button>
      <button class="primary" onclick={save} disabled={empty || busy} data-testid="sign-save">保存到签名库</button>
    </div>
  </div>
</div>

<style>
  .bg {
    position: fixed;
    inset: 0;
    background: rgba(0, 0, 0, 0.3);
    display: grid;
    place-items: center;
    z-index: 100;
  }
  .dlg {
    background: var(--bg);
    padding: 18px 22px;
    border-radius: 8px;
    box-shadow: 0 10px 30px rgba(0, 0, 0, 0.25);
    max-width: calc(100vw - 32px);
    outline: none;
  }
  h3 {
    margin: 0 0 8px;
    font-size: 15px;
  }
  .tip {
    margin: 0 0 12px;
    font-size: 12px;
    color: var(--muted);
    max-width: 560px;
    line-height: 1.6;
  }
  .pad {
    position: relative;
    border: 1px solid var(--line);
    border-radius: 6px;
    background: #fff;
    width: max-content;
  }
  .pad.hidden {
    display: none;
  }
  .pad canvas {
    display: block;
    touch-action: none;
    cursor: crosshair;
    position: relative;
    z-index: 1;
  }
  .pad.img {
    display: grid;
    place-items: center;
    background: repeating-conic-gradient(#f2f2f2 0 25%, #fff 0 50%) 0 0 / 16px 16px;
  }
  .pad.img {
    overflow: hidden;
  }
  .pad.img img {
    width: 95%;
    height: 95%;
    object-fit: contain;
  }
  .ph {
    position: absolute;
    left: 50%;
    top: 42%;
    transform: translate(-50%, -50%);
    color: #c4c4c4;
    font-size: 22px;
    pointer-events: none;
  }
  .base {
    position: absolute;
    left: 40px;
    right: 40px;
    bottom: 48px;
    border-bottom: 1px dashed #d6d6d6;
    pointer-events: none;
  }
  .row {
    display: flex;
    align-items: center;
    gap: 8px;
    margin-top: 12px;
    font-size: 13px;
    flex-wrap: wrap;
  }
  .row.end {
    justify-content: flex-end;
  }
  .group {
    display: inline-flex;
    align-items: center;
    gap: 4px;
  }
  .seg {
    border: 1px solid var(--line);
    border-radius: 5px;
    overflow: hidden;
    gap: 0;
  }
  .seg button {
    border: 0;
    border-radius: 0;
    padding: 3px 10px;
  }
  .seg button + button {
    border-left: 1px solid var(--line);
  }
  .seg button.on {
    background: rgba(31, 111, 235, 0.1);
    color: var(--accent);
  }
  .sw {
    width: 20px;
    height: 20px;
    padding: 0;
    border-radius: 50%;
    border: 1px solid rgb(0 0 0 / 0.2);
  }
  .sw.on {
    box-shadow:
      0 0 0 2px var(--bg),
      0 0 0 3.5px var(--accent);
  }
  .chk {
    display: inline-flex;
    align-items: center;
    gap: 4px;
  }
  .err {
    color: var(--danger, #d33);
    font-size: 12px;
    margin: 8px 0 0;
  }
</style>
