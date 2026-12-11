// 認識結果(単語と時刻)から字幕を組み立てる。サーバーとブラウザの両方で使う。
import { loadDefaultJapaneseParser } from "budoux";

/** 句読点まで含んだ文字列と、その発話時刻（シーケンス上の秒） */
export interface Token {
  text: string;
  start: number;
  end: number;
}

export interface Cue {
  start: number;
  end: number;
  text: string;
}

export interface CueOptions {
  /** 1字幕の最大文字数。全角1・半角0.5で数える */
  maxChars: number;
  /** この秒数以上黙ったら字幕を分ける */
  gap: number;
  /** 句読点を消す */
  stripPunctuation: boolean;
}

const SENTENCE_END = /[。．！？!?]$|\.\s$/;
/** 次の単語にくっつける部分。開きかっこのほか、単語列から抜け落ちた文字（「採用」の「採」など）も含む */
const LEADING = /[「『（(【［[《〈“‘\p{L}\p{N}ー]+$/u;
/** 句読点がなくても文の終わりらしい所。直後が漢字・カタカナなら、別の文とみなして切れ目の候補にする */
const PREDICATE = /(?:です|ます|でした|ました|ません|ましょう)[かねよ]?$/;
const PREDICATE_BREAK = /(?<=(?:です|ます|でした|ました|ません|ましょう)[かねよ]?)(?=[\u30a1-\u30fa\u4e00-\u9fff])/;
/** 前の文節と切り離すと読みにくい、補助的な言葉 */
const CLINGY = /^(?:思[いうっ]|い[うきくけまるた]|言[いうっ]|く[るだ]|し[たてま]|な[いっりる]|でき|お[りき])/;
const JAPANESE = /[぀-ヿ㐀-鿿]/;

const budoux = loadDefaultJapaneseParser();

/**
 * モデルの単語列には句読点が付かないので、全文と突き合わせて補う。
 * 返るトークンをつなげると必ず全文に一致する。
 */
export function toTokens(text: string, words: Token[], start: number, end: number): Token[] {
  const full = text.trim();
  const tokens: Token[] = [];
  let pos = 0;
  let prefix = "";
  for (const w of words) {
    const word = w.text.trim();
    if (!word) continue;
    const at = full.indexOf(word, pos);
    if (at < 0) continue;
    const between = full.slice(pos, at);
    const last = tokens.at(-1);
    if (last) {
      prefix = between.match(LEADING)?.[0] ?? "";
      last.text += between.slice(0, between.length - prefix.length);
    } else {
      prefix = between;
    }
    tokens.push({ text: prefix + word, start: w.start, end: Math.max(w.start, w.end) });
    pos = at + word.length;
  }
  const rest = full.slice(pos);
  const last = tokens.at(-1);
  if (last) last.text += rest;
  else if (rest) tokens.push({ text: rest, start, end });
  return tokens;
}

/** 全角1・半角0.5 */
export function width(text: string): number {
  let n = 0;
  for (const c of text) n += c.charCodeAt(0) < 0x100 || (c >= "｡" && c <= "ﾟ") ? 0.5 : 1;
  return n;
}

export function buildCues(tokens: Token[], opt: CueOptions): Cue[] {
  // 1. 文末と無音で区切る
  const sentences: Token[][] = [];
  for (const t of tokens) {
    const current = sentences.at(-1);
    const prev = current?.at(-1);
    // 数字や英単語は、ゆっくり読み上げていても途中で割らない
    const unbroken = prev && /[\w.]$/.test(prev.text) && /^\w/.test(t.text);
    const split = !prev || SENTENCE_END.test(prev.text) || (!unbroken && t.start - prev.end >= opt.gap);
    if (!current || split) sentences.push([t]);
    else current.push(t);
  }

  // 2. 長い文は文節の切れ目で分ける
  const cues = sentences
    .flatMap((s) => splitSentence(s, opt.maxChars))
    .map((c) => ({ ...c, text: tidy(c.text, opt) }))
    .filter((c) => c.text);

  // 3. 読めるだけの表示時間を確保する（次の字幕には重ねない）
  return cues.map((c, i) => {
    const next = cues[i + 1]?.start ?? Infinity;
    const end = Math.max(c.end + 0.2, c.start + 0.8);
    return { ...c, end: Math.max(c.start + 0.05, Math.min(next, end)) };
  });
}

function tidy(text: string, opt: CueOptions): string {
  if (opt.stripPunctuation) text = text.replace(/[。、．，]/g, (_, i: number) => (i === text.length - 1 ? "" : " "));
  return text.replace(/\s+/g, " ").trim();
}

function splitSentence(tokens: Token[], maxChars: number): Cue[] {
  const text = tokens.map((t) => t.text).join("");
  const last = tokens.at(-1)!;
  if (width(text.trim()) <= maxChars) return [{ text, start: tokens[0]!.start, end: last.end }];

  const starts: number[] = [];
  const ends: number[] = [];
  for (const t of tokens) {
    const step = (t.end - t.start) / t.text.length;
    for (let i = 0; i < t.text.length; i++) {
      starts.push(t.start + step * i);
      ends.push(t.start + step * (i + 1));
    }
  }

  // bounds[i] は i番目の文節の開始位置。文節だけで上限を超えるものは文字数で割る
  const units = JAPANESE.test(text)
    ? budoux.parse(text).flatMap((p) => p.split(PREDICATE_BREAK))
    : text.split(/(?<=\s)/);
  const phrases = units.flatMap((p) => (width(p.trim()) <= maxChars ? [p] : hardSplit(p, maxChars)));
  const bounds = [0];
  for (const p of phrases) bounds.push(bounds.at(-1)! + p.length);

  // 行の長さがなるべく揃い、読点や間で切れるように動的計画法で選ぶ
  const n = phrases.length;
  const lineCount = Math.ceil(width(text) / maxChars);
  const ideal = width(text) / lineCount;
  const cost = new Array<number>(n + 1).fill(Infinity);
  const from = new Array<number>(n + 1).fill(0);
  cost[0] = 0;
  for (let j = 1; j <= n; j++) {
    for (let i = j - 1; i >= 0; i--) {
      const line = text.slice(bounds[i], bounds[j]).trim();
      const w = width(line);
      if (w > maxChars && i < j - 1) break;
      let c = cost[i]! + ((w - ideal) / maxChars) ** 2 + 0.05;
      if (j < n) {
        const at = bounds[j]!;
        const pause = starts[at]! - ends[at - 1]!;
        if (/[、，,]\s*$/.test(line)) c -= 0.15;
        if (PREDICATE.test(line)) c -= 0.25;
        if (/の$/.test(line)) c += 0.1;
        if (CLINGY.test(phrases[j]!)) c += 0.15;
        c -= Math.min(0.3, Math.max(0, pause) * 0.6);
      }
      if (c < cost[j]!) {
        cost[j] = c;
        from[j] = i;
      }
    }
  }

  const cues: Cue[] = [];
  for (let j = n; j > 0; j = from[j]!) {
    const a = bounds[from[j]!]!;
    const b = bounds[j]!;
    cues.unshift({ text: text.slice(a, b), start: starts[a]!, end: ends[b - 1]! });
  }
  return cues;
}

const segmenter = new Intl.Segmenter("ja", { granularity: "word" });

/** 上限を超える文節を、なるべく単語の途中を避けて割る */
function hardSplit(phrase: string, maxChars: number): string[] {
  // 辞書にないカタカナ語は細切れにされるので、つなぎ直す
  const units: string[] = [];
  for (const { segment } of segmenter.segment(phrase)) {
    if (units.length && /[ァ-ヺー]$/.test(units.at(-1)!) && /^[ァ-ヺー]/.test(segment)) units[units.length - 1] += segment;
    else units.push(segment);
  }
  const out = [""];
  const push = (s: string) => {
    if (out.at(-1) && width(out.at(-1)! + s) > maxChars) out.push("");
    out[out.length - 1] += s;
  };
  for (const u of units) width(u) <= maxChars ? push(u) : [...u].forEach(push);
  return out;
}

export function formatTime(seconds: number, separator = ","): string {
  const ms = Math.round(Math.max(0, seconds) * 1000);
  const pad = (n: number, len = 2) => String(Math.floor(n)).padStart(len, "0");
  return `${pad(ms / 3_600_000)}:${pad((ms / 60_000) % 60)}:${pad((ms / 1000) % 60)}${separator}${pad(ms % 1000, 3)}`;
}

export function toSrt(cues: Cue[]): string {
  return cues
    .filter((c) => c.text.trim())
    .map((c, i) => `${i + 1}\r\n${formatTime(c.start)} --> ${formatTime(c.end)}\r\n${c.text.trim()}\r\n`)
    .join("\r\n");
}
