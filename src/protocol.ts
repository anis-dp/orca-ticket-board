// The one contract between the worker (src/worker/*), the board editor (src/editor/*),
// the sidebar panel (src/panel.tsx) and the agents' MCP tools. Change it here first.
export {}

// ── data ──────────────────────────────────────────────────────────────────────

export type AgentKind = string // an Orca agent id: 'claude', 'codex', 'gemini', ...

export interface Stage {
  id: string
  name: string
  /** Moving a ticket INTO this stage starts its agent. Default board: only "In Progress". */
  triggersAgent?: boolean
  /** Where a ticket goes when its agent finishes. Default board: "Review". */
  isReview?: boolean
  isDone?: boolean
  /** Automated review: a reviewer agent checks the work here ("AI Review"). */
  isAutoReview?: boolean
}

/** hitl: a person approves in Review. auto: a reviewer agent approves, or sends it back (up to maxRounds). */
export type ApprovalMode = 'hitl' | 'auto'
export interface ReviewerConfig {
  agent: AgentKind
  /** Claude only: passed as --model / --effort. */
  model: string
  effort: string
  maxRounds: number
}
export interface ReviewState {
  round: number // automated review rounds so far
  verdict: 'approved' | 'changes_requested' | null // of the latest round or approval
  findings: string | null
  approvedBy: Author | null
  approvedAt: number | null
}

export interface Board {
  id: string // 'b_' + random
  name: string
  keyPrefix: string // no-project tickets: NP-1, NP-2 …; project tickets use prefixes[folder]
  nextNumber: number // unused since tickets moved to vault notes (numbers come from the notes)
  /** Default Orca project (git repo) for new tickets, and whose worktrees show as untracked sessions. */
  projectId: string | null
  /** The vault (absolute path) whose `tickets/<project>/` notes hold this board's tickets. */
  vaultPath: string
  /** Key prefix per project folder ('data-manager' → 'DM') and per pack ('pack:<project>/<initiative>'). */
  prefixes: Record<string, string>
  /** Free labels and their colors. Project, initiative and lane chips are derived, not labels. */
  labels: BoardLabel[]
  defaultApproval: ApprovalMode
  reviewer: ReviewerConfig
  /** When a ticket reaches Done, start dependents waiting in the stage before the agent stage. */
  autoStart: boolean
  /** Show active TechLead packs (projects/<p>/initiatives/<i>/3. tasks/) on the board. */
  showPacks: boolean
  defaultAgent: AgentKind
  stages: Stage[] // ordered columns
  createdAt: number
}

export type Priority = 'none' | 'low' | 'medium' | 'high' | 'urgent'

export const LABEL_COLORS = ['gray', 'red', 'orange', 'yellow', 'green', 'teal', 'blue', 'purple'] as const
export type LabelColor = (typeof LABEL_COLORS)[number]
export interface BoardLabel {
  name: string // unique on the board, ≤ 40 chars
  color: LabelColor
}

export type RunState = 'starting' | 'working' | 'blocked' | 'waiting' | 'done' | 'error'

/** The agent run attached to a ticket (one at a time). */
export interface AgentRun {
  /** work: the ticket's agent. review: the automated reviewer. */
  role: 'work' | 'review'
  agent: AgentKind
  workspaceId: string
  terminalId: string | null
  state: RunState
  startedAt: number
  stateAt: number
  endedAt: number | null
  error?: string
}

export type Author = { kind: 'person' } | { kind: 'agent'; agent: AgentKind } | { kind: 'system' }

/** How the ticket's primary repo was chosen: none (runs in the vault), the board default, or picked. */
export type RepoMode = 'none' | 'default' | 'manual'

export type RepoLinkKind = 'branch' | 'pr' | 'commit' | 'issue' | 'other'
export interface RepoLink {
  kind: RepoLinkKind
  url: string // http(s) only
  title?: string
  at: number
  by: Author
}

/** A TechLead work task shown on the board in place (`projects/<p>/initiatives/<i>/3. tasks/`). */
export interface PackInfo {
  vaultProject: string // 'measurabl', 'inveniam.io' …
  initiative: string // initiative slug, e.g. 'dq6-billai-automation'
  sequence: number
  lane: string | null // 'devops' | 'qa' | 'doc' | 'q'
  jira: string | null
  /** The pack index's project_path: a repo path, or null for vault-only. */
  repoPath: string | null
}

/** A repo the ticket touches. `primary` is where its agent starts; agents add `linked` ones with add_repo. */
export interface TicketRepo {
  name: string // Orca project name
  projectId: string | null
  role: 'primary' | 'linked'
  /** The ticket's worktree of this repo, once created. */
  workspaceId: string | null
  path: string | null
  branch: string | null
  links: RepoLink[]
  addedBy: Author
  /** Why the agent added it (required from agents). */
  reason?: string
}

export interface Comment {
  id: string
  author: Author
  markdown: string
  at: number
}

export type TaskStatus = 'todo' | 'doing' | 'done' | 'skipped' | 'failed'
export interface TaskItem {
  id: string
  title: string
  status: TaskStatus
  note?: string
}

export interface Question {
  id: string
  title: string
  body?: string
  /** Choices; empty = free-text answer. */
  options: string[]
  allowText: boolean
  status: 'open' | 'answered' | 'cancelled'
  answer?: { choice?: string; text?: string; at: number }
  askedAt: number
}

// A ticket's definition lives in its vault note (`notePath`): key, title, description, stageId, priority,
// agent, project, summary. Everything else is runtime state in plugin storage (src/worker/vault.ts).
export interface Ticket {
  id: string // 't_' + random
  boardId: string
  key: string // 'TB-12'
  /** Orca project (repo) name; null = no project (the agent runs in the vault). Decides the note's folder. */
  project: string | null
  repoMode: RepoMode
  /** Set for TechLead pack tasks: the board only changes their status, letter and ## Outcome. */
  pack: PackInfo | null
  /** null = board default (note `approval:`; runtime only for pack tasks). */
  approval: ApprovalMode | null
  review: ReviewState
  /** Label names (note frontmatter `labels:`; runtime only for pack tasks). */
  labels: string[]
  /** Keys of tickets this one depends on; met when they are Done (note `depends_on:`; read-only on pack tasks). */
  dependsOn: string[]
  /** Primary + linked repos with their worktrees and links (note frontmatter `repos:`). */
  repos: TicketRepo[]
  /** Note path relative to board.vaultPath; null until first written. */
  notePath: string | null
  title: string
  description: string // markdown
  stageId: string
  priority: Priority
  /** Overrides board.defaultAgent; null = board default. */
  agent: AgentKind | null
  position: number // order inside its column
  createdAt: number
  updatedAt: number
  run: AgentRun | null
  comments: Comment[]
  tasks: TaskItem[]
  questions: Question[]
  /** Final summary from complete_ticket. */
  summary: string | null
  /** When set_tasks first posted the checklist / when complete_ticket ran (thread placement). */
  tasksAt?: number
  summaryAt?: number
}

/** An Orca worktree session in the board's project that no ticket owns yet ("Untracked sessions"). */
export interface Session {
  workspaceId: string
  name: string
  branch: string | null
  /** workspace.list agent status; null when Orca reports none. */
  state: 'working' | 'permission' | 'done' | 'active' | 'inactive' | null
}

export interface BoardSnapshot {
  board: Board
  tickets: Ticket[]
  /** Untracked sessions of board.projectId (the main checkout excluded). */
  sessions: Session[]
  /** Agent ids Orca can launch, for pickers. */
  agents: AgentKind[]
}

/** What the sidebar panel shows. */
export interface Overview {
  boards: { id: string; name: string }[]
  running: { boardId: string; key: string; title: string; state: RunState; agent: AgentKind }[]
  needsYou: { boardId: string; key: string; title: string; reason: 'question' | 'blocked' | 'review' }[]
}

// ── the board file ─────────────────────────────────────────────────────────────
// A `*.board` file holds ONLY a pointer: {"board":"b_xxx"}. Ticket definitions live in vault notes,
// runtime in the worker's storage. An empty/new file → editor calls board.create, then writes the id in.

export interface BoardFile {
  board: string | null
}

// ── panel/editor ⇄ worker ──────────────────────────────────────────────────────

declare module 'orca' {
  interface PluginRequests {
    'board.create': { input: { name: string; keyPrefix: string }; output: BoardSnapshot }
    'board.get': { input: { boardId: string }; output: BoardSnapshot }
    'board.update': {
      input: { boardId: string; patch: Partial<Pick<Board, 'name' | 'projectId' | 'vaultPath' | 'showPacks' | 'labels' | 'autoStart' | 'defaultApproval' | 'reviewer' | 'defaultAgent' | 'stages'>> }
      output: BoardSnapshot
    }
    /** Orca projects (git repos) to pick from for board.projectId. */
    'projects.list': { output: { projects: { id: string; name: string; path: string }[] } }

    'ticket.create': {
      /** project: null = none; undefined with repoMode 'default' = the board's default project. */
      input: { boardId: string; title: string; description?: string; stageId?: string; priority?: Priority; agent?: AgentKind | null; project?: string | null; repoMode?: RepoMode; labels?: string[]; approval?: ApprovalMode | null }
      output: Ticket
    }
    'ticket.update': {
      input: { ticketId: string; patch: Partial<Pick<Ticket, 'title' | 'description' | 'priority' | 'agent' | 'labels' | 'dependsOn' | 'approval'>> }
      output: Ticket
    }
    /** Move (and reorder). Entering a triggersAgent stage starts the agent. */
    /** force: start the agent even though dependencies are not Done ("Start anyway"). */
    'ticket.move': { input: { ticketId: string; stageId: string; position?: number; force?: boolean }; output: Ticket }
    'ticket.delete': { input: { ticketId: string }; output: { ok: true } }
    /** A person's comment. If the ticket's agent is running, it is also typed into its terminal. */
    'ticket.comment': { input: { ticketId: string; markdown: string }; output: Ticket }
    'question.answer': { input: { ticketId: string; questionId: string; choice?: string; text?: string }; output: Ticket }
    /** Start / restart the agent by hand (same as moving into the trigger stage). */
    'run.start': { input: { ticketId: string; force?: boolean }; output: Ticket }
    /** A person adds a repo to the ticket (no worktree yet; the agent's add_repo creates one). */
    'ticket.repo.add': { input: { ticketId: string; repo: string }; output: Ticket }
    /** Remove a linked repo from the ticket (its worktree stays). The primary cannot be removed. */
    'ticket.repo.remove': { input: { ticketId: string; repo: string }; output: Ticket }
    'ticket.link.add': { input: { ticketId: string; repo: string; kind: RepoLinkKind; url: string; title?: string }; output: Ticket }
    'ticket.link.remove': { input: { ticketId: string; repo: string; url: string }; output: Ticket }
    /** A person approves the work: the ticket moves to Done. */
    'ticket.approve': { input: { ticketId: string }; output: Ticket }
    /** A person sends it back: the comment goes to the agent, which restarts in the same worktree. */
    'ticket.requestChanges': { input: { ticketId: string; markdown: string }; output: Ticket }
    /** Open the ticket's vault note in Orca. */
    'note.open': { input: { ticketId: string }; output: { ok: true } }
    /** Show the run's workspace + terminal in Orca. */
    'run.open': { input: { ticketId: string }; output: { ok: true } }

    'overview.get': { output: Overview }
    /** Open (creating if needed) the global board in a full-width tab. */
    'board.open': { output: { boardId: string } }
    /** Turn an untracked session into a ticket in `stageId`, linked to its worktree. */
    'session.adopt': { input: { boardId: string; workspaceId: string; stageId: string }; output: Ticket }
  }
  interface PluginPanelEvents {
    /** After any change to a board or its tickets (UI, agent status, MCP). Re-fetch or patch. */
    'board.changed': { boardId: string; ticket?: Ticket }
    'overview.changed': Overview
  }
}

// ── agents ⇄ worker: MCP tools ─────────────────────────────────────────────────
// Served by the worker over Streamable HTTP (stateless JSON-RPC) at MCP_URL; contributed in the
// manifest as mcpServers[{name:'ticket-board', url: MCP_URL}]. Every tool takes `key` ('TB-12').
//
//   get_ticket      { key }                                  → ticket as markdown (desc, comments, tasks, questions)
//   post_comment    { key, markdown }                        → ok
//   set_tasks       { key, items: {id?,title,status?}[] }    → replaces the checklist
//   update_task     { key, id, status, note? }               → one item
//   ask_question    { key, title, body?, options?, allowText? } → { questionId }; the answer arrives
//                    later typed into the agent's terminal. Agent should stop and wait.
//   complete_ticket { key, summary }                         → summary stored, ticket → review stage
//   list_repos      { key }                                  → Orca git projects + the ticket's repos
//   add_repo        { key, repo, reason }                    → worktree of that repo for the ticket; its path
//   link_repo       { key, repo, kind, url, title? }         → a branch/PR/commit/issue link on one of its repos
//   submit_review   { key, verdict, findings }               → reviewer only: approved → Done; changes_requested → rework

export const MCP_PORT = 47831
export const MCP_URL = `http://127.0.0.1:${MCP_PORT}/mcp`
