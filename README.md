# pi-rex-agents

A Pi tool, `rex_agent`, that runs **Pi subagents as floating windows in your Rex tab, or in their own background tabs**. You can watch each one work live, and each tab shows the agent's own status (working, needs you, done). The Pi that started them prompts them, waits for them, and reads their answers. Your focus never moves.

The Rex counterpart of [pi-herdr](https://github.com/ogulcancelik/pi-extensions/tree/main/packages/pi-herdr)'s `herdr_agent`.

## Use

The tool is opt-in: Pi uses it when you ask for a subagent in Rex, a visible agent, or a separate agent tab.

| Action | Does |
|---|---|
| `start` | Opens Pi as a minimized float in this tab (or a background tab `agent:<name>` with `placement: "tab"`), in this session's folder (or `cwd`), with an optional first `prompt`, `model` and extra `args`. Waits and returns the answer unless `wait: false`. It closes once it finishes (`closeWhenDone`, on by default; `false` keeps it open). |
| `prompt` | Sends a follow-up (pasted, then Enter). Refused while the agent works or waits on you. |
| `wait` | Waits until the agent is done, stopped (idle after working), or needs you (blocked), or exits. `until` narrows it. |
| `watch` | Returns at once. When the agent's current run ends (done, stopped, needs you, or exits), a notice is added to this Pi's conversation and starts a turn, even if this Pi was idle. |
| `result` | The agent's last answer, also for a closed agent. |
| `list` / `get` | Agents in this Rex session and their status; `list` also names the closed ones that can be resumed. |
| `interrupt` | Presses Escape in the agent's tab. |
| `close` | Closes its tab or float, ending the agent. Its transcript stays, and `resume` reopens it. |
| `resume` | Reopens a closed agent with its whole conversation (same Pi session, folder, model and `args`), as a float by default, with an optional `prompt`. `closeWhenDone` keeps its start setting unless given. |

Waits time out after `timeoutSeconds` (default 30 minutes) and say so; the agent keeps running. An agent that exits before answering (it failed to start, say) ends the wait at once, with the end of its tab.

**Floating subagents.** `start` opens the agent as a minimized floating window in this Pi's own tab, shown as a chip in the tab's corner, instead of a new tab. Focus stays where it was. Click the chip to open it; once focus leaves it, Pi minimizes it again (Rex itself never does), about 0.1–0.2 s later. Rex's Activity sidebar still gives it its own row (titled `<project> · <name>` once Pi labels its pane, and under *Blocked* when it needs you); it isn't indented under the main agent. Everything else (prompt, watch, close) works the same, and `close` removes only the float. It is the default; `placement: "tab"` opens a background tab `agent:<name>` instead, and so does a `start` without `placement` when this Pi's own tab is not in the session.

**Supervising a team.** Start or prompt each agent with `wait: false`, `watch` each, and end the turn. Pi is woken by one notice per agent as each run ends, so it never sits in a `wait`. A notice holds the first 4,000 characters of the answer; `result` reads the rest. The run a watch reports is the one after the agent's last prompt: a `done` left from an earlier prompt doesn't count, and a run that finished before the watch began is reported at once. Watching an agent again replaces the earlier watch. `close` and Pi exiting cancel it. A watch gives up after `timeoutSeconds` (default 6 hours) and says so in its notice.

**Closing when done.** By default (`closeWhenDone`, unless `false` on `start`), the agent closes once its parent sees it finish with a new answer: from `start` or `prompt` with `wait`, from `wait`, or from a `watch` notice. Its answer is in that result, and its folder is free again, so `wf reap` can remove a round's worktree. An agent that needs you, fails, or is interrupted without an answer stays open. Nobody sees an agent finish when it was started with `wait: false` and never waited for or watched, so it stays open too.

**Waiting on you in the Plannotator Inbox.** An agent that ends its turn with a question or an action item still open in the [Plannotator](https://github.com/backnotprop/plannotator) Inbox stays open: the Inbox sends your reply only to the Pi session that asked, and only while it runs, so a closed agent would never get it. Before closing, `closeWhenDone` asks `plannotator inbox call --session <agent's session> read_thread` in the agent's folder; any open or picked-but-unsent question, or open action item, keeps it open, and the result says so. rex_agent then watches it again by itself, whichever action reported it, so you hear about the run your reply starts; the agent closes once it finishes with nothing left open. Without Plannotator, or when the Inbox cannot answer, it closes as before.

**Resuming.** Every agent runs as `pi --session-id <id>` in its folder, and its transcript stays on disk after it closes. `resume <name>` starts Pi again with that id in that folder, so it continues the same conversation. A closed agent is remembered per name and Rex session in `~/.pi/agent/rex-agents/closed/`, whether it was closed by `close`, by `closeWhenDone`, or by you in Rex; starting a new agent with the same name replaces it.

**When an agent needs you** (a permission prompt, a question), the tool reports it as `blocked` with the agent's message and tells Pi to ask you to answer it in the agent's tab. It never answers for you.

## How it works

- **Lifecycle** comes from the status the agents report to Rex themselves ([Program Status, OSC 7501](https://www.superlogical.com/rex/docs/build/program-status)): the root record whose app is `pi`. Other records, such as wf's round badge, are ignored. Waits follow `rex events` and re-read the status every 2 s, so a missed event costs at most that.
- **Answers** are read from the agent's own transcript, never the screen: the parent picks each agent's session id (`--session-id`), so it knows the file (`~/.pi/agent/sessions/…_<id>.jsonl`). A prompt counts as run once the agent was seen working, or its transcript holds a new answer, so a stale `done` from the last run, or Pi re-reporting `done` after renaming its session, never ends a wait early. If the agent reports `done` before its transcript has the answer, the tool waits up to 5 s for it.
- **Prompts** go on the command line when that is safe. On Windows, a `.cmd` shim (like `pi.CMD`) would expand `%VARS%`, so Pi starts as `node <cli.js>`, with the script read from the `pi.CMD` on PATH (the Pi installed now; the running Pi's own entry is gone after a Pi update). Without one, Pi starts through the shim and gets its first prompt pasted once its UI is up. Prompts starting with `-` or `@` are pasted too.
- **The list of agents** is the tabs labelled `agent:<name>` in your Rex session, joined with a small record per tab in `~/.pi/agent/rex-agents/`. Renaming a tab stops tracking it; records of closed tabs and floats move to `closed/`, for `resume`.

**Pi only.** The tool cannot start any other program: no Claude Code, no Codex.

## Install

```sh
pi install git:github.com/shayshahal/pi-rex-agents
```

It registers nothing outside Rex (`REX_BLOCK` unset).

## Checks

```sh
npm run check                         # tsc + selfchecks against a fake Rex and real transcript files
node scripts/live-float-focus.ts       # inside Rex: a float opens with focus, is minimized when focus leaves, closes
node scripts/demo-float.ts [min] [n]   # inside Rex: n floats in this tab for min minutes, to try by hand
node scripts/live-check.ts [--float] [folder]   # inside Rex: two Pi agents in background tabs (or floats), both prompt paths, follow-ups, answers; closes both
node scripts/live-resume.ts [folder]  # inside Rex: a float with closeWhenDone closes itself when done; resume reopens its conversation
```

## Pane labels

Every interactive Pi inside Rex labels its own pane `<project> · <Pi session name>`, for example `jeweleryx · Start Svelte Dev Server`. Rex's Activity sidebar titles each row with that label, with the Rex session's name under it. The project is the folder of the Git checkout Pi runs in. The label follows `/name` and automatic renames, and is cleared when Pi exits, so a shell left in the pane shows its folder again. Print mode (`pi -p`) never touches a pane.
