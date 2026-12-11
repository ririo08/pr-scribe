# pr-scribe

Premiere Pro のプロジェクト（.prproj）からシーケンスと音声を選び、1本にまとめて
[cohere-transcribe-2.0](https://huggingface.co/CohereLabs/cohere-transcribe-2.0) で文字起こしし、SRTを出力します。
すべてPC内で処理するので、APIキーは不要です。

## 使い方

```sh
bun install   # 初回のみ
bun start     # ブラウザが開く（bun start "C:\...\動画.prproj" でも可）
```

[Bun](https://bun.sh) と、PATHの通った ffmpeg が必要です。モデル（2.35GB）は初回に自動でダウンロードします。

1. プロジェクトを開く（.prproj のドロップも可）
2. 左からシーケンスを選ぶ
3. 文字起こしする音声を、トラックかクリップ単位で選ぶ。エッセンシャルサウンドで「会話」にしたトラックは最初から選ばれる
4. 「文字起こし」→ 必要なら字幕を直す → 「SRTを保存」

## 制限

- 反映するのはクリップの位置・イン点・速度・ゲイン・音量（固定値）・チャンネル割り当て・ネスト。音量のキーフレームやエフェクトは反映しない
- リミックスと逆再生のクリップは選べない
- 話者の区別はしない（モデルの仕様）

## 構成

| ファイル | 役割 |
| --- | --- |
| `src/prproj.ts` | .prproj の解析、ネストの展開 |
| `src/audio.ts` | ffmpegでの取り出し、ミックス、波形、区間分割 |
| `src/engine.ts` / `src/worker.ts` | モデルの取得と推論（[transcribe.cpp](https://github.com/handy-computer/transcribe.cpp)、別プロセス） |
| `src/cues.ts` | 認識結果から字幕・SRTを組み立てる |
| `src/server.ts` / `src/web/` | ローカルサーバーと画面 |

一時ファイルとモデルは `~/.cache/pr-scribe` に置きます。音声の一時ファイルは3日で消えます。

```sh
bun test        # テスト
bun run check   # 型チェック
```
