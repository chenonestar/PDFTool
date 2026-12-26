<script lang="ts">
  import { onMount, tick } from "svelte"
  import {
    addRecent,
    confirmQuit,
    copyText,
    OFFICE_EXT,
    getSettings,
    inWails,
    ocrStatus,
    type OcrStatus,
    onEvent,
    openURL,
    onFileDrop,
    pickImage,
    pickImages,
    pickImageSavePath,
    pickPDF,
    pickPDFSavePath,
    pickPDFs,
    pickSavePath,
    readFile,
    libFile,
    fileName,
    recentFiles,
    removeRecent,
    saveFile,
    saveSettings,
    setDirty,
    setTitle,
    startupFiles,
    type Settings, pickJSON, pickJSONSavePath, reportReady } from "./lib/backend"
  import { createEngine, EngineGone } from "./lib/engine"
  import { browserPrint, parseRange } from "./lib/print"
  import SearchBar from "./lib/SearchBar.svelte"
  import Sidebar from "./lib/Sidebar.svelte"
  import TabBar from "./lib/TabBar.svelte"
  import AnnotBar from "./lib/AnnotBar.svelte"
  import FormBar from "./lib/FormBar.svelte"
  import type { FieldProps, FieldView, FormData } from "./engine/forms.ts"
  import { annotForm, ensureAnnotFont, rememberAnnot, rgbOf, styleOf, type AnnotEdit, type AnnotOps, type AnnotSub } from "./lib/annot.svelte"
  import SignPad from "./lib/SignPad.svelte"
  import About from "./lib/About.svelte"
  import Help from "./lib/Help.svelte"
  import EditMenu from "./lib/EditMenu.svelte"
  import { addToLibrary, cleanImage, decodeImageFile, hasAlpha, today } from "./lib/library.svelte"
  import type { AnnotEntry, AnnotStyle, AnnotView } from "./engine/annots.ts"
  import type { AnnotListOps } from "./lib/AnnotList.svelte"
  import type { TextBoxSpec } from "./engine/textbox.ts"
  import Toolbox from "./lib/Toolbox.svelte"
  import StampForm from "./lib/StampForm.svelte"
  import StampPreview from "./lib/StampPreview.svelte"
  import { hfForm, hfPages, hfSpec, rememberForms, wmForm, wmImage, wmSpec } from "./lib/stamp.svelte"
  import type { EditTarget, FieldAddKind, Fit, FontChoice, FormEditOps, FormOps, ImageOps, NewBlock, PageOps, Rect4, RichChar, Selection, Tab, Tool } from "./lib/types"
  import type { LinkView } from "./engine/links.ts"
  import Viewer from "./lib/Viewer.svelte"

  const engine = createEngine((docId) => {
    if (docId === null) return void toolbox?.crashed()
    const t = tabs.find((x) => x.docId === docId)
    if (!t) return
    t.crashed = { lost: t.hist.dirty }
    t.hist = { canUndo: false, canRedo: false, dirty: false } // 已经存不了，关闭时不再问
    if (t === tab) editing = selection = null
    say("", `处理「${t.name}」时引擎出错，这个文件已停止；其他文件不受影响`)
  })

  let settings: Settings = $state({ backupDays: 30, defaultZoom: "fit-width", editMode: false, sidebar: true, zoomStep: 0.25 })
  let tabs: Tab[] = $state([])
  let activeKey = $state(-1)
  let nextKey = 1
  const tab = $derived(tabs.find((t) => t.key === activeKey) ?? null)

  let tool: Tool = $state("select")
  let fonts: FontChoice[] = $state([])
  // 新增文字默认用宋体（没有时用第一个中文字体）
  const defaultFace = $derived(
    (fonts.find((f) => /^(宋体|SimSun)$/i.test(f.name) || /^SimSun$/i.test(f.family)) ?? fonts.find((f) => f.cjk) ?? fonts[0])?.id ?? "",
  )
  let showSidebar = $state(true)
  let editing: EditTarget | null = $state(null)
  let selection: Selection | null = $state(null)
  let busy = $state(false)
  let status = $state("")
  let warn = $state("")
  let statusSeq = $state(0) // 每次更新状态栏都 +1，方便自动化测试等待
  let recent: string[] = $state([])
  let recentOpen = $state(false)
  let viewOpen = $state(false)
  let searchOpen = $state(false)
  let viewer: Viewer | null = $state(null)
  let searchBar: SearchBar | null = $state(null)

  // 对话框
  let pw: { resolve: (v: string | null) => void; error: string; name: string; owner: boolean } | null = $state(null)
  let pwValue = $state("")
  let fitAsk: { rich: RichChar[]; lines: number; oldLines: number; extraLines: number; compressScale: number | null } | null = $state(null)
  let closeAsk: { tabs: Tab[]; quit: boolean } | null = $state(null)
  /** 带数字签名的文件保存前的选择：reason 非空表示保不住签名（只能继续或取消），否则是「另存为」选保存方式 */
  let saveSigAsk: { name: string; count: number; reason: string; resolve: (v: "incremental" | "full" | null) => void } | null = $state(null)
  function askSaveSignature(name: string, count: number, reason: string): Promise<"incremental" | "full" | null> {
    return new Promise((resolve) => (saveSigAsk = { name, count, reason, resolve }))
  }
  function resolveSaveSig(v: "incremental" | "full" | null) {
    saveSigAsk?.resolve(v)
    saveSigAsk = null
  }
  let settingsOpen = $state(false)
  // 工具箱：打开过一次后一直挂载（隐藏时文件列表和选项都保留）
  let toolboxOpen = $state(false)
  let toolboxUsed = $state(false)
  let toolbox: Toolbox | null = $state(null)
  function openToolbox() {
    toolboxOpen = toolboxUsed = true
    editing = null
    selection = null
  }
  let settingsDraft: Settings | null = $state(null)

  const baseName = (p: string) => p.split(/[\\/]/).pop() || p
  const anyDirty = $derived(tabs.some((t) => t.hist.dirty))

  $effect(() => {
    setTitle(tab ? `${tab.hist.dirty ? "● " : ""}${tab.name} - PDFTool` : "PDFTool")
  })
  $effect(() => setDirty(anyDirty))

  function say(msg: string, warning = "") {
    status = msg
    warn = warning
    statusSeq++
  }

  /** owner：问的是权限密码（移除限制、重新加密时） */
  function askPassword(name: string, error = "", owner = false): Promise<string | null> {
    pwValue = ""
    return new Promise((resolve) => (pw = { resolve, error, name, owner }))
  }

  // ---------- 打开 / 关闭 ----------

  function initialZoom(): { zoom: number; fit: Fit } {
    const z = settings.defaultZoom
    if (z === "fit-width") return { zoom: 1, fit: "width" }
    if (z === "fit-page") return { zoom: 1, fit: "page" }
    return { zoom: Number(z) || 1.25, fit: null }
  }

  async function openPaths(paths?: string[]) {
    paths = paths ?? (await pickPDFs())
    for (const p of paths) await openPath(p)
  }

  async function openPath(path: string) {
    const existing = tabs.find((t) => t.path && t.path.toLowerCase() === path.toLowerCase())
    if (existing) {
      activate(existing.key)
      return
    }
    try {
      busy = true
      say("正在打开…")
      const bytes = await readFile(path)
      if (!bytes.byteLength) throw new Error("文件是空的（0 字节），可能没有下载或复制完整")
      if (await openBytes(bytes, baseName(path), path)) recent = await addRecent(path)
    } catch (e) {
      say("", `打不开「${baseName(path)}」：${(e as Error).message}`)
    } finally {
      busy = false
    }
  }

  /** 正在打开的文件（超过 1.5 秒才显示进度框，可以取消） */
  let opening: { name: string; docId: number | null; cancelled: boolean } | null = $state(null)
  let openingSlow = $state(false)
  function cancelOpening() {
    if (!opening) return
    opening.cancelled = true
    engine.stop(opening.docId)
  }

  async function openBytes(bytes: ArrayBuffer, name: string, path: string): Promise<boolean> {
    opening = { name, docId: null, cancelled: false }
    const op = opening
    const timer = setTimeout(() => (openingSlow = true), 1500)
    try {
      return await openInTab(bytes, name, path, op)
    } catch (e) {
      if (op.cancelled) {
        say("已取消打开")
        return false
      }
      if (op.docId !== null) await engine.close(op.docId)
      throw e
    } finally {
      clearTimeout(timer)
      openingSlow = false
      opening = null
    }
  }

  async function openInTab(bytes: ArrayBuffer, name: string, path: string, op: { docId: number | null }): Promise<boolean> {
    const t0 = performance.now()
    const r = await engine.open(bytes)
    const { id, needsPassword } = r
    let mended = r.note
    op.docId = id
    if (needsPassword) {
      let err = ""
      for (;;) {
        const p = await askPassword(name, err)
        if (p === null) {
          await engine.close(id)
          say("已取消打开")
          return false
        }
        const ok = await engine.authenticate(id, p)
        if (ok) {
          mended = ok.note
          break
        }
        err = "密码不正确，请重试"
      }
    }
    const info = await engine.info(id)
    const sig = await engine.signatureInfo(id)
    const t: Tab = {
      key: nextKey++,
      docId: id,
      path,
      name,
      bounds: info.bounds,
      versions: info.bounds.map(() => 0),
      hist: { canUndo: info.canUndo, canRedo: info.canRedo, dirty: info.dirty },
      ...initialZoom(),
      rotate: 0,
      single: false,
      page: 0,
      scrollTop: 0,
      scrollLeft: 0,
      outline: null,
      search: null,
      marks: info.bounds.map(() => []),
      back: [],
      signatures: sig.signatures,
    }
    tabs.push(t)
    activate(t.key)
    const sigNote = sig.signatures ? `；文件里有 ${sig.signatures} 个数字签名，${sig.rewrite ? "但这个文件有损坏，保存时只能整个重写，签名会失效" : "保存时会保留（修改追加在文件末尾）"}` : ""
    say(`已打开「${name}」，共 ${info.pages} 页（${Math.round(performance.now() - t0)} ms）${sigNote}`, mended)
    return true
  }

  function activate(key: number) {
    toolboxOpen = false
    if (key === activeKey) return
    editing = null
    cropDraft = null
    selection = null
    fitAsk = null
    activeKey = key
  }

  async function closeTab(key: number) {
    const t = tabs.find((x) => x.key === key)
    if (!t) return
    if (t.hist.dirty) {
      closeAsk = { tabs: [t], quit: false }
      return
    }
    await dropTab(t)
  }

  async function dropTab(t: Tab) {
    const i = tabs.indexOf(t)
    if (i < 0) return
    tabs.splice(i, 1)
    if (activeKey === t.key) {
      editing = null
      selection = null
      activeKey = tabs[Math.min(i, tabs.length - 1)]?.key ?? -1
    }
    await engine.close(t.docId)
  }

  /** 关闭确认框：save=true 先保存再关闭 */
  async function resolveClose(save: boolean) {
    if (!closeAsk) return
    const { tabs: list, quit } = closeAsk
    closeAsk = null
    if (save) {
      for (const t of list) {
        if (!(await saveTab(t))) return // 保存失败或取消另存为：停止关闭
      }
    }
    if (quit) confirmQuit()
    else for (const t of list) await dropTab(t)
  }

  function moveTab(from: number, to: number) {
    const [t] = tabs.splice(from, 1)
    tabs.splice(to, 0, t)
  }

  // ---------- 保存 ----------

  async function saveTab(t: Tab, as = false): Promise<boolean> {
    // 带数字签名的文件：默认增量保存（签名保持有效）；保不住签名时先问；另存为时可以选择重新整理文件
    let mode: "full" | "incremental" = "full"
    if (t.signatures) {
      const sig = await engine.signatureInfo(t.docId)
      if (sig.signatures) {
        const pick = sig.rewrite || as ? await askSaveSignature(t.name, sig.signatures, sig.rewrite) : "incremental"
        if (!pick) return false
        mode = pick
      }
    }
    let path = t.path
    if (as || !path) {
      const p = await pickSavePath(t.name)
      if (!p) return false
      path = p
    }
    busy = true
    try {
      const t0 = performance.now()
      const r = await engine.save(t.docId, mode)
      const res = await saveFile(path, r.bytes)
      t.hist = { canUndo: r.canUndo, canRedo: r.canRedo, dirty: r.dirty }
      t.path = path
      t.name = baseName(path)
      const sigNote = !t.signatures ? "" : mode === "incremental" ? "数字签名已保留；" : "数字签名已失效；"
      if (mode === "full") t.signatures = 0
      say(`已保存「${t.name}」（${Math.round(performance.now() - t0)} ms，${(r.bytes.length / 1024).toFixed(0)} KB；${sigNote}保存前的修改不能再撤销）${res.backup ? "，原文件已备份到 " + res.backup : ""}`)
      if (r.dropped) warn = "文件里有读不出来的损坏内容，保存时已去掉，请核对"
      addRecent(path).then((l) => (recent = l))
      return true
    } catch (e) {
      say("", (e as Error).message)
      return false
    } finally {
      busy = false
    }
  }

  // ---------- 编辑 ----------

  function bump(t: Tab, page?: number) {
    t.versions = t.versions.map((v, i) => (page === undefined || i === page ? v + 1 : v))
  }

  async function applyEdit(rich: RichChar[], mode: "check" | "compress" | "force" = "check") {
    const t = tab
    if (!t || !editing) return
    const target = editing
    fitAsk = null
    busy = true
    try {
      const t0 = performance.now()
      const r = target.para
        ? await engine.edit(t.docId, target.page, target.para.id, rich, mode)
        : await engine.addText(t.docId, target.page, target.box!, rich)
      if (!r.report.applied) {
        fitAsk = { rich, lines: r.report.lines, oldLines: target.para?.lines ?? 0, extraLines: r.report.extraLines, compressScale: r.report.compressScale }
        return
      }
      t.hist = { canUndo: r.canUndo, canRedo: r.canRedo, dirty: r.dirty }
      editing = null
      t.search = null // 内容变了，搜索结果作废
      bump(t, target.page)
      const notes: string[] = []
      const rep = r.report
      if (rep.overflow) notes.push(target.para ? `本页下方空间不够，文字与下方内容重叠` : `新加的文字超出了页面底部`)
      if (rep.compressed < 1) notes.push(`本段字号和行距已缩小到 ${Math.round(rep.compressed * 100)}%`)
      if (rep.shrink < 1) notes.push(`单元格放不下，字号已缩小到 ${Math.round(rep.shrink * 100)}%`)
      if (rep.missingChars) notes.push(`系统字体中找不到「${rep.missingChars}」，已省略`)
      const fb = rep.fonts.filter((f) => f.fallbackChars).map((f) => `「${f.fallbackChars}」`)
      if (fb.length) notes.push(`原字体缺字 ${fb.join("")}，已用其他字体补上`)
      const sub = rep.fonts.filter((f) => f.substituted).map((f) => `${f.style.font} → ${f.face}`)
      if (sub.length) notes.push(`字体已替换：${sub.join("，")}`)
      const moved = rep.moved ? `，下方 ${rep.moved} 段内容已${rep.movedBy > 0 ? "下移" : "上移"}` : ""
      say(`${target.para ? (rich.length ? "已修改" : "已删除这段") : "已添加文字"}（${Math.round(performance.now() - t0)} ms${moved}）${rep.fonts.length ? "，字体：" : ""}${[...new Set(rep.fonts.map((f) => f.face))].join("、")}`, notes.join("；"))
    } catch (e) {
      say("", "修改失败：" + (e as Error).message)
    } finally {
      busy = false
    }
  }

  function addAt(page: number, box: NewBlock) {
    if (!tab) return
    selection = null
    editing = { page, para: null, box, style: { font: "", size: 12, color: [0, 0, 0], bold: false, italic: false, serif: true }, styles: [] }
  }

  // ---------- 图片编辑 ----------

  let imageSel: { page: number; id: number; signed: boolean } | null = $state(null)
  // 对电子签章（已签名的签名域）做修改前的确认
  let sigAsk: { label: string; go: () => void } | null = $state(null)
  function guardSigned(label: string, go: () => void) {
    if (imageSel?.signed) sigAsk = { label, go }
    else go()
  }

  async function imageAction(
    label: string,
    page: number,
    run: (t: Tab) => Promise<{ canUndo: boolean; canRedo: boolean; dirty: boolean; flattened?: boolean } | null>,
  ) {
    const t = tab
    if (!t || busy) return
    busy = true
    try {
      const h = await run(t)
      if (h) {
        t.hist = { canUndo: h.canUndo, canRedo: h.canRedo, dirty: h.dirty }
        t.search = null
        imageSel = null
        bump(t, page)
        say(label, h.flattened ? "这个批注本身移动不了，已把它连同外观画进页面内容（不再是批注）" : "")
      }
    } catch (e) {
      say("", (e as Error).message)
    } finally {
      busy = false
    }
  }

  const imageOps: ImageOps = {
    get selected() {
      return imageSel
    },
    get busy() {
      return busy
    },
    select(page, id, info) {
      imageSel = id === null ? null : { page, id, signed: !!info?.signed }
    },
    move(page, id, to: Rect4) {
      guardSigned("移动或缩放", () => imageAction("已移动图片", page, (t) => engine.moveImage(t.docId, page, id, to)))
    },
    remove(page, id) {
      guardSigned("删除", () => imageAction("已删除图片", page, (t) => engine.deleteImage(t.docId, page, id)))
    },
    replace(page, id) {
      guardSigned("替换", () => imageAction("已替换图片", page, async (t) => {
        const p = await pickImage()
        if (!p) return null
        const bytes = await readFile(p)
        return engine.replaceImage(t.docId, page, id, bytes)
      }))
    },
    async exportImage(page, id) {
      const t = tab
      if (!t) return
      try {
        const p = await pickImageSavePath(`${t.name.replace(/\.pdf$/i, "")}-第${page + 1}页-图片${id + 1}.png`)
        if (!p) return
        const r = await engine.exportImage(t.docId, page, id)
        await saveFile(p, r.bytes)
        say(`已导出图片到 ${p}`)
      } catch (e) {
        say("", "导出失败：" + (e as Error).message)
      }
    },
  }

  // ---------- 表单 ----------

  let formTotal = $state(0) // 当前文档的表单域个数
  let formHighlight = $state(true)
  try {
    formHighlight = localStorage.getItem("pdftool.formHighlight") !== "0"
  } catch {
    // 读不到设置时用默认值
  }
  $effect(() => {
    try {
      localStorage.setItem("pdftool.formHighlight", formHighlight ? "1" : "0")
    } catch {
      // 存不了也不影响使用
    }
  })
  $effect(() => {
    const t = tab
    if (!t) return
    const key = t.versions.reduce((a, b) => a + b, 0) // 表单域可能增删（页面变化时重新数）
    void key
    engine
      .formCounts(t.docId)
      .then((c) => {
        if (tab === t) formTotal = c.reduce((a, b) => a + b, 0)
      })
      .catch(() => (formTotal = 0))
  })

  async function formAction(page: number, run: (t: Tab) => Promise<{ canUndo: boolean; canRedo: boolean; dirty: boolean }>) {
    const t = tab
    if (!t || busy) return
    busy = true
    try {
      const h = await run(t)
      t.hist = { canUndo: h.canUndo, canRedo: h.canRedo, dirty: h.dirty }
      bump(t, page)
      say("已填写表单")
    } catch (e) {
      say("", (e as Error).message)
    } finally {
      busy = false
    }
  }

  const formOps: FormOps = {
    get busy() {
      return busy
    },
    get highlight() {
      return formHighlight
    },
    setValue: (page, id, value) => formAction(page, (t) => engine.setFieldValue(t.docId, page, id, value)),
    toggle: (page, id) => formAction(page, (t) => engine.toggleField(t.docId, page, id)),
  }

  // ---------- 编辑表单（「表单」工具） ----------

  let formSel: (FieldView & { page: number }) | null = $state(null)
  let formAdding: FieldAddKind | null = $state(null)
  let formFlattenAsk: { scope: "page" | "all" } | null = $state(null)

  /** 执行表单编辑操作；成功后重新读取选中的表单域 */
  async function formEditAction(label: string, page: number, run: (t: Tab) => Promise<{ canUndo: boolean; canRedo: boolean; dirty: boolean; field?: number | FieldView } | null>, all = false) {
    const t = tab
    if (!t || busy) return
    busy = true
    try {
      const h = await run(t)
      if (!h) return
      t.hist = { canUndo: h.canUndo, canRedo: h.canRedo, dirty: h.dirty }
      bump(t, all ? undefined : page)
      const want = typeof h.field === "number" ? h.field : h.field ? h.field.id : formSel?.page === page ? formSel.id : null
      if (want !== null && !all) {
        const v = (await engine.fields(t.docId, page)).find((f) => f.id === want)
        formSel = v ? { ...v, page } : null
      } else if (all) formSel = null
      say(label)
    } catch (e) {
      say("", (e as Error).message)
    } finally {
      busy = false
    }
  }

  const formEditOps: FormEditOps = {
    get busy() {
      return busy
    },
    get adding() {
      return formAdding
    },
    get selected() {
      return formSel ? { page: formSel.page, id: formSel.id } : null
    },
    select(page, view) {
      formSel = view ? { ...view, page } : null
    },
    add(page, kind, rect) {
      const props: FieldProps = {}
      if (kind === "multiline") props.multiline = true
      // 选中的是单选按钮时，新加的单选按钮放进同一组
      if (kind === "radio" && formSel?.kind === "radio") props.name = formSel.name
      const k = kind === "multiline" ? "text" : kind
      const label = { text: "文本框", multiline: "多行文本框", checkbox: "复选框", radio: "单选按钮", combo: "下拉框", list: "列表框" }[kind]
      if (k === "combo" || k === "list") props.options = ["选项1", "选项2", "选项3"]
      formEditAction("已添加" + label, page, (t) => engine.addField(t.docId, page, k, rect, props))
    },
    move(page, id, rect) {
      formEditAction("已移动表单域", page, (t) => engine.moveField(t.docId, page, id, rect))
    },
    remove(page, id) {
      formSel = null
      formEditAction("已删除表单域", page, (t) => engine.deleteField(t.docId, page, id))
    },
  }

  function setFieldProps(p: FieldProps) {
    const sel = formSel
    if (!sel) return
    formEditAction("已修改表单域", sel.page, (t) => engine.setFieldProps(t.docId, sel.page, sel.id, p))
  }

  async function exportFormData() {
    const t = tab
    if (!t) return
    try {
      const fields = await engine.exportForm(t.docId)
      const base = t.name.replace(/\.pdf$/i, "")
      const p = await pickJSONSavePath("导出表单数据", `${base}-表单数据.json`)
      if (!p) return
      const json = JSON.stringify({ 说明: "PDFTool 表单数据", 文件: t.name, 导出时间: new Date().toLocaleString("zh-CN"), fields }, null, 2)
      await saveFile(p, new TextEncoder().encode(json))
      say(`已导出 ${Object.keys(fields).length} 个表单域的数据到 ${fileName(p)}`)
    } catch (e) {
      say("", "导出失败：" + (e as Error).message)
    }
  }

  async function importFormData() {
    const t = tab
    if (!t || busy) return
    const p = await pickJSON("导入表单数据")
    if (!p) return
    let data: FormData
    try {
      const obj = JSON.parse(new TextDecoder().decode(await readFile(p)))
      // 支持本程序导出的格式（数据在 fields 里），也支持直接是“名称: 值”的对象
      data = obj && typeof obj === "object" && obj.fields && typeof obj.fields === "object" ? obj.fields : obj
      if (!data || typeof data !== "object" || Array.isArray(data)) throw new Error("格式不对")
    } catch (e) {
      say("", "读取 JSON 失败：" + (e as Error).message)
      return
    }
    let msg = ""
    await formEditAction(
      "",
      0,
      async (t) => {
        const r = await engine.importForm(t.docId, data)
        msg = `已导入 ${r.done} 个表单域的数据` + (r.unknown.length ? `；文档里没有：${r.unknown.slice(0, 5).join("、")}${r.unknown.length > 5 ? " 等" : ""}` : "") + (r.skipped.length ? `；没填（只读或值不对）：${r.skipped.slice(0, 5).join("、")}` : "")
        return r
      },
      true,
    )
    if (msg) say(msg)
  }

  function resetFormData() {
    formEditAction("已重置表单（回到默认值）", 0, (t) => engine.resetForm(t.docId), true)
  }

  async function doFlattenForm() {
    const ask = formFlattenAsk
    const t = tab
    if (!ask || !t) return
    formFlattenAsk = null
    const pages = ask.scope === "all" ? t.bounds.map((_, i) => i) : [t.page]
    let msg = ""
    await formEditAction(
      "",
      0,
      async (t) => {
        const r = await engine.flattenForm(t.docId, pages)
        msg = `已固化 ${r.done} 个表单域${r.skipped ? `（${r.skipped} 个没有外观，已删除）` : ""}`
        return r
      },
      true,
    )
    if (msg) say(msg)
  }

  // ---------- 批注 ----------

  let annotSel: (AnnotView & { page: number }) | null = $state(null)
  let annotEdit: AnnotEdit | null = $state(null)

  /** 执行批注操作；成功后重新读取选中批注的最新属性（外框、颜色、文本框样式等） */
  async function annotAction(
    label: string,
    page: number,
    run: (t: Tab) => Promise<{ canUndo: boolean; canRedo: boolean; dirty: boolean; annot?: number } | null>,
    selectNew = false,
  ) {
    const t = tab
    if (!t || busy) return
    busy = true
    try {
      const h = await run(t)
      if (h) {
        t.hist = { canUndo: h.canUndo, canRedo: h.canRedo, dirty: h.dirty }
        bump(t, page)
        const want = selectNew && h.annot !== undefined ? h.annot : annotSel?.page === page ? annotSel.id : null
        if (want !== null) {
          const v = (await engine.annots(t.docId, page)).find((a) => a.id === want)
          annotSel = v ? { ...v, page } : null
        }
        say(label)
      }
    } catch (e) {
      say("", (e as Error).message)
    } finally {
      busy = false
    }
  }

  const annotOps: AnnotOps = {
    get selected() {
      return annotSel
    },
    get busy() {
      return busy
    },
    get editing() {
      return annotEdit
    },
    select(page, view) {
      annotSel = view ? { ...view, page } : null
    },
    addMarkup(page, kind, rects) {
      annotSel = null
      annotAction("已添加" + ({ highlight: "高亮", underline: "下划线", strike: "删除线", squiggly: "波浪线" } as const)[kind], page, (t) =>
        engine.addMarkup(t.docId, page, kind, rects, styleOf(kind)),
      )
    },
    addShape(page, kind, geom) {
      annotSel = null
      annotAction("已添加" + ({ square: "矩形", circle: "椭圆", line: "直线", arrow: "箭头", ink: "画笔" } as const)[kind], page, (t) =>
        engine.addShape(t.docId, page, kind, geom, styleOf(kind)),
      )
    },
    move(page, id, to) {
      annotAction("已移动批注", page, (t) => engine.moveAnnot(t.docId, page, id, to))
    },
    place(page, kind, p) {
      annotSel = null
      const op = annotForm.styles[kind].opacity / 100
      if (kind === "image") {
        annotAction(
          "已插入图片",
          page,
          async (t) => {
            const path = await pickImage()
            if (!path) return null
            return engine.addPicture(t.docId, page, "image", p, await readFile(path), op)
          },
          true,
        )
      } else if (kind === "signature") {
        const name = annotForm.pick.signature
        if (!name) {
          signPad = true
          return say("", "签名库还是空的，先新建一个签名")
        }
        annotAction("已添加签名", page, async (t) => engine.addPicture(t.docId, page, "signature", p, await libFile("signatures", name), op, "", name), true)
      } else {
        const s = annotForm.pick.stamp
        if ("text" in s) {
          const spec = { text: s.text, sub: annotForm.pick.date ? today() : "", color: rgbOf(annotForm.styles.stamp.color), fontId: stampFont() }
          annotAction("已添加图章", page, (t) => engine.addStamp(t.docId, page, p, spec, op), true)
        } else {
          const name = s.image
          annotAction("已添加图章", page, async (t) => engine.addPicture(t.docId, page, "stamp", p, await libFile("stamps", name), op, "", name), true)
        }
      }
    },
    notice(msg) {
      say("", msg)
    },
    edit(e) {
      annotEdit = e
    },
    commit(text) {
      const e = annotEdit
      annotEdit = null
      if (!e) return
      const page = e.page
      if (e.id !== null) {
        const id = e.id
        if (text === e.text) return
        if (e.kind === "textbox" && !text.trim()) return deleteAnnotById(page, id, "已删除文本框")
        annotAction(e.kind === "textbox" ? "已修改文本框" : e.kind === "note" ? "已修改便签" : "已修改备注", page, (t) => engine.setAnnotContents(t.docId, page, id, text))
        return
      }
      if (!text.trim()) return
      if (e.kind === "textbox" && e.rect && e.spec) {
        const rect = e.rect
        const spec = e.spec
        annotAction("已添加文本框", page, (t) => engine.addTextBox(t.docId, page, rect, text, spec), true)
      } else if (e.kind === "note" && e.at) {
        const at = e.at
        annotAction("已添加便签", page, (t) => engine.addNote(t.docId, page, at, text, styleOf("note")), true)
      }
    },
    cancel() {
      annotEdit = null
    },
    fontFamily(id) {
      return fonts.find((f) => f.id === id)?.family ?? ""
    },
  }

  $effect(() => ensureAnnotFont(fonts))

  /** 文字图章的字体：黑体（笔画粗，像印章），没有就用文本框的字体 */
  function stampFont() {
    const f = fonts.find((x) => /^(黑体|SimHei)$/i.test(x.name) || /^SimHei$/i.test(x.family))
    return f?.id ?? annotForm.styles.textbox.fontId ?? ""
  }

  // ---------- 批注列表、固化 ----------

  /** 在列表里点了一个批注：切到批注工具，跳到那里并选中 */
  function focusAnnot(a: AnnotEntry) {
    if (tool !== "annot") setTool("annot")
    annotEdit = null
    annotSel = a
    viewer?.scrollToPage(a.page, a.bbox)
  }

  const annotListOps: AnnotListOps = {
    get busy() {
      return busy
    },
    get selected() {
      return annotSel
    },
    pick: focusAnnot,
    edit(a) {
      focusAnnot(a)
      editAnnot()
    },
    remove(a) {
      deleteAnnotById(a.page, a.id, `已删除${a.label}`)
    },
    flatten: openFlatten,
  }

  let flattenAsk: { scope: "selected" | "page" | "all" } | null = $state(null)
  function openFlatten() {
    if (!tab || busy) return
    flattenAsk = { scope: annotSel ? "selected" : "page" }
  }

  async function doFlatten() {
    const t = tab
    const ask = flattenAsk
    if (!t || !ask || busy) return
    flattenAsk = null
    const sel = ask.scope === "selected" ? annotSel : null
    const pages = ask.scope === "all" ? t.bounds.map((_, i) => i) : sel ? [sel.page] : [t.page]
    annotSel = null
    annotEdit = null
    busy = true
    try {
      const r = await engine.flattenAnnots(t.docId, pages, sel ? [sel.id] : undefined)
      t.hist = { canUndo: r.canUndo, canRedo: r.canRedo, dirty: r.dirty }
      bump(t)
      say(`已固化 ${r.done} 个批注${r.skipped ? `（${r.skipped} 个没有外观，未处理）` : ""}`)
    } catch (e) {
      say("", (e as Error).message)
    } finally {
      busy = false
    }
  }

  // ---------- 签名库、图章库、关于 ----------

  let signPad = $state(false)
  let aboutOpen = $state(false)
  let helpOpen = $state(false)

  function signSaved(name: string) {
    signPad = false
    annotForm.pick.signature = name
    rememberAnnot()
    if (tool === "annot" && annotForm.sub !== "signature") setAnnotSub("signature")
    say("已保存到签名库，在页面上点一下放签名")
  }

  async function importStamp() {
    const path = await pickImage()
    if (!path) return
    try {
      const img = await decodeImageFile(path)
      const png = await cleanImage(img, !hasAlpha(img))
      const base = (fileName(path).replace(/\.[^.]+$/, "") || "图章").replace(/^\.+/, "")
      const name = await addToLibrary("stamps", `${base}.png`, png)
      annotForm.pick.stamp = { image: name }
      rememberAnnot()
      say(`已加到图章库：${name}`)
    } catch (e) {
      say("", (e as Error).message)
    }
  }

  function styleAnnot(s: AnnotStyle) {
    const sel = annotSel
    if (!sel) return
    annotAction("已修改批注", sel.page, (t) => engine.setAnnotStyle(t.docId, sel.page, sel.id, s))
  }

  function styleBox(spec: Partial<TextBoxSpec>) {
    const sel = annotSel
    if (!sel?.box) return
    annotAction("已修改文本框", sel.page, (t) => engine.editTextBox(t.docId, sel.page, sel.id, { spec }))
  }

  /** 工具条上的“编辑文字 / 编辑内容 / 备注” */
  function editAnnot() {
    const sel = annotSel
    if (!sel || sel.locked) return
    if (sel.box) annotEdit = { page: sel.page, kind: "textbox", id: sel.id, rect: sel.bbox, text: sel.contents, spec: sel.box }
    else annotEdit = { page: sel.page, kind: sel.type === "Text" ? "note" : "comment", id: sel.id, anchor: sel.bbox, text: sel.contents, label: sel.label }
  }

  function deleteAnnotById(page: number, id: number, label: string) {
    annotAction(label, page, (t) => engine.deleteAnnots(t.docId, page, [id])).then(() => {
      if (annotSel?.id === id) annotSel = null
    })
  }

  function deleteAnnot() {
    const sel = annotSel
    if (!sel || sel.locked) return
    deleteAnnotById(sel.page, sel.id, `已删除${sel.label}`)
  }

  function setAnnotSub(s: AnnotSub) {
    annotForm.sub = s
    annotSel = null
    annotEdit = null
    selection = null
  }

  // ---------- 涂黑 ----------

  let redactWord = $state("")
  let redactAsk = $state(false)
  const markCount = $derived(tab ? tab.marks.reduce((n, m) => n + m.length, 0) : 0)

  function onmark(page: number, r: Rect4 | null, remove?: number) {
    const t = tab
    if (!t) return
    if (r) t.marks[page] = [...t.marks[page], r]
    else if (remove !== undefined) t.marks[page] = t.marks[page].filter((_, i) => i !== remove)
  }

  async function markWord() {
    const t = tab
    const q = redactWord.trim()
    if (!t || !q) return
    busy = true
    let n = 0
    try {
      for (let i = 0; i < t.bounds.length; i++) {
        const hits = await engine.search(t.docId, i, q)
        if (!hits.length) continue
        const key = (r: Rect4) => r.map((v) => v.toFixed(1)).join(",")
        const have = new Set(t.marks[i].map(key))
        const add = hits.flat().filter((r) => !have.has(key(r)))
        if (add.length) t.marks[i] = [...t.marks[i], ...add]
        n += hits.length
      }
      say(n ? `已标记「${q}」${n} 处` : `没有找到「${q}」`)
    } finally {
      busy = false
    }
  }

  async function applyRedact() {
    const t = tab
    redactAsk = false
    if (!t || !markCount) return
    busy = true
    try {
      const areas = t.marks.map((rects, page) => ({ page, rects })).filter((a) => a.rects.length)
      const r = await engine.redact(t.docId, areas)
      t.hist = { canUndo: r.canUndo, canRedo: r.canRedo, dirty: r.dirty }
      for (const a of areas) bump(t, a.page)
      t.marks = t.bounds.map(() => [])
      t.search = null
      say(`已涂黑 ${r.count} 处：区域内的文字、图片和线条已删除（保存前可以撤销）`)
    } catch (e) {
      say("", "涂黑失败：" + (e as Error).message)
    } finally {
      busy = false
    }
  }

  // ---------- 裁剪 ----------

  let cropDraft: { page: number; rect: Rect4 } | null = $state(null)
  let cropScope: "page" | "all" | "range" = $state("page")
  let cropRange = $state("")
  const mmOf = (pt: number) => Math.round((pt / 72) * 25.4)

  async function applyCrop(crop: boolean) {
    const t = tab
    if (!t || busy) return
    const n = t.bounds.length
    let pages: number[] | null
    if (cropScope === "all") pages = t.bounds.map((_, i) => i)
    else if (cropScope === "range") pages = parseRange(cropRange, n)
    else pages = [cropDraft?.page ?? t.page]
    if (!pages?.length) return say("", "页码范围写得不对，例如：1-3,5")
    const from = cropDraft?.page ?? t.page
    const rect = crop ? cropDraft?.rect ?? null : null
    if (crop && !rect) return
    busy = true
    try {
      const r = await engine.cropPages(t.docId, pages, from, rect)
      await refreshDoc(t)
      cropDraft = null
      const what = pages.length === n && n > 1 ? "全部页面" : `第 ${rangeText(pages)} 页`
      say(
        crop ? `已裁剪${what}（共 ${r.done} 页）` : `已把${what}恢复为原始大小`,
        r.skipped ? `${r.skipped} 页比裁剪区域小，没有裁剪` : "",
      )
    } catch (e) {
      say("", (e as Error).message)
    } finally {
      busy = false
    }
  }

  function setTool(t: Tool) {
    toolboxOpen = false
    tool = t
    cropDraft = null
    ocrArea = null
    ocrMenu = false
    imageSel = null
    annotSel = null
    annotEdit = null
    formSel = null
    formAdding = null
    editing = null
    selection = null
    fitAsk = null
    if (tab?.rotate && t !== "select" && t !== "annot" && t !== "form") say("", "旋转视图下不能编辑，转回 0° 后可以编辑")
    else if (t === "edit" && tab) {
      // 扫描件（只有图片或 OCR 文字层）：提示先转成文字
      const cur = tab
      Promise.all([engine.ocrStates(cur.docId, [cur.page]), engine.paragraphs(cur.docId, cur.page)])
        .then(([[st], paras]) => {
          if (tool === "edit" && tab === cur && st !== "text" && !paras.paragraphs.length)
            say("这一页没有可以编辑的文字。如果是扫描件，先用「文字识别 ▾」→「框选识别文字」框出要改的地方，再点「转成可编辑文字」")
        })
        .catch(() => {})
    }
  }

  async function history(kind: "undo" | "redo") {
    const t = tab
    if (!t || busy) return
    if (kind === "undo" ? !t.hist.canUndo : !t.hist.canRedo) return
    editing = null
    annotSel = null
    annotEdit = null
    t.hist = kind === "undo" ? await engine.undo(t.docId) : await engine.redo(t.docId)
    // 撤销的可能是页面操作（页数、页面大小、方向会变），重新读取页面信息
    await refreshDoc(t)
    say(kind === "undo" ? "已撤销" : "已重做")
  }

  // ---------- 页面操作 ----------

  let verSeq = 1_000_000 // 页面结构变化后给每页一个新的版本号，让页面和缩略图都重新绘制
  /** 页面增删、重排、旋转后重新读取页数和页面大小 */
  async function refreshDoc(t: Tab) {
    const info = await engine.info(t.docId)
    const same = info.bounds.length === t.bounds.length && info.bounds.every((b, i) => b.every((v, k) => v === t.bounds[i][k]))
    t.hist = { canUndo: info.canUndo, canRedo: info.canRedo, dirty: info.dirty }
    t.search = null
    t.outline = null // 书签可能也变了（撤销书签编辑、删除页面等），切到书签时重新读取
    if (same) {
      bump(t)
      return
    }
    if (info.bounds.length !== t.bounds.length) t.marks = info.bounds.map(() => [])
    t.bounds = info.bounds
    t.versions = info.bounds.map(() => ++verSeq)
    t.outline = null
    t.page = Math.min(t.page, info.bounds.length - 1)
    imageSel = null
    selection = null
  }

  /** 页码列表写成"1-3、5"的样子（从 1 开始） */
  function rangeText(pages: number[]): string {
    const out: string[] = []
    const list = [...pages].sort((a, b) => a - b)
    for (let i = 0; i < list.length; ) {
      let j = i
      while (j + 1 < list.length && list[j + 1] === list[j] + 1) j++
      out.push(i === j ? `${list[i] + 1}` : `${list[i] + 1}-${list[j] + 1}`)
      i = j + 1
    }
    return out.join("、")
  }

  /** 执行一个页面操作：run 返回 [状态栏文字, 之后选中的页]，返回 null 表示取消 */
  async function pageAction(run: (t: Tab) => Promise<[string, number[]] | null>): Promise<number[] | null> {
    const t = tab
    if (!t || busy) return null
    editing = null
    busy = true
    try {
      const r = await run(t)
      if (!r) return null
      await refreshDoc(t)
      say(r[0])
      return r[1]
    } catch (e) {
      say("", (e as Error).message)
      return null
    } finally {
      busy = false
    }
  }

  const range = (at: number, n: number) => Array.from({ length: n }, (_, k) => at + k)
  const stem = (name: string) => name.replace(/\.pdf$/i, "")

  const pageOps: PageOps = {
    get busy() {
      return busy
    },
    ocr: (pages) => openOcr(pages),
    remove: (pages) =>
      pageAction(async (t) => {
        await engine.deletePages(t.docId, pages)
        return [`已删除第 ${rangeText(pages)} 页`, [Math.max(0, Math.min(...pages) - 1)]]
      }),
    rotate: (pages, delta) =>
      pageAction(async (t) => {
        await engine.rotatePages(t.docId, pages, delta)
        return [`已旋转第 ${rangeText(pages)} 页`, pages]
      }),
    move: (pages, to) =>
      pageAction(async (t) => {
        const r = await engine.movePages(t.docId, pages, to)
        if (r.at < 0) return null
        return [`已移动第 ${rangeText(pages)} 页`, range(r.at, pages.length)]
      }),
    insertBlank: (at) =>
      pageAction(async (t) => {
        // 空白页和前一页一样大（插在最前面时和第一页一样）
        const b = t.bounds[Math.max(0, at - 1)]
        await engine.insertBlank(t.docId, at, [b[2] - b[0], b[3] - b[1]])
        return [`已在第 ${at} 页后插入空白页`, [at]]
      }),
    insertPDF: (at) =>
      pageAction(async (t) => {
        const path = await pickPDF("插入其他 PDF 的页面")
        if (!path) return null
        const bytes = await readFile(path)
        let pw = ""
        for (;;) {
          const r = await engine.insertPDF(t.docId, at, bytes.slice(0), pw)
          if (!r.needPassword) return [`已插入「${baseName(path)}」的 ${r.count} 页`, range(at, r.count)]
          const p = await askPassword(baseName(path), r.wrong ? "密码不正确，请重试" : "")
          if (p === null) return null
          pw = p
        }
      }),
    insertImages: (at) =>
      pageAction(async (t) => {
        const paths = await pickImages("插入图片页（可多选）")
        if (!paths.length) return null
        const files = await Promise.all(paths.map(readFile))
        await engine.insertImages(t.docId, at, files)
        return [`已插入 ${files.length} 张图片页`, range(at, files.length)]
      }),
    setOutline: async (items, label) => {
      const t = tab
      if (!t || busy) return false
      busy = true
      try {
        t.hist = await engine.setOutline(t.docId, items)
        t.outline = await engine.outline(t.docId)
        say(label)
        return true
      } catch (e) {
        say("", (e as Error).message)
        return false
      } finally {
        busy = false
      }
    },
    extract: async (pages) => {
      const t = tab
      if (!t || busy) return null
      const path = await pickPDFSavePath("提取页面另存为", `${stem(t.name)}_第${rangeText(pages).replace(/、/g, ",")}页.pdf`)
      if (!path) return null
      busy = true
      try {
        const r = await engine.extractPages(t.docId, pages)
        await saveFile(path, r.bytes)
        say(`已把第 ${rangeText(pages)} 页提取到「${baseName(path)}」`)
        return null
      } catch (e) {
        say("", (e as Error).message)
        return null
      } finally {
        busy = false
      }
    },
  }

  // ---------- 浏览 ----------

  const ZOOMS = [0.5, 0.75, 1, 1.25, 1.5, 2, 3, 4]
  function setZoom(z: number) {
    if (!tab) return
    z = Math.min(6, Math.max(0.1, Math.round(z * 100) / 100))
    tab.fit = null
    viewer?.setZoomKeepingPosition(z)
  }
  function stepZoom(dir: 1 | -1) {
    if (!tab) return
    const step = settings.zoomStep || 0.25
    setZoom(dir > 0 ? tab.zoom + step : tab.zoom - step)
  }
  function setFit(f: Fit) {
    if (tab) tab.fit = f
  }
  function rotateView() {
    if (!tab) return
    editing = null
    selection = null
    tab.rotate = (tab.rotate + 90) % 360
    if (tab.rotate) say("已旋转视图（只影响显示，不修改文件）", tool !== "select" ? "旋转视图下不能编辑，转回 0° 后可以编辑" : "")
  }
  function toggleSingle() {
    if (!tab) return
    const p = tab.page
    tab.single = !tab.single
    tick().then(() => viewer?.scrollToPage(p))
  }
  function goPage(n: number) {
    if (!tab || Number.isNaN(n)) return
    viewer?.scrollToPage(n)
  }

  // ---------- 链接 ----------

  /** 点了外部链接：先给用户看清网址再打开；url 为空表示这种链接不能打开 */
  let linkAsk: { text: string; url: string } | null = $state(null)

  function followLink(l: LinkView) {
    const t = tab
    if (!t || !viewer) return
    if (l.page >= 0) {
      const at = viewer.position()
      t.back = [...t.back.slice(-49), at]
      // 目标上方留一点空；页面转过时高度对不上，只跳到页顶
      const off = l.y === null || t.rotate ? -12 / t.zoom : Math.max(0, l.y - t.bounds[l.page][1] - 8)
      viewer.scrollToOffset(l.page, off)
      say(`已跳到第 ${l.page + 1} 页（按 Alt+← 返回第 ${at.page + 1} 页）`)
      return
    }
    if (!l.uri) return say("", "这个链接的目标已不存在")
    // 不带 http:// 的网址补上；其他类型（本机文件、程序）不打开
    const url = /^(https?:\/\/|mailto:)/i.test(l.uri) ? l.uri : /^[\w-]+(\.[\w-]+)+([/?#:].*)?$/.test(l.uri) ? "http://" + l.uri : ""
    linkAsk = { text: url || l.uri, url }
  }

  async function goBack() {
    const t = tab
    const at = t?.back.at(-1)
    if (!t || !at) return
    t.back = t.back.slice(0, -1)
    await viewer?.scrollToOffset(at.page, at.off)
  }

  async function openLinkAsk() {
    const url = linkAsk?.url
    linkAsk = null
    if (!url) return
    try {
      await openURL(url)
    } catch (e) {
      say("", "打不开这个网址：" + ((e as Error).message ?? e))
    }
  }

  // ---------- 搜索 ----------

  let searchToken = 0
  async function runSearch(q: string) {
    const t = tab
    if (!t) return
    const token = ++searchToken
    t.search = { query: q, hits: [], current: -1, running: !!q }
    if (!q) return
    // 从当前页开始往后搜，再绕回开头，这样第一个结果离当前位置最近
    const n = t.bounds.length
    const order = Array.from({ length: n }, (_, k) => (t.page + k) % n)
    const found: { page: number; rects: import("./lib/types").Rect4[] }[] = []
    const started = performance.now()
    // 每次让 Worker 搜一批页，批的大小按用时调整（每批约 100 毫秒），结果陆续显示
    let batch = 8
    for (let k = 0; k < n; ) {
      if (token !== searchToken || t.search?.query !== q) return
      const pages = order.slice(k, k + batch)
      const t0 = performance.now()
      const res = await engine.searchPages(t.docId, pages, q)
      const ms = performance.now() - t0
      batch = Math.max(1, Math.min(200, Math.round((batch * 100) / Math.max(ms, 1))))
      let hit = false
      res.forEach((hits, j) => {
        for (const rects of hits) found.push({ page: pages[j], rects })
        if (hits.length) hit = true
      })
      k += pages.length
      if (token !== searchToken || t.search?.query !== q) return
      if (hit) {
        // 结果按页码排序显示
        const sorted = [...found].sort((a, b) => a.page - b.page || a.rects[0][1] - b.rects[0][1] || a.rects[0][0] - b.rects[0][0])
        // 按"页码 + 位置"对应当前结果（放进 $state 后对象会被代理，不能按对象查找）
        const keyOf = (h: { page: number; rects: number[][] }) => `${h.page}:${h.rects[0].join(",")}`
        const cur = t.search.current >= 0 ? keyOf(t.search.hits[t.search.current]) : null
        t.search.hits = sorted
        if (cur) t.search.current = sorted.findIndex((h) => keyOf(h) === cur)
        else if (sorted.length) {
          t.search.current = sorted.findIndex((h) => h.page >= t.page)
          if (t.search.current < 0) t.search.current = 0
          jumpToHit()
        }
      }
    }
    if (t.search && t.search.query === q) {
      t.search.running = false
      const secs = ((performance.now() - started) / 1000).toFixed(1)
      say(t.search.hits.length ? `找到 ${t.search.hits.length} 处「${q}」（${n} 页，${secs} 秒）` : `没有找到「${q}」（${n} 页，${secs} 秒）`)
    }
  }
  function stepSearch(dir: 1 | -1) {
    const s = tab?.search
    if (!s || !s.hits.length) return
    s.current = (s.current + dir + s.hits.length) % s.hits.length
    jumpToHit()
  }
  function jumpToHit() {
    const s = tab?.search
    if (!s || s.current < 0) return
    const h = s.hits[s.current]
    viewer?.scrollToPage(h.page, h.rects[0])
  }
  function openSearch() {
    if (!tab) return
    if (searchOpen) searchBar?.focus()
    searchOpen = true
  }
  function closeSearch() {
    searchOpen = false
    searchToken++
    if (tab) tab.search = null
  }

  // ---------- 复制 ----------

  async function copySelection() {
    if (!selection?.text) return
    await copyText(selection.text)
    say(`已复制 ${[...selection.text.replace(/\s/g, "")].length} 个字`)
  }

  // ---------- 打印 ----------

  let printOpen = $state(false)
  let printOpts = $state({
    range: "all" as "all" | "current" | "custom",
    custom: "",
    dpi: 200,
  })
  let printError = $state("")
  let printing: { done: number; total: number; cancel: boolean } | null = $state(null)

  function openPrint() {
    if (!tab) return
    printError = ""
    printOpen = true
  }

  async function doPrint() {
    const t = tab
    if (!t) return
    const n = t.bounds.length
    const pages =
      printOpts.range === "all" ? Array.from({ length: n }, (_, i) => i) : printOpts.range === "current" ? [t.page] : parseRange(printOpts.custom, n)
    if (!pages || !pages.length) {
      printError = `页码范围写得不对，例如：1-3, 5, 8-（共 ${n} 页）`
      return
    }
    printOpen = false
    printing = { done: 0, total: pages.length, cancel: false }
    try {
      const ok = await browserPrint(
        engine,
        t.docId,
        t.bounds,
        pages,
        printOpts.dpi,
        (done) => printing && (printing.done = done),
        () => !!printing?.cancel,
      )
      say(ok ? `已打开打印预览（${pages.length} 页）` : "已取消打印")
    } catch (e) {
      say("", "打印失败：" + (e as Error).message)
    } finally {
      printing = null
    }
  }

  // ---------- 水印、页码 / 页眉页脚（当前文档，可撤销） ----------

  let addOpen = $state(false)
  let stampAsk: "watermark" | "hf" | null = $state(null)
  let stampScope: "all" | "current" | "range" = $state("all")
  let stampRange = $state("")
  let stampPv = $state(0) // 预览范围里的第几页
  let stampErr = $state("")

  function openStamp(kind: "watermark" | "hf") {
    addOpen = false
    if (!tab) return
    stampAsk = kind
    stampErr = ""
    stampPv = 0
  }
  /** 要加的页；范围不对时返回错误文字 */
  function stampTargets(t: Tab, kind: "watermark" | "hf"): number[] | string {
    const n = t.bounds.length
    let pages: number[] =
      stampScope === "current" ? [t.page] : stampScope === "range" ? (parseRange(stampRange, n) ?? []) : Array.from({ length: n }, (_, i) => i)
    if (stampScope === "range" && !pages.length) return stampRange.trim() ? `页码范围「${stampRange}」不对` : "请输入页码范围"
    if (kind === "hf") pages = hfPages(pages)
    return pages.length ? pages : "范围里没有页面"
  }
  const stampTgt = $derived(tab && stampAsk ? stampTargets(tab, stampAsk) : [])
  const stampPvPage = $derived(typeof stampTgt === "string" || !stampTgt.length ? -1 : stampTgt[Math.min(stampPv, stampTgt.length - 1)])
  const stampKey = $derived(JSON.stringify([stampAsk, tab?.key, stampPvPage, stampAsk === "watermark" ? wmForm : hfForm, typeof stampTgt === "string" ? stampTgt : stampTgt.length]))

  async function renderStampPreview(): Promise<Uint8Array | null> {
    const t = tab
    const kind = stampAsk
    if (!t || !kind) return null
    if (typeof stampTgt === "string") throw new Error(stampTgt)
    const k = Math.min(stampPv, stampTgt.length - 1)
    const b = t.bounds[stampTgt[k]]
    const scale = Math.min(380 / (b[2] - b[0]), 460 / (b[3] - b[1])) * 1.5
    const spec = kind === "hf" ? hfSpec(t.name, stampTgt.length) : wmSpec()
    return (await engine.stampPreview(t.docId, stampTgt[k], kind, spec, scale, await wmImage(), k)).bytes
  }

  async function applyStamp() {
    const t = tab
    const kind = stampAsk
    if (!t || !kind || busy) return
    const pages = stampTargets(t, kind)
    if (typeof pages === "string") return (stampErr = pages)
    busy = true
    stampErr = ""
    try {
      say(kind === "hf" ? "正在添加页码 / 页眉页脚…" : "正在添加水印…")
      if (kind === "hf") await engine.headerFooter(t.docId, pages, hfSpec(t.name, pages.length))
      else await engine.watermark(t.docId, pages, wmSpec(), await wmImage())
      rememberForms()
      stampAsk = null
      await refreshDoc(t)
      say(`已${kind === "hf" ? "添加页码 / 页眉页脚" : "添加水印"}：第 ${rangeText(pages)} 页（可撤销）`)
    } catch (e) {
      stampErr = (e as Error).message
      say("")
    } finally {
      busy = false
    }
  }

  // ---------- 文字识别（OCR） ----------

  type OcrScope = "all" | "current" | "range" | "picked"
  let ocrAsk: { scope: OcrScope; range: string; picked: number[]; skip: boolean; status: OcrStatus | null; err: string } | null = $state(null)
  let ocrDpi = $state(200)
  let ocrRun: { done: number; total: number; page: number; cancel: boolean } | null = $state(null)
  try {
    ocrDpi = Number(localStorage.getItem("pdftool.ocrDpi")) === 300 ? 300 : 200
  } catch {
    // 读不到就用默认
  }

  async function openOcr(picked: number[] = []) {
    if (!tab || busy) return
    addOpen = false
    ocrMenu = false
    ocrAsk = { scope: picked.length > 1 ? "picked" : "all", range: "", picked: picked.length > 1 ? picked : [], skip: true, status: null, err: "" }
    try {
      const st = await ocrStatus()
      if (ocrAsk) ocrAsk.status = st
    } catch (e) {
      if (ocrAsk) ocrAsk.err = (e as Error).message
    }
  }

  /** 对话框里选的页；不对时返回错误文字 */
  function ocrTargets(t: Tab): number[] | string {
    const a = ocrAsk
    if (!a) return []
    const n = t.bounds.length
    if (a.scope === "current") return [t.page]
    if (a.scope === "picked") return a.picked.filter((p) => p < n)
    if (a.scope === "range") return parseRange(a.range, n) ?? (a.range.trim() ? `页码范围「${a.range}」不对，例如：1-3, 5` : "请输入页码范围")
    return Array.from({ length: n }, (_, i) => i)
  }

  async function doOcr() {
    const t = tab
    const a = ocrAsk
    if (!t || !a || busy) return
    const pages = ocrTargets(t)
    if (typeof pages === "string" || !pages.length) return (a.err = typeof pages === "string" ? pages : "范围里没有页面")
    try {
      localStorage.setItem("pdftool.ocrDpi", String(ocrDpi))
    } catch {
      // 存不了就算了
    }
    busy = true
    a.err = ""
    try {
      const states = await engine.ocrStates(t.docId, pages)
      const todo = a.skip ? pages.filter((_, i) => states[i] === "none") : pages
      if (!todo.length) {
        a.err = "这些页都已经有文字了。要重新识别，请取消勾选「跳过已有文字的页」"
        return
      }
      ocrAsk = null
      ocrRun = { done: 0, total: todo.length, page: todo[0], cancel: false }
      say("正在加载文字识别模型…")
      const st = await ocrStatus(true)
      if (st.error) throw new Error(st.error)
      const results: { page: number; lines: Awaited<ReturnType<typeof engine.ocrPage>> }[] = []
      const t0 = performance.now()
      for (const p of todo) {
        if (ocrRun?.cancel) break
        if (ocrRun) ocrRun.page = p
        say(`正在识别第 ${p + 1} 页…`)
        results.push({ page: p, lines: await engine.ocrPage(t.docId, p, ocrDpi) })
        if (ocrRun) ocrRun.done++
      }
      const canceled = results.length < todo.length
      if (!results.length) return say("已取消文字识别")
      const r = await engine.ocrApply(t.docId, results)
      await refreshDoc(t)
      const skipped = pages.length - todo.length
      const secs = ((performance.now() - t0) / 1000).toFixed(1)
      say(
        `${canceled ? "已取消，" : ""}已识别第 ${rangeText(results.map((x) => x.page))} 页，共 ${r.chars} 个字（${secs} 秒）` +
          (skipped ? `；跳过 ${skipped} 页已有文字的页` : "") +
          "。现在可以搜索、选择复制；可撤销，保存后写入文件",
        r.chars ? "" : "没有识别出文字",
      )
    } catch (e) {
      say("", "文字识别失败：" + (e as Error).message)
    } finally {
      ocrRun = null
      busy = false
    }
  }

  // 区域识别：框选一块，识别出文字后可以修改、复制
  let ocrMenu = $state(false)
  let ocrArea: { page: number; rect: Rect4; text: string; running: boolean; err: string; seq: number } | null = $state(null)
  let ocrAreaSeq = 0

  async function recognizeArea(page: number, rect: Rect4) {
    const t = tab
    if (!t || ocrArea?.running) return
    const seq = ++ocrAreaSeq
    ocrArea = { page, rect, text: "", running: true, err: "", seq }
    say("正在识别框里的文字…")
    try {
      const st = await ocrStatus(true)
      if (!st.available || st.error) throw new Error(st.error || "无法使用文字识别")
      // 区域一般不大，用 300 DPI 识别小字更准
      const text = await engine.ocrArea(t.docId, page, 300, rect)
      if (ocrArea?.seq !== seq) return // 已经退出了
      ocrArea.text = text
      ocrArea.running = false
      const n = [...ocrArea.text.replace(/\s/g, "")].length
      say(n ? `识别出 ${n} 个字，可以修改后复制` : "", n ? "" : "框里没有识别出文字")
    } catch (e) {
      if (ocrArea?.seq !== seq) return
      ocrArea.running = false
      ocrArea.err = (e as Error).message
      say("", "文字识别失败：" + ocrArea.err)
    }
  }

  /** 识别后编辑：把框里的字换成真实文字 */
  async function convertArea() {
    const t = tab
    const a = ocrArea
    if (!t || !a || a.running || !a.text.trim() || busy) return
    busy = true
    say("正在转成可编辑文字…")
    try {
      const r = await engine.ocrConvert(t.docId, a.page, a.rect, a.text)
      t.hist = { canUndo: r.canUndo, canRedo: r.canRedo, dirty: r.dirty }
      t.search = null
      bump(t, a.page)
      if (ocrArea?.seq === a.seq) ocrArea = null
      say(`已转成可编辑文字：${r.paras} 段，${r.chars} 个字。可以用「编辑文字」修改；可撤销`)
    } catch (e) {
      say("", "转成文字失败：" + (e as Error).message)
    } finally {
      busy = false
    }
  }

  async function copyArea() {
    if (!ocrArea?.text) return
    await copyText(ocrArea.text)
    say(`已复制 ${[...ocrArea.text.replace(/\s/g, "")].length} 个字`)
  }

  async function removeOcr() {
    const t = tab
    const a = ocrAsk
    if (!t || !a || busy) return
    const pages = ocrTargets(t)
    if (typeof pages === "string" || !pages.length) return (a.err = typeof pages === "string" ? pages : "范围里没有页面")
    busy = true
    try {
      const r = await engine.ocrRemove(t.docId, pages)
      ocrAsk = null
      await refreshDoc(t)
      say(`已删除 ${r.n} 页的 OCR 文字层（可撤销）`)
    } catch (e) {
      a.err = (e as Error).message
    } finally {
      busy = false
    }
  }

  // ---------- 设置 ----------

  function openSettings() {
    settingsDraft = { ...settings }
    settingsOpen = true
  }
  async function applySettings() {
    if (!settingsDraft) return
    try {
      settings = await saveSettings({ ...settingsDraft, backupDays: Math.max(0, Math.round(Number(settingsDraft.backupDays) || 0)) })
      settingsOpen = false
      say("设置已保存")
    } catch (e) {
      say("", (e as Error).message)
    }
  }

  // ---------- 快捷键 ----------

  function onkey(e: KeyboardEvent) {
    if (signPad || aboutOpen || helpOpen) return // 对话框自己处理按键
    if (flattenAsk) {
      if (e.key === "Escape") flattenAsk = null
      return
    }
    if (formFlattenAsk) {
      if (e.key === "Escape") formFlattenAsk = null
      return
    }
    if (ocrAsk) {
      if (e.key === "Escape" && !busy) ocrAsk = null
      return
    }
    if (ocrRun) return
    if (linkAsk) {
      if (e.key === "Escape") linkAsk = null
      return
    }
    if (saveSigAsk) {
      if (e.key === "Escape") resolveSaveSig(null)
      return
    }
    const target = e.target as HTMLElement
    const typing = target.tagName === "INPUT" || target.tagName === "TEXTAREA" || target.tagName === "SELECT"
    const mod = e.ctrlKey || e.metaKey
    const k = e.key.toLowerCase()
    if (k === "f1") {
      helpOpen = true
    } else if (mod && k === "f") {
      openSearch()
    } else if (mod && k === "p") {
      openPrint()
    } else if (mod && k === "o") {
      openPaths()
    } else if (mod && k === "s") {
      if (tab) saveTab(tab, e.shiftKey)
    } else if (mod && k === "w") {
      if (tab) closeTab(tab.key)
    } else if (mod && k === "tab") {
      if (tabs.length > 1 && tab) {
        const i = tabs.indexOf(tab)
        activate(tabs[(i + (e.shiftKey ? -1 : 1) + tabs.length) % tabs.length].key)
      }
    } else if (typing) {
      return
    } else if (e.altKey && k === "arrowleft") {
      e.preventDefault()
      goBack()
    } else if (mod && k === "z" && !e.shiftKey) {
      history("undo")
    } else if (mod && (k === "y" || (k === "z" && e.shiftKey))) {
      history("redo")
    } else if (mod && (k === "=" || k === "+")) {
      stepZoom(1)
    } else if (mod && k === "-") {
      stepZoom(-1)
    } else if (mod && k === "0") {
      setFit("width")
    } else if (mod && k === "c") {
      if (!selection) return
      copySelection()
    } else if (k === "f3") {
      stepSearch(e.shiftKey ? -1 : 1)
    } else if (tab && (k === "pagedown" || k === "pageup") && tab.single) {
      goPage(tab.page + (k === "pagedown" ? 1 : -1))
    } else if (tab && (k === "home" || k === "end") && !mod) {
      goPage(k === "home" ? 0 : tab.bounds.length - 1)
    } else if ((k === "delete" || k === "backspace") && imageSel && tool === "image") {
      imageOps.remove(imageSel.page, imageSel.id)
    } else if ((k === "delete" || k === "backspace") && annotSel && tool === "annot") {
      deleteAnnot()
    } else if ((k === "delete" || k === "backspace") && formSel && tool === "form") {
      formEditOps.remove(formSel.page, formSel.id)
    } else if (k === "escape") {
      if (selection) selection = null
      else if (imageSel) imageSel = null
      else if (annotSel) annotSel = null
      else if (formAdding) formAdding = null
      else if (formSel) formSel = null
      else if (tool === "ocr" && ocrArea && !ocrArea.running) ocrArea = null
      else if (tool === "ocr") setTool("select")
      else return
    } else return
    e.preventDefault()
  }

  function onwheel(e: WheelEvent) {
    if (!(e.ctrlKey || e.metaKey) || !tab) return
    e.preventDefault()
    stepZoom(e.deltaY < 0 ? 1 : -1)
  }

  // 拖文件进窗口：
  // - Windows 版由 Wails 取得文件的完整路径（onFileDrop），按路径打开（能记入最近文件、能直接保存）；
  //   工具箱开着时加入工具箱的文件列表
  // - 浏览器开发模式拿不到路径，只能按内容打开
  // Windows 版里如果 1 秒内没等到路径，也退回按内容打开，并提示保存时需要选位置
  let lastPathDrop = 0
  let waitPathDrop: ((got: boolean) => void) | null = null
  async function ondrop(e: DragEvent) {
    // 工具箱打开时还接收图片（图片转 PDF）
    const files = [...(e.dataTransfer?.files ?? [])].filter((f) => (toolboxOpen && toolbox ? toolbox.accepts(f.name) : f.name.toLowerCase().endsWith(".pdf")))
    if (!files.length) return
    e.preventDefault()
    if (toolboxOpen && !inWails()) {
      for (const f of files) await toolbox?.addBytes(await f.arrayBuffer(), f.name)
      return
    }
    if (inWails()) {
      if (Date.now() - lastPathDrop < 1500) return
      const got = await new Promise<boolean>((resolve) => {
        waitPathDrop = resolve
        setTimeout(() => resolve(false), 1000)
      })
      waitPathDrop = null
      if (got) return
    }
    for (const f of files) {
      if (toolboxOpen) await toolbox?.addBytes(await f.arrayBuffer(), f.name)
      else if (await openBytes(await f.arrayBuffer(), f.name, "") && inWails()) say(`已打开「${f.name}」`, "没能获得拖入文件的路径，保存时需要选择位置")
    }
  }

  async function forgetRecent(path?: string) {
    recent = await removeRecent(path)
    if (!path) recentOpen = false
  }

  onMount(() => {
    // 窗口第一次画出来后报告一次启动用时
    requestAnimationFrame(() => setTimeout(reportReady))
    getSettings()
      .then((s) => {
        settings = s
        tool = s.editMode ? "edit" : "select"
        showSidebar = s.sidebar
      })
      .catch(() => {})
      .finally(async () => {
        recent = await recentFiles()
        engine.fontChoices().then((f) => (fonts = f))
        const q = new URLSearchParams(location.search).getAll("open")
        openPaths(q.length ? q : await startupFiles())
      })
    const offDrop = onFileDrop((paths) => {
      lastPathDrop = Date.now()
      waitPathDrop?.(true)
      if (toolboxOpen) toolbox?.addPaths(paths)
      else if (paths.some((p) => /\.pdf$/i.test(p))) openPaths(paths.filter((p) => /\.pdf$/i.test(p)))
      else if (paths.every((p) => OFFICE_EXT.test(p))) {
        // 拖入的全是 Office 文件：打开工具箱的「Office 转 PDF」
        openToolbox()
        tick().then(() => toolbox?.addPaths(paths))
      }
    })
    const offClose = onEvent("close-requested", () => {
      const dirty = tabs.filter((t) => t.hist.dirty)
      if (dirty.length) closeAsk = { tabs: dirty, quit: true }
      else confirmQuit()
    })
    // 没有单独处理的错误：引擎已结束的（崩溃时已提示过）不用管，其他的显示出来
    const onreject = (e: PromiseRejectionEvent) => {
      e.preventDefault()
      if (e.reason instanceof EngineGone) return
      console.error("unhandled", e.reason)
      say("", (e.reason as Error)?.message ?? String(e.reason))
    }
    window.addEventListener("unhandledrejection", onreject)
    const before = (e: BeforeUnloadEvent) => {
      if (anyDirty) e.preventDefault()
    }
    window.addEventListener("beforeunload", before)
    return () => {
      offDrop()
      offClose()
      window.removeEventListener("beforeunload", before)
      window.removeEventListener("unhandledrejection", onreject)
    }
  })
</script>

<svelte:window onkeydown={onkey} />

<!-- svelte-ignore a11y_no_static_element_interactions -->
<div class="app" style="--wails-drop-target: drop" ondragover={(e) => e.preventDefault()} {ondrop}>
  <header class="toolbar">
    <div class="brand">PDFTool</div>
    <button onclick={() => openPaths()} disabled={busy} title="打开 (Ctrl+O)">打开</button>
    <div class="menu-wrap">
      <button onclick={() => (recentOpen = !recentOpen)} title="最近打开的文件" data-testid="recent-btn">最近 ▾</button>
      {#if recentOpen}
        <!-- svelte-ignore a11y_no_static_element_interactions, a11y_click_events_have_key_events -->
        <div class="menu-bg" onclick={() => (recentOpen = false)}></div>
        <div class="menu" data-testid="recent-menu">
          {#if recent.length}
            {#each recent as p (p)}
              <div class="ritem">
                <button
                  class="ropen"
                  onclick={() => {
                    recentOpen = false
                    openPath(p)
                  }}
                  title={p}><b>{baseName(p)}</b><span>{p}</span></button
                >
                <button class="rx" title="从列表中删除" aria-label="从列表中删除" onclick={() => forgetRecent(p)}>×</button>
              </div>
            {/each}
            <button class="rclear" onclick={() => forgetRecent()} data-testid="recent-clear">清除最近打开</button>
          {:else}
            <p class="none">还没有最近打开的文件</p>
          {/if}
        </div>
      {/if}
    </div>
    <button onclick={() => tab && saveTab(tab)} disabled={!tab || busy || !tab.hist.dirty} title="保存 (Ctrl+S)" data-testid="save">保存</button>
    <button onclick={() => tab && saveTab(tab, true)} disabled={!tab || busy} title="另存为 (Ctrl+Shift+S)">另存为</button>
    <button onclick={openPrint} disabled={!tab || busy || !!printing} title="打印 (Ctrl+P)" data-testid="print-btn">打印</button>
    <span class="sep"></span>
    <button onclick={() => history("undo")} disabled={!tab?.hist.canUndo || busy} title="撤销 (Ctrl+Z)" data-testid="undo">撤销</button>
    <button onclick={() => history("redo")} disabled={!tab?.hist.canRedo || busy} title="重做 (Ctrl+Y)" data-testid="redo">重做</button>
    <span class="sep"></span>
    <button onclick={() => stepZoom(-1)} disabled={!tab} title="缩小 (Ctrl+-)">−</button>
    <select
      class="zoom"
      disabled={!tab}
      value={tab ? (tab.fit ? "fit-" + tab.fit : String(tab.zoom)) : ""}
      onchange={(e) => {
        const v = (e.currentTarget as HTMLSelectElement).value
        if (v === "fit-width") setFit("width")
        else if (v === "fit-page") setFit("page")
        else setZoom(Number(v))
      }}
      data-testid="zoom"
      title="缩放"
    >
      <option value="fit-width">适合宽度</option>
      <option value="fit-page">适合页面</option>
      {#if tab && !tab.fit && !ZOOMS.includes(tab.zoom)}<option value={String(tab.zoom)}>{Math.round(tab.zoom * 100)}%</option>{/if}
      {#each ZOOMS as z (z)}<option value={String(z)}>{z * 100}%</option>{/each}
    </select>
    <button onclick={() => stepZoom(1)} disabled={!tab} title="放大 (Ctrl+=)">+</button>
    <div class="menu-wrap">
      <button onclick={() => (viewOpen = !viewOpen)} disabled={!tab} title="侧栏、单页 / 连续、旋转视图" data-testid="view-btn">视图 ▾</button>
      {#if viewOpen && tab}
        <!-- svelte-ignore a11y_no_static_element_interactions, a11y_click_events_have_key_events -->
        <div class="menu-bg" onclick={() => (viewOpen = false)}></div>
        <div class="menu small" data-testid="view-menu">
          <button class="mi" onclick={() => (showSidebar = !showSidebar)} data-testid="sidebar-btn"><span class="ck">{showSidebar ? "✓" : ""}</span>左侧面板</button>
          <button class="mi" onclick={toggleSingle} data-testid="single-btn"><span class="ck">{tab.single ? "✓" : ""}</span>单页显示（不勾选为连续滚动）</button>
          <button class="mi" onclick={rotateView} data-testid="rotate-btn"><span class="ck"></span>旋转视图 90°{tab.rotate ? `（当前 ${tab.rotate}°）` : ""}</button>
        </div>
      {/if}
    </div>
    <div class="menu-wrap">
      <button onclick={() => (addOpen = !addOpen)} disabled={!tab || busy} title="给当前文档加水印、页码、页眉页脚" data-testid="add-btn">添加 ▾</button>
      {#if addOpen && tab}
        <!-- svelte-ignore a11y_no_static_element_interactions, a11y_click_events_have_key_events -->
        <div class="menu-bg" onclick={() => (addOpen = false)}></div>
        <div class="menu small" data-testid="add-menu">
          <button class="mi" onclick={() => openStamp("watermark")} data-testid="add-watermark"><span class="ck"></span>水印…</button>
          <button class="mi" onclick={() => openStamp("hf")} data-testid="add-hf"><span class="ck"></span>页码 / 页眉页脚…</button>
        </div>
      {/if}
    </div>
    {#if tab}
      <span class="pager">
        <button onclick={() => goPage(tab.page - 1)} disabled={tab.page <= 0} title="上一页">‹</button>
        <input
          type="text"
          inputmode="numeric"
          value={tab.page + 1}
          onkeydown={(e) => {
            if (e.key === "Enter") {
              goPage(Number((e.currentTarget as HTMLInputElement).value) - 1)
              ;(e.currentTarget as HTMLInputElement).blur()
            }
          }}
          data-testid="page-input"
          title="输入页码后回车跳转"
        />
        <span>/ {tab.bounds.length}</span>
        <button onclick={() => goPage(tab.page + 1)} disabled={tab.page >= tab.bounds.length - 1} title="下一页">›</button>
        {#if tab.back.length}<button onclick={goBack} title="返回点链接之前的位置（Alt+←）" data-testid="link-back">↩ 返回</button>{/if}
      </span>
    {/if}
    <span class="sep"></span>
    <div class="seg" role="group" aria-label="模式">
      <button class:on={tool === "select"} onclick={() => setTool("select")} title="选择：拖动鼠标选取文字，Ctrl+C 复制" data-testid="tool-select">选择</button>
      <button class:on={tool === "edit"} onclick={() => setTool("edit")} title="编辑文字：点击段落修改文字和格式" data-testid="tool-edit">编辑文字</button>
      <button class:on={tool === "add"} onclick={() => setTool("add")} title="添加文字：在页面上点一下或拖出一个框" data-testid="tool-add">添加文字</button>
      <button class:on={tool === "image"} onclick={() => setTool("image")} title="编辑图片：点选图片后移动、缩放、替换、导出、删除" data-testid="tool-image">编辑图片</button>
      <button class:on={tool === "redact"} onclick={() => setTool("redact")} title="涂黑：框选区域或按关键词标记，真正删除其中的内容" data-testid="tool-redact">涂黑</button>
      <button class:on={tool === "annot"} onclick={() => setTool("annot")} title="批注：高亮、下划线、删除线、波浪线，矩形、椭圆、直线、箭头、画笔" data-testid="tool-annot">批注</button>
      <button class:on={tool === "form"} onclick={() => setTool("form")} title="表单：添加文本框、复选框、单选按钮、下拉框等表单域；导入 / 导出数据、重置、固化" data-testid="tool-form">表单</button>
      <button class:on={tool === "crop"} onclick={() => setTool("crop")} title="裁剪页面：拖出要保留的区域，只改可见范围，不删除内容" data-testid="tool-crop">裁剪</button>
    </div>
    <button onclick={openSearch} disabled={!tab} title="搜索 (Ctrl+F)" data-testid="search-btn">搜索</button>
    <div class="menu-wrap">
      <button class:on={tool === "ocr"} onclick={() => (ocrMenu = !ocrMenu)} disabled={!tab || busy} title="文字识别（OCR）：识别扫描件里的文字" data-testid="ocr-btn">文字识别 ▾</button>
      {#if ocrMenu && tab}
        <!-- svelte-ignore a11y_no_static_element_interactions, a11y_click_events_have_key_events -->
        <div class="menu-bg" onclick={() => (ocrMenu = false)}></div>
        <div class="menu small" data-testid="ocr-menu">
          <button class="mi" onclick={() => openOcr()} title="识别整页，叠加不可见的文字层，页面看起来不变，可以搜索、选择复制" data-testid="ocr-pages"
            ><span class="ck"></span>整页识别（生成可搜索 PDF）…</button
          >
          <button class="mi" onclick={() => setTool("ocr")} title="在页面上拖出一个框，识别框里的文字，修改后复制" data-testid="ocr-area"><span class="ck"></span>框选识别文字</button>
        </div>
      {/if}
    </div>
    <span class="grow"></span>
    <button class:on={toolboxOpen} onclick={() => (toolboxOpen ? (toolboxOpen = false) : openToolbox())} title="工具箱：合并、拆分、格式转换等批量处理" data-testid="toolbox-btn"
      >工具箱</button
    >
    <button onclick={openSettings} title="设置" data-testid="settings-btn">设置</button>
    <button onclick={() => (aboutOpen = true)} title="关于 PDFTool：版本、数据目录、开源组件" data-testid="about-btn">关于</button>
    <button onclick={() => (helpOpen = true)} title="使用说明 (F1)" data-testid="help-btn">说明</button>
  </header>

  {#if tabs.length}
    <TabBar {tabs} active={activeKey} onselect={activate} onclose={closeTab} onmove={moveTab} />
  {/if}

  <div class="body">
    {#if toolboxUsed}
      <div class="tbwrap" class:hidden={!toolboxOpen}>
        <Toolbox
          bind:this={toolbox}
          {engine}
          {askPassword}
          openFiles={tabs.filter((t) => t.path).map((t) => t.path)}
          {fonts}
          onopen={(p) => {
            toolboxOpen = false
            openPath(p)
          }}
          onclose={() => (toolboxOpen = false)}
        />
      </div>
    {/if}
    {#if toolboxOpen}
      <!-- 工具箱占满主区域 -->
    {:else if tab?.crashed}
      {@const t = tab}
      <div class="crash" data-testid="crashed">
        <h2>「{t.name}」处理不下去了</h2>
        <p>这个文件里有引擎处理不了的内容，刚才的操作让引擎出错停止。其他打开的文件不受影响，磁盘上的原文件没有改动。</p>
        {#if t.crashed?.lost}<p class="lost">上次保存之后的修改没有保存下来。</p>{/if}
        <div class="row">
          {#if t.path}
            <button
              class="primary"
              onclick={async () => {
                await dropTab(t)
                await openPath(t.path)
              }}
              data-testid="crash-reopen">重新打开</button
            >
          {/if}
          <button class="ghost" onclick={() => dropTab(t)} data-testid="crash-close">关闭</button>
        </div>
      </div>
    {:else if tab}
      {#if showSidebar}
        {#key tab.key}
          <Sidebar {engine} {tab} {pageOps} annotOps={annotListOps} onjump={(p) => viewer?.scrollToPage(p)} />
        {/key}
      {/if}
      <main class="main" {onwheel}>
        {#key tab.key}
          <Viewer
            bind:this={viewer}
            {engine}
            {tab}
            {tool}
            {editing}
            {busy}
            {selection}
            {fonts}
            {defaultFace}
            onadd={addAt}
            {imageOps}
            {onmark}
            ocrRect={ocrArea}
            onocr={recognizeArea}
            crop={cropDraft}
            oncrop={(page, rect) => {
              cropDraft = { page, rect }
              cropScope = cropScope === "range" ? "range" : "page"
            }}
            onpick={(t) => (editing = t)}
            onapply={applyEdit}
            oncancel={() => {
              editing = null
              fitAsk = null
            }}
            onselect={(s) => (selection = s)}
            {annotOps}
            annotSub={annotForm.sub}
            formOps={formTotal ? formOps : null}
            {formEditOps}
            onlink={followLink}
          />
        {/key}
        {#if tool === "select" && formTotal}
          <div class="formbar" data-testid="form-bar" title="点击表单域即可填写；Tab 跳到下一项，Esc 取消">
            <span>表单 {formTotal} 项</span>
            <label><input type="checkbox" bind:checked={formHighlight} data-testid="form-highlight" />高亮</label>
          </div>
        {/if}
        {#if tool === "crop" && tab}
          <div class="redact-bar cropbar" data-testid="crop-bar">
            {#if cropDraft}
              <span class="rb-count">保留 {mmOf(cropDraft.rect[2] - cropDraft.rect[0])} × {mmOf(cropDraft.rect[3] - cropDraft.rect[1])} 毫米（第 {cropDraft.page + 1} 页上拖出的区域）</span>
            {:else}
              <span class="rb-hint">在页面上拖出要保留的区域；其他页按同样的页边距裁剪</span>
            {/if}
            <span class="sep"></span>
            <span>应用到</span>
            <select bind:value={cropScope} data-testid="crop-scope">
              <option value="page">{cropDraft ? `第 ${cropDraft.page + 1} 页` : "当前页"}</option>
              <option value="all">全部页面</option>
              <option value="range">指定页码</option>
            </select>
            {#if cropScope === "range"}
              <input class="range" placeholder="如 1-3,5" bind:value={cropRange} data-testid="crop-range" />
            {/if}
            <button onclick={() => applyCrop(false)} disabled={busy} title="把所选页面恢复为原始大小（去掉裁剪）" data-testid="crop-reset">恢复原始大小</button>
            <button onclick={() => (cropDraft = null)} disabled={!cropDraft}>清除框</button>
            <button class="primary" onclick={() => applyCrop(true)} disabled={busy || !cropDraft} data-testid="crop-apply">裁剪</button>
          </div>
        {/if}
        {#if tool === "ocr" && tab}
          <div class="redact-bar cropbar" data-testid="ocr-bar">
            {#if !ocrArea}
              <span class="rb-hint">在页面上拖出一个框，识别框里的文字</span>
            {:else if ocrArea.running}
              <span class="rb-hint">正在识别第 {ocrArea.page + 1} 页框里的文字…</span>
            {:else if ocrArea.err}
              <span class="rb-hint warn">⚠ {ocrArea.err}</span>
            {:else}
              <span class="rb-count">识别出 {[...ocrArea.text.replace(/\s/g, "")].length} 个字；可以再框别处</span>
            {/if}
            <span class="sep"></span>
            <button onclick={() => setTool("select")} data-testid="ocr-exit">退出 (Esc)</button>
          </div>
          {#if ocrArea && !ocrArea.running && !ocrArea.err}
            <div class="ocrpanel" data-testid="ocr-result">
              <textarea bind:value={ocrArea.text} rows="6" spellcheck="false" placeholder="框里没有识别出文字" data-testid="ocr-text"></textarea>
              <div class="row">
                <span class="hint">可以先修改，再复制或转成页面上的文字</span>
                <button class="ghost" onclick={() => (ocrArea = null)}>关闭</button>
                <button
                  onclick={convertArea}
                  disabled={!ocrArea.text.trim() || busy}
                  title="用上面的文字替换页面上框里的字：盖住扫描件上的原字，放上真实文字，之后可以用「编辑文字」修改。可撤销"
                  data-testid="ocr-convert">转成可编辑文字</button
                >
                <button class="primary" onclick={copyArea} disabled={!ocrArea.text.trim()} data-testid="ocr-copy">复制</button>
              </div>
            </div>
          {/if}
        {/if}
        {#if tool === "form"}
          <FormBar
            selected={formSel}
            adding={formAdding}
            {busy}
            count={formTotal}
            onadding={(k) => {
              formAdding = k
              if (k) formSel = formSel?.kind === "radio" && k === "radio" ? formSel : null
            }}
            onprops={setFieldProps}
            ondelete={() => formSel && formEditOps.remove(formSel.page, formSel.id)}
            onimport={importFormData}
            onexport={exportFormData}
            onreset={resetFormData}
            onflatten={() => (formFlattenAsk = { scope: "all" })}
          />
        {/if}
        {#if tool === "annot"}
          <AnnotBar
            selected={annotSel}
            {busy}
            {fonts}
            onstyle={styleAnnot}
            onbox={styleBox}
            ondelete={deleteAnnot}
            onedit={editAnnot}
            onsub={setAnnotSub}
            onnewsig={() => (signPad = true)}
            onimportstamp={importStamp}
            onerror={(m) => say("", m)}
            onflatten={openFlatten}
          />
        {/if}
        {#if tool === "redact"}
          <div class="redact-bar" data-testid="redact-bar">
            <span class="rb-hint">在页面上拖出要涂黑的区域，点标记可取消</span>
            <input placeholder="按关键词标记" bind:value={redactWord} onkeydown={(e) => e.key === "Enter" && markWord()} data-testid="redact-word" />
            <button onclick={markWord} disabled={busy || !redactWord.trim()} data-testid="redact-mark">标记全部</button>
            <span class="sep"></span>
            <span class="rb-count" data-testid="redact-count">已标记 {markCount} 处</span>
            <button onclick={() => tab && (tab.marks = tab.bounds.map(() => []))} disabled={!markCount}>清除标记</button>
            <button class="primary" onclick={() => (redactAsk = true)} disabled={busy || !markCount} data-testid="redact-apply">应用涂黑</button>
          </div>
        {/if}
        {#if searchOpen}
          <SearchBar bind:this={searchBar} search={tab.search} onsearch={runSearch} onstep={stepSearch} onclose={closeSearch} />
        {/if}
      </main>
    {:else}
      <div class="empty">
        <h1>PDFTool</h1>
        <p>打开 PDF，或者把文件拖到这个窗口里。</p>
        <div class="empty-acts">
          <button class="primary" onclick={() => openPaths()}>打开 PDF</button>
          <button class="ghost" onclick={openToolbox} data-testid="empty-toolbox">工具箱（合并、拆分、格式转换…）</button>
        </div>
        {#if recent.length}
          <div class="recent">
            <h4>最近打开</h4>
            {#each recent.slice(0, 10) as p (p)}
              <div class="ritem">
                <button class="ropen" onclick={() => openPath(p)} title={p}><b>{baseName(p)}</b><span>{p}</span></button>
                <button class="rx" title="从列表中删除" aria-label="从列表中删除" onclick={() => forgetRecent(p)}>×</button>
              </div>
            {/each}
            <button class="rclear" onclick={() => forgetRecent()}>清除最近打开</button>
          </div>
        {/if}
        <p class="keys">Ctrl+O 打开 · Ctrl+S 保存 · Ctrl+P 打印 · Ctrl+F 搜索 · Ctrl+Z 撤销 · Ctrl+W 关闭标签 · F1 使用说明</p>
      </div>
    {/if}
  </div>

  <footer class="statusbar" data-testid="status" data-seq={statusSeq}>
    {#if warn}<span class="warn" data-testid="warn">⚠ {warn}</span>{/if}
    <span class="msg" data-testid="status-msg">{status}</span>
    {#if selection}<button class="copy" onclick={copySelection} data-testid="copy-btn">复制选中文字 (Ctrl+C)</button>{/if}
    {#if tab && !toolboxOpen}<span class="pos">第 {tab.page + 1} / {tab.bounds.length} 页 · {Math.round(tab.zoom * 100)}%</span>{/if}
  </footer>
</div>

{#if signPad}
  <SignPad onsaved={signSaved} onclose={() => (signPad = false)} />
{/if}

{#if aboutOpen}
  <About
    onclose={() => (aboutOpen = false)}
    onhelp={() => {
      aboutOpen = false
      helpOpen = true
    }}
  />
{/if}

{#if helpOpen}
  <Help onclose={() => (helpOpen = false)} />
{/if}

<EditMenu pageText={selection?.text ?? ""} oncopypage={copySelection} />

{#if fitAsk}
  <div class="modal-bg">
    <!-- svelte-ignore a11y_no_noninteractive_element_interactions -->
    <div
      class="modal wide"
      role="dialog"
      aria-modal="true"
      aria-labelledby="fit-title"
      data-testid="fit-dialog"
      tabindex="-1"
      onkeydown={(e) => {
        if (e.key === "Escape") {
          e.stopPropagation()
          fitAsk = null
        }
      }}
    >
      <h3 id="fit-title">本页放不下这么多文字</h3>
      <p>
        这段文字排成 {fitAsk.lines} 行（原来 {fitAsk.oldLines} 行），本页下方的空间还差约 <b>{fitAsk.extraLines} 行</b>，后面的内容没法再往下移。
      </p>
      <div class="choices">
        <!-- svelte-ignore a11y_autofocus -->
        <button class="choice" autofocus onclick={() => (fitAsk = null)} data-testid="fit-back">
          <b>返回修改</b><span>回到编辑框，删减一些文字</span>
        </button>
        <button class="choice" disabled={!fitAsk.compressScale} onclick={() => applyEdit(fitAsk!.rich, "compress")} data-testid="fit-compress">
          <b>压缩以适应</b>
          {#if fitAsk.compressScale}
            <span>本段字号和行距缩小到 {Math.round(fitAsk.compressScale * 100)}%，正好放下</span>
          {:else}
            <span>需要缩小到 85% 以下才放得下，效果太差，不提供</span>
          {/if}
        </button>
        <button class="choice" onclick={() => applyEdit(fitAsk!.rich, "force")} data-testid="fit-force">
          <b>仍然修改</b><span>照样写入，文字会与下方内容重叠</span>
        </button>
      </div>
    </div>
  </div>
{/if}

{#if sigAsk}
  <div class="modal-bg">
    <div class="modal wide" role="dialog" aria-modal="true" aria-labelledby="sig-title" data-testid="sig-dialog">
      <h3 id="sig-title">这是电子签章，确定要{sigAsk.label}吗？</h3>
      <p>
        这个红章是带数字签名的电子签章。{sigAsk.label}后，文件的<b>数字签名会失效</b>，用验章软件检查时会显示文件已被修改。如果只是看着不方便，可以不改它。
      </p>
      <div class="row">
        <button class="ghost" onclick={() => (sigAsk = null)} data-testid="sig-cancel">取消</button>
        <button
          class="primary danger-bg"
          onclick={() => {
            const go = sigAsk!.go
            sigAsk = null
            go()
          }}
          data-testid="sig-confirm">仍然{sigAsk.label}</button
        >
      </div>
    </div>
  </div>
{/if}

{#if flattenAsk && tab}
  <div class="modal-bg">
    <div class="modal wide" role="dialog" aria-modal="true" aria-labelledby="flat-title" data-testid="flatten-dialog">
      <h3 id="flat-title">固化批注</h3>
      <p>
        固化后，批注合并进页面内容，看起来和原来一样，但<b>不能再选中、修改或删除</b>（可以撤销）。便签只留下图标，便签和批注里的备注文字不再保留。
      </p>
      <div class="opts">
        <label class:off={!annotSel}>
          <input type="radio" bind:group={flattenAsk.scope} value="selected" disabled={!annotSel} data-testid="flatten-selected" />选中的批注{annotSel
            ? `（第 ${annotSel.page + 1} 页的${annotSel.label}）`
            : "（没有选中）"}
        </label>
        <label><input type="radio" bind:group={flattenAsk.scope} value="page" data-testid="flatten-page" />当前页（第 {tab.page + 1} 页）的全部批注</label>
        <label><input type="radio" bind:group={flattenAsk.scope} value="all" data-testid="flatten-all" />全部页面的批注</label>
      </div>
      <div class="row">
        <button class="ghost" onclick={() => (flattenAsk = null)} data-testid="flatten-cancel">取消</button>
        <button class="primary" onclick={doFlatten} data-testid="flatten-ok">固化</button>
      </div>
    </div>
  </div>
{/if}

{#if formFlattenAsk && tab}
  <div class="modal-bg">
    <div class="modal wide" role="dialog" aria-modal="true" aria-labelledby="fflat-title" data-testid="form-flatten-dialog">
      <h3 id="fflat-title">固化表单</h3>
      <p>固化后，表单域连同填写的内容合并进页面，看起来和原来一样，但<b>不能再填写或修改</b>（可以撤销）。建议先保存一份可以填写的原文件。</p>
      <div class="opts">
        <label><input type="radio" bind:group={formFlattenAsk.scope} value="page" data-testid="form-flatten-page" />当前页（第 {tab.page + 1} 页）的表单域</label>
        <label><input type="radio" bind:group={formFlattenAsk.scope} value="all" data-testid="form-flatten-all" />全部页面的表单域</label>
      </div>
      <div class="row">
        <button class="ghost" onclick={() => (formFlattenAsk = null)} data-testid="form-flatten-cancel">取消</button>
        <button class="primary" onclick={doFlattenForm} data-testid="form-flatten-ok">固化</button>
      </div>
    </div>
  </div>
{/if}

{#if redactAsk}
  <div class="modal-bg">
    <div class="modal wide" role="dialog" aria-modal="true" aria-labelledby="redact-title" data-testid="redact-dialog">
      <h3 id="redact-title">确定涂黑 {markCount} 处？</h3>
      <p>
        涂黑会<b>真正删除</b>这些区域里的文字、图片内容和线条，并盖上黑框，不是只遮住。保存前可以用"撤销"恢复；<b>保存后无法恢复</b>，建议先"另存为"一份。
      </p>
      <div class="row">
        <button class="ghost" onclick={() => (redactAsk = false)}>取消</button>
        <!-- svelte-ignore a11y_autofocus -->
        <button class="primary danger-bg" autofocus onclick={applyRedact} data-testid="redact-confirm">涂黑</button>
      </div>
    </div>
  </div>
{/if}

{#if closeAsk}
  <div class="modal-bg">
    <div class="modal wide" role="dialog" aria-modal="true" aria-labelledby="close-title" data-testid="close-dialog">
      <h3 id="close-title">{closeAsk.quit ? "退出前要保存修改吗？" : "关闭前要保存修改吗？"}</h3>
      <p>
        {#if closeAsk.tabs.length === 1}
          「{closeAsk.tabs[0].name}」有未保存的修改。
        {:else}
          以下 {closeAsk.tabs.length} 个文件有未保存的修改：{closeAsk.tabs.map((t) => `「${t.name}」`).join("、")}
        {/if}
      </p>
      <div class="row">
        <button class="ghost" onclick={() => (closeAsk = null)} data-testid="close-cancel">取消</button>
        <button class="ghost" onclick={() => resolveClose(false)} data-testid="close-discard">不保存</button>
        <!-- svelte-ignore a11y_autofocus -->
        <button class="primary" autofocus onclick={() => resolveClose(true)} data-testid="close-save">{closeAsk.tabs.length > 1 ? "全部保存" : "保存"}</button>
      </div>
    </div>
  </div>
{/if}

{#if opening && openingSlow && !pw}
  <div class="modal-bg">
    <div class="modal" data-testid="opening">
      <h3>正在打开「{opening.name}」…</h3>
      <p>文件较大或有损坏时需要多等一会儿。</p>
      <div class="row">
        <button class="ghost" onclick={cancelOpening} disabled={opening.cancelled} data-testid="opening-cancel">取消</button>
      </div>
    </div>
  </div>
{/if}

{#if linkAsk}
  <div class="modal-bg">
    <div class="modal wide" role="dialog" aria-modal="true" aria-labelledby="link-title" data-testid="link-dialog">
      <h3 id="link-title">{linkAsk.url ? "要打开这个链接吗？" : "这个链接不能打开"}</h3>
      <p class="linkurl" data-testid="link-url">{linkAsk.text}</p>
      <p>
        {linkAsk.url
          ? "会用系统默认的浏览器或邮件程序打开。请确认网址是你信任的。"
          : "它指向本机的文件或程序，不是网页。为安全起见，这里不打开。"}
      </p>
      <div class="row">
        <button
          class="ghost"
          onclick={async () => {
            await copyText(linkAsk!.text)
            linkAsk = null
            say("已复制链接地址")
          }}
          data-testid="link-copy">复制地址</button
        >
        <button class="ghost" onclick={() => (linkAsk = null)} data-testid="link-cancel">{linkAsk.url ? "取消" : "关闭"}</button>
        {#if linkAsk.url}
          <!-- svelte-ignore a11y_autofocus -->
          <button class="primary" autofocus onclick={openLinkAsk} data-testid="link-open">打开</button>
        {/if}
      </div>
    </div>
  </div>
{/if}

{#if saveSigAsk}
  <div class="modal-bg">
    <div class="modal wide" role="dialog" aria-modal="true" aria-labelledby="savesig-title" data-testid="savesig-dialog">
      {#if saveSigAsk.reason}
        <h3 id="savesig-title">保存后数字签名会失效</h3>
        <p>「{saveSigAsk.name}」里有 {saveSigAsk.count} 个数字签名。{saveSigAsk.reason}。重写后签名会失效（验签时会显示文件被改动过）。</p>
        <p>如果要保留签名，可以先撤销这些操作再保存。</p>
        <div class="row">
          <!-- svelte-ignore a11y_autofocus -->
          <button class="ghost" autofocus onclick={() => resolveSaveSig(null)} data-testid="savesig-cancel">取消</button>
          <button class="primary danger-bg" onclick={() => resolveSaveSig("full")} data-testid="savesig-full">继续保存</button>
        </div>
      {:else}
        <h3 id="savesig-title">怎样保存带数字签名的文件？</h3>
        <p>「{saveSigAsk.name}」里有 {saveSigAsk.count} 个数字签名。</p>
        <ul class="sigopts">
          <li><b>保留签名</b>：原文件内容原样保留，修改追加在文件末尾，签名仍然有效（签名软件会提示“签名后有修改”）。</li>
          <li><b>重新整理文件</b>：整个文件重写，文件更小，但签名会失效。</li>
        </ul>
        <div class="row">
          <button class="ghost" onclick={() => resolveSaveSig(null)} data-testid="savesig-cancel">取消</button>
          <button class="ghost" onclick={() => resolveSaveSig("full")} data-testid="savesig-full">重新整理文件</button>
          <!-- svelte-ignore a11y_autofocus -->
          <button class="primary" autofocus onclick={() => resolveSaveSig("incremental")} data-testid="savesig-keep">保留签名</button>
        </div>
      {/if}
    </div>
  </div>
{/if}

{#if stampAsk && tab}
  <div class="modal-bg">
    <div class="modal stampdlg" data-testid="stamp-dialog">
      <h3>{stampAsk === "watermark" ? "添加水印" : "添加页码 / 页眉页脚"}<span class="sub">「{tab.name}」</span></h3>
      <div class="stampbody">
        <div class="stampform">
          <StampForm kind={stampAsk} {fonts} disabled={busy} />
          <div class="sline">
            <span class="slab">应用到</span>
            <label><input type="radio" bind:group={stampScope} value="all" /> 全部页面</label>
            <label><input type="radio" bind:group={stampScope} value="current" /> 当前页</label>
            <label><input type="radio" bind:group={stampScope} value="range" data-testid="stamp-range-on" /> 指定页码</label>
            {#if stampScope === "range"}<input class="range" placeholder="如 1-3,5" bind:value={stampRange} data-testid="stamp-range" />{/if}
          </div>
        </div>
        <div class="stamppv">
          <StampPreview render={renderStampPreview} key={stampKey} />
          {#if typeof stampTgt !== "string" && stampTgt.length > 1}
            <div class="pvnav">
              <button onclick={() => (stampPv = Math.max(0, stampPv - 1))} disabled={stampPv <= 0}>‹</button>
              <span>预览第 {stampPvPage + 1} 页（范围内第 {Math.min(stampPv, stampTgt.length - 1) + 1} / {stampTgt.length} 页）</span>
              <button onclick={() => (stampPv = Math.min(stampTgt.length - 1, stampPv + 1))} disabled={stampPv >= stampTgt.length - 1} data-testid="stamp-pv-next">›</button>
            </div>
          {/if}
        </div>
      </div>
      {#if stampErr}<p class="err" data-testid="stamp-err">⚠ {stampErr}</p>{/if}
      <div class="row">
        <span class="hint">添加后可以撤销（Ctrl+Z）；保存后写入文件</span>
        <button class="ghost" onclick={() => (stampAsk = null)} disabled={busy}>取消</button>
        <button class="primary" onclick={applyStamp} disabled={busy || typeof stampTgt === "string"} data-testid="stamp-apply">添加</button>
      </div>
    </div>
  </div>
{/if}

{#if ocrAsk && tab}
  <div class="modal-bg">
    <form
      class="modal wide"
      data-testid="ocr-dialog"
      onsubmit={(e) => {
        e.preventDefault()
        doOcr()
      }}
    >
      <h3>文字识别（OCR）</h3>
      <div class="field">
        <span class="lbl">识别范围</span>
        <div class="radios">
          <label><input type="radio" bind:group={ocrAsk.scope} value="all" data-testid="ocr-all" /> 全部（{tab.bounds.length} 页）</label>
          <label><input type="radio" bind:group={ocrAsk.scope} value="current" data-testid="ocr-current" /> 当前页（第 {tab.page + 1} 页）</label>
          {#if ocrAsk.picked.length}
            <label><input type="radio" bind:group={ocrAsk.scope} value="picked" data-testid="ocr-picked" /> 缩略图里选中的 {ocrAsk.picked.length} 页（第 {rangeText(ocrAsk.picked)} 页）</label>
          {/if}
          <label class="inline">
            <input type="radio" bind:group={ocrAsk.scope} value="range" /> 指定页码
            <input class="range" placeholder="例如 1-3, 5" bind:value={ocrAsk.range} onfocus={() => ocrAsk && (ocrAsk.scope = "range")} data-testid="ocr-range" />
          </label>
        </div>
      </div>
      <div class="field">
        <label for="ocr-dpi">精度</label>
        <select id="ocr-dpi" bind:value={ocrDpi} data-testid="ocr-dpi">
          <option value={200}>标准（200 DPI）</option>
          <option value={300}>高（300 DPI，小字更准，较慢）</option>
        </select>
      </div>
      <div class="field check">
        <label><input type="checkbox" bind:checked={ocrAsk.skip} data-testid="ocr-skip" /> 跳过已有文字的页（本来就有文字的页、已经识别过的页）</label>
      </div>
      <p class="pwhint">识别简体中文、英文和数字。识别后页面看起来不变，文字可以搜索、选择复制；可撤销，保存后写入文件，其他 PDF 软件也能搜索。</p>
      {#if ocrAsk.status && !ocrAsk.status.available}
        <p class="err" data-testid="ocr-missing">⚠ 无法使用文字识别：{ocrAsk.status.error}。请使用完整的发布包（程序目录里要有 ocr 文件夹）。</p>
      {/if}
      {#if ocrAsk.err}<p class="err" data-testid="ocr-err">⚠ {ocrAsk.err}</p>{/if}
      <div class="row">
        <button type="button" class="ghost" style="margin-right:auto" onclick={removeOcr} disabled={busy} title="删除范围内页面上的 OCR 文字层（不影响页面原有的文字）" data-testid="ocr-remove"
          >删除文字层</button
        >
        <button type="button" class="ghost" onclick={() => (ocrAsk = null)} disabled={busy}>取消</button>
        <!-- svelte-ignore a11y_autofocus -->
        <button type="submit" class="primary" autofocus disabled={busy || !ocrAsk.status?.available} data-testid="ocr-go">开始识别</button>
      </div>
    </form>
  </div>
{/if}

{#if ocrRun}
  <div class="modal-bg">
    <div class="modal" data-testid="ocr-progress">
      <h3>正在识别文字…</h3>
      <p>第 {ocrRun.page + 1} 页 · 已完成 {ocrRun.done} / {ocrRun.total} 页</p>
      <div class="bar"><div style="width:{(ocrRun.done / ocrRun.total) * 100}%"></div></div>
      <div class="row">
        <button class="ghost" disabled={ocrRun.cancel} onclick={() => ocrRun && (ocrRun.cancel = true)} data-testid="ocr-cancel"
          >{ocrRun.cancel ? "正在停止…" : "停止（已识别的页保留）"}</button
        >
      </div>
    </div>
  </div>
{/if}

{#if printOpen}
  <div class="modal-bg">
    <form
      class="modal wide"
      data-testid="print-dialog"
      onsubmit={(e) => {
        e.preventDefault()
        doPrint()
      }}
    >
      <h3>打印「{tab?.name}」</h3>
        <div class="field">
          <span class="lbl">页码范围</span>
          <div class="radios">
            <label><input type="radio" bind:group={printOpts.range} value="all" /> 全部（{tab?.bounds.length} 页）</label>
            <label><input type="radio" bind:group={printOpts.range} value="current" /> 当前页（第 {(tab?.page ?? 0) + 1} 页）</label>
            <label class="inline">
              <input type="radio" bind:group={printOpts.range} value="custom" /> 指定页码
              <input
                class="range"
                placeholder="例如 1-3, 5"
                bind:value={printOpts.custom}
                onfocus={() => (printOpts.range = "custom")}
                data-testid="print-range"
              />
            </label>
          </div>
        </div>
        <div class="field">
          <label for="p-dpi">清晰度</label>
          <select id="p-dpi" bind:value={printOpts.dpi}>
            <option value={150}>标准（150 DPI，页数多时更快）</option>
            <option value={200}>较高（200 DPI）</option>
            <option value={300}>高（300 DPI）</option>
          </select>
        </div>
        {#if printError}<p class="err">{printError}</p>{/if}
        <p>下一步会打开打印预览，在里面选择打印机、份数、方向等。</p>
      <div class="row">
        <button type="button" class="ghost" onclick={() => (printOpen = false)}>取消</button>
        <!-- svelte-ignore a11y_autofocus -->
        <button type="submit" class="primary" autofocus data-testid="print-go">打印预览…</button>
      </div>
    </form>
  </div>
{/if}

{#if printing}
  <div class="modal-bg">
    <div class="modal" data-testid="print-progress">
      <h3>正在准备打印…</h3>
      <p>已准备 {printing.done} / {printing.total} 页</p>
      <div class="bar"><div style="width:{(printing.done / printing.total) * 100}%"></div></div>
      <div class="row">
        <button class="ghost" disabled={printing.cancel} onclick={() => printing && (printing.cancel = true)}>{printing.cancel ? "正在取消…" : "取消"}</button>
      </div>
    </div>
  </div>
{/if}

{#if settingsOpen && settingsDraft}
  <div class="modal-bg">
    <form
      class="modal wide"
      data-testid="settings-dialog"
      onsubmit={(e) => {
        e.preventDefault()
        applySettings()
      }}
    >
      <h3>设置</h3>
      <div class="field">
        <label for="s-backup">备份保留天数</label>
        <div>
          <input id="s-backup" type="number" min="0" max="3650" bind:value={settingsDraft.backupDays} data-testid="set-backup" />
          <small>每个文件第一次覆盖保存前会备份到 data\backup，超过这个天数的备份在启动时自动删除；填 0 表示不自动删除。</small>
        </div>
      </div>
      <div class="field">
        <label for="s-zoom">打开文件时的缩放</label>
        <select id="s-zoom" bind:value={settingsDraft.defaultZoom} data-testid="set-zoom">
          <option value="fit-width">适合宽度</option>
          <option value="fit-page">适合页面</option>
          {#each ZOOMS as z (z)}<option value={String(z)}>{z * 100}%</option>{/each}
        </select>
      </div>
      <div class="field">
        <label for="s-step">每次放大 / 缩小</label>
        <select id="s-step" bind:value={settingsDraft.zoomStep}>
          <option value={0.1}>10%</option>
          <option value={0.25}>25%</option>
          <option value={0.5}>50%</option>
        </select>
      </div>
      <div class="field check">
        <label><input type="checkbox" bind:checked={settingsDraft.editMode} /> 启动时进入"编辑文字"模式（不勾选则是"选择"模式）</label>
      </div>
      <div class="field check">
        <label><input type="checkbox" bind:checked={settingsDraft.sidebar} /> 启动时显示左侧面板</label>
      </div>
      <div class="row">
        <button type="button" class="ghost" onclick={() => (settingsOpen = false)}>取消</button>
        <button type="submit" class="primary" data-testid="set-save">保存</button>
      </div>
    </form>
  </div>
{/if}

{#if pw}
  <div class="modal-bg">
    <form
      class="modal"
      onsubmit={(e) => {
        e.preventDefault()
        pw!.resolve(pwValue)
        pw = null
      }}
    >
      <h3>「{pw.name}」{pw.owner ? "有权限限制" : "有密码保护"}</h3>
      {#if pw.owner}<p class="pwhint">修改它的密码或移除限制，需要输入权限密码（也叫所有者密码）。</p>{/if}
      <!-- svelte-ignore a11y_autofocus -->
      <input class="pw" type="password" bind:value={pwValue} placeholder={pw.owner ? "请输入权限密码" : "请输入打开密码"} autofocus data-testid="password" />
      {#if pw.error}<p class="err">{pw.error}</p>{/if}
      <div class="row">
        <button
          type="button"
          class="ghost"
          onclick={() => {
            pw!.resolve(null)
            pw = null
          }}>取消</button
        >
        <button type="submit" class="primary">打开</button>
      </div>
    </form>
  </div>
{/if}

<style>
  .app {
    display: flex;
    flex-direction: column;
    height: 100vh;
  }
  .toolbar {
    display: flex;
    align-items: center;
    gap: 2px;
    padding: 5px 8px;
    background: var(--panel);
    border-bottom: 1px solid var(--line);
    white-space: nowrap;
    flex-wrap: wrap; /* 窗口窄时折成两行，按钮不被挤掉 */
    row-gap: 4px;
  }
  .brand {
    font-weight: 700;
    color: var(--brand);
    margin-right: 8px;
    letter-spacing: 0.5px;
  }
  .sep {
    width: 1px;
    height: 20px;
    background: var(--line);
    margin: 0 5px;
    flex: none;
  }
  .grow {
    flex: 1;
  }
  button.on {
    background: rgba(31, 111, 235, 0.1);
    color: var(--accent);
  }
  .zoom {
    font: inherit;
    font-size: 13px;
    padding: 2px 2px;
    border: 1px solid var(--line);
    border-radius: 4px;
    background: var(--bg);
  }
  .pager {
    display: inline-flex;
    align-items: center;
    gap: 2px;
    font-size: 13px;
    color: var(--muted);
    margin-left: 4px;
  }
  .pager input {
    width: 40px;
    text-align: center;
    font: inherit;
    font-size: 13px;
    padding: 2px;
    border: 1px solid var(--line);
    border-radius: 4px;
  }
  .pager button {
    padding: 2px 7px;
  }
  .seg {
    flex: none;
    display: inline-flex;
    border: 1px solid var(--line);
    border-radius: 5px;
    overflow: hidden;
    margin: 0 4px;
  }
  .seg button {
    border-radius: 0;
    padding: 3px 10px;
  }
  .seg button + button {
    border-left: 1px solid var(--line);
  }
  .menu-wrap {
    position: relative;
  }
  .menu-bg {
    position: fixed;
    inset: 0;
    z-index: 40;
  }
  .menu {
    position: fixed;
    margin-top: 4px;
    z-index: 41;
    width: 380px;
    max-height: 60vh;
    overflow: auto;
    background: var(--bg);
    border: 1px solid var(--line);
    border-radius: 6px;
    box-shadow: 0 8px 24px rgba(0, 0, 0, 0.16);
    padding: 4px;
  }
  .ritem {
    display: flex;
    align-items: center;
  }
  .ropen {
    display: grid;
    flex: 1;
    min-width: 0;
    text-align: left;
    padding: 5px 8px;
  }
  .rx {
    padding: 2px 8px;
    color: var(--muted);
    visibility: hidden;
  }
  .ritem:hover .rx {
    visibility: visible;
  }
  .rclear {
    display: block;
    width: 100%;
    margin-top: 4px;
    padding: 6px 8px;
    border-top: 1px solid var(--line);
    border-radius: 0 0 4px 4px;
    color: var(--muted);
    font-size: 12px;
  }
  .menu span,
  .recent span {
    font-size: 11px;
    color: var(--muted);
    overflow: hidden;
    text-overflow: ellipsis;
  }
  .none {
    margin: 10px;
    color: var(--muted);
    font-size: 13px;
  }
  .body {
    display: flex;
    flex: 1;
    min-height: 0;
  }
  .main {
    position: relative;
    flex: 1;
    min-width: 0;
  }
  .empty {
    flex: 1;
    text-align: center;
    padding-top: 14vh;
    color: var(--muted);
    background: var(--canvas);
    overflow: auto;
  }
  .empty-acts {
    display: flex;
    gap: 8px;
  }
  .tbwrap {
    flex: 1;
    display: flex;
    min-width: 0;
  }
  .tbwrap.hidden {
    display: none;
  }
  .empty h1 {
    color: var(--brand);
    margin-bottom: 4px;
  }
  .recent {
    width: 440px;
    margin: 26px auto 0;
    text-align: left;
    background: var(--bg);
    border: 1px solid var(--line);
    border-radius: 8px;
    padding: 8px;
  }
  .recent h4 {
    margin: 2px 8px 6px;
    font-size: 13px;
    color: var(--text);
  }
  .keys {
    font-size: 12px;
    margin-top: 22px;
  }
  .formbar {
    position: absolute;
    top: 8px;
    right: 22px;
    z-index: 21;
    display: flex;
    align-items: center;
    gap: 10px;
    padding: 3px 10px;
    background: var(--bg);
    border: 1px solid rgba(31, 111, 235, 0.35);
    border-radius: 12px;
    box-shadow: 0 2px 8px rgba(0, 0, 0, 0.12);
    font-size: 12px;
    color: #1f4fa0;
  }
  .formbar label {
    display: flex;
    align-items: center;
    gap: 3px;
    cursor: pointer;
  }
  .redact-bar {
    position: absolute;
    top: 10px;
    left: 50%;
    transform: translateX(-50%);
    z-index: 21;
    display: flex;
    align-items: center;
    gap: 6px;
    padding: 5px 8px;
    background: var(--bg);
    border: 1px solid #e8b4ad;
    border-radius: 6px;
    box-shadow: 0 4px 14px rgba(0, 0, 0, 0.15);
    font-size: 13px;
    white-space: nowrap;
  }
  .redact-bar input {
    width: 130px;
    font: inherit;
    font-size: 13px;
    padding: 2px 6px;
    border: 1px solid var(--line);
    border-radius: 4px;
  }
  .cropbar {
    border-color: var(--line);
  }
  .rb-hint.warn {
    color: var(--warn);
  }
  .ocrpanel {
    position: absolute;
    top: 52px;
    left: 50%;
    transform: translateX(-50%);
    z-index: 21;
    width: min(560px, calc(100% - 32px));
    padding: 10px;
    background: var(--bg);
    border: 1px solid var(--line);
    border-radius: 6px;
    box-shadow: 0 4px 14px rgba(0, 0, 0, 0.15);
  }
  .ocrpanel textarea {
    width: 100%;
    box-sizing: border-box;
    font: inherit;
    font-size: 14px;
    line-height: 1.6;
    padding: 6px 8px;
    border: 1px solid var(--line);
    border-radius: 4px;
    resize: vertical;
  }
  .ocrpanel .row {
    margin-top: 8px;
  }
  .redact-bar input.range {
    width: 90px;
  }
  .rb-hint {
    color: var(--muted);
    font-size: 12px;
  }
  .rb-count {
    color: #b42318;
    font-variant-numeric: tabular-nums;
  }
  .danger-bg {
    background: #b42318;
  }
  .danger-bg:hover:not(:disabled) {
    background: #8f1c13;
  }
  .statusbar {
    display: flex;
    gap: 14px;
    align-items: center;
    padding: 3px 12px;
    font-size: 12px;
    min-height: 26px;
    background: var(--panel);
    border-top: 1px solid var(--line);
    color: var(--muted);
    white-space: nowrap;
    overflow: hidden;
  }
  .statusbar .msg {
    overflow: hidden;
    text-overflow: ellipsis;
  }
  .statusbar .pos {
    margin-left: auto;
    font-variant-numeric: tabular-nums;
  }
  .statusbar .copy {
    padding: 0 8px;
    font-size: 12px;
    color: var(--accent);
  }
  .warn {
    color: var(--warn);
    overflow: hidden;
    text-overflow: ellipsis;
  }
  .modal-bg {
    position: fixed;
    inset: 0;
    background: rgba(0, 0, 0, 0.3);
    display: grid;
    place-items: center;
    z-index: 100;
  }
  .modal {
    background: var(--bg);
    padding: 20px 22px;
    border-radius: 8px;
    width: 320px;
    box-shadow: 0 10px 30px rgba(0, 0, 0, 0.25);
  }
  .modal.stampdlg {
    width: min(920px, calc(100vw - 32px));
    max-height: calc(100vh - 32px);
    overflow-y: auto;
  }
  .stampdlg h3 .sub {
    font-weight: 400;
    color: var(--muted);
    font-size: 13px;
    margin-left: 8px;
  }
  .stampbody {
    display: flex;
    gap: 18px;
    flex-wrap: wrap;
  }
  .stampform {
    flex: 1 1 400px;
    display: flex;
    flex-direction: column;
    gap: 9px;
  }
  .stamppv {
    flex: 1 1 300px;
    display: flex;
    flex-direction: column;
    gap: 6px;
  }
  .pvnav {
    display: flex;
    align-items: center;
    justify-content: center;
    gap: 6px;
    font-size: 13px;
    color: var(--muted);
  }
  .sline {
    display: flex;
    align-items: center;
    gap: 8px;
    flex-wrap: wrap;
  }
  .sline label {
    display: inline-flex;
    align-items: center;
    gap: 4px;
  }
  .slab {
    width: 64px;
    color: var(--muted);
  }
  .sline .range {
    width: 110px;
  }
  .row .hint {
    flex: 1;
    color: var(--muted);
    font-size: 12px;
    align-self: center;
  }
  .pwhint {
    font-size: 13px;
    color: var(--muted);
  }
  .modal.wide {
    width: 460px;
  }
  .opts {
    display: flex;
    flex-direction: column;
    gap: 8px;
    margin: 0 0 16px;
    font-size: 13px;
  }
  .opts label {
    display: flex;
    align-items: center;
    gap: 6px;
  }
  .opts label.off {
    color: var(--muted);
  }
  .crash {
    flex: 1;
    display: grid;
    align-content: center;
    justify-items: center;
    gap: 12px;
    padding: 24px;
    text-align: center;
  }
  .crash p {
    margin: 0;
    max-width: 520px;
    color: var(--muted);
  }
  .crash .lost {
    color: #b42318;
  }
  .crash .row {
    display: flex;
    gap: 10px;
  }
  .modal .linkurl {
    padding: 8px 10px;
    border: 1px solid var(--line);
    border-radius: 6px;
    background: var(--bg);
    color: var(--text);
    overflow-wrap: anywhere;
    max-height: 120px;
    overflow: auto;
    user-select: text;
  }
  .sigopts {
    margin: 0 0 12px;
    padding-left: 20px;
    font-size: 13px;
    line-height: 1.7;
    color: var(--muted);
  }
  .modal h3 {
    margin: 0 0 12px;
    font-size: 15px;
  }
  .modal p {
    margin: 0 0 14px;
    font-size: 13px;
    line-height: 1.7;
    color: var(--muted);
  }
  .pw {
    width: 100%;
    box-sizing: border-box;
    padding: 6px 8px;
    border: 1px solid var(--line);
    border-radius: 4px;
    font-size: 14px;
  }
  .choices {
    display: grid;
    gap: 8px;
  }
  .choice {
    display: grid;
    gap: 2px;
    text-align: left;
    padding: 9px 12px;
    border: 1px solid var(--line);
    background: var(--bg);
  }
  .choice span {
    font-size: 12px;
    color: var(--muted);
  }
  .choice:disabled span {
    color: #a3a8b0;
  }
  .field {
    display: grid;
    grid-template-columns: 130px 1fr;
    gap: 10px;
    align-items: start;
    margin-bottom: 12px;
    font-size: 13px;
  }
  .field > label {
    padding-top: 4px;
  }
  .field input[type="number"],
  .field select {
    font: inherit;
    font-size: 13px;
    padding: 3px 6px;
    border: 1px solid var(--line);
    border-radius: 4px;
    min-width: 120px;
    justify-self: start;
  }
  .field small {
    display: block;
    color: var(--muted);
    font-size: 12px;
    margin-top: 4px;
    line-height: 1.6;
  }
  .field.check {
    grid-template-columns: 1fr;
  }
  .lbl {
    padding-top: 2px;
  }
  .radios {
    display: grid;
    gap: 6px;
  }
  .radios .inline {
    display: flex;
    align-items: center;
    gap: 4px;
  }
  .range {
    width: 120px;
    font: inherit;
    font-size: 13px;
    padding: 2px 6px;
    border: 1px solid var(--line);
    border-radius: 4px;
  }
  .bar {
    height: 6px;
    border-radius: 3px;
    background: var(--line);
    overflow: hidden;
  }
  .bar div {
    height: 100%;
    background: var(--accent);
    transition: width 0.2s;
  }
  .err {
    color: var(--warn);
    font-size: 13px;
    margin: 8px 0 0;
  }
  .row {
    display: flex;
    justify-content: flex-end;
    gap: 8px;
    margin-top: 16px;
  }
</style>
