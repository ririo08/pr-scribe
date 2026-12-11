import { modelPath } from "./models";
import { self } from "./paths";
import type { Device, ModelId } from "./protocol";
import type { RunRequest, RunResponse, WorkerMessage } from "./worker";

/** 使われないまま放置されたらVRAMを返す */
const IDLE_MS = 5 * 60_000;

type Job = Omit<RunRequest, "id">;

interface Engine {
  model: ModelId;
  device: Device;
  proc: Bun.Subprocess;
  /** 実際に使われている装置の名前。読み込みが終わるまでは null */
  running: string | null;
  pending: Map<number, { resolve: (r: RunResponse) => void; reject: (e: Error) => void }>;
}

let engine: Engine | null = null;
let idle: Timer | undefined;
let nextId = 0;

function launch(model: ModelId, device: Device): Engine {
  const pending: Engine["pending"] = new Map();
  const proc = Bun.spawn(self("--worker", modelPath(model)), {
    env: { ...process.env, PR_SCRIBE_DEVICE: device },
    stdio: ["ignore", "inherit", "inherit"],
    windowsHide: true,
    ipc: (message: WorkerMessage) => {
      if ("device" in message) return void (started.running = message.device);
      pending.get(message.id)?.resolve(message);
      pending.delete(message.id);
    },
    onExit: () => {
      if (engine === started) engine = null;
      for (const p of pending.values()) p.reject(new Error("音声認識プロセスが異常終了しました"));
      pending.clear();
    },
  });
  const started: Engine = { model, device, proc, running: null, pending };
  return started;
}

async function send(model: ModelId, device: Device, job: Job): Promise<RunResponse> {
  if (engine && (engine.model !== model || engine.device !== device)) await stopEngine();
  const target = (engine ??= launch(model, device));
  const id = nextId++;
  return new Promise((resolve, reject) => {
    target.pending.set(id, { resolve, reject });
    target.proc.send({ ...job, id });
  });
}

/** 1区間を認識する。プロセスが落ちたら一度だけやり直す */
export async function recognize(model: ModelId, device: Device, job: Job) {
  clearTimeout(idle);
  try {
    const res = await send(model, device, job).catch(() => send(model, device, job));
    if (!res.ok) throw new Error(res.error);
    return res;
  } finally {
    clearTimeout(idle);
    idle = setTimeout(stopEngine, IDLE_MS);
    idle.unref();
  }
}

/** メモリに読み込まれているモデル */
export const loadedModel = () => (engine?.running ? { model: engine.model, device: engine.running } : null);
export const isBusy = () => !!engine?.pending.size;

/** モデルをメモリから降ろす */
export async function stopEngine() {
  const target = engine;
  engine = null;
  target?.proc.kill();
  await target?.proc.exited;
}
