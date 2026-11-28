# Ubiquitous Language

fanout 的领域词汇。代码、界面、文档和对话里都用这些词；中文行文里「分发」「会话」分别对应 **Dispatch**、**Session**。

## 分发什么、发给谁

| Term | Definition | Aliases to avoid |
| --- | --- | --- |
| **Task** | 一次分发：一个名字、一个 **Query**、一组 **Agent** | run, job, project |
| **Query** | 用户输入一次的文字（附件清单追加在末尾），原样发给每个 **Agent** | prompt, 消息, message |
| **Agent** | **Roster** 中的一项：**Host app** + 模型 + effort；它的 id 同时是 **Workspace** 名的后缀 | model, bot, worker |
| **Roster** | 可编辑的 **Agent** 列表（`roster.json`） | config, agent list |
| **Host app** | 运行 **Agent** 的 GUI 应用：Claude 桌面版（Code 标签）、Codex 桌面版、Cursor（glass Agents 窗口）、Antigravity | client, IDE, app |

## 放在哪里

| Term | Definition | Aliases to avoid |
| --- | --- | --- |
| **Task folder** | `<父目录>/<Task>/`，装着该 **Task** 的全部 **Workspace**、`query.md`、`task.json` | run dir, output dir |
| **Workspace** | 某个 **Agent** 在某个 **Task** 下专属的文件夹 `<Task>-<agentId>`，即它的 **Session** 的 cwd | repo, project, repository, folder |
| **Attachment** | 随 **Query** 一起提供的文件，复制进每个 **Workspace** 的 `_inputs/` | upload, file |

## 怎么发出去

| Term | Definition | Aliases to avoid |
| --- | --- | --- |
| **Dispatch**（分发） | 建好 **Workspace** 并为每个 **Agent** 启动 **Session** 的整个动作 | fan out, delegate, send, 发送 |
| **Session**（会话） | **Agent** 在 **Workspace** 里的对话：Claude 的 session、Codex 的 thread、Cursor 的 agent chat | thread, chat, conversation |
| **Route** | 启动 **Session** 的方式：`bg`（Claude）、`headless`（Codex）、`cdp`（Cursor）、`ls`（Antigravity，经它自己的 language server）；`prefill`（任何 **Host app**，由用户手动发送） | mode, method |
| **Add**（补充） | 把某个 **Task** 的 **Query** 发给它还没有的 **Agent**：同一个 **Task folder**、新的 **Workspace**、同一个 **Effort level** 和第 1 轮 **Attachment**，只补第 1 **Round** | 再分发, re-dispatch, 重试 |
| **Handoff** | 把在 GUI 外启动的 **Session** 交给 **Host app** 续聊：Claude 是导入 Code 标签，Codex 是在桌面版里打开 | import, transfer |
| **Status** | **Agent** 当前所处阶段：queued、dispatching、running、needs-input、idle、failed、manual | state, phase |
| **Subagent**（子代理） | **Agent** 在自己的 **Session** 里派出去的帮手，各有一个会话（Antigravity 的 `invoke_subagent`）。主 **Session** 派完可能先停下，等它们回报再接着写，所以还有子代理在跑时，这个 **Agent** 的 **Status** 仍是 running | 子 agent, worker, research track |
| **Round**（轮） | **Session** 里的一次一问一答：**Query** 是第 1 轮，每次 **Follow-up** 加一轮 | turn（只在说各 **Host app** 的实现时用） |
| **Follow-up**（追问） | 第一轮之后发进各 **Agent** 原 **Session** 的又一条消息，开启新的一 **Round**，沿用各 **Session** 的模型和 effort。Codex、Cursor 由 fanout 自动发送；Claude 的 **Session** 被桌面版持有，由用户粘贴发送 | 再分发, 续问, second dispatch |
| **Steer**（插话） | **Session** 的这一轮还在跑时发进去的一条消息，并入当前这一轮，不开新的 **Round**；和 **Follow-up** 共用一个输入框：空闲的 **Agent** 收到 **Follow-up**，还在跑的（明确选上时）收到 **Steer** | interrupt, inject, 打断 |
| **Effort level**（统一档位） | 一次 **Dispatch** 或 **Review** 共用的推理档位：low / medium / high / max，由各 **Host app** 换算成自己的档位（Codex 的 max 是 ultra，Cursor 取该模型就近的一档；**Roster** 里设了 `maxEffort` 的 **Agent** 以它为最高，如 astra 到 max 为止）；不选则用 **Roster** 默认 | reasoning, 思考强度, cheap |
| **Spike** | 针对已安装的 **Host app** 版本验证某个 hack 的小脚本，可重复运行 | test, probe, experiment |

## 评审

| Term | Definition | Aliases to avoid |
| --- | --- | --- |
| **Answer**（回答） | 一个 **Agent** 在其 **Workspace** 里的全部轮次（每轮的提问与最终回答）加上它产出的文件 | reply, output, 结果 |
| **Review**（评审） | 把一个 **Task** 的全部 **Answer** 交给一个 **Reviewer**，产出总结和 **Scorecard** 的过程与记录；每次针对一个 **Round**：第 1 轮评原始 **Query** 的回答，之后的轮次评对该轮 **Follow-up** 的回答，之前的对话作上下文 | evaluation, judge, 打分 |
| **Reviewer**（评审人） | 执行 **Review** 的 **Agent**，从 **Roster** 里选，像普通 **Agent** 一样被分发 | judge, grader |
| **Aggregate answer**（综合答案） | **Review** 的主要产出 `answer.html`（自包含的网页；早先的评审是 `answer.md`）：**Reviewer** 心目中最好的一份答案；提示词不规定写法 | summary, merged answer, 汇总 |
| **Scorecard**（评分表） | **Review** 的结果：每个 **Answer** 的 1–10 分和一句话理由，按分数排序，附总结 | ranking, leaderboard |
| **Workflow**（自动流程） | 一个 **Round** 开始时选好的后续步骤：全部 **Answer** 好了（或等满 2 小时）就发起所选 **Reviewer** 的 **Review**，**Review** 都写完（或等满 1 小时）再发起所选的 **Meta-review**，不用手动点 | pipeline, automation, 自动评审 |
| **Contestant**（选手） | 某个模型在某个 **Host app** 里：同一个模型在不同 **Host app** 里是不同的选手（harness 不同） | model, player |
| **Arena** | 跨所有 **Task** 汇总每个 **Contestant** 第 1 轮表现（Arena 分、纯实力、平均分、名次、用时）和每个 **Reviewer** 评审习惯的页面 | leaderboard, ranking |
| **Strength**（纯实力） | **Arena** 分换成的百分比：和全场其他 **Contestant** 在同一道题上各比一次，平均能赢的比例；全场平均 50%，不受题目难易影响 | 胜率, win rate, 实力 |
| **Score stats**（评分统计） | 一个 **Round** 所有带 **Scorecard** 的 **Review** 合起来：每个 **Agent** 的平均分、名次和各评审给的分；评审人给自己同一个模型打的分算自评，另算一列不含自评的平均 | leaderboard, 总分 |
| **Meta-review**（总评） | 一个 **Agent** 读完一个 **Round** 的全部 **Answer** 和已完成的全部 **Review** 后，先说看法、再回答这一轮的问题（最终答复）；提示词不规定口吻。实名，fanout 把它的回答存成 `META_REVIEW.md`；回答之前先写 **Handoff doc** | meta evaluation, 二次评审, 汇总 |
| **Handoff doc**（交接文档） | **Meta-review** 回答之前写的 `HANDOFF.md`：按用户的 handoff skill，总结这一轮收集到的全部信息，链接到原始材料，同样的材料只链接一份；给接手的人或 **Agent** 用 | handoff, 交接, briefing |
| **Blind review**（匿名评审） | **Answer** 以打乱顺序的字母呈现给 **Reviewer**，评完再映射回 **Agent** | anonymous mode |
| **Author guess**（猜作者） | **Blind review** 里 **Reviewer** 在打分之后，从参赛模型名单中为每个 **Answer** 猜的作者；与真实对应比较得出「猜中 x/N」和是否认出自己 | attribution, identification |

## 工作台

| Term | Definition | Aliases to avoid |
| --- | --- | --- |
| **Desk**（工作台） | 列出从 **Work start** 起四家 **Host app** 里所有 **Session** 的页面（`node bin/desk.mjs`，可铺在副屏当壁纸）；下方的终端面板能看、能回复所选 **Session** | 看板（那是 fanout 的 **Task** 页面）, dashboard |
| **Work start**（开工时间） | 最近一次 **Away** 结束、用户回来的时刻；没有记录时是这次开机；用户可手动改 | 上班时间, session start |
| **Away**（离开） | 至少 30 分钟没有键鼠输入、锁屏或关机的一段时间 | idle（单指 GNOME 的空闲计时）, break |
| **Session status**（会话状态） | **Desk** 上一个 **Session** 的状态：needs-input（等我回答）、unseen（跑完未看）、running（运行中）、idle（空闲） | Status（那是 **Agent** 在 fanout 里的阶段） |
| **Tier**（等级） | **Desk** 上 **Session** 所在的区：婆罗门（tier0）、刹帝利（tier1）、吠舍（用户自己开的，默认）、首陀罗（fanout 的，默认）；拖进哪个区就是哪级，决定提醒的力度。fanout 的 **Task** 可以整个拖（之后的 **Session** 也跟着），也可以单拖其中一个 **Session** | 优先级, 正事/副业, 红旗 |

## Relationships

- 一个 **Task** 有且仅有一个 **Task folder**，包含 1 个 **Query** 和 N 个 **Agent**；N 可以靠 **Add** 增加，但 **Agent** 不会从 **Task** 里移除。
- 每个 **Agent** 属于且仅属于一个 **Host app**；在一个 **Task** 里有且仅有一个 **Workspace**。
- 一个 **Workspace** 里通常只有一个 **Session**；重试会新开 **Session**，旧的记入 `previous`。
- 每种 **Route** 只属于一个 **Host app**，`prefill` 除外。
- 只有 GUI 外启动的 **Route**（`bg`、`headless`）需要 **Handoff**；`cdp`、`prefill` 的 **Session** 本来就在 **Host app** 里。
- 一个 **Task** 可以有多次 **Review**；每次 **Review** 有一个 **Reviewer**、一个自己的 **Workspace**（`<Task>-review[N]`）和至多一张 **Scorecard**。
- **Scorecard** 只覆盖已经开始了 **Session** 的 **Agent**；没有作答的 **Agent** 被列为未作答，不打分。
- 一个 **Task** 可以有多次 **Follow-up**；每次只发给当时 **Session** 空闲的 **Agent**，不新建 **Workspace** 或 **Session**。
- **Answer** 包含全部 **Round**；一次 **Review** 只看到它所评的 **Round** 为止，并标出那一轮。
- 一个 **Round** 可以有多次 **Meta-review**，每次读这一轮的 **Answer** 和当时已完成的 **Review**；它有自己的 **Workspace**（`<Task>-meta[N]`），由 **Reviewer** 一样的方式分发。

## Example dialogue

> **Dev：** 「**Dispatch** 一个 6 个 **Agent** 的 **Task**，Claude 那两个会直接出现在 Code 标签里吗？」
>
> **Domain expert：** 「不会。Claude 走 `bg` **Route**，第一轮在后台跑；等它 idle 了才做 **Handoff**，导入 Code 标签。Cursor 走 `cdp`，**Session** 从一开始就在 glass 窗口里。」
>
> **Dev：** 「那 Codex 呢？它的 **Session** 也要 **Handoff** 吗？」
>
> **Domain expert：** 「要。`headless` 的第一轮由 fanout 自己的 app-server 跑完，再在桌面版里打开。**Spike** S3 证明线程在第一轮之前不写盘，所以没法让桌面版自己跑第一轮。」
>
> **Dev：** 「如果某个 **Agent** 的 hack 失效了？」
>
> **Domain expert：** 「它的 **Status** 变成 failed，看板上点『改用预填』就切到 `prefill` **Route**：**Workspace** 和 **Query** 都已就绪，用户自己在 **Host app** 里按发送，检测到 **Session** 后 **Status** 回到 running。」

> **Dev：** 「第一轮看完，想让所有 **Agent** 在原来的 **Session** 里接着回答呢？」
>
> **Domain expert：** 「发一个 **Follow-up**，开启第 2 **Round**。Codex 和 Cursor 由 fanout 直接送进原 **Session**；Claude 的 **Session** 导入后被桌面版占着，fanout 只能依次打开它们、把追问放进剪贴板，由用户粘贴发送。」

## Flagged ambiguities

- 「消息 / query / prompt」指的都是 **Query**。代码里「prompt」只用于各 **Host app** 自己的参数名（如 Codex 深链的 `prompt=`）。
- 「workspace / project / repository / 文件夹」统一为 **Workspace**。Codex 把它登记为 Project、Cursor 显示为 Repository——这两个词只在描述该 **Host app** 的实现细节时出现。
- 「thread / chat / 会话」统一为 **Session**（会话）。Codex 的 thread id、Cursor 的 composer id 都是 **Session** 的标识。
- 「发送」容易同时指整个 **Dispatch** 和单个 **Agent** 的第一条消息：整体叫 **Dispatch**，单个叫「启动 **Session**」。
- 「导入」只是 Claude 的 **Handoff** 实现方式，不要用来泛指 **Handoff**。
- 单说「handoff」指 **Handoff**（把 **Session** 交给 **Host app**）；总评写的交接文件叫 **Handoff doc**（交接文档）。
- 看板上这几样直接写英文：**Answer** 写 answer，**Review** 写 review，**Meta-review** 写 meta review，执行的人写 reviewer、meta reviewer（2026-11-28 起）。中文文档里的回答、评审（汇总评审）、总评指的是同一回事。
- 「总结」有两层：**Review** 里的 `summary` 是评审人两三句结论；看完全部评审之后的叫 **Meta-review**（总评）。
- 「再分发」容易被理解成新的 **Dispatch**（新 **Task**、新 **Session**）；在原 **Session** 里继续叫 **Follow-up**（追问），这一轮还没完时插一句叫 **Steer**（插话），给同一个 **Task** 加 **Agent** 叫 **Add**（补充），失败的 **Agent** 重新启动 **Session** 叫重试。
