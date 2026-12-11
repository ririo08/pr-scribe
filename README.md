# pr-scribe

Premiere Pro のプロジェクト（.prproj）からシーケンスと音声を選び、1本にまとめて
[cohere-transcribe-2.0](https://huggingface.co/CohereLabs/cohere-transcribe-2.0) で文字起こしし、SRTを出力するWindowsアプリです。
すべてPC内で処理するので、APIキーは不要です。

## インストール

[Releases](https://github.com/ririo08/pr-scribe/releases) からどちらかをダウンロードします。

- `pr-scribe-x.y.z-setup.exe` … インストーラー（管理者権限は不要）
- `pr-scribe-x.y.z-windows-x64.zip` … 展開して `pr-scribe.exe` を実行するだけの版

署名していないので、初回に「WindowsによってPCが保護されました」と出ることがあります。「詳細情報」→「実行」で起動できます。
ウイルス対策ソフトの検査で、初回だけ起動に30秒ほどかかることもあります。

Windows 10 / 11（64bit）で動きます。Vulkan対応のGPUがあれば使い、なければCPUで処理します。

## 使い方

1. プロジェクトを開く（.prproj のドロップも可）
2. 左からシーケンスを選ぶ
3. 文字起こしする音声を、トラックかクリップ単位で選ぶ。エッセンシャルサウンドで「会話」にしたトラックは最初から選ばれる
4. 「文字起こし」→ 必要なら字幕を直す → 「SRTを保存」

音声認識モデル（1.4〜2.4GB）は、最初の文字起こしのときに自動でダウンロードします。
「モデル」のボタンから、種類の切り替え・事前ダウンロード・削除・メモリの解放ができます。

## 制限

- 反映するのはクリップの位置・イン点・速度・ゲイン・音量（固定値）・チャンネル割り当て・ネスト。音量のキーフレームやエフェクトは反映しない
- リミックスと逆再生のクリップは選べない
- 話者の区別はしない（モデルの仕様）

## 開発

[Bun](https://bun.sh) と、PATHの通った ffmpeg が必要です。

```sh
bun install
bun start                      # 起動
bun test                       # テスト
bun run check                  # 型チェック
bun run build                  # dist/pr-scribe/ にexeを作る
bun run build --package        # zipとインストーラーも作る（要 Inno Setup 6）
```

### リリース

GitHubの Actions → 「ビルド」→ Run workflow でバージョン（例 `1.0.0`）を入れると、ビルドして Releases に公開します。
`v1.0.0` のようなタグをpushしても同じです。mainへのpushとプルリクエストでは、ビルドと動作確認だけをします。

### 構成

exeは1つで、引数によって本体・窓・音声認識の3つのプロセスに分かれます（`src/main.ts`）。

| ファイル | 役割 |
| --- | --- |
| `src/prproj.ts` | .prproj の解析、ネストの展開 |
| `src/audio.ts` | ffmpegでの取り出し、ミックス、波形、区間分割 |
| `src/models.ts` | モデルのダウンロードと管理 |
| `src/engine.ts` / `src/worker.ts` | 推論（[transcribe.cpp](https://github.com/handy-computer/transcribe.cpp)、別プロセス） |
| `src/cues.ts` | 認識結果から字幕・SRTを組み立てる |
| `src/server.ts` / `src/web/` | ローカルサーバーと画面 |
| `src/window.ts` / `src/win32.ts` | WebView2の窓、Windowsのダイアログなど |
| `scripts/build.ts` / `assets/installer.iss` | exeとインストーラーの作成 |

モデルと一時ファイルは `~/.cache/pr-scribe` に置きます。音声の一時ファイルは3日で消えます。
同梱しているソフトウェアのライセンスは [assets/THIRD_PARTY.txt](assets/THIRD_PARTY.txt) を見てください。
