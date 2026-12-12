<script lang="ts">
  // 工具箱：对磁盘上的 PDF 文件做批量处理（合并、拆分…），结果写成新文件，不改原文件。
  // 文件列表在各个功能之间共用；组件关闭后保持挂载，列表和选项都还在。
  import { dirName, fileName, joinPath, ocrStatus, pickFolder, pickPDFs, readFile, revealInFolder, writeNewFile, inWails, type OcrStatus } from "./backend"
  import type { Engine } from "./engine"
  import { parseRange } from "./print"
  import { hfForm, hfPages, hfSpec, rememberForms, wmForm, wmImage, wmSpec } from "./stamp.svelte"
  import StampForm from "./StampForm.svelte"
  import StampPreview from "./StampPreview.svelte"
  import type { FontChoice } from "./types"

  interface Props {
    engine: Engine
    askPassword: (name: string, error?: string, owner?: boolean) => Promise<string | null>
    /** 打开结果文件（在标签页里） */
    onopen: (path: string) => void
    onclose: () => void
    /** 当前打开的标签页里有路径的文件，可以一键加入 */
    openFiles: string[]
    fonts: FontChoice[]
  }
  let { engine, askPassword, onopen, onclose, openFiles, fonts }: Props = $props()

  type ToolId = "merge" | "split" | "watermark" | "hf" | "compress" | "encrypt" | "ocr"
  interface Row {
    key: number
    path: string // 拖入但拿不到路径时为空
    name: string
    fid: number
    pages: number
    bookmarks: number
    size: number
    encrypted: boolean
    openPassword: boolean
    restricted: boolean
    owner: boolean
    parts?: number | string // 拆分预览：份数，或错误提示
  }
  const TOOLS: { id: ToolId | string; name: string; hint: string; ready: boolean }[] = [
    { id: "merge", name: "合并", hint: "把多个 PDF 按顺序合成一个", ready: true },
    { id: "split", name: "拆分", hint: "按页码范围、每 N 页或书签拆成多个文件", ready: true },
    { id: "watermark", name: "水印", hint: "文字或图片水印，可设透明度、角度、平铺", ready: true },
    { id: "hf", name: "页码 / 页眉页脚", hint: "页码格式、位置、起始页码，页眉页脚文字", ready: true },
    { id: "compress", name: "压缩", hint: "图片降低分辨率、清理冗余、字体子集化", ready: true },
    { id: "encrypt", name: "加密 / 解密", hint: "设置打开密码、权限密码，或移除密码", ready: true },
    { id: "ocr", name: "文字识别（OCR）", hint: "扫描件生成可以搜索、复制的 PDF", ready: true },
  ]

  let tool = $state<ToolId>("merge")
  let rows: Row[] = $state([])
  let nextKey = 1
  let selKey = $state(-1)
  let busy = $state(false)
  let progress = $state("")
  let error = $state("")
  let results: { path: string; pages: number; note?: string }[] = $state([])

  // 合并选项
  let fileBookmarks = $state(true)
  let mergeName = $state("")
  let mergeNameTouched = $state(false)
  let mergeDir = $state("")
  let mergeDirTouched = $state(false)
  // 拆分选项
  let splitMode: "ranges" | "every" | "bookmarks" = $state("ranges")
  let splitRanges = $state("")
  let splitEvery = $state(10)
  let splitDir = $state("") // 空 = 和原文件同一个文件夹

  const stem = (n: string) => n.replace(/\.pdf$/i, "")
  // 文件名里不能有的字符换成下划线，书签标题太长时截短
  const safe = (s: string) => s.replace(/[\\/:*?"<>|\r\n\t]/g, "_").replace(/\s+/g, " ").trim().slice(0, 60) || "无标题"

  // 第一个文件变了，合并结果的默认名称和位置跟着变（用户改过就不动）
  $effect(() => {
    const first = rows[0]
    if (!mergeNameTouched) mergeName = first ? `${stem(first.name)}_合并.pdf` : ""
    if (!mergeDirTouched) mergeDir = rows.find((r) => r.path) ? dirName(rows.find((r) => r.path)!.path) : ""
  })

  // ---------- 文件列表 ----------

  /** 加入文件（按路径）。不是 PDF 的忽略。 */
  export async function addPaths(paths: string[]) {
    for (const p of paths.filter((x) => /\.pdf$/i.test(x))) {
      try {
        await addBytes(await readFile(p), fileName(p), p)
      } catch (e) {
        error = (e as Error).message
      }
    }
  }

  /** 加入文件（按内容；浏览器拖入拿不到路径时用） */
  export async function addBytes(bytes: ArrayBuffer, name: string, path = "") {
    error = ""
    let info = await engine.tbOpen(bytes)
    if (info.needsPassword) {
      let err = ""
      for (;;) {
        const pw = await askPassword(name, err)
        if (pw === null) {
          await engine.tbClose(info.fid)
          error = `没有加入「${name}」（需要密码）`
          return
        }
        const r = await engine.tbAuth(info.fid, pw)
        if (r) {
          info = r
          break
        }
        err = "密码不正确，请重试"
      }
    }
    const { fid, pages, bookmarks, size, encrypted, openPassword, restricted, owner } = info
    const row: Row = { key: nextKey++, path, name, fid, pages, bookmarks, size, encrypted, openPassword, restricted, owner }
    rows.push(row)
    results = []
  }

  async function addDialog() {
    await addPaths(await pickPDFs())
  }

  async function remove(key: number) {
    const i = rows.findIndex((r) => r.key === key)
    if (i < 0) return
    const [r] = rows.splice(i, 1)
    if (selKey === key) selKey = rows[Math.min(i, rows.length - 1)]?.key ?? -1
    await engine.tbClose(r.fid)
  }

  async function clearAll() {
    const old = rows
    rows = []
    selKey = -1
    results = []
    error = ""
    for (const r of old) await engine.tbClose(r.fid)
  }

  function move(key: number, delta: number) {
    const i = rows.findIndex((r) => r.key === key)
    const j = i + delta
    if (i < 0 || j < 0 || j >= rows.length) return
    const [r] = rows.splice(i, 1)
    rows.splice(j, 0, r)
  }

  // 拖动排序
  let dragKey = $state(-1)
  let dropAt = $state(-1) // 放到第几个之前
  function ondragover(e: DragEvent, i: number) {
    if (dragKey < 0) return
    e.preventDefault()
    e.stopPropagation()
    const el = e.currentTarget as HTMLElement
    const r = el.getBoundingClientRect()
    dropAt = e.clientY < r.top + r.height / 2 ? i : i + 1
  }
  function ondrop(e: DragEvent) {
    if (dragKey < 0) return
    e.preventDefault()
    e.stopPropagation()
    const i = rows.findIndex((r) => r.key === dragKey)
    if (i >= 0 && dropAt >= 0) {
      const [r] = rows.splice(i, 1)
      rows.splice(dropAt > i ? dropAt - 1 : dropAt, 0, r)
    }
    dragKey = -1
    dropAt = -1
  }

  // ---------- 拆分 ----------

  // 拆分范围：逗号分隔，每段一个文件；"末" 或省略表示最后一页
  function rangeGroups(text: string, total: number): number[][] | string {
    const items = text.replace(/[，；;、\s]+/g, ",").split(",").filter(Boolean)
    if (!items.length) return "请输入页码范围"
    const groups: number[][] = []
    for (const it of items) {
      const m = it.match(/^(\d*)[-－~～](\d*|末)$/) ?? it.match(/^(\d+)$/)
      if (!m) return `看不懂「${it}」`
      const a = m[1] ? Number(m[1]) : 1
      const b = m.length > 2 ? (m[2] && m[2] !== "末" ? Number(m[2]) : total) : a
      if (a < 1 || b < a) return `「${it}」不对`
      if (a > total) continue // 这个文件没有这些页
      groups.push(Array.from({ length: Math.min(b, total) - a + 1 }, (_, k) => a - 1 + k))
    }
    return groups.length ? groups : "这些页码超出了文件的页数"
  }

  type Plan = { mode: "ranges"; groups: number[][] } | { mode: "every"; n: number } | { mode: "bookmarks" }
  function planFor(r: Row): Plan | string {
    if (splitMode === "every") return splitEvery >= 1 ? { mode: "every", n: Math.floor(splitEvery) } : "每份页数至少是 1"
    if (splitMode === "bookmarks") return r.bookmarks ? { mode: "bookmarks" } : "没有书签"
    const g = rangeGroups(splitRanges, r.pages)
    return typeof g === "string" ? g : { mode: "ranges", groups: g }
  }

  // 拆分预览：每个文件会拆成几份
  let partsSeq = 0
  async function refreshParts() {
    if (tool !== "split") return
    const seq = ++partsSeq
    for (const r of rows) {
      const plan = planFor(r)
      let v: number | string
      if (typeof plan === "string") v = plan
      else {
        try {
          v = (await engine.tbParts(r.fid, plan)).length
        } catch (e) {
          v = (e as Error).message
        }
      }
      if (seq !== partsSeq) return
      r.parts = v
    }
  }
  $effect(() => {
    // 依赖：拆分方式和参数、文件个数
    void [tool, splitMode, splitRanges, splitEvery, rows.length]
    refreshParts()
  })

  // ---------- 执行 ----------

  async function chooseMergeDir() {
    const d = await pickFolder("合并结果保存到")
    if (d) {
      mergeDir = d
      mergeDirTouched = true
    }
  }
  async function chooseSplitDir() {
    const d = await pickFolder("拆分结果保存到")
    if (d) splitDir = d
  }

  async function runMerge() {
    error = ""
    results = []
    let name = mergeName.trim()
    if (!name) return (error = "请填写文件名")
    if (!/\.pdf$/i.test(name)) name += ".pdf"
    name = name.replace(/[\\/:*?"<>|]/g, "_")
    if (!mergeDir) return (error = "请选择保存位置")
    busy = true
    progress = `正在合并 ${rows.length} 个文件…`
    try {
      const t0 = performance.now()
      const r = await engine.tbMerge(
        rows.map((x) => ({ fid: x.fid, name: x.name })),
        fileBookmarks,
      )
      progress = "正在写入…"
      const path = await writeNewFile(joinPath(mergeDir, name), r.bytes)
      results = [{ path, pages: r.pages }]
      progress = `合并完成：${r.pages} 页，用时 ${((performance.now() - t0) / 1000).toFixed(1)} 秒`
    } catch (e) {
      error = (e as Error).message
      progress = ""
    } finally {
      busy = false
    }
  }

  async function runSplit() {
    error = ""
    results = []
    const todo = rows.map((r) => ({ r, plan: planFor(r) }))
    const bad = todo.find((x) => typeof x.plan === "string")
    if (bad) return (error = `「${bad.r.name}」：${bad.plan}`)
    const noPath = rows.find((r) => !r.path)
    if (!splitDir && noPath) return (error = `「${noPath.name}」不知道原来在哪个文件夹，请选择保存位置`)
    busy = true
    const t0 = performance.now()
    try {
      for (const [k, { r, plan }] of todo.entries()) {
        progress = rows.length > 1 ? `正在拆分第 ${k + 1} / ${rows.length} 个文件「${r.name}」…` : `正在拆分「${r.name}」…`
        const { parts } = await engine.tbSplit(r.fid, plan as Plan)
        const dir = splitDir || dirName(r.path)
        for (const p of parts) {
          const path = await writeNewFile(joinPath(dir, `${stem(r.name)}_${safe(p.label)}.pdf`), p.bytes)
          results.push({ path, pages: p.pages })
        }
      }
      progress = `拆分完成：生成 ${results.length} 个文件，用时 ${((performance.now() - t0) / 1000).toFixed(1)} 秒`
    } catch (e) {
      error = (e as Error).message
      progress = results.length ? `已生成 ${results.length} 个文件后出错` : ""
    } finally {
      busy = false
    }
  }

  // ---------- 水印、页码 / 页眉页脚 ----------
  let stampScope: "all" | "range" = $state("all")
  let stampRange = $state("")
  const isStamp = $derived(tool === "watermark" || tool === "hf")
  /** 这个文件要加的页（从 0 开始）；页码范围不对时返回错误文字 */
  function stampPages(r: Row): number[] | string {
    let pages = Array.from({ length: r.pages }, (_, k) => k)
    if (stampScope === "range") {
      const p = parseRange(stampRange, r.pages)
      if (!p) return stampRange.trim() ? `页码范围「${stampRange}」不对` : "请输入页码范围"
      pages = p
    }
    if (tool === "hf") pages = hfPages(pages)
    return pages.length ? pages : "范围里没有页面"
  }
  const pvRow = $derived(rows.find((r) => r.key === selKey) ?? rows[0])
  const pvKey = $derived(
    JSON.stringify([tool, pvRow?.fid, stampScope, stampRange, tool === "watermark" ? wmForm : hfForm]),
  )
  async function renderPreview(): Promise<Uint8Array | null> {
    const r = pvRow
    if (!r || !isStamp) return null
    const pages = stampPages(r)
    if (typeof pages === "string") throw new Error(pages)
    const spec = tool === "hf" ? hfSpec(r.name, pages.length) : wmSpec()
    return (await engine.tbPreview(r.fid, pages[0], tool as "watermark" | "hf", spec, 0.8, await wmImage())).bytes
  }

  async function runStamp() {
    error = ""
    results = []
    const kind = tool as "watermark" | "hf"
    const todo = rows.map((r) => ({ r, pages: stampPages(r) }))
    const bad = todo.find((x) => typeof x.pages === "string")
    if (bad) return (error = `「${bad.r.name}」：${bad.pages}`)
    const noPath = rows.find((r) => !r.path)
    if (!splitDir && noPath) return (error = `「${noPath.name}」不知道原来在哪个文件夹，请选择保存位置`)
    busy = true
    const t0 = performance.now()
    let encrypted = 0
    try {
      for (const [k, { r, pages }] of todo.entries()) {
        progress = rows.length > 1 ? `正在处理第 ${k + 1} / ${rows.length} 个文件「${r.name}」…` : `正在处理「${r.name}」…`
        const list = pages as number[]
        const spec = kind === "hf" ? hfSpec(r.name, list.length) : wmSpec()
        const out = await engine.tbStamp(r.fid, list, kind, spec, await wmImage())
        if (out.encrypted) encrypted++
        const path = await writeNewFile(joinPath(splitDir || dirName(r.path), `${stem(r.name)}_${kind === "hf" ? "页码" : "水印"}.pdf`), out.bytes)
        results.push({ path, pages: r.pages })
      }
      rememberForms()
      progress =
        `完成：生成 ${results.length} 个文件，用时 ${((performance.now() - t0) / 1000).toFixed(1)} 秒` + (encrypted ? `（${encrypted} 个原文件有密码，生成的文件没有密码）` : "")
    } catch (e) {
      error = (e as Error).message
      progress = results.length ? `已生成 ${results.length} 个文件后出错` : ""
    } finally {
      busy = false
    }
  }

  // ---------- 压缩 ----------
  const LEVELS = [
    { id: "high", name: "清晰", hint: "图片 150 DPI（推荐，打印、屏幕看都清楚）", dpi: 150, quality: 80 },
    { id: "mid", name: "较小", hint: "图片 100 DPI（适合屏幕阅读、发邮件）", dpi: 100, quality: 65 },
    { id: "low", name: "最小", hint: "图片 72 DPI（体积最小，放大会模糊）", dpi: 72, quality: 50 },
    { id: "none", name: "不处理图片", hint: "只清理冗余对象、字体子集化，内容完全不变", dpi: 0, quality: 80 },
  ]
  let level = $state("high")
  const fmtSize = (n: number) => (n >= 1024 * 1024 ? `${(n / 1024 / 1024).toFixed(1)} MB` : `${Math.max(1, Math.round(n / 1024))} KB`)

  async function runCompress() {
    error = ""
    results = []
    const noPath = rows.find((r) => !r.path)
    if (!splitDir && noPath) return (error = `「${noPath.name}」不知道原来在哪个文件夹，请选择保存位置`)
    const lv = LEVELS.find((l) => l.id === level)!
    busy = true
    const t0 = performance.now()
    let before = 0
    let after = 0
    let skipped = 0
    try {
      for (const [k, r] of rows.entries()) {
        progress = rows.length > 1 ? `正在压缩第 ${k + 1} / ${rows.length} 个文件「${r.name}」…` : `正在压缩「${r.name}」…`
        const out = await engine.tbCompress(r.fid, { dpi: lv.dpi, quality: lv.quality })
        if (out.after >= out.before * 0.98) {
          skipped++
          continue // 没变小就不生成
        }
        before += out.before
        after += out.after
        const path = await writeNewFile(joinPath(splitDir || dirName(r.path), `${stem(r.name)}_压缩.pdf`), out.bytes)
        results.push({ path, pages: r.pages, note: `${fmtSize(out.before)} → ${fmtSize(out.after)}，减少 ${Math.round((1 - out.after / out.before) * 100)}%` })
      }
      const t = ((performance.now() - t0) / 1000).toFixed(1)
      progress = results.length
        ? `完成：${results.length} 个文件共 ${fmtSize(before)} → ${fmtSize(after)}，减少 ${Math.round((1 - after / before) * 100)}%，用时 ${t} 秒` +
          (skipped ? `；${skipped} 个文件压缩不了（已经很小），没有生成` : "")
        : `这些文件已经很小，压缩后没有变小，没有生成新文件`
    } catch (e) {
      error = (e as Error).message
      progress = results.length ? `已生成 ${results.length} 个文件后出错` : ""
    } finally {
      busy = false
    }
  }

  // ---------- 加密 / 解密 ----------
  let encMode: "protect" | "unprotect" = $state("protect")
  let userPw = $state("")
  let userPw2 = $state("")
  let ownerPw = $state("")
  let ownerPw2 = $state("")
  let permPrint = $state(true)
  let permCopy = $state(false)
  let permEdit = $state(false)
  let permAnnot = $state(false)
  let encMethod: "aes-256" | "aes-128" | "rc4-128" = $state("aes-256")
  let showPw = $state(false)
  const limited = $derived(!(permPrint && permCopy && permEdit && permAnnot))

  function protectError(): string {
    if (!userPw && !ownerPw) return "打开密码和权限密码至少要设一个"
    if (userPw !== userPw2) return "两次输入的打开密码不一样"
    if (ownerPw !== ownerPw2) return "两次输入的权限密码不一样"
    if (limited && !ownerPw) return "限制了权限，需要设置权限密码（否则谁都能解除限制）"
    if (userPw && userPw === ownerPw) return "权限密码不能和打开密码相同"
    if (/[,=]/.test(userPw + ownerPw)) return "密码里不能有逗号和等号"
    return ""
  }

  /** 有权限限制、还没输入过权限密码的文件，先问权限密码；用户取消返回 false */
  async function ensureOwner(r: Row): Promise<boolean> {
    if (r.owner) return true
    let err = ""
    for (;;) {
      const p = await askPassword(r.name, err, true)
      if (p === null) return false
      const info = await engine.tbAuthOwner(r.fid, p)
      if (info) {
        r.owner = true
        return true
      }
      err = "权限密码不正确，请重试"
    }
  }

  async function runEncrypt() {
    error = ""
    results = []
    if (encMode === "protect") {
      const e = protectError()
      if (e) return (error = e)
    }
    const noPath = rows.find((r) => !r.path)
    if (!splitDir && noPath) return (error = `「${noPath.name}」不知道原来在哪个文件夹，请选择保存位置`)
    busy = true
    let notEncrypted = 0
    let cancelled = 0
    try {
      for (const [k, r] of rows.entries()) {
        progress = rows.length > 1 ? `正在处理第 ${k + 1} / ${rows.length} 个文件「${r.name}」…` : `正在处理「${r.name}」…`
        if (encMode === "unprotect" && !r.encrypted) {
          notEncrypted++
          continue
        }
        if (!(await ensureOwner(r))) {
          cancelled++
          continue
        }
        const out =
          encMode === "protect"
            ? await engine.tbProtect(r.fid, {
                userPassword: userPw,
                ownerPassword: ownerPw,
                print: permPrint,
                copy: permCopy,
                edit: permEdit,
                annotate: permAnnot,
                method: encMethod,
              })
            : await engine.tbUnprotect(r.fid)
        const path = await writeNewFile(joinPath(splitDir || dirName(r.path), `${stem(r.name)}_${encMode === "protect" ? "加密" : "解密"}.pdf`), out.bytes)
        results.push({ path, pages: r.pages, note: encMode === "protect" ? (userPw ? "需要打开密码" : "打开不要密码，有权限限制") : "没有密码和限制" })
      }
      const extra = [notEncrypted ? `${notEncrypted} 个文件本来就没有加密` : "", cancelled ? `${cancelled} 个文件没输入权限密码，跳过` : ""].filter(Boolean).join("；")
      progress = `完成：生成 ${results.length} 个文件` + (extra ? `（${extra}）` : "")
    } catch (e) {
      error = (e as Error).message
      progress = results.length ? `已生成 ${results.length} 个文件后出错` : ""
    } finally {
      busy = false
    }
  }

  // ---------- 文字识别（OCR） ----------
  let ocrDpi = $state(200)
  let ocrSkip = $state(true)
  let ocrStop = $state(false)
  let ocrSt = $state<OcrStatus | null>(null)
  $effect(() => {
    if (tool === "ocr" && !ocrSt)
      ocrStatus()
        .then((st) => (ocrSt = st))
        .catch((e) => (ocrSt = { available: false, loaded: false, error: (e as Error).message }))
  })

  async function runOcr() {
    error = ""
    results = []
    const noPath = rows.find((r) => !r.path)
    if (!splitDir && noPath) return (error = `「${noPath.name}」不知道原来在哪个文件夹，请选择保存位置`)
    busy = true
    ocrStop = false
    const t0 = performance.now()
    let skipped = 0
    let pages = 0
    let stopped = false
    try {
      progress = "正在加载文字识别模型…"
      const st = await ocrStatus(true)
      if (st.error) throw new Error(st.error)
      for (const [k, r] of rows.entries()) {
        if (ocrStop) break
        const head = rows.length > 1 ? `第 ${k + 1} / ${rows.length} 个文件「${r.name}」：` : `「${r.name}」：`
        progress = head + "检查页面…"
        const states = await engine.tbOcrStates(r.fid)
        const todo = states.flatMap((s, i) => (!ocrSkip || s === "none" ? [i] : []))
        if (!todo.length) {
          skipped++
          continue
        }
        for (const [j, p] of todo.entries()) {
          if (ocrStop) break
          progress = head + `正在识别第 ${j + 1} / ${todo.length} 页…`
          await engine.tbOcrPage(r.fid, p, ocrDpi)
        }
        if (ocrStop) {
          // 停在文件中间：这个文件不生成
          await engine.tbOcrAbort(r.fid)
          stopped = true
          break
        }
        progress = head + "正在写入…"
        const out = await engine.tbOcrFinish(r.fid)
        const path = await writeNewFile(joinPath(splitDir || dirName(r.path), `${stem(r.name)}_OCR.pdf`), out.bytes)
        pages += out.pages
        results.push({ path, pages: r.pages, note: `识别了 ${out.pages} 页，${out.chars} 个字` })
      }
      const t = ((performance.now() - t0) / 1000).toFixed(1)
      const extra = [skipped ? `${skipped} 个文件已经有文字，没有生成` : "", stopped || ocrStop ? "已停止，正在识别的文件没有生成" : ""].filter(Boolean).join("；")
      progress = (results.length ? `完成：生成 ${results.length} 个文件，识别 ${pages} 页，用时 ${t} 秒` : "没有生成文件") + (extra ? `（${extra}）` : "")
    } catch (e) {
      error = (e as Error).message
      progress = results.length ? `已生成 ${results.length} 个文件后出错` : ""
    } finally {
      busy = false
      ocrStop = false
    }
  }

  const HEAD: Record<ToolId, [string, string]> = {
    merge: ["合并 PDF", "按列表顺序把文件合成一个新文件。拖动或用 ↑↓ 调整顺序。"],
    split: ["拆分 PDF", "列表里的每个文件都按下面的方式拆分，每份生成一个新文件。原文件不会改动。"],
    watermark: ["加水印", "给列表里的每个文件加上同样的水印，生成新文件。原文件不会改动。"],
    hf: ["页码 / 页眉页脚", "给列表里的每个文件加页码和页眉页脚，生成新文件。原文件不会改动。"],
    compress: ["压缩 PDF", "降低图片分辨率、去掉冗余数据、只保留用到的字形，生成更小的新文件。原文件不会改动。"],
    encrypt: ["加密 / 解密", "给文件设置打开密码、权限限制，或者移除它们，生成新文件。原文件不会改动。"],
    ocr: ["文字识别（OCR）", "识别扫描件里的文字，给每个文件生成一个可以搜索、复制的新文件，页面看起来不变。原文件不会改动。"],
  }
  const RUN: Record<ToolId, string> = { merge: "合并", split: "拆分", watermark: "加水印", hf: "加页码 / 页眉页脚", compress: "压缩", encrypt: "加密", ocr: "开始识别" }

  const totalPages = $derived(rows.reduce((s, r) => s + r.pages, 0))
  const canRun = $derived(!busy && (tool === "merge" ? rows.length >= 2 : rows.length >= 1) && (tool !== "ocr" || !!ocrSt?.available))
  const addable = $derived(openFiles.filter((p) => !rows.some((r) => r.path.toLowerCase() === p.toLowerCase())))
</script>

<div class="tb" data-testid="toolbox">
  <nav class="tools">
    <h3>工具箱</h3>
    {#each TOOLS as t (t.id)}
      <button
        class="tool"
        class:on={tool === t.id}
        disabled={!t.ready || busy}
        title={t.hint}
        onclick={() => {
          tool = t.id as ToolId
          results = []
          error = ""
          progress = ""
        }}
        data-testid={"tb-" + t.id}
      >
        <b>{t.name}</b><span>{t.hint}</span>
      </button>
    {/each}
    <span class="grow"></span>
    <button class="ghost back" onclick={onclose} data-testid="tb-close">返回</button>
  </nav>

  <section class="work">
    <div class="head">
      <h2>{HEAD[tool][0]}</h2>
      <p class="muted">{HEAD[tool][1]}</p>
    </div>

    <div class="files">
      <div class="fbar">
        <button class="ghost" onclick={addDialog} disabled={busy} data-testid="tb-add">添加文件…</button>
        {#if addable.length}
          <button class="ghost" onclick={() => addPaths(addable)} disabled={busy} title={addable.join("\n")} data-testid="tb-add-open"
            >添加已打开的文件（{addable.length}）</button
          >
        {/if}
        <span class="grow"></span>
        {#if rows.length}
          <span class="muted">{rows.length} 个文件，共 {totalPages} 页</span>
          <button onclick={clearAll} disabled={busy} data-testid="tb-clear">清空</button>
        {/if}
      </div>
      <!-- svelte-ignore a11y_no_static_element_interactions -->
      <div class="list" ondragover={(e) => dragKey >= 0 && e.preventDefault()} ondrop={ondrop} data-testid="tb-list">
        {#each rows as r, i (r.key)}
          <!-- svelte-ignore a11y_click_events_have_key_events, a11y_no_noninteractive_element_interactions -->
          <div
            class="row"
            class:sel={selKey === r.key}
            class:before={dropAt === i}
            class:after={dropAt === i + 1 && i === rows.length - 1}
            class:dragging={dragKey === r.key}
            draggable={!busy}
            ondragstart={(e) => {
              dragKey = r.key
              e.dataTransfer!.effectAllowed = "move"
              e.dataTransfer!.setData("text/plain", r.name)
            }}
            ondragend={() => {
              dragKey = -1
              dropAt = -1
            }}
            ondragover={(e) => ondragover(e, i)}
            onclick={() => (selKey = r.key)}
            role="listitem"
            data-testid="tb-row"
          >
            <span class="num">{i + 1}</span>
            <span class="fname" title={r.path || r.name}><b>{r.name}</b><small>{r.path ? dirName(r.path) : "（拖入的文件，不知道原位置）"}</small></span>
            <span class="meta">
              {r.pages} 页{r.bookmarks ? ` · ${r.bookmarks} 个书签` : ""}{tool === "compress" ? ` · ${fmtSize(r.size)}` : ""}
              {#if r.openPassword}<span class="badge" title="打开时要输入密码">有打开密码</span>{/if}
              {#if r.restricted}<span class="badge" title="不能打印、复制或修改等">{r.owner ? "有权限限制（已输入权限密码）" : "有权限限制"}</span>{/if}
              {#if tool === "split" && r.parts !== undefined}
                <em class:bad={typeof r.parts === "string"} data-testid="tb-parts">{typeof r.parts === "string" ? r.parts : `→ ${r.parts} 份`}</em>
              {/if}
            </span>
            <span class="acts">
              <button onclick={(e) => (e.stopPropagation(), move(r.key, -1))} disabled={busy || i === 0} title="上移" aria-label="上移" data-testid="tb-up">↑</button>
              <button onclick={(e) => (e.stopPropagation(), move(r.key, 1))} disabled={busy || i === rows.length - 1} title="下移" aria-label="下移" data-testid="tb-down"
                >↓</button
              >
              <button onclick={(e) => (e.stopPropagation(), remove(r.key))} disabled={busy} title="从列表中移除（不删除文件）" aria-label="移除" data-testid="tb-remove"
                >×</button
              >
            </span>
          </div>
        {:else}
          <div class="drop-hint">
            <p>把 PDF 文件拖到这里，或点「添加文件…」</p>
            <p class="muted">可以一次加入多个文件</p>
          </div>
        {/each}
      </div>
    </div>

    <div class="opts">
      {#if tool === "merge"}
        <label class="ck"><input type="checkbox" bind:checked={fileBookmarks} data-testid="tb-filebm" /> 为每个文件加一个书签（以文件名为标题，原有书签放在它下面）</label>
        <div class="line">
          <span class="lab">文件名</span>
          <input class="name" bind:value={mergeName} oninput={() => (mergeNameTouched = true)} data-testid="tb-merge-name" />
        </div>
        <div class="line">
          <span class="lab">保存到</span>
          <span class="dir" title={mergeDir}>{mergeDir || "（请选择）"}</span>
          <button class="ghost" onclick={chooseMergeDir} disabled={busy} data-testid="tb-merge-dir">更改…</button>
        </div>
      {:else if isStamp}
        <div class="stamp">
          <div class="sform">
            <StampForm kind={tool as "watermark" | "hf"} {fonts} disabled={busy} />
            <div class="line">
              <span class="lab">应用到</span>
              <label><input type="radio" bind:group={stampScope} value="all" disabled={busy} /> 全部页面</label>
              <label><input type="radio" bind:group={stampScope} value="range" disabled={busy} data-testid="tb-stamp-range-on" /> 指定页码</label>
              {#if stampScope === "range"}<input class="n2" placeholder="如 1-3,5" bind:value={stampRange} data-testid="tb-stamp-range" />{/if}
            </div>
            <div class="line">
              <span class="lab">保存到</span>
              <span class="dir" title={splitDir}>{splitDir || "和原文件同一个文件夹"}</span>
              <button class="ghost" onclick={chooseSplitDir} disabled={busy} data-testid="tb-stamp-dir">更改…</button>
              {#if splitDir}<button onclick={() => (splitDir = "")} disabled={busy}>恢复默认</button>{/if}
            </div>
            <p class="muted small">文件名为「原文件名_{tool === "hf" ? "页码" : "水印"}.pdf」；已有同名文件时自动加编号，不会覆盖。</p>
          </div>
          <div class="spv">
            {#if pvRow}
              <span class="muted small">预览：{pvRow.name}（点列表里的文件切换）</span>
              <StampPreview render={renderPreview} key={pvKey} />
            {:else}
              <span class="muted small">加入文件后在这里预览</span>
            {/if}
          </div>
        </div>
      {:else if tool === "compress"}
        <div class="levels">
          {#each LEVELS as l (l.id)}
            <label class="lv" class:on={level === l.id}>
              <input type="radio" bind:group={level} value={l.id} disabled={busy} data-testid={"tb-level-" + l.id} />
              <b>{l.name}</b><span>{l.hint}</span>
            </label>
          {/each}
        </div>
        <p class="muted small">带透明背景的图片（如红章）、黑白扫描图不处理；原来就很小、压缩后没有变小的文件不生成。原文件有密码的，压缩后保留原来的密码。</p>
        <div class="line">
          <span class="lab">保存到</span>
          <span class="dir" title={splitDir}>{splitDir || "和原文件同一个文件夹"}</span>
          <button class="ghost" onclick={chooseSplitDir} disabled={busy} data-testid="tb-compress-dir">更改…</button>
          {#if splitDir}<button onclick={() => (splitDir = "")} disabled={busy}>恢复默认</button>{/if}
        </div>
        <p class="muted small">文件名为「原文件名_压缩.pdf」；已有同名文件时自动加编号，不会覆盖。</p>
      {:else if tool === "ocr"}
        <div class="line">
          <span class="lab">精度</span>
          <select bind:value={ocrDpi} disabled={busy} data-testid="tb-ocr-dpi">
            <option value={200}>标准（200 DPI）</option>
            <option value={300}>高（300 DPI，小字更准，较慢）</option>
          </select>
        </div>
        <label class="ck"><input type="checkbox" bind:checked={ocrSkip} disabled={busy} data-testid="tb-ocr-skip" /> 跳过已有文字的页（本来就有文字的页、已经识别过的页）；全部页都有文字的文件不生成</label>
        <p class="muted small">识别简体中文、英文和数字，每页几秒钟。原文件有密码的，生成的文件保留原来的密码。</p>
        {#if ocrSt && !ocrSt.available}<p class="err" data-testid="tb-ocr-missing">⚠ 无法使用文字识别：{ocrSt.error}。请使用完整的发布包（程序目录里要有 ocr 文件夹）。</p>{/if}
        <div class="line">
          <span class="lab">保存到</span>
          <span class="dir" title={splitDir}>{splitDir || "和原文件同一个文件夹"}</span>
          <button class="ghost" onclick={chooseSplitDir} disabled={busy} data-testid="tb-ocr-dir">更改…</button>
          {#if splitDir}<button onclick={() => (splitDir = "")} disabled={busy}>恢复默认</button>{/if}
        </div>
        <p class="muted small">文件名为「原文件名_OCR.pdf」；已有同名文件时自动加编号，不会覆盖。</p>
      {:else if tool === "encrypt"}
        <div class="line">
          <span class="lab">操作</span>
          <label><input type="radio" bind:group={encMode} value="protect" disabled={busy} data-testid="tb-enc-protect" /> 设置密码</label>
          <label><input type="radio" bind:group={encMode} value="unprotect" disabled={busy} data-testid="tb-enc-unprotect" /> 移除密码和权限限制</label>
        </div>
        {#if encMode === "protect"}
          <div class="pwgrid">
            <span class="lab">打开密码</span>
            <input type={showPw ? "text" : "password"} bind:value={userPw} placeholder="打开文件时要输入；可不设" autocomplete="new-password" disabled={busy} data-testid="tb-user-pw" />
            <input type={showPw ? "text" : "password"} bind:value={userPw2} placeholder="再输入一次" autocomplete="new-password" disabled={busy} data-testid="tb-user-pw2" />
            <span class="lab">权限密码</span>
            <input type={showPw ? "text" : "password"} bind:value={ownerPw} placeholder="解除下面的限制时要输入" autocomplete="new-password" disabled={busy} data-testid="tb-owner-pw" />
            <input type={showPw ? "text" : "password"} bind:value={ownerPw2} placeholder="再输入一次" autocomplete="new-password" disabled={busy} data-testid="tb-owner-pw2" />
          </div>
          <div class="line">
            <span class="lab"></span>
            <label><input type="checkbox" bind:checked={showPw} /> 显示密码</label>
          </div>
          <div class="line">
            <span class="lab">允许</span>
            <label><input type="checkbox" bind:checked={permPrint} disabled={busy} data-testid="tb-perm-print" /> 打印</label>
            <label><input type="checkbox" bind:checked={permCopy} disabled={busy} data-testid="tb-perm-copy" /> 复制文字和图片</label>
            <label><input type="checkbox" bind:checked={permEdit} disabled={busy} data-testid="tb-perm-edit" /> 修改内容、增删页面</label>
            <label><input type="checkbox" bind:checked={permAnnot} disabled={busy} data-testid="tb-perm-annot" /> 批注、填写表单</label>
          </div>
          <div class="line">
            <span class="lab">加密方式</span>
            <select bind:value={encMethod} disabled={busy}>
              <option value="aes-256">AES 256 位（推荐，Acrobat 9 / 福昕 / WPS 及以后都能打开）</option>
              <option value="aes-128">AES 128 位（兼容 Acrobat 7 以后）</option>
              <option value="rc4-128">RC4 128 位（兼容很老的软件，安全性较弱）</option>
            </select>
          </div>
          <p class="muted small">
            权限限制要靠阅读软件遵守，并不能真正阻止别人复制，打开密码才是真正的加密。{limited ? "限制了权限时必须设权限密码。" : ""}请记住密码：忘记了就打不开，本程序也无法找回。
          </p>
        {:else}
          <p class="muted small">有打开密码的文件在加入列表时已经输入过密码；只有权限限制的文件，处理时会要求输入权限密码。没有加密的文件会跳过。</p>
        {/if}
        <div class="line">
          <span class="lab">保存到</span>
          <span class="dir" title={splitDir}>{splitDir || "和原文件同一个文件夹"}</span>
          <button class="ghost" onclick={chooseSplitDir} disabled={busy} data-testid="tb-enc-dir">更改…</button>
          {#if splitDir}<button onclick={() => (splitDir = "")} disabled={busy}>恢复默认</button>{/if}
        </div>
        <p class="muted small">文件名为「原文件名_{encMode === "protect" ? "加密" : "解密"}.pdf」；已有同名文件时自动加编号，不会覆盖。</p>
      {:else}
        <div class="line">
          <span class="lab">拆分方式</span>
          <label><input type="radio" bind:group={splitMode} value="ranges" data-testid="tb-mode-ranges" /> 按页码范围</label>
          <label><input type="radio" bind:group={splitMode} value="every" data-testid="tb-mode-every" /> 每 N 页一份</label>
          <label><input type="radio" bind:group={splitMode} value="bookmarks" data-testid="tb-mode-bookmarks" /> 按第一级书签</label>
        </div>
        <div class="line">
          {#if splitMode === "ranges"}
            <span class="lab"></span>
            <input class="name" placeholder="如 1-3, 5, 10-末" bind:value={splitRanges} data-testid="tb-ranges" />
            <span class="muted">逗号分隔，每段生成一个文件</span>
          {:else if splitMode === "every"}
            <span class="lab"></span>
            每 <input class="n" type="number" min="1" bind:value={splitEvery} data-testid="tb-every" /> 页一个文件
          {:else}
            <span class="lab"></span>
            <span class="muted">每个第一级书签生成一个文件，文件名用书签标题；第一个书签之前的页放在「开头」里</span>
          {/if}
        </div>
        <div class="line">
          <span class="lab">保存到</span>
          <span class="dir" title={splitDir}>{splitDir || "和原文件同一个文件夹"}</span>
          <button class="ghost" onclick={chooseSplitDir} disabled={busy} data-testid="tb-split-dir">更改…</button>
          {#if splitDir}<button onclick={() => (splitDir = "")} disabled={busy}>恢复默认</button>{/if}
        </div>
        <p class="muted small">文件名为「原文件名_第1-3页.pdf」这样的格式；已有同名文件时自动加编号，不会覆盖。</p>
      {/if}
      <div class="run">
        <button class="primary" onclick={tool === "merge" ? runMerge : tool === "split" ? runSplit : tool === "compress" ? runCompress : tool === "encrypt" ? runEncrypt : tool === "ocr" ? runOcr : runStamp} disabled={!canRun} data-testid="tb-run">
          {tool === "encrypt" && encMode === "unprotect" ? "移除密码" : RUN[tool]}
        </button>
        {#if tool === "ocr" && busy}<button onclick={() => (ocrStop = true)} disabled={ocrStop} data-testid="tb-ocr-stop">{ocrStop ? "正在停止…" : "停止"}</button>{/if}
        {#if tool === "merge" && rows.length === 1}<span class="muted">再加一个文件才能合并</span>{/if}
        {#if progress}<span class="progress" data-testid="tb-progress">{progress}</span>{/if}
        {#if error}<span class="err" data-testid="tb-error">⚠ {error}</span>{/if}
      </div>
    </div>

    {#if results.length}
      <div class="results" data-testid="tb-results">
        <h4>生成的文件</h4>
        {#each results as r (r.path)}
          <div class="res" data-testid="tb-result">
            <span class="fname" title={r.path}><b>{fileName(r.path)}</b><small>{r.pages} 页{r.note ? ` · ${r.note}` : ""} · {dirName(r.path)}</small></span>
            <button class="ghost" onclick={() => onopen(r.path)} data-testid="tb-open">打开</button>
            {#if inWails()}<button class="ghost" onclick={() => revealInFolder(r.path)}>在文件夹中显示</button>{/if}
          </div>
        {/each}
      </div>
    {/if}
  </section>
</div>

<style>
  .tb {
    flex: 1;
    display: flex;
    min-height: 0;
    background: var(--canvas);
  }
  .tools {
    width: 200px;
    flex: none;
    display: flex;
    flex-direction: column;
    gap: 2px;
    padding: 12px 8px;
    background: var(--panel);
    border-right: 1px solid var(--line);
    overflow-y: auto;
  }
  .tools h3 {
    margin: 0 6px 8px;
    font-size: 15px;
  }
  .tool {
    display: flex;
    flex-direction: column;
    align-items: flex-start;
    text-align: left;
    padding: 7px 10px;
    white-space: normal;
  }
  .tool span {
    font-size: 12px;
    color: var(--muted);
  }
  .tool:disabled span {
    color: #a3a8b0;
  }
  .tool.on {
    background: rgba(31, 111, 235, 0.1);
  }
  .tool.on b {
    color: var(--accent);
  }
  .grow {
    flex: 1;
  }
  .back {
    align-self: stretch;
  }
  .work {
    flex: 1;
    min-width: 0;
    overflow-y: auto;
    padding: 16px 24px 24px;
    display: flex;
    flex-direction: column;
    gap: 12px;
    max-width: 900px;
  }
  .head h2 {
    margin: 0 0 4px;
    font-size: 18px;
  }
  .head p {
    margin: 0;
  }
  .muted {
    color: var(--muted);
    font-size: 13px;
  }
  .small {
    font-size: 12px;
    margin: 0;
  }
  .files {
    background: var(--bg);
    border: 1px solid var(--line);
    border-radius: 6px;
    display: flex;
    flex-direction: column;
  }
  .fbar {
    display: flex;
    align-items: center;
    gap: 6px;
    padding: 6px 8px;
    border-bottom: 1px solid var(--line);
  }
  .list {
    min-height: 120px;
    max-height: 45vh;
    overflow-y: auto;
  }
  .row {
    display: flex;
    align-items: center;
    gap: 10px;
    padding: 6px 8px;
    border-bottom: 1px solid #eceef1;
    cursor: grab;
    position: relative;
  }
  .row.sel {
    background: rgba(31, 111, 235, 0.07);
  }
  .row.dragging {
    opacity: 0.4;
  }
  .row.before::before,
  .row.after::after {
    content: "";
    position: absolute;
    left: 0;
    right: 0;
    height: 2px;
    background: var(--accent);
  }
  .row.before::before {
    top: -1px;
  }
  .row.after::after {
    bottom: -1px;
  }
  .num {
    width: 22px;
    text-align: right;
    color: var(--muted);
    font-size: 12px;
    flex: none;
  }
  .fname {
    flex: 1;
    min-width: 0;
    display: flex;
    flex-direction: column;
  }
  .fname b,
  .fname small {
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .fname b {
    font-weight: 500;
  }
  .fname small {
    color: var(--muted);
    font-size: 12px;
  }
  .meta {
    flex: none;
    font-size: 13px;
    color: var(--muted);
  }
  .meta em {
    font-style: normal;
    color: var(--accent);
    margin-left: 6px;
  }
  .meta em.bad {
    color: var(--warn);
  }
  .acts {
    flex: none;
    display: flex;
  }
  .acts button {
    padding: 2px 7px;
  }
  .drop-hint {
    padding: 28px 16px;
    text-align: center;
  }
  .drop-hint p {
    margin: 4px 0;
  }
  .opts {
    background: var(--bg);
    border: 1px solid var(--line);
    border-radius: 6px;
    padding: 12px 14px;
    display: flex;
    flex-direction: column;
    gap: 10px;
  }
  .line {
    display: flex;
    align-items: center;
    gap: 10px;
    flex-wrap: wrap;
  }
  .lab {
    width: 64px;
    flex: none;
    color: var(--muted);
  }
  .line label {
    display: inline-flex;
    align-items: center;
    gap: 4px;
  }
  .ck {
    display: flex;
    align-items: center;
    gap: 6px;
  }
  input.name {
    flex: 1;
    min-width: 200px;
    max-width: 420px;
    font: inherit;
    padding: 4px 6px;
    border: 1px solid var(--line);
    border-radius: 4px;
  }
  input.n {
    width: 64px;
    font: inherit;
    padding: 3px 5px;
    border: 1px solid var(--line);
    border-radius: 4px;
  }
  .dir {
    flex: 1;
    min-width: 0;
    max-width: 480px;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .stamp {
    display: flex;
    gap: 16px;
    flex-wrap: wrap;
  }
  .sform {
    flex: 1 1 380px;
    display: flex;
    flex-direction: column;
    gap: 9px;
  }
  .spv {
    flex: 0 1 300px;
    display: flex;
    flex-direction: column;
    gap: 4px;
  }
  input.n2 {
    width: 110px;
    font: inherit;
    padding: 3px 5px;
    border: 1px solid var(--line);
    border-radius: 4px;
  }
  .badge {
    display: inline-block;
    margin-left: 6px;
    padding: 0 5px;
    border-radius: 3px;
    font-size: 12px;
    background: #fff4e5;
    color: var(--warn);
  }
  .levels {
    display: flex;
    flex-direction: column;
    gap: 4px;
  }
  .lv {
    display: flex;
    align-items: center;
    gap: 8px;
    padding: 5px 8px;
    border: 1px solid transparent;
    border-radius: 5px;
    cursor: pointer;
  }
  .lv.on {
    border-color: var(--accent);
    background: rgba(31, 111, 235, 0.05);
  }
  .lv b {
    width: 80px;
    font-weight: 500;
  }
  .lv span {
    color: var(--muted);
    font-size: 13px;
  }
  .pwgrid {
    display: grid;
    grid-template-columns: 64px minmax(0, 220px) minmax(0, 220px);
    gap: 6px 10px;
    align-items: center;
  }
  .pwgrid input,
  .opts select {
    font: inherit;
    padding: 4px 6px;
    border: 1px solid var(--line);
    border-radius: 4px;
    min-width: 0;
  }
  .run {
    display: flex;
    align-items: center;
    gap: 12px;
    flex-wrap: wrap;
  }
  .run .primary {
    padding: 6px 22px;
    font-size: 14px;
  }
  .progress {
    color: var(--muted);
  }
  .err {
    color: var(--warn);
  }
  .results {
    background: var(--bg);
    border: 1px solid var(--line);
    border-radius: 6px;
    padding: 8px 12px;
  }
  .results h4 {
    margin: 2px 0 6px;
  }
  .res {
    display: flex;
    align-items: center;
    gap: 8px;
    padding: 4px 0;
    border-top: 1px solid #eceef1;
  }
</style>
