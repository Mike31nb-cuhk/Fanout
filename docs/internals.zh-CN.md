# fanout 详细说明

这里是 fanout 的完整用法和实现笔记。简介和安装见仓库首页的 [README](../README.md)（[中文](../README.zh-CN.md)）。fanout 靠各 Host app 未公开的内部接口工作，App 一更新就可能失效；下面「逆向笔记」里记的是当时核对过的版本。

一次输入 Query，分发给 Claude 桌面版、Codex 桌面版、Cursor、Antigravity 里的多个 Agent。每个 Agent 有自己的 Workspace，按指定的模型和 effort 自动开跑，之后在各家 GUI 里接着聊。词汇定义见 [UBIQUITOUS_LANGUAGE.md](../UBIQUITOUS_LANGUAGE.md)。

## 用法

```bash
fanout                       # 服务没在跑就后台启动，然后在浏览器打开 http://127.0.0.1:7788/
fanout start | stop          # 只启动/停止后台服务（日志 ~/.config/fanout/server.log）
fanout send -t WhatShouldIDo -p ~/Projects/Research -f query.md
fanout send -t Demo -a opus,codex --attach paper.pdf --wait "……"
fanout followup Investigate --wait "……"   # 追问：发进每个 Agent 的原会话（第 2、3…轮）
fanout review Investigate -r opus --wait   # 让一个 Agent 评审该 Task 的全部回答（--round 2：只评第 2 轮）
fanout clean [Task] [--yes]  # 归档测试会话（默认 ~/Projects/_fanout-spikes 下的；不加 --yes 只列出）
fanout organize <Task>...     # 把 Task 已有的 Antigravity 会话搬进 Project「fanout/<Task>」（新分发不用，本来就建在里面）
fanout quota                 # 三家的额度（Claude 5 小时/本周、Codex 本周；Cursor 只有计划类型 + 官网链接）
fanout doctor                # 检查三个 Host app 的前提条件与已验证版本
fanout setup [--undo]        # 安装/撤销 Cursor、Antigravity 调试端口启动项
fanout serve                 # 前台运行服务（调试用）
```

`fanout` 是 `~/.local/bin/fanout` → 本仓库 `bin/fanout.mjs` 的链接；仓库挪位置后要重建这个链接。
**Effort**：表单和 `-e low|medium|high|max` 选一个统一档位，各 Host app 自己换算——Claude 照用（max 即 max），Codex 的最高档是 ultra——但 Roster 里 `astra` 设了 `maxEffort: "max"`，最高只到 max，ultra 归单独的 `astra-ultra`（同一个 GPT-6.2 Astra，当作两个模型比较）；Cursor 按模型目录取对应档或就近的更高一档（GLM/Kimi 没有 medium → high）。不选就用 Roster 里各 Agent 的默认。

**额度**：看板顶部一直显示三家的额度（每 5 分钟刷新，点一下立即刷新），都不花 token——Claude 用 CLI 的本地 `/usage` 命令（`--no-session-persistence`，不留会话），Codex 用 app-server 的 `account/rateLimits/read`。Cursor 用它自带 CLI 的 `/usage`：fanout 在隐藏终端里启动已登录的 `cursor-agent`，输入 `/usage`，用一个迷你终端模拟器（`src/vt.mjs`）还原屏幕读出本月包含额度 / Auto / API 的用量和重置日，然后退出——不调用模型，也不碰任何令牌。前提是 CLI 登录过一次（`cursor-agent login`，路径见 `fanout doctor`）；没登录时只显示计划类型和 cursor.com 用量页链接。

**通知**：一个 Task 的所有 Agent 第一轮都结束（失败也算结束，等你手动发送的不算），或一次评审出了评分表，会弹 GNOME 通知；点「打开看板」（或点通知本身）跳到对应 Task。通知由 `src/notify_helper.py` 经 D-Bus 直接发给 GNOME——Ubuntu 给 `notify-send` 的 AppArmor 配置只允许 `Notify`，带按钮必需的 `GetCapabilities` 会被拒，而且 GNOME 只把点击信号发回发送通知的那条连接，所以由这个小助手发送并守着连接等点击（独立进程，服务重启后已弹出的通知仍可点）。fanout 发起的 Claude（后台 + 导入）和 Codex（headless）会话不会触发它们 app 自己的通知；Cursor 的会话在 Cursor 里跑，会按 Cursor 自己的设置提醒——只能在「设置 → 通知 → Cursor」里整体关闭。

`send` 在服务没起时也会自动在后台启动它。服务是独立进程，关掉终端不影响；Codex 的 headless 第一轮跑在服务进程里，所以 Codex 还在跑时别 `fanout stop`。`-e low` 适合试跑（旧的 `--cheap` 等价于它）；`--dry-run` 只打印将要建的目录。

目录结构：`<父目录>/<Task>/<Task>-<agentId>/`，Task folder 里另有 `query.md`（实际发出的 Query）、`task.json`（每个 Agent 的 Route、会话 id、Status）和 `.fanout/<agentId>.log`。附件复制到每个 Workspace 的 `_inputs/`，并在 Query 末尾列出。你发出的每条 Query、追问和插话还另存一份到项目的公共上下文：从 Task folder 往上（到家目录为止）找名字像 `public-context` 的文件夹（`A_public-context`、`PublicContext` 都算），存成它里面的 `Z_Prompts/<日期>_<Task>.md`。只存你写的字（不含附件清单），日期按本机时间；同一天同一个 Task 有几条时依次加 `_2`、`_3`，一次同时发成追问和插话的只存一份。评审和总评的提示词是 fanout 写的，不存；没有公共上下文的项目也不存。

## 一次性准备

1. `claude auth login`：后台 Session 用 CLI 自己的登录。
2. `node bin/fanout.mjs setup`，然后完全退出 Cursor、从应用菜单重新打开（DevTools 端口 29229，只监听 127.0.0.1）。Antigravity 同理（端口 29230），用来在「打开会话」时直接跳到那个会话；没开的话只把窗口切到前台。退出前先确认它里面没有会话在跑。
3. Roster 在 `roster.json`（没有时用仓库里的 [roster.example.json](../roster.example.json)；复制一份再改）：`id` 同时是 Workspace 后缀；改名时把旧 id 写进 `was`（如 `astra` 的 `"was": ["astra6.2"]`），命令行和自动流程里的旧 id 照样认得，看板上旧 Task 也按新名字显示（Workspace 文件夹和记录不改）；Cursor 的 `label` 必须和模型按钮上显示的文字一致（含推理档位，如 `GLM 5.3 Max`）。

## 补充 Agent（同一个 Query）

分发时漏选了、或者 Roster 里后来加了新模型：看板上「补充 Agent」勾上这个 Task 里还没有的 Agent，点「补充分发」（或 `fanout add <Task> -a astra,opus-agy`）。它们进 **同一个 Task folder**，各自新建 Workspace，收到同一份 `query.md`、同一个统一 effort 和第 1 轮的附件，所以之后的评审能和其他回答放在一起比较。只补第 1 轮：之前的追问不会补发。已经在 Task 里但失败了的 Agent 不用补充，点它卡片上的「重试」。

## 追问（在原会话里继续）

看板上 Task 标题下面有追问框（也可以用 `fanout followup <Task> [-a opus,astra] [--attach f] [--wait] "……"`）。追问发进每个 Agent **原来的会话**，是这个会话的第 2、3…轮，沿用各会话自己的模型和 effort（统一 effort 不适用）。只发给会话空闲的 Agent；还在跑、没有会话或上一条追问还没发完的会列为「未发」并写明原因。附件照样复制进各 Workspace 的 `_inputs/`（和之前的附件重名时前面加 `_`），实际发出的文字存为 Task folder 里的 `followup-<轮>.md`。

- **Codex**：自动发，在 Codex 桌面版里实时跑。Handoff 之后线程归桌面版所有，不能再起第二个 app-server 写它，所以 fanout 经桌面版自己的 IPC（`~/.codex/ipc/ipc.sock`，只有本人账户能连）找到持有这个线程的窗口，请它发起新一轮；没有窗口持有时先用 `codex://threads/<id>` 打开，桌面版没开就顺便启动。
- **Cursor**：自动发：深链打开原会话，确认屏幕上显示的就是它（`data-composer-id`），再像第一轮一样粘贴、发送。输入框里有没发出的文字时不动它，报错让你先处理。
- **Antigravity**：自动发：调它的 `SendUserCascadeMessage` 发进同一个会话，用第一轮选的那个模型。
- **Claude**：要你按两下键。导入后桌面版给每个会话挂了一个自己的 CLI 进程，外部程序没法以你的身份往里发消息：`claude --bg --resume` 遇到占用只会复制一份新会话，桌面版的深链只能打开会话或预填新会话，Claude 自带的跨会话消息虽然能送进原会话，但模型会被告知「这是另一个 Claude 发的，不是你的用户」，回答方式会变，评比就不公平了。所以 fanout 依次打开每个 Claude 会话、把追问放进剪贴板，你按 Ctrl+V、回车；它从会话记录里看到新提问后再打开下一个。卡片上有「再复制追问」「跳过这轮」，15 分钟没发就记为没发送。
- **看板**：每轮追问在最上面（评审上面）叠一组卡片，最新一轮在最上面并展开，旧的轮次折叠；每张卡片显示这一轮的状态、用时和回答摘要。原来那组卡片标成「第 1 轮」，显示第一轮的回答。
- **顺序**：先发 Codex 和 Cursor，再轮到 Claude，免得 fanout 打开的窗口在你粘贴时抢走焦点；轮到 Claude 时会弹一条通知。
- **跟踪**：「已发送」= 会话里出现了比 fanout 发出时间更晚的提问；「答完」= 那之后又有一次回答结束（时间分别取 Claude 会话记录、Codex rollout、Cursor 每条消息的 `createdAt`）。一轮全部答完（或没发送/失败）时弹通知「<Task> · 第 N 轮答完」。
- 评审读的是每个 Agent 的全部轮次，所以追问之后再评审会看到新的回答。Claude 桌面版会在导入后用户发的第一条消息前面加一段 `<system-reminder>`，收集回答时只去掉这类注入的文字，用户自己写的部分照常算一轮。
- `fanout stop` 在追问还在排队或发送时会拒绝停止；等你粘贴的 Claude 追问不受影响：重启后照样能从会话记录里认出来。

### 插话（Steer）

同一个输入框也能插话：Agent 还在跑时，把消息插进它**当前这一轮**，不开新的一轮，就像在 Host app 里它干活时你直接打字。框里还在跑的 Agent 标着「插话」，默认不勾（免得发追问时顺手打断它们），全都在跑时才默认勾上；空闲的照旧是追问。一次发送可以两者都有：空闲的开始第 N 轮，在跑的收到插话 #k。命令行：`fanout followup <Task> --steer "……"`（不加 `--steer` 时，还在跑的列为未发）。

- **Codex**：第一轮还在 fanout 自己的 app-server 里跑时，用那个连接发 `turn/steer`（要当前回合的 id，只有持有线程的进程能写）；交给桌面版之后，经桌面版 IPC 的 `thread-follower-steer-turn`，和在 Codex 里插话一样。正好答完了的话改成开一轮新的（记成「作为新一轮发出」）。
- **Antigravity**：`SendUserCascadeMessage` 带 `deliveryStrategy: MESSAGE_DELIVERY_STRATEGY_NEXT_INVOCATION`，下一次调用模型时就带上（另一种 `WHEN_IDLE` 是等它停了再发）。
- **Cursor**：和追问一样打开会话、粘贴、核对、点发送；它跑着时只有停止按钮的话不发，把粘贴的文字删掉并说明（不会去点停止）。
- **Claude**：桌面版持有的会话，和追问一样打开会话、消息在剪贴板，你粘贴回车，桌面版会把它交给正在跑的这一轮；卡片上有「再复制一次插话」「不插话了」。第一轮还在后台跑的，外面没法往里打字，所以会先停下这一轮、导入桌面版再粘贴，发送前会确认。

插话记在 `task.json` 的 `steers`（内容在 Task folder 的 `steer-<n>.md`），框下面一行显示最近一次插话每个 Agent 的结果。

## 汇总评审

看板上每个 Task 顶部有「review 全部 answer」。评审人要交两样东西：**综合答案** `answer.html`（它心目中最好的答案；一个自包含的网页，断网也能打开）和 `scores.json`（每个回答 1–10 分和一句话理由，外加两三句结论）。提示词（`REVIEW_PROMPT.md`）刻意写得又薄又平，只说清楚东西在哪、fanout 要读回什么，不规定怎么评、怎么写，也不加「可以集各家之长」「其余随你」这类引导：这种话本身就在把回答往一个方向推。选一个评审人（Roster 里任意 Agent），fanout 会建 `<Task>/<Task>-review/`：

- `QUERY.md`：原始 Query；`ANSWERS.md`：**全部回答放在一个文件里**——每个 Agent 全部轮次的「提问 + 最终回答」（Claude 读 transcript，Codex 用 app-server 的 `thread/turns/list`，Cursor 读状态库里不含推理过程的正文），以及它产出文件的清单和大小；`answers/A_files/`：这些文件本身，评审人按需打开（单个 >5 MB 的只列出不复制）。合成一个文件是为了省 token：评审人一次读完，不用为每份回答多一次请求（每次请求都要重发整段上下文）。
- 默认匿名：回答顺序打乱、以字母出现，路径里的 Agent 名也被替换，避免评审人偏袒自家模型。
- 评审人像普通 Agent 一样被分发（同样的 Route 和 Handoff）；fanout 读回 `scores.json` 后把字母映射回 Agent，在看板上显示结论、排名、1–10 分和一句话理由，「打开综合答案」用默认浏览器打开 `answer.html`（改成 HTML 之前建的评审仍是 `answer.md`，照样能打开）。`fanout review --wait` 结束时也会打印它的路径。
- **按轮评审**：有追问以后，每一轮都有自己的「review 第 N 轮」（看板上在该轮的卡片组里；CLI `fanout review <Task> --round N`），评审卡片也放在它评的那一轮里；以前的评审都算第 1 轮。评审第 N 轮时，评审人拿到 `QUERY.md`（第 1 轮的问题，作背景）和 `FOLLOWUP.md`（这一轮的追问）；`ANSWERS.md` 里每个回答是到这一轮为止的对话，这一轮那段标着「本次评审」，之后的轮次不给。那一段是按提问原文找的，因为会话里可能夹着你在 GUI 里打的「请继续」之类，按序号数会数错（Claude 桌面版把长粘贴包在 `<pasted_content>` 里，比对前会拆掉）。综合答案回答这条追问，打分只看这一轮。
- 评审 effort 默认最高档（看板上的「review effort」，CLI 默认 `-e max`）。
- 可以多次评审（`-review2`、`-review3`…），比如换个评审人对照。每次评审各自完成就通知；评审人停下了却没写出评分表，也会通知。
- **猜作者**：匿名评审里，评审人先只看内容打分，打完分再从参赛模型名单（Roster 里的 `name`，包括它自己）里给每个回答猜一个作者并写一句依据；fanout 对照真实答案，在看板、通知和 CLI 里显示「猜中 x/N」以及评审人有没有认出自己。
- 评审人如果本身也是参赛者，即使匿名也常常把自己排第一（有一次 fable、codex 都给了自己 9 分）；结合「有没有认出自己」看，或对照多个评审人的结果。
- 以前的评审提示词规定了很多（逐条核对、`review.md` 的固定栏目、评分维度、要拉开分差……），现在只留必需的两样产出。旧评审写的 `review.md` 照样能打开；新评审没写 `review.md` 时看板不显示那个按钮。
- 为什么不在评审人原会话里续写：原会话的上下文往往很长（有一次 fable 已到 30 万 token），续写的每次请求都要重发它，比新开会话贵；而且评审人能认出自己的原话，匿名就失效了。

## 自动流程（答完 → 评审 → 总评）

分发表单里的「答完后自动」：勾上评审人（可多个）和总评人（可多个），选匿名与否、评审 effort，选择会记在浏览器里。分发后不用守着：

1. 全部 Agent 第一轮都结束（失败的算结束；等你手动发送的不算），就按这些评审人各发起一份评审。最多等 2 小时，到点就用已经答完的继续。停下以后没有新的提问、又自己接着跑的（Antigravity 等到子代理回报，Claude 被后台任务叫醒），第一轮不算结束，等它真正停下；第一轮的用时也算到那时。
2. 这些评审都写完（失败的算写完），再按总评人各发起一份总评。最多等 1 小时。
3. 总评都回来了，流程结束。

追问框里勾「这一轮也自动 review → meta review」，那一轮用同样的设置（只看这一轮的回答）。看板上每一轮的评审栏上方有一行状态：走到哪一步、还在等谁、最晚几点往下走，可以「取消」。没设流程、也还没评审过的轮次，那一行是个按钮，按当前设置补上流程（已经答完的话马上开始评审）。命令行：`fanout send … --review fable,opus --meta carbon [--named]`，`fanout followup` 也一样。

流程存在 `task.json` 的 `workflows[轮次]` 里（`answers` → `reviews` → `meta` → `done`，或 `failed` / `cancelled`），服务器重启后接着走；已经发起的评审人、总评人不会重复发起。判断逻辑在 `src/workflow.mjs`，服务器只负责执行。

## 评分统计

有评审打出分以后，看板顶部（Task 标题下面）显示「评分统计」：每个 Agent 在这一轮所有评审里的平均分、名次（同分并列）和每位评审给的分。评审人给**自己同一个模型**的回答打的分——同一个模型 id，不管哪个 Host app、哪档 effort，比如 astra 评 astra-ultra、opus 评 opus-agy——标成自评（虚线下划线），并多一列「不含自评」的平均分，因为评审人常常偏袒自己。有追问时每轮一张，最新的一轮展开。

## Arena（各模型的总体表现）

看板顶部的「Arena」（`/arena`）汇总所有 Task 里每个**选手**的表现。选手是「某个模型在某个 Host app 里」：Gemini 4 Argon 在 Cursor 和在 Antigravity 是两个选手，Claude Opus 5.5 在 Claude Code 和在 Antigravity 也是。只看第 1 轮，Task 之间才可比；默认不算 `~/Projects/_fanout-spikes` 下的测试 Task（页面上可以勾选包括）。Task 来自最近 30 个，加上这些 Task 所在父目录里的其他 Task（`<父目录>/*/task.json`）。

- **Arena 分**（默认按它排）：平均分会受题目难易影响——参加简单题的拿分高；改用 advantage（减去这题的平均）又会被人人同分的简单题稀释。所以改用竞技场的做法：每份第 1 轮评审里，两份回答分数不同就算高的赢一场，同分不算（人人 9 分的简单题不提供信息，也不拉低谁），评审人自己模型的回答不算；用 Bradley–Terry 模型（Hunter 的 MM 算法，带一点先验让一边倒或样本少的选手也有有限值）算强弱，换算成 Elo 式的分数（1000 = 平均选手，高 400 ≈ 赢面 10:1）；按 Task 重新抽样 200 次给 95% 区间（种子固定，刷新不跳）。表里的条画的是 Arena 分，长度按分数，最高分满格。
- **纯实力**：Arena 分换成百分比，一眼能看懂——和全场其他选手在同一道题上各比一次，平均能赢几成（Bradley–Terry 的胜率 1 / (1 + 10^((对方分 − 自己分) / 400))，对每个对手取平均）。100% = 谁都赢，全场平均正好 50%；和 Arena 分一样不受题目难易影响。悬停看 95% 区间（同一套重新抽样）。
- **剔除**：额度用完、连接出错、第一轮没结束或没有回答的那几次，不是模型的问题，所有列都不算它们，名次也只在正常完成的回答之间排；评审人表里给这些回答的打分和猜测也不算。只有导入桌面版这类回答之后的错误不剔除。悬停「参赛」看剔除了哪几次、什么原因。
- **选手表**：参赛次数（正常完成的）、Arena 分（带条）、纯实力、平均分（每个 Task 里评审给它的平均分，不含评审人给自己同一个模型打的分，再在 Task 之间平均；会受题目难易影响）、名次百分位（每个 Task 里实际排名的百分位再平均，100% = 每次都第一；各人碰上的对手和题目不一样，所以和纯实力不完全一致）、第一名次数、第一轮用时（平均，悬停看中位数）。
- **评审人表**（所有轮次）：评审次数、平均给分、猜作者准确率、认出自己的比例、偏袒自己（给自己同一个模型的回答打的分，比其他评审给同一份回答的平均分高多少）。
- 早期 Task 的 Agent 记录里没有名字、Agent id 也换过（codex → astra → astra6.2 → astra，最后这个是 GPT-6.2），名字按「同一个 Task 里的记录 → 所有 Task 里同 Host 同模型的记录 → Roster → 去掉档位的标签」找，这样同一个选手不会被拆成两行。
- 统计在 `src/arena.mjs`，`/api/arena`（`?spikes=1` 包括测试 Task），只读各 Task 的 `task.json`。

## 总评（Meta-review）

评审写完后，每一轮的评审栏里有「meta review（看 N 份 review）」（CLI：`fanout meta <Task> [-r opus] [--round N] [--wait]`）：再派一个 Agent（用评审栏里选的评审人和 effort），把这一轮的全部回答和已完成的全部评审看一遍，说说它的看法，然后自己回答这一轮的问题（第 1 轮是 Query，之后是那一轮的追问）。先看全部再回答是有意的：它的回答是看过所有回答和评审之后的最终答复。提示词只交代材料在哪、这两件事和先后，不说在哪里回答、用什么口吻、谈哪些点；第一轮结束后 fanout 读回它在对话里的回答，存成 `META_REVIEW.md`，显示在这一轮的评审上方（能显示基本的 Markdown），并发通知；它要是另写了文件，只有一个 Markdown 文件时内容也显示在下面，其余的文件给「打开它的文件夹」。之后可以「打开会话」接着跟它聊。

**交接文档**（`HANDOFF.md`）：回答之前，总评人先按你的 handoff skill 写一份交接文档——总结这一轮收集到的所有信息，链接到原始材料，同样的材料只链接一份，给接手的人或下一个会话用。先写它再回答，是为了让它在对话里的最后一条仍是总评本身。skill 取 `~/.claude/skills/handoff`（没有就 `~/.codex/skills/handoff`、`~/.agents/skills/handoff`），复制进 Workspace 的 `skills/handoff/`，提示词指向这份副本。所以哪个 Host app 都能用，也不受它「只能手动调用」的限制。skill 本来要求存到系统临时目录，提示词写明存在 Workspace 里，fanout 才找得到。找不到 skill 时照样要交接文档，只是不提 skill。看板上总评回答下面有可展开的「交接文档」和「复制交接文档路径」。总评卡片里的链接（包括交接文档里的链接，以及代码格式写的 `路径/文件.md`）点了就用默认程序打开，相对路径按总评的 Workspace 算。只能打开这个 Task 文件夹里的东西；`.desktop` 这类打开就可能执行的文件，改为打开它所在的文件夹。

fanout 建 `<Task>/<Task>-meta/`：

- `QUERY.md`（和 `FOLLOWUP.md`）、`ANSWERS.md`、`answers/`：和评审一样，但**实名**（按 Agent 名字），因为总评要讲的就是谁怎么样；
- `reviews/<编号>/`：每份评审留下的文件（`answer.html`、`scores.json`、它自己写的其他文件；发给评审人的 `ANSWERS.md`、`answers/` 不重复复制），以及 `reply.md`：评审人在对话里说的话；
- `REVIEWS.md`：索引。每份评审是谁评的、匿名字母对应哪个 Agent、它的结论，以及打分汇总表（和看板上的评分统计同一套算法）；
- `skills/handoff/`：你的 handoff skill 的副本（有的话）；
- 提示词在 `META_PROMPT.md`，同样又薄又平：开头一句说明这些材料是怎么来的、请它看完说说看法再回答问题，然后是三行「东西在哪」，最后一句要交接文档，没有别的。

`fanout stop` 在有 Agent 正在分发或 Codex headless 第一轮还在跑时会拒绝停止（这些都跑在服务进程里），`--force` 才会强停。

## 每个 Host app 怎么发出去

| Host app | Route | 第一轮在哪跑 | 之后在哪续聊 |
| --- | --- | --- | --- |
| Claude 桌面版 | `bg` | `claude --bg`（桌面版自带的 CLI，Opus 5.5 需要 ≥ 2.1.280），指定 model/effort/auto 权限 | 第一轮结束后 Handoff：`claude stop` → `claude://resume?session=…` 导入 Code 标签 |
| Codex 桌面版 | `headless` | fanout 自己起 `codex app-server`（桌面版自带的 0.162 二进制），`thread/start` + `turn/start`（effort 按 Agent：astra max、astra-ultra ultra） | Handoff：`codex://threads/<id>` 在桌面版里打开 |
| Cursor | `cdp` | `cursor <ws>` 建出绑定 Workspace 的草稿，经 DevTools 选模型（`model-item-<id>`）、粘贴 Query、点发送 | 一开始就在 Cursor 里 |
| Antigravity | `ls` | 调 Antigravity 自己的 language server：`StartCascade`（工作目录 = Workspace）+ `SendUserCascadeMessage`（指定模型），会话标题设成 Workspace 名，权限预设设成 Turbo（命令不用审批；只作用于 fanout 建的会话，Roster 里 `hosts.antigravity.permissions` 可改成 `auto` / `review` / `app`）；同一个 Task 的会话（答题、评审、总评）建在一个 Project「fanout/<Task>」里：先 `CreateProject` / `UpdateProject` 建好 Project、登记各会话的 Workspace 文件夹，再用 `StartCascade` 的 `projectEnvConfig.projectId` 在里面开会话（这之前开的会话用 `fanout organize` 搬，见逆向笔记） | 一开始就在 Antigravity 里（Antigravity 要开着；没开 fanout 会启动它） |
| 任意 | `prefill` | 打开 Workspace 并预填 Query（Cursor 放剪贴板），你手动选模型、发送 | Host app 里 |

看板上每个 Agent 都有「改用预填」：任何一条 hack 失效时，Workspace 和 Query 仍然就绪，手动发送后 fanout 会自动认出这个会话。

状态来源：Claude 读 `~/.claude/sessions/*.json` + transcript（最后一条人类提问之后出现 `end_turn` 才算第一轮结束）；Codex 读 rollout 的 `task_started` / `task_complete`；Cursor 读 `state.vscdb` 的 `composerData` + `agent-transcripts`；Antigravity 读会话的运行状态（`GetCascadeTrajectory`）。Antigravity 的 Agent 用 `invoke_subagent` 派出的子代理各是一个会话（`parentConversationId` 指回主会话）。主会话派完常常先回一句（「我派出了四条并行调研……」）就停下，等子代理回报再接着写。所以只要还有子代理在跑，就算它在跑，卡片上显示「N 个子代理」。子代理的状态从 `GetAllCascadeTrajectories` 里看，一次轮询只查一次。都只读，不写任何 Host app 的数据库。

## 会改动的东西（仓库以外）

- 每个 Codex Workspace 会通过 app-server 的 `config/batchWrite` 在 `~/.codex/config.toml` 里记为 `trusted`，并登记为 Codex Project——和手动添加项目时点「信任」一样；不这样做，桌面版会弹确认框。
- 每个 Claude Workspace（包括 Claude 当评审人、总评人时的 Workspace）里有一个 `.claude/settings.json`，内容是 `{"worktree": {"bgIsolation": "none"}, "autoMemoryEnabled": false, "permissions": {"defaultMode": "auto"}}`，发出前写入（预填路线也写），已有的设置会合并保留。
  - `bgIsolation`（因为 `~/.git` 是个空目录，Claude Code 把 `~` 当成仓库根）：后台 Session 要写 `~` 下的文件都会被隔离保护拦下，要求先 EnterWorktree，而 EnterWorktree 在这个空仓库里又会失败。
  - `autoMemoryEnabled`（同样因为 `~/.git`）：`~` 下所有 Session 共用一份自动记忆（`~/.claude/projects/-home-<用户>/memory/`），见下面「Agent 的记忆」。答题和评审的 Workspace 设为 false（既不读也不写），总评的设为 true；Roster 里 `hosts.claude.memory: true` 可以让答题的也开着。
  - `permissions.defaultMode`：取 Agent 的 `permissionMode`（默认 auto），也就是后台第一轮启动时 `--permission-mode` 用的模式。这个参数不会存到任何地方；桌面版导入会话时自己决定模式，用户级和项目级设置里都没有 `defaultMode` 时就退回 `default`（什么都要问），所以以前在后台跑 auto 的会话，导入后变成了手动（桌面版会话索引里 `permissionMode: "default"`）。桌面版会读会话所在文件夹的项目设置。
  这个文件只对所在的 Workspace 生效，别的目录照旧。

## Agent 的记忆

各家都有跨会话的「记忆」或全局说明，它们会让同一个 Query 在不同 Agent 那里拿到不同的背景。fanout 的做法：

- **答题、评审：关**。答题要公平、彼此独立；评审要匿名。
- **总评：开**。它是对你本人说话，用得上你的偏好和项目背景；它写下的结论也会进记忆，之后日常会话能用上。
- **日常使用：不动**。fanout 只改它自己建的 Workspace。

各家的机制（2026-11 核对）：

| Host app | 机制 | 对 fanout 的影响 |
| --- | --- | --- |
| Claude | 自动记忆：会话开始时注入 `MEMORY.md` 索引，会话中也会写新条目。`~` 是 git 仓库时，`~` 下所有会话共用一份 | 评审人可能从记忆里认出答题的 Agent，匿名就失效了；答题的也会多出以前 Task 的背景。fanout 按 Workspace 关掉 |
| Claude | 全局说明 `~/.claude/CLAUDE.md` | 不是记忆；fanout 不改它。它有内容时会作用到每个 Claude Agent，比如要求写某个文件，每个 Workspace 都会多一份 |
| Codex | Memories（`~/.codex/memories_1.sqlite`） | 核对时没有注入会话，暂时没有影响 |
| Codex | 全局说明 `~/.codex/AGENTS.md` | 不是记忆；但如果它规定了固定的回答格式，匿名评审能一眼认出 Codex |
| Cursor | Memories、User Rules | 核对时没有本地记忆注入 |
| Antigravity | 全局规则 `~/.gemini/config/rules/*.md`（它把规则当记忆：`GetAllRules` 返回 `CortexMemory`） | fanout 给答题和评审的每条消息带上 `cascadeConfig.plannerConfig.customizationDiscoveryConfig.rules.inheritUser: false`，这个会话就不加载用户级规则；总评不带。Roster 里 `hosts.antigravity.memory: true` 可以让答题的也带着 |

- Claude 后台 Session 的第一轮用的是完整的 Claude Code 系统提示（含 CLAUDE.md、记忆、Skill、WebSearch/Artifact 等工具），只少了桌面版追加的那段界面说明（约 2.7k 字符）和桌面专属工具：内置浏览器窗格、Claude in Chrome、会话/侧栏/面板管理、定时任务、终端面板。导入后的续聊这些都有。导入后 effort 由桌面版决定。
- Cursor 选模型会顺带改 glass 的默认模型（最后一个被选的）。分发 Cursor 的那十几秒里别操作 Cursor 窗口。
- Codex 里 fanout 建的线程不会立刻归到 Project 分组下（桌面版只给自己建的线程归组），但「打开会话」直接打开它。
- `~/.local/share/applications/cursor.desktop`、`cursor-url-handler.desktop`：系统启动项的副本加 `--remote-debugging-port=29229`。端口开着时，任何以你身份运行的进程都能操作 Cursor 界面。`setup --undo` 撤销。

**Claude 没有自动进桌面版**（2026-11-20/21）：Claude 的导入要先拿 Claude 的 GUI 锁。有一次打开会话链接时，`gio open` 拉起的 `claude-desktop` 没把链接交出去就挂住了；它继承了 fanout 读输出用的管道，fanout 一直等管道关闭，锁就被占了 10 多个小时，后面所有 Claude 会话的导入和追问都排在它后面。现在打开链接不接管道、只看 `gio` 的退出码（20 秒超时），通用的 `run()` 也在命令本身退出后最多再等 1 秒。另外，导入前先查桌面版的会话索引：会话已经在桌面版里（之前的导入其实成功了，或者你手动打开过）就直接记成已导入，不去停一个桌面版持有的进程。

**Codex 账号**：fanout 自己起的 app-server 用 `~/.codex` 里的登录凭据，和桌面版不是同一个进程。2026-11-18 到 11-19，一个切换账号的工具只切了一半：桌面版还在 Pro 账号上，fanout 起的线程却全落到另一个账号（线程记录里的 `creator_account_id` 不同），那个账号额度用完，回合直接以「You've hit your usage limit. Upgrade to Pro」结束。`fanout doctor`（看板顶部的 Codex 圆点）里的「Codex account」会比对 fanout 的 app-server 当前账号（`account/rateLimits/read` 的 `accountId`）和桌面版最近一个线程的 `creator_account_id`，不一致就给警告（不禁用 Codex：刚切完账号、桌面版还没开新线程时也会暂时对不上）。另外，Codex 回合带错误结束又没有回答时（比如额度用完），fanout 现在算作失败并显示原因，评审会把它列为未作答，不再给空回答打分。

## 应用更新后

hack 依赖各 Host app 的内部行为，[spikes/](../spikes/) 里的脚本就是验证它们的探针，可以重跑：

```bash
node --no-warnings spikes/s0-capture.mjs        # 版本、Codex app-server schema（免费）
node --no-warnings spikes/s1-claude-bg.mjs       # Claude 后台 Session：写 fanout-check.txt 并回复校验码（low effort）
node --no-warnings spikes/s2-claude-import.mjs   # 导入 Code 标签（用 S1 留下的 Session）
node --no-warnings spikes/s4-codex-headless.mjs  # Codex headless + 交给桌面版
node --no-warnings spikes/s6-cursor-cdp.mjs      # Cursor DevTools + 草稿绑定（免费）
node --no-warnings spikes/s7-cursor-send.mjs     # Cursor 选模型 + 发送（写文件 + 校验码）
node --no-warnings spikes/s9-codex-followup.mjs  # Codex 追问：经桌面版 IPC 在 S4 的线程里发起新一轮（追加校验码）
node --no-warnings spikes/s10-cursor-followup.mjs # Cursor 追问：深链打开原会话，粘贴、发送（追加校验码）
node --no-warnings spikes/s11-antigravity.mjs    # Antigravity：language server、模型列表、会话列表（--send：建会话 + 追问，完后归档）
```

`fanout doctor` 会对比 S0 记录的版本，变了就提示重跑（看板上那家变成橘色）。

验证脚本默认**不花 token、不留会话**：只检查到「马上要发送」为止——CLI 登录和参数、Codex app-server 握手（不发起回合的线程不会落盘）、桌面版 IPC 握手和线程持有者查询、Claude 桌面版的 `claude://resume` 处理器和会话索引格式、Cursor 选模型和粘贴（然后清空输入框，不发送）。加 `--send` 才跑完整版：每家发一个便宜的回合，让模型在 Workspace 里新建 `fanout-check.txt` 写入随机校验码并只回复它（追问脚本再追加一个码），顺带验证会话能写文件；完整版会留下测试会话，用 `fanout clean --yes` 收拾。

**清理测试会话**（`fanout clean`）：找出 Workspace 在指定目录下的会话（默认 `~/Projects/_fanout-spikes`，也可以给 Task 名或目录），先列出来，加 `--yes` 才动手。Codex 用 app-server 的 `thread/archive`（`--delete` 改用 `thread/delete`，永久删除）；正开在 Codex 桌面版里的线程会被拒（「active writer」），关掉再跑。Cursor 没有删除，只能归档：fanout 打开那个会话，确认屏幕上就是它，再按 Cursor 自己的归档快捷键 Ctrl+Shift+E，然后在 `composerHeaders.isArchived` 里核对。Antigravity 用 `archived` 标注（`--delete` 改为删除），再删掉里面已经没有未归档会话的「fanout/<Task>」Project（删 Project 不删会话）。Claude 桌面版不给外部程序归档或删除的接口，只列出来：在侧栏里右键归档，或者让桌面版里的 Claude 会话代劳（它有这个工具）。归档都能在各家的「已归档」里找回。

## 逆向笔记

- Claude 桌面版：带 `--remote-debugging-port` 启动会直接退出，除非有 Anthropic 签名的 `CLAUDE_CDP_AUTH`（不绕过）；asar 完整性 fuse 开启。`claude://code/new` 只预填；`claude://resume` 无 entrypoint 过滤；会话索引在 `~/.config/Claude/claude-code-sessions/<acct>/<org>/local_*.json`，打开链接 `claude://claude.ai/epitaxy/<local_id>`。`claude --bg` 会忽略 `--session-id`，短 id 是 Session id 的前 8 位。导入后的会话由桌面版起的 `claude --output-format stream-json` 进程持有（`~/.claude/sessions/<pid>.json` 里 `entrypoint: claude-desktop`），所以 `--bg --resume` 只会复制。Code 标签的深链：`code/new?q=&folder=` 预填新会话，`code/continue?session=` 和 `resume?session=` 只打开或导入。每个 CLI 进程有跨会话收件箱（`messagingSocketPath`，发信方要读它发布的认证密钥），消息以 `<cross-session-message>` 包着送达，模型和自动模式都把它当作非用户输入。后台隔离保护（2.1.284）按以下顺序取设置：先看环境变量 `CLAUDE_BG_ISOLATION`，再看后台任务状态，最后看合并后的 `worktree.bgIsolation`。项目设置从 Session 的 cwd 读（`<cwd>/.claude/settings.json`），不从仓库根读，所以写在 Workspace 里就生效。2026-11-01 用 Haiku 做过对照：同样一次 Write，没有这个文件被拒，有这个文件成功。
- Codex 桌面版：`codex://new?path=` 对未 trusted 的文件夹弹确认框（读 app-server `config/read`）；新建 Project 时会把该目录下已有、未归组的线程标成 projectless，所以要先建 Project 再建线程。线程在第一轮开始前不写盘（S3），所以「让桌面版自己跑第一轮」的 live 路线不可行。桌面 ipc（`~/.codex/ipc/ipc.sock`，4 字节小端长度 + JSON，`initialize{clientType}` → `thread-owner-discovery` v1 → `thread-follower-start-turn` v2 `{conversationId, turnStart:{request, context}}`）只能给已在桌面版打开的线程发起新一轮。
- Codex 桌面 IPC 的路由：客户端发 `{type:"request", requestId, method, params, version, targetClientId?}`，响应 `{type:"response", resultType, handledByClientId, result|error}`；路由器会向每个客户端发 `client-discovery-request`，要回 `client-discovery-response {canHandle}`。版本不对，持有线程的窗口会回 `request-version-mismatch`（S0 记下的版本：owner-discovery 1、start-turn 2）。`thread-follower-start-turn` 的 `turnStart.request` 就是 app-server 的 `turn/start` 参数（`threadId`、`input`），`context` 可以为空。
- Antigravity（snap，2.32.1）：Electron 外壳 + Go 写的 `language_server`（Windsurf/Cascade 一脉），界面本身就是它在 `https://127.0.0.1:<httpsPort>/` 上提供的网页。它启动时把端口和 CSRF 口令写进 `~/.gemini/antigravity/daemon/hub_<port>.json`（只有本人可读，fanout 不打印口令）；接口是 Connect RPC：`POST http://127.0.0.1:<httpPort>/exa.language_server_pb.LanguageServerService/<方法>`，JSON 请求体，口令放 `x-codeium-csrf-token` 头。请求格式取自二进制里内嵌的 proto 描述符（`language_server.proto`、`cortex.proto` 等，可以用 `google.protobuf.descriptor_pb2` 解出来）。fanout 用到：`GetAvailableModels`（模型 id → 枚举名和额度；同一模型按档位分成 `-low/-medium/-high/-xhigh` 几个 id，统一 effort 选其中一个）、`StartCascade {workspaceUris}`、`SendUserCascadeMessage {cascadeId, items:[{text}], cascadeConfig.plannerConfig.requestedModel.model}`、`GetCascadeTrajectory`（步骤：用户输入、`plannerResponse.response` 是回答文字、每步带 `modelUsage` token 数）、`GetAllCascadeTrajectories`（会话和工作目录）、`UpdateConversationAnnotations`（标题、归档）。额度按池子算，不按模型：所有 Gemini 共用一个池，Claude（Opus/Sonnet 5.5，最高 high 档）和 GPT-OSS 共用另一个，重置时间各自独立；`fanout quota` 和看板顶部按池子各显示一条（只显示 Roster 用到的池）。`opus-agy` 就是 Antigravity 里的 Claude Opus 5.5，用 Antigravity 的额度，不占 Claude 订阅。自带的 `agentapi` 命令也走这套接口，但它是给 Antigravity 自己的 agent 用的，靠 `ANTIGRAVITY_LS_ADDRESS` 等环境变量，不能指定工作目录。深链没有打开指定会话的（2.33.0 核对过：`antigravity://` 只有 `open?prompt=&project=` 预填新会话、`teleport/ai_studio` 导入项目、`customizations/marketplaces/…` 插件市场；第二次启动只认这些链接和 `--ssh-host`）。不过窗口就是 language server 提供的网页，路由（TanStack Router）里 `/c/<cascadeId>` 就是一个会话，而且路由接管了 `history.pushState`。外壳正式支持 `--remote-debugging-port`，所以 `fanout setup` 给它的启动项加上 29230 端口（fanout 自己启动它时也加），「打开会话」经这个端口在 Agent Manager 页面里 pushState 到 `/c/<id>`，再把窗口切到前台。端口没开时只切到前台，并提示怎么开。会话默认不属于任何 Project（「outside-of-project」）。Project 接口：`ListProjects` / `ReadProject` / `CreateProject` / `UpdateProject` / `DeleteProject`，存在 `~/.gemini/config/projects/<id>.json`；Project 里有文件夹列表（`projectResources.resources[].folderUri`）和会话列表（`projectConversations.conversations[].conversationId`），没有父子关系。实测（2026-11-19）：`CreateProject` 必须带一个客户端 id（服务端会换成自己的；不带 id 会写出一个空 id 的 `.json`，列表里看不到、接口也删不掉），名字不能重复；`UpdateProject` 整体替换文件夹列表，但会话列表是追加的（重发全量会出重复）；`DeleteProject` 只删分组，会话留着。**侧栏不看 Project 里的会话列表**：它按每个会话自己的 `trajectoryMetadata.projectId` 分组，这个值只能在 `StartCascade` 时用 `projectEnvConfig: {projectId}` 设，之后没有接口能改（`ForkConversation` 只能选工作目录，不能选 Project；界面里也没有「移到 Project」）。但 `StartCascade` 可以以已有对话为底开新会话（`baseTrajectoryIdentifier: {cascadeId}`），步骤原样复制、不调用模型，同时带上 `projectEnvConfig` 就开在 Project 里。`fanout organize` 就这样「搬」：复制进 Project，核对步骤数一致，照搬标题和权限预设，再把原件归档（步骤数对不上就不动原件）；已归档的会话不动；Task 记录里的会话 id 换成新的，旧 id 留在 `previous` 里。实测搬过 9 个会话，步骤数全部一致。按会话关规则：`SendUserCascadeMessage` 的 `cascadeConfig.plannerConfig.customizationDiscoveryConfig.rules.inheritUser: false`；`GetAllRules {workspaceUris}` 可以不花 token 查某个 Workspace 会加载哪些规则。
- Cursor：glass 窗口的扩展白名单不加载用户扩展；所有深链都只预填。端口用 0 时，每次 `cursor://` 链接拉起的第二个 Electron 都会改写 `DevToolsActivePort` 为马上失效的端口，所以固定端口，并按进程名用 `ss` 兜底。`cursor://anysphere.cursor-deeplink/agent?id=<composerId>` 可打开指定会话，打开后页面上有 `data-composer-id` / `data-glass-agent-id`；已发出的消息也用同一个编辑器类（只读、在 `#bubble-…` 里），真正的输入框是气泡外那个可编辑的。`composerData.lastUpdatedAt` 在加入新消息时就更新，不代表回答结束。workspaceId = md5(fsPath + inode)。
