# Fanout

将同一个 query 发给不同 agent（Claude Code、Codex、Cursor、Antigravity 里的），收集回答让它们 review 并打分。

[English](README.md)

![看板](docs/images/board.webp)

## 动机

> 难以阅读：（之前）某些 agent 的输出比较琐碎和工程化。最初我会花很多时间去读他的回复，比如理解代码结构，但 agent 很容易为了一个需求大幅修改代码，而人的精力有限。
>
> 集思广益：发现实验结果不符合预期，需要理解原因时，单个 agent 提供的思路可能 biased。以往的工作流是把提示词粘帖给多个 agent，然后自己阅读并判断，但这也完全可以自动化。
>
> 文字是 project 的 gradient。我们收集多个 gradient，weight, concat, mask 再加起来 step()

## 做什么

- **分发**：一个 query 发给你选的每个 agent。agent 就是某个 App 里的某个模型，比如 Claude Code 里的 Opus、Codex 里的 GPT、Antigravity 里的 Gemini。每个 agent 有自己的 Workspace 文件夹，自动开跑，之后在各家 App 里接着聊。
- **追问和插话**：下一轮发进每个 agent 原来的会话；还在跑的，也可以把一句话插进它当前这一轮。
- **review**：一个 agent 读完全部回答（默认匿名、打乱顺序），写出它心目中最好的综合答案 `answer.html`（自包含网页），给每个回答打 1–10 分（`scores.json`），再猜每份是谁写的。
- **meta review**：再派一个 agent 读完全部回答和全部 review，说说它的看法，然后自己回答这个问题；它还会写一份链接到原始材料的交接文档。
- **自动流程**：可以设成全部答完就开始 review，review 写完再开始 meta review。
- **看板**：本机网页 `http://127.0.0.1:7788`，上面有：
  - 每个 agent 的实时状态和各家额度；
  - 每一轮的评分表；
  - Arena：在所有 Task 上给每个「App 里的模型」算 Bradley–Terry 评分。
- **提示词存档**：你发出的每条提示词（只有你写的字）另存一份到项目公共上下文的 `Z_Prompts/` 里，前提是项目有这样一个文件夹。

## 名字

![fan-out = 3, fan-in = 3](docs/images/fan-out-fan-in.webp)

名字来自数字电路：一个输出同时接到多个输入叫扇出（fan-out），多个输入汇到一个门叫扇入（fan-in）。fanout 把一个 query 扇出给很多 agent，再把它们的回答扇入成一个判断。

## 怎么拉起每个 agent

| App | 第一轮 | 之后 |
| --- | --- | --- |
| Claude 桌面版（Code 标签） | `claude --bg`（桌面版自带的 CLI），指定模型、effort 和权限模式 | 交给 Code 标签（`claude stop`，再打开 `claude://resume?session=…`） |
| Codex 桌面版 | fanout 自己起 `codex app-server`（桌面版自带的二进制）：`thread/start` + `turn/start`，effort 按 agent | 交给桌面版：`codex://threads/<id>` 打开 |
| Cursor | `cursor <workspace>` 打开绑定这个文件夹的草稿，再经 DevTools 选模型、粘贴提示词、发送 | 一开始就在 Cursor 里 |
| Antigravity | 它自己的本机 language server：`StartCascade`（工作目录 = workspace）+ `SendUserCascadeMessage`（指定模型），建在 Project「fanout/<Task>」里 | 一开始就在 Antigravity 里 |
| 任意 | **预填**：打开 workspace，提示词准备好，你自己选模型、发送 | App 里 |

状态是读各家自己的本机数据得来的：Claude 的 transcript、Codex 的 rollout、Cursor 的状态库、Antigravity 的 language server。

## 需要什么

- Linux 桌面，GNOME。开发环境是 Ubuntu，用到 `gio`、`.desktop` 启动项，以及靠 `python3` 加 PyGObject 发的 GNOME 通知。
- Node.js 22.13 或更新，没有 npm 依赖。
- 想用哪几家，就装好哪几家并登录：Claude 桌面版、Codex 桌面版、Cursor、Antigravity（snap）。没装的那家不会被用到，看板上会变灰。

## 开始

```bash
git clone https://github.com/Mike31nb-cuhk/Fanout.git
cd Fanout
npm test
```

1. **Roster**：把 `roster.example.json` 复制成 `roster.json`，列出你的 agent：id、名字、App、模型、effort。没有 `roster.json` 时用示例。
2. **Claude**：要用 Claude 的话，先 `claude auth login` 一次。后台第一轮用的是 CLI 自己的登录。
3. **调试端口启动项**：`node bin/fanout.mjs setup`。它会装好带本机调试端口的 Cursor 和 Antigravity 启动项（29229、29230，只监听 127.0.0.1），再加一个 fanout 自己的应用入口。然后完全退出 Cursor 和 Antigravity，从应用菜单重新打开。`setup --undo` 全部撤销。
4. **打开看板**：`node bin/fanout.mjs`，它会启动本机服务并打开看板。想少打几个字，可以加个链接：`ln -s "$PWD/bin/fanout.mjs" ~/.local/bin/fanout`。

## 命令行

```bash
fanout                                   # 服务没在跑就启动，然后打开看板
fanout send -t Demo -a opus,codex --attach paper.pdf "…"
fanout send -t Demo -f query.md --review fable,opus --meta carbon   # 带 review → meta review 自动流程
fanout followup Demo "…"                 # 下一轮，发进每个 agent 自己的会话（--steer：还在跑的也插进去）
fanout add Demo -a astra                 # 同一个 query 发给这个 Task 还没有的 agent
fanout review Demo -r opus --wait        # 对全部回答做一次 review（--round 2：只看第 2 轮）
fanout meta Demo -r opus                 # 对回答和已完成的 review 做一次 meta review
fanout quota | doctor | stop | setup [--undo]
```

一个 Task 放在 `<父目录>/<Task>/`：
- 每个 agent 一个 workspace（`<Task>-<agent>/`），附件复制进 `_inputs/`；
- 另有 `query.md` 和 `task.json`；
- review 和 meta review 各有自己的文件夹，放在旁边（`<Task>-review/`、`<Task>-meta/`）。

## 注意

- **非官方**：fanout 通过各家的 CLI、本机接口、调试端口和数据文件驱动这些 App。这些都是未公开的内部细节，App 一更新就可能失效。`spikes/` 里的脚本能对着已安装的版本把每个技巧重新验证一遍，`fanout doctor` 检查前提条件。某个技巧失效时用预填：workspace 和提示词照样准备好。
- **调试端口**：Cursor 或 Antigravity 开着调试端口时，本机任何以你身份运行的程序都能操作那个窗口。端口只监听 127.0.0.1。
- **仓库以外会写的东西**：
  - Task 文件夹；
  - `~/.config/fanout/`（状态、日志）；
  - 上面那些启动项；
  - 每个 Claude workspace 里的 `.claude/settings.json`；
  - `~/.codex/config.toml` 里的信任条目；
  - Antigravity 里名为 `fanout/<Task>` 的 Project。

  `fanout clean` 用来归档测试会话。
- **条款**：这样用各家 App 是你自己的决定，请自行确认各家的使用条款。

## 更多

- [docs/internals.zh-CN.md](docs/internals.zh-CN.md)：完整说明和逆向笔记。
- [UBIQUITOUS_LANGUAGE.md](UBIQUITOUS_LANGUAGE.md)：术语表。
- **[Desk](https://github.com/Mike31nb-cuhk/Desk)** 是 fanout 的姊妹项目，一个会话查看器：记录所有正在运行的 session，维护优先级。

## 许可

[MIT](LICENSE)
