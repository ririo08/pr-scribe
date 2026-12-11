import { type Cue, type CueOptions, type Token, buildCues, formatTime, toSrt } from "../cues";
import type { ClipView, ProjectView, SequenceView, TrackView, TranscribeEvent } from "../protocol";
import { $, el, guard, post, request, showError } from "./common";
import { refreshModels, selectedModel } from "./models";

const PEAKS_PER_SECOND = 50;

let project: ProjectView | null = null;
let sequence: SequenceView | null = null;
const selected = new Set<string>();
const peaks = new Map<string, Uint8Array>();

let tokens: Token[] = [];
let cues: Cue[] = [];
let edited = false;
let running: AbortController | null = null;
/** 波形の読み込みを、シーケンス切り替え時に止める */
let loading = new AbortController();

// ---- 共通 ----

const shortTime = (s: number) => {
  const t = Math.round(s);
  const ms = `${String(Math.floor((t % 3600) / 60)).padStart(2, "0")}:${String(t % 60).padStart(2, "0")}`;
  return t >= 3600 ? `${Math.floor(t / 3600)}:${ms}` : ms;
};

function setEdited(value: boolean) {
  if (value !== edited) void window.native?.("unsaved", value);
  edited = value;
}

const confirmDiscard = () => !edited || confirm("手で直した字幕が失われます。続けますか？");

// ---- プロジェクト ----

const open = () =>
  guard(async () => {
    const button = $<HTMLButtonElement>("open");
    button.disabled = true;
    try {
      if (!window.native) return void pickFile();
      const path = await window.native("open");
      if (path) showProject(await (await post("/api/open", { path })).json());
    } finally {
      button.disabled = false;
    }
  });

async function upload(file: File) {
  const res = await request(`/api/upload?name=${encodeURIComponent(file.name)}`, { method: "POST", body: file });
  showProject(await res.json());
}

/** ふつうのブラウザで開いているとき用 */
function pickFile() {
  const input = el("input", { type: "file", accept: ".prproj" });
  input.onchange = () => guard(() => upload(input.files![0]!));
  input.click();
}

function showProject(view: ProjectView) {
  if (!confirmDiscard()) return;
  project = view;
  $("welcome").hidden = true;
  $("workspace").hidden = false;
  $("project-name").textContent = view.path ?? view.name;
  document.title = `${view.name} - pr-scribe`;

  const hasAudio = (s: SequenceView) => s.tracks.some((t) => t.clips.length);
  const list = [...view.sequences].sort((a, b) => Number(hasAudio(b)) - Number(hasAudio(a)));
  $("sequences").replaceChildren(
    ...list.map((s) => {
      const note = !hasAudio(s) ? "音声なし" : shortTime(s.duration) + (s.nested ? "・ネスト" : "");
      const button = el("button", { title: s.name }, el("span", { textContent: s.name }), el("span", { textContent: note }));
      button.dataset.id = s.id;
      button.onclick = () => {
        if (s !== sequence && confirmDiscard()) showSequence(s);
      };
      return el("li", {}, button);
    }),
  );
  // テンプレート類よりも、本編らしい一番長いシーケンスを最初に開く
  const longest = list.toSorted((a, b) => b.duration - a.duration)[0];
  if (longest) showSequence(longest);
  else showError("このプロジェクトにはシーケンスがありません");
}

function showSequence(s: SequenceView) {
  sequence = s;
  running?.abort();
  loading.abort();
  loading = new AbortController();
  peaks.clear();
  selected.clear();
  setTokens([]);
  clearAudio();
  for (const b of $("sequences").querySelectorAll("button")) b.ariaCurrent = String(b.dataset.id === s.id);

  // エッセンシャルサウンドで「会話」にしたトラックがあれば、最初から選んでおく
  for (const t of s.tracks) {
    if (!t.muted && t.clips.some((c) => c.tag === "dialog")) usable(t).forEach((c) => selected.add(c.id));
  }
  $<HTMLInputElement>("zoom").value = "0";
  renderTimeline();
  loadPeaks(s, loading.signal);
}

async function loadPeaks(s: SequenceView, signal: AbortSignal) {
  const queue = s.tracks.flatMap((t) => t.clips).filter((c) => !c.problem);
  const next = async () => {
    for (let c = queue.shift(); c && !signal.aborted; c = queue.shift()) {
      const query = new URLSearchParams({ project: project!.id, sequence: s.id, clip: c.id });
      try {
        const res = await request(`/api/peaks?${query}`, { signal });
        const data = new Uint8Array(await res.arrayBuffer());
        if (signal.aborted) return;
        peaks.set(c.id, data);
        scheduleDraw();
      } catch (e) {
        if (!signal.aborted) showError(`「${c.name}」の波形を読み込めませんでした: ${(e as Error).message}`);
      }
    }
  };
  await Promise.all([next(), next(), next(), next()]);
}

// ---- タイムライン ----

const usable = (t: TrackView) => t.clips.filter((c) => !c.problem);
const headWidth = () => parseInt(getComputedStyle(document.documentElement).getPropertyValue("--head"));
const viewWidth = () => Math.max(100, $("scroller").clientWidth - headWidth());
/** 1秒あたりのピクセル数 */
const scale = () => (viewWidth() / Math.max(1, sequence!.duration)) * 2 ** Number($<HTMLInputElement>("zoom").value);

function renderTimeline() {
  if (!sequence) return;
  const px = scale();
  const laneWidth = `${Math.max(viewWidth(), sequence.duration * px)}px`;

  const ruler = el("div", { className: "lane" }, el("canvas"));
  ruler.style.width = laneWidth;
  ruler.onclick = (e) => seek((e.clientX - ruler.getBoundingClientRect().left) / scale());

  const rows = sequence.tracks.map((t) => {
    const lane = el("div", { className: "lane" }, ...t.clips.map((c) => clipButton(c, px)), el("canvas"));
    lane.style.width = laneWidth;
    return el("div", { className: "row" }, trackHead(t), lane);
  });
  $("rows").replaceChildren(
    el("div", { className: "row ruler" }, el("div", { className: "head" }), ruler),
    ...rows,
    el("div", { id: "playhead", hidden: true }),
  );
  $("scroller").dataset.px = String(px);
  syncSelection();
}

function trackHead(t: TrackView): HTMLElement {
  const box = el("input", { type: "checkbox", disabled: !usable(t).length });
  box.dataset.track = String(t.index);
  box.onchange = () => {
    for (const c of usable(t)) box.checked ? selected.add(c.id) : selected.delete(c.id);
    selectionChanged();
  };
  const sources = [
    ...new Set(t.clips.map((c) => c.name + (c.stream ? `（音声${c.stream + 1}）` : ""))),
  ];
  const note = !t.clips.length
    ? "クリップなし"
    : (t.muted ? "ミュート中・" : "") + sources[0] + (sources.length > 1 ? ` 他${sources.length - 1}` : "");
  return el(
    "label",
    { className: `head${usable(t).length ? "" : " empty"}`, title: sources.join("\n") },
    box,
    el("div", {}, el("span", { textContent: t.name }), el("span", { textContent: note })),
  );
}

function clipButton(c: ClipView, px: number): HTMLElement {
  const title = [
    c.name,
    c.stream !== null ? `音声ストリーム ${c.stream + 1}` : "ネスト",
    `${formatTime(c.start, ".")} – ${formatTime(c.end, ".")}`,
    c.muted ? "無効になっているクリップです" : "",
    c.problem ?? "",
  ];
  const button = el(
    "button",
    { className: "clip", disabled: !!c.problem, title: title.filter(Boolean).join("\n") },
    el("span", { textContent: c.name }),
  );
  button.dataset.clip = c.id;
  button.style.left = `${c.start * px}px`;
  button.style.width = `${Math.max(3, (c.end - c.start) * px)}px`;
  button.onclick = () => {
    if (!selected.delete(c.id)) selected.add(c.id);
    selectionChanged();
  };
  return button;
}

function selectionChanged() {
  clearAudio();
  syncSelection();
}

/** 選択状態を画面に反映する */
function syncSelection() {
  if (!sequence) return;
  for (const b of $("rows").querySelectorAll<HTMLElement>(".clip")) b.ariaPressed = String(selected.has(b.dataset.clip!));
  for (const t of sequence.tracks) {
    const box = $("rows").querySelector<HTMLInputElement>(`input[data-track="${t.index}"]`)!;
    const clips = usable(t);
    const count = clips.filter((c) => selected.has(c.id)).length;
    box.checked = count > 0 && count === clips.length;
    box.indeterminate = count > 0 && count < clips.length;
  }
  const tracks = sequence.tracks.filter((t) => t.clips.some((c) => selected.has(c.id)));
  $("selection").textContent = selected.size
    ? `${tracks.map((t) => t.name).join(" + ")}（${selected.size}クリップ）を1本にまとめて文字起こしします`
    : "文字起こしする音声を、トラック名かクリップをクリックして選んでください";
  syncButtons();
  scheduleDraw();
}

function syncButtons() {
  const run = $<HTMLButtonElement>("run");
  run.textContent = running ? "中止" : "文字起こし";
  run.disabled = !running && !selected.size;
  $<HTMLButtonElement>("preview").disabled = !!running || !selected.size;
  $<HTMLButtonElement>("save").disabled = !!running || !cues.length;
}

let drawQueued = false;
function scheduleDraw() {
  if (drawQueued) return;
  drawQueued = true;
  requestAnimationFrame(() => {
    drawQueued = false;
    draw();
  });
}

function draw() {
  if (!sequence) return;
  const px = scale();
  const width = viewWidth();
  const left = $("scroller").scrollLeft;
  const canvases = [...$("rows").querySelectorAll("canvas")];
  const style = getComputedStyle(document.documentElement);
  const on = style.getPropertyValue("--accent");
  const off = "#6d747e";

  for (const [i, canvas] of canvases.entries()) {
    const height = canvas.parentElement!.clientHeight;
    const ratio = devicePixelRatio;
    canvas.style.width = `${width}px`;
    canvas.width = width * ratio;
    canvas.height = height * ratio;
    const g = canvas.getContext("2d")!;
    g.scale(ratio, ratio);
    if (i === 0) drawRuler(g, px, left, width, style.getPropertyValue("--dim"));
    else for (const c of sequence.tracks[i - 1]!.clips) drawWave(g, c, px, left, width, height, selected.has(c.id) ? on : off);
  }
  drawPlayhead();
}

function drawRuler(g: CanvasRenderingContext2D, px: number, left: number, width: number, color: string) {
  const step = [1, 2, 5, 10, 15, 30, 60, 120, 300, 600, 1800, 3600].find((s) => s * px >= 70) ?? 7200;
  g.fillStyle = color;
  g.font = "11px sans-serif";
  for (let t = Math.floor(left / px / step) * step; t * px < left + width; t += step) {
    const x = t * px - left;
    g.fillRect(x, 16, 1, 8);
    g.fillText(shortTime(t), x + 4, 14);
  }
}

function drawWave(
  g: CanvasRenderingContext2D, c: ClipView, px: number, left: number, width: number, height: number, color: string,
) {
  const data = peaks.get(c.id);
  const from = Math.max(0, Math.floor(c.start * px - left));
  const to = Math.min(width, Math.ceil(c.end * px - left));
  if (!data || to <= from) return;
  g.fillStyle = color;
  const mid = height / 2 + 4;
  const reach = height / 2 - 9;
  for (let x = from; x < to; x++) {
    const a = Math.floor(((x + left) / px - c.start) * PEAKS_PER_SECOND);
    const b = Math.max(a + 1, Math.floor(((x + 1 + left) / px - c.start) * PEAKS_PER_SECOND));
    let max = 0;
    for (let i = Math.max(0, a); i < b && i < data.length; i++) max = Math.max(max, data[i]!);
    // 小さい声も見えるように圧縮して描く
    const h = Math.max(0.5, Math.sqrt(max / 255) * reach);
    g.fillRect(x, mid - h, 1, h * 2);
  }
}

// ---- 試聴 ----

const audio = $<HTMLAudioElement>("audio");

function setAudio(name: string) {
  audio.src = `/api/audio?name=${name}`;
  audio.hidden = false;
}

function clearAudio() {
  audio.pause();
  audio.removeAttribute("src");
  audio.hidden = true;
  drawPlayhead();
}

function seek(time: number) {
  if (audio.hidden) return;
  audio.currentTime = time;
  void audio.play();
}

function drawPlayhead() {
  const head = document.getElementById("playhead");
  if (!head || !sequence) return;
  head.hidden = audio.hidden;
  head.style.left = `${headWidth() + audio.currentTime * scale()}px`;
}

function highlight() {
  drawPlayhead();
  const t = audio.currentTime;
  const index = audio.hidden ? -1 : cues.findIndex((c) => t >= c.start && t < c.end);
  const items = $("cues").children;
  const current = $("cues").querySelector(".now");
  if (current === items[index]) return;
  current?.classList.remove("now");
  items[index]?.classList.add("now");
  if (!audio.paused) items[index]?.scrollIntoView({ block: "nearest" });
}

const preview = () =>
  guard(async () => {
    const button = $<HTMLButtonElement>("preview");
    button.disabled = true;
    button.textContent = "準備中…";
    try {
      const target = sequence;
      const { name } = await (await post("/api/mix", payload())).json();
      if (target !== sequence) return;
      setAudio(name);
      await audio.play();
    } finally {
      button.textContent = "試聴";
      syncButtons();
    }
  });

// ---- 文字起こし ----

const payload = () => ({
  project: project!.id,
  sequence: sequence!.id,
  clips: [...selected],
  language: $<HTMLSelectElement>("language").value,
  style: $<HTMLSelectElement>("style").value,
  model: selectedModel(),
  device: $<HTMLSelectElement>("device").value,
});

const PHASES = { mix: "音声をまとめています", model: "モデルをダウンロード中", recognize: "文字起こし中" };

function showProgress(e: Extract<TranscribeEvent, { type: "progress" }> | null) {
  $("progress").hidden = !e;
  if (!e) return;
  const bar = $("progress").querySelector("progress")!;
  bar.max = e.total || 1;
  bar.value = e.done;
  const detail = e.phase === "model" ? `${(e.done / 1e9).toFixed(2)} / ${(e.total / 1e9).toFixed(2)} GB` : `${e.done} / ${e.total}`;
  $("progress").querySelector("span")!.textContent = `${PHASES[e.phase]}… ${detail}`;
}

async function run() {
  if (running) return running.abort();
  if (!confirmDiscard()) return;
  const abort = new AbortController();
  running = abort;
  setTokens([]);
  await guard(async () => {
    showProgress({ type: "progress", phase: "mix", done: 0, total: 1 });
    let finished = false;
    const res = await post("/api/transcribe", payload(), abort.signal);
    for await (const event of readLines(res)) {
      if (event.type === "progress") showProgress(event);
      else if (event.type === "mix") setAudio(event.name);
      else if (event.type === "tokens") setTokens([...tokens, ...event.tokens]);
      else if (event.type === "error") throw new Error(event.message);
      else finished = true;
    }
    if (!finished) throw new Error("途中で接続が切れました");
    if (!cues.length) $("empty").textContent = "話し声が見つかりませんでした。別のトラックを選んでみてください。";
  });
  running = null;
  showProgress(null);
  void refreshModels();
  syncButtons();
}

async function* readLines(res: Response): AsyncGenerator<TranscribeEvent> {
  const reader = res.body!.pipeThrough(new TextDecoderStream()).getReader();
  let buffer = "";
  for (;;) {
    const { done, value } = await reader.read();
    if (done) return;
    buffer += value;
    const lines = buffer.split("\n");
    buffer = lines.pop()!;
    for (const line of lines) if (line) yield JSON.parse(line);
  }
}

// ---- 字幕 ----

const cueOptions = (): CueOptions => ({
  maxChars: Math.max(5, $<HTMLInputElement>("maxChars").valueAsNumber || 25),
  gap: Math.max(0.1, $<HTMLInputElement>("gap").valueAsNumber || 0.8),
  stripPunctuation: $<HTMLInputElement>("stripPunctuation").checked,
});

function setTokens(next: Token[]) {
  tokens = next;
  cues = buildCues(tokens, cueOptions());
  setEdited(false);
  $("count").textContent = cues.length ? `${cues.length}枚` : "";
  $("empty").textContent = cues.length || running ? "" : "文字起こしすると、ここに字幕が並びます。";
  $("cues").replaceChildren(
    ...cues.map((c) => {
      const time = el("button", { textContent: formatTime(c.start, "."), title: "ここから再生" });
      time.onclick = () => seek(c.start);
      const input = el("input", { value: c.text, placeholder: "（空欄の字幕は出力されません）", ariaLabel: "字幕" });
      input.oninput = () => {
        c.text = input.value;
        setEdited(true);
      };
      return el("li", {}, time, input);
    }),
  );
  syncButtons();
}

const save = () =>
  guard(async () => {
    const button = $<HTMLButtonElement>("save");
    button.disabled = true;
    try {
      const srt = toSrt(cues);
      if (!window.native) {
        const url = URL.createObjectURL(new Blob([srt], { type: "application/x-subrip" }));
        el("a", { href: url, download: `${sequence!.name}.srt` }).click();
        setTimeout(() => URL.revokeObjectURL(url), 10_000);
        return setEdited(false);
      }
      const path = await window.native("save", project!.path, sequence!.name);
      if (!path) return;
      await post("/api/save", { path, srt });
      setEdited(false);
      $("count").textContent = `${cues.length}枚・保存しました: ${path}`;
    } finally {
      syncButtons();
    }
  });

// ---- イベント ----

$("open").onclick = open;
$("welcome-open").onclick = open;
$("run").onclick = run;
$("preview").onclick = preview;
$("save").onclick = save;
$("error").querySelector("button")!.onclick = () => showError(null);
$("scroller").onscroll = scheduleDraw;
audio.ontimeupdate = highlight;
audio.onseeked = highlight;

/** 拡大しても画面中央の時刻がずれないようにする */
$("zoom").oninput = () => {
  if (!sequence) return;
  const scroller = $("scroller");
  const before = Number(scroller.dataset.px ?? scale());
  const center = (scroller.scrollLeft + viewWidth() / 2) / before;
  renderTimeline();
  scroller.scrollLeft = center * scale() - viewWidth() / 2;
};
new ResizeObserver(() => renderTimeline()).observe($("scroller"));

// 設定はブラウザに覚えておく
for (const id of ["language", "style", "device", "maxChars", "gap", "stripPunctuation"]) {
  const input = $<HTMLInputElement>(id);
  const key = `pr-scribe.${id}`;
  const saved = localStorage.getItem(key);
  if (saved !== null) input.type === "checkbox" ? (input.checked = saved === "true") : (input.value = saved);
  let previous = { value: input.value, checked: input.checked };
  input.addEventListener("change", () => {
    const rebuilds = !["language", "style", "device"].includes(id);
    if (rebuilds && tokens.length && !confirmDiscard()) return void Object.assign(input, previous);
    previous = { value: input.value, checked: input.checked };
    localStorage.setItem(key, String(input.type === "checkbox" ? input.checked : input.value));
    if (rebuilds) setTokens(tokens);
  });
}

let dragDepth = 0;
addEventListener("dragenter", () => void ($("drop").hidden = ++dragDepth === 0));
addEventListener("dragleave", () => void ($("drop").hidden = --dragDepth <= 0));
addEventListener("dragover", (e) => e.preventDefault());
addEventListener("drop", (e) => {
  e.preventDefault();
  dragDepth = 0;
  $("drop").hidden = true;
  const file = (e as DragEvent).dataTransfer?.files[0];
  if (!file) return;
  void guard(() => upload(file));
});
// アプリの窓では、ブラウザとしての操作（再読み込みや右クリックメニュー）を出さない
if (window.native) {
  addEventListener("contextmenu", (e) => {
    if (!(e.target instanceof HTMLInputElement)) e.preventDefault();
  });
  window.addEventListener("keydown", (e: KeyboardEvent) => {
    if (e.key === "F5" || (e.ctrlKey && ["r", "p"].includes(e.key.toLowerCase()))) e.preventDefault();
  });
}
addEventListener("beforeunload", (e) => {
  if (edited) e.preventDefault();
});

void guard(async () => {
  const view: ProjectView | null = await (await request("/api/initial")).json();
  if (view) showProject(view);
});
