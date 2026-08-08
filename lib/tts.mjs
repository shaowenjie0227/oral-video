// lib/tts.mjs v2 — Edge TTS 逐行合成 + WordBoundary 时间戳
//
// 核心改动：
//   - 等 audio 结束后再等 300ms 排空 metadata，不再丢弃逐词数据
//   - 返回 words:[{text,startMs,durMs}]，供卡拉OK字幕使用
//
// 已知坑（保留注释）：
//   - metadataStream 永不结束，只以 audioStream end 为准
//   - toFile() 有 bug，只用 toStream()
//   - 每行新建实例，防止 stream 状态残留
import fs from "node:fs";
import path from "node:path";
import { MsEdgeTTS, OUTPUT_FORMAT } from "msedge-tts";
import { toWav, wavDurationSec } from "./ffmpeg.mjs";

export const VOICES = {
  yunxi:    "zh-CN-YunxiNeural",     // 男声，年轻自然（默认）
  yunjian:  "zh-CN-YunjianNeural",   // 男声，浑厚有力
  xiaoxiao: "zh-CN-XiaoxiaoNeural",  // 女声，亲和
  xiaoyi:   "zh-CN-XiaoyiNeural",    // 女声，活泼
  yunyang:  "zh-CN-YunyangNeural",   // 男声，专业播报
  yunxi_en: "en-US-GuyNeural",       // 英文（混排内容用）
};

const SYNTH_TIMEOUT_MS = 60000;
const META_DRAIN_MS = 400; // audio 结束后等 metadata 排空的时间

function synthOnce(tts, text, prosody) {
  return new Promise((resolve, reject) => {
    let settled = false;
    const audioBufs = [];
    const metaBufs = [];

    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      reject(new Error(`TTS 超时 ${SYNTH_TIMEOUT_MS}ms`));
    }, SYNTH_TIMEOUT_MS);

    const done = (fn, arg) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      fn(arg);
    };

    let audioStream, metadataStream;
    try {
      ({ audioStream, metadataStream } = tts.toStream(text, prosody));
    } catch (e) {
      return done(reject, e);
    }

    // metadata 来一段存一段；不等它结束（永不结束）
    if (metadataStream) {
      metadataStream.on("data", c => metaBufs.push(c.toString()));
      metadataStream.on("error", () => {});
    }

    audioStream.on("data", c => audioBufs.push(c));
    audioStream.on("error", e => done(reject, e));
    audioStream.on("end", () => {
      // 等 metadata 再排一小会儿
      setTimeout(() => {
        const audio = Buffer.concat(audioBufs);
        if (!audio.length) return done(reject, new Error("TTS 空音频"));
        const rawMeta = metaBufs.join("");
        done(resolve, { audio, rawMeta });
      }, META_DRAIN_MS);
    });
  });
}

/**
 * 把 rawMeta 解析成逐词时间戳。
 * msedge-tts 的每个 metadata chunk 是一个完整 JSON 对象（不是 JSONL）。
 * 解析方式：在相邻对象的 }{ 之间插入一个哨兵字符，再按哨兵切开逐个 parse。
 *
 * 哨兵必须保持 \u0000 转义写法，别图省事改回裸 NUL 字节：源码里出现裸 NUL
 * 会让 git 把这个文件判定成 binary（diff 显示 Bin，没法 review 和合并），
 * 而转义写法在运行时完全等价。也不要换成空格——JSON 里本来就有空格，
 * 会把对象切碎。
 */
function parseWordBoundaries(rawMeta) {
  const words = [];
  if (!rawMeta.trim()) return words;

  // 切分多个 JSON 对象（有时一个 chunk 里有多个）
  const segments = rawMeta
    .replace(/\}\s*\{/g, "}\u0000{")  // 用 null 字符标记边界
    .split("\u0000")
    .map(s => s.trim())
    .filter(Boolean);

  for (const seg of segments) {
    try {
      const j = JSON.parse(seg);
      for (const m of j.Metadata ?? []) {
        if (m.Type === "WordBoundary" && m.Data?.text?.Text) {
          words.push({
            text: m.Data.text.Text,
            startMs: Math.round(m.Data.Offset / 10000),
            durMs: Math.round(m.Data.Duration / 10000),
          });
        }
      }
    } catch {}
  }
  return words;
}

/**
 * 逐行语音合成
 * @returns {Promise<Array<{index,text,wav,mp3,durationSec,words}>>}
 */
export async function synthesizeLines(lines, opts = {}) {
  const {
    voice = VOICES.yunxi,
    rate = "+8%",
    pitch = "+0Hz",
    volume = 100,
    outDir,
    retries = 2,
    onProgress = () => {},
  } = opts;

  fs.mkdirSync(outDir, { recursive: true });
  const results = [];

  for (let i = 0; i < lines.length; i++) {
    const text = lines[i];
    const stem = String(i + 1).padStart(3, "0");
    const mp3 = path.join(outDir, `${stem}.mp3`);
    const wav = path.join(outDir, `${stem}.wav`);

    let lastErr = null;
    let synth = null;
    for (let attempt = 0; attempt <= retries && !synth; attempt++) {
      const tts = new MsEdgeTTS();
      try {
        await tts.setMetadata(voice, OUTPUT_FORMAT.AUDIO_24KHZ_48KBITRATE_MONO_MP3, {
          wordBoundaryEnabled: true,
          sentenceBoundaryEnabled: false,
        });
        synth = await synthOnce(tts, text, { rate, pitch, volume });
      } catch (e) {
        lastErr = e;
        if (attempt < retries) await new Promise(r => setTimeout(r, 800 * (attempt + 1)));
      } finally {
        try { tts.close(); } catch {}
      }
    }
    if (!synth) throw new Error(`第 ${i + 1} 行合成失败: ${lastErr?.message}\n文本: ${text.slice(0, 40)}`);

    fs.writeFileSync(mp3, synth.audio);
    await toWav(mp3, wav);
    const durationSec = wavDurationSec(wav);
    const words = parseWordBoundaries(synth.rawMeta);

    results.push({ index: i, text, wav, mp3, durationSec, words });
    onProgress({ index: i, total: lines.length, durationSec, wordCount: words.length });
  }

  return results;
}
