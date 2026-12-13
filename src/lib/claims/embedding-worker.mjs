import { isMainThread, parentPort, workerData } from "node:worker_threads";

// One local model per process. No remote requests, no document cache in this
// worker. The same loader is used for the optional in-process diagnostic.
export async function loadVectors({ root, name, threads }) {
  const { env, pipeline } = await import("@huggingface/transformers");
  env.allowRemoteModels = false;
  env.allowLocalModels = true;
  env.localModelPath = root;
  const model = await pipeline("feature-extraction", name, {
    dtype: "q8",
    local_files_only: true,
    session_options: {
      executionMode: "sequential", interOpNumThreads: 1, intraOpNumThreads: threads,
    },
  });
  return async texts => {
    const { dims, data } = await model(texts, { pooling: "mean", normalize: true });
    return { dims: Array.from(dims), data: Float32Array.from(data) };
  };
}

if (!isMainThread && workerData?.type === "cite-vectors-v1") {
  const port = parentPort;
  loadVectors(workerData).then(encode => {
    port.on("message", async ({ id, texts }) => {
      try {
        const { dims, data } = await encode(texts);
        port.postMessage({ id, dims, data }, [data.buffer]);
      } catch {
        port.postMessage({ id, failed: true });
      }
    });
    port.postMessage({ ready: true });
  }).catch(error => {
    // Do not send local file paths or model input to the web process.
    port.postMessage({ ready: false, code: error?.code, name: error?.name });
    port.close();
  });
}
