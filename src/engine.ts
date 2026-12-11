import { mkdir, open, rename, stat } from "node:fs/promises";
import { dirname, join } from "node:path";
import { CACHE_DIR } from "./audio";
import type { RunRequest, RunResponse } from "./worker";

const MODEL = {
  url: "https://huggingface.co/handy-computer/cohere-transcribe-2.0-gguf/resolve/main/cohere-transcribe-2.0-Q8_0.gguf",
  path: join(CACHE_DIR, "models", "cohere-transcribe-2.0-Q8_0.gguf"),
  size: 2352361856,
  sha256: "5541edf296d1c2eac72aa299d653ad750dc1161c8986e1a3df560c3f1507d9ca",
};
/** 使われないまま放置されたらVRAMを返す */
const IDLE_MS = 5 * 60_000;

const fileSize = (p: string) => stat(p).then((s) => s.size, () => 0);

/** モデルが無ければダウンロードする。中断しても続きから再開できる */
export async function ensureModel(onProgress: (done: number, total: number) => void, signal: AbortSignal) {
  if ((await fileSize(MODEL.path)) === MODEL.size) return;
  const tmp = `${MODEL.path}.part`;
  await mkdir(dirname(tmp), { recursive: true });

  let done = await fileSize(tmp);
  if (done < MODEL.size) {
    const res = await fetch(MODEL.url, { headers: done ? { Range: `bytes=${done}-` } : {}, signal });
    if (!res.ok || !res.body) throw new Error(`モデルをダウンロードできません (HTTP ${res.status})`);
    if (res.status !== 206) done = 0;
    const file = await open(tmp, done ? "a" : "w");
    try {
      let reported = 0;
      for await (const part of res.body) {
        await file.write(part);
        done += part.length;
        if (Date.now() - reported > 200) onProgress(done, MODEL.size);
        else continue;
        reported = Date.now();
      }
    } finally {
      await file.close();
    }
  }

  const hash = new Bun.CryptoHasher("sha256");
  for await (const part of Bun.file(tmp).stream()) hash.update(part);
  if (hash.digest("hex") !== MODEL.sha256) {
    await Bun.file(tmp).delete();
    throw new Error("ダウンロードしたモデルが壊れていました。もう一度実行してください");
  }
  await rename(tmp, MODEL.path);
}

type Pending = { resolve: (r: RunResponse) => void; reject: (e: Error) => void };

let worker: Bun.Subprocess | undefined;
let idle: Timer | undefined;
let nextId = 0;
const pending = new Map<number, Pending>();

function startWorker() {
  const proc = Bun.spawn([process.execPath, join(import.meta.dir, "worker.ts"), MODEL.path], {
    stdio: ["ignore", "inherit", "inherit"],
    windowsHide: true,
    ipc: (message: RunResponse) => {
      pending.get(message.id)?.resolve(message);
      pending.delete(message.id);
    },
    onExit: () => {
      if (worker === proc) worker = undefined;
      for (const p of pending.values()) p.reject(new Error("音声認識プロセスが異常終了しました"));
      pending.clear();
    },
  });
  return proc;
}

function send(req: Omit<RunRequest, "id">): Promise<RunResponse> {
  const id = nextId++;
  worker ??= startWorker();
  return new Promise((resolve, reject) => {
    pending.set(id, { resolve, reject });
    worker!.send({ ...req, id });
  });
}

/** 1区間を認識する。プロセスが落ちたら一度だけやり直す */
export async function recognize(req: Omit<RunRequest, "id">) {
  clearTimeout(idle);
  try {
    const res = await send(req).catch(() => send(req));
    if (!res.ok) throw new Error(res.error);
    return res;
  } finally {
    idle = setTimeout(stopWorker, IDLE_MS);
    idle.unref();
  }
}

export function stopWorker() {
  worker?.kill();
}
