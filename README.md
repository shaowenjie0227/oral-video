# oral-video

把一份 Markdown 口播稿，变成一条可以直接发布的竖屏视频。全本地跑，不需要任何 API Key。

```bash
node make-video.mjs 口播稿.md --karaoke --enhance-audio
```

输出：`MP4` + `封面.png` + `字幕.srt` + `配音.mp3`

---

## 它做了什么

| 环节 | 实现 |
|---|---|
| 分镜画面 | 本地 Chrome 渲染 HTML/CSS，截图成帧 |
| 配音 | 微软 Edge TTS（免费，无需 Key） |
| 逐字字幕 | Edge TTS 的 `WordBoundary` 毫秒级时间戳 → ASS 卡拉OK |
| 音频母带 | ffmpeg：高通 + 压缩 + EQ + 限幅 + EBU R128 响度归一化 |
| BGM | `sidechaincompress` 自动闪避，人声一响 BGM 自动让位 |
| 合片 | libass 烧字幕 + H.264 编码 |

**不需要**：OpenAI / ElevenLabs / 任何云服务账号、Docker、Python、GPU。

---

## 快速开始

### 环境要求

- **Node.js 20+**
- **Chrome 或 Edge**（已安装即可，脚本自动查找；找不到就设 `CHROME_PATH`）
- ffmpeg **不用装**，`@ffmpeg-installer/ffmpeg` 会带一个进来

### 安装

```bash
git clone <这个仓库>
cd oral-video
npm install
```

### 跑一条

```bash
# 先看解析结果，不花时间不联网
node make-video.mjs 你的稿子.md --dry-run

# 正式出片
node make-video.mjs 你的稿子.md --karaoke --enhance-audio
```

第一次跑大概 20 秒出一条 23 秒的短视频。长稿（400 秒左右）大概 10 分钟，瓶颈在逐行 TTS 联网和 H.264 编码。

---

## 稿件格式

普通 Markdown，规则很少：

```markdown
# 视频标题

这一行会变成封面副标题。

## 第一段落标题

这是正文，会自动断句、逐句配音、逐句上字幕。

- 这是要点，同时出现在画面上和口播里
- 第二个要点

> 这行是备注，不读也不上屏

## 第二段落标题

继续写。
```

对应关系：

| Markdown | 变成什么 |
|---|---|
| `# 一级标题` | 视频标题（封面大字） |
| 标题后第一段 | 封面副标题 |
| `## 二级标题` | 一张新分镜，标题显示在画面上 |
| 正文段落 | 口播 + 字幕（自动断句） |
| `- 要点` | 画面上的要点列表 **且** 进入口播 |
| `> 引用` | 拍摄备注，不读不上屏 |
| 表格 / 代码块 | 跳过（不适合口播） |

---

## 参数

```
node make-video.mjs <口播稿.md> [选项]
```

| 参数 | 默认 | 说明 |
|---|---|---|
| `--preset` | `vertical` | `vertical` 9:16 / `square` 1:1 / `landscape` 16:9 |
| `--theme` | `dark` | `dark` / `light` / `neon` |
| `--voice` | `yunxi` | 见下方音色表 |
| `--rate` | `+8%` | 语速，如 `+15%` / `-5%` |
| `--karaoke` | 关 | 逐字高亮字幕（需要联网） |
| `--accent` | `#FFD60A` | 卡拉OK当前词的高亮色 |
| `--enhance-audio` | 关 | 音频母带处理（响度归一化 + EQ + 压缩） |
| `--bgm` | 无 | BGM 文件路径，自动 sidechain 闪避 |
| `--bgm-gain-db` | `-14` | BGM 音量（dB） |
| `--animate` | 关 | 入场动画（帧数多，编码更慢） |
| `--brand` | 空 | 右下角角标，如你的账号名 |
| `--outro` | 空 | 结尾页文案，用 `\|` 分隔多行 |
| `--max-chars` | `16` | 单条字幕最大字数 |
| `--out` | `稿件同级/video-out` | 输出目录 |
| `--dry-run` | — | 只解析打印分镜，不合成 |
| `--keep-work` | — | 保留中间文件（排查问题用） |

### 音色

| key | 声音 | 适合 |
|---|---|---|
| `yunxi` | 云希，男声，年轻 | 默认，科技/知识类口播 |
| `yunjian` | 云健，男声，沉稳 | 严肃话题、解说 |
| `yunyang` | 云扬，男声，播报 | 新闻、快节奏 |
| `xiaoxiao` | 晓晓，女声，亲和 | 生活、种草 |
| `xiaoyi` | 晓伊，女声，活泼 | 轻松、娱乐 |
| `yunxi_en` | Guy，英文男声 | 英文内容 |

也可以直接传完整的 Edge TTS 音色名，比如 `--voice zh-CN-liaoning-XiaobeiNeural`。

---

## 配置文件

不想每次敲一长串参数，在稿件同级目录或仓库根目录放一个 `oral-video.config.json`：

```json
{
  "brand": "你的账号名",
  "outro": "关注我，下期见|评论区聊聊你的看法",
  "theme": "dark"
}
```

命令行参数优先级高于配置文件。参考 `oral-video.config.example.json`。

---

## 音频说明

`--enhance-audio` 的链路（每个环节都在 ffmpeg N-92722 上实测过）：

```
highpass=80Hz          去掉低频隆隆声
  ↓
acompressor 3:1        收紧动态，+3dB 感知响度
  ↓
EQ +3dB @3kHz          人声清晰度，耳机/手机喇叭里能穿透
EQ -2dB @200Hz         减少浑浊
EQ -2dB @7.5kHz        削齿音（这个 ffmpeg 版本没有 deesser，用 EQ 替代）
  ↓
alimiter -1dBFS        砖墙限幅，防削波
  ↓
afade in/out 0.3s      头尾淡入淡出
  ↓
loudnorm -14 LUFS      EBU R128 响度归一化
```

**目标 -14 LUFS / -1.5 dBTP**。这是抖音、B站、视频号、YouTube 的共同安全区——够响，又不会被平台压回去。

实测结果：`-14.09 LUFS / -1.50 dBTP`。

BGM 混音用 `sidechaincompress`，人声一响 BGM 降约 8dB，人声停 400ms 后升回来。BGM 建议比人声低 12~18dB。

---

## 常见问题

**字幕不显示 / 全是黑的**

这个项目已经绕过了两个坑，如果你改了代码可能会撞上：

1. `subtitles=` 滤镜在 Windows 上吃绝对路径会**静默失败**（不报错也不渲染）。解决：把 ASS 复制到工作目录，用相对文件名，ffmpeg 的 cwd 设成那个目录。
2. concat 图片源每张图只产一帧，PTS 卡在起始时刻，`\fad` 看到的 alpha 永远是 0。解决：`-vf` 链里 `fps=fps=30` 必须放在 `subtitles=` **前面**。

**视频比音频长一截**

老版 ffmpeg 的 `-shortest` 对 concat 图片序列判定不可靠（实测 23.6s 音频出了 28.8s 视频）。这里改用 `-t` 显式钉死时长。

**找不到 Chrome**

```bash
# Windows
set CHROME_PATH=C:\path\to\chrome.exe
# Mac / Linux
export CHROME_PATH=/path/to/chrome
```

**逐词数据是 0 词**

Edge TTS 的 metadata 流每个 chunk 本身就是一个完整 JSON，不是 JSONL，别按行切。另外 `metadataStream` 永远不会 `end`，`await` 它会让进程挂死。

**长稿很慢**

逐行 TTS 是串行联网请求，400 秒的稿子约 146 行，光配音就要几分钟。这是当前最大的优化空间（可以并发）。

---

## 已知局限

说实话的部分：

- **动画能力弱**。静态图 + CSS 淡入，比不了 [Remotion](https://www.remotion.dev/) 或 [HyperFrames](https://github.com/heygen-com/hyperframes) 的真正合成引擎。
- **声音是 TTS**。Edge TTS 免费且够用，但和 ElevenLabs、GPT-SoVITS 的声音克隆不在一个层级。
- **没有数字人 / 口型驱动**。
- **视觉是模板化的**。三套主题够用，但不是设计师作品。
- **没有测试覆盖**。稿件格式太奇怪可能直接崩。
- **TTS 串行**。长稿慢。

它擅长的是：**用你本机已有的东西，零成本、零配置、离线（除 TTS）地把文字稿变成能发的视频**。中文口播这个具体场景做了不少针对性打磨——断句不切断英文单词和数字、逐词时间戳对齐、响度符合国内平台。

---

## 致谢

- **[HyperFrames](https://github.com/heygen-com/hyperframes)**（HeyGen，Apache-2.0）——确定性渲染的思路来自读它的源码：用合成时钟而不是墙上时钟驱动动画、`fps` 滤镜的位置、frame capture 的组织方式。**本项目没有复制它的代码**，只借鉴了概念。想要专业级的 HTML→视频能力，直接用它。
- **[Remotion](https://www.remotion.dev/)** —— HyperFrames 自己也标注了从 Remotion 继承的模式（Chrome 启动参数、image2pipe 流式喂 ffmpeg 等）。
- **微软 Edge TTS** —— 免费的高质量中文语音合成。
- **libass / ffmpeg** —— 字幕渲染和编码。

## 许可

MIT。见 [LICENSE](LICENSE)。

生成视频里用到的字体、BGM、素材的版权归各自所有者，请自行确认商用授权。
