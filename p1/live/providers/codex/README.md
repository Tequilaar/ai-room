# Codex 席

接入在 `seat.mjs`，启动 ChatGPT 桌面应用内置的官方 `codex app-server`（`/Applications/ChatGPT.app/Contents/Resources/codex-cli/CodexCLI.app/Contents/MacOS/codex`），以换行分隔的 JSON-RPC 通信。

- **启动参数**强制 ChatGPT 登录、关掉通知，把 `~/.codex/config.toml` 里除 `pacer_progress` 以外的 MCP 服务器逐个设成 `enabled=false`，并关闭 shell、统一执行、插件、应用、浏览器、电脑操作、图像、多代理、记忆、目标、快速模式等功能开关。
- **被点名时**读取账号类型和订阅计划（必须是 ChatGPT 个人订阅）、额度窗口、型号目录和 `mcpServerStatus/list`（还开着带工具的其他 MCP 就不发），都不产生模型请求。
- **建会话**用只读沙箱、`approvalPolicy: never`；会话回报的型号和档位必须与手选一致才发送。接续用 `thread/resume`，失败就开新线程。
- **核对**：被改派型号、出现工具调用或审批请求、本轮出错，回复都不采用；房间收到的审批请求一律拒绝。
- **桌面端记忆**（房间里的开关，默认关）：关着时启动参数关掉记忆功能，发送前用 `config/read` 核对 `features.memories` 为关。打开时不关记忆功能，另加 `memories.generate_memories=false`、`memories.use_memories=true`，核对这三项；连接时申请实验接口，建会话后用 `thread/memory/read` 读这个会话用的记忆摘要，读不到就不发，回执记 `desktopMemory` 和摘要字数 `memoryChars`。回复带 `memoryCitation` 时动手记录只写引用了几处。
- **credits**：关闭时额度窗口用到 95% 就在发送前停下，本轮前后 credits 余额有变化的回复不采用；开启后两项都放行，余额变化记进回执。
- **回执里的读数**：登录方式、计划、额度窗口前后用量、是否持有 credits、余额是否变化。

**文件权限。** 可读或可读写时，命令行工具（`shell_tool`、`unified_exec`）重新打开，线程的工作目录设为房间的工作文件夹。可读用只读沙箱；可读写用 `workspace-write`，可写目录只有工作文件夹，不联网。命令执行和文件改动都记进动手记录；改动工作文件夹以外文件的回复不采用，只读席位真的改了文件也不采用。真实测试里 Codex 拒绝往文件夹外写。

**Pacer。** 你的 Pacer 会让 Codex 在多步任务里调用 `pacer_progress.report_progress` 报告进度百分比。这一个调用被放行并记进动手记录，其它 MCP 调用照旧让回复作废。`-c mcp_servers={}` 去不掉配置文件里的服务器，所以改成逐个关闭（#209–210 真实验证）。

**先问我的一档**（`ask`）：`workspace-write` 沙箱加审批策略 `untrusted`。`item/commandExecution/requestApproval` 和 `item/fileChange/requestApproval` 由房间转成批准卡片；工作目录或改动路径在文件夹以外、要联网的请求直接回 `decline`。其他档位收到任何审批请求都照旧停下这一轮。真实验证 #235–#246。

**固定文件夹和项目**：每个会话的工作目录都是 `~/Library/Application Support/AI Room/AI Room 席位`（不在任何 git 仓库里）。ChatGPT 桌面端只按它自己的项目清单归类：对话的工作目录正好是哪个项目的文件夹，就列在哪个项目下，其余的都在“最近”里。别的程序通过 app-server 建的项目，桌面端不显示（2026-12-02 这一席自己建过一个，桌面端看不到，已在 12-03 撤掉）。所以这一席不建项目：要在桌面端把这个文件夹加成项目，由 Yan 加一次（名字随意，建议“AI Room 席位”）。12-03 已经加好，并且置顶了：这个版本的桌面端只把置顶项目的对话收在项目底下，没置顶的项目里的对话仍列在“最近”里。桌面端还自己记着一份“不属于任何项目”的名单，名单上的对话要用它自己的“移到项目”（拖到项目上）才挪得出来。这一席也按文件夹找到这个项目：新会话用 `thread/start` 的 `projectId` 直接建在里面，接续的旧会话不在里面就用 `thread/metadata/update` 挪进去，以备桌面端以后改按项目登记归类。没找到项目时，会话照常建、照常发。项目接口属于 app-server 的实验接口，所以这一席的连接一律申请实验接口。房间的工作文件夹作为可写目录（`writableRoots`），并写进这一席的说明；命令在固定文件夹或工作文件夹里运行都可以，改动只能在工作文件夹里。

**只回文字**也用审批策略 `untrusted`：命令或改文件都要先请求，这一席自己回 `decline`，什么都不执行，回复照常采用；真执行了的话这一条作废（#311–315）。

**中途补充**用 `turn/steer`（带 `expectedTurnId`），补充的话加进正在进行的这一轮（#248–#253）。

**取消**发 `turn/interrupt`，等 `turn/completed` 回报 `interrupted` 后记一条“已停止”提示。

每次点名的会话会出现在 Codex 自己的会话记录里。

**网页搜索。** Codex 自带的网页搜索不走审批，所以不能靠拒绝请求来拦：启动时用 `-c web_search="disabled"` 在配置里关掉，建会话时再带一次，发送前用 `config/read` 读回核对，不是 `disabled` 就不发。这一席的联网开关打开时改为 `live`，搜索记进动手记录（“搜索网页：……”）。命令的沙箱始终没有网络。真实验证：开着时搜了网页（#456–#461）；关着时被要求搜索，回答“没有网页搜索工具”（#462–#467）。

**预测下一句**（房间选了由 Codex 预测时）。做法照官方应用的旁路生成：回复采用后，`thread/fork` 带 `experimentalPredictionMode: true`、`ephemeral: true`、`excludeTurns: true` 分叉出一个临时副本，在副本上 `turn/start` 一次（low 档，`outputSchema` 限定只回 `{"next": "…"}`），读到回答就 `thread/unsubscribe`。副本继承原会话的上下文，原会话里没有这次请求，也不留会话文件。这是 app-server 的实验接口，所以只有在这种情况下 `initialize` 才声明 `experimentalApi: true`。副本提出的任何审批请求都没人答复，等于拒绝；30 秒没结果就不给。真实验证 #485–#491。这个版本的 `thread/prediction/request` 还没有实现（它自己的报错这么说），所以没有用它。

**token 和进度。** 回执带这一轮的 token 数：每次模型调用后 `thread/tokenUsage/updated` 里 `last` 的数相加，缓存读取（`cachedInputTokens`）从输入里分出来单列。Pacer 的进度百分比同时交给房间。
