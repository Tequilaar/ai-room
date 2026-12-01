# 基米氖席

接入在 `seat.mjs`，走官方 `~/.local/bin/agy` 的 stream-json 模式，沿用这台 Mac 上 agy 已有的 Google 登录。没有使用 ACP：ACP 有单独的登录入口，可能需要另登一次。

- **启动**：`agy --input-format stream-json --output-format stream-json --model <型号> --effort <档位> --sandbox --disable-slash-commands --settings '{"useG1Credits":false|true}'`，接续时加 `--conversation <编号>`。agy 型号编号里带档位（如 `gemini-4-neon-high`），两者必须一致。
- **发送前**：agy 在读到任何消息之前回报会话编号和型号；型号与手选不一致就不发送。要接续的会话不存在时，改开新会话。
- **工作目录** `p1/live/state/seats/neon/` 里有一份插件排除清单，让全局插件（如 `codex-pacer`）不进入这一席的会话；只读插件目录名，不读内容。
- **核对**：只接受用户输入、回复、结束和续聊时插入的系统说明这几种步骤；出现工具、被拒操作、出错或其它会话的回执，回复都不采用。
- **型号目录**来自 `agy models`，只列出带档位的编号。
- **credits**：房间的设置作为本次会话的 `useG1Credits` 传入。agy 输出里没有计费或额度读数，无法事后核对。

agy 的工具关不掉（启动时报告约 60 个），只能在出现工具调用时弃用回复。
