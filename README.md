<div align="center">

<img src=".github/assets/hero-banner.svg" alt="K-ON-BOT — 放課後ティータイム Telegram AI 伙伴" width="100%" />

<br />

![TypeScript](https://img.shields.io/badge/TypeScript-7_ESM-1a62bf?style=flat-square&logo=typescript&logoColor=white)
![Node.js](https://img.shields.io/badge/Node.js-26-17723f?style=flat-square&logo=nodedotjs&logoColor=white)
![grammY](https://img.shields.io/badge/grammY-Bot_API_10.4-5aa2f5?style=flat-square&logo=telegram&logoColor=white)
![SQLite WAL](https://img.shields.io/badge/SQLite-WAL_+_Blob_Store-3a2a12?style=flat-square&logo=sqlite&logoColor=f2b35a)
![Mini App v2](https://img.shields.io/badge/Mini_App-v2_React_19-7136b8?style=flat-square&logo=react&logoColor=white)

<p>
  <a href="#为什么它有灵性">灵性在哪</a> ·
  <a href="#近期真实场景切片">真实场景</a> ·
  <a href="#原生卡片展示">原生卡片</a> ·
  <a href="#能力版图">能力版图</a> ·
  <a href="#系统架构与侧车">系统架构</a> ·
  <a href="#快速启动">快速启动</a>
</p>

</div>

**K-ON-BOT**（`after-school-tea-time-telegram-bot`）不是一问一答式的工具机器人，而是一个真正「住在群里」的 Telegram 多模态 AI 伙伴。它以 **回复树** 理解群聊脉络，能在回复中途实时感知 **消息编辑与插话**，看懂 **动态贴纸与音视频**，按需写出 **可交互 HTML / A2UI 卡片**，还会翻群史自省、把教训记进专属「小本本」。

---

## 为什么它有「灵性」

### 实景一：高语境群史翻旧账 + 开关双关吐槽 + 情绪贴纸连击

<div align="center">
  <img src=".github/assets/live-demo-koff-kon.svg" alt="K-ON-BOT 真实群聊名场面：44分钟精准翻旧账与傲娇顺毛" width="880" />
</div>

### 实景二：回复中途捕获编辑 Diff + 无损吸收群友插话

<div align="center">
  <img src=".github/assets/live-demo-interjection.svg" alt="K-ON-BOT 中途编辑 Diff 感知与插话无损吸收动效演示" width="880" />
</div>

<br />

- **克制且有分寸的群聊存在感**：被动记录白名单群聊的完整回复树、修订与表态，但只在被点名或明确接茬时发言，绝不无故刷屏抢话；连发消息与转发流自动防抖合并，避免割裂刷屏。
- **活在当下的对话节奏**：思考或查资料到一半时，群友改口编辑原消息会生成紧凑 Diff 注入下一轮，半路插话会被无缝并入当前回合（同时提供「单独回复」逃生按钮）；中断的长任务保留内存 Checkpoint，点一下 **「继续」** 即可断点续跑。
- **情绪与表达原生化**：不只会甩长篇纯文本——会按当下语境精准配发情绪贴纸（嫌弃、偷笑、滑跪、破防），按场景克制使用 Emoji 表态、防剧透藏话、行内公式与原生思考折叠块。

---

## 近期真实场景切片

以下均取材自近期线上群聊的真实行为（已做隐私脱敏），体现 Bot 在真实复杂语境下的临场反应与工具链深度：

| 场景类别 | 真实触发与 Bot 的灵性应对 | 背后调用的能力 |
| :--- | :--- | :--- |
| **44 分钟精准翻旧账** | 昵称为 `K-OFF` 的群友故意挑衅「比起你我更喜欢 Claude 小姐」，Bot 立刻翻出 44 分钟前 `22:33` 的原话链接与近期聊过的视频梗，顺势抛出「K-OFF 和 K-ON 才是天生一对开关」的双关吐槽，配怒气贴纸威慑；对方回「吓哭了」后又傲娇顺毛收尾。 | `history` · `notepad` · `fetch_image` · `send_sticker` |
| **中途编辑 + 插话双杀** | 群友将 `#22` 从「漏了」秒改成「好机会」，同时另一位群友在多轮查询中途插话补刀。Bot 在同一条回复里先当场拆穿改口小动作，再无缝接住插话回怼，并配发「鼓脸生气 😤」贴纸。 | `interjection-router` · `edit-diff` · `send_sticker` |
| **现场手搓可玩小游戏** | 被群友喊「和我玩」后，顺着前一句 CSS 自嘲梗，多轮迭代编写并投递可玩的 **「🐱 修好那个没居中的 div · 20s 手速小游戏」** 卡片，自带 Telegram 亮暗主题适配与本地最高分。 | `load_skill(widget-html)` · `workspace` · `send_widget` |
| **听音辨梗 + 抽帧考古滑跪** | 听懂短视频里的自定义趣味音效并精准接梗，但暗光下认错了画面主体；被点破后立刻抽帧放大、检索历史聊天与旧图记录，核对出准确细节后配「低头委屈 🙇」贴纸诚恳滑跪。 | `extract_frames` · `crop_image` · `history` · `notepad` |
| **无字动图秒懂 + 贴脸反杀** | 读懂无文字 WebM 动态贴纸的动作细节并精准吐槽；十几分钟后群友把 Bot 刚画的抽象自画像做成贴纸配 `🙂` 贴脸发射，Bot 瞬间认出自己 5 分钟前的画作原地破防。 | `tgs-converter` · `fetch_image` · 视觉上下文记忆 |
| **识破钓鱼音频 + 硬核辟谣** | 群友发来时长 `00:00`、照搬网传漏洞样本名的搞怪 `.m4a` 音频钓鱼。Bot 先笑着拆穿整活巧思，随即结合联网检索给出 1-click FFmpeg RCE 的准确技术辟谣。 | 跨模态音频听辨 · Google Search Grounding |
| **自主审计黑历史建记忆体系** | 收到「查数据库把常踩坑的记下来」指令后，自主归纳全群梗与翻车史，将「小本本」分层为「常驻置顶防翻车护栏」与「按需检索词典」，后续日常回复持续主动查阅防翻车。 | `history` · `notepad` · 分层持久化记忆 |
| **思考折叠块被截屏后的破壁自嘲** | 群友直接点开 Bot 消息内自带的 **原生思考折叠块**（仅思考超长时才会外链 `/t/<token>`），把 Bot 用英文一本正经做分析的思维链截图甩回群里。Bot 识图后立刻打破第四面墙自嘲卖萌。 | 原生思考折叠块 · `fetch_image` · `send_sticker` |

---

## 原生卡片展示

<div align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset=".github/assets/widget-showcase-dark.png" />
    <source media="(prefers-color-scheme: light)" srcset=".github/assets/widget-showcase-light.png" />
    <img src=".github/assets/widget-showcase-dark.png" alt="K-ON-BOT 原生卡片展示（HTML 交互卡片 / A2UI 数据卡片 / 分层记忆）" width="100%" />
  </picture>
</div>

---

## 能力版图

| 能力维度 | 核心特性与工程亮点 |
| :--- | :--- |
| **💬 回复树与上下文引擎** | 自动沿 Telegram 回复链装配 `#N` 可点击索引与成员花名册；支持 `/chat`（跨楼拼接并回复）、`/add`（仅并入上下文）、`/jb`（回复树作用域临时策略/模型会话）与 `/share` 公开分享页。 |
| **👁️ 全模态感知与大媒体** | 原生理解图片、静/动态贴纸（`.tgs` → `.webm`/PNG）、自定义 Emoji 图集、GIF 转 MP4、音频与视频；支持主动裁剪放大（`crop_image`）与视频抽帧（`extract_frames`）；搭配本地 `telegram-bot-api` 与 GCS 突破 20 MB 至 **2 GB**。 |
| **🛠️ 18 内置工具 · 7 Skills · MCP** | 覆盖群史检索与只读 SQL（`history`）、持久化小本本（`notepad`）、会话虚拟工作区（`workspace`）、定时/周期任务（`schedule_task`）、联网搜图与 Yandex/SauceNAO 反向识图（`find_image`）、生图制贴纸（`generate_image`），交付类工具不消耗搜索超时预算；支持挂载任意 HTTP MCP Server。 |
| **🎴 富文本、卡片与创意工坊** | 原生 Telegram Markdown 实体排版（防剧透、消息内原生思考折叠块、超长思考外链 `/t/`、段落级引用溯源）；支持 **A2UI (`tg-card-v1`)** 与 **HTML Profile 1** 交互卡片及群聊 PNG 降级；内置 `/pic`、`/vid`（ComfyUI + H3 分镜扩写）及云端生图指令。 |
| **🔀 多模型路由与成本透明** | 统一路由 **Gemini / OpenAI / Anthropic / Grok / DeepSeek** 五大平台；严格分离静态系统提示词与动态运行态以最大化上游缓存命中；内置模型目录、价格表与逐回复 Token/费用统计。 |
| **🎛️ Mini App v2 控制面板** | 单版本 React 19 + Hono 面板（Direction-A 亮暗主题 + SSE 实时推送）：提供可视化回复树工作台、**模型真实视角检视器**、15 组工具开关、Visual Studio 创作工坊、Luoxu 归档检索，以及 Owner 运维与费用驾驶舱。 |

---

## 系统架构与侧车

<div align="center">
  <img src=".github/assets/architecture.svg" alt="K-ON-BOT 系统架构与侧车拓扑图" width="100%" />
</div>

<br />

| 服务名称 | Compose Profile | 核心职责与隔离设计 |
| :--- | :--- | :--- |
| `k-on-bot` | 默认启用 | 单进程 Node 26（grammY + Hono + SQLite WAL + 外置 Blob Store），承担 Bot 对话循环、工具调度与 Mini App / SSR 页面服务。 |
| `widget-render` | 默认启用 | 仅挂载 `internal: true` 无外网隔离网络，只读文件系统 + `cap_drop: ALL`；以零依赖 Headless Chromium CDP 将 A2UI / HTML 卡片与分享卡渲染为 Retina PNG。 |
| `tgs-converter` | `tgs` | ARM64 原生媒体侧车（Python `lottie` + `cairosvg` + `ffmpeg`），负责 `.tgs` 动态贴纸转码、GIF 规范化、视频抽帧、局部裁剪与自定义 Emoji 拼接。 |
| `telegram-bot-api` | `bigfile` | 本地 `--local` Bot API 服务，通过共享卷将文件下载上限从 20 MB 提升至 2 GB。 |

---

## 快速启动

### 1. 准备配置

```bash
git clone git@github.com:zilewang7/after-school-tea-time-telegram-bot.git k-on-bot
cd k-on-bot
cp .env.example .env
# 编辑 .env：至少填写 BOT_TOKEN、ALLOWED_CHAT_IDS 与任一模型平台密钥（如 GEMINI_API_KEY / OPENAI_API_KEY）
```

如需自定义群聊人设，在项目根目录创建 `system-prompt.md`（支持 `{{BOT_NAME}}` / `{{BOT_USER_NAME}}` 占位符）。

### 2. 启动服务（Docker Compose）

```bash
# 基础启动（k-on-bot + widget-render 卡片渲染侧车）
docker compose up -d

# 按需启用动态贴纸转码与 2 GB 大文件侧车
COMPOSE_PROFILES=tgs,bigfile docker compose up -d
```

### 3. 本地开发与全量校验

```bash
git config core.hooksPath .githooks   # 启用推送前校验钩子
pnpm install
pnpm check                            # 类型检查 + oxlint + 分层依赖守卫 + CSS 检查
pnpm verify                           # 完整离线测试 + WebApp 构建 + 干净 HEAD 门禁
```

---

<details>
<summary><b>常用指令与内置 Skills 速查</b></summary>

<br />

| 指令 / Skill | 说明 |
| :--- | :--- |
| `/chat` · `/add` | 拼接指定消息范围、最近消息或跨楼 `t.me/` 链接进入上下文（`/chat` 立即回复，`/add` 静默加入或作为插话注入） |
| `/jb [policy:<name>] [model:<id>]` | 开启回复树级临时策略 / 模型覆盖会话（`/jb off` 退出，`/jb list` 查看） |
| `/share` · `/shareone` | 生成对话树或单条回复的公开 SSR 分享页（`/s/<token>`），支持贴回聊天自动展开 |
| `/tasks` | 查看与管理当前聊天的定时提醒与 Agent 唤醒任务 |
| `/pic` · `/vid` · `/picbanana` · `/picgpt` · `/picgrok` | 调用 ComfyUI 本地工作流或云端模型生成图片 / 视频 / 透明贴纸 |
| `/web` | 获取浏览器登录码，在桌面端访问 Mini App v2 控制面板 |
| 内置 `skills/`（7 项） | `widget-html` · `widget-a2ui` · `history-sql` · `notepad-usage` · `workspace-usage` · `scheduler-usage` · `harness-reporting`（按需渐进式加载，不浪费首轮上下文） |

</details>

<details>
<summary><b>环境变量分组说明（详见 <code>.env.example</code>）</b></summary>

<br />

| 分组 | 关键变量 |
| :--- | :--- |
| **Bot 身份与准入** | `BOT_TOKEN`、`BOT_USER_ID`、`BOT_NAME`、`BOT_USER_NAME`、`ALLOWED_CHAT_IDS`、`OWNER_USER_ID` |
| **模型平台与路由** | `DEFAULT_MODEL`、`GEMINI_API_KEY` / `GOOGLE_GENAI_USE_VERTEXAI`、`OPENAI_API_KEY`、`DEEPSEEK_API_KEY`、`COMFY_FORWARD_URL` |
| **工具与外部检索** | `TOOL_CHAT_IDS`、`DISABLED_TOOLS`、`MCP_SERVERS`、`LUOXU_PREVIEW_URL`、`IMAGE_SEARCH_URL`（SearXNG）、`SAUCENAO_API_KEY` |
| **大媒体与侧车** | `COMPOSE_PROFILES`（`tgs,bigfile`）、`TGS_CONVERTER_URL`、`WIDGET_RENDER_URL`、`TG_LOCAL_API_ROOT`、`GCS_BUCKET`、`MEDIA_BLOB_DIR` |
| **面板、卡片与分享** | `WEBAPP_PORT`、`WEBAPP_PUBLIC_URL`、`WIDGET_ALLOW_HTML`、`WIDGET_GROUP_FALLBACK`、`SHARE_ENABLED`、`WEB_LOGIN` |
| **交互与记忆调优** | `MENTION_BATCH_WINDOW_MS`、`INTERJECTION_MEDIA_WAIT_MS`、`WORKSPACE_MAX_*`、`NOTEPAD_MAX_*`、`SCHEDULER_MAX_*` |

</details>

<details>
<summary><b>不可变镜像发布与 5 秒回滚流程</b></summary>

<br />

```bash
pnpm verify                                # 全量校验通过后推送
git push origin master
pnpm deploy:build                          # 基于 git archive 构建不可变 k-on-bot:latest，旧镜像标为 :rollback
pnpm deploy:check                          # 校验 commit 一致性与无在途回复
docker compose up -d --no-build k-on-bot   # 平滑重建（3–5 秒切流）
pnpm deploy:check --wait                   # 轮询 /api/health 确认新版本就绪

# 如需 5 秒回滚：
docker tag k-on-bot:rollback k-on-bot:latest && docker compose up -d --no-build k-on-bot && pnpm deploy:check --wait
```

更多分层架构规范、测试套件与开发约定请参阅 [`AGENTS.md`](./AGENTS.md)。

</details>
