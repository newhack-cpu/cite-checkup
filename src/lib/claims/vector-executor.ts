import type { Worker } from "node:worker_threads";

type Vectors = { dims: number[]; data: Float32Array };
export type VectorEncoder = (texts: string[], signal: AbortSignal) => Promise<Vectors>;
type Request = {
  id: number;
  texts: string[];
  resolve: (value: Vectors) => void;
  reject: (error: unknown) => void;
  signal: AbortSignal;
  abort: () => void;
};
type WorkerReply =
  | { ready: boolean; code?: string; name?: string }
  | { id: number; failed: true }
  | ({ id: number } & Vectors);

/** Serialize native inference. The waiting queue stays on this thread so
 * cancellation can remove a pending batch before it reaches the model. */
export function vectorExecutor(worker: Worker, onExit: (reason: Error) => void): Promise<VectorEncoder> {
  return new Promise((ready, rejectLoad) => {
    let serial = 0;
    let online = false;
    let closed = false;
    let active: Request | undefined;
    const waiting: Request[] = [];
    const detach = (r: Request) => r.signal.removeEventListener("abort", r.abort);
    const stall = () => fail(new Error("本地模型工作线程超时"));
    let timer = setTimeout(stall, 60_000);
    function fail(reason: Error) {
      if (closed) return;
      closed = true;
      clearTimeout(timer);
      if (active) waiting.unshift(active);
      active = undefined;
      for (const r of waiting.splice(0)) {
        detach(r);
        r.reject(reason);
      }
      if (online) onExit(reason);
      else rejectLoad(reason);
      void worker.terminate().catch(() => {});
    }
    function pump() {
      if (active || closed) return;
      active = waiting.shift();
      if (!active) {
        worker.unref();
        return;
      }
      worker.ref();
      timer = setTimeout(stall, 45_000);
      try {
        worker.postMessage({ id: active.id, texts: active.texts });
      } catch {
        fail(new Error("本地向量批次提交失败"));
      }
    }
    const encode: VectorEncoder = (texts, signal) => new Promise((resolve, reject) => {
      signal.throwIfAborted();
      if (closed || waiting.length >= 12) return reject(new Error("本地模型暂不可用"));
      const job: Request = {
        id: ++serial, texts, resolve, reject, signal,
        abort() {
          const i = waiting.indexOf(job);
          if (i >= 0) waiting.splice(i, 1);
          // A native call already in progress cannot be interrupted. Its result
          // will be discarded. Keep the slot until its own id returns.
          reject(signal.reason);
        },
      };
      signal.addEventListener("abort", job.abort, { once: true });
      waiting.push(job);
      pump();
    });
    worker.on("error", fail);
    worker.once("exit", () => fail(new Error("本地模型工作线程已退出")));
    worker.on("message", (reply: WorkerReply) => {
      if (closed) return;
      if ("ready" in reply && !online) {
        if (!reply.ready) {
          return fail(Object.assign(new Error("本地模型初始化失败"), { name: reply.name || "Error", code: reply.code }));
        }
        clearTimeout(timer);
        online = true;
        worker.unref();
        ready(encode);
        return;
      }
      if (!active || !("id" in reply) || reply.id !== active.id) return fail(new Error("本地模型返回批次不对应"));
      const request = active;
      active = undefined;
      clearTimeout(timer);
      detach(request);
      if ("failed" in reply) request.reject(new Error("本地模型计算失败"));
      else if (!request.signal.aborted) request.resolve({ dims: reply.dims, data: reply.data });
      pump();
    });
  });
}
