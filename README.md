# StreamForge · M3U8 Recorder Studio

> 自托管的 M3U8 / IPTV 录制工作站 —— Fastify API + React 控制台 + Windows 桌面客户端，一套校验契约贯穿全栈。
>
> Self-hosted M3U8 / IPTV recording studio — Fastify API + React console + Windows desktop client, sharing one validation contract end to end.

<p align="center">
  <img alt="license" src="https://img.shields.io/badge/license-MIT-3b82f6" />
  <img alt="node" src="https://img.shields.io/badge/node-%E2%89%A520-339933" />
  <img alt="platforms" src="https://img.shields.io/badge/docker-amd64%20%7C%20arm64-2496ed" />
  <img alt="desktop" src="https://img.shields.io/badge/desktop-Windows%20x64-0078d4" />
</p>

[中文](#中文) · [English](#english)

---

## 中文

### 这是什么

StreamForge 把「下载 m3u8 直播/点播 → 管理任务 → 在线预览 → 下载成品」这套流程，做成一个可以放在 NAS、软路由、VPS 上的自托管服务，再配一个 Windows 桌面客户端直连。

- **服务端**：Fastify 5 + SQLite（WAL）+ N_m3u8DL-RE 引擎，一个 3000 端口同时提供 Web 界面、REST API 与 WebSocket。
- **Web 控制台**：React 19 + Vite 6 + Tailwind 4，深浅两套主题，任务日志可折叠多标签虚拟终端。
- **桌面客户端**：Electron 33 无边框窗口，多服务器档案、DPAPI 加密令牌保险库、录制完成自动拉回本地、一键用 PotPlayer / MPV / VLC 播放。
- **共享契约**：`packages/shared` 里的 Zod schema 是唯一真相来源，服务端校验、前端类型、桌面端 URL 规范化全部对齐，规则不会漂移。

### 核心特性

| 能力 | 说明 |
| --- | --- |
| 多协议录制 | HLS / m3u8 直播与点播、自定义请求头、自定义代理、部分录制、实时合并、限速、重试 |
| 任务调度 | 真实并发控制、磁盘配额、启动时任务对账（reconciler）、断线重连后状态自愈 |
| 实时日志 | 每任务 1000 行环形缓冲，WebSocket 增量推送，ANSI 颜色解析，多任务分屏查看 |
| IPTV 源 | M3U/TXT/Xtream 订阅同步、频道分组、16:9 HLS.js 预览舞台、批量勾选建任务 |
| 文件库 | 两段式配额条、单次性签名下载票据（URL 里绝不放 JWT）、删除与审计 |
| 权限 | JWT + 数据库侧 refresh token 轮换，用户组 / 角色 / 审批 / 存储配额 |
| 安全 | DNS 解析后校验的 SSRF 防护、`path.sep` 沙箱路径校验、CLI 参数白名单、日志脱敏 |
| 桌面端 | 多服务器直连、延迟探测、系统托盘、下载进度、本地播放器唤起（无 shell 拼接） |

IPTV 同步支持可选的 HTTP(S) CONNECT 代理。留空则由服务器直接拉取播放列表；此设置不改变频道预览或录制的网络路径。用户组的「全部订阅源」指管理员管理的全局源，不包含他人的私有源。

### Figma 设计对齐亮点

> 设计稿见 `design/streamforge-studio.fig`（私有）。实现严格按设计变量还原，不是「看起来差不多」。

- **双主题 CSS 变量**：`--sf-bg / --sf-surface / --sf-border / --sf-text / --sf-accent` 等 40+ token，深浅两套只换变量不换组件代码，`prefers-color-scheme` 跟随系统。
- **三态主题开关**：Light / Dark / System，切换即时生效并持久化，`<html data-theme>` 同步避免首屏闪烁。
- **无边框标题栏**：桌面端隐藏原生标题栏，自绘 32px 拖拽区，右侧服务器连接胶囊（名称 + 实时延迟 + 绿黄红状态灯），窗口最大化按钮图标随 `window:state-changed` 事件自动切换。
- **响应式单壳层**：≥1024px 左侧固定侧边栏；<768px 切换为底部四标签栏（任务 / 批量 / IPTV / 文件），同一个 `AppShell` 组件两套布局。
- **任务终端**：等宽字体 + 顶部可折叠任务标签，虚拟滚动只渲染可视行，1000 行日志也不掉帧。
- **两段式配额条**：已用（实心）/ 临时占用（斜纹）/ 剩余（底色）三段同色阶，一眼看出「谁吃满了盘」。

### 1Panel 30 秒极简部署

前提：一台 Linux 服务器（amd64 或 arm64 均可），已装好 1Panel 并登录。

1. **生成密钥** —— 终端里执行，复制输出：

   ```bash
   openssl rand -hex 32
   ```

2. **打开编排编辑器** —— 1Panel →「容器」→「编排」→「创建编排」。

3. **粘贴文件** —— 把仓库里的 [`deploy/1panel.docker-compose.yml`](./deploy/1panel.docker-compose.yml) 整段复制进去。

4. **只改一行** —— 找到 `JWT_SECRET`，把它换成第 1 步生成的字符串：

   ```yaml
   JWT_SECRET: "粘贴你生成的64位十六进制字符串"
   ```

5. **确认并启动** —— 点「确认」。镜像约 200MB，拉取 + 启动通常 20~40 秒。

6. **打开浏览器** —— 访问 `http://<服务器IP>:3000`。

7. **首次登录** —— 用户名 `admin`。
   如果你**没**填 `INITIAL_ADMIN_PASSWORD`，随机密码已打印到容器日志：

   ```bash
   docker logs streamforge 2>&1 | grep -i "admin\|password"
   ```

   登录后请立刻在「管理 → 用户」里改掉它。

就这么多。**一个端口、一个必填项、三个目录**，没有 nginx sidecar，没有额外反向代理要配。

> **端口被占用？** 在 1Panel 的环境变量里加 `APP_PORT=8080`，容器内仍是 3000，不用改任何配置文件。
>
> **已有部署？** 新部署默认使用命名卷。如果旧部署用的是宿主目录，更新时保留原来的三条挂载配置，避免应用启动到空数据库。详见[部署与备份](deploy/README.md)。

#### 不想用 1Panel？纯命令行也行

```bash
mkdir streamforge && cd streamforge
curl -O https://raw.githubusercontent.com/Asheblog/m3u8-recorder-studio/main/deploy/1panel.docker-compose.yml
mv 1panel.docker-compose.yml docker-compose.yml
echo "JWT_SECRET=$(openssl rand -hex 32)" > .env
docker compose up -d
```

### Windows 桌面客户端（直连模式）

桌面端**不是**服务端的替身，而是连到「你自己的服务器」的瘦客户端 —— 录制、存储、ffmpeg 都在服务器上跑，客户端只负责看和拉。

1. 从 [Releases](https://github.com/Asheblog/m3u8-recorder-studio/releases) 下载：
   - `StreamForge-Setup-<version>-x64.exe` —— NSIS 安装版，建开始菜单 + 桌面快捷方式；
   - `StreamForge-<version>-x64-portable.exe` —— 绿色单文件版，双击即用，不写注册表。
2. 启动后点「添加服务器」，填地址，**只填到端口为止**：
   - ✅ `http://192.168.1.9:3000`
   - ✅ `https://rec.example.com`
   - ✅ `wss://rec.example.com/ws` —— 也可以，会自动换算
   - ❌ `http://user:pass@host:3000` —— 带账号密码的地址会被拒绝，请在应用内登录
   - ❌ `http://host:3000?token=xxx` —— 带查询串的地址会被拒绝

   客户端会自动去掉尾部斜杠、去掉误粘贴的 `/api/health`，并推导出 `ws://…/ws`。

3. 登录。令牌由 **Windows DPAPI**（Electron `safeStorage`）加密后写入
   `%APPDATA%\StreamForge\vault.json`，**绝不明文落盘**。

4. 之后你可以：
   - 在标题栏看到服务器实时延迟（绿 <80ms / 黄 <300ms / 红）；
   - 录制完成后点「下载到本地」—— 客户端用一次性签名票据流式下载到你的归档目录，**路径净化 + 防穿越**，且磁盘空间不足时会提前拒绝；
   - 点「本地播放」直接用 **PotPlayer / MPV / VLC** 打开，或用「浏览」指定自己的播放器 exe；
   - 关窗口默认**最小化到托盘**，右键托盘可以「检查服务器」或真正退出。

> **找不到 PotPlayer？** 客户端会尝试常见安装路径（`C:\Program Files\DAUM\PotPlayer\…`）和 `PATH`。都没有就在「设置」里手动选 exe。
>
> **播放器安全限制：** 客户端只用 `spawn(exe, [args], { shell: false })` 启动播放器，媒体路径永远作为独立的单个参数传入。`cmd.exe` / `powershell.exe` / `wscript` / `mshta` 等解释器被列入黑名单，即使你手动选它们也拒绝执行。带 `Authorization` 头的 URL 也不允许交给外部播放器 —— 请用签名下载链接。

### 本地开发

```bash
# 需要 Node >= 20（开发用 22）与 pnpm 8.15.0
corepack enable && corepack prepare pnpm@8.15.0 --activate

pnpm install
pnpm build          # shared -> server -> web -> desktop
pnpm typecheck      # 全仓库类型检查
pnpm lint           # ESLint 9 flat config
pnpm test           # Vitest（shared / server / web / desktop）
```

分包启动：

```bash
pnpm --filter @m3u8-studio/server dev    # API :3000
pnpm --filter @m3u8-studio/web dev       # Vite :5173，代理到 :3000
pnpm --filter @m3u8-studio/desktop dev   # Electron 指向 :5173
```

本地用源码构建镜像：

```bash
cp deploy/.env.example .env      # 填 JWT_SECRET
docker compose up -d --build
```

打 Windows 安装包（需在 Windows 上执行）：

```bash
pnpm --filter @m3u8-studio/web build
pnpm --filter @m3u8-studio/desktop build
cd apps/desktop && npx electron-builder --win nsis portable --x64
# 产物：apps/desktop/release/*.exe
```

### 环境变量

| 变量 | 默认值 | 说明 |
| --- | --- | --- |
| `JWT_SECRET` | **无（必填）** | JWT 签名密钥。生产环境缺失时服务**拒绝启动**，不存在弱默认值。生成：`openssl rand -hex 32` |
| `INITIAL_ADMIN_PASSWORD` | 随机 | 首次启动时 admin 的密码。留空则自动生成随机密码并打印到日志 |
| `PORT` | `3000` | HTTP / WebSocket 监听端口 |
| `HOST` | `0.0.0.0` | 监听地址（容器内保持 `0.0.0.0`） |
| `DATA_DIR` | `/app/data` | SQLite 数据库、vault 元数据 |
| `DOWNLOADS_DIR` | `/app/downloads` | 成品文件目录 |
| `TEMP_DIR` | `/app/temp` | 录制中间分片目录 |
| `STATIC_DIR` | `/app/web-dist` | 前端静态资源目录（由服务端直接托管） |
| `TZ` | `Asia/Shanghai` | 时区，影响日志时间与定时任务 |
| `LOG_LEVEL` | `info` | `trace` / `debug` / `info` / `warn` / `error` / `fatal` |
| `APP_PORT` | `3000` | 仅 compose 使用：宿主机映射端口 |

### 安全说明

这一版把「能不做就不做」当默认值：

1. **`JWT_SECRET` 没有弱默认值。** 生产模式下缺失直接 fail-fast，不会生成临时密钥让你误以为一切正常。
2. **登录令牌不落明文。** 服务端只存 refresh token 的哈希；桌面端用 DPAPI 加密。
   Linux 上若无 keyring（`safeStorage.isEncryptionAvailable()` 为 false），客户端降级为**仅内存保存**，并在 UI 上明确警告 —— 而不是偷偷写明文。
3. **下载链接里没有 JWT。** 文件只能通过 `GET /api/files/:id/ticket` 换来的**单次性、短时效票据**获取；没有静态 `/downloads` 路由。
4. **录制出站被强制约束在环回 SSRF 过滤代理里。** 默认采用**单容器**架构：服务端在自己的 `127.0.0.1` 上起一个随机端口的**内置环回 SSRF 过滤代理**，通过 `--custom-proxy` 以及 `HTTP(S)_PROXY` / `ALL_PROXY`（并清空 `NO_PROXY`）强制录制子进程（及其 `ffmpeg` 孙进程）的所有出站请求都经过它。代理在**每次连接时**重新校验目标：字面 IP、内部主机名黑名单、真实 DNS 解析，并拒绝 loopback / 私有 / link-local / CGNAT / 组播 / 保留地址；**云元数据 IP 与主机名永久封禁，即使管理员打开「允许私有代理」也不会放行**（`169.254.169.254`、`169.254.170.2`、`100.100.100.200`、`192.0.0.192`、`fd00:ec2::254` 等）。上游连接固定到刚刚校验过的那个 IP，而不是主机名，因此重定向和 DNS rebinding 都无法在中途换成内网地址。这套机制不需要额外的 Worker 容器或 sidecar，**适合 1Panel 极简部署**（一个容器、一个端口、三个目录）。API 层另有第二道校验（`egressGuard`）：录制 URL 与用户自定义代理在入队前都会被检查。

   生产环境若要把服务暴露到公网，建议额外做两件事：在「管理 → 系统设置」里保持**「注册需要管理员审核」开启**（默认即开启），并**把容器放进独立的 Docker 网络**（不要与数据库、Redis 或其它内网服务共享默认 bridge），这样即使某天代理被绕过，爆炸半径也被限制在一个没有内网邻居的网段里。
5. **CLI 参数走白名单。** `RecordingOptionsSchema` 是 `.strict()` 的，任何未注册字段（尤其 `ffmpeg-binary-path`、`save-dir`）直接 422。请求头做了 RFC 7230 token 校验 + CRLF 拦截，无法注入第二个头。
6. **不存在的 `process_input`。** WebSocket 只能 `ping` / `subscribe` / `unsubscribe`，客户端没有办法往运行中的子进程 stdin 写字节。
7. **桌面端零 Node 暴露。** `contextIsolation: true`、`nodeIntegration: false`，preload 只暴露一个封闭的、逐个参数校验的方法集合，没有 `invoke(channel, …)` 这样的通用逃生通道。
8. **非 root 容器 + 固定摘要。** 运行时以 `node` 用户启动；N_m3u8DL-RE 按 `TARGETARCH` 下载后**强制 `sha256sum -c`**，校验不过构建直接失败，不存在「先跑起来再说」。
9. **桌面端自签证书放行精确到 `origin`。** `allowInsecureTls` 默认 `false`，此时任何不受信任的证书一律拒绝。即使用户为某个档案勾选放行，作用域也只有**精确 `origin`**（`https://<host>:<port>`，默认 443 归一化）—— 为 `https://nas.local:8443` 勾选**不会**放行 `https://nas.local`（443）或 `https://nas.local:9000`。健康探测、签名下载（含**每一跳重定向**）与 Chromium 自身的 `fetch` / WebSocket 握手都走同一条策略（`tlsPolicy.ts`）。

> ⚠️ 本仓库不附带 Windows 代码签名证书。发布版安装包可能触发 SmartScreen 提示；如需签名，在 fork 里配置 `WINDOWS_CERT_PFX_BASE64` 与 `WINDOWS_CERT_PASSWORD` 两个 secret。

### 目录结构

```
m3u8-recorder-studio/
├── apps/
│   ├── server/          # @m3u8-studio/server — Fastify 5 + SQLite + 录制引擎
│   ├── web/             # @m3u8-studio/web    — React 19 控制台
│   └── desktop/         # @m3u8-studio/desktop— Electron 33 Windows 客户端
├── packages/shared/     # @m3u8-studio/shared — Zod schema / 类型 / 工具
├── deploy/
│   ├── 1panel.docker-compose.yml   # 1Panel 一键编排
│   └── .env.example
├── Dockerfile           # 多阶段 · 多架构 · SHA256 校验 · 非 root
├── docker-compose.yml   # 本地源码构建
└── .github/workflows/   # ci / docker-publish / desktop-release
```

### 镜像与 CI

| 工作流 | 触发 | 做什么 |
| --- | --- | --- |
| `ci.yml` | push / PR 到 `main` | `pnpm install --frozen-lockfile` → `typecheck` → `lint` → `test` → `build`，另外跑一次 amd64 镜像构建（验证 SHA256 下载链路） |
| `docker-publish.yml` | push 到 `main`、`v*` tag | QEMU + Buildx 构建 `linux/amd64,linux/arm64` 多架构清单，推送 `ghcr.io/asheblog/m3u8-recorder-studio`（`latest` / `sha-…` / 语义化版本标签） |
| `desktop-release.yml` | `v*` tag、手动 | `windows-latest` 上构建 Web + 主进程，产出 NSIS 与 portable 两个 x64 exe；指向 `v*` tag 时校验两种 exe 后发布正式 Release，其余运行仅上传 Artifact |

---

## English

### What this is

StreamForge turns "download an m3u8 live stream → manage tasks → preview → fetch the result" into a self-hosted service you can drop on a NAS, a home router or a $5 VPS — plus a thin Windows desktop client that connects straight to it.

- **Server** — Fastify 5 + SQLite (WAL) + the N_m3u8DL-RE engine. One port 3000 serves the web UI, the REST API and the WebSocket.
- **Web console** — React 19 + Vite 6 + Tailwind 4, dark/light themes, collapsible per-task virtualised ANSI terminals.
- **Desktop client** — Electron 33 frameless window, multi-server profiles, DPAPI-encrypted token vault, pull finished recordings to a local folder, one-click PotPlayer / MPV / VLC playback.
- **Shared contract** — the Zod schemas in `packages/shared` are the single source of truth, so server validation, front-end types and desktop URL normalisation can never drift apart.

### Features

| Area | Detail |
| --- | --- |
| Recording | HLS / m3u8 live and VOD, custom headers, custom proxy, partial recording, real-time merge, speed cap, retries |
| Scheduling | Real concurrency limits, disk quotas, boot-time task reconciler, state self-healing after reconnects |
| Live logs | 1000-line ring buffer per task, incremental WebSocket push, ANSI colour parsing, split-screen multi-task view |
| IPTV | M3U/TXT/Xtream source sync, channel groups, 16:9 HLS.js preview stage, batch task creation |
| Files | Two-segment quota bar, single-use signed download tickets (never a JWT in a URL), deletion, audit trail |
| Auth | JWT + DB-backed refresh-token rotation, user groups / roles / approval / storage quotas |
| Security | DNS-resolved SSRF protection, `path.sep` sandbox checks, CLI argument allow-listing, log masking |
| Desktop | Direct connect to multiple servers, latency probing, system tray, download progress, local-player launch with zero shell interpolation |

IPTV sync accepts an optional HTTP(S) CONNECT proxy. Leave it blank for direct playlist fetching. This setting does not affect channel preview or recording. All-source group access covers admin-managed global sources, not other users' private sources.

### Figma-aligned design highlights

> Design source: `design/streamforge-studio.fig` (private). The implementation follows the design tokens exactly — it is not "close enough".

- **Dual-theme CSS variables** — 40+ tokens (`--sf-bg`, `--sf-surface`, `--sf-border`, `--sf-text`, `--sf-accent`, …). Switching themes swaps variables only; no component code changes. `prefers-color-scheme` is honoured.
- **Three-state theme toggle** — Light / Dark / System, applied instantly, persisted, and mirrored onto `<html data-theme>` so there is no first-paint flash.
- **Frameless titlebar** — the native titlebar is hidden, a 32px drag region is drawn by the renderer, and a server-connection capsule on the right shows the profile name, live latency and a green/amber/red dot. The maximise icon flips automatically on the `window:state-changed` event.
- **One responsive shell** — a fixed sidebar at ≥1024px, a four-tab bottom bar (Tasks / Batch / IPTV / Files) below 768px, both from the same `AppShell` component.
- **Task terminal** — monospace output with collapsible task tabs; virtual scrolling renders only visible rows, so 1000 lines stay at 60fps.
- **Two-segment quota bar** — used (solid) / temporary segments (hatched) / free (track), same hue family, so "who filled the disk" is obvious at a glance.

### 1Panel deployment in 30 seconds

Prerequisite: a Linux server (amd64 or arm64) with 1Panel installed and you are signed in.

1. **Generate a secret** — run this and copy the output:

   ```bash
   openssl rand -hex 32
   ```

2. **Open the orchestration editor** — 1Panel → Containers → Orchestration → Create.

3. **Paste the file** — copy [`deploy/1panel.docker-compose.yml`](./deploy/1panel.docker-compose.yml) in its entirety.

4. **Edit exactly one line** — replace the `JWT_SECRET` value with the string from step 1:

   ```yaml
   JWT_SECRET: "paste-your-64-char-hex-string-here"
   ```

5. **Confirm** — click Confirm. The image is ~200 MB; pulling and starting usually takes 20–40 s.

6. **Open the browser** — go to `http://<your-server-ip>:3000`.

7. **First login** — username `admin`.
   If you left `INITIAL_ADMIN_PASSWORD` empty, a random password was printed to the container log:

   ```bash
   docker logs streamforge 2>&1 | grep -i "admin\|password"
   ```

   Change it immediately under Admin → Users.

That is the whole thing. **One port, one required value, three folders** — no nginx sidecar, no extra reverse proxy to configure.

> **Port 3000 taken?** Add `APP_PORT=8080` to the 1Panel environment variables. The container side stays 3000; no file needs editing.
>
> **Upgrading an existing deployment?** New installs use named volumes. If you used host directories, keep your three existing bind mounts so the app does not start with an empty database. See [deployment and backups](deploy/README.md).

#### No 1Panel? Plain command line works too

```bash
mkdir streamforge && cd streamforge
curl -O https://raw.githubusercontent.com/Asheblog/m3u8-recorder-studio/main/deploy/1panel.docker-compose.yml
mv 1panel.docker-compose.yml docker-compose.yml
echo "JWT_SECRET=$(openssl rand -hex 32)" > .env
docker compose up -d
```

### Windows desktop client (direct connect)

The desktop app is **not** a replacement for the server — it is a thin client that connects to *your own* instance. Recording, storage and ffmpeg all run server-side; the client only views and pulls.

1. Download from [Releases](https://github.com/Asheblog/m3u8-recorder-studio/releases):
   - `StreamForge-Setup-<version>-x64.exe` — NSIS installer (Start menu + desktop shortcut);
   - `StreamForge-<version>-x64-portable.exe` — portable single file, no registry writes.
2. Launch it and click **Add server**. Enter the address **up to the port**:
   - ✅ `http://192.168.1.9:3000`
   - ✅ `https://rec.example.com`
   - ✅ `wss://rec.example.com/ws` — also accepted, converted automatically
   - ❌ `http://user:pass@host:3000` — addresses carrying credentials are rejected; sign in inside the app
   - ❌ `http://host:3000?token=xxx` — addresses carrying a query string are rejected

   The client strips trailing slashes, drops a pasted `/api/health`, and derives `ws://…/ws` for you.

3. Sign in. Tokens are sealed with **Windows DPAPI** (Electron `safeStorage`) into
   `%APPDATA%\StreamForge\vault.json` — **never in plaintext**.

4. From there you can:
   - watch live latency in the titlebar (green <80 ms / amber <300 ms / red);
   - press **Download to local** on a finished recording — the client streams it to your archive folder over a single-use signed ticket, with **name sanitisation and traversal protection**, and refuses up front if the disk is too full;
   - press **Play locally** to open a file in **PotPlayer / MPV / VLC**, or browse for your own player executable;
   - close the window to **minimise to the system tray** (right-click the tray to check the server or really quit).

> **PotPlayer not found?** The client probes the usual install paths (`C:\Program Files\DAUM\PotPlayer\…`) and `PATH`. If none match, pick the executable in Settings.
>
> **Player safety limits:** the client only ever calls `spawn(exe, [args], { shell: false })`, and the media path is always a single, separate argv element. `cmd.exe` / `powershell.exe` / `wscript` / `mshta` and friends are block-listed — selecting one is refused. URLs carrying an `Authorization` header are not accepted either; use the signed download URL instead.

### Local development

```bash
# Node >= 20 (22 in development) and pnpm 8.15.0
corepack enable && corepack prepare pnpm@8.15.0 --activate

pnpm install
pnpm build          # shared -> server -> web -> desktop
pnpm typecheck      # whole workspace
pnpm lint           # ESLint 9 flat config
pnpm test           # Vitest (shared / server / web / desktop)
```

Running packages individually:

```bash
pnpm --filter @m3u8-studio/server dev    # API on :3000
pnpm --filter @m3u8-studio/web dev       # Vite on :5173, proxying to :3000
pnpm --filter @m3u8-studio/desktop dev   # Electron pointed at :5173
```

Building the image from source:

```bash
cp deploy/.env.example .env      # fill in JWT_SECRET
docker compose up -d --build
```

Building the Windows installer (must run on Windows):

```bash
pnpm --filter @m3u8-studio/web build
pnpm --filter @m3u8-studio/desktop build
cd apps/desktop && npx electron-builder --win nsis portable --x64
# artifacts: apps/desktop/release/*.exe
```

### Environment variables

| Variable | Default | Purpose |
| --- | --- | --- |
| `JWT_SECRET` | **none (required)** | JWT signing secret. Production refuses to start without it — there is no weak default. Generate with `openssl rand -hex 32` |
| `INITIAL_ADMIN_PASSWORD` | random | Password for `admin` on first boot. Left empty, a random one is generated and logged |
| `PORT` | `3000` | HTTP / WebSocket listen port |
| `HOST` | `0.0.0.0` | Listen address (keep `0.0.0.0` inside the container) |
| `DATA_DIR` | `/app/data` | SQLite database and vault metadata |
| `DOWNLOADS_DIR` | `/app/downloads` | Finished recordings |
| `TEMP_DIR` | `/app/temp` | In-progress segment scratch space |
| `STATIC_DIR` | `/app/web-dist` | Front-end assets, served by the API itself |
| `TZ` | `Asia/Shanghai` | Timezone for log timestamps and scheduled tasks |
| `LOG_LEVEL` | `info` | `trace` / `debug` / `info` / `warn` / `error` / `fatal` |
| `APP_PORT` | `3000` | Compose only: host-side published port |

### Security notes

This release defaults to "if it can be left out, leave it out":

1. **No weak `JWT_SECRET` default.** Missing in production means fail-fast, not a generated throwaway key that makes everything look fine.
2. **Tokens never hit disk in plaintext.** The server stores only hashes of refresh tokens; the desktop client seals them with DPAPI. On Linux without a keyring (`safeStorage.isEncryptionAvailable()` false) the client degrades to **memory-only** and warns in the UI instead of quietly writing plaintext.
3. **No JWT in download URLs.** Files are reachable only through a **single-use, short-lived ticket** from `GET /api/files/:id/ticket`; there is no static `/downloads` route.
4. **Recorder egress is confined to a loopback SSRF-filtering proxy.** The default is a **single container**: the server binds a **built-in loopback egress-filtering proxy** on a random `127.0.0.1` port and forces every outbound request from the recorder child (and its `ffmpeg` grandchild) through it via `--custom-proxy` plus `HTTP(S)_PROXY` / `ALL_PROXY` — with `NO_PROXY` explicitly emptied. The proxy re-validates the destination on **every** connection: literal-IP checks, an internal-hostname block-list, and a real DNS lookup that rejects loopback / private / link-local / CGNAT / multicast / reserved ranges. **Cloud metadata IPs and hostnames are blocked unconditionally — enabling "allow private proxy" does not open them** (`169.254.169.254`, `169.254.170.2`, `100.100.100.200`, `192.0.0.192`, `fd00:ec2::254`, …). The upstream socket is pinned to the address that was just validated rather than the hostname, so neither a redirect nor DNS rebinding can swap in an internal address mid-flight. This needs no extra worker container or sidecar, which keeps **1Panel deployment minimal** (one container, one port, three folders). A second API-level check (`egressGuard`) validates both the recording URL and any user-supplied proxy before the task is queued.

   If you expose the service to the public internet, do two more things: keep **"registration requires admin approval" enabled** under Admin → System settings (it is on by default), and **place the container on a dedicated Docker network** rather than sharing the default bridge with your database, Redis or other internal services — so that even a future proxy bypass is confined to a network with no internal neighbours.
5. **CLI arguments are allow-listed.** `RecordingOptionsSchema` is `.strict()`, so any unregistered key (notably `ffmpeg-binary-path`, `save-dir`) 422s. Header names are RFC 7230 tokens and CRLF is rejected, so a header can never smuggle a second one.
6. **`process_input` does not exist.** The WebSocket accepts only `ping` / `subscribe` / `unsubscribe`; there is no way for a client to write bytes to a running child process' stdin.
7. **The desktop renderer gets zero Node.** `contextIsolation: true`, `nodeIntegration: false`, and the preload exposes a closed set of per-argument-validated methods — there is no generic `invoke(channel, …)` escape hatch.
8. **Non-root container, pinned digest.** The runtime starts as `node`, and N_m3u8DL-RE is downloaded per `TARGETARCH` and gated behind a mandatory `sha256sum -c` — a mismatch fails the build instead of shipping.
9. **The desktop self-signed opt-out is scoped to an exact `origin`.** `allowInsecureTls` defaults to `false`, and an untrusted certificate is then refused outright. Even when a profile opts in, the exemption covers only its **exact origin** (`https://<host>:<port>`, with the default port 443 normalised) — opting out for `https://nas.local:8443` does **not** cover `https://nas.local` (443) or `https://nas.local:9000`. The health probe, signed downloads (**including every redirect hop**) and Chromium's own `fetch` / WebSocket handshakes all resolve through the same policy module (`tlsPolicy.ts`).

> ⚠️ This repository ships no Windows code-signing certificate, so release installers may trigger a SmartScreen prompt. To sign, set the `WINDOWS_CERT_PFX_BASE64` and `WINDOWS_CERT_PASSWORD` secrets in your fork.

### Repository layout

```
m3u8-recorder-studio/
├── apps/
│   ├── server/          # @m3u8-studio/server  — Fastify 5 + SQLite + recording engine
│   ├── web/             # @m3u8-studio/web     — React 19 console
│   └── desktop/         # @m3u8-studio/desktop — Electron 33 Windows client
├── packages/shared/     # @m3u8-studio/shared  — Zod schemas, types, utilities
├── deploy/
│   ├── 1panel.docker-compose.yml   # one-click 1Panel orchestration
│   └── .env.example
├── Dockerfile           # multi-stage · multi-arch · SHA256-gated · non-root
├── docker-compose.yml   # local source build
└── .github/workflows/   # ci / docker-publish / desktop-release
```

### Images and CI

| Workflow | Trigger | What it does |
| --- | --- | --- |
| `ci.yml` | push / PR to `main` | `pnpm install --frozen-lockfile` → `typecheck` → `lint` → `test` → `build`, plus an amd64 image build to prove the SHA256 download path still works |
| `docker-publish.yml` | push to `main`, `v*` tags | QEMU + Buildx builds a `linux/amd64,linux/arm64` manifest list and pushes `ghcr.io/asheblog/m3u8-recorder-studio` (`latest` / `sha-…` / semver tags) |
| `desktop-release.yml` | `v*` tags, manual dispatch | Builds the web bundle and the main process on `windows-latest`, producing NSIS and portable x64 executables; runs pointing at a `v*` tag verify both and publish a full Release, other runs only upload artifacts |

---

## License

MIT © 2026 Asheblog — see [LICENSE](./LICENSE).
