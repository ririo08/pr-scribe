import { mkdir, readdir, rename, rm, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import type { Segment } from "./prproj";

export const RATE = 16000;
export const CACHE_DIR = join(homedir(), ".cache", "pr-scribe");
const AUDIO_DIR = join(CACHE_DIR, "audio");
const WAV_HEADER = 44;

await mkdir(AUDIO_DIR, { recursive: true });

/** 古いキャッシュを消す */
export async function cleanCache(maxAgeDays = 3) {
  const limit = Date.now() - maxAgeDays * 86_400_000;
  for (const f of await readdir(AUDIO_DIR)) {
    const p = join(AUDIO_DIR, f);
    if ((await stat(p)).mtimeMs < limit) await rm(p, { force: true });
  }
}

/** ffmpegの同時実行数を抑える */
let running = 0;
const waiting: (() => void)[] = [];
async function limited<T>(fn: () => Promise<T>): Promise<T> {
  if (running >= 4) await new Promise<void>((r) => waiting.push(r));
  else running++;
  try {
    return await fn();
  } finally {
    const next = waiting.shift();
    if (next) next();
    else running--;
  }
}

async function ffmpeg(args: string[]) {
  const proc = Bun.spawn(["ffmpeg", "-v", "error", "-nostdin", "-y", ...args], {
    stdout: "ignore",
    stderr: "pipe",
    windowsHide: true,
  });
  const err = await new Response(proc.stderr).text();
  if ((await proc.exited) !== 0) throw new Error(err.trim().split("\n").pop() || "ffmpegが失敗しました");
}

/** atempoは0.5未満を直接指定できないので分割する */
function tempo(speed: number): string[] {
  const out: string[] = [];
  for (; speed < 0.5; speed /= 0.5) out.push("atempo=0.5");
  if (speed !== 1) out.push(`atempo=${speed}`);
  return out;
}

const decoding = new Map<string, Promise<string>>();

/** ソースの区間を16kHzモノラルPCM(s16le)にしてキャッシュし、そのパスを返す */
async function decodeToCache(seg: Segment): Promise<string> {
  const info = await stat(seg.file);
  const key = Bun.hash(
    JSON.stringify([
      seg.file, info.size, info.mtimeMs, seg.stream, seg.channels, seg.weight,
      seg.srcStart.toFixed(5), seg.srcDuration.toFixed(5), seg.speed,
    ]),
  ).toString(16);
  const out = join(AUDIO_DIR, `${key}.pcm`);
  if (await Bun.file(out).exists()) return out;

  let job = decoding.get(key);
  if (!job) {
    job = limited(async () => {
      const tmp = `${out}.tmp`;
      const run = (filters: string[]) =>
        ffmpeg([
          "-ss", seg.srcStart.toFixed(6), "-t", seg.srcDuration.toFixed(6), "-i", seg.file,
          "-map", `0:a:${seg.stream}`, ...(filters.length ? ["-af", filters.join(",")] : []),
          "-ar", String(RATE), "-ac", "1", "-f", "s16le", tmp,
        ]);
      const pan = seg.channels.length
        ? [`pan=mono|c0=${seg.channels.map((c) => `${seg.weight}*c${c}`).join("+")}`]
        : [];
      try {
        await run([...pan, ...tempo(seg.speed)]);
      } catch (e) {
        // チャンネル構成がプロジェクトの記録と違う場合は単純なダウンミックスで拾う
        if (!pan.length) throw e;
        await run(tempo(seg.speed));
      }
      await rename(tmp, out);
      return out;
    }).finally(() => decoding.delete(key));
    decoding.set(key, job);
  }
  return job;
}

/** 複数の区間を1本のモノラル音声に混ぜる。offset はシーケンス上の開始秒 */
export async function mixSegments(
  segments: Segment[],
  offset: number,
  duration: number,
  onProgress?: (done: number, total: number) => void,
  signal?: AbortSignal,
): Promise<Float32Array> {
  const mix = new Float32Array(Math.ceil(duration * RATE));
  let done = 0;
  await Promise.all(
    segments.map(async (seg) => {
      const path = await decodeToCache(seg);
      signal?.throwIfAborted();
      const pcm = new Int16Array(await Bun.file(path).arrayBuffer());
      const at = Math.round((seg.dstStart - offset) * RATE);
      const limit = Math.min(pcm.length, Math.round((seg.srcDuration / seg.speed) * RATE), mix.length - at);
      const scale = seg.gain / 32768;
      for (let i = Math.max(0, -at); i < limit; i++) mix[at + i]! += pcm[i]! * scale;
      onProgress?.(++done, segments.length);
    }),
  );
  return mix;
}

/** 波形表示用に、1秒あたり perSecond 個のピークへ間引く */
export function toPeaks(pcm: Float32Array, perSecond: number): Uint8Array<ArrayBuffer> {
  const step = RATE / perSecond;
  const peaks = new Uint8Array(Math.ceil(pcm.length / step));
  for (let i = 0; i < peaks.length; i++) {
    let max = 0;
    const end = Math.min(pcm.length, (i + 1) * step);
    for (let j = i * step; j < end; j++) {
      const v = Math.abs(pcm[j]!);
      if (v > max) max = v;
    }
    peaks[i] = Math.min(255, Math.round(max * 255));
  }
  return peaks;
}

/** 音割れしないように調整してWAVに保存する */
export async function saveWav(pcm: Float32Array, name: string): Promise<string> {
  let peak = 0;
  for (const v of pcm) peak = Math.max(peak, Math.abs(v));
  const scale = 32767 / Math.max(1, peak);

  const buf = new ArrayBuffer(WAV_HEADER + pcm.length * 2);
  const view = new DataView(buf);
  const text = (at: number, s: string) => [...s].forEach((c, i) => view.setUint8(at + i, c.charCodeAt(0)));
  text(0, "RIFF");
  view.setUint32(4, 36 + pcm.length * 2, true);
  text(8, "WAVEfmt ");
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true);
  view.setUint16(22, 1, true);
  view.setUint32(24, RATE, true);
  view.setUint32(28, RATE * 2, true);
  view.setUint16(32, 2, true);
  view.setUint16(34, 16, true);
  text(36, "data");
  view.setUint32(40, pcm.length * 2, true);
  const samples = new Int16Array(buf, WAV_HEADER);
  for (let i = 0; i < pcm.length; i++) samples[i] = Math.round(pcm[i]! * scale);

  const path = join(AUDIO_DIR, `${name}.wav`);
  await Bun.write(path, buf);
  return path;
}

export const wavPath = (name: string) => join(AUDIO_DIR, `${name}.wav`);

/** saveWav で作ったWAVの一部を読む（単位はサンプル） */
export async function readWav(path: string, start: number, end: number): Promise<Float32Array> {
  const bytes = await Bun.file(path).slice(WAV_HEADER + start * 2, WAV_HEADER + end * 2).arrayBuffer();
  return Float32Array.from(new Int16Array(bytes), (v) => v / 32768);
}

export interface Chunk {
  start: number;
  end: number;
}

/**
 * 認識にかける単位に分割する（単位はサンプル）。
 * 無音を飛ばし、長い発話はいちばん静かな所で切る。
 */
export function splitChunks(pcm: Float32Array): Chunk[] {
  const FRAME = RATE / 50; // 20ms
  const SILENCE = 10 ** (-60 / 20);
  const MAX = 28 * 50;
  const MIN = 12 * 50;
  const PAD = 10; // 0.2秒

  const frames = Math.ceil(pcm.length / FRAME);
  const rms = new Float32Array(frames);
  for (let i = 0; i < frames; i++) {
    let sum = 0;
    const end = Math.min(pcm.length, (i + 1) * FRAME);
    for (let j = i * FRAME; j < end; j++) sum += pcm[j]! * pcm[j]!;
    rms[i] = Math.sqrt(sum / FRAME);
  }

  // 1秒以内の途切れはつながった発話とみなす
  const regions: Chunk[] = [];
  for (let i = 0; i < frames; i++) {
    if (rms[i]! < SILENCE) continue;
    const start = Math.max(0, i - PAD);
    const end = Math.min(frames, i + 1 + PAD);
    const last = regions.at(-1);
    if (last && start - last.end < 50) last.end = end;
    else regions.push({ start, end });
  }

  const pieces: Chunk[] = [];
  for (let { start, end } of regions) {
    while (end - start > MAX) {
      let cut = start + MAX;
      let best = Infinity;
      for (let i = start + MIN; i < start + MAX; i++) {
        let level = 0;
        for (let k = -7; k <= 7; k++) level += rms[i + k] ?? 0;
        if (level <= best) {
          best = level;
          cut = i;
        }
      }
      pieces.push({ start, end: cut });
      start = cut;
    }
    pieces.push({ start, end });
  }

  // 短い断片は文脈が足りず精度が落ちるので、近いものはまとめる
  const merged: Chunk[] = [];
  for (const p of pieces) {
    const last = merged.at(-1);
    if (last && p.start - last.end < 5 * 50 && p.end - last.start <= MAX) last.end = p.end;
    else merged.push({ ...p });
  }
  return merged.map((c) => ({ start: c.start * FRAME, end: Math.min(pcm.length, c.end * FRAME) }));
}
