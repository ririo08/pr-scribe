import { XMLParser } from "fast-xml-parser";
import { existsSync } from "node:fs";
import { basename, dirname, resolve } from "node:path";

/** Premiereの時間単位。1秒 = 254016000000 tick */
const TICKS = 254016000000;
/** ボリュームエフェクトの「レベル」は +15dB が 1.0 なので、0dB はこの値になる */
const UNITY_LEVEL = 10 ** (-15 / 20);
const MAX_NEST = 8;

/** ソースファイル内の、ある音声ストリームの使用チャンネル */
export interface Part {
  file: string;
  exists: boolean;
  /** ffmpegの 0:a:N に渡す番号 */
  stream: number;
  channels: number[];
  /** 1チャンネルあたりの重み（モノラルへのダウンミックス用） */
  weight: number;
}

export interface Clip {
  id: string;
  name: string;
  /** シーケンス上の位置（秒） */
  start: number;
  end: number;
  /** ソースのイン点（秒） */
  in: number;
  speed: number;
  gain: number;
  muted: boolean;
  /** エッセンシャルサウンドの分類（dialog / music など） */
  tag: string | null;
  /** 使えない場合の理由 */
  problem: string | null;
  parts: Part[];
  nested: string | null;
}

export interface Track {
  index: number;
  name: string;
  muted: boolean;
  clips: Clip[];
}

export interface Sequence {
  id: string;
  name: string;
  duration: number;
  tracks: Track[];
}

export interface Project {
  name: string;
  path: string | null;
  sequences: Sequence[];
}

/** ffmpegで取り出す最小単位。dstStart はシーケンス上の秒 */
export interface Segment {
  file: string;
  stream: number;
  channels: number[];
  weight: number;
  srcStart: number;
  srcDuration: number;
  dstStart: number;
  speed: number;
  gain: number;
}

type Node = Record<string, any>;

const arr = (v: any): Node[] => (v == null || v === "" ? [] : Array.isArray(v) ? v : [v]);
const num = (v: any, fallback = 0) => (v == null || v === "" ? fallback : Number(v));
const sec = (v: any) => num(v) / TICKS;

export function parseProject(bytes: Uint8Array<ArrayBuffer>, name: string, path: string | null): Project {
  const gzipped = bytes[0] === 0x1f && bytes[1] === 0x8b;
  const xml = new TextDecoder().decode(gzipped ? Bun.gunzipSync(bytes) : bytes);
  const root = new XMLParser({
    ignoreAttributes: false,
    attributeNamePrefix: "@",
    parseTagValue: false,
  }).parse(xml).PremiereData as Node | undefined;
  if (!root) throw new Error("Premiere Proのプロジェクトファイルではないようです");

  // XML直下に全オブジェクトが平置きされ、ObjectRef / ObjectURef で相互参照している
  const objects = new Map<string, { type: string; node: Node }>();
  for (const [type, value] of Object.entries(root)) {
    if (type.startsWith("@")) continue;
    for (const node of arr(value)) {
      const id = node["@ObjectID"] ?? node["@ObjectUID"];
      if (id) objects.set(id, { type, node });
    }
  }
  const ref = (n: Node | undefined) => objects.get(n?.["@ObjectRef"] ?? n?.["@ObjectURef"] ?? "");

  const resolveFile = (media: Node): { file: string; exists: boolean } => {
    const direct = [media.ActualMediaFilePath, media.FilePath].flatMap(arr).map(String);
    const candidates = [...direct];
    if (path) {
      const dir = dirname(path);
      candidates.push(...arr(media.RelativePath).map((p) => resolve(dir, String(p))));
      candidates.push(...direct.map((p) => resolve(dir, basename(p))));
    }
    const found = candidates.find((p) => existsSync(p));
    return { file: found ?? direct[0] ?? "", exists: !!found };
  };

  const readParts = (clip: Node): Part[] => {
    const contents = arr(clip.SecondaryContents?.SecondaryContentItem).map((i) => ref(i)?.node);
    const uses = contents.length
      ? contents.map((c) => ({ source: ref(c?.Content)?.node, channel: num(c?.ChannelIndex) }))
      : [{ source: ref(clip.Clip?.Source)?.node, channel: -1 }];
    const parts = new Map<string, Part>();
    for (const { source, channel } of uses) {
      // 割り当てなしのチャンネルは 2^64-1 で表される
      if (channel > 64) continue;
      const media = ref(source?.MediaSource?.Media)?.node;
      if (!media) continue;
      const { file, exists } = resolveFile(media);
      const stream = num(media.StreamNumber);
      const key = `${stream}|${file}`;
      const part = parts.get(key) ?? { file, exists, stream, channels: [], weight: 1 / uses.length };
      if (channel >= 0 && !part.channels.includes(channel)) part.channels.push(channel);
      parts.set(key, part);
    }
    // 片chを両chに複製している場合などは、残ったチャンネルだけで平均する
    const total = [...parts.values()].reduce((n, p) => n + p.channels.length, 0);
    for (const p of parts.values()) p.weight = total ? 1 / total : 1;
    return [...parts.values()];
  };

  const readVolume = (item: Node): number => {
    const chain = ref(item.ClipTrackItem?.ComponentOwner?.Components)?.node;
    let gain = 1;
    for (const c of arr(chain?.ComponentChain?.Components?.Component)) {
      const fx = ref(c)?.node;
      if (!String(fx?.FilterMatchName ?? "").startsWith("Internal Volume")) continue;
      for (const p of arr(fx?.AudioComponent?.Component?.Params?.Param)) {
        const param = ref(p)?.node;
        // "時刻,値,..." 形式。ミュートのパラメータは真偽値なので対象外
        const value = Number(String(param?.StartKeyframe ?? "").split(",")[1]);
        if (Number.isFinite(value)) gain *= value / UNITY_LEVEL;
      }
    }
    return gain;
  };

  const readClip = (id: string, item: Node): Clip | null => {
    const trackItem = item.ClipTrackItem?.TrackItem;
    const sub = ref(item.ClipTrackItem?.SubClip)?.node;
    const body = ref(sub?.Clip);
    const start = sec(trackItem?.Start);
    const end = sec(trackItem?.End);
    if (!body || end <= start) return null;

    const remix = body.type === "RemixClip";
    const clip: Node = remix ? (body.node.AudioClip ?? {}) : body.node;
    const source = ref(clip.Clip?.Source);
    const nested = source?.type === "AudioSequenceSource";
    const parts = nested ? [] : readParts(clip);
    const speed = num(clip.Clip?.PlaybackSpeed, 1);

    let problem: string | null = null;
    if (remix) problem = "リミックスされたクリップは未対応です";
    else if (clip.Clip?.PlayBackwards === "true" || speed <= 0) problem = "逆再生クリップは未対応です";
    else if (!nested && !parts.length) problem = "音声ソースが見つかりません";
    else {
      const missing = parts.find((p) => !p.exists);
      if (missing) problem = `メディアがオフラインです: ${missing.file}`;
    }

    return {
      id,
      name: String(sub?.Name ?? "") || basename(parts[0]?.file ?? "") || "(名称なし)",
      start,
      end,
      in: sec(clip.Clip?.InPoint),
      speed,
      gain: num(clip.Gain, 1) * readVolume(item),
      muted: item.ClipTrackItem?.IsMuted === "true" || trackItem?.IsMuted === "true",
      tag: trackItem?.Node?.Properties?.["ESP.Tag"] ?? null,
      problem,
      parts,
      nested: nested ? (source.node.SequenceSource?.Sequence?.["@ObjectURef"] ?? null) : null,
    };
  };

  const sequences: Sequence[] = arr(root.Sequence).map((seq) => {
    const group = arr(seq.TrackGroups?.TrackGroup)
      .map((g) => ref(g.Second))
      .find((g) => g?.type === "AudioTrackGroup");
    const tracks = arr(group?.node.TrackGroup?.Tracks?.Track)
      .map((t) => ref(t))
      .filter((t) => t?.type === "AudioClipTrack")
      .map((t, index): Track => {
        const track = t!.node.ClipTrack;
        const props = track?.Track?.Node?.Properties;
        const clips = arr(track?.ClipItems?.TrackItems?.TrackItem)
          .map((i) => {
            const item = ref(i);
            return item ? readClip(String(i["@ObjectRef"]), item.node) : null;
          })
          .filter((c) => c !== null)
          .sort((a, b) => a.start - b.start);
        return {
          index,
          name: String(props?.["MZ.TrackName"] ?? `A${index + 1}`),
          muted: track?.Track?.IsMuted === "true",
          clips,
        };
      });
    return {
      id: String(seq["@ObjectUID"]),
      name: String(seq.Name ?? "(名称なし)"),
      duration: Math.max(0, ...tracks.flatMap((t) => t.clips.map((c) => c.end))),
      tracks,
    };
  });

  const project = { name, path, sequences };
  markBrokenNests(project);
  return project;
}

/** 中身が1つも再生できないネストを「使えない」扱いにする */
function markBrokenNests(project: Project) {
  for (const clip of project.sequences.flatMap((s) => s.tracks.flatMap((t) => t.clips))) {
    if (clip.nested && !clip.problem && !expandClip(project, clip).length) {
      clip.problem = "ネストの中に使える音声がありません";
    }
  }
}

/** クリップを、ネストを展開しながら実ファイルの区間に分解する */
export function expandClip(project: Project, clip: Clip, depth = 0): Segment[] {
  if (clip.problem || depth > MAX_NEST) return [];
  const length = clip.end - clip.start;

  if (!clip.nested) {
    return clip.parts.map((p) => ({
      file: p.file,
      stream: p.stream,
      channels: p.channels,
      weight: p.weight,
      srcStart: clip.in,
      srcDuration: length * clip.speed,
      dstStart: clip.start,
      speed: clip.speed,
      gain: clip.gain,
    }));
  }

  const child = project.sequences.find((s) => s.id === clip.nested);
  if (!child) return [];
  const from = clip.in;
  const to = clip.in + length * clip.speed;
  return child.tracks
    .filter((t) => !t.muted)
    .flatMap((t) => t.clips.filter((c) => !c.muted))
    .flatMap((c) => expandClip(project, c, depth + 1))
    .flatMap((s): Segment[] => {
      const begin = Math.max(s.dstStart, from);
      const finish = Math.min(s.dstStart + s.srcDuration / s.speed, to);
      if (finish <= begin) return [];
      return [
        {
          ...s,
          srcStart: s.srcStart + (begin - s.dstStart) * s.speed,
          srcDuration: (finish - begin) * s.speed,
          dstStart: clip.start + (begin - from) / clip.speed,
          speed: s.speed * clip.speed,
          gain: s.gain * clip.gain,
        },
      ];
    });
}
