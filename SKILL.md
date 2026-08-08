---
name: oral-video
description: 把口播稿（markdown）做成可直接发布的社交媒体视频：AI 配音 + 逐字卡拉OK字幕 + 动画分镜画面 + 响度归一化 + BGM 闪避混音。支持竖屏9:16/方形1:1/横屏16:9，三套视觉主题（dark/light/neon）。当用户说「做视频」「配音」「加字幕」「发抖音/视频号/小红书/B站」时调用。
---

# oral-video skill v2

## 一句话

写稿 → 一条命令 → 带配音+卡拉OK字幕的 MP4。

## 快速开始

```bash
cd ~/.claude/skills/oral-video
npm install                # 仅首次

# 先看结构（不联网）
node make-video.mjs 你的稿子.md --dry-run

# 出片（卡拉OK字幕 + 语音增强）
node make-video.mjs 你的稿子.md --karaoke --enhance-audio
```

## 完整选项

```
--preset     vertical|square|landscape   画布，默认 vertical (1080×1920)
--theme      dark|light|neon             主题，默认 dark
--voice      yunxi|yunjian|yunyang|xiaoxiao|xiaoyi|yunxi_en
--rate       +8%                         语速
--brand      "你的账号名"                右下角角标，默认空
--outro      "第一行|第二行"             结尾页文案，默认空
--out        输出目录
--max-chars  16                          字幕最大字数
--karaoke                                逐字高亮卡拉OK字幕（默认 off，需联网）
--accent     #FFD60A                     卡拉OK高亮色
--animate                                开启入场动画（慢一点）
--enhance-audio                          EQ + 压缩 + 响度归一化（-14 LUFS）
--bgm        bgm.mp3                     混入背景音乐
--bgm-gain-db -14                        BGM 音量
--dry-run                                只看分镜，不合成
--keep-work                              保留中间文件
```

## 输出

```
video-out/
  <稿件名>-vertical-dark-kk.mp4   成片 (H.264, AAC 192k, faststart)
  封面.png                          首帧截图
  字幕.srt                          平台二次上传字幕
  配音.mp3                          纯配音，可做播客
```

## 口播稿格式

```markdown
# 视频标题

副标题（可选，出现在封面）

## 开场钩子

口播正文，自动断句上字幕。

- 要点一（同时上画面和进口播）
- 要点二

> 拍摄备注，不读不上屏
```

## 架构

```
make-video.mjs      主入口 (5 阶段流水线)
lib/script.mjs      口播稿解析 + 中文智能断句（token感知，禁断词）
lib/tts.mjs         Edge TTS 逐行合成 + WordBoundary 时间戳
lib/render.mjs      Chrome 渲染分镜 + 三主题 + 入场动画
lib/subtitle.mjs    卡拉OK字幕（\kf扫描 + \t弹出）+ SRT
lib/audio.mjs       语音增强 + loudnorm + BGM 闪避混音
lib/video.mjs       时间轴对齐 + ffmpeg 编码
lib/ffmpeg.mjs      ffmpeg 定位 + WAV 精确测长
```

## 已知坑（全部已修，改代码时别踩回去）

1. **msedge-tts `toFile()` 有 bug** → 用 `toStream()`
2. **metadataStream 永不结束** → 只 await audioStream.end，再 setTimeout 400ms 排空 meta
3. **metadata 每个 chunk 是完整 JSON 对象，不是 JSONL** → 按 chunk 逐个 JSON.parse
4. **本机 ffmpeg 2018 构建，`-shortest` 对 concat 图片序列不可靠** → 用 `-t` 钉死
5. **片头留白要并入第一张画面** → 否则视频轨比音频轨短
6. **libass 在 Windows 绝对路径下静默失败** → 把 ASS 复制到 workDir，用相对名，`spawn cwd=workDir`
7. **fps 滤镜必须放在 subtitles 之前** → concat 图片源 pts 冻结，subtitle fad alpha=0
8. **中文断句不能按字数硬切** → tokenize + NO_BREAK_AFTER/BEFORE 规则

## 依赖

首次使用先 `npm install`（`node_modules/` 不入库）。

- `@ffmpeg-installer/ffmpeg`  — 自带 ffmpeg，含 libx264 / libass / loudnorm
- `msedge-tts`               — Edge TTS，免费，无需 API key
- `puppeteer-core`           — headless Chrome 截图，用系统已装的 Chrome/Edge

## 环境要求

- Node 20+
- Chrome 或 Edge（脚本自动查找；找不到设 `CHROME_PATH`）
- 联网：只有 Edge TTS 配音 + WordBoundary 需要
