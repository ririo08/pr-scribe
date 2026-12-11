import type { Token } from "./cues";

export interface ClipView {
  id: string;
  name: string;
  start: number;
  end: number;
  muted: boolean;
  tag: string | null;
  problem: string | null;
  stream: number | null;
}

export interface TrackView {
  index: number;
  name: string;
  muted: boolean;
  clips: ClipView[];
}

export interface SequenceView {
  id: string;
  name: string;
  duration: number;
  /** ほかのシーケンスの中で使われている */
  nested: boolean;
  tracks: TrackView[];
}

export interface ProjectView {
  id: string;
  name: string;
  path: string | null;
  sequences: SequenceView[];
}

export type ModelId = "Q8_0" | "Q5_K_M" | "Q4_K_M";
export type Device = "auto" | "cpu";

export interface ModelView {
  id: ModelId;
  label: string;
  size: number;
  /** ダウンロード済みのバイト数 */
  done: number;
  state: "none" | "paused" | "downloading" | "verifying" | "ready";
  error: string | null;
}

export interface ModelsView {
  models: ModelView[];
  /** メモリに読み込まれているモデル */
  loaded: { model: ModelId; device: string } | null;
}

export type ModelAction = { action: "unload" | "folder" } | { action: "download" | "cancel" | "delete"; id: ModelId };

export interface TranscribeRequest {
  project: string;
  sequence: string;
  clips: string[];
  language: string;
  style: "verbatim" | "clean";
  model: ModelId;
  device: Device;
}

export type TranscribeEvent =
  | { type: "progress"; phase: "mix" | "model" | "recognize"; done: number; total: number }
  | { type: "mix"; name: string }
  | { type: "tokens"; tokens: Token[] }
  | { type: "done" }
  | { type: "error"; message: string };
