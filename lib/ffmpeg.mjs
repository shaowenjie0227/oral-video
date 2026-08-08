// ffmpeg 定位、执行与精确时长测量
import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);

let cachedFfmpeg = null;

export function ffmpegPath() {
  if (cachedFfmpeg) return cachedFfmpeg;
  // 1) 优先用随包安装的静态二进制
  try {
    const p = require("@ffmpeg-installer/ffmpeg").path;
    if (fs.existsSync(p)) return (cachedFfmpeg = p);
  } catch {}
  // 2) 退回 PATH
  cachedFfmpeg = "ffmpeg";
  return cachedFfmpeg;
}

/** 执行 ffmpeg，失败时把 stderr 尾部一起抛出，便于定位 */
export function run(args, { cwd, quiet = true } = {}) {
  return new Promise((resolve, reject) => {
    const ps = spawn(ffmpegPath(), ["-hide_banner", "-nostdin", ...args], {
      cwd,
      windowsHide: true,
    });
    let err = "";
    ps.stderr.on("data", (d) => {
      err += d.toString();
      if (err.length > 200000) err = err.slice(-100000);
    });
    ps.on("error", reject);
    ps.on("close", (code) => {
      if (code === 0) return resolve();
      const tail = err.trim().split("\n").slice(-25).join("\n");
      reject(new Error(`ffmpeg 退出码 ${code}\n参数: ${args.join(" ")}\n${tail}`));
    });
  });
}

export const WAV = { rate: 44100, channels: 2, bytesPerSample: 2 };

/** 任意音频 -> 统一规格 WAV（统一规格是后续 concat 安全拼接的前提） */
export async function toWav(input, output) {
  await run([
    "-y", "-i", input,
    "-ar", String(WAV.rate),
    "-ac", String(WAV.channels),
    "-c:a", "pcm_s16le",
    output,
  ]);
  return output;
}

/** 生成指定时长的静音 WAV，规格与 toWav 一致 */
export async function silenceWav(seconds, output) {
  await run([
    "-y",
    "-f", "lavfi",
    "-i", `anullsrc=r=${WAV.rate}:cl=stereo`,
    "-t", seconds.toFixed(4),
    "-c:a", "pcm_s16le",
    output,
  ]);
  return output;
}

/**
 * 走 RIFF chunk 解析 data 段字节数算时长。
 * 不依赖 ffprobe（本机没有），而且比解析 ffmpeg 输出文本精确。
 */
export function wavDurationSec(file) {
  const fd = fs.openSync(file, "r");
  try {
    const head = Buffer.alloc(12);
    fs.readSync(fd, head, 0, 12, 0);
    if (head.toString("ascii", 0, 4) !== "RIFF" || head.toString("ascii", 8, 12) !== "WAVE") {
      throw new Error(`不是合法 WAV: ${file}`);
    }
    let pos = 12;
    let fmt = null;
    const size = fs.fstatSync(fd).size;
    const ch = Buffer.alloc(8);
    while (pos + 8 <= size) {
      fs.readSync(fd, ch, 0, 8, pos);
      const id = ch.toString("ascii", 0, 4);
      const len = ch.readUInt32LE(4);
      const body = pos + 8;
      if (id === "fmt ") {
        const b = Buffer.alloc(Math.min(16, len));
        fs.readSync(fd, b, 0, b.length, body);
        fmt = {
          channels: b.readUInt16LE(2),
          rate: b.readUInt32LE(4),
          bits: b.length >= 16 ? b.readUInt16LE(14) : 16,
        };
      } else if (id === "data") {
        if (!fmt) throw new Error("WAV 缺少 fmt 段");
        const bytesPerFrame = fmt.channels * (fmt.bits / 8);
        // len 为 0 或越界时（流式写入的文件）按实际剩余字节兜底
        const dataBytes = len > 0 && body + len <= size ? len : size - body;
        return dataBytes / (fmt.rate * bytesPerFrame);
      }
      pos = body + len + (len % 2); // chunk 按偶数字节对齐
    }
    throw new Error(`WAV 未找到 data 段: ${file}`);
  } finally {
    fs.closeSync(fd);
  }
}

/** 用 concat demuxer 无损拼接同规格 WAV */
export async function concatWavs(files, listPath, output) {
  const list = files
    .map((f) => `file '${path.resolve(f).replace(/\\/g, "/").replace(/'/g, "'\\''")}'`)
    .join("\n");
  fs.writeFileSync(listPath, list + "\n", "utf8");
  await run([
    "-y", "-f", "concat", "-safe", "0", "-i", listPath,
    "-c:a", "pcm_s16le", output,
  ]);
  return output;
}
