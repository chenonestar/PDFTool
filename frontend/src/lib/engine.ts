// 界面线程访问 PDF 引擎的封装。
//
// 每个打开的文件用一个单独的 Worker（工具箱另用一个）：
//   - 损坏的文件可能让 MuPDF 崩溃或卡死，这样只影响它自己，别的标签页照常；
//   - 卡住的操作可以直接结束 Worker 来取消；
//   - 关闭文件时结束 Worker，内存马上全部归还（WASM 内存只会增长，不会变小）。
// 多备一个空闲的 Worker，打开文件时不用等引擎加载。
import type { EngineMethods } from "../engine/worker.ts"

type Async<F> = F extends (...a: infer A) => infer R ? (...a: A) => Promise<Awaited<R>> : never
export type Engine = { [K in keyof EngineMethods]: Async<EngineMethods[K]> } & {
  /** 强行结束一个文件的引擎（取消打开）；id 为 null 时结束正在打开的那个 */
  stop(id: number | null): void
}

/** 引擎已经结束（崩溃、被取消，或文件已关闭），正在等的操作都以它失败 */
export class EngineGone extends Error {}

const CRASHED = "处理这个文件时引擎出错，已停止"

class Client {
  dead = false
  onDead: ((crash: boolean) => void) | null = null
  private worker: Worker
  private seq = 0
  private pending = new Map<number, { resolve: (v: unknown) => void; reject: (e: Error) => void }>()
  private ready: Promise<void>

  constructor() {
    this.worker = new Worker(new URL("../engine/worker.ts", import.meta.url), { type: "module" })
    // Worker 里 mupdf 用顶层 await 加载 WASM，加载完成前发出的消息会丢失，所以等它报告 ready 再发
    let markReady: () => void
    this.ready = new Promise<void>((r) => (markReady = r))
    this.worker.onmessage = (e) => {
      if (e.data?.ready) return markReady()
      const { seq, result, error, fatal } = e.data
      const p = this.pending.get(seq)
      if (!p) return
      this.pending.delete(seq)
      if (fatal) {
        console.error("engine crashed", error)
        p.reject(new EngineGone(CRASHED))
        this.end(CRASHED, true)
      } else if (error !== undefined) p.reject(new Error(error))
      else p.resolve(result)
    }
    this.worker.onerror = (e) => {
      console.error("engine worker error", e.message)
      this.end(CRASHED, true)
    }
  }

  async call(method: string, args: unknown[]): Promise<unknown> {
    if (this.dead) throw new EngineGone(CRASHED)
    // 引擎在加载完成前就结束了的话，ready 永远不会到，所以先登记，再等着发送
    const s = ++this.seq
    const answer = new Promise((resolve, reject) => this.pending.set(s, { resolve, reject }))
    this.ready.then(() => {
      if (this.dead) return
      // 文件内容（ArrayBuffer，或一组 ArrayBuffer）直接转交给 Worker，不复制
      const isBuffers = (a: unknown): a is ArrayBuffer[] => Array.isArray(a) && a.length > 0 && a.every((x) => x instanceof ArrayBuffer)
      const transfer = args.flatMap((a) => (a instanceof ArrayBuffer ? [a] : isBuffers(a) ? a : []))
      try {
        // 界面里的 $state 对象是代理，不能直接发给 Worker，先转成普通对象
        const plain = args.map((a) =>
          a && typeof a === "object" && !(a instanceof ArrayBuffer) && !ArrayBuffer.isView(a) && !isBuffers(a) ? JSON.parse(JSON.stringify(a)) : a,
        )
        this.worker.postMessage({ seq: s, method, args: plain }, transfer)
      } catch (e) {
        this.pending.get(s)?.reject(e as Error)
        this.pending.delete(s)
      }
    })
    return answer
  }

  end(reason: string, crash = false) {
    if (this.dead) return
    this.dead = true
    this.worker.terminate()
    for (const p of this.pending.values()) p.reject(new EngineGone(reason))
    this.pending.clear()
    this.onDead?.(crash)
  }
}

/** oncrash：某个文件（docId）或工具箱（null）的引擎崩溃了 */
export function createEngine(oncrash: (docId: number | null) => void): Engine {
  const docs = new Map<number, { client: Client; id: number }>() // 对外的编号 → 所在的引擎和它里面的编号
  let nextId = 1
  let spare: Client | null = null
  let tools: Client | null = null
  let opening: Client | null = null

  const idle = () => {
    if (!spare || spare.dead) spare = new Client()
    return spare
  }
  const take = () => {
    const c = idle()
    spare = null
    setTimeout(idle, 1500) // 等这个文件的第一页显示出来，再备下一个
    return c
  }
  const toolbox = () => {
    if (!tools || tools.dead) {
      tools = take()
      tools.onDead = (crash) => crash && oncrash(null)
    }
    return tools
  }
  const doc = (id: number) => {
    const d = docs.get(id)
    if (!d) throw new EngineGone("文档已关闭")
    return d
  }

  const own = {
    async open(bytes: ArrayBuffer) {
      const client = take()
      opening = client
      try {
        const r = (await client.call("open", [bytes])) as Awaited<ReturnType<EngineMethods["open"]>>
        const id = nextId++
        docs.set(id, { client, id: r.id })
        client.onDead = (crash) => {
          docs.delete(id)
          if (crash) oncrash(id)
        }
        return { ...r, id }
      } catch (e) {
        client.end("")
        // 引擎在打开时就崩溃，和「损坏严重」对用户来说是一回事
        if (e instanceof EngineGone && e.message === CRASHED) throw new Error("文件损坏严重，打不开")
        throw e
      } finally {
        if (opening === client) opening = null
      }
    },
    async close(id: number) {
      docs.get(id)?.client.end("文档已关闭")
    },
    stop(id: number | null) {
      const c = id === null ? opening : docs.get(id)?.client
      c?.end("已取消")
    },
    fontChoices: () => idle().call("fontChoices", []),
  }

  return new Proxy(own as unknown as Engine, {
    get(target, method: string) {
      if (method in own) return target[method as keyof Engine]
      if (method.startsWith("tb") || method === "imageThumb" || method === "imagesToPdf") return (...args: unknown[]) => toolbox().call(method, args)
      return async (id: number, ...args: unknown[]) => {
        const d = doc(id)
        return d.client.call(method, [d.id, ...args])
      }
    },
  })
}
