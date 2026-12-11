// 推論は別プロセスで行う。ネイティブ側が落ちても本体を巻き込まず、終了すればVRAMも確実に解放される。
import { TranscribeError, TranscribeModel } from "transcribe-cpp";
import { readWav } from "./audio";

export interface RunRequest {
  id: number;
  wav: string;
  start: number;
  end: number;
  language: string;
  style: "verbatim" | "clean";
}

export interface Word {
  text: string;
  t0Ms: number;
  t1Ms: number;
}

export type RunResponse =
  | { id: number; ok: true; text: string; words: Word[] }
  | { id: number; ok: false; error: string };

export type WorkerMessage = RunResponse | { device: string };

export function start(modelPath: string) {
  const reply = (message: WorkerMessage) => process.send!(message);

  const load = async () => {
    const model = await TranscribeModel.load(modelPath, {
      backend: process.env.PR_SCRIBE_DEVICE === "cpu" ? "cpu" : "auto",
    });
    const { description, name } = model.device;
    reply({ device: description || name });
    return model;
  };
  let model: ReturnType<typeof load> | undefined;

  process.on("message", async (req: RunRequest) => {
    try {
      model ??= load();
      const pcm = await readWav(req.wav, req.start, req.end);
      const result = await (await model)
        .transcribe(pcm, {
          language: req.language === "auto" ? undefined : req.language,
          timestamps: "word",
          transcriptStyle: req.style,
        })
        .catch((e) => {
          // 出力が長すぎて打ち切られた場合は、そこまでの結果を使う
          if (e instanceof TranscribeError && e.partialResult) return e.partialResult;
          throw e;
        });
      reply({
        id: req.id,
        ok: true,
        text: result.text,
        words: result.words.map(({ text, t0Ms, t1Ms }) => ({ text, t0Ms, t1Ms })),
      });
    } catch (e) {
      reply({ id: req.id, ok: false, error: e instanceof Error ? e.message : String(e) });
    }
  });

  process.on("disconnect", () => process.exit(0));
}
