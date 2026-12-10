// The Ticket Board worker: boards and tickets for the editor and panel, agent runs, the MCP server.
// Its status bar item keeps it running while the plugin is enabled (the MCP server needs that).
import { watch, type FSWatcher } from 'node:fs'
import { mkdir } from 'node:fs/promises'
import type { Server } from 'node:http'
import { isAbsolute, join } from 'node:path'
import type { OrcaWorkerApi } from 'orca/worker'
import { LABEL_COLORS, MCP_PORT, type ApprovalMode, type Board, type BoardLabel, type BoardSnapshot, type LabelColor, type Overview, type Priority, type RepoMode, type Stage, type Ticket } from '../protocol'
import { createStore, fail, newId, noReview, placeInColumn, text } from './store'
import { AGENTS, takeReviewFlags, approvalOf, autoStartDependents, isActive, listProjects, onAgentStatus, onWorkspaceRemoved, openRun, resolveTarget, settleReview, startReview, startRun, systemComment, typeToAgent, vaultWorkspace, type Ctx } from './runs'
import { startMcpServer } from './mcp'
import { adoptSession, openBoard, sessionsFor } from './sessions'
import { nextKey, TICKETS_DIR } from './vault'
import { addLink, findProject, linkFrom, repoOf, upsertRepo } from './repos'
import { blockedBy, checkDeps, dependents } from './deps'

const PRIORITIES: Priority[] = ['none', 'low', 'medium', 'high', 'urgent']
const STATUS_ITEM = 'agents'
let server: Server | null = null
/** Watches each board's `<vault>/tickets/` (and `projects/` for packs) so Obsidian edits show on the board. */
const watchers = new Map<string, { path: string; watchers: FSWatcher[] }>()

const agentId = (v: unknown) => text(v, 'agent', 40)
const approval = (v: unknown): ApprovalMode | null => (v === null ? null : v === 'hitl' || v === 'auto' ? v : fail('approval must be hitl, auto or null'))
const EFFORTS = ['low', 'medium', 'high', 'xhigh', 'max']
const priority = (v: unknown): Priority => (PRIORITIES.includes(v as Priority) ? (v as Priority) : fail(`priority must be one of ${PRIORITIES.join(', ')}`))

function labelsFrom(v: unknown): BoardLabel[] {
  if (!Array.isArray(v) || v.length > 50) fail('labels must be at most 50')
  const labels = v.map((l: Record<string, unknown>, i) => ({
    name: text(l?.name, `labels[${i}].name`, 40),
    color: LABEL_COLORS.includes(l?.color as LabelColor) ? (l.color as LabelColor) : fail(`labels[${i}].color must be one of ${LABEL_COLORS.join(', ')}`)
  }))
  if (new Set(labels.map((l) => l.name.toLowerCase())).size !== labels.length) fail('label names must be unique')
  return labels
}

/** A ticket's label names: trimmed, unique; names the board doesn't have yet are added to it (gray). */
function ticketLabels(board: Board, v: unknown): string[] {
  if (!Array.isArray(v) || v.length > 20) fail('labels must be an array of at most 20 names')
  const names = [...new Set(v.map((x, i) => text(x, `labels[${i}]`, 40)))]
  for (const name of names)
    if (!board.labels.some((l) => l.name.toLowerCase() === name.toLowerCase())) {
      if (board.labels.length >= 50) fail('The board already has 50 labels')
      board.labels.push({ name, color: 'gray' })
    }
  return names.map((n) => board.labels.find((l) => l.name.toLowerCase() === n.toLowerCase())!.name)
}

function stagesFrom(v: unknown): Stage[] {
  if (!Array.isArray(v) || !v.length || v.length > 20) fail('stages must be 1 to 20 columns')
  const stages = v.map((s: Record<string, unknown>, i) => ({
    id: text(s?.id, `stages[${i}].id`, 40),
    name: text(s?.name, `stages[${i}].name`, 60),
    ...(s?.triggersAgent ? { triggersAgent: true } : {}),
    ...(s?.isReview ? { isReview: true } : {}),
    ...(s?.isDone ? { isDone: true } : {}),
    ...(s?.isAutoReview ? { isAutoReview: true } : {})
  }))
  if (new Set(stages.map((s) => s.id)).size !== stages.length) fail('stage ids must be unique')
  return stages
}

export function overviewOf(all: { board: Board; tickets: Ticket[] }[]): Overview {
  const o: Overview = { boards: [], running: [], needsYou: [] }
  for (const { board, tickets } of all) {
    o.boards.push({ id: board.id, name: board.name })
    for (const t of tickets) {
      const base = { boardId: board.id, key: t.key, title: t.title }
      if (isActive(t.run)) o.running.push({ ...base, state: t.run!.state, agent: t.run!.agent })
      const reason = t.questions.some((q) => q.status === 'open')
        ? 'question'
        : t.run && isActive(t.run) && (t.run.state === 'blocked' || t.run.state === 'waiting')
          ? 'blocked'
          : board.stages.find((s) => s.id === t.stageId)?.isReview
            ? 'review'
            : null
      if (reason) o.needsYou.push({ ...base, reason })
    }
  }
  return o
}

export default function activate(orca: OrcaWorkerApi): void {
  const ctx: Ctx = { orca, store: null as never }

  async function refreshOverview(): Promise<Overview> {
    const o = overviewOf(await ctx.store.all())
    orca.panels.post('overview.changed', o)
    const need = o.needsYou.length
    await orca.host
      .call('statusBar.update', {
        id: STATUS_ITEM,
        text: `${o.running.length} running · ${need} need${need === 1 ? 's' : ''} you`,
        tone: need ? 'warning' : o.running.length ? 'accent' : 'neutral'
      })
      .catch(() => {}) // desktop app only
    return o
  }

  ctx.store = createStore(orca.storage, (boardId, ticket) => {
    orca.panels.post('board.changed', ticket ? { boardId, ticket } : { boardId })
    refreshOverview().catch((e) => orca.log(`overview failed: ${e}`))
  })
  const { store } = ctx

  async function ensureWatch(board: Board) {
    const path = `${board.vaultPath}|${board.showPacks}`
    if (watchers.get(board.id)?.path === path) return
    watchers.get(board.id)?.watchers.forEach((w) => w.close())
    watchers.delete(board.id)
    let timer: ReturnType<typeof setTimeout> | null = null
    const changed = () => {
      if (timer) clearTimeout(timer)
      timer = setTimeout(() => {
        orca.panels.post('board.changed', { boardId: board.id })
        refreshOverview().catch(() => {})
      }, 300)
    }
    const open = (dir: string, only?: (file: string) => boolean) => {
      try {
        const w = watch(dir, { recursive: true }, (_e, file) => (!only || (file && only(String(file)))) && changed())
        w.on('error', (e) => orca.log(`watch ${dir} failed: ${e}`))
        w.unref() // never keeps the worker (or a test run) alive on its own
        return [w]
      } catch (e) {
        orca.log(`cannot watch ${dir}: ${e}`)
        return []
      }
    }
    const tickets = join(board.vaultPath, TICKETS_DIR)
    await mkdir(tickets, { recursive: true }).catch(() => {})
    const list = [...open(tickets), ...(board.showPacks ? open(join(board.vaultPath, 'projects'), (f) => f.includes('3. tasks')) : [])]
    watchers.set(board.id, { path, watchers: list })
  }

  const snapshot = async (boardId: string): Promise<BoardSnapshot> => {
    const { board, tickets } = await store.load(boardId)
    await ensureWatch(board)
    return { board, tickets: tickets.map(forBoard), sessions: await sessionsFor(ctx, board, tickets), agents: AGENTS }
  }
  // Orca caps a panel answer at 1 MiB, and real packs hold long specs: the board shows a pack task's
  // opening only (it is read-only here); the note has the rest, and get_ticket gives agents all of it.
  const PREVIEW = 1200
  const forBoard = (t: Ticket): Ticket =>
    t.pack && t.description.length > PREVIEW ? { ...t, description: `${t.description.slice(0, PREVIEW)}\n\n… (open the note for the full task)` } : t

  const byId = (ticketId: unknown) => {
    const id = text(ticketId, 'ticketId', 40)
    return (t: Ticket) => t.id === id
  }

  orca.panels.handle('board.create', async ({ name, keyPrefix }) => {
    const prefix = text(keyPrefix, 'keyPrefix', 10).toUpperCase()
    if (!/^[A-Z][A-Z0-9]*$/.test(prefix)) fail('keyPrefix must be letters and digits, starting with a letter')
    const board = await store.createBoard(text(name, 'name', 80), prefix, AGENTS[0])
    return snapshot(board.id)
  })

  orca.panels.handle('board.get', ({ boardId }) => snapshot(text(boardId, 'boardId', 40)))

  orca.panels.handle('board.update', async ({ boardId, patch }) => {
    const id = text(boardId, 'boardId', 40)
    await store.editBoard(id, (board, tickets) => {
      if (patch.name !== undefined) board.name = text(patch.name, 'name', 80)
      if (patch.projectId !== undefined) board.projectId = patch.projectId === null ? null : text(patch.projectId, 'projectId', 200)
      if (patch.showPacks !== undefined) board.showPacks = patch.showPacks === true
      if (patch.autoStart !== undefined) board.autoStart = patch.autoStart === true
      if (patch.defaultApproval !== undefined) board.defaultApproval = approval(patch.defaultApproval) ?? 'hitl'
      if (patch.reviewer !== undefined) {
        const r = patch.reviewer
        const maxRounds = Number(r?.maxRounds)
        if (!Number.isInteger(maxRounds) || maxRounds < 1 || maxRounds > 5) fail('reviewer.maxRounds must be 1 to 5')
        board.reviewer = {
          agent: agentId(r.agent),
          model: text(r.model, 'reviewer.model', 80),
          effort: EFFORTS.includes(r.effort) ? r.effort : fail(`reviewer.effort must be one of ${EFFORTS.join(', ')}`),
          maxRounds
        }
      }
      if (patch.labels !== undefined) {
        board.labels = labelsFrom(patch.labels)
        // A removed label leaves every ticket that had it.
        const keep = new Set(board.labels.map((l) => l.name))
        for (const t of tickets) t.labels = t.labels.filter((l) => keep.has(l))
      }
      if (patch.vaultPath !== undefined) {
        const path = text(patch.vaultPath, 'vaultPath', 1000)
        if (!isAbsolute(path)) fail('vaultPath must be an absolute path')
        board.vaultPath = path
      }
      if (patch.defaultAgent !== undefined) board.defaultAgent = agentId(patch.defaultAgent)
      if (patch.stages !== undefined) {
        board.stages = stagesFrom(patch.stages)
        // Tickets in a removed column land in the first one.
        for (const t of tickets) if (!board.stages.some((s) => s.id === t.stageId)) {
          t.stageId = board.stages[0].id
          placeInColumn(tickets, t)
        }
      }
    })
    return snapshot(id)
  })

  orca.panels.handle('projects.list', () => listProjects(ctx))

  orca.panels.handle('ticket.create', async (input) => {
    const title = text(input.title, 'title', 300)
    const description = text(input.description, 'description', 50000, true)
    // Repo mode: 'default' takes the board's default project (none when it has no default);
    // a named project is 'manual'; otherwise 'none' (the agent runs in the vault).
    const named = input.project ? text(input.project, 'project', 200) : null
    const repoMode: RepoMode = input.repoMode === 'default' ? 'default' : named ? 'manual' : 'none'
    let project = named
    if (repoMode === 'default') {
      const { board } = await store.load(text(input.boardId, 'boardId', 40))
      const { projects } = board.projectId ? await orca.host.call('project.list', {}) : { projects: [] }
      project = projects.find((p) => p.id === board.projectId)?.name ?? null
    }
    return store.editBoard(text(input.boardId, 'boardId', 40), (board, tickets) => {
      const stageId = input.stageId ?? board.stages[0].id
      if (!board.stages.some((s) => s.id === stageId)) fail(`No stage ${stageId}`)
      const now = Date.now()
      const t: Ticket = {
        id: newId('t_'),
        boardId: board.id,
        key: nextKey(board, tickets, project),
        project,
        repoMode,
        repos: [],
        pack: null,
        labels: input.labels === undefined ? [] : ticketLabels(board, input.labels),
        approval: input.approval === undefined ? null : approval(input.approval),
        review: noReview(),
        dependsOn: [],
        notePath: null,
        title,
        description,
        stageId,
        priority: input.priority === undefined ? 'none' : priority(input.priority),
        agent: input.agent ? agentId(input.agent) : null,
        position: 0,
        createdAt: now,
        updatedAt: now,
        run: null,
        comments: [],
        tasks: [],
        questions: [],
        summary: null
      }
      tickets.push(t)
      placeInColumn(tickets, t)
      return t
    })
  })

  orca.panels.handle('ticket.update', ({ ticketId, patch }) =>
    store.editTicket(byId(ticketId), (t, board, tickets) => {
      if (t.pack && patch.dependsOn !== undefined) fail(`${t.key} is a TechLead task: its depends_on is in its note`, 'conflict')
      if (patch.dependsOn !== undefined) t.dependsOn = checkDeps(tickets, t, patch.dependsOn)
      if (t.pack && (patch.title !== undefined || patch.description !== undefined)) fail(`${t.key} is a TechLead task: edit its note in the vault`, 'conflict')
      if (patch.title !== undefined) t.title = text(patch.title, 'title', 300)
      if (patch.description !== undefined) t.description = text(patch.description, 'description', 50000, true)
      if (patch.priority !== undefined) t.priority = priority(patch.priority)
      if (patch.agent !== undefined) t.agent = patch.agent ? agentId(patch.agent) : null
      if (patch.labels !== undefined) t.labels = ticketLabels(board, patch.labels)
      if (patch.approval !== undefined) t.approval = approval(patch.approval)
      return t
    })
  )

  orca.panels.handle('ticket.move', async ({ ticketId, stageId, position, force }) => {
    const start = await store.editTicket(byId(ticketId), async (t, board, tickets) => {
      const stage = board.stages.find((s) => s.id === stageId) ?? fail(`No stage ${stageId}`)
      const entering = !!stage.triggersAgent && t.stageId !== stage.id && !isActive(t.run)
      if (entering) {
        const waiting = blockedBy(board, tickets, t)
        if (waiting.length && !force) fail(`${t.key} is blocked by ${waiting.join(', ')}. Use Start anyway to start it now.`, 'conflict')
        await resolveTarget(ctx, board, t) // refuses the move when the agent has nowhere to run
      }
      const finishing = !!stage.isDone && t.stageId !== stage.id
      // Dragging into AI Review starts the reviewer, as the agent finishing would.
      const reviewing = !!stage.isAutoReview && t.stageId !== stage.id && !isActive(t.run)
      if (finishing && t.review.verdict !== 'approved') {
        // Done by hand is a person's approval (hitl), or a person overriding the automated review (auto).
        t.review = { ...t.review, verdict: 'approved', approvedBy: { kind: 'person' }, approvedAt: Date.now() }
        if (approvalOf(board, t) === 'auto') t.comments.push(systemComment('Moved to Done by a person, skipping the automated review.'))
      }
      t.stageId = stage.id
      placeInColumn(tickets, t, typeof position === 'number' ? position : undefined)
      return { ticket: t, entering, finishing, reviewing }
    })
    let moved = start.entering ? await startRun(ctx, start.ticket.id, { force: force === true }) : start.ticket
    if (start.reviewing) moved = await startReview(ctx, start.ticket.id)
    if (start.finishing) await autoStartDependents(ctx, start.ticket.key)
    return moved
  })

  orca.panels.handle('ticket.approve', async ({ ticketId }) => {
    const t = await store.editTicket(byId(ticketId), (t, board, tickets) => {
      const done = board.stages.find((s) => s.isDone) ?? fail('This board has no Done stage', 'conflict')
      if (isActive(t.run)) fail(`${t.key} still has a running agent`, 'conflict')
      t.review = { ...t.review, verdict: 'approved', approvedBy: { kind: 'person' }, approvedAt: Date.now() }
      t.comments.push(systemComment('Approved.'))
      t.stageId = done.id
      placeInColumn(tickets, t)
      return t
    })
    await settleReview(ctx, t.id, 'done')
    return t
  })

  orca.panels.handle('ticket.requestChanges', async ({ ticketId, markdown }) => {
    const md = text(markdown, 'markdown', 20000)
    const t = await store.editTicket(byId(ticketId), (t, board, tickets) => {
      const work = board.stages.find((s) => s.triggersAgent) ?? fail('This board has no agent stage', 'conflict')
      if (isActive(t.run)) fail(`${t.key} still has a running agent`, 'conflict')
      t.review = { ...t.review, verdict: 'changes_requested', findings: md, approvedBy: null, approvedAt: null }
      t.comments.push({ id: newId('c_'), author: { kind: 'person' }, markdown: `Changes requested: ${md}`, at: Date.now() })
      t.stageId = work.id
      placeInColumn(tickets, t)
      return t
    })
    await settleReview(ctx, t.id, 'rework')
    return (await store.load(t.boardId)).tickets.find((x) => x.id === t.id) ?? t
  })

  orca.panels.handle('ticket.delete', async ({ ticketId }) => {
    await store.editTicket(byId(ticketId), (t, _board, tickets) => {
      if (t.pack) fail(`${t.key} is a TechLead task: cancel it in its pack, not here`, 'conflict')
      for (const d of dependents(tickets, t.key)) if (!d.pack) d.dependsOn = d.dependsOn.filter((k) => k !== t.key)
      tickets.splice(tickets.indexOf(t), 1)
      tickets.filter((x) => x.stageId === t.stageId).sort((a, b) => a.position - b.position).forEach((x, i) => (x.position = i))
    })
    return { ok: true as const }
  })

  orca.panels.handle('ticket.comment', async ({ ticketId, markdown }) => {
    const md = text(markdown, 'markdown', 20000)
    const t = await store.editTicket(byId(ticketId), (t) => {
      t.comments.push({ id: newId('c_'), author: { kind: 'person' }, markdown: md, at: Date.now() })
      return t
    })
    await typeToAgent(ctx, t, `Comment: ${md}`)
    return t
  })

  orca.panels.handle('question.answer', async ({ ticketId, questionId, choice, text: answerText }) => {
    let title = ''
    const answer = { choice: text(choice, 'choice', 200, true), text: text(answerText, 'text', 20000, true) }
    const t = await store.editTicket(byId(ticketId), (t) => {
      const q = t.questions.find((x) => x.id === questionId) ?? fail('No such question', 'not_found')
      if (q.status !== 'open') fail('That question is already answered', 'conflict')
      if (answer.choice && q.options.length && !q.options.includes(answer.choice)) fail(`Choice must be one of: ${q.options.join(', ')}`)
      if (!answer.choice && !answer.text) fail('Pick a choice or write an answer')
      if (answer.text && !q.allowText) fail('This question takes one of its choices only')
      q.status = 'answered'
      q.answer = { ...(answer.choice ? { choice: answer.choice } : {}), ...(answer.text ? { text: answer.text } : {}), at: Date.now() }
      title = q.title
      return t
    })
    await typeToAgent(ctx, t, `Answer to '${title}': ${[answer.choice, answer.text].filter(Boolean).join(' — ')}`)
    return t
  })

  orca.panels.handle('run.start', ({ ticketId, force }) => startRun(ctx, text(ticketId, 'ticketId', 40), { force: force === true }))

  orca.panels.handle('ticket.repo.add', async ({ ticketId, repo }) => {
    const project = await findProject(ctx, text(repo, 'repo', 1000))
    return store.editTicket(byId(ticketId), (t) => {
      upsertRepo(t, { name: project.name, projectId: project.id, role: 'linked', workspaceId: null, path: null, branch: null, addedBy: { kind: 'person' } })
      return t
    })
  })

  orca.panels.handle('ticket.repo.remove', ({ ticketId, repo }) =>
    store.editTicket(byId(ticketId), (t) => {
      const r = repoOf(t, text(repo, 'repo', 200)) ?? fail(`${repo} is not on ${t.key}`, 'not_found')
      if (r.role === 'primary') fail('The primary repo cannot be removed', 'conflict')
      t.repos.splice(t.repos.indexOf(r), 1)
      return t
    })
  )

  orca.panels.handle('ticket.link.add', (input) =>
    store.editTicket(byId(input.ticketId), (t) => {
      const r = repoOf(t, text(input.repo, 'repo', 200)) ?? fail(`${input.repo} is not on ${t.key}`, 'not_found')
      addLink(r, linkFrom(input, { kind: 'person' }))
      return t
    })
  )

  orca.panels.handle('ticket.link.remove', ({ ticketId, repo, url }) =>
    store.editTicket(byId(ticketId), (t) => {
      const r = repoOf(t, text(repo, 'repo', 200)) ?? fail(`${repo} is not on ${t.key}`, 'not_found')
      r.links = r.links.filter((l) => l.url !== url)
      return t
    })
  )

  orca.panels.handle('note.open', async ({ ticketId }) => {
    const match = byId(ticketId)
    for (const { board, tickets } of await store.all()) {
      const t = tickets.find(match)
      if (!t) continue
      if (!t.notePath) fail(`${t.key} has no note yet`, 'conflict')
      await orca.host.call('editor.open', { workspaceId: await vaultWorkspace(ctx, board), path: t.notePath })
      return { ok: true as const }
    }
    fail('No such ticket', 'not_found')
  })

  orca.panels.handle('run.open', async ({ ticketId }) => {
    const match = byId(ticketId)
    for (const { tickets } of await store.all()) {
      const t = tickets.find(match)
      if (t) {
        await openRun(ctx, t)
        return { ok: true as const }
      }
    }
    fail('No such ticket', 'not_found')
  })

  orca.panels.handle('overview.get', async () => overviewOf(await store.all()))

  orca.panels.handle('board.open', () => openBoard(ctx))
  orca.panels.handle('session.adopt', (input) => adoptSession(ctx, input))
  orca.commands.register('open', async () => {
    await openBoard(ctx)
    return 'Ticket board opened'
  })

  // Sessions are part of every board: tell open boards when they change.
  const sessionsChanged = async () => {
    for (const b of await store.boards()) orca.panels.post('board.changed', { boardId: b.id })
  }
  orca.events.on('agent.status.changed', async (e) => {
    await onAgentStatus(ctx, e)
    await sessionsChanged()
  })
  orca.events.on('workspace.removed', async (e) => {
    await onWorkspaceRemoved(ctx, e)
    await sessionsChanged()
  })
  orca.events.on('workspace.created', sessionsChanged)

  // The automated reviewer runs the model and effort the board names (see takeReviewFlags).
  orca.hooks.on('agent.launch.before', (event, next) => {
    const flags = takeReviewFlags(event)
    return flags ? next({ ...event, command: `${event.command} ${flags}` }) : next(event)
  })

  // Tests set TICKET_BOARD_MCP_PORT=0 to get a free port; Orca's worker env never has it.
  const port = process.env.TICKET_BOARD_MCP_PORT ? Number(process.env.TICKET_BOARD_MCP_PORT) : MCP_PORT
  server = startMcpServer(ctx, port)
  refreshOverview().catch(() => {})
}

export function deactivate(): Promise<void> {
  for (const w of watchers.values()) w.watchers.forEach((x) => x.close())
  watchers.clear()
  return new Promise((resolve) => {
    if (!server) return resolve()
    server.close(() => resolve())
    server.closeAllConnections?.()
    server = null
  })
}
