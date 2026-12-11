// モデルの管理（ダウンロード・削除・選択・メモリの解放）
import type { ModelAction, ModelId, ModelView, ModelsView } from "../protocol";
import { $, el, guard, post, request } from "./common";

const KEY = "pr-scribe.model";
const dialog = $<HTMLDialogElement>("models");
const gigabytes = (bytes: number) => `${(bytes / 1e9).toFixed(2)} GB`;

let view: ModelsView | null = null;
let chosen = (localStorage.getItem(KEY) ?? "Q8_0") as ModelId;

export const selectedModel = () => chosen;

const active = (m: ModelView) => m.state === "downloading" || m.state === "verifying";

const STATES: Record<ModelView["state"], (m: ModelView) => string> = {
  none: () => "未ダウンロード",
  paused: (m) => `${gigabytes(m.done)} まで取得済み`,
  downloading: (m) => `ダウンロード中 ${Math.floor((m.done / m.size) * 100)}%（${gigabytes(m.done)}）`,
  verifying: () => "ファイルを確認しています…",
  ready: () => "ダウンロード済み",
};

// ---- 表示 ----

interface Row {
  radio: HTMLInputElement;
  state: HTMLElement;
  bar: HTMLProgressElement;
  button: HTMLButtonElement;
}
const rows = new Map<ModelId, Row>();

/** 更新のたびに作り直すとクリックを取りこぼすので、行は使い回す */
function row(m: ModelView): Row {
  const existing = rows.get(m.id);
  if (existing) return existing;
  const radio = el("input", { type: "radio", name: "model" });
  radio.onchange = () => {
    chosen = m.id;
    localStorage.setItem(KEY, chosen);
    render();
  };
  const state = el("span");
  const bar = el("progress", { max: m.size });
  const button = el("button");
  $("model-list").append(
    el(
      "li",
      {},
      el("label", {}, radio, el("div", {}, el("span", { textContent: `${m.label}　${gigabytes(m.size)}` }), state)),
      button,
      bar,
    ),
  );
  const created = { radio, state, bar, button };
  rows.set(m.id, created);
  return created;
}

function render() {
  if (!view) return;
  for (const m of view.models) {
    const { radio, state, bar, button } = row(m);
    radio.checked = m.id === chosen;
    state.textContent = m.error ?? STATES[m.state](m);
    state.className = m.error ? "danger" : "";
    bar.hidden = !active(m) && m.state !== "paused";
    bar.value = m.done;
    button.textContent = m.state === "ready" ? "削除" : active(m) ? "中止" : m.state === "paused" ? "再開" : "ダウンロード";
    button.onclick = () => {
      if (m.state !== "ready") return manage({ action: active(m) ? "cancel" : "download", id: m.id });
      if (confirm(`「${m.label}」モデル（${gigabytes(m.size)}）を削除しますか？`)) manage({ action: "delete", id: m.id });
    };
  }

  const current = view.models.find((m) => m.id === chosen)!;
  $("models-open").textContent = `${current.label}${current.state === "ready" ? "" : active(current) ? "（取得中）" : "（未取得）"}`;
  $("welcome-model").hidden = current.state === "ready";
  $("welcome-model").querySelector("span")!.textContent = active(current)
    ? `音声認識モデルを${STATES[current.state](current)}`
    : `文字起こしには、最初に音声認識モデル（${gigabytes(current.size)}）のダウンロードが必要です。`;
  $("loaded").textContent = view.loaded
    ? `「${view.models.find((m) => m.id === view!.loaded!.model)!.label}」を ${view.loaded.device} に読み込み中`
    : "メモリには読み込まれていません";
  $<HTMLButtonElement>("unload").disabled = !view.loaded;
}

// ---- 通信 ----

let timer: ReturnType<typeof setTimeout> | undefined;

function update(next: ModelsView) {
  view = next;
  render();
  clearTimeout(timer);
  const busy = next.models.some(active);
  if (busy || dialog.open) timer = setTimeout(refreshModels, busy ? 500 : 2000);
}

export async function refreshModels() {
  try {
    update(await (await request("/api/models")).json());
  } catch {
    clearTimeout(timer);
    timer = setTimeout(refreshModels, 3000);
  }
}

const manage = (action: ModelAction) =>
  guard(async () => update(await (await post("/api/models", action)).json()));

function open() {
  dialog.showModal();
  void refreshModels();
}

$("models-open").onclick = open;
$("welcome-model").querySelector("button")!.onclick = open;
$("models-close").onclick = () => dialog.close();
$("unload").onclick = () => manage({ action: "unload" });
$("model-folder").onclick = () => manage({ action: "folder" });
void refreshModels();
