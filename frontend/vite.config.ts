import { defineConfig } from "vite"
import { svelte } from "@sveltejs/vite-plugin-svelte"
import { readFileSync } from "node:fs"

// “关于”里显示的组件版本
const ver = (pkg: string) => JSON.parse(readFileSync(new URL(`./node_modules/${pkg}/package.json`, import.meta.url), "utf8")).version as string

export default defineConfig({
  plugins: [svelte()],
  define: { __DEPS__: JSON.stringify({ mupdf: ver("mupdf"), svelte: ver("svelte") }) },
  // mupdf.js 使用顶层 await，Worker 必须是 ES 模块
  build: { target: "esnext", chunkSizeWarningLimit: 2000 },
  worker: { format: "es" },
  optimizeDeps: { exclude: ["mupdf"] },
  server: { proxy: { "/api": "http://127.0.0.1:34115" } },
})
