// 1つのexeが、引数によって3つの役割を持つ。
//   （なし）   … 本体。ローカルサーバーを立て、窓と推論を子プロセスとして起動する
//   --window … 画面。窓のメッセージループがスレッドを占有するので、本体とは別プロセスにする
//   --worker … 音声認識
//   --selftest … 同梱物がすべて読み込めるか確かめて終わる（リリース時のCI用）
import { LIB_DIR } from "./paths";
import { addDllDirectory, messageBox } from "./win32";

const [role, arg] = process.argv.slice(2);

const fatal = (e: unknown) => {
  console.error(e);
  if (LIB_DIR && !role?.startsWith("--")) messageBox(null, `問題が発生したため終了します。\n\n${e instanceof Error ? e.message : e}`);
  process.exit(1);
};

if (LIB_DIR) {
  addDllDirectory(LIB_DIR);
  // どちらもネイティブライブラリの置き場所を知らせるもの（transcribe-cpp と koffi が参照する）
  process.env.TRANSCRIBE_LIBRARY = `${LIB_DIR}\\transcribe.dll`;
  Object.assign(process, { resourcesPath: LIB_DIR });
}

try {
  if (role === "--worker") (await import("./worker")).start(arg!);
  else if (role === "--window") (await import("./window")).start(arg!);
  else if (role === "--selftest") (await import("./selftest")).start();
  else {
    process.on("uncaughtException", fatal);
    process.on("unhandledRejection", console.error);
    await (await import("./server")).start(role);
  }
} catch (e) {
  fatal(e);
}
