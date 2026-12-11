// 必要なWindows APIだけを bun:ffi で呼ぶ
import { JSCallback, type Pointer, dlopen, ptr } from "bun:ffi";
import { dirname } from "node:path";

/** ウィンドウハンドルなど。Bunは大きさによって number か bigint で返す */
export type Handle = Pointer | bigint;

const user32 = dlopen("user32.dll", {
  MessageBoxW: { args: ["ptr", "ptr", "ptr", "u32"], returns: "i32" },
  FindWindowW: { args: ["ptr", "ptr"], returns: "ptr" },
  IsIconic: { args: ["ptr"], returns: "bool" },
  ShowWindow: { args: ["ptr", "i32"], returns: "bool" },
  SetForegroundWindow: { args: ["ptr"], returns: "bool" },
  SendMessageW: { args: ["ptr", "u32", "ptr", "ptr"], returns: "ptr" },
  SetWindowLongPtrW: { args: ["ptr", "i32", "i64"], returns: "i64" },
  CallWindowProcW: { args: ["i64", "ptr", "u32", "i64", "i64"], returns: "i64" },
}).symbols;
const kernel32 = dlopen("kernel32.dll", {
  SetDllDirectoryW: { args: ["ptr"], returns: "bool" },
  OpenMutexW: { args: ["u32", "bool", "ptr"], returns: "ptr" },
  CreateMutexW: { args: ["ptr", "bool", "ptr"], returns: "ptr" },
}).symbols;

/** UTF-16の文字列。呼び出しの間だけ生きていればよい引数に使う */
const wide = (s: string) => Buffer.from(`${s}\0`, "utf16le");

const MB_YESNO = 0x4;
const MB_ICONERROR = 0x10;
const MB_ICONWARNING = 0x30;
const IDYES = 6;

export function messageBox(owner: Handle | null, text: string) {
  user32.MessageBoxW(owner, wide(text), wide("pr-scribe"), MB_ICONERROR);
}

const confirmBox = (owner: Handle, text: string) =>
  user32.MessageBoxW(owner, wide(text), wide("pr-scribe"), MB_YESNO | MB_ICONWARNING) === IDYES;

/** DLLが参照する別のDLL（VC++ランタイムなど）も、このフォルダから探させる */
export function addDllDirectory(dir: string) {
  kernel32.SetDllDirectoryW(wide(dir));
}

/** 多重起動を防ぐ。すでに起動していれば、その窓を前面に出して false を返す */
export function acquireSingleInstance(): boolean {
  const SYNCHRONIZE = 0x100000;
  const name = wide("pr-scribe"); // installer.iss の AppMutex と揃える
  if (!kernel32.OpenMutexW(SYNCHRONIZE, false, name)) {
    kernel32.CreateMutexW(null, false, name);
    return true;
  }
  const hwnd = user32.FindWindowW(wide("webview"), wide("pr-scribe"));
  if (hwnd) {
    if (user32.IsIconic(hwnd)) user32.ShowWindow(hwnd, 9 /* SW_RESTORE */);
    user32.SetForegroundWindow(hwnd);
  }
  return false;
}

/** タイトルバーを暗くし、exeのアイコンを窓に付ける */
export function styleWindow(hwnd: Handle) {
  const dwmapi = dlopen("dwmapi.dll", {
    DwmSetWindowAttribute: { args: ["ptr", "u32", "ptr", "u32"], returns: "i32" },
  }).symbols;
  dwmapi.DwmSetWindowAttribute(hwnd, 20 /* DWMWA_USE_IMMERSIVE_DARK_MODE */, new Int32Array([1]), 4);

  const shell32 = dlopen("shell32.dll", {
    ExtractIconExW: { args: ["ptr", "i32", "ptr", "ptr", "u32"], returns: "u32" },
  }).symbols;
  const large = new BigUint64Array(1);
  const small = new BigUint64Array(1);
  shell32.ExtractIconExW(wide(process.execPath), 0, large, small, 1);
  const WM_SETICON = 0x80;
  if (small[0]) user32.SendMessageW(hwnd, WM_SETICON, null, small[0]);
  if (large[0]) user32.SendMessageW(hwnd, WM_SETICON, 1n, large[0]);
}

/**
 * 閉じる前に確認する窓手続きを用意する。
 * すべてのウィンドウメッセージがJSを通ることになるので、確認が必要な間だけ差し込む。
 */
export function closeGuard(hwnd: Handle, question: string) {
  const GWLP_WNDPROC = -4;
  const WM_CLOSE = 0x10;
  let original = 0n;
  const proc = new JSCallback(
    (h: Handle, msg: number, wParam: bigint, lParam: bigint) => {
      if (msg === WM_CLOSE && !confirmBox(hwnd, question)) return 0n;
      return user32.CallWindowProcW(original, h, msg, wParam, lParam);
    },
    { args: ["ptr", "u32", "i64", "i64"], returns: "i64" },
  );
  return (enabled: boolean) => {
    if (enabled && !original) original = user32.SetWindowLongPtrW(hwnd, GWLP_WNDPROC, BigInt(proc.ptr!));
    else if (!enabled && original) {
      user32.SetWindowLongPtrW(hwnd, GWLP_WNDPROC, original);
      original = 0n;
    }
  };
}

const OFN_OVERWRITEPROMPT = 0x2;
const OFN_HIDEREADONLY = 0x4;
const OFN_NOCHANGEDIR = 0x8;
const OFN_PATHMUSTEXIST = 0x800;
const OFN_FILEMUSTEXIST = 0x1000;
const OFN_EXPLORER = 0x80000;

/** Windows標準の「開く」「名前を付けて保存」 */
function fileDialog(
  kind: "GetOpenFileNameW" | "GetSaveFileNameW",
  owner: Handle,
  filter: [label: string, pattern: string],
  flags: number,
  initial: { dir?: string; name?: string },
): string | null {
  const comdlg32 = dlopen("comdlg32.dll", {
    GetOpenFileNameW: { args: ["ptr"], returns: "bool" },
    GetSaveFileNameW: { args: ["ptr"], returns: "bool" },
  }).symbols;
  const MAX = 32768;
  const file = Buffer.alloc(MAX * 2);
  file.write(initial.name ?? "", "utf16le");
  const filters = wide(`${filter[0]} (${filter[1]})\0${filter[1]}\0`);
  const dir = wide(initial.dir ?? "");
  const ext = wide(filter[1].replace("*.", ""));

  // OPENFILENAMEW（x64）
  const ofn = Buffer.alloc(152);
  const pointer = (at: number, p: Buffer | Handle) =>
    ofn.writeBigUInt64LE(BigInt(Buffer.isBuffer(p) ? ptr(p) : p), at);
  ofn.writeUInt32LE(152, 0);
  pointer(8, owner);
  pointer(24, filters);
  ofn.writeUInt32LE(1, 44);
  pointer(48, file);
  ofn.writeUInt32LE(MAX, 56);
  if (initial.dir) pointer(80, dir);
  ofn.writeUInt32LE(flags | OFN_EXPLORER | OFN_NOCHANGEDIR | OFN_HIDEREADONLY | OFN_PATHMUSTEXIST, 96);
  pointer(104, ext);

  if (!comdlg32[kind](ofn)) return null;
  return file.toString("utf16le").split("\0")[0] || null;
}

export const openFileDialog = (owner: Handle) =>
  fileDialog("GetOpenFileNameW", owner, ["Premiere Pro プロジェクト", "*.prproj"], OFN_FILEMUSTEXIST, {});

export const saveFileDialog = (owner: Handle, besides: string | null, name: string) =>
  fileDialog("GetSaveFileNameW", owner, ["SRT字幕", "*.srt"], OFN_OVERWRITEPROMPT, {
    dir: besides ? dirname(besides) : undefined,
    name: `${name.replace(/[\\/:*?"<>|]/g, "_").slice(0, 200)}.srt`,
  });
