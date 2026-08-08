#!/usr/bin/env node
// make-video.mjs v2 — 口播稿 -> 可发布社交媒体视频（全面升级版）
//
// 新增：
//   --theme   dark|light|neon     视觉主题
//   --animate                     开启入场动画（默认 off，因动画帧较多）
//   --enhance-audio               语音增强（EQ + 压缩 + 响度归一化）
//   --bgm     <文件路径>           混入 BGM（自动 sidechain 闪避）
//   --bgm-gain-db -14             BGM 混入增益（dB）
//   --karaoke                     逐字高亮字幕（默认开启，需要网络）
//   --accent  #FFD60A             卡拉OK当前词高亮色

import fs from "node:fs";
import path from "node:path";
import { parseScriptFile } from "./lib/script.mjs";
import { synthesizeLines, VOICES } from "./lib/tts.mjs";
import {
  PRESETS, THEMES, DARK,
  coverHtml, segmentHtml, outroHtml,
  renderPages, renderAnimatedScenes,
} from "./lib/render.mjs";
import { buildKaraokeAss, buildAss, buildSrt } from "./lib/subtitle.mjs";
import { buildTimeline, renderVideo, grabCover } from "./lib/video.mjs";
import { enhanceVoice, mixWithBgm, mixWithBgmSimple, toMp3, normalizeLoudnorm } from "./lib/audio.mjs";

// ── 参数解析 ────────────────────────────────────────────────────────────────
function parseArgs(argv) {
  const out = { _: [] };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a.startsWith("--")) {
      const key = a.slice(2);
      const next = argv[i + 1];
      if (next === undefined || next.startsWith("--")) out[key] = true;
      else { out[key] = next; i++; }
    } else out._.push(a);
  }
  return out;
}

const args = parseArgs(process.argv.slice(2));
const scriptFile = args._[0];

if (!scriptFile) {
  const presetLines = Object.entries(PRESETS).map(([k, v]) => `  ${k.padEnd(12)} ${v.label}`).join("\n");
  const themeLines  = Object.keys(THEMES).join(" | ");
  const voiceLines  = Object.keys(VOICES).join(", ");
  console.error(`
用法: node make-video.mjs <口播稿.md> [选项]

画布:
${presetLines}

选项:
  --preset     vertical|square|landscape     默认 vertical
  --theme      ${themeLines}       默认 dark
  --voice      ${voiceLines}  默认 yunxi
  --rate       +8%                           语速
  --brand      "你的账号名"                  右下角角标（默认空）
  --outro      "第一行|第二行|第三行"        结尾页文案，| 分隔（默认空）
  --out        输出目录（默认稿件同级 video-out/）
  --max-chars  16                            字幕最大字数
  --karaoke                                  逐字高亮字幕（需联网 Edge TTS）
  --accent     #FFD60A                       卡拉OK高亮色
  --animate                                  开启入场动画
  --enhance-audio                            语音增强（响度归一化 + EQ + 压缩）
  --bgm        <bgm.mp3>                     混入 BGM 文件
  --bgm-gain-db -14                          BGM 音量（dB），默认 -14
  --dry-run                                  只解析打印分镜，不合成
  --keep-work                                保留中间文件
`);
  process.exit(1);
}
if (!fs.existsSync(scriptFile)) {
  console.error(`找不到稿件: ${scriptFile}`);
  process.exit(1);
}

const presetKey  = typeof args.preset === "string" ? args.preset : "vertical";
const canvas     = PRESETS[presetKey];
if (!canvas) {
  console.error(`未知 preset: ${presetKey}，可选 ${Object.keys(PRESETS).join("/")}`);
  process.exit(1);
}
// 可选配置文件：稿件同级目录或 skill 目录下的 oral-video.config.json。
// 让用户把 brand / outro / voice 这类每次都一样的东西写一次就好，
// 而不是每条命令都重复敲一遍。命令行参数优先级高于配置文件。
function loadUserConfig(scriptPath) {
  const candidates = [
    path.join(path.dirname(path.resolve(scriptPath)), "oral-video.config.json"),
    path.join(path.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, "$1")), "oral-video.config.json"),
  ];
  for (const p of candidates) {
    try {
      if (fs.existsSync(p)) return JSON.parse(fs.readFileSync(p, "utf8"));
    } catch (e) {
      console.warn(`配置文件解析失败，已忽略: ${p} (${e.message})`);
    }
  }
  return {};
}
const userConfig = loadUserConfig(scriptFile);

const themeKey   = typeof args.theme === "string" ? args.theme : (userConfig.theme ?? "dark");
const theme      = THEMES[themeKey] ?? DARK;
const voiceKey   = typeof args.voice === "string" ? args.voice : "yunxi";
const voice      = VOICES[voiceKey] || voiceKey;
const rate       = typeof args.rate === "string" ? args.rate : "+8%";
// 品牌角标与结尾语默认留空，避免开源后带上作者的个人信息。
// 想固定成自己的，用 --brand / --outro，或写进 oral-video.config.json。
const brand      = typeof args.brand === "string" ? args.brand : (userConfig.brand ?? "");
const outroLines = (typeof args.outro === "string" ? args.outro : (userConfig.outro ?? ""))
  .split("|")
  .map(s => s.trim())
  .filter(Boolean);
const maxChars   = Number(args["max-chars"]) || 16;
const karaoke    = args.karaoke === true;
const animate    = args.animate === true;
const enhAudio   = args["enhance-audio"] === true;
const bgmFile    = typeof args.bgm === "string" ? args.bgm : null;
const bgmGainDb  = typeof args["bgm-gain-db"] === "string" ? Number(args["bgm-gain-db"]) : -14;
const accentHex  = typeof args.accent === "string" ? args.accent : "#FFD60A";

const scriptDir  = path.dirname(path.resolve(scriptFile));
const outDir     = typeof args.out === "string" ? path.resolve(args.out) : path.join(scriptDir, "video-out");
const workDir    = path.join(outDir, ".work");

// ── 解析稿件 ────────────────────────────────────────────────────────────────
const doc = parseScriptFile(scriptFile, { maxChars });
if (!doc.lines.length) {
  console.error("稿件里没有解析出可朗读内容，请检查格式（## 小节 + 正文段落 / - 要点）。");
  process.exit(1);
}

// ── 组装分镜 ────────────────────────────────────────────────────────────────
const pages = [];
const sceneSpec = [];

pages.push({ html: coverHtml({ title: doc.title, subtitle: doc.subtitle, brand }, canvas, theme) });
sceneSpec.push({ lineIndexes: [], holdSec: 2.2, kind: "cover" });

doc.segments.forEach((seg, i) => {
  const [from, to] = seg.lineRange;
  const lineIndexes = [];
  for (let k = from; k < to; k++) lineIndexes.push(k);
  if (!lineIndexes.length) return;
  pages.push({
    html: segmentHtml({
      heading: seg.heading || doc.title,
      bullets: seg.bullets.length ? seg.bullets : seg.narration.slice(0, 4),
      index: i + 1,
      total: doc.segments.length,
      brand,
    }, canvas, theme),
  });
  sceneSpec.push({ lineIndexes, kind: "segment" });
});

// 结尾页：默认只显示品牌角标（可能为空）。
// 想加号召语用 --outro "第一行|第二行"，或写进 oral-video.config.json。
const outroContent = outroLines.length ? outroLines : (brand ? [brand] : ["完"]);
pages.push({
  html: outroHtml({ lines: outroContent, brand: "" }, canvas, theme),
});
sceneSpec.push({ lineIndexes: [], holdSec: 2.6, kind: "outro" });

// ── 摘要 ────────────────────────────────────────────────────────────────────
const totalChars = doc.lines.reduce((n, l) => n + l.text.length, 0);
console.log(`\n稿件: ${path.basename(scriptFile)}`);
console.log(`标题: ${doc.title}`);
console.log(`画布: ${presetKey} ${canvas.width}x${canvas.height}  主题: ${themeKey}`);
console.log(`分镜: ${pages.length} 张  字幕: ${doc.lines.length} 条 (${totalChars} 字)`);
console.log(`配置: 卡拉OK=${karaoke} 动画=${animate} 音频增强=${enhAudio} BGM=${bgmFile ?? "无"}`);
console.log(`预估时长: 约 ${Math.round(totalChars / 4.6 + pages.length * 0.7)} 秒`);

if (args["dry-run"]) {
  console.log("\n--- 分镜预览 ---");
  sceneSpec.forEach((s, i) => {
    if (s.kind !== "segment") {
      console.log(`[${i + 1}] ${s.kind}  静帧 ${s.holdSec}s`);
      return;
    }
    const seg = doc.segments.find(g => g.lineRange[0] === s.lineIndexes[0]);
    console.log(`[${i + 1}] ${seg?.heading || "(无标题)"}  ${s.lineIndexes.length} 条字幕`);
    for (const li of s.lineIndexes) console.log(`      · ${doc.lines[li].text}`);
  });
  console.log("\n(dry-run 结束)");
  process.exit(0);
}

// ── 正式生产 ────────────────────────────────────────────────────────────────
fs.mkdirSync(outDir, { recursive: true });
fs.mkdirSync(workDir, { recursive: true });
const t0 = Date.now();

// ── [1/5] 渲染分镜画面 ───────────────────────────────────────────────────────
console.log("\n[1/5] 渲染分镜画面...");
let rendered;
if (animate) {
  // 动画多帧模式（入场动画）
  const scenesWithDuration = pages.map((p, i) => ({
    ...p,
    durationSec: sceneSpec[i].holdSec ?? 3,
  }));
  rendered = await renderAnimatedScenes(scenesWithDuration, {
    canvas,
    outDir: path.join(workDir, "slides"),
    animFps: 10,
    onProgress: ({ index, total }) => process.stdout.write(`\r      ${index + 1}/${total}`),
  });
} else {
  rendered = await renderPages(pages, {
    canvas,
    outDir: path.join(workDir, "slides"),
    onProgress: ({ index, total }) => process.stdout.write(`\r      ${index + 1}/${total}`),
  });
}
process.stdout.write("\n");

// ── [2/5] 合成语音 ───────────────────────────────────────────────────────────
console.log("[2/5] 合成语音（Edge TTS，逐行联网）...");
const voices = await synthesizeLines(
  doc.lines.map(l => l.text),
  {
    voice, rate,
    outDir: path.join(workDir, "voice"),
    onProgress: ({ index, total, wordCount }) => {
      process.stdout.write(`\r      ${index + 1}/${total}  [${wordCount} 词]`);
    },
  }
);
process.stdout.write("\n");

// ── [3/5] 对齐时间轴 ─────────────────────────────────────────────────────────
console.log("[3/5] 对齐时间轴...");
const scenes = rendered.map((p, i) => ({ ...sceneSpec[i], ...p }));
const { audioWav, cues, sceneTimeline, totalSec } = await buildTimeline(
  scenes, voices,
  path.join(workDir, "audio")
);
console.log(`      总时长 ${totalSec.toFixed(2)}s`);

// ── 音频后处理（可选）────────────────────────────────────────────────────────
let finalAudioWav = audioWav;

if (enhAudio) {
  console.log("      增强语音（响度归一化 + EQ + 压缩）...");
  const enhanced = path.join(workDir, "audio", "voice_enhanced.wav");
  await enhanceVoice(audioWav, enhanced);
  finalAudioWav = enhanced;
}

if (bgmFile && fs.existsSync(bgmFile)) {
  console.log(`      混入 BGM: ${path.basename(bgmFile)} (${bgmGainDb}dB)...`);
  const mixed = path.join(workDir, "audio", "voice_mixed.wav");
  try {
    await mixWithBgm(finalAudioWav, bgmFile, mixed, { bgmGainDb });
    finalAudioWav = mixed;
  } catch (e) {
    console.warn(`      BGM 混音失败（${e.message.slice(0, 60)}），改用简易混合...`);
    await mixWithBgmSimple(finalAudioWav, bgmFile, mixed, { bgmGainDb });
    finalAudioWav = mixed;
  }
} else if (bgmFile) {
  console.warn(`      找不到 BGM 文件: ${bgmFile}，跳过 BGM`);
}

// ── [4/5] 生成字幕 ───────────────────────────────────────────────────────────
console.log("[4/5] 生成字幕...");
const assFile = path.join(workDir, "subtitle.ass");
const srtFile = path.join(outDir, "字幕.srt");

if (karaoke) {
  // 逐字卡拉OK字幕：用 WordBoundary 时间戳
  const hasWords = cues.some(c => c.words && c.words.length > 0);
  if (hasWords) {
    const kLines = cues.map(c => ({
      text: c.text,
      startMs: c.startMs,
      endMs: c.endMs,
      words: c.words,
    }));
    fs.writeFileSync(assFile, buildKaraokeAss(kLines, canvas, { accentHex }), "utf8");
    console.log(`      卡拉OK模式，${cues.filter(c => c.words?.length).length} 行有逐词数据`);
  } else {
    console.warn("      未获取到逐词数据，回退到普通字幕");
    fs.writeFileSync(assFile, buildAss(cues, canvas), "utf8");
  }
} else {
  fs.writeFileSync(assFile, buildAss(cues, canvas), "utf8");
}
fs.writeFileSync(srtFile, buildSrt(cues), "utf8");

// ── [5/5] 合片编码 ───────────────────────────────────────────────────────────
console.log("[5/5] 合片编码...");
const base = path.basename(scriptFile).replace(/\.md$/i, "");
const suffix = [presetKey, themeKey, karaoke ? "kk" : ""].filter(Boolean).join("-");
const mp4 = path.join(outDir, `${base}-${suffix}.mp4`);

await renderVideo({
  sceneTimeline,
  audioWav: finalAudioWav,
  assFile,
  canvas,
  outFile: mp4,
  workDir: path.join(workDir, "mux"),
});

const coverPng = path.join(outDir, "封面.png");
await grabCover(mp4, coverPng, 1.0);

// 单独导出配音 MP3
const mp3 = path.join(outDir, "配音.mp3");
const { run } = await import("./lib/ffmpeg.mjs");
await run(["-y", "-i", finalAudioWav, "-c:a", "libmp3lame", "-b:a", "192k", mp3]);

if (!args["keep-work"]) {
  fs.rmSync(workDir, { recursive: true, force: true });
}

const size = (fs.statSync(mp4).size / 1024 / 1024).toFixed(1);
console.log(`
完成！用时 ${((Date.now() - t0) / 1000).toFixed(0)}s

  视频  ${mp4}
        ${size} MB · ${totalSec.toFixed(1)}s · ${canvas.width}x${canvas.height} · ${theme.name} 主题
  封面  ${coverPng}
  字幕  ${srtFile}
  配音  ${mp3}
`);
