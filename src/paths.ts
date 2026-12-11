import { homedir } from "node:os";
import { dirname, join } from "node:path";

/** ビルド時に埋め込まれる。開発時は未定義 */
declare const BUILD_VERSION: string | undefined;

export const VERSION = typeof BUILD_VERSION === "string" ? BUILD_VERSION : null;
/** モデルと一時ファイルの置き場所 */
export const CACHE_DIR = join(homedir(), ".cache", "pr-scribe");
/** 配布版では、exeの隣の lib に同梱物が入っている */
export const LIB_DIR = VERSION ? join(dirname(process.execPath), "lib") : null;

const bundledFfmpeg = LIB_DIR && join(LIB_DIR, "ffmpeg.exe");
export const FFMPEG = bundledFfmpeg ?? "ffmpeg";
export const WEBVIEW_DLL = LIB_DIR
  ? join(LIB_DIR, "libwebview.dll")
  : join(import.meta.dir, "../node_modules/webview-bun/build/libwebview.dll");

/** 自分自身を別の役割で起動するコマンド（main.ts を参照） */
export const self = (...args: string[]) =>
  VERSION ? [process.execPath, ...args] : [process.execPath, join(import.meta.dir, "main.ts"), ...args];
