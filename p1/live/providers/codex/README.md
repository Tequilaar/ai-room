# Codex 席

接入在 `seat.mjs`，启动 ChatGPT 桌面应用内置的官方 `codex app-server`（`/Applications/ChatGPT.app/Contents/Resources/codex-cli/CodexCLI.app/Contents/MacOS/codex`），以换行分隔的 JSON-RPC 通信。

- **启动参数**强制 ChatGPT 登录、清空 MCP 和通知，并关闭 shell、统一执行、插件、应用、浏览器、电脑操作、图像、多代理、记忆、目标、快速模式等功能开关。
- **被点名时**读取账号类型和订阅计划（必须是 ChatGPT 个人订阅）、额度窗口和型号目录，都不产生模型请求。
- **建会话**用只读沙箱、`approvalPolicy: never`；会话回报的型号和档位必须与手选一致才发送。接续用 `thread/resume`，失败就开新线程。
- **核对**：被改派型号、出现工具调用或审批请求、本轮出错，回复都不采用；房间收到的审批请求一律拒绝。
- **credits**：关闭时额度窗口用到 95% 就在发送前停下，本轮前后 credits 余额有变化的回复不采用；开启后两项都放行，余额变化记进回执。
- **回执里的读数**：登录方式、计划、额度窗口前后用量、是否持有 credits、余额是否变化。

每次点名的会话会出现在 Codex 自己的会话记录里。
