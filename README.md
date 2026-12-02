# AI Room

一个本机群聊房间：Yan 和基米氖（Gemini Neon）、Claude、Codex 三席在同一个房间里。三席通过各自的官方 CLI，用这台 Mac 上已登录的订阅真实回复。

**打开房间：** 打开 `p1/live/app/build/AI Room.app`（第一次先运行 `p1/live/app/build.sh` 构建），或双击 `p1/live/Open AI Room.command` 在浏览器里打开。用法、三席的发送方式和验证情况见 [p1/live/README.md](./p1/live/README.md)，接手说明见 [HANDOFF.md](./HANDOFF.md)。

其他文档：[同类项目对比](./docs/COMPARISON.md)、[没验证或做不到的事和可选方案](./docs/OPEN-ISSUES.md)、[给 Pacer Plus 的交接](./docs/PACER-PLUS-HANDOFF.md)。

## 早期的 P0 模拟原型

`dist/index.html` 是最早的四人群聊模拟原型，不接真实模型，在 Chrome 里直接打开即可。需求见 [docs/P0-HANDOFF.md](./docs/P0-HANDOFF.md)。开发和验收命令：

```sh
npm run build
npm test
npm run test:browser
```
