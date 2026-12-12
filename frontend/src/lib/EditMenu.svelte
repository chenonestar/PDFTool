<script lang="ts">
  // 右键菜单：输入框、编辑框里「剪切 / 复制 / 粘贴 / 全选」；页面上选中了文字时「复制」。
  // Windows 版（WebView2）关掉了浏览器自带的右键菜单，所以自己做一个。
  import { onMount } from "svelte"
  import { copyText, readClipboard } from "./backend"

  let {
    pageText,
    oncopypage,
  }: {
    /** 页面上选中的文字（没有选中时为空） */
    pageText: string
    oncopypage: () => void
  } = $props()

  type Editable = HTMLInputElement | HTMLTextAreaElement | HTMLElement
  let menu: { x: number; y: number; kind: "edit" | "page"; el?: Editable; canCut: boolean; canCopy: boolean; canPaste: boolean } | null = $state(null)

  const TEXT_INPUTS = new Set(["text", "search", "url", "tel", "email", "password", "number", ""])
  function editableOf(t: EventTarget | null): Editable | null {
    if (!(t instanceof HTMLElement)) return null
    if (t instanceof HTMLTextAreaElement) return t
    if (t instanceof HTMLInputElement) return TEXT_INPUTS.has(t.type) ? t : null
    const ce = t.closest<HTMLElement>("[contenteditable]")
    return ce?.isContentEditable ? ce : null
  }
  const isField = (el: Editable): el is HTMLInputElement | HTMLTextAreaElement => el instanceof HTMLInputElement || el instanceof HTMLTextAreaElement
  function selectedText(el: Editable): string {
    if (isField(el)) {
      try {
        return el.value.slice(el.selectionStart ?? 0, el.selectionEnd ?? 0)
      } catch {
        return "" // number 输入框不支持 selectionStart
      }
    }
    const s = window.getSelection()
    return s && s.rangeCount && el.contains(s.anchorNode) ? s.toString() : ""
  }
  const readOnly = (el: Editable) => (isField(el) ? el.readOnly || el.disabled : !el.isContentEditable)

  function place(e: MouseEvent, h: number) {
    return { x: Math.max(4, Math.min(e.clientX, window.innerWidth - 170)), y: Math.max(4, Math.min(e.clientY, window.innerHeight - h)) }
  }

  function oncontextmenu(e: MouseEvent) {
    // 别的地方（缩略图）已经弹了自己的菜单
    if (e.defaultPrevented) return
    const el = editableOf(e.target)
    if (el) {
      e.preventDefault()
      if (document.activeElement !== el) el.focus()
      const has = selectedText(el).length > 0
      const ro = readOnly(el)
      menu = { ...place(e, 150), kind: "edit", el, canCut: has && !ro, canCopy: has, canPaste: !ro }
      return
    }
    if (pageText && (e.target as HTMLElement).closest?.("[data-page]")) {
      e.preventDefault()
      menu = { ...place(e, 50), kind: "page", canCut: false, canCopy: true, canPaste: false }
      return
    }
    menu = null
  }

  function done() {
    const el = menu?.el
    menu = null
    el?.focus()
    return el
  }
  async function cut() {
    const el = done()
    if (!el) return
    const t = selectedText(el)
    if (!document.execCommand("cut")) {
      await copyText(t)
      document.execCommand("delete")
    }
  }
  async function copy() {
    const el = done()
    if (!el) return
    if (!document.execCommand("copy")) await copyText(selectedText(el))
  }
  async function paste() {
    const el = done()
    if (!el) return
    let t = ""
    try {
      t = await readClipboard()
    } catch {
      return
    }
    if (!t) return
    el.focus()
    // 先发一个 paste 事件，让编辑框按自己的规则处理（例如表格单元格里换行变空格）
    const dt = new DataTransfer()
    dt.setData("text/plain", t)
    const ev = new ClipboardEvent("paste", { clipboardData: dt, bubbles: true, cancelable: true })
    if (el.dispatchEvent(ev)) document.execCommand("insertText", false, t)
  }
  function selectAll() {
    const el = done()
    if (!el) return
    if (isField(el)) el.select()
    else document.execCommand("selectAll")
  }
  function copyPage() {
    menu = null
    oncopypage()
  }

  onMount(() => {
    document.addEventListener("contextmenu", oncontextmenu)
    const close = () => (menu = null)
    // 菜单开着时按 Esc 只关菜单，不交给主界面（免得同时退出编辑等）
    const esc = (e: KeyboardEvent) => {
      if (menu && e.key === "Escape") {
        e.stopImmediatePropagation()
        e.preventDefault()
        menu = null
      }
    }
    window.addEventListener("keydown", esc, true)
    window.addEventListener("resize", close)
    window.addEventListener("blur", close)
    return () => {
      document.removeEventListener("contextmenu", oncontextmenu)
      window.removeEventListener("keydown", esc, true)
      window.removeEventListener("resize", close)
      window.removeEventListener("blur", close)
    }
  })
  const keep = (e: MouseEvent) => e.preventDefault() // 点菜单时不让输入框失去焦点和选区
</script>

<svelte:window onwheel={() => (menu = null)} />

{#if menu}
  <!-- svelte-ignore a11y_click_events_have_key_events, a11y_no_static_element_interactions -->
  <div class="backdrop" onmousedown={keep} onclick={() => (menu = null)} oncontextmenu={(e) => (e.preventDefault(), (menu = null))}></div>
  <div class="ctx" style="left:{menu.x}px;top:{menu.y}px" role="menu" data-testid="edit-menu">
    {#if menu.kind === "edit"}
      <button onmousedown={keep} onclick={cut} disabled={!menu.canCut} data-testid="em-cut">剪切<span>Ctrl+X</span></button>
      <button onmousedown={keep} onclick={copy} disabled={!menu.canCopy} data-testid="em-copy">复制<span>Ctrl+C</span></button>
      <button onmousedown={keep} onclick={paste} disabled={!menu.canPaste} data-testid="em-paste">粘贴<span>Ctrl+V</span></button>
      <hr />
      <button onmousedown={keep} onclick={selectAll} data-testid="em-all">全选<span>Ctrl+A</span></button>
    {:else}
      <button onmousedown={keep} onclick={copyPage} data-testid="em-copy-page">复制<span>Ctrl+C</span></button>
    {/if}
  </div>
{/if}

<style>
  .backdrop {
    position: fixed;
    inset: 0;
    z-index: 200;
  }
  .ctx {
    position: fixed;
    z-index: 201;
    display: grid;
    min-width: 150px;
    padding: 4px;
    background: var(--bg, #fff);
    border: 1px solid var(--line);
    border-radius: 6px;
    box-shadow: 0 4px 14px rgb(0 0 0 / 0.18);
  }
  .ctx button {
    display: flex;
    justify-content: space-between;
    gap: 16px;
    text-align: left;
    padding: 5px 8px;
    font-size: 12px;
    border: none;
    background: none;
  }
  .ctx button:not(:disabled):hover {
    background: var(--hover, #eef3fb);
  }
  .ctx button span {
    color: var(--muted);
  }
  .ctx hr {
    border: none;
    border-top: 1px solid var(--line);
    margin: 3px 0;
  }
</style>
