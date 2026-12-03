# 交接给 Pacer Plus：读取 AI Room 各席的型号和运行数据

2026-12-02。写给维护 Pacer Plus 的人（或 Agent）。目标：Pacer Plus 能分清 AI Room 里每一席是谁、用哪个型号和档位、正在做什么、这次运行的原始记录在哪，并能读到额度。

## 1. AI Room 怎么跑三席

AI Room 是本机应用（`p1/live/`，Node 24），每席直接调用官方客户端，走本机订阅登录，不用 API key。房间记录在 `p1/live/state/**/room.sqlite`。

| 席位 | 官方客户端和启动方式 | 工作目录 | 这一席的原始会话记录 |
|---|---|---|---|
| Claude | `~/.local/bin/claude`，`-p` + stream-json 输入输出，`--safe-mode --setting-sources '' --strict-mcp-config` | `p1/live/state/seats/claude` | `~/.claude/projects/-Users-<…>-AI-Room-p1-live-state-seats-claude/<会话 id>.jsonl` |
| Codex | ChatGPT.app 内置的 `codex app-server`（JSON-RPC），HOME 是用户自己的 | `~/Library/Application Support/AI Room/state/seats/codex`（2026-12-03 以前是 `p1/live/state/seats/codex`） | `~/.codex/sessions/<年>/<月>/<日>/rollout-…-<thread id>.jsonl` |
| 基米氖（反重力 Neon） | `agy` 的 stream-json 模式，**HOME 指向席位自己的私有目录**（只把 `~/Library` 链过去，只链接 `codex-pacer` 一个插件，另有 AI Room 自己的 `hooks.json`） | `p1/live/state/seats/neon` | `p1/live/state/seats/neon/home/.gemini/antigravity-cli/conversations/<对话 id>.db` |

基米氖用私有 HOME，是因为 agy 1.5.21 不认工作区的插件排除清单，又不能改全局插件设置；这样其他全局插件和 MCP 进不来。

## 2. 现在每席和 Pacer 的接法

| 席位 | 进度上报 | 说明 |
|---|---|---|
| Codex | ✅ `pacer_progress` MCP（来自 `~/.codex/config.toml`，`CodexPacerIsland --codex-progress-mcp ~/.codex`，环境变量 `PACER_CODEX_PROGRESS_OWNER`） | AI Room 用 `-c mcp_servers.<名>.enabled=false` 逐个关掉其他 MCP，只留它；发送前用 `mcpServerStatus/list` 核实 |
| 基米氖 | ✅ `codex-pacer` 插件（`CodexPacerIsland --task-progress-mcp --pacer-progress-flag ~/.gemini/config/pacer-progress/enabled`，绝对路径） | 插件链接进私有 HOME；会话设置里放行 `mcp(codex-pacer_pacer_progress/report_progress)` 这一个调用 |
| Claude | ✅ 有文件权限时（可读、可读写、先问我） | Pacer 的进度服务以 `pacer` 的名字加进 `--mcp-config`（`python3 -S ~/.claude/pacer/plugin/pacer/progress_mcp.py --home ~/.claude`），`--settings` 里只带 Pacer 的 `PreToolUse` 钩子（匹配 `mcp__pacer__report_progress`），并放行这一个工具；这时不加 `--safe-mode`（它会关掉所有 MCP 和钩子，已离线验证），`--setting-sources ''` 仍挡住用户和项目设置。只回文字时不加载，因为一段回复用不上进度环 |

## 3. 读写失败的记录

| 现象 | 原因 | 现状 |
|---|---|---|
| 基米氖在私有 HOME 里调用 Pacer 被拒，整条回复作废（房间记录 #215） | 私有 HOME 没有全局的 MCP 放行规则 | AI Room 在会话设置里放行 `report_progress`，#221–222 已真实通过 |
| 更早：基米氖调用 Pacer 后 AI Room 把回复判成失败 | agy 的工具步骤里 `tool_info` 有时是对象不是字符串 | AI Room 已兼容两种格式，Pacer 调用会记进“动手记录” |
| Codex 的 `mcp_servers={}` 没能关掉已配置的 MCP | 这个写法不覆盖用户配置里的条目 | 改成逐个 `enabled=false`，只留 `pacer_progress` |
| **Pacer 读不到基米氖席的运行数据** | Pacer 在 `~/.gemini/antigravity…` 下找 agy 的数据；基米氖席的对话、presence、mcp 状态都写在私有 HOME `p1/live/state/seats/neon/home/.gemini/antigravity-cli/` 下 | **AI Room 这边已解决**：每次运行的数据写进 `runs.jsonl`（第 4.3 节），三席同一种格式，不用读私有目录 |
| **Pacer 读不了房间账本** | `room.sqlite` 原来用 SQLite 独占锁打开 | **已解决**：账本改用 WAL 模式，独占改由旁边的 `room.lock` 保证；房间开着时可以只读打开（第 4.4 节）。给别的程序用的仍然是活动文件和 `runs.jsonl` |
| Claude 席没有进度环 | 这一席不加载 MCP | 原始记录在 `~/.claude/projects/` 下，Pacer 能读；要进度环见第 5 节方案 E |

## 4. AI Room 新增的活动文件（已实现）

位置：`~/Library/Application Support/AI Room/activity.json`（只在正式状态目录下写这里；测试和其他目录写在该目录的 `activity.json`；环境变量 `AIROOM_ACTIVITY_FILE` 可改路径，设为 `off` 关闭）。

- 每次房间记录变化、开始或结束自动分派、切换或新建房间时重写；先写临时文件再改名，读到的总是完整 JSON。权限 600。
- **不含任何消息正文**，只有席位、型号、状态、会话 id、文件路径和额度读数。
- `room`、`task`、`seats` 反映当前显示的房间；`rooms` 列出所有房间（包括在后台运行的）的状态，见 4.3。
- 代码：`p1/live/activity.mjs`，测试：`p1/live/activity.test.mjs`。

示例（字段都在，值是示意）：

```json
{
 "schema": "airoom-activity/1",
 "app": "AI Room",
 "updatedAt": "2026-12-02T01:35:20.000Z",
 "stateDirectory": "/Users/<你>/Library/Application Support/AI Room/state",
 "room": { "id": "first", "name": "测试记录" },
 "task": { "id": "task-…", "state": "running", "scope": "single", "seat": "codex" },
 "routing": null,
 "seats": {
  "codex": {
   "client": "codex-app-server",
   "model": "gpt-6.2-astra", "effort": "high",
   "state": "replying",
   "access": "text",
   "lastRun": {
    "opId": "…", "taskId": "task-…", "startedAt": "…", "finishedAt": null,
    "model": "gpt-6.2-astra", "effort": "high",
    "sessionId": "01a2342d-…",
    "runFile": "/Users/<你>/.codex/sessions/2026/12/02/rollout-…-01a2342d-….jsonl",
    "tokens": null, "tokensText": null, "quotaUsed": null, "quotaUsedText": null
   },
   "quota": "5 小时窗口已用 12% · 本周已用 30%", "quotaAt": "…"
  },
  "claude": { "client": "claude-code-cli", "…": "同上" },
  "neon": {
   "client": "antigravity-agy", "model": "gemini-4-neon-high", "effort": "high", "state": "done", "access": "text",
   "lastRun": {
    "opId": "…", "taskId": "…", "startedAt": "…", "finishedAt": "…", "model": "gemini-4-neon-high", "effort": "high",
    "sessionId": "…", "runFile": "/Users/<你>/…/state/seats/neon/home/.gemini/antigravity-cli/conversations/….db",
    "tokens": { "input": 16401, "output": 2184, "thinking": 1607, "cacheRead": 64510 },
    "tokensText": "输入 16401 · 输出 2184 · 思考 1607 · 缓存 64510",
    "quotaUsed": { "fiveHour": 1, "weekly": 0 },
    "quotaUsedText": "这一条用了 5 小时窗口 1%、每周 0%"
   },
   "quota": "5 小时窗口剩余 93%，每周剩余 95%，AI Credits 0", "quotaAt": "…"
  }
 }
}
```

字段含义：

- `model` / `effort`：房间里这一席当前选定的型号和档位。`lastRun.model` / `effort`：最近一次运行回执里记录的型号和档位（三席都核对过应答型号，不符的回复不会采用）。
- `state`：`idle` 还没跑过；`replying` 正在回复；`done` 最近一次已收到回执；`blocked` 发送前被拦下（额度、登录、型号不符等）；`interrupted` 中断待核对；`skipped` 讨论轮里没参与。
- `routing`：自动分派进行中时，判断用的席位、型号、档位（默认 Claude Haiku 5.5，low）。分派这一步不单独记派发，所以不会出现在 `lastRun`。
- `tokens`：这一条回复的 token 数，`{ input, output, thinking, cacheRead }`，都是数字（目前只有基米氖报告，其余席为 `null`）。`quotaUsed`：这一条用掉的订阅额度百分点，`{ fiveHour, weekly }`（发送前后各读一次额度相减，按 1% 取整，很短的回复可能是 0）。`tokensText`、`quotaUsedText` 是同样内容的一句话，给人看。
- `runFile`：官方客户端自己写的这次会话记录的绝对路径。Claude 和 Codex 的已用真实记录核对过存在；Codex 按日期目录查找，找不到时为 `null`。

## 4.1 Pacer Plus 回复后的更正（2026-12-02）

Pacer Plus 那边核对后指出：

- **B 比原来写的大**：Pacer Plus 只经由自己的本机服务读桌面版的 `~/.gemini/antigravity`，完全没有读 `antigravity-cli` 的代码（全局的那份也不读）。所以 B 是新写一个读取器，不是加一个目录；`conversations/<id>.db` 的格式还没看。
- **私有目录里有一个登录令牌文件**（agy 自己写的）。任何读取器都不能碰它；AI Room 也从不读它。
- **D 目前不支持**：Pacer 的进度服务只认 `PACER_CODEX_PROGRESS_OWNER` 一个环境变量。
- **E**：已经接上（见第 2 节 Claude 一行）。原来缺的启动参数是：Claude Code 里的 Pacer 进度服务是 `python -S ~/.claude/pacer/plugin/pacer/progress_mcp.py --home ~/.claude`（插件登记的安装目录在磁盘上不存在，实际脚本在 `~/.claude/pacer/plugin/pacer/`）。
- Pacer Plus 建议先做 A 和 C，不动 AI Room，也不碰私有目录。

AI Room 这边因此做了：**活动文件里每席的 `lastRun` 多了 `tokens` 和 `quotaUsed`**（按 Pacer Plus 的要求是数字，句子放在 `tokensText`、`quotaUsedText`）。基米氖的回执现在带上 agy 报告的本条 token 数（输入、输出、思考、缓存）和发送前后两次读额度算出的“这一条用了 5 小时窗口 x%、每周 y%”。这样 Pacer Plus 做 A 时就能拿到基米氖每条回复的用量，B 可以缓一缓甚至不做。

## 4.2 用来做完成通知的字段（2026-12-02）

Yan 决定任务完成时的通知由 Pacer Plus 来发。活动文件为此多了：

- `finished`：最近一个结束的任务，`{ "taskId": "…", "state": "completed" | "aborted" | "interrupted", "at": "…" }`。`at` 变了就是又有一个任务结束了；`state` 不是 `completed` 时值得提醒得更醒目些。
- `waiting`：等 Yan 处理的东西，`{ "approvals": 0, "plan": false, "worktrees": 0 }`：等批准的操作数、有没有写好等批准的计划、等合并或丢弃的任务 worktree 数。任何一项大于 0（或为 true）都可以提醒。
- 每席 `lastRun` 里的 `contextUsed`（数字，tokens）和 `contextWindow`（数字，Claude 和 Codex 有，基米氖为 null）：这一席当前会话用了多少上下文。

## 4.3 后来加的字段和运行记录（2026-12-02）

**活动文件新增：**

- `rooms`：每个房间一项，`{ "id", "name", "current", "open", "busy", "task": { "id", "state", "scope", "seat" } | null, "queue", "waiting": { "approvals", "plan", "worktrees" } }`。AI Room 开着时所有房间都在后台运行，`busy` 为 true 就是那个房间有任务在跑。
- `waiting.checks`：等另一席验收或验收没通过的任务数。
- 每席 `web`：这一席是否开了联网。每席 `live`：正在回复时是 `{ "opId", "startedAt", "chars" }`（`chars` 是已经收到的字数，不是文字），否则为 null。
- `lastRun.creditsUsed`：这一条用掉的 AI Credits（基米氖；其余为 null）。`lastRun.quotaUsed` 现在精确到 0.01 个百分点。

**运行记录 `runs.jsonl`**（和活动文件在同一个文件夹，权限 600，每次运行结束追加一行；超过约 4 MB 时旧的移到 `runs.1.jsonl`）。不含消息正文。一行的样子（字段都在，值是示意；实际每条记录占一行）：

```json
{"schema":"airoom-run/1","at":"2026-12-02T14:20:31.512Z","room":{"id":"first","name":"测试记录"},
 "seat":"neon","client":"antigravity-agy","opId":"…/neon","taskId":"…","scope":"single",
 "state":"done","model":"gemini-4-neon-high","effort":"high",
 "sessionId":"032732cd-…","runFile":"/Users/<你>/…/state/seats/neon/home/.gemini/antigravity-cli/conversations/032732cd-….db",
 "startedAt":"2026-12-02T14:19:58.101Z","finishedAt":"2026-12-02T14:20:31.512Z","durationMs":33411,
 "access":"text","web":false,
 "tokens":{"input":18797,"output":2822,"thinking":2617,"cacheRead":13468},
 "quotaUsed":{"fiveHour":0.34,"weekly":0.08},"creditsUsed":0,
 "contextUsed":18442,"contextWindow":null,
 "quota":"5 小时窗口剩余 90%，每周剩余 93%，AI Credits 0","steps":1,"changedFiles":0}
```

- `state`：`done` 回复被房间采用；`failed` 发出去了但回复没被采用；`stopped` 被 Yan 停下。发送前就被拦下的（额度、登录、型号不符）没有发出，不记在这里，看活动文件的 `state: "blocked"`。
- `tokens`：这一次运行自己的数。基米氖的是这一轮每次模型调用相加（agy 最终结果里的数是整个会话累计，AI Room 不用它）。Claude、Codex 目前为 null。
- `quotaUsed`：这一条用掉的订阅额度，单位是百分点，精确到 0.01；`creditsUsed`：用掉的 AI Credits。都只有基米氖有。额度是前后两次读数相减，同一个 Google 账号在别处同时使用会算进来；窗口正好在这期间刷新时为 null。
- `contextUsed` / `contextWindow`：会话的上下文用量和窗口大小（tokens）。基米氖没有窗口大小（agy 不报告）。
- `steps`：这一次运行里记进“动手记录”的步数（读写文件、命令、搜索、进度上报）；`changedFiles`：改了几个文件。

## 4.4 直接读账本（可以，但不建议依赖）

`room.sqlite` 现在是 WAL 模式，房间开着时用只读方式打开即可（比如 `sqlite3 -readonly room.sqlite "select body from events order by seq desc limit 5"`）；每行 `body` 是一条 JSON 事件，里面有消息正文。只有一个写入者这件事由同目录的 `room.lock` 保证，读取不受影响；不要往里写。事件的字段是 AI Room 内部用的，可能变化，所以稳定的接口仍然是活动文件和 `runs.jsonl`。

## 4.5 对 Pacer Plus 回复里五点的处理（2026-12-02）

| Pacer Plus 提的 | AI Room 这边做了什么 |
|---|---|
| 1. 基米氖的进度到不了 Pacer | 三席报告给 Pacer 的百分比现在都由房间转进活动文件：`seats.<席>.progress = { "percent", "at", "opId" }` 是这一席在当前房间这一次（或上一次）运行里最新的百分比，下一次运行开始时清空；`seats.<席>.running.progress` 是它正在回复时的百分比，不管在哪个房间。真实验证里三席都是 0 和 100 |
| 2. 用量只有“最近一次”，而且三席都是空的 | 每席多了只增不减的 `totals = { "runs", "tokens": { "input", "output", "thinking", "cacheRead" }, "quotaUsed": { "fiveHour", "weekly" }, "creditsUsed" }`，是这一席在所有房间里被采用的回复的累计；漏读几次也不会丢。逐次的数字在 `runs.jsonl`。之前是空的有两个原因：活动文件只反映当前房间（当时是没有新格式回执的“日常”），以及 Claude、Codex 还没有记 token。现在 Claude、Codex 的回执也带这一轮的 token 数。额度占比和 credits 仍然只有基米氖有。基米氖在改成按轮计数之前的旧回执不计入 token 累计（那些数是会话累计，会算多） |
| 3. 没有存活信号 | 顶层多了 `process = { "pid", "startedAt" }` 和 `closedAt`。进程活着文件就是当前的；AI Room 正常退出时把 `process` 置空、写上 `closedAt`，并把“正在回复”改成“中断”；崩溃时文件停在原样，但 `pid` 已经不在了 |
| 4. `finished` 信息太少 | `finished` 现在是所有房间里最后结束的那个任务：`{ "taskId", "state", "at", "seq", "scope", "seats", "answered", "room": { "id", "name" }, "link" }`，后台房间里结束的任务也会写；每个房间自己最后结束的任务在 `rooms[i].finished`。仍然不带消息正文 |
| 5. `waiting` 只能提醒，没有跳转链接，也不能代答 | 应用登记了 `airoom://` 链接：`airoom://room/<房间 id>` 切到那个房间，`?show=waiting` 到等你处理的地方，`?show=board` 到看板。活动文件里直接给出：`waiting.link`、`rooms[i].link`、`rooms[i].waitingLink`、`finished.link`。链接只能切换显示，不能发送或批准。**代答批准没有做**：批准是 Yan 对改文件和跑命令的把关，要不要让别的应用替他点，由 Yan 决定 |

## 5. 建议 Pacer Plus 这边做的（按推荐顺序）

A. **读活动文件和 `runs.jsonl`**：按 `seats` 显示三席各自的型号、档位、状态和额度，按 `rooms` 显示哪个房间在跑、哪个在等人；每次运行的 token、耗时、额度从 `runs.jsonl` 读（跟着文件末尾读新行即可）。文件不存在就说明 AI Room 没开过新版本。

B. **（不再需要）给 agy CLI 写读取器，读基米氖席的私有 HOME**（基米氖每次运行的数据已经在 `runs.jsonl` 里）：`<stateDirectory>/seats/neon/home/.gemini/antigravity-cli/`。这是新写一个读取器（见 4.1）。只读 `conversations/`，不要碰目录里的登录令牌文件，也不要往里写。活动文件里已经有基米氖每条的用量，先看够不够。

C. **识别 Codex 和 Claude 的 AI Room 会话**：Codex rollout 里的工作目录是 `…/AI Room/state/seats/codex（以前是 …/p1/live/state/seats/codex）`；Claude 的项目文件夹名以 `-p1-live-state-seats-claude` 结尾。也可以用活动文件里的 `sessionId` 精确对上。

D. **给进度上报带上来源**（需要两边都改）：Pacer 的 MCP 进程读取环境变量 `AIROOM_SEAT`、`AIROOM_ROOM`、`AIROOM_OP`。AI Room 这边 Codex 席可以用 `-c mcp_servers.pacer_progress.env.AIROOM_SEAT="codex"` 传入；基米氖席可以把私有 HOME 里的插件从链接改成带环境变量的副本。Pacer 这边先支持，AI Room 再接。

E. **Claude 席的进度环**：已接上（第 2 节）。真实验证（房间记录 #391–#396）：Claude 席报告了 5%、50%、100%，Pacer 自己的 `~/.claude/pacer/events.jsonl` 里有这一席会话的 metadata、三次 toolStart 和这三条 progress。进度环在岛上的显示请 Pacer Plus 那边再看一眼。

不建议：依赖 `room.sqlite` 的内部格式（现在能读，见 4.4，但字段会变）；让 AI Room 放弃私有 HOME（会把全局插件和其他 MCP 一起放进来）。

## 6. 怎么验证

1. 打开 AI Room（`p1/live/app/build/AI Room.app`），切到“测试记录”房间。
2. `cat ~/Library/Application\ Support/AI\ Room/activity.json`，看到三席和当前房间名。
3. 在房间里点名一席发一条不含私人数据的测试消息；回复期间该席 `state` 是 `replying`，结束后是 `done`，`lastRun.runFile` 指向的文件存在。
4. Pacer Plus 里应能看到这一席的型号和运行数据；基米氖席的数据来自私有 HOME。

## 7. 相关文件

- `p1/live/activity.mjs`：活动文件的生成和写入。`p1/live/runs.mjs`：运行记录。
- `p1/live/providers/neon/seat.mjs`：私有 HOME（`preparePrivateHome`）、Pacer 放行规则。
- `p1/live/providers/codex/seat.mjs`：MCP 逐个关闭、`allowedMcp = ['pacer_progress']`。
- `p1/live/providers/claude/send.mjs`：Claude 席的启动参数。
