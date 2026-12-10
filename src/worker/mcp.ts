// The `ticket-board` MCP server agents talk to: minimal Streamable HTTP, stateless JSON-RPC over POST,
// on 127.0.0.1 only. No sessions, no SSE: every reply is application/json.
import { createServer, type Server } from 'node:http'
import type { Board, TaskItem, TaskStatus, Ticket } from '../protocol'
import { fail, newId, placeInColumn, text } from './store'
import { afterWork, moveToReview, settleReview, slug, startReview, systemComment, type Ctx } from './runs'
import { addLink, findProject, LINK_KINDS, linkFrom, repoOf, reposMarkdown, upsertRepo, worktreeOf } from './repos'

const VERSIONS = ['2025-11-25', '2025-06-18', '2025-03-26', '2024-11-05']
const STATUSES: TaskStatus[] = ['todo', 'doing', 'done', 'skipped', 'failed']
const MAX_BODY = 1 << 20

const key = { type: 'string', description: 'Ticket key, e.g. "TB-12"' }
const obj = (properties: Record<string, unknown>, required: string[]) => ({ type: 'object', properties: { key, ...properties }, required: ['key', ...required] })

export const TOOLS = [
  { name: 'get_ticket', description: 'Read the ticket: description, comments, checklist and questions, as markdown.', inputSchema: obj({}, []) },
  { name: 'post_comment', description: 'Post a progress comment on the ticket.', inputSchema: obj({ markdown: { type: 'string', maxLength: 20000 } }, ['markdown']) },
  {
    name: 'set_tasks',
    description: 'Replace the ticket checklist with your plan. Call it first.',
    inputSchema: obj(
      {
        items: {
          type: 'array',
          maxItems: 100,
          items: {
            type: 'object',
            properties: { id: { type: 'string' }, title: { type: 'string', maxLength: 300 }, status: { type: 'string', enum: STATUSES } },
            required: ['title']
          }
        }
      },
      ['items']
    )
  },
  {
    name: 'update_task',
    description: 'Change one checklist item status (and an optional note).',
    inputSchema: obj({ id: { type: 'string' }, status: { type: 'string', enum: STATUSES }, note: { type: 'string', maxLength: 2000 } }, ['id', 'status'])
  },
  {
    name: 'ask_question',
    description: 'Ask the person a question. Then STOP and wait: the answer is typed into your terminal as a new message.',
    inputSchema: obj(
      {
        title: { type: 'string', maxLength: 300 },
        body: { type: 'string', maxLength: 10000 },
        options: { type: 'array', items: { type: 'string', maxLength: 200 }, maxItems: 10, description: 'Choices; omit for a free-text answer' },
        allowText: { type: 'boolean', description: 'Allow a free-text answer besides the options (default true)' }
      },
      ['title']
    )
  },
  { name: 'complete_ticket', description: 'Finish the ticket with a summary of what you did; it moves to review.', inputSchema: obj({ summary: { type: 'string', maxLength: 20000 } }, ['summary']) },
  { name: 'list_repos', description: 'The Git repos Orca knows (name, path), and the repos this ticket already has.', inputSchema: obj({}, []) },
  {
    name: 'add_repo',
    description: 'When the ticket needs code in a repo it does not have yet: creates a worktree of that repo for this ticket and returns its path. Work there. Only repos list_repos shows.',
    inputSchema: obj(
      { repo: { type: 'string', description: 'Repo name or path from list_repos' }, reason: { type: 'string', maxLength: 1000, description: 'Which part of the ticket needs code in this repo' } },
      ['repo', 'reason']
    )
  },
  {
    name: 'submit_review',
    description: 'Reviewer only: your verdict on the ticket. approved → Done; changes_requested → the agent reworks it with your findings.',
    inputSchema: obj(
      { verdict: { type: 'string', enum: ['approved', 'changes_requested'] }, findings: { type: 'string', maxLength: 20000, description: 'What you checked; for changes, exactly what to fix' } },
      ['verdict', 'findings']
    )
  },
  {
    name: 'link_repo',
    description: 'Attach a branch, PR, commit or issue link to one of the ticket\'s repos. Link every PR you open.',
    inputSchema: obj(
      { repo: { type: 'string' }, kind: { type: 'string', enum: LINK_KINDS }, url: { type: 'string', maxLength: 2000 }, title: { type: 'string', maxLength: 200 } },
      ['repo', 'kind', 'url']
    )
  }
]

type Args = Record<string, unknown>

function ticketMarkdown(t: Ticket, all?: Ticket[]): string {
  const lines = [`# ${t.key}: ${t.title}`, '', `Project: ${t.project ?? 'none (the vault)'}`, ...(t.labels.length ? [`Labels: ${t.labels.join(', ')}`] : []), '', t.description || '(no description)']
  if (t.repos.length) lines.push('', '## Repos', reposMarkdown(t))
  if (t.dependsOn.length && all)
    lines.push(
      '',
      '## Depends on',
      ...t.dependsOn.map((k) => {
        const d = all.find((x) => x.key === k)
        if (!d) return `- ${k} (not on the board)`
        const links = d.repos.flatMap((r) => r.links.map((l) => `${l.kind} ${l.url}`)).join('; ')
        return `- ${d.key} ${d.title}${d.notePath ? ` (note ${d.notePath})` : ''}${links ? ` [${links}]` : ''}${d.summary ? `\n  Outcome: ${d.summary}` : ''}`
      })
    )
  if (t.tasks.length) lines.push('', '## Tasks', ...t.tasks.map((x) => `- [${x.status}] (${x.id}) ${x.title}${x.note ? ` — ${x.note}` : ''}`))
  if (t.questions.length)
    lines.push('', '## Questions', ...t.questions.map((q) => `- (${q.status}) ${q.title}${q.answer ? ` → ${q.answer.choice ?? ''} ${q.answer.text ?? ''}`.trimEnd() : ''}`))
  if (t.comments.length) lines.push('', '## Comments', ...t.comments.map((c) => `- ${c.author.kind}: ${c.markdown}`))
  if (t.summary) lines.push('', '## Summary', t.summary)
  return lines.join('\n')
}

const status = (v: unknown, name = 'status'): TaskStatus => (STATUSES.includes(v as TaskStatus) ? (v as TaskStatus) : fail(`${name} must be one of ${STATUSES.join(', ')}`))

async function callTool(ctx: Ctx, name: string, args: Args): Promise<string> {
  const k = text(args.key, 'key', 40).toUpperCase()
  const edit = <T>(fn: (t: Ticket, board: Board, tickets: Ticket[]) => T) => ctx.store.editTicket((t) => t.key === k, fn, `No ticket ${k}`)
  const agentOf = (t: Ticket) => t.run?.agent ?? t.agent ?? 'agent'
  const find = async () => {
    for (const { tickets } of await ctx.store.all()) {
      const t = tickets.find((x) => x.key === k)
      if (t) return t
    }
    fail(`No ticket ${k}`)
  }
  switch (name) {
    case 'get_ticket': {
      for (const { tickets } of await ctx.store.all()) {
        const t = tickets.find((x) => x.key === k)
        if (t) return ticketMarkdown(t, tickets)
      }
      fail(`No ticket ${k}`)
    }
    case 'post_comment': {
      const markdown = text(args.markdown, 'markdown', 20000)
      return edit((t) => {
        t.comments.push({ id: newId('c_'), author: { kind: 'agent', agent: agentOf(t) }, markdown, at: Date.now() })
        return 'ok'
      })
    }
    case 'set_tasks': {
      if (!Array.isArray(args.items) || args.items.length > 100) fail('items must be an array of at most 100 tasks')
      const items: TaskItem[] = args.items.map((raw: Args, i) => ({
        id: text(raw?.id, `items[${i}].id`, 40, true) || String(i + 1),
        title: text(raw?.title, `items[${i}].title`, 300),
        status: raw?.status === undefined ? 'todo' : status(raw.status, `items[${i}].status`)
      }))
      return edit((t) => {
        t.tasks = items
        t.tasksAt ??= Date.now()
        return `Checklist set: ${items.map((x) => x.id).join(', ')}`
      })
    }
    case 'update_task': {
      const id = text(args.id, 'id', 40)
      const s = status(args.status)
      const note = text(args.note, 'note', 2000, true)
      return edit((t) => {
        const task = t.tasks.find((x) => x.id === id) ?? fail(`No task ${id} on ${k}; ids: ${t.tasks.map((x) => x.id).join(', ')}`)
        task.status = s
        if (note) task.note = note
        return 'ok'
      })
    }
    case 'ask_question': {
      const title = text(args.title, 'title', 300)
      const body = text(args.body, 'body', 10000, true)
      if (args.options !== undefined && (!Array.isArray(args.options) || args.options.length > 10)) fail('options must be an array of at most 10 strings')
      const options = ((args.options as unknown[]) ?? []).map((o, i) => text(o, `options[${i}]`, 200))
      const id = newId('q_')
      await edit((t) => {
        t.questions.push({ id, title, ...(body ? { body } : {}), options, allowText: options.length === 0 || args.allowText !== false, status: 'open', askedAt: Date.now() })
      })
      ctx.orca.host.call('notifications.show', { title: `${k} asks`, body: title }).catch(() => {})
      return JSON.stringify({ questionId: id, note: 'Stop now and wait; the answer will be typed into this terminal.' })
    }
    case 'list_repos': {
      const { projects } = await ctx.orca.host.call('project.list', {})
      const t = await find()
      const known = projects.filter((p) => p.kind === 'git' && !p.hidden).map((p) => `- ${p.name}: ${p.path}`)
      return [`Repos Orca knows:`, ...(known.length ? known : ['(none)']), '', `This ticket's repos:`, reposMarkdown(t) || '(none)'].join('\n')
    }
    case 'add_repo': {
      const repo = text(args.repo, 'repo', 1000)
      const reason = text(args.reason, 'reason', 1000)
      const project = await findProject(ctx, repo)
      const t = await find()
      const have = repoOf(t, project.name)
      if (have?.workspaceId) return JSON.stringify({ repo: have.name, path: have.path, branch: have.branch, note: 'Already on this ticket; work in this path.' })
      const created = await ctx.orca.host.call('workspace.create', { projectId: project.id, name: `${t.key.toLowerCase()}-${slug(t.title)}`.replace(/-$/, '') })
      const where = await worktreeOf(ctx, created.workspaceId)
      const r = await edit((t) => {
        const r = upsertRepo(t, { name: project.name, projectId: project.id, role: 'linked', workspaceId: created.workspaceId, ...where, addedBy: { kind: 'agent', agent: agentOf(t) }, reason })
        t.comments.push(systemComment(`Agent added repo **${project.name}**${where.branch ? ` (branch \`${where.branch}\`)` : ''}: ${reason}`))
        return r
      })
      return JSON.stringify({ repo: r.name, path: r.path, branch: r.branch, note: 'Work in this path. Call link_repo for each PR you open.' })
    }
    case 'link_repo': {
      const repo = text(args.repo, 'repo', 1000)
      return edit((t) => {
        const r = repoOf(t, repo) ?? t.repos.find((x) => x.path === repo) ?? fail(`${repo} is not on ${k}; call add_repo first. Its repos: ${t.repos.map((x) => x.name).join(', ') || 'none'}`)
        addLink(r, linkFrom(args, { kind: 'agent', agent: agentOf(t) }))
        return 'ok'
      })
    }
    case 'complete_ticket': {
      const summary = text(args.summary, 'summary', 20000)
      const done = await edit((t, board, tickets) => {
        if (t.run?.role === 'review') fail('You are the reviewer: call submit_review instead')
        t.summary = summary
        t.summaryAt = Date.now()
        if (t.run && !t.run.endedAt) Object.assign(t.run, { state: 'done', stateAt: Date.now() })
        t.comments.push(systemComment('Agent completed the ticket.'))
        return { id: t.id, title: t.title, next: afterWork(board, tickets, t) }
      })
      if (done.next === 'auto-review') await startReview(ctx, done.id)
      else ctx.orca.host.call('notifications.show', { title: `${k} is ready for review`, body: done.title }).catch(() => {})
      return done.next === 'auto-review' ? 'ok: an automated reviewer checks it now' : 'ok'
    }
    case 'submit_review': {
      const verdict = args.verdict === 'approved' || args.verdict === 'changes_requested' ? args.verdict : fail('verdict must be approved or changes_requested')
      const findings = text(args.findings, 'findings', 20000)
      const r = await edit((t, board, tickets) => {
        if (t.run?.role !== 'review' || t.run.endedAt || !['starting', 'working', 'blocked', 'waiting'].includes(t.run.state))
          fail(`${k} has no automated review running; only its reviewer calls submit_review`, 'conflict')
        const reviewer = t.run.agent
        Object.assign(t.run, { state: 'done', stateAt: Date.now() })
        t.review = { ...t.review, verdict, findings }
        t.comments.push({ id: newId('c_'), author: { kind: 'agent', agent: reviewer }, markdown: `**Review round ${t.review.round}: ${verdict === 'approved' ? 'approved' : 'changes requested'}**\n\n${findings}`, at: Date.now() })
        if (verdict === 'approved') {
          t.review = { ...t.review, approvedBy: { kind: 'agent', agent: reviewer }, approvedAt: Date.now() }
          const done = board.stages.find((s) => s.isDone)
          if (done) {
            t.stageId = done.id
            placeInColumn(tickets, t)
          }
          return 'done' as const
        }
        if (t.review.round >= board.reviewer.maxRounds) {
          t.comments.push(systemComment(`No approval after ${t.review.round} review rounds. A person decides.`))
          moveToReview(board, tickets, t)
          return 'person' as const
        }
        const work = board.stages.find((s) => s.triggersAgent)
        if (work) {
          t.stageId = work.id
          placeInColumn(tickets, t)
        }
        return 'rework' as const
      })
      const t = await find()
      await settleReview(ctx, t.id, r)
      return r === 'done' ? 'Recorded: approved, the ticket is Done.' : r === 'rework' ? 'Recorded: the agent gets your findings and reworks it.' : 'Recorded: a person decides now.'
    }
  }
  fail(`Unknown tool ${name}`)
}

type Rpc = { jsonrpc?: string; id?: string | number | null; method?: unknown; params?: Args }
const reply = (id: Rpc['id'], result: unknown) => ({ jsonrpc: '2.0', id, result })
const rpcError = (id: Rpc['id'], code: number, message: string) => ({ jsonrpc: '2.0', id: id ?? null, error: { code, message } })

/** One JSON-RPC message → its response, or null for a notification. */
export async function handleRpc(ctx: Ctx, msg: Rpc): Promise<object | null> {
  if (!msg || typeof msg !== 'object' || typeof msg.method !== 'string') return rpcError(msg?.id, -32600, 'Invalid request')
  const isNotification = msg.id === undefined
  if (isNotification) return null
  const p = msg.params ?? {}
  switch (msg.method) {
    case 'initialize': {
      const asked = typeof p.protocolVersion === 'string' ? p.protocolVersion : ''
      return reply(msg.id, {
        protocolVersion: VERSIONS.includes(asked) ? asked : '2025-06-18',
        capabilities: { tools: {} },
        serverInfo: { name: 'ticket-board', version: '0.2.0' },
        instructions: 'Report on your Orca ticket: set_tasks first, post_comment for progress, ask_question then stop, complete_ticket at the end.'
      })
    }
    case 'ping':
      return reply(msg.id, {})
    case 'tools/list':
      return reply(msg.id, { tools: TOOLS })
    case 'tools/call': {
      const name = typeof p.name === 'string' ? p.name : ''
      if (!TOOLS.some((t) => t.name === name)) return rpcError(msg.id, -32602, `Unknown tool ${name}`)
      const args = p.arguments && typeof p.arguments === 'object' ? (p.arguments as Args) : {}
      try {
        return reply(msg.id, { content: [{ type: 'text', text: await callTool(ctx, name, args) }] })
      } catch (e) {
        return reply(msg.id, { content: [{ type: 'text', text: e instanceof Error ? e.message : String(e) }], isError: true })
      }
    }
  }
  return rpcError(msg.id, -32601, `Method not found: ${msg.method}`)
}

const LOCAL_HOST = /^(127\.0\.0\.1|localhost|\[::1\])(:\d+)?$/i
const LOCAL_ORIGIN = /^https?:\/\/(127\.0\.0\.1|localhost|\[::1\])(:\d+)?$/i

export function startMcpServer(ctx: Ctx, port: number): Server {
  const server = createServer((req, res) => {
    const send = (code: number, body?: unknown) => {
      res.writeHead(code, body === undefined ? {} : { 'content-type': 'application/json' })
      res.end(body === undefined ? undefined : JSON.stringify(body))
    }
    // DNS-rebinding guard: only a local Host, and a local Origin when a browser sends one.
    const origin = req.headers.origin
    if (!LOCAL_HOST.test(req.headers.host ?? '') || (origin && !LOCAL_ORIGIN.test(origin))) return send(403, rpcError(null, -32000, 'Forbidden'))
    if (req.url?.split('?')[0] !== '/mcp') return send(404)
    if (req.method !== 'POST') {
      res.setHeader('allow', 'POST')
      return send(405)
    }
    const chunks: Buffer[] = []
    let size = 0
    req.on('data', (c: Buffer) => {
      size += c.length
      if (size > MAX_BODY) req.destroy()
      else chunks.push(c)
    })
    req.on('end', async () => {
      let body: unknown
      try {
        body = JSON.parse(Buffer.concat(chunks).toString('utf8'))
      } catch {
        return send(400, rpcError(null, -32700, 'Parse error'))
      }
      const batch = Array.isArray(body)
      const messages = (batch ? body : [body]) as Rpc[]
      const out = (await Promise.all(messages.map((m) => handleRpc(ctx, m)))).filter((r) => r !== null)
      if (!out.length) return send(202)
      send(200, batch ? out : out[0])
    })
  })
  server.on('error', (e: NodeJS.ErrnoException) =>
    ctx.orca.log(e.code === 'EADDRINUSE' ? `MCP port ${port} is taken; agents cannot reach the tickets tools` : `MCP server error: ${e.message}`)
  )
  server.listen(port, '127.0.0.1', () => {
    const addr = server.address()
    ctx.orca.log(`MCP listening on 127.0.0.1:${typeof addr === 'object' && addr ? addr.port : port}`)
  })
  return server
}
