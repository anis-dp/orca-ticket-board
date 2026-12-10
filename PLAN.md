# Ticket Board fork — extension plan

Fork: `anis-dp/orca-ticket-board` (from `DixitRam/orca-ticket-board` v0.1.2, MIT). Changes stay in
this fork; nothing goes upstream.

| Phase | Scope | Status |
| --- | --- | --- |
| P0 | Fork setup, replace the installed plugin | ✅ done 2026-12-10 |
| P1 | One global board, tickets stored as vault notes (`brain/tickets/`) | ✅ done 2026-12-10 |
| P2 | Repo modes + runtime repos + project labels | ✅ done 2026-12-10 |
| P3 | TechLead task packs on the board | ✅ done 2026-12-10 |
| P4 | Labels UI + filters + project views | ✅ done 2026-12-10 |
| P5 | Depends on | ✅ done 2026-12-10 |
| P6 | Approval: automated (Claude Opus 5.5, medium) or HITL | ✅ done 2026-12-10 (live reviewer run confirmed) |
| P7 | README, screenshots, 0.2.0 tag | planned |

All shapes start in `src/protocol.ts`, as that file's header asks.

---

## Decisions (Andrii, 2026-12-10)

| # | Decision |
| --- | --- |
| D1 | **One global board.** It holds tickets with no project and tickets with projects. A ticket with a project also carries that project's label. Filtering the board to one project hides that project's label on the cards (it would be on every card). |
| D2 | **Home for no-repo tickets is the vault.** Tickets are vault notes in a new `tickets/` folder: `tickets/<project>/<ticket note>`. The note format follows the TechLead work-task schema, and TechLead packs show on the board. |
| D3 | **Automated reviewer:** Claude, model Opus 5.5 (`claude-opus-5-5`), effort medium. |
| D4 | **Fork only.** No upstream PRs. |
| D5 | **Agents may add repos** to a ticket when the work needs code in that repo. The ticket records why. |
| D6 | `tickets/<project>/`: **`<project>` is the Orca project (repo) name**; `no-project/` for the rest. |
| D7 | Vault schema updated: `tickets/` row in `AGENTS.md` and `AGENTS.schema.md` ownership tables, Ticket page type and frontmatter in `AGENTS.schema.md` (applied 2026-12-10). |
| D8 | **Only the result goes into the note** (`## Outcome`). The thread stays in plugin storage. |

---

## P0. Fork setup ✅

Done:

- MCP server renamed `tickets` → `ticket-board`, port 47821 → **47831** (`src/protocol.ts`,
  `src/worker/mcp.ts`, the prompt in `src/worker/runs.ts`, `orca-plugin.json`).
- `orca-plugin.json`: version `0.2.0-dev`, author/repository/homepage → `anis-dp`.
- `orca plugin validate .` passes; `orca plugin test .` 8/8 pass.
- `dixitram.ticket-board` uninstalled (its storage held one test ticket, `BRAI-1 Start task test`).
- Fork installed from the folder as **`local.ticket-board` 0.2.0-dev**, running; MCP answers
  `initialize` on `http://127.0.0.1:47831/mcp` as `ticket-board`.

Dev loop from here:

- A folder install is pinned to its content hash. After code changes, either reinstall
  (`orca plugin install ~/Documents/orca-plugins/orca-ticket-board --approve <new fingerprint>`)
  or, while developing, `orca plugin disable local.ticket-board` and
  `orca plugin dev watch ~/Documents/orca-plugins/orca-ticket-board`.
- Before each commit: `orca plugin test .`, `orca plugin check .`.
- `orca plugin types .` once, then extend `.orca/types/tsconfig.json`.
- Once pushed to GitHub, install from `anis-dp/orca-ticket-board` instead of the folder.

---

## P1. One global board, tickets as vault notes ✅

Built as below, with these specifics:

- `src/worker/vault.ts`: note read/write (line-based frontmatter, unknown keys kept), status-letter
  renames with the old stem in `aliases:`, `## Outcome`, `tickets/0. tickets - index.md`.
- Keys: no-project tickets use the board prefix (`NP`); each project folder gets its own prefix
  (`APP`, `DM` …); the key number is the note's file number.
- No-project tickets already run in the vault (`agent.launch` in the vault's workspace). Project
  tickets get a worktree of their Orca project, found by name. The full repo modes are P2.
- The board's "Default project" preselects the project for new tickets and drives untracked
  sessions. Settings has the vault path (default `~/Documents/brain`).
- Watcher on `<vault>/tickets/` so Obsidian edits show on the board.
- Tests: 10/10 (`orca plugin test .`), `orca plugin check .` ok. Live smoke test against the real
  vault: board opened, `NP-1` written to `tickets/no-project/`, deleted.
- Old storage-only tickets are not migrated (there were none to keep).

### Today

- Data lives in the plugin's storage: `board:<id>`, `tickets:<boardId>` (`src/worker/store.ts`).
- `openBoard` (`src/worker/sessions.ts`) makes one board per focused project; its pointer file
  sits in that project's `.git/ticket-board/`.

### Target

**Vault notes are the source of truth for ticket definitions. Plugin storage keeps runtime state.**

| What | Where |
| --- | --- |
| Ticket definition: title, description, stage, priority, labels, depends on, repo mode, repos and links, approval mode, agent | Note frontmatter + body in the vault |
| Runtime: agent run, thread (comments, questions, checklist), review rounds | Plugin storage, keyed by ticket key |
| On completion: summary, repo links (PRs), review verdict | Written back into the note (`## Outcome` section) |

Folder layout (`~/Documents/brain`):

```
tickets/
  0. tickets - index.md            # board catalog (generated table, Dataview-friendly)
  no-project/
    1. o - <slug>.md
  <project>/                        # one folder per Orca project (repo), e.g. data-manager/
    1. w - <slug>.md
    2. b - <slug>.md
```

- File names follow the vault rule `<n>. <st> - <slug>.md`. `<n>` is per project folder.
- **Ticket key** = `<PREFIX>-<n>`, with the prefix per project folder (`NP` for no-project,
  e.g. `DM` for data-manager), stored in frontmatter as `key:`.
- **Status letter follows the board stage**, renaming the file as the vault rules require
  (old stem kept in `aliases:`):

| Board stage | `status:` | Letter |
| --- | --- | --- |
| Backlog, Todo (all deps met) | `open` | `o` |
| Backlog, Todo (deps not met) | `blocked` | `b` |
| In Progress, AI Review, Review | `in_progress` (+ `board_stage:`) | `w` |
| Done | `done` | `x` |
| Cancelled (new column, hidden by default) | `cancelled` | `c` |

Ticket note frontmatter (TechLead work-task schema + board fields):

```yaml
---
title: <short actionable title>
kind: task
task_role: ticket            # TechLead pack tasks keep task_role: work
key: DM-4
status: open
board_stage: todo
priority: none
labels: [investigation]      # the project label is derived, not stored
depends_on: [DM-2, NP-7]     # ticket keys (TechLead packs use sequence ints, mapped in P3)
repo_mode: default           # none | default | manual
project: data-manager        # Orca project name; absent for no-project
repos: []                    # filled at start/runtime, see P2
approval: hitl               # hitl | auto
agent: claude
blast_radius: { services: [], in_scope: [], out_of_scope: [] }   # optional, as TechLead
updated: 2026-12-10
sources: []
tags: [kind/task, task/ticket]
aliases: [4. o - <slug> · tickets/data-manager]
---
```

Body: `## Objective`, `## Acceptance criteria / scenarios` (Gherkin, as TechLead), then
`## Outcome` written by the board on completion.

### Worker changes

| File | Change |
| --- | --- |
| new `src/worker/vault.ts` | Read/write ticket notes: parse frontmatter (small YAML subset, no new dependency, or a vendored parser; decide in P1), render notes, rename on stage change, keep old stem in `aliases:`, update `0. tickets - index.md`. Watch `tickets/**` (`fs.watch`, debounced) so edits made in Obsidian show on the board. |
| `store.ts` | Ticket list = notes from `vault.ts` merged with runtime state from storage. Writes still go through the one serial queue. |
| `sessions.ts` `openBoard` | One global board. Its pointer file moves to `~/Documents/brain/.git/ticket-board/global.board` (inside `.git`, so it is never committed), opened in the vault's main workspace. |
| `index.ts` `ticket.create` | Takes a project (or none), writes the note in `tickets/<project>/`. |
| Board settings | `vaultPath` (default `~/Documents/brain`), `ticketsDir` (default `tickets`). |

### Vault schema (applied, D7)

`AGENTS.md` and `AGENTS.schema.md` list `tickets/<orca-project>/` in the ownership tables.
`AGENTS.schema.md` has the Ticket page type and its frontmatter, which the plugin's note writer
must follow.

---

## P2. Repo modes, runtime repos, project labels ✅

Built as below, with these specifics:

- `repo_mode` and `repos:` live in the note. Each repo is one JSON line in fixed key order (valid
  YAML, no parser needed): name, role, projectId, workspaceId, path, branch, reason, addedBy, links.
- `default` mode picks the board's default project at creation; with no default the ticket runs as
  `none` and the drawer says so.
- Starting a project ticket records its primary repo with the new worktree's path and branch.
- MCP `list_repos`, `add_repo` (reason required, idempotent by name or path, worktree without a
  second agent), `link_repo` (http(s) only, repo must be on the ticket).
- Panel: `ticket.repo.add` / `ticket.repo.remove` (primary can't be removed) / `ticket.link.add` /
  `ticket.link.remove`; Repos section in the drawer; repo chips and a PR marker on cards; "Board
  default (…)" in the new-ticket project picker.
- A removed linked worktree is forgotten; the run goes on. Linked worktrees no longer show as
  untracked sessions.
- Not built: moving a ticket to another project after creation (it would change the key and the
  note's folder). Create a new ticket instead.
- Tests 13/13, `orca plugin check .` ok, live smoke test against the vault (repo add, refusal hint,
  PR link in the note), test ticket deleted.

### Orca host API limits (checked in the plugin typings)

| Call | Use |
| --- | --- |
| `project.list` → `{id, name, kind: 'git'\|'folder', path}` | Pickers; resolve a repo an agent names. |
| `workspace.create {projectId, name, baseBranch, agent?, prompt?}` | **Git projects only**: new branch + worktree. |
| `workspace.list` | Find the vault's main workspace. |
| `agent.launch {workspaceId, agent, prompt}` | Start an agent in any existing workspace. **No model or effort parameter.** |
| `terminal.create {workspaceId, command}` | Run a given command (used for the reviewer, P6). |

Not in the API: registering a project with Orca. An agent can only add a repo that is already
registered; otherwise the tool answers with `orca repo add --path …`.

### Modes

| `repo_mode` | Agent starts in | Notes |
| --- | --- | --- |
| `none` | The **vault's main checkout** (`agent.launch` in its workspace). No worktree. | Investigations write notes straight into the vault. The prompt tells agents not to edit index notes (parallel tickets would collide); the board updates `0. tickets - index.md` itself. |
| `default` | `workspace.create` in the board's default project | No default set → runs as `none`, and the card says so. |
| `manual` | `workspace.create` in `project:` | |
| + runtime repos | Worktrees the agent adds with `add_repo` | Any mode. |

The **primary** repo is where the agent's terminal starts. Others are **linked**; the agent works in
their worktree paths from the same terminal.

```ts
export interface RepoLink { kind: 'branch' | 'pr' | 'commit' | 'issue' | 'other'; url: string; title?: string; at: number; by: Author }
export interface TicketRepo {
  projectId: string; name: string; role: 'primary' | 'linked'
  workspaceId: string | null; path: string | null; branch: string | null
  links: RepoLink[]; addedBy: Author; reason?: string
}
```

`repos` is stored in the note's frontmatter (name, role, branch, links, reason), and the
workspace ids in plugin storage.

### Project label (D1)

- Derived from `project:` (or the primary repo), never stored in `labels:`. Shown as a chip with
  the project's color.
- A ticket with linked repos shows one project chip per repo.
- Moving a ticket to another project moves its note to `tickets/<new project>/` with a new key;
  the old key stays in `aliases:`.

### MCP tools (`src/worker/mcp.ts`)

| Tool | Input | Does |
| --- | --- | --- |
| `list_repos` | `{ key }` | Git projects Orca knows, and the ticket's current repos. |
| `add_repo` | `{ key, repo, reason }` | `reason` is required (D5): which part of the ticket needs code in this repo. Creates a worktree on branch `<key>-<slug>` (`workspace.create`, no agent), returns its path, records it on the ticket. Refused when the repo isn't registered (hint: `orca repo add`). Idempotent per repo. |
| `link_repo` | `{ key, repo, kind, url, title? }` | Adds a branch/PR/commit/issue link; http(s) only. The prompt asks the agent to link every PR it opens. |

`get_ticket` and `buildPrompt` gain a **Repos** block (cut first when the 4096-character prompt
limit is hit; `get_ticket` has the full list).

### UI (`src/editor/main.ts`)

- New-ticket dialog and side panel (`openCreateDialog`, `renderSide`): **Project** (No project /
  pick one) and **Repo mode**.
- Drawer: **Repos** section (role, branch, path → `workspace.open`, link chips, "added by agent:
  reason", "+ repo", "+ link").
- Card (`renderCard`): project chips; PR icon when a repo has a PR link.

---

## P3. TechLead task packs on the board (D2) ✅

Built as below, with these specifics:

- Packs come from `projects/<p>/initiatives/<n>. <st> - <slug>/3. tasks/`. Initiatives lettered
  `x`/`c` and packs with no open/blocked/in_progress task are skipped; cancelled tasks too.
- File names with a lane and a Jira segment (`2. b - [qa] - AICO-1 - slug.md`) are read; `jira:`
  in frontmatter wins. Key = `<initiative prefix>-<sequence>` (e.g. `COMP-10`); `depends_on: [1, 2]`
  → same-pack keys (shown in the drawer; gating is P5).
- `project_path` from the index frontmatter or its Meta line; `vault-only` → runs in the vault.
  A path that is not a registered Orca Git project (e.g. a parent folder such as
  `~/Documents/measurabl`) refuses In Progress with the `orca repo add` hint.
- The board writes only `status`, `updated`, the file letter (old stem in `aliases:` as
  `<stem> · <initiative>`) and a `## Outcome` at the end. It writes only when the board moved the
  task: a status it doesn't know (legacy `ready`) is left as written. Title/description edits and
  delete are refused. Review vs In Progress is kept in runtime (the note says in_progress).
- The agent prompt opens with TechLead's hand-off line (`Execute <note> with
  developer-task-execution; Jira <key>; respect blast_radius; stop at exit criteria`).
- Board setting "Show active TechLead task packs" (on by default); the watcher also follows
  `projects/**/3. tasks/`.
- Found in the live check: 186 pack tasks overflowed Orca's 1 MiB panel answer. The board now
  sends a 1,200-character preview of each pack task (451 KB); the note and `get_ticket` have the
  full text.
- Found by the tests: notes read before anything was saved got a new random id per read; ids are
  now derived from the key.
- Not built: renaming the initiative folder to `w` when its first task starts (the TechLead skill
  rule). Do it by hand or with the skill.
- Tests 14/14; read-only live check against the vault (9 packs, 186 tasks, vault unchanged).

TechLead (`techlead-plan-decomposition`) keeps writing its packs where it does today:
`projects/<repo>/initiatives/<n>. <st> - <slug>/3. tasks/<n>. <st> - [<lane>] - <slug>.md`, with
`kind: task`, `task_role: work`, `status`, `depends_on: [<sequence ints>]`, `blast_radius`,
`requirements`, `project_rules`.

The board **shows those notes in place** (no copies):

| TechLead field | Board |
| --- | --- |
| folder `initiatives/<slug>/3. tasks/` | label `initiative:<slug>` |
| lane `[devops]`, `[qa]`, `[doc]`, `[q]` | label `lane:<lane>` |
| `status` + letter | stage (`open` → Todo, `blocked` → Todo with lock, `in_progress` → In Progress, `done` → Done, `cancelled` → Cancelled) |
| `depends_on: [1, 2]` | dependencies on the same pack's tasks 1 and 2 |
| `blast_radius.in_scope` + the index's `project_path` | project (repo) and `repo_mode: manual` |
| `jira:` key, when present | a link on the ticket |
| key | `<initiative short prefix>-<sequence>`, e.g. `ER-3` |

Rules:

- The board changes a pack task only the way the vault rules allow: status, letter rename, old
  stem in `aliases:`. It never rewrites objective, blast radius or acceptance criteria.
- Starting an agent on a pack task uses the hand-off line TechLead already prints
  ("Execute … with developer-task-execution; respect blast_radius; stop at exit criteria") as the
  prompt opening, so the Developer skill runs as today.
- Board settings list the packs to show (default: every pack with an `open`/`in_progress`/`blocked`
  task). Done initiatives stay hidden.
- Board-native tickets that turn into real implementation work can still go through
  `architect-from-discovery` → TechLead; the investigation ticket then links the new pack.

---

## P4. Labels, filters, project views ✅

Built as below, with these specifics:

- Board labels: name + one of 8 colors (gray, red, orange, yellow, green, teal, blue, purple),
  unique names, ≤ 50. A name a ticket uses that the board doesn't have yet is added (gray)
  instead of refused. Removing a label from the board strips it from every ticket note.
- Ticket notes: `labels: [a, b]` (hand edits read back). Pack tasks: labels in runtime only, the
  TechLead note is untouched. Labels go into the agent prompt and `get_ticket`.
- UI: colored label chips on cards; label toggles + "new label" in the drawer; comma-separated
  labels in the new-ticket dialog; label manager in settings.
- Filter row: Project (All / No project / each), Label (All / No label / each), Initiative
  (All / Not from a pack / each), per viewer per board in `localStorage`. Filtered to one project,
  that project's chip is hidden on cards (D1). Drag-and-drop maps the drop slot among visible cards
  to the real column position. Untracked sessions hide while a filter is on.
- Removed the stale "Pick an Orca project" banner (a default project is optional since P1).
- Approval-mode filter: added in P6 with the approval modes.
- Tests 15/15; live check against the vault (label in the note, cleaned up).

| Area | Change |
| --- | --- |
| `protocol.ts` | `Board.labels: { id, name, color }[]` (fixed palette of 8 theme-safe colors). Tickets store label names in `labels:`. Derived labels (`project`, `initiative`, `lane`) are not stored. |
| `index.ts` | `board.update` takes `labels` (≤ 50, unique, ≤ 40 chars); removing one strips it from notes. `ticket.create/update` take `labels`. |
| `main.ts` | Chips on cards; multi-select in the dialog and drawer; label manager in settings. **Filter row**: project (All / No project / each project), label, initiative, approval mode, kept per viewer in `localStorage`. **When the filter is one project, that project's chip is hidden on cards** (D1). |
| Agents | Read labels (`get_ticket`, prompt); no write tool. |

---

## P5. Depends on ✅

Built as below, with these specifics:

- `src/worker/deps.ts`: `blockedBy` (deps not in a Done stage; a key not on the board doesn't
  block), `checkDeps` (known keys, not itself, no cycle; the error names the cycle path),
  `dependents`.
- Ticket notes: `depends_on: [KEYS]` written; while waiting in Backlog/Todo the note is
  `status: blocked`, letter `b`, flipping to `o` when the last dependency is Done (index too).
- Pack tasks are gated by their own `depends_on` (mapped to same-pack keys); editing it on the
  board is refused. The board does not flip a pack task's `b`/`o` on its own: TechLead owns it.
- Gate in `ticket.move` and `startRun`; `force: true` ("Start anyway") starts it and leaves a
  system comment. Auto-start (board setting, off by default) starts dependents waiting in the
  stage before the agent stage (Todo) when their last dependency reaches Done.
- Upstream outcome: the prompt lists each dependency with its outcome (cut to 300 chars) and note
  path; `get_ticket` gives the full outcome and repo links.
- Deleting a ticket removes its key from other tickets' `depends_on`.
- UI: lock + "blocked by …" on cards; drawer Dependencies section (Depends on with picker and
  remove, Blocks list, click a key to open it); "Start anyway" in the run box; auto-start checkbox.
- Tests 18/18. Live read: 186 pack tasks, 97 waiting on dependencies, no dangling keys; vault
  unchanged.

| Area | Change |
| --- | --- |
| Model | `depends_on` in the note: ticket keys, across projects and packs (keys are unique board-wide). Derived: `blockedBy`, `blocks`. A dependency is met when that ticket is Done. |
| Validation | No self, no unknown keys, **no cycles** (DFS). Deleting a ticket removes its key from other notes. |
| Gate | Moving a blocked ticket into In Progress is refused ("Blocked by DM-2, NP-7"). The drawer offers **Start anyway** (`run.start { force: true }`), recorded as a system comment. |
| Status letter | A ticket in Backlog/Todo with unmet deps is `b`, flipping to `o` when the last one is done (vault rule). |
| Auto-start (board option, off by default) | When a ticket reaches Done, each dependent waiting in Todo that is now unblocked moves to In Progress and starts. |
| Upstream output → downstream agent | `buildPrompt`: "Depends on: DM-2 *title* — outcome summary (cut), note path". `get_ticket` gives each dependency's full outcome and repo links. An investigation's notes thus feed the implementation tickets. |
| UI | Drawer **Depends on** (picker by key/title) and **Blocks** list; card lock icon + "blocked by DM-2". |

---

## P6. Approval: automated review or HITL

```ts
export type ApprovalMode = 'hitl' | 'auto'
// Board:  defaultApproval: ApprovalMode = 'hitl'
//         reviewer = { agent: 'claude', model: 'claude-opus-5-5', effort: 'medium', maxRounds: 2 }   // D3
// Ticket: approval (note frontmatter); review = { round, verdict, approvedBy, approvedAt, findings } (storage + Outcome)
// AgentRun: role: 'work' | 'review'
// Stage: isAutoReview — new default column "AI Review" after In Progress
```

Default columns: Backlog → Todo → In Progress → **AI Review** → Review → Done (+ hidden Cancelled).

```
In Progress ─agent done─▶ hitl ─▶ Review ─person: Approve─▶ Done
                                         └─person: Request changes─▶ In Progress (comment typed to the agent)
                       └▶ auto ─▶ AI Review: reviewer runs
                                   ├ approved ─▶ Done
                                   ├ changes requested, round < 2 ─▶ In Progress (findings → work agent)
                                   └ changes requested, round = 2 ─▶ Review + notification (falls back to you)
```

### Built (P6) ✅, confirmed live

- Approval per ticket (`approval:` in the note; runtime for pack tasks), board default, reviewer
  config (agent, model, effort, 1–5 rounds) in settings. Stages gain **AI Review** (`isAutoReview`);
  existing boards get it on load, and saving stages keeps the flag.
- hitl: done → Review; **Approve** / **Request changes** in the drawer (changes restart the agent in
  the same worktree with the comment). Dragging to Done counts as a person's approval.
- auto: done → AI Review → reviewer; `submit_review` approved → Done (dependents may auto-start),
  changes → rework in the same worktree; after `maxRounds` (2) a person decides in Review; a
  reviewer that stops without a verdict hands it to a person; Done by hand is a recorded override.
  Dragging into AI Review starts the reviewer.
- Note: `approval:` and `review: approved by claude (round 1)` / `approved by person` /
  `changes requested (round 2)`.
- **Reviewer launch:** `agent.launch` (Orca's managed launch) + an `agent.launch.before` hook that
  adds `--model '<model>' --effort '<effort>'` to that one launch (`contributes.hooks`). A plain
  `terminal.create` command was tried first and dropped.
- **Found live:** Orca caps one storage value at 256 KiB; the single `tickets:<board>` runtime array
  with 186 pack tasks overflowed it (since P3, runtime saves failed with packs shown; also the P4
  delete error). Runtime is now one value per ticket (`rt:<board>:<key>`) without the note text;
  untouched pack tasks aren't stored; only changed tickets are written; the old array is removed.
- **Live check (after Claude Code's one-time terminal onboarding and the Bypass Permissions
  acceptance, done by Andrii):** the reviewer ran as `claude … --model claude-opus-5-5 --effort
  medium` ("Opus 5.5 with medium effort"), Orca reported its status, `submit_review` landed, the
  ticket went to Done and the note got `review: approved by claude (round 1)`.
- **Found live:** Orca reports `working → done → working` within seconds of a launch while the
  prompt is delivered; the early `done` sent the review to a person. A `done` in the first 30 s of a
  run is now ignored (`TICKET_BOARD_EARLY_DONE_MS`, 0 in tests).
- Orca drops the launch prompt if the CLI sits on a blocking screen (onboarding, Bypass
  Permissions); the run then idles. Restart it once the screen is answered.
- Tests 25/25.

### Starting the reviewer with a fixed model (D3)

`agent.launch` has no model or effort parameter. Two ways, to try in this order:

1. `terminal.create { workspaceId: <primary workspace>, command: "claude --model claude-opus-5-5 --effort medium" }`,
   then send the review prompt with `terminal.sendText` once the CLI is ready. (The installed
   `claude` CLI has `--model` and `--effort`.) **To verify:** that Orca reports
   `agent.status.changed` for a Claude started this way, as it does for `agent.launch`.
2. If not: `agent.launch` plus an `agent.launch.before` hook (needs that capability) that adds
   the two flags to the command for reviewer runs only.

The reviewer runs in the **primary workspace**, so it sees the diff (for vault tickets: the vault).
Its prompt: ticket objective and acceptance criteria, the work agent's summary, repos and PR links,
"review, do not edit files; call `submit_review`".

| Area | Change |
| --- | --- |
| `runs.ts` | `moveToReview` → `afterWork(board, ticket)`, routing by approval mode. New `startReview`. |
| `mcp.ts` | `submit_review { key, verdict: 'approved' \| 'changes_requested', findings }`, accepted only from the ticket's active `role: 'review'` run. Findings go into the thread and the note's `## Outcome`. |
| `index.ts` | `ticket.approve`, `ticket.requestChanges { markdown }`. Dragging a `hitl` ticket to Done counts as approval and is recorded. Dragging an `auto` ticket to Done is a recorded person override. |
| Overview | `needsYou` reason `approval` for `hitl` tickets in Review; `auto` tickets in AI Review count as running. |
| UI | Approval select (HITL / Automated) in the dialog and side panel; card badge (person / robot); review rounds and verdicts in the thread; **Approve** / **Request changes** buttons. |

**Done does not mean merged or deployed.** PRs still go through each repo's own review and CI. The
plugin never merges.

---

## Tests (`src/worker/worker.test.ts`, `orca/testing` mock host, temp vault dir)

- P1: create/move/rename notes, status letters, `aliases:` kept, index regenerated, an Obsidian edit
  picked up by the watcher, runtime state survives a note rename.
- P2: start in each mode (`agent.launch` in the vault vs `workspace.create`); `default` without a
  default → `none`; `add_repo` without `reason` refused; unregistered repo → `orca repo add` hint;
  `link_repo` rejects non-http URLs; prompt ≤ 4096.
- P3: a sample TechLead pack shows with the right stages, labels, deps; a status change renames the
  file the vault way and leaves the body untouched.
- P4: label CRUD; project chip hidden when filtered to that project.
- P5: cycle refused; blocked move refused; `force` works; auto-start fires; `b`/`o` letter flips.
- P6: hitl → Review; auto → reviewer command `claude --model claude-opus-5-5 --effort medium` in the
  primary workspace; approved → Done; changes requested → work agent restarted with findings;
  round limit → Review + notification; `submit_review` refused from a work run.

---

## Open questions

None. Q1–Q3 answered as D6–D8.
