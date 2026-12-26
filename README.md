# PDFTool

Windows 离线 PDF 编辑工具。需求见 [PDFTool-需求文档.html](PDFTool-需求文档.html)，阶段 0 结果见 [PDFTool-阶段0验证报告.html](PDFTool-阶段0验证报告.html)。

技术栈：Wails v2（Go）+ Svelte 5 + TypeScript + mupdf.js（WASM，运行在 Web Worker 中）。

## 目录

| 路径 | 内容 |
| --- | --- |
| `main.go`、`app.go`、`platform_*.go` | 程序入口：便携数据目录、WebView2 查找顺序、对话框绑定 |
| `internal/backend/` | Go 后端：安全保存与备份、系统字体枚举（含 TTC）、设置与最近文件、签名库与图章库（`data/signatures`、`data/stamps`）、“关于”信息、`/api/` 接口 |
| `cmd/devserver/` | 开发服务器：在 Linux/普通浏览器里提供同样的 `/api/`，用于调试和自动化测试 |
| `frontend/src/engine/` | PDF 引擎（Worker）：段落识别、断行、字体匹配、段落编辑、页面操作、保存；`toolbox.ts` 是工具箱的批量处理（合并、拆分、压缩、加密 / 解密）；`stamp.ts` 是水印、页码 / 页眉页脚；`compress.ts` 是图片降采样和重新编码；`annots.ts` 是批注，`textbox.ts` 是文本框批注的排版和外观，`placed.ts` 是图片、签名、图章批注，`forms.ts` 是表单（填写、创建、重置、导入导出、固化，中文外观） |
| `frontend/src/lib/`、`App.svelte` | 界面 |
| `testdata/gen_samples.py` | 生成测试样本（输出到 `testdata/samples/`，不入库） |
| `testdata/gen_bad.py` | 生成损坏文件样本（`testdata/manual/08-损坏文件/`，入库） |
| `scripts/portable-check.ps1` | 便携性检查：在 Windows 上对比运行前后的 AppData 和注册表，并检查网络连接、同时开两个窗口、放在不能写入的文件夹时的提示（构建时自动运行） |
| `docs/使用说明.src.html`、`scripts/gen-help.mjs` | 使用说明的源文件；脚本自动截图并生成 `frontend/public/help.html`（程序里按 F1 打开，构建时复制为 `使用说明.html`）。改了界面、说明或版本号以后要重新生成 |
| `scripts/licenses.mjs` | 汇总开源组件的许可，生成 `第三方组件许可.txt`（构建时自动运行） |
| `scripts/startup-bench.ps1` | 启动测速：在构建机上比较冷、热启动用时（改动这个脚本时自动运行） |

## 构建 Windows 版

在 Windows 上（需要 Go 1.24+、Node 22、Wails CLI v2.17.1）：

```
go install github.com/wailsapp/wails/v2/cmd/wails@v2.17.1
wails build -webview2 error -skipbindings -trimpath
```

输出 `build/bin/PDFTool.exe`。也可以在 Linux 上交叉编译：加 `-platform windows/amd64`。
每次推送后 GitHub Actions 也会构建一份，可在 Actions 页面的 `PDFTool-windows-amd64` 产物中下载。

## 开发与测试（Linux）

```
cd frontend && npm install && npm run build && cd ..
go build -o build/devserver ./cmd/devserver && ./build/devserver    # http://127.0.0.1:34115
python3 testdata/gen_samples.py                                     # 生成样本
cd frontend
npm test            # 断行单元测试
npm run test:edit   # 引擎端到端：编辑 / 撤销 / 保存 / 重新打开（需先启动 devserver）
npm run test:e2e    # 浏览器端到端（Playwright，自己启动开发服务器；只跑一部分：ONLY=涂黑 npm run test:e2e）
npm run test:odd    # 特殊字体、特殊写法的小样本：编辑和涂黑
npm run test:perf   # 大文件速度和内存（单独跑）
node scripts/stress.ts <文件夹> 4   # 用一批真实 PDF 做压力测试，4 个进程并行
```

`go test ./internal/...` 运行后端测试。

打印使用 WebView2（Chromium）的打印预览：页面渲染成图片后调用 `window.print()`。
浏览器端到端测试用 Playwright 的 `page.pdf()` 走同一套打印排版，检查页数、每页尺寸和内容。

## 快捷键

| 快捷键 | 功能 |
| --- | --- |
| Ctrl+O / Ctrl+S / Ctrl+Shift+S | 打开 / 保存 / 另存为 |
| F1 | 使用说明 |
| Ctrl+P | 打印 |
| Ctrl+W / Ctrl+Tab | 关闭标签 / 切换标签 |
| Ctrl+F，回车 / Shift+回车 / F3 | 搜索，下一个 / 上一个 |
| Ctrl+Z / Ctrl+Y | 撤销 / 重做 |
| Ctrl+= / Ctrl+- / Ctrl+0 / Ctrl+滚轮 | 放大 / 缩小 / 适合宽度 / 缩放 |
| Home / End / PageUp / PageDown | 第一页 / 最后一页 / 翻页（单页模式） |
| Ctrl+C | 复制选中的文字（"选择"模式下拖动鼠标选取） |
| Ctrl+Enter / Esc | 编辑框：确定 / 取消（表格单元格里回车即确定） |
| Ctrl+B | 编辑框：选中的文字加粗 / 取消加粗 |
| Delete | "编辑图片"模式下删除选中的图片；缩略图面板里删除选中的页 |
| Ctrl+点击 / Shift+点击 / Ctrl+A | 缩略图面板：多选 / 连选 / 全选页面（拖动缩略图调整顺序，右键更多操作） |
| F2 / Delete | 书签面板：改名（或双击书签）/ 删除选中的书签 |

## 许可

Copyright (C) 2026 cyx_98

本程序是自由软件，按 GNU Affero 通用公共许可证（AGPL）第 3 版或更新的版本发布，全文见 [LICENSE](LICENSE)。你可以使用、修改和再分发它；再分发（包括修改后的版本）时，要用同样的许可，并提供完整的源代码。本程序不提供任何担保。

选用 AGPL 是因为 PDF 引擎 MuPDF（mupdf.js，版权归 Artifex Software 所有）采用 AGPL。其他开源组件按各自的许可使用，发布包里的 `第三方组件许可.txt` 有完整清单。
