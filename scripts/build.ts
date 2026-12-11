// 配布物を作る。
//   bun run build              … dist/pr-scribe/（exeと同梱物）
//   bun run build --package    … 加えて dist/ にzipとインストーラー（要 Inno Setup 6）
// バージョンは環境変数 VERSION で指定する。
import { cp, mkdir, readdir, rm } from "node:fs/promises";
import { join } from "node:path";
import pkg from "../package.json";

const ROOT = join(import.meta.dir, "..");
const VENDOR = join(ROOT, "vendor");
const DIST = join(ROOT, "dist");
const APP = join(DIST, "pr-scribe");
const LIB = join(APP, "lib");
const LICENSES = join(APP, "licenses");
const MODULES = join(ROOT, "node_modules");
const SYSTEM32 = "C:\\Windows\\System32";

/** リリース時はCIがタグから渡す */
const version = process.env.VERSION || pkg.version;
if (!/^\d+\.\d+\.\d+$/.test(version)) throw new Error(`バージョンは 1.2.3 の形にしてください: ${version}`);

const FFMPEG = {
  name: "ffmpeg-8.1-essentials_build",
  url: "https://github.com/GyanD/codexffmpeg/releases/download/8.1/ffmpeg-8.1-essentials_build.7z",
  sha256: "9b299a21fc1ca36ac22e4911f8958404c228e4059583c4651743122a8d0a7e56",
};

/** ffmpegを取得して展開する。2回目以降は vendor/ のものを使う */
async function fetchFfmpeg(): Promise<string> {
  const dir = join(VENDOR, FFMPEG.name);
  if (await Bun.file(join(dir, "bin", "ffmpeg.exe")).exists()) return dir;
  console.log(`ダウンロード中: ${FFMPEG.url}`);
  const res = await fetch(FFMPEG.url);
  if (!res.ok) throw new Error(`ffmpegを取得できません (HTTP ${res.status})`);
  const bytes = await res.bytes();
  if (new Bun.CryptoHasher("sha256").update(bytes).digest("hex") !== FFMPEG.sha256) {
    throw new Error("ffmpegのハッシュが一致しません");
  }
  await mkdir(VENDOR, { recursive: true });
  const archive = join(VENDOR, "ffmpeg.7z");
  await Bun.write(archive, bytes);
  await run([join(SYSTEM32, "tar.exe"), "-xf", archive, "-C", VENDOR]);
  await rm(archive);
  return dir;
}

async function run(cmd: string[]) {
  const proc = Bun.spawn(cmd, { stdio: ["ignore", "inherit", "inherit"], cwd: ROOT });
  if ((await proc.exited) !== 0) throw new Error(`失敗しました: ${cmd.join(" ")}`);
}

/** transcribe-cpp は実行時に自分の package.json を読むが、exeの中には無いので値を埋め込む */
const embedVersion: Bun.BunPlugin = {
  name: "embed-transcribe-cpp-version",
  setup(build) {
    build.onLoad({ filter: /transcribe-cpp[\\/]dist[\\/]version\.js$/ }, async ({ path }) => {
      const before = await Bun.file(path).text();
      const { version } = await Bun.file(join(MODULES, "transcribe-cpp/package.json")).json();
      const contents = before.replace('= require("../package.json")', `= ${JSON.stringify({ version })}`);
      if (contents === before) throw new Error("transcribe-cpp の version.js が想定と違います");
      return { contents, loader: "js" };
    });
  },
};

/** exeを作る。JSはバイトコードまで事前コンパイルするので、起動時の構文解析が要らない */
async function compile() {
  const result = await Bun.build({
    entrypoints: [join(ROOT, "src/main.ts")],
    format: "esm",
    minify: true,
    bytecode: true,
    define: { BUILD_VERSION: JSON.stringify(version) },
    plugins: [embedVersion],
    // ネイティブ部分は lib/ から読み込む（src/main.ts を参照）
    external: ["@koromix/*", "@transcribe-cpp/*"],
    compile: {
      target: "bun-windows-x64",
      outfile: join(APP, "pr-scribe.exe"),
      // カレントフォルダの設定ファイルに動作を左右されないようにする
      autoloadDotenv: false,
      autoloadBunfig: false,
      windows: {
        hideConsole: true,
        icon: join(ROOT, "assets/icon.ico"),
        title: "pr-scribe",
        description: "pr-scribe",
        publisher: "ririo08",
        version: `${version}.0`,
        copyright: "ririo08",
      },
    },
  });
  if (!result.success) throw new AggregateError(result.logs, "コンパイルに失敗しました");
}

async function copyLibraries(ffmpeg: string) {
  await cp(join(ffmpeg, "bin", "ffmpeg.exe"), join(LIB, "ffmpeg.exe"));
  await cp(join(MODULES, "webview-bun/build/libwebview.dll"), join(LIB, "libwebview.dll"));
  await cp(
    join(MODULES, "@koromix/koffi-win32-x64/win32_x64/koffi.node"),
    join(LIB, "koffi/win32_x64/koffi.node"),
  );
  const native = join(MODULES, "@transcribe-cpp/win32-x64-cpu-vulkan");
  for (const f of await readdir(native)) if (f.endsWith(".dll")) await cp(join(native, f), join(LIB, f));
  // Visual C++ ランタイム。入っていないPCでも動くように同梱する
  for (const f of ["msvcp140.dll", "vcruntime140.dll", "vcruntime140_1.dll"]) await cp(join(SYSTEM32, f), join(LIB, f));
}

async function copyLicenses(ffmpeg: string) {
  await cp(join(ffmpeg, "LICENSE"), join(LICENSES, "ffmpeg/LICENSE"));
  await cp(join(ffmpeg, "README.txt"), join(LICENSES, "ffmpeg/README.txt"));
  await cp(join(MODULES, "@transcribe-cpp/win32-x64-cpu-vulkan/licenses"), join(LICENSES, "transcribe-cpp"), { recursive: true });
  for (const name of ["koffi", "webview-bun", "budoux", "fast-xml-parser"]) {
    const file = (await readdir(join(MODULES, name))).find((f) => /^licen[sc]e/i.test(f));
    if (file) await cp(join(MODULES, name, file), join(LICENSES, name, file));
  }
  await cp(join(ROOT, "assets/THIRD_PARTY.txt"), join(LICENSES, "README.txt"));
}

async function makePackages() {
  const base = `pr-scribe-${version}-windows-x64`;
  await run([join(SYSTEM32, "tar.exe"), "-a", "-cf", join(DIST, `${base}.zip`), "-C", DIST, "pr-scribe"]);
  const iscc =
    process.env.ISCC ?? Bun.which("iscc") ?? "C:\\Program Files (x86)\\Inno Setup 6\\ISCC.exe";
  await run([iscc, "/Qp", `/DVersion=${version}`, join(ROOT, "assets/installer.iss")]);
}

await rm(DIST, { recursive: true, force: true });
await mkdir(LIB, { recursive: true });
const ffmpeg = await fetchFfmpeg();
await compile();
await copyLibraries(ffmpeg);
await copyLicenses(ffmpeg);
if (process.argv.includes("--package")) await makePackages();
console.log(`完了: ${DIST}`);
