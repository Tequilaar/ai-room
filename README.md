# AI Room

**中文** · [English](#english)

一个本机的群聊房间：你和三位 AI 席位在同一个房间里说话——Claude（Claude Code）、Codex（ChatGPT 桌面应用自带的 Codex）、基米氖（Google Antigravity 的 `agy` CLI）。三席都通过各自的**官方客户端**、用你这台 Mac 上已经登录的**订阅**真实回复：不用 API 密钥，不换模型，不额外付费。

可以同时问三席、让它们依次接力或商议到定稿；可以给房间附本机文件夹，按席位给只读、可读写或“改动前问我”的权限；有快照和撤销、定时任务、手机远程访问（Tailscale）等。所有记录都只存在本机 `~/Library/Application Support/AI Room/`。

> 这是一个个人项目，只在一台 Apple Silicon Mac 上开发和使用过，界面是中文。它依赖三家客户端里一些实验性的接口，客户端升级后随时可能需要调整。

## 需要什么

- macOS（Apple Silicon），Xcode 命令行工具（构建应用要用 `swiftc`）
- Node.js 24
- 要用哪一席，就装好并登录那一家的官方客户端：
  - Claude：[Claude Code](https://docs.anthropic.com/en/docs/claude-code) CLI，用 Claude 订阅登录
  - Codex：ChatGPT 桌面应用（自带 Codex），用 ChatGPT 订阅登录
  - 基米氖：Google Antigravity 的 `agy` CLI
- 可选：Tailscale（手机远程访问）

## 打开房间

```sh
p1/live/app/build.sh            # 构建 p1/live/app/build/AI Room.app
open "p1/live/app/build/AI Room.app"
```

也可以双击 `p1/live/Open AI Room.command`，在浏览器里打开。

用法、三席各自的接法和限制见 [p1/live/README.md](./p1/live/README.md)；三席的细节在 `p1/live/providers/*/README.md`；还没做到或验证不了的事见 [docs/OPEN-ISSUES.md](./docs/OPEN-ISSUES.md)，和各家桌面端的对照见 [docs/DESKTOP-PARITY.md](./docs/DESKTOP-PARITY.md)。

## 测试

```sh
cd p1/live && node --test        # 离线测试，不连任何一家
npm install && node p1/live/web/browser-check.mjs   # 浏览器验收（Playwright）
```

## 目录

| 位置 | 内容 |
|---|---|
| `p1/live/` | 现在用的 AI Room：房间服务、三席的接入、网页界面、macOS 应用外壳 |
| `docs/` | 设计说明、未解决的问题、交接文档 |
| `src/`、`tests/`、`index.html` | 最早的 P0 模拟原型（不接真实模型），`npm run build` 构建 |
| `p1/` 下其他文件夹 | 接通三席之前的 P1 原型和离线验收页 |

开发时在真实账号上做的核对记录（运行记录、登录与签名检查的原始结果）没有公开，个别旧文档里指向它们的链接因此打不开。

## 免责声明

AI Room 与 Anthropic、OpenAI、Google 没有任何关系，也没有得到它们的认可。Claude、Codex、ChatGPT、Gemini、Antigravity 是各自所有者的商标。AI Room 只调用你本机已安装的官方客户端，使用你自己的账号和订阅；是否符合各家的服务条款，由使用者自己负责。

## 许可

[MIT](./LICENSE)

---

## English

AI Room is a local group chat on your Mac: you and three AI seats in one room — **Claude** (Claude Code), **Codex** (the Codex bundled with the ChatGPT desktop app) and **Neon** (Google Antigravity's `agy` CLI). Every seat answers through its vendor's **official client**, on the **subscription** already signed in on that Mac: no API keys, no silent model switching, no extra billing.

Ask all three at once, let them hand work to each other or deliberate until they agree on a plan; attach local folders with per-seat read, read-write or ask-before-changing access; snapshots and undo, scheduled tasks, phone access over Tailscale. Everything stays on your machine, in `~/Library/Application Support/AI Room/`.

> This is a personal project, built and used on one Apple Silicon Mac, with a Chinese interface. It relies on experimental interfaces of the three clients and may need changes whenever they update.

**Requirements:** macOS on Apple Silicon with the Xcode command line tools, Node.js 24, and the official client of each seat you want to use, signed in (Claude Code CLI; the ChatGPT desktop app for Codex; Antigravity's `agy` CLI). Tailscale is optional.

**Run:** `p1/live/app/build.sh`, then open `p1/live/app/build/AI Room.app` (or double-click `p1/live/Open AI Room.command` to use it in a browser). **Test:** `cd p1/live && node --test`. Documentation is in Chinese: start with [p1/live/README.md](./p1/live/README.md).

Verification records made on real accounts during development are not published; a few older documents link to them.

**Disclaimer:** AI Room is not affiliated with or endorsed by Anthropic, OpenAI or Google. Claude, Codex, ChatGPT, Gemini and Antigravity are trademarks of their respective owners. AI Room only drives the official clients installed on your machine with your own accounts; complying with each provider's terms is up to you.

**License:** [MIT](./LICENSE)
