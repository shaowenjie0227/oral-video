// lib/audio.mjs v2 — 音频后处理
//
// 全部经 audio-researcher 在 N-92722 (2018 build) 上验证，exit 0。
//
// 平台响度目标：-14 LUFS / -1.5 dBTP
//   抖音/视频号/B站 无官方规范，社区实测均在 -14 ~ -16 LUFS 区间，
//   取 -14 LUFS 可在不被平台压缩的前提下达到最大响度。
//
// 已确认存在的滤镜：loudnorm, alimiter, acompressor, sidechaincompress,
//   equalizer, highpass, afade, anullsrc, amix, amerge, asplit, aloop, anoisesrc
// 不存在：deesser（已用 equalizer f=7500 g=-2 替代）

import fs from "node:fs";
import path from "node:path";
import { spawn } from "node:child_process";
import { run, ffmpegPath, wavDurationSec } from "./ffmpeg.mjs";

export const LUFS_TARGET   = -14;
export const TRUE_PEAK_MAX = -1.5;

// ── 响度归一化 ────────────────────────────────────────────────────────────

/** 单遍 loudnorm（快速，用于预览） */
export async function normalizeLoudnorm(input, output) {
  await run([
    "-y", "-i", input,
    "-af", `loudnorm=I=${LUFS_TARGET}:TP=${TRUE_PEAK_MAX}:LRA=11`,
    "-ar", "44100", "-ac", "2", output,
  ]);
  return output;
}

/**
 * 两遍精确响度归一化（EBU R128）
 * 第一遍测量 → 第二遍 linear=true 应用，音质更好
 */
export async function normalizeLoudnormTwoPass(input, output) {
  const measured = await new Promise((res, rej) => {
    const ps = spawn(ffmpegPath(), [
      "-hide_banner", "-nostdin", "-y", "-i", input,
      "-af", `loudnorm=I=${LUFS_TARGET}:TP=${TRUE_PEAK_MAX}:LRA=11:print_format=json`,
      "-f", "null", "-",
    ], { windowsHide: true });
    let err = "";
    ps.stderr.on("data", d => { err += d.toString(); });
    ps.on("close", () => {
      const m = err.match(/\{[\s\S]*?\}/);
      if (!m) { rej(new Error("loudnorm 测量失败: " + err.slice(-300))); return; }
      try { res(JSON.parse(m[0])); } catch (e) { rej(e); }
    });
    ps.on("error", rej);
  });

  const { input_i, input_lra, input_tp, input_thresh, target_offset } = measured;
  await run([
    "-y", "-i", input,
    "-af", `loudnorm=I=${LUFS_TARGET}:TP=${TRUE_PEAK_MAX}:LRA=11:measured_I=${input_i}:measured_LRA=${input_lra}:measured_TP=${input_tp}:measured_thresh=${input_thresh}:offset=${target_offset}:linear=true`,
    "-ar", "44100", "-ac", "2", output,
  ]);
  return output;
}

// ── 语音增强链 ───────────────────────────────────────────────────────────
//
// 验证数据（audio-researcher）：
//   原始 -39.8 LUFS / -14.0 dBTP
//   增强后 -16.0 LUFS / -9.6 dBTP（alimiter 拦截了压缩/EQ 带来的瞬态）
//
// 链说明：
//   highpass f=80      → 去除 80Hz 以下低频（TTS 无内容，但 BGM 混入时有用）
//   acompressor        → 3:1 压缩，makeup=3dB，让人声浮出来
//   equalizer f=3000   → +3dB 存在感（穿透扬声器/耳机）
//   equalizer f=200    → -2dB 减少"闷"感
//   equalizer f=7500   → -2dB 替代 deesser（该版本无 deesser）
//   alimiter           → 砖墙限幅，防止瞬态削波
//   afade in/out       → 防止硬切
//   loudnorm           → EBU R128 归一化到平台目标

export async function enhanceVoice(input, output) {
  const dur = wavDurationSec(input);
  const fadeOutAt = Math.max(0, dur - 0.4).toFixed(3);

  const af = [
    "highpass=f=80",
    "acompressor=threshold=-24dB:ratio=3:attack=10:release=100:makeup=3dB",
    "equalizer=f=3000:width_type=o:width=1.5:g=3",
    "equalizer=f=200:width_type=o:width=1.5:g=-2",
    "equalizer=f=7500:width_type=o:width=2:g=-2",
    "alimiter=level_in=1:level_out=1:limit=0.891:attack=5:release=50:level=disabled",
    "afade=t=in:st=0:d=0.3",
    `afade=t=out:st=${fadeOutAt}:d=0.4`,
    `loudnorm=I=${LUFS_TARGET}:TP=${TRUE_PEAK_MAX}:LRA=11`,
  ].join(",");

  await run(["-y", "-i", input, "-af", af, "-ar", "44100", "-ac", "2", output]);
  return output;
}

// ── BGM 混音（sidechain ducking）────────────────────────────────────────
//
// 重要：旧版 ffmpeg 用 asplit + sidechaincompress 单流会报 "reinitializing filters" 错。
// 必须把 voice 文件读两次（3 个 -i 输入），已经 audio-researcher 验证 exit 0。
//
// 典型中文口播 BGM 音量：人声下 12~18 dB，即 BGM integrated ≈ -26 ~ -32 LUFS。
// 推荐 bgmGainDb = -12（保守），ducking 再压 ~8dB，空白处 BGM 会回升。

export async function mixWithBgm(voiceWav, bgmFile, output, opts = {}) {
  const {
    bgmGainDb   = -12,
    threshold   = 0.05,   // 人声幅度阈值（约 -26 dBFS），Edge TTS 比测试音调高，可能要调高到 0.08-0.1
    ratio       = 8,
    attackMs    = 10,
    releaseMs   = 400,
  } = opts;

  const dur = wavDurationSec(voiceWav);

  // [0] = BGM  [1] = voice (sidechain detector)  [2] = voice (main output)
  const fc = [
    `[0:a]volume=${bgmGainDb}dB,aloop=loop=-1:size=441000[bgm_looped]`,
    `[bgm_looped][1:a]sidechaincompress=threshold=${threshold}:ratio=${ratio}:attack=${attackMs}:release=${releaseMs}:level_sc=0.8[bgm_ducked]`,
    `[bgm_ducked][2:a]amix=inputs=2:duration=second:dropout_transition=3[out]`,
  ].join(";");

  await run([
    "-y",
    "-stream_loop", "-1", "-i", bgmFile,   // [0] BGM looped
    "-i", voiceWav,                          // [1] voice (sidechain)
    "-i", voiceWav,                          // [2] voice (main output)
    "-filter_complex", fc,
    "-map", "[out]",
    "-ar", "44100", "-ac", "2",
    "-t", dur.toFixed(3),
    output,
  ]);
  return output;
}

/**
 * 简易静态增益 fallback（不需要 sidechaincompress）
 * BGM 在整个时长内固定 -bgmGainDb，淡入淡出
 */
export async function mixWithBgmSimple(voiceWav, bgmFile, output, opts = {}) {
  const { bgmGainDb = -15 } = opts;
  const dur = wavDurationSec(voiceWav);
  const fadeOut = Math.max(0, dur - 2).toFixed(2);

  const fc = [
    `[0:a]volume=${bgmGainDb}dB,afade=t=in:st=0:d=1.5,afade=t=out:st=${fadeOut}:d=2[bgm]`,
    `[bgm][1:a]amix=inputs=2:duration=second:dropout_transition=2[out]`,
  ].join(";");

  await run([
    "-y",
    "-stream_loop", "-1", "-i", bgmFile,
    "-i", voiceWav,
    "-filter_complex", fc,
    "-map", "[out]",
    "-ar", "44100", "-ac", "2",
    "-t", dur.toFixed(3),
    output,
  ]);
  return output;
}

/**
 * 添加粉噪本底（-50~-55 dBFS），消除 TTS 短句间的"死寂"感。
 * 专业播客标准做法，可选。
 */
export async function addPinkNoiseBed(input, output, opts = {}) {
  const { noiseLevelDb = -50 } = opts;
  const dur = wavDurationSec(input);

  const fc = [
    `anoisesrc=color=pink:r=44100,volume=${noiseLevelDb}dB[noise]`,
    `[0:a][noise]amix=inputs=2:duration=first:dropout_transition=0[out]`,
  ].join(";");

  await run([
    "-y",
    "-i", input,
    "-filter_complex", fc,
    "-map", "[out]",
    "-ar", "44100", "-ac", "2",
    "-t", dur.toFixed(3),
    output,
  ]);
  return output;
}

/** WAV → MP3 192k */
export async function toMp3(input, output) {
  await run(["-y", "-i", input, "-c:a", "libmp3lame", "-b:a", "192k", output]);
  return output;
}
