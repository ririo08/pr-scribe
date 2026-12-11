import { dlopen } from "bun:ffi";
import { getAvailableBackends } from "transcribe-cpp";
import { FFMPEG, VERSION, WEBVIEW_DLL } from "./paths";

export function start() {
  const ffmpeg = Bun.spawnSync([FFMPEG, "-version"], { windowsHide: true });
  if (!ffmpeg.success) throw new Error("ffmpegを実行できません");
  dlopen(WEBVIEW_DLL, { webview_version: { args: [], returns: "ptr" } });
  const devices = getAvailableBackends().map((b) => `${b.kind}: ${b.description}`);
  if (!devices.length) throw new Error("音声認識に使える装置がありません");
  console.log(JSON.stringify({ version: VERSION, devices, ffmpeg: ffmpeg.stdout.toString().split("\n")[0]!.trim() }, null, 2));
  process.exit(0);
}
