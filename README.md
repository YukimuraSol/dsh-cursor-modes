# dsh-cursor-modes

Cursor-like mode switching for [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness) — plan / execute modes, a judge-backed **delegation gate**, and per-mode tool policy, all driven from the Web UI.

## What it does

- **Mode switchers** — switch the session between plan-style and execute-style modes without editing config.
- **Delegation gate** — in plan mode, before `subagent` or `send_message` runs, a judge decides whether the task is read-only or not, and either allows it or blocks it. Fail-closed: a judge that cannot answer blocks the dispatch. It stays off until the plugin config sets `gate.enabled`.
- **Two gate backends** — `llm` (the default) asks the session's own model and needs no credential; `jev` asks a dedicated decision model at `gate.baseUrl` with its own credential (e.g. a local gateway).
- **Plan mode** — persistent plan cards with an execution checklist.
- **Per-mode tool policy** — the tool catalog changes with the mode; prompts are kept stable for request-cache reuse.
- **Multitask mode** — a delegation mode: everything that needs a tool or an edit goes to a background worker, the foreground only answers, dispatches and reports back. There is no call quota to run out of.
- **Checklist handover** — the plan's execution checklist is a section of the plan body; the child is told its starting checklist once, in its first turn, through the prompt and the mode marker (the official tools have no `todos` argument).
- **Shared memory** — the main agent keeps the tree's notes in `.dsh/knowledge/<rootKey>/` (index + cards + `project.md`); subagents read, never write.
- **`list_running_agent`** — a small companion to `list_agents` that lists only the children still running, so a parent with many finished children keeps a short answer.
- **Session memory panel** — a settings section that lists the unarchived session trees and opens each one onto its `project.md` and memory cards. Read-only.

## What's new in 0.7.9

- **The session memory list is main-agent sessions only** — a row now means one root session, matching the sidebar. A subagent session (spawned by `subagent` or forked by `subagent_fork`) carries `origin: 'subagent'` or a `parentSession` in its header, and either one keeps it out of the list; its session id is refused by the detail routes as `unknown-session`. Without the filter, 4 out of 5 stored sessions were subagents and swamped the panel.

### 0.7.8

- **Workspace groups fold** — each group head in the session memory list is now a button that collapses its rows down to the head and a session count; click again to unfold. While the search box has text, folding is ignored so a match can never hide inside a collapsed group.
- **The two dropdowns are gone** — the workspace select and the time-range select both left the panel. The workspace dropdown only ever did what folding now does better; the time window never fit a list stored per session tree. What remains beside the title is one title-search box.

### 0.7.7

- **Session memory panel** — Settings gains a 会话记忆 section (right after 归档会话) listing every unarchived session tree, grouped by workspace, each row tagged 记忆 N 条 or 无记忆. Opening a row shows that tree's `project.md` verbatim with heading levels coloured, then every memory card with its title, slug, size and a 160-character excerpt; expanding one fetches just that card's body. Read-only — writes still go through `add_memory` / `edit_memory`.
- **Three loopback-only GET routes** — `/api/dsh-cursor-modes/memory/sessions`, `/cards` and `/card`, served from `lib/memory-routes.js`. Non-loopback is 403, non-GET is 405, and a slug that is not a bare file name is 400 — that whitelist is the whole path-traversal defence.

### 0.7.5

- **Native compaction is back** — the three derived presets keep the shipped `@deepseek-ai/dsh-compaction-basic` row by default; the 9-section engine still ships in the package and mounts only when a deployment opts in with `compaction: { enabled: true }` in its profile. No switch on the settings card: the config block is deliberately not volatile, so the card has no control for it.

### 0.7.4

- **Paths are in the prompt now** — the injected memory index names its own absolute directory and says `project.md` belongs in it; the `<project_doc>` block names the file's own path; and the three memory tool descriptions each say cards live under `.dsh/knowledge/<tree code>/`. Without that, `project.md` had no route into the model's hands: it is maintained by plain `write` / `edit`, not by a memory tool.

### 0.7.3

- **Index updates are a diff** — the full index rides the context once (first step, and again after compaction drops it); every later change is one small block: `index N: -a,+b` for a body edit (and `-1,+1` for a retitle), `Added:` / `Deleted:` for entries appearing or going away. Those three are the only line kinds. The old notice plus full re-send is gone.

### 0.7.2

- **Plan and multitask prompts rewritten** — both mode sections are Chinese now and much shorter. Plan mode is one absolute ban plus eleven rules (understand the real need, research the code yourself, route ambiguity through `ask_user_question`, think through boundaries first, never invent facts, explore with read-only subagents, two ways to mount the card, only the user switches modes, no `todo_write` while planning, the card rules, and a dispatched plan is closed). The write exemption names the whole ui-block family, including `capture_page` / `list_pages`. Multitask now leads with the stage split: fork the blocking phase backstage, keep the foreground for the user, and treat memory as the one duty the coordinator keeps for itself.
- **Plan marker line** — the injected rule now reads 只研讨方案，需要时写计划 rather than 只出计划.

### 0.7.1

- **Five work rules instead of four sections** — the resident workstyle now asks for understanding before acting (the user's real need, and the facts as they stand), acting on that understanding, maximum parallelism, a todo list during execution, and an answer where every line is traceable to a fact. The per-turn anchor was rewritten with it, and the subagent anchor says "任务与上下文" where the main agent's says "用户意图".

### 0.7.0

- **Shared memory per conversation tree** — a main agent keeps notes in `<workspace>/.dsh/knowledge/<rootKey>/`: a one-line index that rides in context all the time, one file per entry for the substance, and a `project.md` for the tree's standing norms. The tree is shared downward — a subagent and a fork read the same folder.
- **Three memory tools, one permission line** — `read_memory` is mounted for everyone; `add_memory` / `edit_memory` are mounted on main agents only, so a child's catalog has no way to write. Editing a card by hand through `write`/`edit` is blocked and points back at the tools; `project.md` in that folder is deliberately exempt.
- **Survives compaction** — after a compaction drops the injected index out of the surface, the next step puts it back. The mode marker lost its memory-directory line accordingly: the path lives in the injection now, not in a line written from one session id.

### 0.6.3

- **Local code search** — `codebase_search` indexes the workspace into a local SQLite FTS5 database (built-in `node:sqlite`, no extra dependency) and answers by concept, with camelCase/snake_case symbols split into BM25-weighted tokens. Incremental by `mtime + size`; build output and dependency dirs are skipped at any depth, DSH runtime dirs only when the search root is `DSH_HOME`.
- **Post-edit diagnostics** — a syntax check runs after every `write`/`edit`, and `read_lints` checks files or directories on demand. Three consecutive failures on one file trip a circuit breaker that tells the agent to stop and re-read instead of patching blindly.
- **Dispatched plans are closed** — a plan whose frontmatter carries a `dispatched` stamp can no longer be written through the file tools, and it is never mounted as a fresh card even if some other path edits it.

## Install

**From the Web UI** — Settings → Plugins → Add plugin, and paste either:

```
github:YukimuraSol/dsh-cursor-modes#v0.7.9
```

Pin the tag to take a fixed release; drop `#v0.7.9` to follow `main`. The package itself is not published to npm.

**From the CLI**

```bash
dsh plugin --profile <your-profile> add github:YukimuraSol/dsh-cursor-modes#v0.7.9
```

Restart the instance afterwards — the Host half loads at boot.

## Requirements

- DeepSeek Harness with a `web` profile (the client half is a Web UI plugin).
- Node 24+ — DSH 0.2.2-rc.2 itself requires `>=24.9.0`, and `codebase_search` uses the built-in `node:sqlite`.

The `@deepseek-ai/*` packages are supplied by the DSH installation itself and are declared as optional peers, so no second copy is installed.

## Notes

- The gate is **fail-closed** by design: if the judge is unreachable or answers ambiguously, the dispatch is blocked rather than allowed.
- The gate stores its connection settings (model id, base URL, key) in the plugin config. The key is never echoed back to the UI.

## License

MIT
