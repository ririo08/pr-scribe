import { expect, test } from "bun:test";
import { RATE, splitChunks, toPeaks } from "../src/audio";

const noise = (pcm: Float32Array, from: number, to: number, level = 0.1) => {
  for (let i = from * RATE; i < to * RATE; i++) pcm[i] = level * (i % 2 ? 1 : -1);
};

test("無音は飛ばし、発話はすべてどこかの区間に入る", () => {
  const pcm = new Float32Array(200 * RATE);
  noise(pcm, 5, 8);
  noise(pcm, 100, 190);
  noise(pcm, 130, 131, 0.002); // 静かな所
  const chunks = splitChunks(pcm).map((c) => ({ start: c.start / RATE, end: c.end / RATE }));
  expect(chunks[0]!.start).toBeCloseTo(4.8, 1);
  expect(chunks[0]!.end).toBeCloseTo(8.2, 1);
  expect(chunks[1]!.start).toBeCloseTo(99.8, 1);
  expect(chunks.at(-1)!.end).toBeCloseTo(190.2, 1);
  for (const [i, c] of chunks.entries()) {
    expect(c.end - c.start).toBeLessThanOrEqual(28.01);
    if (i > 1) expect(c.start).toBe(chunks[i - 1]!.end);
  }
});

test("完全な無音には区間がない", () => {
  expect(splitChunks(new Float32Array(10 * RATE))).toEqual([]);
});

test("ピークの間引き", () => {
  const pcm = new Float32Array(RATE);
  pcm[RATE - 1] = -1;
  const peaks = toPeaks(pcm, 50);
  expect(peaks.length).toBe(50);
  expect(peaks[49]).toBe(255);
  expect(peaks[0]).toBe(0);
});
