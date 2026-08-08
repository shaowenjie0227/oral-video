// lib/render.mjs v2 — 动画帧渲染 + 多主题
//
// 核心升级（来自 HyperFrames 研究结论）：
//   - Web Animations API + 双 rAF flush → 确定性帧精准（delta=0 每帧）
//   - 三套主题：dark（默认）/ light / neon
//   - 动画幻灯片：slide-up + fade-in 入场，数字自动高亮
//   - renderAnimatedPages：支持多帧序列（每个 scene 可渲染多帧）
//   - renderPages：保留单帧截图模式（向后兼容）

import fs from "node:fs";
import path from "node:path";
import { execFileSync } from "node:child_process";
import puppeteer from "puppeteer-core";

export const PRESETS = {
  vertical:  { width: 1080, height: 1920, label: "竖屏 9:16（抖音/视频号/小红书/Reels）" },
  square:    { width: 1080, height: 1080, label: "方形 1:1（朋友圈/信息流）" },
  landscape: { width: 1920, height: 1080, label: "横屏 16:9（B站/YouTube/西瓜）" },
};

// 跨平台 Chrome/Edge 查找。开源后 Mac/Linux 用户必须能跑，
// 所以按平台分别给候选路径，最后再兜底 PATH 里的可执行名。
const CHROME_CANDIDATES_BY_PLATFORM = {
  win32: [
    "C:/Program Files/Google/Chrome/Application/chrome.exe",
    "C:/Program Files (x86)/Google/Chrome/Application/chrome.exe",
    "C:/Program Files/Microsoft/Edge/Application/msedge.exe",
    "C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe",
  ],
  darwin: [
    "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
    "/Applications/Chromium.app/Contents/MacOS/Chromium",
    "/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge",
    "/Applications/Brave Browser.app/Contents/MacOS/Brave Browser",
  ],
  linux: [
    "/usr/bin/google-chrome",
    "/usr/bin/google-chrome-stable",
    "/usr/bin/chromium",
    "/usr/bin/chromium-browser",
    "/snap/bin/chromium",
    "/usr/bin/microsoft-edge",
  ],
};

/** 在 PATH 里找可执行文件（Mac/Linux 用 which，Windows 用 where） */
function whichBrowser() {
  const names = process.platform === "win32"
    ? ["chrome.exe", "msedge.exe"]
    : ["google-chrome", "google-chrome-stable", "chromium", "chromium-browser", "microsoft-edge"];
  for (const name of names) {
    try {
      const cmd = process.platform === "win32" ? "where" : "which";
      const found = execFileSync(cmd, [name], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] })
        .split(/\r?\n/)
        .map(s => s.trim())
        .find(Boolean);
      if (found && fs.existsSync(found)) return found;
    } catch {
      // 没找到就继续试下一个名字
    }
  }
  return null;
}

export function findChrome() {
  if (process.env.CHROME_PATH && fs.existsSync(process.env.CHROME_PATH)) return process.env.CHROME_PATH;

  const candidates = CHROME_CANDIDATES_BY_PLATFORM[process.platform] ?? [];
  for (const p of candidates) if (fs.existsSync(p)) return p;

  const fromPath = whichBrowser();
  if (fromPath) return fromPath;

  throw new Error(
    "找不到 Chrome / Chromium / Edge。\n" +
    "请安装 Chrome，或用环境变量指定路径：\n" +
    "  Windows  set CHROME_PATH=C:\\path\\to\\chrome.exe\n" +
    "  Mac/Linux  export CHROME_PATH=/path/to/chrome"
  );
}

// ── 主题系统 ──────────────────────────────────────────────────────────────

export const DARK = {
  name: "dark",
  bg: "#0B1020", bgAccent: "#131C34",
  fg: "#F5F7FF", dim: "#93A0C0",
  accent: "#4F8CFF", accent2: "#22D3A6", warn: "#FFB020",
  line: "rgba(255,255,255,0.10)",
  font: '"Microsoft YaHei","PingFang SC","Noto Sans CJK SC",sans-serif',
  mono: '"Cascadia Mono","Consolas","Sarasa Mono SC",monospace',
  // 渐变覆盖
  gradient: "radial-gradient(1200px 800px at 12% 6%,#131C34 0%,transparent 60%),radial-gradient(900px 700px at 92% 96%,rgba(79,140,255,0.16) 0%,transparent 55%),#0B1020",
};

export const LIGHT = {
  name: "light",
  bg: "#F8F9FC", bgAccent: "#FFFFFF",
  fg: "#1A1E2E", dim: "#6B7280",
  accent: "#2563EB", accent2: "#059669", warn: "#D97706",
  line: "rgba(0,0,0,0.08)",
  font: '"Microsoft YaHei","PingFang SC","Noto Sans CJK SC",sans-serif',
  mono: '"Cascadia Mono","Consolas","Sarasa Mono SC",monospace',
  gradient: "radial-gradient(800px 600px at 15% 10%,#EFF6FF 0%,transparent 70%),radial-gradient(600px 500px at 85% 90%,#ECFDF5 0%,transparent 60%),#F8F9FC",
};

export const NEON = {
  name: "neon",
  bg: "#08050F", bgAccent: "#120A20",
  fg: "#F0F0FF", dim: "#8877BB",
  accent: "#FF2D78", accent2: "#00FFDD", warn: "#FFB020",
  line: "rgba(255,0,255,0.12)",
  font: '"Microsoft YaHei","PingFang SC","Noto Sans CJK SC",sans-serif',
  mono: '"Cascadia Mono","Consolas","Sarasa Mono SC",monospace',
  gradient: "radial-gradient(1000px 700px at 10% 5%,rgba(255,45,120,0.22) 0%,transparent 55%),radial-gradient(800px 600px at 90% 95%,rgba(0,255,221,0.18) 0%,transparent 55%),#08050F",
};

export const THEMES = { dark: DARK, light: LIGHT, neon: NEON };

// ── 数字高亮 & HTML escape ────────────────────────────────────────────────

function esc(s = "") {
  return String(s).replace(/[&<>"]/g, c => ({ "&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;" }[c]));
}

function hlNum(s, color) {
  return esc(s).replace(
    /((?:\$|￥)?\d[\d,.]*\s*(?:美元|块钱|元|倍|万|个|月|天|%|x|×)?)/g,
    `<b style="color:${color}">$1</b>`
  );
}

// ── 公共 shell（含动画 CSS）──────────────────────────────────────────────

function shell(inner, canvas, theme, slideIn = true, extraCss = "") {
  const W = canvas.width, H = canvas.height;
  return `<!doctype html><html><head><meta charset="utf-8"><style>
  *{margin:0;padding:0;box-sizing:border-box}
  html,body{width:${W}px;height:${H}px;overflow:hidden;-webkit-font-smoothing:antialiased}
  body{font-family:${theme.font};color:${theme.fg};background:${theme.gradient}}
  .stage{position:relative;width:100%;height:100%;display:flex;flex-direction:column}

  /* 格子纹理 */
  .grain{position:absolute;inset:0;opacity:.28;pointer-events:none;
    background-image:linear-gradient(${theme.line} 1px,transparent 1px),
                     linear-gradient(90deg,${theme.line} 1px,transparent 1px);
    background-size:80px 80px}

  /* 角标 */
  .brand{position:absolute;left:${Math.round(W*.074)}px;bottom:${Math.round(H*.035)}px;
    color:${theme.dim};font-size:${Math.round(W*.026)}px;letter-spacing:.06em;z-index:3}

  /* 小标签 */
  .kicker{display:inline-flex;align-items:center;gap:.5em;
    color:${theme.accent2};font-size:${Math.round(W*.03)}px;
    letter-spacing:.14em;font-weight:700}
  .kicker::before{content:"";width:${Math.round(W*.05)}px;height:3px;
    background:${theme.accent2};border-radius:2px}

  /* 彩条 */
  .bar{height:6px;border-radius:3px;
    background:linear-gradient(90deg,${theme.accent},${theme.accent2})}

  /* 入场动画 */
  @keyframes slideUp {
    from{opacity:0;transform:translateY(32px)}
    to{opacity:1;transform:none}
  }
  @keyframes fadeIn {
    from{opacity:0}
    to{opacity:1}
  }
  .anim-slide{animation:slideUp 0.45s cubic-bezier(.22,1,.36,1) both}
  .anim-fade {animation:fadeIn  0.35s ease both}

  ${extraCss}
  </style></head>
  <body><div class="stage">
    <div class="grain"></div>
    ${inner}
  </div>
  <script>
  // 预暂停所有动画，等外部 seek 控制
  document.addEventListener("DOMContentLoaded", () => {
    document.getAnimations().forEach(a => { a.pause(); a.currentTime = 0; });
  });
  </script>
  </body></html>`;
}

// ── 分镜 HTML 模板 ────────────────────────────────────────────────────────

export function coverHtml({ title, subtitle, brand }, canvas, theme) {
  const W = canvas.width, H = canvas.height;
  const pad = Math.round(W * .074);
  const tSize = Math.round(W * (title.length > 18 ? .082 : .104));
  return shell(`
  <div style="flex:1;display:flex;flex-direction:column;justify-content:center;padding:${pad}px">
    <div class="kicker anim-fade" style="animation-delay:0s">${esc(brand || "口播")}</div>
    <h1 class="anim-slide" style="margin-top:.5em;font-size:${tSize}px;line-height:1.22;animation-delay:.08s">
      ${hlNum(title, theme.accent)}
    </h1>
    ${subtitle ? `<p class="anim-fade" style="margin-top:.8em;color:${theme.dim};font-size:${Math.round(W*.038)}px;line-height:1.6;animation-delay:.2s">${hlNum(subtitle, theme.accent2)}</p>` : ""}
    <div class="bar anim-slide" style="margin-top:${Math.round(H*.03)}px;width:${Math.round(W*.22)}px;animation-delay:.3s"></div>
  </div>`, canvas, theme);
}

export function segmentHtml({ heading, bullets, index, total, brand, activeBullet = -1 }, canvas, theme) {
  const W = canvas.width, H = canvas.height;
  const pad = Math.round(W * .074);
  const hSize = Math.round(W * (heading.length > 14 ? .058 : .07));
  const bSize = Math.round(W * .037);
  const items = (bullets || []).slice(0, 6).map((b, i) => {
    const on = i === activeBullet;
    return `<li class="anim-slide" style="
      display:flex;gap:.7em;align-items:flex-start;
      font-size:${bSize}px;line-height:1.5;
      padding:${Math.round(bSize*.5)}px ${Math.round(bSize*.6)}px;
      border-radius:${Math.round(bSize*.34)}px;
      background:${on ? "rgba(79,140,255,0.14)" : "transparent"};
      border:1px solid ${on ? "rgba(79,140,255,0.45)" : "transparent"};
      color:${on ? theme.fg : theme.dim};
      animation-delay:${(.12 + i * .07).toFixed(2)}s">
      <span style="flex:0 0 auto;width:.62em;height:.62em;margin-top:.45em;border-radius:50%;
        background:${on ? theme.accent : theme.line}"></span>
      <span>${hlNum(b, on ? theme.accent2 : theme.dim)}</span>
    </li>`;
  }).join("");
  return shell(`
  <div style="flex:1;display:flex;flex-direction:column;justify-content:center;padding:${pad}px">
    <div class="kicker anim-fade" style="animation-delay:0s">
      ${esc(String(index).padStart(2,"0"))} / ${esc(String(total).padStart(2,"0"))}
    </div>
    <h2 class="anim-slide" style="margin-top:.55em;font-size:${hSize}px;line-height:1.25;animation-delay:.06s">
      ${hlNum(heading, theme.accent)}
    </h2>
    <ul style="margin-top:${Math.round(H*.022)}px;list-style:none;display:flex;flex-direction:column;gap:${Math.round(bSize*.28)}px">
      ${items}
    </ul>
  </div>
  <div class="brand">${esc(brand || "")}</div>`, canvas, theme);
}

export function outroHtml({ lines, brand }, canvas, theme) {
  const W = canvas.width, H = canvas.height;
  const pad = Math.round(W * .074);
  const size = Math.round(W * .052);
  return shell(`
  <div style="flex:1;display:flex;flex-direction:column;justify-content:center;align-items:center;padding:${pad}px;text-align:center">
    ${(lines || []).map((l, i) =>
      `<p class="anim-slide" style="font-size:${i===0?size*1.25:size}px;line-height:1.5;margin-top:${i?".7em":"0"};color:${i===0?theme.fg:theme.dim};animation-delay:${(i*.1).toFixed(2)}s">
        ${hlNum(l, theme.accent2)}</p>`
    ).join("")}
    <div class="bar anim-slide" style="margin-top:${Math.round(H*.035)}px;width:${Math.round(W*.18)}px;animation-delay:.3s"></div>
  </div>
  <div class="brand" style="left:0;right:0;text-align:center">${esc(brand || "")}</div>`, canvas, theme);
}

// ── 确定性帧渲染（Web Animations API + rAF flush）────────────────────────

/**
 * 渲染一个 scene 的若干帧。
 * 利用 Web Animations API + 双 rAF 刷新保证每帧确定性（HyperFrames 验证方案）。
 *
 * @param {object} opts
 *   html       HTML 字符串
 *   durationMs 场景总时长（ms），用于计算关键帧
 *   fps        帧率（用于分帧，不超过 10fps 减少截图数量）
 *   outDir     输出目录
 *   index      场景索引（文件命名用）
 *   canvas     {width,height}
 *   page       已打开的 puppeteer 页面
 */
async function renderSceneFrames({ html, durationMs, fps, outDir, index, canvas, page }) {
  await page.setContent(html, { waitUntil: "load" });
  await page.evaluate(() => document.fonts.ready);

  // 暂停所有动画
  await page.evaluate(() => {
    document.getAnimations().forEach(a => { a.pause(); a.currentTime = 0; });
  });

  const frameCount = Math.max(1, Math.round(durationMs / 1000 * fps));
  const frames = [];

  for (let fi = 0; fi < frameCount; fi++) {
    const timeMs = (fi / Math.max(frameCount - 1, 1)) * durationMs;
    // seek 所有动画
    await page.evaluate((t) => {
      document.getAnimations().forEach(a => { a.currentTime = t; });
    }, timeMs);
    // 双 rAF flush，确保合成器完成
    await page.evaluate(() => new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r))));

    const stem = String(index + 1).padStart(3, "0");
    const file = path.join(outDir, `${stem}-f${String(fi).padStart(4, "0")}.jpg`);
    await page.screenshot({ path: file, type: "jpeg", quality: 88 });
    frames.push({ file, timeMs, frameIndex: fi });
  }
  return frames;
}

/**
 * 静态单帧渲染（向后兼容）
 */
export async function renderPages(pages, { canvas, outDir, onProgress = () => {} }) {
  fs.mkdirSync(outDir, { recursive: true });
  const browser = await puppeteer.launch({
    executablePath: findChrome(),
    headless: "shell",
    args: ["--no-sandbox","--disable-dev-shm-usage","--font-render-hinting=none"],
  });
  try {
    const page = await browser.newPage();
    await page.setViewport({ width: canvas.width, height: canvas.height, deviceScaleFactor: 1 });
    const out = [];
    for (let i = 0; i < pages.length; i++) {
      await page.setContent(pages[i].html, { waitUntil: "load" });
      await page.evaluate(() => document.fonts.ready);
      // 把所有动画 seek 到 70% 处作为"稳定态"截图
      await page.evaluate(() => {
        document.getAnimations().forEach(a => {
          const dur = a.effect?.getComputedTiming().duration;
          if (typeof dur === "number" && dur > 0) a.currentTime = dur * 0.7;
        });
      });
      await page.evaluate(() => new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r))));
      const file = path.join(outDir, `${String(i + 1).padStart(3, "0")}.png`);
      await page.screenshot({ path: file, type: "png" });
      out.push({ ...pages[i], png: file });
      onProgress({ index: i, total: pages.length });
    }
    return out;
  } finally {
    await browser.close();
  }
}

/**
 * 动画多帧渲染
 * 每个 scene 根据时长渲染 N 帧，返回 {png, png序列, durationMs}
 * fps 建议 10（减少截图量，ffmpeg concat 会补帧）
 */
export async function renderAnimatedScenes(scenes, { canvas, outDir, animFps = 10, onProgress = () => {} }) {
  fs.mkdirSync(outDir, { recursive: true });
  const browser = await puppeteer.launch({
    executablePath: findChrome(),
    headless: "shell",
    args: ["--no-sandbox","--disable-dev-shm-usage","--font-render-hinting=none"],
  });
  try {
    const page = await browser.newPage();
    await page.setViewport({ width: canvas.width, height: canvas.height, deviceScaleFactor: 1 });
    const results = [];
    for (let i = 0; i < scenes.length; i++) {
      const scene = scenes[i];
      const durationMs = (scene.durationSec ?? 3) * 1000;
      const frames = await renderSceneFrames({
        html: scene.html,
        durationMs,
        fps: animFps,
        outDir,
        index: i,
        canvas,
        page,
      });
      // 稳定帧（中间帧）用作 concat 缩略图
      const midFrame = frames[Math.floor(frames.length / 2)];
      results.push({ ...scene, png: midFrame.file, frames, durationMs });
      onProgress({ index: i, total: scenes.length });
    }
    return results;
  } finally {
    await browser.close();
  }
}
