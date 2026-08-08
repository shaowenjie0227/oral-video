// lib/video.mjs v2 — 时间轴对齐 + 合片编码
//
// 升级：
//   - buildTimeline 现在收集逐词时间戳（words[]），用于卡拉OK字幕
//   - renderVideo 支持动画帧序列（多帧 per scene）
//   - 修复了之前的两个 bug（片头留白、-shortest 问题）

import fs from "node:fs";
import path from "node:path";
import { run, concatWavs, silenceWav, wavDurationSec } from "./ffmpeg.mjs";

/**
 * 把逐行语音按分镜聚合，产出音轨与时间轴。
 * @param scenes  [{png, lineIndexes, holdSec?, kind}]
 * @param voices  synthesizeLines 的返回值（含 words[]）
 * @returns {{ audioWav, cues, sceneTimeline, totalSec }}
 *   cues: [{start,end,text,words}] — words 存在时走卡拉OK字幕
 */
export async function buildTimeline(scenes, voices, workDir, opts = {}) {
  const {
    gapSec = 0.25,
    sceneTailSec = 0.40,
    leadInSec = 0.30,
  } = opts;

  fs.mkdirSync(workDir, { recursive: true });

  const silences = new Map();
  const getSilence = async (sec) => {
    const key = sec.toFixed(3);
    if (!silences.has(key)) {
      const f = path.join(workDir, `sil-${key.replace(".", "_")}.wav`);
      await silenceWav(sec, f);
      silences.set(key, f);
    }
    return silences.get(key);
  };

  const pieces = [];
  const cues = [];       // [{start, end, text, words, startMs, endMs}]
  const sceneTimeline = [];
  let t = 0;

  if (leadInSec > 0) {
    pieces.push(await getSilence(leadInSec));
    t += leadInSec;
  }

  for (let s = 0; s < scenes.length; s++) {
    const scene = scenes[s];
    const sceneStart = t;
    const lineIndexes = scene.lineIndexes ?? [];

    if (lineIndexes.length === 0) {
      const hold = scene.holdSec ?? 2.2;
      pieces.push(await getSilence(hold));
      t += hold;
      sceneTimeline.push({ ...scene, start: sceneStart, end: t, durationSec: hold });
      continue;
    }

    for (let k = 0; k < lineIndexes.length; k++) {
      const li = lineIndexes[k];
      const v = voices[li];
      if (!v) throw new Error(`分镜 ${s + 1} 引用了不存在的台词下标 ${li}`);

      pieces.push(v.wav);
      // 构造逐词 words，时间轴相对于整个音频（t + offset）
      const wordsAbs = (v.words || []).map(w => ({
        ...w,
        startMs: Math.round((t + w.startMs / 1000) * 1000),
      }));
      cues.push({
        start: t,
        end: t + v.durationSec,
        startMs: Math.round(t * 1000),
        endMs: Math.round((t + v.durationSec) * 1000),
        text: v.text,
        words: wordsAbs,
      });
      t += v.durationSec;

      const isLast = k === lineIndexes.length - 1;
      const pause = isLast ? sceneTailSec : gapSec;
      if (pause > 0) {
        pieces.push(await getSilence(pause));
        t += pause;
      }
    }

    sceneTimeline.push({
      ...scene,
      start: sceneStart,
      end: t,
      durationSec: t - sceneStart,
    });
  }

  const audioWav = path.join(workDir, "voice.wav");
  await concatWavs(pieces, path.join(workDir, "concat.txt"), audioWav);

  // 片头留白并入第一张画面
  const first = sceneTimeline[0];
  if (first && first.start > 0) {
    first.start = 0;
    first.durationSec = first.end;
  }

  const actual = wavDurationSec(audioWav);
  const last = sceneTimeline[sceneTimeline.length - 1];
  if (last && actual > last.end) {
    last.end = actual;
    last.durationSec = actual - last.start;
  }

  return { audioWav, cues, sceneTimeline, totalSec: actual };
}

/**
 * 合片编码。
 *
 * sceneTimeline 里每个 scene 可以有：
 *   scene.png      —— 单帧（静态）
 *   scene.frames   —— 多帧序列 [{file, timeMs}]（动画）
 *
 * 静态场景用 image2 concat（duration 直接指定）
 * 动画场景把帧展开写进 concat list（每帧 duration = 1/fps）
 *
 * NOTE: libass path 用相对名 + cwd=workDir 绕过 Windows 盘符转义问题（已验证）
 */
export async function renderVideo({
  sceneTimeline,
  audioWav,
  assFile,
  canvas,
  outFile,
  workDir,
  fps = 30,
  crf = 20,
}) {
  fs.mkdirSync(workDir, { recursive: true });

  const frameDur = (1 / fps).toFixed(6);
  const lines = [];

  for (const s of sceneTimeline) {
    if (s.frames && s.frames.length > 1) {
      // 动画序列：每帧持续时间 = 场景总时长 / 帧数
      const perFrame = (s.durationSec / s.frames.length).toFixed(6);
      for (const f of s.frames) {
        const p = path.resolve(f.file).replace(/\\/g, "/").replace(/'/g, "'\\''");
        lines.push(`file '${p}'`);
        lines.push(`duration ${perFrame}`);
      }
      // 补末帧
      const lastP = path.resolve(s.frames[s.frames.length - 1].file).replace(/\\/g, "/").replace(/'/g, "'\\''");
      lines.push(`file '${lastP}'`);
    } else {
      // 静态
      const p = path.resolve(s.png).replace(/\\/g, "/").replace(/'/g, "'\\''");
      lines.push(`file '${p}'`);
      lines.push(`duration ${s.durationSec.toFixed(4)}`);
      lines.push(`file '${p}'`);
    }
  }

  const listFile = path.join(workDir, "slides.txt");
  fs.writeFileSync(listFile, lines.join("\n") + "\n", "utf8");

  const targetSec = wavDurationSec(audioWav);

  // ASS 用相对路径避开 Windows 盘符问题
  const assBase = "subtitle.ass";
  const assLocal = path.join(workDir, assBase);
  fs.copyFileSync(assFile, assLocal);

  const vf = [
    `fps=fps=${fps}`,
    `scale=${canvas.width}:${canvas.height}:flags=lanczos`,
    `subtitles=${assBase}`,
    "format=yuv420p",
  ].join(",");

  await run(
    [
      "-y",
      "-f", "concat", "-safe", "0", "-i", listFile,
      "-i", audioWav,
      "-vf", vf,
      "-r", String(fps),
      "-c:v", "libx264",
      "-preset", "medium",
      "-crf", String(crf),
      "-pix_fmt", "yuv420p",
      "-c:a", "aac",
      "-b:a", "192k",
      "-ar", "44100",
      "-t", targetSec.toFixed(3),
      "-movflags", "+faststart",
      path.resolve(outFile),
    ],
    { cwd: workDir }
  );

  return outFile;
}

export async function grabCover(videoFile, outFile, atSec = 1.0) {
  await run(["-y", "-i", videoFile, "-ss", atSec.toFixed(2), "-frames:v", "1", outFile]);
  return outFile;
}
