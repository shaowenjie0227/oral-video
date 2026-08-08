// lib/subtitle.mjs v3 — 基于 karaoke-researcher 实测验证的精确实现
//
// 双层卡拉OK方案（全部在 N-92722 libass 验证，tag support 100%）：
//
//   Layer 0 (Base style)：整句 \kf 扫描
//     - SecondaryColour = 蓝灰（未说）
//     - PrimaryColour   = 白色（已扫过）
//     - 字面上从左向右画出"已说"颜色
//
//   Layer 1 (Pop style)：每词独立 Dialogue
//     - \1c = 高亮色（当前词）
//     - \fscx120\fscy120 + \t(0,150,\fscx100\fscy100) = 弹出收缩动画
//     - \t() 单位 ms，从事件自身开始计
//
// 关键坑（researcher 验证）：
//   - \1c 是正确的内联颜色 tag，\c 是 \1c 的别名，两者均可用
//   - \t(t1,t2,tags) 单位是 ms，相对事件起始
//   - 运行 ffmpeg 时必须 cwd=assDir，用裸文件名（绝对路径静默失败）
//   - concat 源必须先 fps=fps=30 再 subtitles=file.ass（否则 PTS 冻结）
//   - WrapStyle 0 适合每词单独 Dialogue，WrapStyle 2 适合多词长句

// ── 时间格式化 ────────────────────────────────────────────────────────────

function toAssTime(sec) {
  if (sec < 0) sec = 0;
  const cs = Math.round(sec * 100);
  const h  = Math.floor(cs / 360000);
  const m  = Math.floor((cs % 360000) / 6000);
  const s  = Math.floor((cs % 6000) / 100);
  const c  = cs % 100;
  return `${h}:${String(m).padStart(2,"0")}:${String(s).padStart(2,"0")}.${String(c).padStart(2,"0")}`;
}

function toSrtTime(sec) {
  if (sec < 0) sec = 0;
  const ms = Math.round(sec * 1000);
  const h  = Math.floor(ms / 3600000);
  const m  = Math.floor((ms % 3600000) / 60000);
  const s  = Math.floor((ms % 60000) / 1000);
  const t  = ms % 1000;
  return `${String(h).padStart(2,"0")}:${String(m).padStart(2,"0")}:${String(s).padStart(2,"0")},${String(t).padStart(3,"0")}`;
}

function assEsc(s) {
  return String(s).replace(/\\/g,"\\\\").replace(/\{/g,"\\{").replace(/\}/g,"\\}").trim();
}

/** hex #RRGGBB → ASS &H00BBGGRR（Alpha=00 = 不透明） */
function hexToAss(hex) {
  const h = hex.replace("#","");
  return `&H00${h.slice(4,6)}${h.slice(2,4)}${h.slice(0,2)}`;
}

// ── ASS 生成 ──────────────────────────────────────────────────────────────

/**
 * 构建卡拉OK字幕 ASS。
 *
 * @param {Array<{text,startMs,endMs,words?}>} lines
 *   words: [{text,startMs,durMs}] — 逐词时间（ms，绝对，从整个音频起始）
 * @param {{width,height}} canvas
 * @param {object} opts
 */
export function buildKaraokeAss(lines, canvas, opts = {}) {
  const {
    accentHex  = "#FFD60A",   // 当前词高亮色（亮黄）
    dimHex     = "#5566AA",   // 未说颜色（蓝灰）
    baseHex    = "#FFFFFF",   // 已说颜色（白）
    fontName   = "Microsoft YaHei",
    fontSize   = Math.round(canvas.width * 0.052),
    marginV    = Math.round(canvas.height * (canvas.height > canvas.width ? 0.13 : 0.08)),
    marginH    = Math.round(canvas.width * 0.06),
    outlineColor = "&HC8000000",
    backColor    = "&HA0000000",
    bold         = 1,
    outline      = Math.max(2, Math.round(canvas.width * 0.004)),
    popScale     = 120,
    popDurMs     = 150,
  } = opts;

  const accent = hexToAss(accentHex);
  const dim    = hexToAss(dimHex);
  const base   = hexToAss(baseHex);

  // Base style：PrimaryColour=白（已扫），SecondaryColour=灰（未扫）
  // Pop  style：PrimaryColour=高亮色（当前词），SecondaryColour=灰
  const header = `[Script Info]
ScriptType: v4.00+
PlayResX: ${canvas.width}
PlayResY: ${canvas.height}
WrapStyle: 2
ScaledBorderAndShadow: yes
YCbCr Matrix: TV.709

[V4+ Styles]
Format: Name, Fontname, Fontsize, PrimaryColour, SecondaryColour, OutlineColour, BackColour, Bold, Italic, Underline, StrikeOut, ScaleX, ScaleY, Spacing, Angle, BorderStyle, Outline, Shadow, Alignment, MarginL, MarginR, MarginV, Encoding
Style: Base,${fontName},${fontSize},${base},${dim},${outlineColor},${backColor},${bold},0,0,0,100,100,0,0,1,${outline},0,2,${marginH},${marginH},${marginV},1
Style: Pop,${fontName},${fontSize},${accent},${dim},${outlineColor},${backColor},${bold},0,0,0,100,100,0,0,1,${outline},0,2,${marginH},${marginH},${marginV},1

[Events]
Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text
`;

  const events = [];

  for (const line of lines) {
    const { text, startMs, endMs, words } = line;
    const lineStart = startMs / 1000;
    const lineEnd   = endMs / 1000;

    if (!words || words.length === 0) {
      // 无逐词数据：整句淡入
      events.push(
        `Dialogue: 0,${toAssTime(lineStart)},${toAssTime(lineEnd)},Base,,0,0,0,,{\\fad(120,80)}${assEsc(text)}`
      );
      continue;
    }

    // ── Layer 0：\kf 扫描（灰→白）──────────────────────────────────────
    // \kf 单位：厘秒（centiseconds）
    // 每个 tag 指定"本词占用多少厘秒"，到时自动切换颜色
    let kfBody = `{\\fad(60,40)}`;
    let cursorMs = startMs;

    for (let wi = 0; wi < words.length; wi++) {
      const w = words[wi];
      // 词前的静音 gap 要填充，否则时间轴错位
      const gapMs = Math.max(0, w.startMs - cursorMs);
      if (gapMs > 0) {
        const gapCs = Math.max(1, Math.round(gapMs / 10));
        // 空格占位符（不可见但维持计时）
        kfBody += `{\\kf${gapCs}} `;
      }
      const durCs = Math.max(1, Math.round(w.durMs / 10));
      kfBody += `{\\kf${durCs}}${assEsc(w.text)}`;
      cursorMs = w.startMs + w.durMs;
    }

    events.push(
      `Dialogue: 0,${toAssTime(lineStart)},${toAssTime(lineEnd)},Base,,0,0,0,,${kfBody}`
    );

    // ── Layer 1：每词弹出（高亮色 + scale pop）──────────────────────────
    // 关键：\1c 覆盖颜色，\fscx/\fscy 设初始尺寸，\t(0,ms,...) 做动画
    // 每词 Dialogue 仅在该词播放期间显示，时间窗口不重叠
    for (let wi = 0; wi < words.length; wi++) {
      const w = words[wi];
      const wStart = w.startMs / 1000;
      const nextWordStart = wi + 1 < words.length
        ? words[wi + 1].startMs / 1000
        : lineEnd;
      const wEnd = Math.min(nextWordStart, lineEnd);

      // \1c = 高亮色，\fscx/\fscy 从 popScale% 缩到 100%（弹出收缩）
      const popTag = `{\\1c${accent}\\fscx${popScale}\\fscy${popScale}\\t(0,${popDurMs},\\fscx100\\fscy100)}`;
      events.push(
        `Dialogue: 1,${toAssTime(wStart)},${toAssTime(wEnd)},Pop,,0,0,0,,${popTag}${assEsc(w.text)}`
      );
    }
  }

  return header + events.join("\n") + "\n";
}

/**
 * 纯时间线字幕（无逐词数据），向后兼容
 */
export function buildAss(cues, canvas, opts = {}) {
  const lines = cues.map(c => ({
    text:    c.text,
    startMs: Math.round(c.start * 1000),
    endMs:   Math.round(c.end * 1000),
    words:   null,
  }));
  return buildKaraokeAss(lines, canvas, opts);
}

export function buildSrt(cues) {
  return (
    cues.map((c, i) =>
      `${i + 1}\n${toSrtTime(c.start)} --> ${toSrtTime(c.end)}\n${String(c.text).trim()}`
    ).join("\n\n") + "\n"
  );
}
