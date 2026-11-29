# pi-rex-agents

A Pi tool, `rex_agent`, that runs **Pi and Claude Code subagents in their own background Rex tabs**. You can watch each one work live, and each tab shows the agent's own status (working, needs you, done). The Pi that started them prompts them, waits for them, and reads their answers. Your focus never moves.

The Rex counterpart of [pi-herdr](https://github.com/ogulcancelik/pi-extensions/tree/main/packages/pi-herdr)'s `herdr_agent`.

## Use

The tool is opt-in: Pi uses it when you ask for a subagent in Rex, a visible agent, or a separate agent tab.

| Action | Does |
|---|---|
| `start` | Opens a background tab `agent:<name>` running `pi` (default) or `claude` in this session's folder (or `cwd`), with an optional first `prompt`, `model` and extra `args`. Waits and returns the answer unless `wait: false`. |
| `prompt` | Sends a follow-up (pasted, then Enter). Refused while the agent works or waits on you. |
| `wait` | Waits until the agent is done, stopped (idle after working), or needs you (blocked), or exits. `until` narrows it. |
| `result` | The agent's last answer. |
| `list` / `get` | Agents in this Rex session and their status. |
| `interrupt` | Presses Escape in the agent's tab. |
| `close` | Closes the tab, ending the agent. Its transcript stays. |

Waits time out after `timeoutSeconds` (default 30 minutes) and say so; the agent keeps running. An agent that exits before answering (it failed to start, say) ends the wait at once, with the end of its tab.

**When an agent needs you** (Claude's "trust this folder" prompt in a new folder, a permission prompt, a question), the tool reports it as `blocked` with the agent's message and tells Pi to ask you to answer it in the agent's tab. It never answers for you.

## How it works

- **Lifecycle** comes from the status the agents report to Rex themselves ([Program Status, OSC 7501](https://www.superlogical.com/rex/docs/build/program-status)): the root record of the agent's own app (`pi`, `claude-code`). Other records, such as wf's round badge, are ignored. Waits follow `rex events` and re-read the status every 2 s, so a missed event costs at most that.
- **Answers** are read from the agent's own transcript, never the screen: the parent picks each agent's session id (`--session-id`), so it knows the file (`~/.pi/agent/sessions/…_<id>.jsonl`, `~/.claude/projects/…/<id>.jsonl`). A prompt counts as run once the agent was seen working, or its transcript holds a new answer, so a stale `done` from the last run, or Pi re-reporting `done` after renaming its session, never ends a wait early. If the agent reports `done` before its transcript has the answer, the tool waits up to 5 s for it.
- **Prompts** go on the command line when that is safe. On Windows, a `.cmd` shim (like `pi.CMD`) would expand `%VARS%`, so Pi starts as `node <cli.js>`, with the script read from the `pi.CMD` on PATH (the Pi installed now; the running Pi's own entry is gone after a Pi update), and any agent that only has a shim gets its first prompt pasted once its UI is up. Prompts starting with `-` or `@` are pasted too.
- **The list of agents** is the tabs labelled `agent:<name>` in your Rex session, joined with a small record per tab in `~/.pi/agent/rex-agents/`. Renaming a tab stops tracking it; records of closed tabs are removed.

Codex is not supported: it reports no status to Rex, so its state could only be guessed from the screen.

## Install

```sh
pi install git:github.com/shayshahal/pi-rex-agents
```

It registers nothing outside Rex (`REX_BLOCK` unset).

## Checks

```sh
npm run check                         # tsc + selfchecks against a fake Rex and real transcript files
node scripts/live-check.ts [folder]   # inside Rex: a Pi and a Claude agent in background tabs, both prompt paths, follow-ups, answers; closes both
```
