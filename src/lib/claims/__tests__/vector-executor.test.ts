import { EventEmitter } from "node:events";
import type { Worker } from "node:worker_threads";
import { describe, expect, it, vi } from "vitest";
import { vectorExecutor } from "../vector-executor";

class TestWorker extends EventEmitter {
  posted: number[] = [];
  ref = vi.fn();
  unref = vi.fn();
  terminate = vi.fn(async () => 0);
  postMessage(batch: { id: number }) { this.posted.push(batch.id); }
  answer(id: number) { this.emit("message", { id, dims: [1, 1], data: Float32Array.of(id) }); }
}

function setup() {
  const worker = new TestWorker();
  const closed = vi.fn();
  const encoder = vectorExecutor(worker as unknown as Worker, closed);
  return { worker, closed, encoder };
}

describe("background vector batches", () => {
  it("drops cancelled queued text and never delivers a late result to a different request", async () => {
    const { worker, encoder } = setup();
    worker.emit("message", { ready: true });
    const run = await encoder;
    const a = new AbortController(), b = new AbortController();
    const active = run(["a"], a.signal);
    const queued = run(["b"], b.signal);
    const other = run(["c"], new AbortController().signal);
    b.abort();
    a.abort();
    await expect(queued).rejects.toMatchObject({ name: "AbortError" });
    await expect(active).rejects.toMatchObject({ name: "AbortError" });
    expect(worker.posted).toEqual([1]);
    worker.answer(1);
    expect(worker.posted).toEqual([1, 3]);
    worker.answer(3);
    expect((await other).data[0]).toBe(3);
    expect(worker.unref).toHaveBeenCalledTimes(2);
  });
  it("handles initialization failure and a subsequent exit once", async () => {
    const { worker, closed, encoder } = setup();
    worker.emit("message", { ready: false, code: "ENOENT" });
    worker.emit("exit", 1);
    await expect(encoder).rejects.toMatchObject({ code: "ENOENT" });
    expect(closed).not.toHaveBeenCalled();
    expect(worker.terminate).toHaveBeenCalledTimes(1);
  });
  it("rejects outstanding and future batches on worker failure or crossed replies", async () => {
    const { worker, closed, encoder } = setup();
    worker.emit("message", { ready: true });
    const run = await encoder;
    const signal = new AbortController().signal;
    const a = run(["a"], signal), b = run(["b"], signal);
    worker.answer(9);
    worker.emit("exit", 1);
    await expect(a).rejects.toThrow(/不对应/);
    await expect(b).rejects.toThrow(/不对应/);
    await expect(run(["c"], signal)).rejects.toThrow(/暂不可用/);
    expect(closed).toHaveBeenCalledTimes(1);
    expect(worker.posted).toEqual([1]);
  });
  it("releases the next batch on a single failed inference and caps the queue", async () => {
    const { worker, encoder } = setup();
    worker.emit("message", { ready: true });
    const run = await encoder;
    const jobs = Array.from({ length: 13 }, () => run(["x"], new AbortController().signal));
    await expect(run(["y"], new AbortController().signal)).rejects.toThrow(/暂不可用/);
    worker.emit("message", { id: 1, failed: true });
    await expect(jobs[0]).rejects.toThrow(/计算失败/);
    for (let id = 2; id <= 13; id++) worker.answer(id);
    const results = await Promise.all(jobs.slice(1));
    expect(results.map(r => r.data[0])).toEqual(Array.from({ length: 12 }, (_, i) => i + 2));
  });
});
