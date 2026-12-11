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

export interface TranscribeRequest {
  project: string;
  sequence: string;
  clips: string[];
  language: string;
  style: "verbatim" | "clean";
}

export type TranscribeEvent =
  | { type: "progress"; phase: "mix" | "model" | "recognize"; done: number; total: number }
  | { type: "mix"; name: string }
  | { type: "tokens"; tokens: Token[] }
  | { type: "done" }
  | { type: "error"; message: string };
