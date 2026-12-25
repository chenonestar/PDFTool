// 长任务中途停下：循环里隔一会儿让出一次，让 Worker 能收到「停止」消息
let stopped = false
let last = 0

export const STOPPED = "已停止"

/** on=true 要求停下；开始新任务前用 false 清掉上次的 */
export function setStop(on: boolean) {
  stopped = on
}

/** 长循环每一步调用一次；要求停下时抛错，由外层的 finally 清理 */
export async function breathe() {
  if (performance.now() - last > 60) {
    await new Promise((r) => setTimeout(r))
    last = performance.now()
  }
  if (stopped) throw new Error(STOPPED)
}
