import { mkdir } from "node:fs/promises";
import { basename, resolve } from "node:path";
import { type Chunk, RATE, prepareCache, mixSegments, saveWav, splitChunks, toPeaks, wavPath } from "./audio";
import { toTokens } from "./cues";
import { isBusy, loadedModel, recognize, stopEngine } from "./engine";
import { MODEL_DIR, cancel, download, ensureModel, isModelId, listModels, remove } from "./models";
import { FFMPEG, LIB_DIR, self } from "./paths";
import { type Clip, type Project, expandClip, parseProject } from "./prproj";
import type { ClipView, ModelAction, ModelsView, ProjectView, TranscribeEvent, TranscribeRequest } from "./protocol";
import index from "./web/index.html";
import { acquireSingleInstance } from "./win32";

const PEAKS_PER_SECOND = 50;

class UserError extends Error {}

const projects = new Map<string, Project>();

async function load(bytes: Uint8Array<ArrayBuffer>, name: string, path: string | null): Promise<ProjectView> {
  let project: Project;
  try {
    project = parseProject(bytes, name, path);
  } catch (e) {
    throw new UserError(`プロジェクトを読み込めませんでした: ${(e as Error).message}`);
  }
  const id = Bun.hash(path ?? name).toString(36);
  projects.set(id, project);
  return view(id, project);
}

async function loadPath(path: string) {
  const file = Bun.file(path);
  if (!path.toLowerCase().endsWith(".prproj") || !(await file.exists())) {
    throw new UserError(`.prproj ファイルが見つかりません: ${path}`);
  }
  return load(await file.bytes(), basename(path), path);
}

function view(id: string, project: Project): ProjectView {
  const nested = new Set(project.sequences.flatMap((s) => s.tracks.flatMap((t) => t.clips.map((c) => c.nested))));
  const clipView = (c: Clip): ClipView => ({
    id: c.id,
    name: c.name,
    start: c.start,
    end: c.end,
    muted: c.muted,
    tag: c.tag,
    problem: c.problem,
    stream: c.parts[0]?.stream ?? null,
  });
  return {
    id,
    name: project.name,
    path: project.path,
    sequences: project.sequences.map((s) => ({
      id: s.id,
      name: s.name,
      duration: s.duration,
      nested: nested.has(s.id),
      tracks: s.tracks.map((t) => ({ ...t, clips: t.clips.map(clipView) })),
    })),
  };
}

function find(projectId: string, sequenceId: string) {
  const project = projects.get(projectId);
  const sequence = project?.sequences.find((s) => s.id === sequenceId);
  if (!project || !sequence) throw new UserError("プロジェクトを開き直してください");
  return { project, sequence };
}

function selected(req: Pick<TranscribeRequest, "project" | "sequence" | "clips">) {
  const { project, sequence } = find(req.project, req.sequence);
  const ids = new Set(req.clips);
  const clips = sequence.tracks.flatMap((t) => t.clips).filter((c) => ids.has(c.id) && !c.problem);
  if (!clips.length) throw new UserError("文字起こしする音声を選んでください");
  const segments = clips.flatMap((c) => expandClip(project, c));
  return { segments, duration: Math.max(...clips.map((c) => c.end)) };
}

type Mix = { name: string; pcm: Float32Array };

async function makeMix(
  req: Parameters<typeof selected>[0],
  onProgress?: (done: number, total: number) => void,
  signal?: AbortSignal,
): Promise<Mix> {
  const { segments, duration } = selected(req);
  const name = `mix-${Bun.hash(JSON.stringify([segments, duration])).toString(16)}`;
  const pcm = await mixSegments(segments, 0, duration, onProgress, signal);
  await saveWav(pcm, name);
  return { name, pcm };
}

function transcribe(req: TranscribeRequest): Response {
  if (!isModelId(req.model)) throw new UserError("モデルを選んでください");
  const abort = new AbortController();
  const encoder = new TextEncoder();
  const stream = new ReadableStream<Uint8Array>({
    async start(controller) {
      const emit = (event: TranscribeEvent) => {
        if (!abort.signal.aborted) controller.enqueue(encoder.encode(`${JSON.stringify(event)}\n`));
      };
      try {
        const step = (phase: "mix" | "model" | "recognize") => (done: number, total: number) =>
          emit({ type: "progress", phase, done, total });

        const mix = await makeMix(req, step("mix"), abort.signal);
        emit({ type: "mix", name: mix.name });
        await ensureModel(req.model, step("model"), abort.signal);

        const chunks = splitChunks(mix.pcm);
        const progress = step("recognize");
        progress(0, chunks.length);
        for (const [i, chunk] of chunks.entries()) {
          if (abort.signal.aborted) return;
          const tokens = await recognizeChunk(mix.name, chunk, req);
          if (tokens.length) emit({ type: "tokens", tokens });
          progress(i + 1, chunks.length);
        }
        emit({ type: "done" });
      } catch (e) {
        if (!abort.signal.aborted) emit({ type: "error", message: message(e) });
      } finally {
        if (!abort.signal.aborted) controller.close();
      }
    },
    cancel: () => abort.abort(),
  });
  return new Response(stream, { headers: { "Content-Type": "application/x-ndjson" } });
}

async function recognizeChunk(mix: string, { start, end }: Chunk, req: TranscribeRequest) {
  const { text, words } = await recognize(req.model, req.device === "cpu" ? "cpu" : "auto", {
    wav: wavPath(mix), start, end, language: req.language, style: req.style,
  });
  const offset = start / RATE;
  return toTokens(
    text,
    words.map((w) => ({ text: w.text, start: offset + w.t0Ms / 1000, end: offset + w.t1Ms / 1000 })),
    offset,
    end / RATE,
  );
}

const modelsView = async (): Promise<ModelsView> => ({ models: await listModels(), loaded: loadedModel() });

async function manageModels(req: ModelAction) {
  if (req.action === "folder") {
    await mkdir(MODEL_DIR, { recursive: true });
    Bun.spawn(["explorer.exe", MODEL_DIR]);
    return;
  }
  const id = "id" in req ? req.id : null;
  if (id !== null && !isModelId(id)) throw new UserError("不明なモデルです");
  if (req.action === "download") void download(req.id).catch(() => {});
  else if (req.action === "cancel") await cancel(req.id);
  else {
    if (req.action === "unload" || loadedModel()?.model === id) {
      if (isBusy()) throw new UserError("文字起こしが終わってからお試しください");
      await stopEngine();
    }
    if (req.action === "delete") await remove(req.id);
  }
}

function message(e: unknown): string {
  console.error(e);
  return e instanceof Error ? e.message : String(e);
}

type Handler = (req: Request) => Response | Promise<Response>;

/** 他のサイトを開いたブラウザから、このローカルAPIを叩かれないようにする */
const api =
  (handler: Handler): Handler =>
  async (req) => {
    const origin = req.headers.get("origin");
    const host = req.headers.get("host");
    const allowed = [`localhost:${server.port}`, `127.0.0.1:${server.port}`];
    if (!host || !allowed.includes(host) || (origin && origin !== `http://${host}`)) {
      return new Response("Forbidden", { status: 403 });
    }
    try {
      return await handler(req);
    } catch (e) {
      if (!(e instanceof UserError)) console.error(e);
      return Response.json({ error: (e as Error).message }, { status: e instanceof UserError ? 400 : 500 });
    }
  };

const param = (req: Request, name: string) => new URL(req.url).searchParams.get(name) ?? "";

const serve = (port: number, initialPath: string | null) =>
  Bun.serve({
    development: !LIB_DIR,
    hostname: "127.0.0.1",
    port,
    idleTimeout: 0,
    maxRequestBodySize: 512 * 1024 * 1024,
    routes: {
      "/": index,
      "/api/initial": api(async () => Response.json(initialPath ? await loadPath(initialPath) : null)),
      "/api/open": {
        POST: api(async (req) => Response.json(await loadPath(((await req.json()) as { path: string }).path))),
      },
      "/api/upload": {
        POST: api(async (req) => Response.json(await load(await req.bytes(), param(req, "name"), null))),
      },
      "/api/peaks": api(async (req) => {
        const { project, sequence } = find(param(req, "project"), param(req, "sequence"));
        const clip = sequence.tracks.flatMap((t) => t.clips).find((c) => c.id === param(req, "clip"));
        if (!clip) return new Response("Not found", { status: 404 });
        const pcm = await mixSegments(expandClip(project, clip), clip.start, clip.end - clip.start);
        return new Response(toPeaks(pcm, PEAKS_PER_SECOND));
      }),
      "/api/mix": {
        POST: api(async (req) => Response.json({ name: (await makeMix(await req.json())).name })),
      },
      "/api/audio": api(async (req) => {
        const name = param(req, "name");
        const file = Bun.file(wavPath(name));
        const valid = /^mix-[0-9a-f]+$/.test(name) && (await file.exists());
        return valid ? new Response(file) : new Response("Not found", { status: 404 });
      }),
      "/api/transcribe": { POST: api(async (req) => transcribe(await req.json())) },
      "/api/models": {
        GET: api(async () => Response.json(await modelsView())),
        POST: api(async (req) => {
          await manageModels((await req.json()) as ModelAction);
          return Response.json(await modelsView());
        }),
      },
      "/api/save": {
        POST: api(async (req) => {
          const { path, srt } = (await req.json()) as { path: string; srt: string };
          if (!path.toLowerCase().endsWith(".srt")) throw new UserError("拡張子は .srt にしてください");
          await Bun.write(path, srt);
          return new Response(null, { status: 204 });
        }),
      },
    },
    fetch: () => new Response("Not found", { status: 404 }),
  });

let server: ReturnType<typeof serve>;

/** サーバーを立てて窓を開く。PR_SCRIBE_NO_WINDOW があれば窓は開かない（動作確認用） */
export async function start(projectPath: string | undefined) {
  const headless = !!process.env.PR_SCRIBE_NO_WINDOW;
  if (!headless && !acquireSingleInstance()) process.exit(0);
  if (!Bun.which(FFMPEG)) {
    throw new Error(`ffmpegが見つかりません: ${FFMPEG}`);
  }
  await prepareCache();

  const initialPath = projectPath ? resolve(projectPath) : null;
  try {
    // 画面の設定はポートごとに保存されるので、なるべく同じ番号を使う
    server = serve(Number(process.env.PORT ?? 4178), initialPath);
  } catch {
    server = serve(0, initialPath);
  }
  const url = `http://127.0.0.1:${server.port}/`;
  console.log(`pr-scribe を起動しました: ${url}`);
  process.on("SIGINT", () => process.exit(0));
  if (headless) return;

  const window = Bun.spawn(self("--window", url), { stdio: ["ignore", "inherit", "inherit"] });
  await window.exited;
  await stopEngine();
  process.exit(0);
}
