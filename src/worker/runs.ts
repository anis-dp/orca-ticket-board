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
export async function startRun(ctx: Ctx, ticketId: string, opts: { force?: boolean } = {}): Promise<Ticket> {
  // Claim the run under the lock (state starting, no workspace yet) so a second start is a no-op,
  // then create the workspace outside it: worktree setup can take a while.
  const claim = await ctx.store.editTicket(
    (t) => t.id === ticketId,
    async (t, board, tickets) => {
      if (isActive(t.run)) return null
      const waiting = blockedBy(board, tickets, t)
      if (waiting.length && !opts.force) fail(`${t.key} is blocked by ${waiting.join(', ')}. Use Start anyway to start it now.`, 'conflict')
      if (waiting.length) t.comments.push(systemComment(`Started anyway while blocked by ${waiting.join(', ')}.`))
      const target = await resolveTarget(ctx, board, t)
      const agent = t.agent ?? board.defaultAgent
      const now = Date.now()
      // A finished run whose worktree still exists: rerun there instead of making a new worktree.
      const reuse = t.run && !t.run.endedAt && t.run.workspaceId ? t.run.workspaceId : null
      t.run = { agent, workspaceId: reuse ?? '', terminalId: null, state: 'starting', startedAt: now, stateAt: now, endedAt: null }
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
    // Orca reports `done` ~2 s after launch, while the agent idles before its prompt lands: not finished.
    if (e.state === 'done' && prev === 'starting') return null
    // An agent that stops after ask_question is waiting on the person, not finished.
    const next: RunState = e.state === 'done' && t.questions.some((q) => q.status === 'open') ? 'waiting' : e.state
    if (next === prev) return null
    run.state = next
    run.stateAt = Date.now()
    if (next === 'done') {
      if (board.stages.find((s) => s.id === t.stageId)?.triggersAgent) moveToReview(board, tickets, t)
      return { title: `${t.key} is ready for review`, body: t.title }
    }
    if (next === 'blocked' || next === 'waiting') return { title: `${t.key} needs you`, body: t.title }
    return null
  })
  if (say) await notify(ctx, say.title, say.body)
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
