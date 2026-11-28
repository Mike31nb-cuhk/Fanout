# Fanout

Send one prompt to many coding agents at once — in Claude Code, Codex, Cursor and Antigravity — then let agents review, score and sum up the answers.

[中文说明](README.zh-CN.md)

![The board](docs/images/board.webp)

> Text is a project's gradient. We collect several gradients — weight, concat, mask — add them up and `step()`.

## Why

- **Hard to read.** Some agents' output is fragmented and heavily engineered. I used to spend a lot of time reading their replies, for example to understand the code structure. But an agent will readily rewrite large parts of the code for a single request, and human attention is limited.
- **Many minds.** When an experiment doesn't turn out as expected and I need to understand why, the ideas a single agent offers can be biased. My old workflow was to paste the prompt into several agents, then read and judge them myself. That can be fully automated.

## What it does

- **Dispatch.** One query goes to every agent you pick: a model in a host app, e.g. Claude Opus in Claude Code, GPT in Codex, Gemini in Antigravity. Each agent gets its own workspace folder and starts on its own. Afterwards you keep chatting with each one in its own app.
- **Follow-ups and steers.** Send the next round into every agent's original session, or slip a message into a turn that is still running.
- **Review.** An agent reads all the answers (anonymous and shuffled by default). It writes the best combined answer as a self-contained `answer.html`, scores every answer 1–10 in `scores.json`, and guesses who wrote each one.
- **Meta review.** Another agent reads every answer and every review, says what it makes of them, then answers the question itself. It also writes a handoff doc that links to the sources.
- **Workflow.** Optionally, once all answers are in, the reviews start, and after those the meta reviews.
- **Board.** A local web page at `http://127.0.0.1:7788` shows:
  - live status of every agent and the plan quotas;
  - score tables per round;
  - an Arena that rates each model-in-an-app across all tasks (Bradley–Terry).
- **Prompt log.** Every prompt you send is also copied, your words only, into your project's public-context folder (`Z_Prompts/`), if the project has one.

## The name

![fan-out = 3, fan-in = 3](docs/images/fan-out-fan-in.webp)

The name comes from digital circuits: one output driving many inputs is a fan-out, many inputs feeding one gate is a fan-in. Fanout fans one query out to many agents, then fans their answers back in to one judgment.

## How it starts each agent

| Host app | First turn | Afterwards |
| --- | --- | --- |
| Claude desktop (Code tab) | `claude --bg` (the CLI bundled with the desktop app) with the model, effort and permission mode | handed off into the Code tab (`claude stop`, then `claude://resume?session=…`) |
| Codex desktop | fanout's own `codex app-server` (the desktop's bundled binary): `thread/start` + `turn/start` with the agent's effort | handed off: `codex://threads/<id>` opens it in the desktop app |
| Cursor | `cursor <workspace>` opens a draft bound to the folder; over DevTools fanout picks the model, pastes the prompt and sends it | in Cursor from the start |
| Antigravity | its own local language server: `StartCascade` (working folder = workspace) + `SendUserCascadeMessage` with the model, inside a project `fanout/<Task>` | in Antigravity from the start |
| any | **prefill**: the workspace opens with the prompt ready, you pick the model and send | in the app |

Fanout follows each session by reading the apps' own local data: Claude transcripts, Codex rollouts, Cursor's state database, and Antigravity's language server.

## Requirements

- A Linux desktop with GNOME. It is developed on Ubuntu and uses `gio`, `.desktop` launchers, and GNOME notifications through `python3` with PyGObject.
- Node.js 22.13 or newer. There are no npm dependencies.
- The host apps you want to use, installed and signed in: Claude desktop, Codex desktop, Cursor, Antigravity (snap). Apps you don't have are simply not used: the board greys them out.

## Getting started

```bash
git clone https://github.com/Mike31nb-cuhk/Fanout.git
cd Fanout
npm test
```

1. **Roster.** Copy `roster.example.json` to `roster.json` and list your agents: id, name, host app, model, effort. Without a `roster.json`, fanout uses the example.
2. **Claude.** If you use Claude, run `claude auth login` once. The background first turn uses the CLI's own login.
3. **DevTools launchers.** Run `node bin/fanout.mjs setup`. It installs copies of the Cursor and Antigravity launchers that open a local DevTools port (29229 and 29230, on 127.0.0.1 only), plus an app entry for fanout. Then quit Cursor and Antigravity completely and reopen them from the app menu. `setup --undo` removes all of it.
4. **Open the board.** Run `node bin/fanout.mjs`. It starts the local server and opens the board. A symlink makes it shorter to type: `ln -s "$PWD/bin/fanout.mjs" ~/.local/bin/fanout`.

## Command line

```bash
fanout                                   # start the server if needed, open the board
fanout send -t Demo -a opus,codex --attach paper.pdf "…"
fanout send -t Demo -f query.md --review fable,opus --meta carbon   # with the review → meta review workflow
fanout followup Demo "…"                 # the next round, in every agent's own session (--steer: also into running turns)
fanout add Demo -a astra                 # the same query to agents the task doesn't have yet
fanout review Demo -r opus --wait        # one review of all answers (--round 2: of round 2)
fanout meta Demo -r opus                 # a meta review of the answers and finished reviews
fanout quota | doctor | stop | setup [--undo]
```

A task lives in `<parent>/<Task>/`: one workspace per agent (`<Task>-<agent>/`, attachments copied into `_inputs/`), plus `query.md` and `task.json`. Reviews and meta reviews get folders of their own next to them (`<Task>-review/`, `<Task>-meta/`).

## Good to know

- **Unofficial.** Fanout drives the apps through their CLIs, local APIs, DevTools ports and data files. These are undocumented internals that can change with any app update. The scripts in `spikes/` re-check each trick against the installed versions, and `fanout doctor` checks the prerequisites. When one trick breaks, use prefill: the workspace and the prompt are still ready.
- **DevTools ports.** While Cursor or Antigravity runs with its DevTools port, any local program running as you can control that window. The ports listen on 127.0.0.1 only.
- **Outside the repo**, fanout writes:
  - task folders;
  - `~/.config/fanout/` (state, logs);
  - the launchers above;
  - a `.claude/settings.json` in each Claude workspace;
  - trusted-workspace entries in `~/.codex/config.toml`;
  - Antigravity projects named `fanout/<Task>`.

  `fanout clean` archives test sessions.
- **Terms.** Using the apps this way is your call; check each vendor's terms.

## More

- [docs/internals.zh-CN.md](docs/internals.zh-CN.md): the full manual and reverse-engineering notes (in Chinese).
- [UBIQUITOUS_LANGUAGE.md](UBIQUITOUS_LANGUAGE.md): the glossary (Task, Agent, Workspace, Route, Answer, Review, Meta review…).
- **[Desk](https://github.com/Mike31nb-cuhk/Desk)**, fanout's sibling, is a session viewer that tracks every running session and keeps their priorities.

## License

[MIT](LICENSE)
