import { mkdir, open, rename, rm, stat, statfs } from "node:fs/promises";
import { dirname, join } from "node:path";
import { CACHE_DIR } from "./paths";
import type { ModelId, ModelView } from "./protocol";

const BASE =
  "https://huggingface.co/handy-computer/cohere-transcribe-2.0-gguf/resolve/c5ee570b152bafdede71a08da15a10526d889209";

const MODELS: Record<ModelId, { label: string; size: number; sha256: string }> = {
  Q8_0: {
    label: "標準",
    size: 2352361856,
    sha256: "5541edf296d1c2eac72aa299d653ad750dc1161c8986e1a3df560c3f1507d9ca",
  },
  Q5_K_M: {
    label: "中間",
    size: 1660023168,
    sha256: "dc4636fdfaee6f073eedc9f596277571b0d8ae978d5cb350aea1b68f9b1d6c72",
  },
  Q4_K_M: {
    label: "軽量",
    size: 1404711296,
    sha256: "27ce7f9d9a69bf00353e8d69a17a4a79f070fad993a3e836ab76514589da8890",
  },
};

export const isModelId = (id: unknown): id is ModelId => typeof id === "string" && Object.hasOwn(MODELS, id);
export const MODEL_DIR = join(CACHE_DIR, "models");
export const modelPath = (id: ModelId) => join(MODEL_DIR, `cohere-transcribe-2.0-${id}.gguf`);
const partPath = (id: ModelId) => `${modelPath(id)}.part`;

const fileSize = (path: string) => stat(path).then((s) => s.size, () => 0);

interface Job {
  phase: "downloading" | "verifying";
  done: number;
  abort: AbortController;
  finished: Promise<void>;
}
const jobs = new Map<ModelId, Job>();
const errors = new Map<ModelId, string>();

export async function listModels(): Promise<ModelView[]> {
  return Promise.all(
    (Object.keys(MODELS) as ModelId[]).map(async (id) => {
      const { label, size } = MODELS[id];
      const job = jobs.get(id);
      const ready = (await fileSize(modelPath(id))) === size;
      const done = ready ? size : (job?.done ?? (await fileSize(partPath(id))));
      const state = ready ? "ready" : (job?.phase ?? (done ? "paused" : "none"));
      return { id, label, size, done, state, error: errors.get(id) ?? null };
    }),
  );
}

/** ダウンロードを始める。すでに進行中ならそれを待つ */
export function download(id: ModelId): Promise<void> {
  const current = jobs.get(id);
  if (current) return current.finished;

  const job: Job = { phase: "downloading", done: 0, abort: new AbortController(), finished: Promise.resolve() };
  errors.delete(id);
  job.finished = fetchModel(id, job)
    .catch((e) => {
      if (!job.abort.signal.aborted) errors.set(id, (e as Error).message);
      throw e;
    })
    .finally(() => jobs.delete(id));
  job.finished.catch(() => {});
  jobs.set(id, job);
  return job.finished;
}

/** ダウンロードを止める。途中までのファイルは残り、次回は続きから始まる */
export async function cancel(id: ModelId) {
  const job = jobs.get(id);
  job?.abort.abort();
  await job?.finished.catch(() => {});
}

export async function remove(id: ModelId) {
  await cancel(id);
  errors.delete(id);
  await rm(modelPath(id), { force: true });
  await rm(partPath(id), { force: true });
}

/** モデルが無ければダウンロードする */
export async function ensureModel(id: ModelId, onProgress: (done: number, total: number) => void, signal: AbortSignal) {
  const { size } = MODELS[id];
  if ((await fileSize(modelPath(id))) === size) return;

  // モデルの管理画面から始めたダウンロードは、文字起こしを中止しても止めない
  const mine = !jobs.has(id);
  const finished = download(id);
  const timer = setInterval(() => onProgress(jobs.get(id)?.done ?? 0, size), 200);
  const aborted = new Promise<never>((_, reject) => {
    signal.addEventListener("abort", () => {
      if (mine) void cancel(id);
      reject(signal.reason);
    });
  });
  try {
    await Promise.race([finished, aborted]);
  } finally {
    clearInterval(timer);
  }
}

/** やり直しても無駄な失敗 */
class PermanentError extends Error {}

async function fetchModel(id: ModelId, job: Job) {
  const model = MODELS[id];
  const part = partPath(id);
  await mkdir(dirname(part), { recursive: true });

  job.done = await fileSize(part);
  const disk = await statfs(dirname(part));
  if (disk.bavail * disk.bsize < model.size - job.done + 200e6) {
    throw new Error(`ディスクの空きが足りません（あと ${((model.size - job.done) / 1e9).toFixed(1)} GB 必要です）`);
  }

  for (let failures = 0; job.done < model.size; ) {
    const before = job.done;
    try {
      await transfer(id, job);
    } catch (e) {
      if (job.abort.signal.aborted || e instanceof PermanentError) throw e;
      failures = job.done > before ? 1 : failures + 1;
      if (failures >= 5) {
        throw new Error("ダウンロードが途切れました。ネットワークを確認して、もう一度お試しください");
      }
      await Bun.sleep(500 * 2 ** failures);
      job.abort.signal.throwIfAborted();
    }
  }

  job.phase = "verifying";
  const hash = new Bun.CryptoHasher("sha256");
  for await (const chunk of Bun.file(part).stream()) {
    hash.update(chunk);
    job.abort.signal.throwIfAborted();
  }
  if (hash.digest("hex") !== model.sha256) {
    await rm(part);
    throw new Error("ダウンロードしたモデルが壊れていました。もう一度お試しください");
  }
  await rename(part, modelPath(id));
}

/** 続きから1回ぶん受信する。回線が黙り込んだら30秒で打ち切る */
async function transfer(id: ModelId, job: Job) {
  const stall = new AbortController();
  let timer: Timer | undefined;
  const alive = () => {
    clearTimeout(timer);
    timer = setTimeout(() => stall.abort(), 30_000);
  };
  alive();
  try {
    const res = await fetch(`${BASE}/cohere-transcribe-2.0-${id}.gguf`, {
      headers: job.done ? { Range: `bytes=${job.done}-` } : {},
      signal: AbortSignal.any([job.abort.signal, stall.signal]),
    });
    if (!res.ok || !res.body) {
      const error = `モデルをダウンロードできません（HTTP ${res.status}）`;
      throw res.status < 500 && res.status !== 429 ? new PermanentError(error) : new Error(error);
    }
    if (res.status !== 206) job.done = 0;
    const file = await open(partPath(id), job.done ? "a" : "w");
    try {
      for await (const chunk of res.body) {
        alive();
        await file.write(chunk).catch((e) => {
          throw new PermanentError(`モデルを保存できません: ${e.message}`);
        });
        job.done += chunk.length;
      }
    } finally {
      await file.close();
    }
    if (job.done < MODELS[id].size) throw new Error("途中で切断されました");
  } finally {
    clearTimeout(timer);
  }
}
