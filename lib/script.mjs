// 口播稿 markdown -> 结构化分镜脚本
//
// 认的写作格式（宽松，缺项都有兜底）：
//   # 视频标题
//   ## 段落标题        -> 一个分镜（一张画面）
//   正文段落            -> 口播内容
//   - 要点              -> 画面上的要点列表
//   > 备注              -> 忽略（拍摄提示，不进入口播）

import fs from "node:fs";

/** 句末标点 -> 句间停顿毫秒。逐行合成会丢掉标点自带的停顿，这里补回来。 */
const PAUSE_MS = {
  "。": 300,
  "！": 320,
  "？": 320,
  "…": 360,
  "，": 130,
  "、": 110,
  "；": 200,
  "：": 180,
  default: 160,
};

export function pauseAfter(text) {
  const last = text.trim().slice(-1);
  return (PAUSE_MS[last] ?? PAUSE_MS.default) / 1000;
}

/** 朗读用文本清洗：去掉 markdown 标记和不该读出来的符号 */
export function cleanForSpeech(s) {
  return s
    .replace(/`([^`]*)`/g, "$1")
    .replace(/\*\*([^*]*)\*\*/g, "$1")
    .replace(/\*([^*]*)\*/g, "$1")
    .replace(/\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/[「」『』]/g, "")
    .replace(/[—–]{1,}/g, "，")
    .replace(/\s+/g, " ")
    .trim();
}

/** 画面文本清洗：保留可读性，去掉 markdown 语法符号 */
export function cleanForScreen(s) {
  return s
    .replace(/`([^`]*)`/g, "$1")
    .replace(/\*\*([^*]*)\*\*/g, "$1")
    .replace(/\*([^*]*)\*/g, "$1")
    .replace(/\[([^\]]*)\]\([^)]*\)/g, "$1")
    .trim();
}

const BREAKABLE = "。！？…；";
const SOFT_BREAK = "，、：,";

/**
 * 把字符串切成「不可分割 token」序列。
 * 连续的 ASCII 字母/数字/货币符号算一个 token（ChatGPT、$150、0.2、20%），
 * 中文按单字算一个 token。这样后续按长度打包时不会切断英文和数字。
 */
function tokenize(s) {
  const tokens = [];
  let buf = "";
  const isAsciiWord = (ch) => /[0-9A-Za-z$￥%.,:+\-/×x]/.test(ch);
  for (const ch of s) {
    if (isAsciiWord(ch)) {
      buf += ch;
      continue;
    }
    if (buf) {
      tokens.push(buf);
      buf = "";
    }
    tokens.push(ch);
  }
  if (buf) tokens.push(buf);
  return tokens;
}

/** 不该出现在行尾的字（数词、指示词后面还要跟量词） */
const NO_BREAK_AFTER = new Set(
  "第每这那某各两半几一二三四五六七八九十".split("")
);
/** 不该出现在行首的字（量词、语气助词、收尾标点） */
const NO_BREAK_BEFORE = new Set(
  "的了着过们吗呢吧啊呀嘛个月天块元倍次年周号种件张位条款分秒点毛角美人民，。！？、；：）】」』".split("")
);

function legalBreak(keep, nextTok) {
  const last = keep.trim().slice(-1);
  const first = String(nextTok ?? "").trim().slice(0, 1);
  if (last && NO_BREAK_AFTER.has(last)) return false;
  if (first && NO_BREAK_BEFORE.has(first)) return false;
  return true;
}

/**
 * 按 maxChars 打包 token。
 * 贪心填到上限后，如果切点不合法（切在数词和量词之间、把助词甩到行首），
 * 就往回退最多 3 个 token 找合法切点。超长的单个 token 独占一行，宁可略超也不切断。
 */
function chunkByToken(s, maxChars, { minChars = 4 } = {}) {
  const tokens = tokenize(s);
  const chunks = [];
  let buf = [];
  const text = () => buf.join("");

  for (const tk of tokens) {
    if (buf.length === 0 && tk === " ") continue; // 空格不该在行首

    if (text().length + tk.length > maxChars && text().trim()) {
      let cut = buf.length;
      for (let back = 0; back < 4 && buf.length - back > 0; back++) {
        const keep = buf.slice(0, buf.length - back).join("");
        const nextTok = back === 0 ? tk : buf[buf.length - back];
        if (keep.trim().length >= minChars && legalBreak(keep, nextTok)) {
          cut = buf.length - back;
          break;
        }
      }
      chunks.push(buf.slice(0, cut).join("").trim());
      buf = buf.slice(cut);
      if (!(buf.length === 0 && tk === " ")) buf.push(tk);
      continue;
    }
    buf.push(tk);
  }
  if (text().trim()) chunks.push(text().trim());
  return chunks;
}

/** 中文与英文/数字相邻时补一个空格（盘古之白），避免合并时把原稿的空格吃掉 */
function smartJoin(a, b) {
  const l = a.slice(-1);
  const r = b.slice(0, 1);
  const ascii = (c) => /[0-9A-Za-z]/.test(c);
  const cjk = (c) => /[一-鿿]/.test(c);
  if ((ascii(l) && cjk(r)) || (cjk(l) && ascii(r))) return `${a} ${b}`;
  return a + b;
}

/**
 * 把一段中文切成适合上屏的短句。
 * 先按硬标点切句，过长的再按软标点切，仍过长则按字数硬切。
 */
export function splitForSubtitle(paragraph, { maxChars = 16, minChars = 4 } = {}) {
  const text = cleanForSpeech(paragraph);
  if (!text) return [];

  // 1) 硬标点断句（保留标点）
  const hard = [];
  let buf = "";
  for (const ch of text) {
    buf += ch;
    if (BREAKABLE.includes(ch)) {
      hard.push(buf.trim());
      buf = "";
    }
  }
  if (buf.trim()) hard.push(buf.trim());

  // 2) 过长的句子按软标点继续切
  const mid = [];
  for (const sentence of hard) {
    if (sentence.length <= maxChars) {
      mid.push(sentence);
      continue;
    }
    let acc = "";
    for (const ch of sentence) {
      acc += ch;
      if (SOFT_BREAK.includes(ch) && acc.length >= minChars) {
        mid.push(acc.trim());
        acc = "";
      }
    }
    if (acc.trim()) mid.push(acc.trim());
  }

  // 3) 仍然过长的按 token 切，不切断英文单词和数字
  //    直接按字数硬切会切出「买 ChatGPT」/「Plus？」「150 块一」/「个月」这种断点，
  //    所以先把连续的 ASCII 串（单词、数字、$150、0.2、20%）视为不可分割整体。
  const out = [];
  for (const piece of mid) {
    if (piece.length <= maxChars) {
      out.push(piece);
      continue;
    }
    for (const chunk of chunkByToken(piece, maxChars, { minChars })) out.push(chunk);
  }

  // 4) 合并过短的尾巴，避免出现一两个字的字幕闪一下
  //    用 smartJoin 合并，防止把中英之间的空格吃掉（"30 美元" -> "30美元"）
  const merged = [];
  for (const piece of out) {
    const prev = merged[merged.length - 1];
    if (prev && piece.length < minChars && prev.length + piece.length <= maxChars + 4) {
      merged[merged.length - 1] = smartJoin(prev, piece);
    } else {
      merged.push(piece);
    }
  }
  return merged.filter(Boolean);
}

/** 解析口播稿 markdown */
export function parseScript(mdText, opts = {}) {
  const { maxChars = 16 } = opts;
  const lines = mdText.split(/\r?\n/);

  let title = "";
  let subtitle = "";
  const segments = [];
  let cur = null;
  let inFence = false;

  const pushSegment = () => {
    if (cur && (cur.narration.length || cur.bullets.length)) segments.push(cur);
  };
  const newSegment = (heading) => ({ heading, narration: [], bullets: [] });

  for (const raw of lines) {
    const line = raw.trim();

    if (/^```/.test(line)) {
      inFence = !inFence;
      continue;
    }
    if (inFence) continue;
    if (!line) continue;
    if (/^[-*_]{3,}$/.test(line)) continue; // 分隔线
    if (/^>/.test(line)) continue;          // 拍摄备注，不读

    // 标题
    const h1 = line.match(/^#\s+(.*)$/);
    if (h1) {
      if (!title) title = cleanForScreen(h1[1]);
      else {
        pushSegment();
        cur = newSegment(cleanForScreen(h1[1]));
      }
      continue;
    }
    const h = line.match(/^#{2,6}\s+(.*)$/);
    if (h) {
      pushSegment();
      cur = newSegment(cleanForScreen(h[1]));
      continue;
    }

    // 表格行整体跳过（表格不适合口播，需要转成要点）
    if (/^\|/.test(line)) continue;

    // 要点
    const bullet = line.match(/^(?:[-*+]|\d+[.)])\s+(.*)$/);
    if (bullet) {
      if (!cur) cur = newSegment("");
      const t = cleanForScreen(bullet[1]);
      if (t) {
        cur.bullets.push(t);
        cur.narration.push(t); // 要点同时进入口播，顺序与画面一致
      }
      continue;
    }

    // 正文段落
    if (!cur) {
      // 标题后、第一个小节前的段落当副标题
      if (title && !subtitle && segments.length === 0) {
        subtitle = cleanForScreen(line);
        continue;
      }
      cur = newSegment("");
    }
    cur.narration.push(cleanForScreen(line));
  }
  pushSegment();

  // 展开为口播行，并挂上分镜索引
  const speechLines = [];
  segments.forEach((seg, si) => {
    seg.lineRange = [speechLines.length, speechLines.length];
    for (const para of seg.narration) {
      for (const piece of splitForSubtitle(para, { maxChars })) {
        speechLines.push({ text: piece, segment: si });
      }
    }
    seg.lineRange[1] = speechLines.length; // 左闭右开
  });

  // 注意：不能在这里过滤 speechLines，lineRange 记录的是下标区间，
  // 过滤会让分镜引用的下标整体错位。splitForSubtitle 已保证不产出空串。
  return {
    title: title || "未命名视频",
    subtitle,
    segments,
    lines: speechLines,
  };
}

export function parseScriptFile(file, opts) {
  return parseScript(fs.readFileSync(file, "utf8"), opts);
}
