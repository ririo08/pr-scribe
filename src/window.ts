// WebView2の窓。libwebview.dll（https://github.com/webview/webview）を呼ぶ。
import { CString, JSCallback, type Pointer, dlopen } from "bun:ffi";
import { join } from "node:path";
import { CACHE_DIR, VERSION, WEBVIEW_DLL } from "./paths";
import { closeGuard, messageBox, openFileDialog, saveFileDialog, styleWindow } from "./win32";

const text = (s: string) => Buffer.from(`${s}\0`);

export function start(url: string) {
  process.env.WEBVIEW2_USER_DATA_FOLDER = join(CACHE_DIR, "webview");
  process.env.WEBVIEW2_DEFAULT_BACKGROUND_COLOR = "0xFF17191C"; // 読み込み中に白く光らないように

  const { symbols: lib } = dlopen(WEBVIEW_DLL, {
    webview_create: { args: ["i32", "ptr"], returns: "ptr" },
    webview_get_window: { args: ["ptr"], returns: "ptr" },
    webview_set_title: { args: ["ptr", "ptr"], returns: "i32" },
    webview_set_size: { args: ["ptr", "i32", "i32", "i32"], returns: "i32" },
    webview_bind: { args: ["ptr", "ptr", "function", "ptr"], returns: "i32" },
    webview_return: { args: ["ptr", "ptr", "i32", "ptr"], returns: "i32" },
    webview_dispatch: { args: ["ptr", "function", "ptr"], returns: "i32" },
    webview_navigate: { args: ["ptr", "ptr"], returns: "i32" },
    webview_run: { args: ["ptr"], returns: "i32" },
  });

  const view = lib.webview_create(VERSION ? 0 : 1, null);
  const hwnd = view && lib.webview_get_window(view);
  if (!view || !hwnd) {
    messageBox(null, "画面を表示できません。Microsoft Edge WebView2 ランタイムをインストールしてください。\n\nhttps://go.microsoft.com/fwlink/p/?LinkId=2124703");
    process.exit(1);
  }
  lib.webview_set_title(view, text("pr-scribe"));
  lib.webview_set_size(view, 760, 520, 1 /* 最小 */);
  lib.webview_set_size(view, 1280, 820, 0);
  styleWindow(hwnd);
  const guardClose = closeGuard(hwnd, "まだ保存していない字幕があります。保存せずに終了しますか？");

  // 画面から window.native(名前, ...引数) で呼べる機能
  const methods: Record<string, (...args: any[]) => unknown> = {
    open: () => openFileDialog(hwnd),
    save: (besides: string | null, name: string) => saveFileDialog(hwnd, besides, name),
    unsaved: (value: boolean) => guardClose(value),
  };

  // WebView2のイベント処理の中でダイアログを開くと固まるおそれがあるので、いったん抜けてから実行する
  const queue: { id: string; args: [string, ...unknown[]] }[] = [];
  const drain = new JSCallback(
    () => {
      for (let call = queue.shift(); call; call = queue.shift()) {
        const [name, ...args] = call.args;
        let status = 0;
        let result: unknown;
        try {
          result = methods[name]!(...args) ?? null;
        } catch (e) {
          status = 1;
          result = String(e);
        }
        lib.webview_return(view, text(call.id), status, text(JSON.stringify(result)));
      }
    },
    { args: ["ptr", "ptr"], returns: "void" },
  );
  const receive = new JSCallback(
    (id: Pointer, request: Pointer) => {
      queue.push({ id: new CString(id).toString(), args: JSON.parse(new CString(request).toString()) });
      lib.webview_dispatch(view, drain.ptr, null);
    },
    { args: ["ptr", "ptr", "ptr"], returns: "void" },
  );
  lib.webview_bind(view, text("native"), receive.ptr, null);

  lib.webview_navigate(view, text(url));
  lib.webview_run(view);
  process.exit(0);
}
