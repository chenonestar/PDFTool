<script lang="ts">
  // 关于：版本、构建信息、运行环境、数据目录、用到的开源组件
  import { onMount } from "svelte"
  import { aboutInfo, inWails, openURL, revealInFolder, type AboutInfo } from "./backend"

  interface Props {
    onclose: () => void
    onhelp: () => void
  }
  let { onclose, onhelp }: Props = $props()

  let info = $state<AboutInfo | null>(null)
  onMount(() => {
    aboutInfo()
      .then((r) => (info = r))
      .catch(() => {})
  })
  const SOURCE = "https://github.com/chenonestar/PDFTool"
  const webview = navigator.userAgent.match(/Edg\/([\d.]+)/)?.[1] ?? navigator.userAgent.match(/Chrome\/([\d.]+)/)?.[1] ?? ""
  // 各阶段用时：相邻两个时间点之差
  const phases = $derived((info?.startup ?? []).map((m, i, a) => `${m.name} ${((m.at - (i ? a[i - 1].at : 0)) / 1000).toFixed(2)}`))
  const commit = $derived(info?.commit ? info.commit.slice(0, 7) + (info.modified ? "（含未提交的修改）" : "") : "")
  const COMPONENTS = $derived([
    { name: "MuPDF（mupdf.js）", ver: __DEPS__.mupdf, license: "AGPL-3.0", by: "Artifex Software", note: "PDF 渲染、解析与编辑引擎" },
    { name: "Wails", ver: info?.wails ?? "", license: "MIT", by: "Lea Anthony 等", note: "Windows 窗口与 WebView2 桥接" },
    { name: "Svelte", ver: __DEPS__.svelte, license: "MIT", by: "Svelte 贡献者", note: "界面框架" },
    { name: "Go", ver: info?.go.replace(/^go/, "") ?? "", license: "BSD-3-Clause", by: "The Go Authors", note: "后端运行时" },
    { name: "ONNX Runtime", ver: "1.23.2", license: "MIT", by: "Microsoft", note: "文字识别（OCR）模型推理，ocr/onnxruntime.dll" },
    { name: "PaddleOCR PP-OCRv4 模型", ver: "", license: "Apache-2.0", by: "PaddlePaddle；RapidOCR 转为 ONNX", note: "文字检测与识别，ocr/det.onnx、rec.onnx、keys.txt" },
    { name: "purego", ver: "0.9.0", license: "Apache-2.0", by: "Ebitengine", note: "不用 cgo 调用 ONNX Runtime" },
    { name: "GlyphLessFont（Tesseract）", ver: "", license: "Apache-2.0", by: "Tesseract OCR", note: "可搜索 PDF 的隐形文字层字体" },
    { name: "Visual C++ 运行库", ver: "", license: "Microsoft 可再分发", by: "Microsoft", note: "ONNX Runtime 依赖，ocr/ 下的 msvcp140*.dll、vcruntime140*.dll" },
  ])

  function keydown(e: KeyboardEvent) {
    e.stopPropagation()
    if (e.key === "Escape" || (e.key === "Enter" && !(e.target instanceof HTMLButtonElement))) onclose()
  }
</script>

<svelte:window onkeydown={keydown} />

<!-- svelte-ignore a11y_click_events_have_key_events, a11y_no_static_element_interactions -->
<div class="bg" onclick={(e) => e.target === e.currentTarget && onclose()}>
  <div class="dlg" role="dialog" aria-modal="true" aria-labelledby="about-title" tabindex="-1" data-testid="about-dialog">
    <div class="head">
      <span class="logo">PDF<b>Tool</b></span>
      <div>
        <h3 id="about-title">PDFTool <span class="ver" data-testid="about-version">{info ? `v${info.version}` : ""}</span></h3>
        <p class="sub">离线 PDF 编辑工具 · 绿色免安装</p>
      </div>
    </div>
    <table>
      <tbody>
        <tr><th>作者</th><td data-testid="about-author">cyx_98</td></tr>
        <tr>
          <th>许可</th>
          <td data-testid="about-license">
            Copyright © 2026 cyx_98。自由软件，按 GNU AGPL-3.0（或更新版本）发布，不提供任何担保；全文见程序旁边的 LICENSE.txt
          </td>
        </tr>
        <tr>
          <th>源代码</th>
          <td>
            <code>{SOURCE}</code>
            <button class="link" onclick={() => openURL(SOURCE)}>用浏览器打开</button>
          </td>
        </tr>
        {#if info?.startupMs}
          <tr>
            <th>启动用时</th>
            <td data-testid="about-startup">
              {(info.startupMs / 1000).toFixed(2)} 秒（从启动程序到窗口显示出来）
              {#if phases.length}<div class="muted">{phases.join("，")}；每次启动的用时记在数据目录的 startup.log</div>{/if}
            </td>
          </tr>
        {/if}
        {#if commit || info?.buildTime}
          <tr><th>构建</th><td>{[commit, info?.buildTime].filter(Boolean).join(" · ")}</td></tr>
        {/if}
        <tr>
          <th>运行环境</th>
          <td>
            {[webview && `WebView2 ${webview}`, info?.wails && `Wails ${info.wails}`, info?.go, info?.platform].filter(Boolean).join(" · ")}
          </td>
        </tr>
        {#if info?.dataDir}
          <tr>
            <th>数据目录</th>
            <td>
              <code data-testid="about-data">{info.dataDir}</code>
              {#if inWails()}<button class="link" onclick={() => revealInFolder(info!.dataDir)}>在资源管理器中显示</button>{/if}
              <div class="muted">设置、最近文件、签名库（signatures）、图章库（stamps）、备份（backup）都在这里</div>
            </td>
          </tr>
        {/if}
      </tbody>
    </table>
    <h4>使用的开源组件</h4>
    <ul class="comps">
      {#each COMPONENTS as c (c.name)}
        <li>
          <b>{c.name}</b>{c.ver ? ` ${c.ver}` : ""} <span class="lic">{c.license}</span>
          <div class="muted">{c.note} · {c.by}</div>
        </li>
      {/each}
    </ul>
    <p class="note">各组件的许可全文见程序旁边的“第三方组件许可.txt”。</p>
    <div class="end">
      <button onclick={onhelp} data-testid="about-help">使用说明 (F1)</button>
      <button class="primary" onclick={onclose} data-testid="about-close">确定</button>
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
    padding: 20px 24px;
    border-radius: 8px;
    box-shadow: 0 10px 30px rgba(0, 0, 0, 0.25);
    width: min(520px, calc(100vw - 32px));
    max-height: calc(100vh - 32px);
    overflow-y: auto;
    outline: none;
    font-size: 13px;
  }
  .head {
    display: flex;
    align-items: center;
    gap: 14px;
    margin-bottom: 14px;
  }
  .logo {
    display: grid;
    place-items: center;
    width: 52px;
    height: 52px;
    border-radius: 10px;
    background: #c0392b;
    color: #fff;
    font-size: 12px;
    font-weight: 700;
    line-height: 1.1;
    text-align: center;
    flex: none;
  }
  .logo b {
    display: block;
  }
  h3 {
    margin: 0;
    font-size: 17px;
  }
  .ver {
    font-weight: 400;
    font-size: 13px;
    color: var(--muted);
  }
  .sub {
    margin: 4px 0 0;
    color: var(--muted);
    font-size: 12px;
  }
  table {
    border-collapse: collapse;
    width: 100%;
  }
  th {
    text-align: left;
    font-weight: 400;
    color: var(--muted);
    white-space: nowrap;
    vertical-align: top;
    padding: 4px 12px 4px 0;
    width: 1%;
  }
  td {
    padding: 4px 0;
    word-break: break-all;
  }
  code {
    font-size: 12px;
    background: rgb(0 0 0 / 0.04);
    padding: 1px 4px;
    border-radius: 3px;
  }
  .link {
    border: 0;
    background: none;
    color: var(--accent);
    padding: 0 0 0 6px;
    font-size: 12px;
    cursor: pointer;
  }
  h4 {
    margin: 16px 0 6px;
    font-size: 13px;
  }
  .comps {
    margin: 0;
    padding: 0;
    list-style: none;
  }
  .comps li {
    padding: 4px 0;
    border-bottom: 1px solid var(--line);
  }
  .lic {
    font-size: 11px;
    color: var(--accent);
    border: 1px solid currentColor;
    border-radius: 3px;
    padding: 0 4px;
    margin-left: 4px;
  }
  .muted {
    color: var(--muted);
    font-size: 12px;
  }
  .note {
    color: var(--muted);
    font-size: 12px;
    margin: 10px 0 0;
  }
  .end {
    display: flex;
    justify-content: flex-end;
    gap: 8px;
    margin-top: 14px;
  }
</style>
