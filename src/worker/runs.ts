// A ticket's agent run: start it in a fresh worktree, follow Orca's agent status, and type a
// person's comments and answers into its terminal.
import { join } from 'node:path'
import type { OrcaWorkerApi, PluginEvents } from 'orca/worker'
import type { AgentRun, Board, Comment, RunState, Ticket } from '../protocol'
import { fail, newId, placeInColumn, type Store } from './store'
import { findProject, reposMarkdown, sameWorkspace, upsertRepo, worktreeOf } from './repos'
import { blockedBy } from './deps'

export type Ctx = { orca: OrcaWorkerApi; store: Store }

/** Agent ids Orca launches (the `agent.resume` enum), for pickers. */
export const AGENTS = ['claude', 'codex', 'gemini', 'opencode', 'cursor', 'copilot', 'qwen-code', 'droid', 'grok', 'kimi', 'kiro', 'pi']

const ACTIVE: RunState[] = ['starting', 'working', 'blocked', 'waiting']
export const isActive = (run: AgentRun | null) => !!run && !run.endedAt && ACTIVE.includes(run.state)
/** Its terminal is still there to type into (a `done` agent sits at its prompt). */
const canType = (run: AgentRun | null): run is AgentRun & { terminalId: string } =>
  !!run && !!run.terminalId && !run.endedAt && run.state !== 'error'

export const systemComment = (markdown: string): Comment => ({ id: newId('c_'), author: { kind: 'system' }, markdown, at: Date.now() })

const notify = (ctx: Ctx, title: string, body?: string) =>
  ctx.orca.host.call('notifications.show', { title, body }).catch((e) => ctx.orca.log(`notify failed: ${e}`))

export const approvalOf = (board: Board, t: Ticket) => t.approval ?? board.defaultApproval

/**
 * After the work agent finishes. hitl → Review (a person approves). auto → AI Review; the caller then
 * starts the reviewer (startReview) outside the store lock. Returns what happened.
 */
export function afterWork(board: Board, tickets: Ticket[], t: Ticket): 'review' | 'auto-review' | null {
  const here = board.stages.find((s) => s.id === t.stageId)
  if (here?.isDone || here?.isReview || here?.isAutoReview) return null
  const ai = board.stages.find((s) => s.isAutoReview)
  if (approvalOf(board, t) === 'auto' && ai) {
    t.stageId = ai.id
    placeInColumn(tickets, t)
    return 'auto-review'
  }
  moveToReview(board, tickets, t)
  return 'review'
}

/** Move to the board's review stage, if it has one and the ticket is not done already. */
export function moveToReview(board: Board, tickets: Ticket[], ticket: Ticket): void {
  const review = board.stages.find((s) => s.isReview)
  const here = board.stages.find((s) => s.id === ticket.stageId)
  if (!review || here?.isReview || here?.isDone) return
  ticket.stageId = review.id
  placeInColumn(tickets, ticket)
}

export const slug = (s: string) => s.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 32).replace(/-$/, '')

/** Orca refuses prompts and terminal text longer than this (PLUGIN_HOST_TEXT_MAX_LENGTH). */
export const TEXT_MAX = 4096

/** Cuts text to max characters, ending with a pointer to get_ticket when it had to cut. */
function fit(text: string, max: number, key: string): string {
  if (text.length <= max) return text
  const note = ` … (cut: call get_ticket key="${key}" for the full text)`
  return text.slice(0, max - note.length) + note
}

export function buildPrompt(ticket: Ticket, vaultPath?: string, tickets: Ticket[] = []): string {
  const k = ticket.key
  const comments = ticket.comments
    .map((c) => `- ${c.author.kind === 'agent' ? `agent (${c.author.agent})` : c.author.kind}: ${c.markdown}`)
    .join('\n')
  const pack = ticket.pack
  // TechLead tasks: the hand-off line TechLead prints, so developer-task-execution runs as it does today.
  const head = pack && vaultPath && ticket.notePath
    ? `Execute ${join(vaultPath, ticket.notePath)} with developer-task-execution${pack.jira ? `; Jira ${pack.jira}` : ''}; respect blast_radius; stop at exit criteria. Board ticket ${k}.`
    : `You are working on ticket ${k}: ${ticket.title}`
  const tail = [
    '',
    `Report on the ticket with the \`ticket-board\` MCP tools, always passing key="${k}":`,
    '1. First call set_tasks with your plan as a short checklist; keep it current with update_task.',
    '2. Use post_comment for notable progress or findings.',
    '3. When you need a decision from a person, call ask_question, then STOP and wait: the answer will be typed here as a new message.',
    '4. When the work is finished, call complete_ticket with a short summary of what you changed.',
    'Use get_ticket to re-read the ticket at any time.',
    'If the work needs code in a repo this ticket does not have yet, call add_repo with the repo name (list_repos lists them) and a reason, then work in the path it returns. Call link_repo for every branch or PR you push.',
    ...(vaultPath && ticket.notePath && !pack ? [`The ticket is the vault note ${join(vaultPath, ticket.notePath)}; the board writes it, do not edit it.`] : []),
    ...(vaultPath && !ticket.project && !pack
      ? ['You are in the vault. Write findings as new notes following its AGENTS.md. Do not edit index notes (0. … - index); other agents write here too.']
      : [])
  ].join('\n')
  const repos = reposMarkdown(ticket)
  const spec = pack ? 'The task note above is the spec; read it first.' : ticket.description || '(no description)'
  const labels = ticket.labels.length ? [`Labels: ${ticket.labels.join(', ')}`, ''] : []
  // What upstream tickets produced: their outcome (cut) and note, so this agent builds on it.
  const deps = ticket.dependsOn
    .map((k) => tickets.find((x) => x.key === k))
    .filter((d): d is Ticket => !!d)
    .map((d) => `- ${d.key} ${d.title}${d.summary ? ` — ${d.summary.replace(/\s+/g, ' ').slice(0, 300)}` : ''}${vaultPath && d.notePath ? ` (${join(vaultPath, d.notePath)})` : ''}`)
  const depLines = deps.length ? ['Depends on (use what they produced; get_ticket has their full outcome):', ...deps, ''] : []
  const body = [...labels, ...depLines, spec, ...(repos ? ['', 'Repos:', repos] : []), ...(comments ? ['', 'Comments so far:', comments] : [])].join('\n')
  // Instructions always survive; a long description/comment list is cut and get_ticket has the rest.
  return [fit(head, 600, k), '', fit(body, TEXT_MAX - Math.min(head.length, 600) - tail.length - 3, k), tail].join('\n')
}

/** Where a ticket's agent runs: a new worktree of its Orca project, or the vault's own workspace for no-project tickets. */
export type Target = { kind: 'worktree'; projectId: string; name: string } | { kind: 'vault'; workspaceId: string }

export async function resolveTarget(ctx: Ctx, board: Board, t: Ticket): Promise<Target> {
  // A TechLead task runs in its pack's product repo (project_path), or the vault for vault-only packs.
  if (t.pack) {
    if (!t.pack.repoPath) return { kind: 'vault', workspaceId: await vaultWorkspace(ctx, board) }
    const p = await findProject(ctx, t.pack.repoPath)
    return { kind: 'worktree', projectId: p.id, name: p.name }
  }
  if (t.project) {
    const { projects } = await ctx.orca.host.call('project.list', {})
    const p = projects.find((x) => x.kind === 'git' && x.name === t.project && (!x.hostId || x.hostId === 'local')) ?? projects.find((x) => x.kind === 'git' && x.name === t.project)
    return p ? { kind: 'worktree', projectId: p.id, name: p.name } : fail(`Orca has no Git project named "${t.project}". Add it with: orca repo add --path <repo>`, 'conflict')
  }
  return { kind: 'vault', workspaceId: await vaultWorkspace(ctx, board) }
}

/** The Orca workspace whose path is the vault (its main checkout). */
export async function vaultWorkspace(ctx: Ctx, board: Board): Promise<string> {
  const { workspaces } = await ctx.orca.host.call('workspace.list', {})
  const norm = (p: string) => p.replace(/\/+$/, '')
  const w = workspaces.find((x) => norm(x.path) === norm(board.vaultPath))
  return w ? w.id : fail(`No Orca workspace for the vault ${board.vaultPath}. Add it with: orca repo add --path ${board.vaultPath}`, 'conflict')
}

/** Start the ticket's agent unless one is running. Throws when it has nowhere to run (resolveTarget). */
export async function startRun(ctx: Ctx, ticketId: string, opts: { force?: boolean; rework?: boolean } = {}): Promise<Ticket> {
  // Claim the run under the lock (state starting, no workspace yet) so a second start is a no-op,
  // then create the workspace outside it: worktree setup can take a while.
  const claim = await ctx.store.editTicket(
    (t) => t.id === ticketId,
    async (t, board, tickets) => {
      if (isActive(t.run)) return null
      // Rework after a review was already past the gate once.
      const waiting = opts.rework ? [] : blockedBy(board, tickets, t)
      if (waiting.length && !opts.force) fail(`${t.key} is blocked by ${waiting.join(', ')}. Use Start anyway to start it now.`, 'conflict')
      if (waiting.length) t.comments.push(systemComment(`Started anyway while blocked by ${waiting.join(', ')}.`))
      const target = await resolveTarget(ctx, board, t)
      const agent = t.agent ?? board.defaultAgent
      const now = Date.now()
      // A finished run whose worktree still exists: rerun there instead of making a new worktree.
      const reuse = t.run && !t.run.endedAt && t.run.workspaceId ? t.run.workspaceId : null
      t.run = { role: 'work', agent, workspaceId: reuse ?? '', terminalId: null, state: 'starting', startedAt: now, stateAt: now, endedAt: null }
      return { target, agent, reuse, name: `${t.key.toLowerCase()}-${slug(t.title)}`.replace(/-$/, ''), prompt: buildPrompt(t, board.vaultPath, tickets) }
    }
  )
  if (!claim) return ticketById(ctx, ticketId)
  let created: { workspaceId: string; terminalId?: string } | null = null
  let error = ''
  try {
    const { reuse, target, agent, name, prompt } = claim
    const launchIn = reuse ?? (target.kind === 'vault' ? target.workspaceId : null)
    created = launchIn
      ? { workspaceId: launchIn, ...(await ctx.orca.host.call('agent.launch', { workspaceId: launchIn, agent, prompt })) }
      : await ctx.orca.host.call('workspace.create', { projectId: (target as { projectId: string }).projectId, name, agent, prompt })
  } catch (e) {
    error = e instanceof Error ? e.message : String(e)
  }
  // The new worktree's path and branch, for the ticket's primary repo.
  const fresh = created && claim.target.kind === 'worktree' && !claim.reuse ? await worktreeOf(ctx, created.workspaceId) : null
  return ctx.store.editTicket(
    (t) => t.id === ticketId,
    (t) => {
      if (fresh && created && claim.target.kind === 'worktree')
        upsertRepo(t, { name: claim.target.name, projectId: claim.target.projectId, role: 'primary', workspaceId: created.workspaceId, ...fresh, addedBy: { kind: 'system' } })
      if (!t.run) return t // deleted run meanwhile; nothing to fill
      t.run.stateAt = Date.now()
      if (created) {
        t.run.workspaceId = created.workspaceId
        t.run.terminalId = created.terminalId ?? null
        const where = claim.target.kind === 'vault' && !claim.reuse ? 'the vault' : `workspace \`${claim.name}\``
        t.comments.push(systemComment(`${claim.reuse ? 'Restarted' : 'Started'} ${claim.agent} in ${where}.`))
      } else {
        t.run.state = 'error'
        t.run.error = error
        t.run.endedAt = Date.now()
        t.comments.push(systemComment(`Could not start ${claim.agent}: ${error}`))
      }
      return t
    }
  )
}

async function ticketById(ctx: Ctx, ticketId: string): Promise<Ticket> {
  for (const { tickets } of await ctx.store.all()) {
    const t = tickets.find((x) => x.id === ticketId)
    if (t) return t
  }
  fail('No such ticket', 'not_found')
}

type StatusEvent = PluginEvents['agent.status.changed']

export async function onAgentStatus(ctx: Ctx, e: StatusEvent): Promise<void> {
  // ponytail: scans every ticket per event; index by terminal if boards get large.
  const owns = (t: Ticket) => !!t.run && !t.run.endedAt && (e.terminalId ? t.run.terminalId === e.terminalId : !!e.workspaceId && t.run.workspaceId === e.workspaceId)
  let match = false
  for (const { tickets } of await ctx.store.all()) if (tickets.some(owns)) match = true
  if (!match) return // not one of ours
  const say = await ctx.store.editTicket(owns, (t, board, tickets) => {
    const run = t.run!
    if (!run.terminalId && e.terminalId) run.terminalId = e.terminalId
    const prev = run.state
    // Orca reports `done` while the CLI idles before its prompt lands (seen live: working → done → working
    // within seconds of launch). Real finishes are settled by complete_ticket / submit_review anyway.
    const early = Date.now() - run.startedAt < Number(process.env.TICKET_BOARD_EARLY_DONE_MS ?? 30_000)
    if (e.state === 'done' && (prev === 'starting' || early)) return null
    // An agent that stops after ask_question is waiting on the person, not finished.
    const next: RunState = e.state === 'done' && t.questions.some((q) => q.status === 'open') ? 'waiting' : e.state
    if (next === prev) return null
    run.state = next
    run.stateAt = Date.now()
    if (next === 'done' && run.role === 'review') {
      // The reviewer stopped without submit_review: a person decides.
      if (t.review.verdict || !board.stages.find((s) => s.id === t.stageId)?.isAutoReview) return null
      t.comments.push(systemComment('The reviewer stopped without a verdict. Review it yourself.'))
      moveToReview(board, tickets, t)
      return { title: `${t.key} needs your review`, body: t.title }
    }
    if (next === 'done') {
      if (!board.stages.find((s) => s.id === t.stageId)?.triggersAgent) return { title: `${t.key} is ready for review`, body: t.title }
      const after = afterWork(board, tickets, t)
      return after === 'auto-review' ? { review: t.id } : { title: `${t.key} is ready for review`, body: t.title }
    }
    if (next === 'blocked' || next === 'waiting') return { title: `${t.key} needs you`, body: t.title }
    return null
  })
  if (say?.review) await startReview(ctx, say.review)
  else if (say?.title) await notify(ctx, say.title, say.body)
}

// ── automated review ─────────────────────────────────────────────────────────────────────

/** POSIX single-quoting for the flags the launch hook adds. */
const sh = (s: string) => `'${s.replace(/'/g, `'\\''`)}'`

/**
 * Reviewer launches waiting for Orca's `agent.launch.before` hook. agent.launch takes no model or
 * effort, so the reviewer starts like any agent (Orca's managed launch: the prompt is sent once the
 * CLI is ready) and the hook adds `--model … --effort …` to that one launch (D3).
 */
const reviewLaunches: { workspaceId: string; flags: string; at: number }[] = []

/** For the hook: the flags of the reviewer launch this event is, or null. Each is used once. */
export function takeReviewFlags(e: { agent: string; workspaceId: string | null }): string | null {
  const now = Date.now()
  for (let i = reviewLaunches.length - 1; i >= 0; i--) if (now - reviewLaunches[i].at > 30_000) reviewLaunches.splice(i, 1)
  if (e.agent !== 'claude') return null
  let i = e.workspaceId ? reviewLaunches.findIndex((r) => sameWorkspace(r.workspaceId, e.workspaceId!)) : -1
  // Workspace ids can differ in form between the plugin API and the hook; one pending launch is unambiguous.
  if (i < 0 && reviewLaunches.length === 1) i = 0
  return i < 0 ? null : reviewLaunches.splice(i, 1)[0].flags
}

export function buildReviewPrompt(t: Ticket, vaultPath: string, maxRounds: number): string {
  const k = t.key
  const head = `You are the reviewer for ticket ${k}: ${t.title} (round ${t.review.round} of ${maxRounds}). Review the work; do not change any file.`
  const where = t.pack
    ? `The task spec is ${t.notePath ? join(vaultPath, t.notePath) : 'in its note'}: check its exit criteria and blast_radius.`
    : `The ticket note is ${t.notePath ? join(vaultPath, t.notePath) : '(none)'}: check the objective and acceptance criteria.`
  const repos = reposMarkdown(t)
  const body = [
    where,
    ...(t.summary ? ['', 'What the agent says it did:', t.summary] : []),
    ...(repos ? ['', 'Repos (look at their diffs and PRs):', repos] : ['', 'No repo: the work is notes in the vault; read what it wrote.'])
  ].join('\n')
  const tail = [
    '',
    `When done, call the ticket-board MCP tool submit_review with key="${k}", verdict "approved" or "changes_requested", and findings:`,
    'what you checked and, for changes, exactly what to fix. Then stop. Use get_ticket for the full ticket.'
  ].join('\n')
  return [fit(head, 400, k), '', fit(body, 3400 - Math.min(head.length, 400) - tail.length, k), tail].join('\n')
}

/** Starts the automated reviewer in the ticket's workspace (its primary worktree, or the vault). */
export async function startReview(ctx: Ctx, ticketId: string): Promise<Ticket> {
  const claim = await ctx.store.editTicket(
    (t) => t.id === ticketId,
    async (t, board) => {
      if (isActive(t.run)) return null
      const workspaceId =
        t.run?.workspaceId || t.repos.find((r) => r.role === 'primary')?.workspaceId || (!t.project && !t.pack?.repoPath ? await vaultWorkspace(ctx, board) : null)
      if (!workspaceId) fail(`${t.key} has no worktree to review yet: start its agent first`, 'conflict')
      const r = board.reviewer
      t.review = { ...t.review, round: t.review.round + 1, verdict: null, findings: null }
      const now = Date.now()
      t.run = { role: 'review', agent: r.agent, workspaceId, terminalId: null, state: 'starting', startedAt: now, stateAt: now, endedAt: null }
      t.comments.push(systemComment(`AI review round ${t.review.round} started: ${r.agent}${r.agent === 'claude' ? ` ${r.model}, effort ${r.effort}` : ''}.`))
      return { workspaceId, r, key: t.key, prompt: buildReviewPrompt(t, board.vaultPath, r.maxRounds) }
    }
  )
  if (!claim) return ticketById(ctx, ticketId)
  let terminalId: string | null = null
  let error = ''
  try {
    if (claim.r.agent === 'claude') reviewLaunches.push({ workspaceId: claim.workspaceId, flags: `--model ${sh(claim.r.model)} --effort ${sh(claim.r.effort)}`, at: Date.now() })
    terminalId = (await ctx.orca.host.call('agent.launch', { workspaceId: claim.workspaceId, agent: claim.r.agent, prompt: claim.prompt })).terminalId
  } catch (e) {
    error = e instanceof Error ? e.message : String(e)
  }
  return ctx.store.editTicket(
    (t) => t.id === ticketId,
    (t, board, tickets) => {
      if (t.run?.role !== 'review') return t
      t.run.stateAt = Date.now()
      if (terminalId) t.run.terminalId = terminalId
      else {
        Object.assign(t.run, { state: 'error', error, endedAt: Date.now() })
        t.comments.push(systemComment(`Could not start the reviewer: ${error}. Review it yourself.`))
        moveToReview(board, tickets, t)
      }
      return t
    }
  )
}

/** After a verdict, or a person's decision: approved → Done (dependents may auto-start); changes → back to work. */
export async function settleReview(ctx: Ctx, ticketId: string, next: 'done' | 'rework' | 'person'): Promise<void> {
  if (next === 'rework') await startRun(ctx, ticketId, { rework: true })
  if (next === 'done') {
    const key = (await ticketById(ctx, ticketId)).key
    await autoStartDependents(ctx, key)
  }
  if (next === 'person') {
    const t = await ticketById(ctx, ticketId)
    await notify(ctx, `${t.key} needs your review`, t.title)
  }
}

/** Board option: a ticket reached Done → start each dependent waiting in the stage before the agent stage, now unblocked. */
export async function autoStartDependents(ctx: Ctx, key: string): Promise<void> {
  const ready = await ctx.store.editTicket(
    (t) => t.key === key,
    (_t, board, tickets) => {
      if (!board.autoStart) return []
      const trigger = board.stages.findIndex((s) => s.triggersAgent)
      const waitingStage = board.stages[trigger - 1]
      if (trigger < 1 || !waitingStage) return []
      return tickets
        .filter((d) => d.dependsOn.includes(key) && d.stageId === waitingStage.id && !isActive(d.run) && blockedBy(board, tickets, d).length === 0)
        .map((d) => ({ id: d.id, stageId: board.stages[trigger].id }))
    }
  )
  for (const r of ready) {
    try {
      await ctx.store.editTicket(
        (t) => t.id === r.id,
        (t, _board, tickets) => {
          t.stageId = r.stageId
          placeInColumn(tickets, t)
          t.comments.push(systemComment(`Started automatically: ${key} is done.`))
        }
      )
      await startRun(ctx, r.id)
    } catch (e) {
      ctx.orca.log(`auto-start ${r.id} failed: ${e}`)
    }
  }
}

export async function onWorkspaceRemoved(ctx: Ctx, e: PluginEvents['workspace.removed']): Promise<void> {
  const ids = [e.workspaceId, e.workspaceListId].filter(Boolean) as string[]
  // A linked repo's worktree went away: forget it; the run (in the primary) goes on.
  const linked = (t: Ticket) => t.repos.some((r) => r.role === 'linked' && r.workspaceId && ids.some((id) => sameWorkspace(id, r.workspaceId!)))
  for (const { tickets } of await ctx.store.all()) {
    if (!tickets.some(linked)) continue
    await ctx.store.editTicket(linked, (t) => {
      for (const r of t.repos)
        if (r.role === 'linked' && r.workspaceId && ids.some((id) => sameWorkspace(id, r.workspaceId!))) {
          t.comments.push(systemComment(`Worktree of ${r.name} removed.`))
          Object.assign(r, { workspaceId: null, path: null })
        }
    })
  }
  const owns = (t: Ticket) => !!t.run && !t.run.endedAt && ids.includes(t.run.workspaceId)
  for (const { tickets } of await ctx.store.all()) {
    if (!tickets.some(owns)) continue
    await ctx.store.editTicket(owns, (t) => {
      const run = t.run!
      run.endedAt = Date.now()
      if (ACTIVE.includes(run.state)) {
        run.state = 'error'
        run.error = 'Workspace removed'
      }
      t.comments.push(systemComment('Workspace removed; the run ended.'))
    })
  }
}

/** Types a message into the run's terminal, if it has one. Newlines would submit early, so they fold. */
export async function typeToAgent(ctx: Ctx, ticket: Ticket, message: string): Promise<boolean> {
  if (!canType(ticket.run)) return false
  const text = fit(`[Ticket ${ticket.key}] ${message}`.replace(/\s*\n\s*/g, ' '), TEXT_MAX, ticket.key)
  const send = async () =>
    (await ctx.orca.host.call('terminal.sendText', { terminalId: ticket.run!.terminalId!, text, enter: true })).accepted
  try {
    return await send()
  } catch (first) {
    // Orca only lets plugins type into the FOCUSED worktree's terminals. Bring the agent's
    // workspace forward (like "Open terminal") and retry.
    // ponytail: steals focus from the board; a queued delivery on workspace.changed avoids that if it annoys.
    try {
      await openRun(ctx, ticket)
      // Focus settles asynchronously; retry briefly.
      for (let i = 0; ; i++) {
        try {
          return await send()
        } catch (e) {
          if (i >= 9) throw e
          await new Promise((r) => setTimeout(r, 300))
        }
      }
    } catch (e) {
      ctx.orca.log(`sendText to ${ticket.run.terminalId} failed: ${first} / retry: ${e}`)
      await ctx.store.editTicket(
        (t) => t.id === ticket.id,
        (t) => void t.comments.push(systemComment('Could not reach the agent’s terminal. Open it and paste the message.'))
      )
      return false
    }
  }
}

export async function openRun(ctx: Ctx, ticket: Ticket): Promise<void> {
  if (!ticket.run?.workspaceId) fail(`${ticket.key} has no agent workspace`, 'conflict')
  await ctx.orca.host.call('workspace.open', { workspaceId: ticket.run.workspaceId })
  if (ticket.run.terminalId) await ctx.orca.host.call('terminal.focus', { terminalId: ticket.run.terminalId })
}

export async function listProjects(ctx: Ctx) {
  const { projects } = await ctx.orca.host.call('project.list', {})
  return { projects: projects.filter((p) => p.kind === 'git' && !p.hidden).map(({ id, name, path }) => ({ id, name, path })) }
}
