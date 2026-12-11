import { expect, test } from "bun:test";
import { expandClip, parseProject } from "../src/prproj";

const T = (s: number) => String(Math.round(s * 254016000000));
const here = import.meta.path;

/** 音声トラック1本、クリップ1個のシーケンス */
function sequence(id: string, clip: { start: number; end: number; in: number; extra?: string; source: string; tail?: string }) {
  return `
  <Sequence ObjectUID="${id}"><Name>${id}</Name><TrackGroups><TrackGroup Index="0"><Second ObjectRef="${id}g"/></TrackGroup></TrackGroups></Sequence>
  <AudioTrackGroup ObjectID="${id}g"><TrackGroup><Tracks><Track Index="0" ObjectURef="${id}t"/></Tracks></TrackGroup></AudioTrackGroup>
  <AudioClipTrack ObjectUID="${id}t"><ClipTrack><ClipItems><TrackItems><TrackItem Index="0" ObjectRef="${id}i"/></TrackItems></ClipItems></ClipTrack></AudioClipTrack>
  <AudioClipTrackItem ObjectID="${id}i"><ClipTrackItem><TrackItem><Start>${T(clip.start)}</Start><End>${T(clip.end)}</End></TrackItem><SubClip ObjectRef="${id}s"/></ClipTrackItem></AudioClipTrackItem>
  <SubClip ObjectID="${id}s"><Clip ObjectRef="${id}c"/><Name>clip</Name></SubClip>
  <AudioClip ObjectID="${id}c"><Clip><Source ObjectRef="${id}src"/><InPoint>${T(clip.in)}</InPoint>${clip.extra ?? ""}</Clip>
    <SecondaryContents><SecondaryContentItem Index="0" ObjectRef="${id}x0"/><SecondaryContentItem Index="1" ObjectRef="${id}x1"/></SecondaryContents>${clip.tail ?? ""}</AudioClip>
  <SecondaryContent ObjectID="${id}x0"><Content ObjectRef="${id}src"/><ChannelIndex>0</ChannelIndex></SecondaryContent>
  <SecondaryContent ObjectID="${id}x1"><Content ObjectRef="${id}src"/><ChannelIndex>1</ChannelIndex></SecondaryContent>
  ${clip.source}`;
}
const file = (id: string, path = here) => `
  <AudioMediaSource ObjectID="${id}src"><MediaSource><Media ObjectURef="${id}m"/></MediaSource></AudioMediaSource>
  <Media ObjectUID="${id}m"><FilePath>${path}</FilePath><StreamNumber>3</StreamNumber></Media>`;
const parse = (xml: string) => {
  const body = new TextEncoder().encode(`<?xml version="1.0"?><PremiereData Version="3">${xml}</PremiereData>`);
  return parseProject(Bun.gzipSync(body), "t.prproj", null);
};

test("クリップの位置・イン点・音声ストリームを読む", () => {
  const p = parse(sequence("a", { start: 10, end: 14, in: 2, source: file("a"), tail: "<Gain>0.5</Gain>" }));
  const clip = p.sequences[0]!.tracks[0]!.clips[0]!;
  expect(clip.problem).toBeNull();
  expect(expandClip(p, clip)).toEqual([
    { file: here, stream: 3, channels: [0, 1], weight: 0.5, srcStart: 2, srcDuration: 4, dstStart: 10, speed: 1, gain: 0.5 },
  ]);
});

test("速度を変えたクリップは、その分だけ長くソースを読む", () => {
  const p = parse(sequence("a", { start: 0, end: 6, in: 100, source: file("a"), extra: "<PlaybackSpeed>2</PlaybackSpeed>" }));
  expect(expandClip(p, p.sequences[0]!.tracks[0]!.clips[0]!)[0]).toMatchObject({ srcStart: 100, srcDuration: 12, speed: 2 });
});

test("ネストは範囲内だけを展開する", () => {
  const nest = `<AudioSequenceSource ObjectID="bsrc"><SequenceSource><Sequence ObjectURef="a"/></SequenceSource></AudioSequenceSource>`;
  const p = parse(
    sequence("a", { start: 10, end: 20, in: 100, source: file("a") }) + sequence("b", { start: 50, end: 53, in: 12, source: nest }),
  );
  const segs = expandClip(p, p.sequences[1]!.tracks[0]!.clips[0]!);
  expect(segs).toHaveLength(1);
  expect(segs[0]).toMatchObject({ srcStart: 102, srcDuration: 3, dstStart: 50 });
});

test("自分自身を含むネストでも止まる", () => {
  const nest = `<AudioSequenceSource ObjectID="asrc"><SequenceSource><Sequence ObjectURef="a"/></SequenceSource></AudioSequenceSource>`;
  const p = parse(sequence("a", { start: 0, end: 3, in: 0, source: nest }));
  expect(p.sequences[0]!.tracks[0]!.clips[0]!.problem).toContain("ネスト");
});

test("見つからないメディアは使えないクリップになる", () => {
  const p = parse(sequence("a", { start: 0, end: 3, in: 0, source: file("a", "Z:\\none.mp4") }));
  expect(p.sequences[0]!.tracks[0]!.clips[0]!.problem).toContain("オフライン");
});

test("Premiere以外のファイルはエラーになる", () => {
  expect(() => parseProject(new TextEncoder().encode("<a/>"), "x", null)).toThrow();
});
