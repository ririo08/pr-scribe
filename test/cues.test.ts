import { expect, test } from "bun:test";
import { type Token, buildCues, formatTime, toSrt, toTokens, width } from "../src/cues";

const opt = { maxChars: 20, gap: 0.8, stripPunctuation: false };
const words = (text: string, start = 0, step = 0.1): Token[] =>
  [...text].map((c, i) => ({ text: c, start: start + i * step, end: start + (i + 1) * step }));

test("句読点を単語に補い、つなげると全文に戻る", () => {
  const text = "はい。「今日」は、プロセカです。";
  const tokens = toTokens(text, words("はい今日はプロセカです"), 0, 2);
  expect(tokens.map((t) => t.text).join("")).toBe(text);
  expect(tokens[1]!.text).toBe("い。");
  expect(tokens[2]!.text).toBe("「今");
});

test("位置合わせできなかった単語があっても文字は失われない", () => {
  const text = "今日はいい天気";
  const tokens = toTokens(text, [{ text: "今日", start: 1, end: 2 }, { text: "曇り", start: 2, end: 3 }, { text: "天気", start: 3, end: 4 }], 0, 5);
  expect(tokens.map((t) => t.text).join("")).toBe(text);
  expect(toTokens("うん", [], 3, 4)).toEqual([{ text: "うん", start: 3, end: 4 }]);
  expect(toTokens("", [], 3, 4)).toEqual([]);
});

test("文末と無音で字幕が分かれ、前後が重ならない", () => {
  const cues = buildCues([...toTokens("はい。どうも", words("はいどうも"), 0, 1), ...words("次です", 5)], opt);
  expect(cues.map((c) => c.text)).toEqual(["はい。", "どうも", "次です"]);
  for (const [i, c] of cues.entries()) {
    expect(c.end).toBeGreaterThan(c.start);
    if (cues[i + 1]) expect(c.end).toBeLessThanOrEqual(cues[i + 1]!.start);
  }
});

test("長い文は最大文字数以内に、文節の切れ目で分かれる", () => {
  const text = "今回はプロセカのアルティメット採用楽曲をやっていきたいと思いますので最後まで見ていってください";
  const cues = buildCues(words(text), opt);
  expect(cues.length).toBeGreaterThan(1);
  expect(cues.map((c) => c.text).join("")).toBe(text);
  for (const c of cues) {
    expect(width(c.text)).toBeLessThanOrEqual(20);
    expect(c.text).not.toMatch(/^[はをがにでとのも]/);
  }
});

test("切れ目のない長い文字列も文字数で割れる", () => {
  const cues = buildCues(words("ア".repeat(50)), opt);
  expect(cues.map((c) => c.text).join("")).toBe("ア".repeat(50));
  for (const c of cues) expect(width(c.text)).toBeLessThanOrEqual(20);
});

test("句読点を消す", () => {
  const tokens = toTokens("はい、どうも。", words("はいどうも"), 0, 1);
  expect(buildCues(tokens, { ...opt, stripPunctuation: true })[0]!.text).toBe("はい どうも");
});

test("SRTの書式", () => {
  expect(formatTime(3661.0996)).toBe("01:01:01,100");
  expect(formatTime(59.9996)).toBe("00:01:00,000");
  expect(toSrt([{ start: 0, end: 1.5, text: "a" }, { start: 2, end: 3, text: " " }, { start: 3, end: 4, text: "b" }])).toBe(
    "1\r\n00:00:00,000 --> 00:00:01,500\r\na\r\n\r\n2\r\n00:00:03,000 --> 00:00:04,000\r\nb\r\n",
  );
});

test("数字はゆっくり読んでも割れない", () => {
  const tokens = [
    { text: "プロセカ", start: 0, end: 1 },
    { text: "0.00", start: 1, end: 2 },
    { text: "0034", start: 3.5, end: 4 },
  ];
  expect(buildCues(tokens, opt).map((c) => c.text)).toEqual(["プロセカ0.000034"]);
});

test("句読点がなくても、文の終わりらしい所で改行する", () => {
  const text = "はいというわけでやっていきたいと思いますムサヌリーユさんによる楽曲でこちら";
  const lines = buildCues(words(text), { ...opt, maxChars: 25 }).map((c) => c.text);
  expect(lines[0]).toBe("はいというわけでやっていきたいと思います");
});

test("長い文節を割るときも単語の途中は避ける", () => {
  const lines = buildCues(words("第3回プロセカアルティメット採用楽曲ですね"), { ...opt, maxChars: 15 }).map((c) => c.text);
  expect(lines).toEqual(["第3回プロセカアルティメット", "採用楽曲ですね"]);
});

test("単語列から抜けた文字は、後ろの単語にくっつける", () => {
  const words = [
    { text: "ット", start: 1, end: 1.2 },
    { text: "用", start: 2.2, end: 2.4 },
    { text: "です", start: 2.4, end: 2.6 },
  ];
  expect(toTokens("ット、採用です。", words, 0, 3).map((t) => t.text)).toEqual(["ット、", "採用", "です。"]);
});
