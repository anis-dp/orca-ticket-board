// The worker over a mock host: board + tickets (as notes in a temp vault), agent start, status →
// Review, comments typed into the terminal, and one MCP round trip against the real HTTP server.
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after } from 'node:test'
import { assert, mockHost, mountWorker as mount, test } from 'orca/testing'
import type { Ticket } from '../protocol'
import * as main from './index'

process.env.TICKET_BOARD_MCP_PORT = '0'
process.env.TICKET_BOARD_EARLY_DONE_MS = '0' // status tests send `done` right after launch

// A failing assert skips its test's deactivate(); close every worker at the end so its MCP
// server can't keep the run alive.
const mounted: { deactivate(): Promise<void> }[] = []
const mountWorker: typeof mount = async (...args) => {
  const w = await mount(...args)
  mounted.push(w)
  return w
}
after(async () => {
  for (const w of mounted) await w.deactivate().catch(() => {})
})

/** A fresh vault per test; boards created after this point use it. */
function newVault(): string {
  const vault = mkdtempSync(join(tmpdir(), 'tb-vault-'))
  process.env.TICKET_BOARD_VAULT = vault
  return vault
}
const notes = (vault: string, folder: string) => readdirSync(join(vault, 'tickets', folder)).sort()
const note = (vault: string, path: string) => readFileSync(join(vault, path), 'utf8')

const PROJECTS = {
  projects: [
    { id: 'proj-1', name: 'app', kind: 'git', hostId: 'local', path: '/r/app' },
    { id: 'proj-2', name: 'api', kind: 'git', hostId: 'local', path: '/r/api' }
  ],
  truncated: false
}

/** Calls one MCP tool over the worker's real HTTP server; returns the text and whether it is an error. */
async function mcpClient(worker: { logs: readonly string[] }) {
  await new Promise((r) => setTimeout(r, 50))
  const port = worker.logs.map((l) => /MCP listening on 127\.0\.0\.1:(\d+)/.exec(l)?.[1]).find(Boolean)
  assert.ok(port, `no listen log in ${JSON.stringify(worker.logs)}`)
  let id = 0
  return async (name: string, args: Record<string, unknown>) => {
    const res = await fetch(`http://127.0.0.1:${port}/mcp`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: ++id, method: 'tools/call', params: { name, arguments: args } })
    })
    const { result } = await res.json()
    return { text: result.content[0].text as string, error: result.isError === true }
  }
}

async function setup() {
  const vault = newVault()
  let created = 0
  const host = mockHost({
    results: {
      'project.list': () => PROJECTS,
      'workspace.list': () => ({
        workspaces: [
          { id: 'w-vault', kind: 'worktree', name: 'vault', projectId: 'proj-v', path: vault, branch: 'main', hostId: 'local' },
          { id: 'ws-1', kind: 'worktree', name: 'app-1', projectId: 'proj-1', path: '/w/app-1', branch: 'app-1-fix', hostId: 'local' },
          { id: 'ws-2', kind: 'worktree', name: 'api-1', projectId: 'proj-2', path: '/w/api-1', branch: 'app-1-fix', hostId: 'local' }
        ],
        truncated: false
      }),
      'workspace.create': () => ({ workspaceId: `ws-${++created}`, terminalId: `term-${created}` }),
      'agent.launch': () => ({ terminalId: 'term-v' }),
      'terminal.sendText': () => ({ accepted: true }),
      'notifications.show': () => ({ delivered: true }),
      'statusBar.update': () => ({ ok: true })
    }
  })
  const worker = await mountWorker(main, { host })
  const snap = await worker.request('board.create', { name: 'Tickets', keyPrefix: 'tb' })
  await worker.request('board.update', { boardId: snap.board.id, patch: { projectId: 'proj-1' } })
  const ticket = await worker.request('ticket.create', { boardId: snap.board.id, title: 'Fix the login bug!', description: 'It 500s.', project: 'app' })
  return { host, worker, boardId: snap.board.id, ticket, vault }
}

test('creates a board and a ticket', async () => {
  const { worker, boardId, ticket } = await setup()
  assert.equal(ticket.key, 'APP-1')
  assert.equal(ticket.stageId, 'backlog')
  assert.equal(ticket.notePath, 'tickets/app/1. o - fix-the-login-bug.md')
  const snap = await worker.request('board.get', { boardId })
  assert.deepEqual(snap.board.stages.map((s) => s.name), ['Backlog', 'Todo', 'In Progress', 'AI Review', 'Review', 'Done'])
  assert.equal(snap.tickets.length, 1)
  const other = await worker.request('ticket.create', { boardId, title: 'Where is X?' })
  assert.equal(other.key, 'TB-1') // no-project tickets use the board's own prefix
  assert.equal(snap.agents[0], 'claude')
  assert.ok(worker.posts.some((p) => p.event === 'board.changed'))
  assert.ok(worker.posts.some((p) => p.event === 'overview.changed'))
  await assert.rejects(worker.request('board.create', { name: 'Again', keyPrefix: 'TB' }), /already uses/)
  assert.deepEqual(worker.refusals, [])
  await worker.deactivate()
})

test('a ticket needs somewhere to run: a known project, or the vault open in Orca', async () => {
  newVault()
  const host = mockHost({
    results: {
      'statusBar.update': () => ({ ok: true }),
      'project.list': () => PROJECTS,
      'workspace.list': () => ({ workspaces: [], truncated: false })
    }
  })
  const worker = await mountWorker(main, { host })
  const snap = await worker.request('board.create', { name: 'B', keyPrefix: 'NP' })
  const lost = await worker.request('ticket.create', { boardId: snap.board.id, title: 'x', project: 'gone' })
  await assert.rejects(worker.request('ticket.move', { ticketId: lost.id, stageId: 'progress' }), /no Git project named "gone"/)
  const free = await worker.request('ticket.create', { boardId: snap.board.id, title: 'y' })
  await assert.rejects(worker.request('ticket.move', { ticketId: free.id, stageId: 'progress' }), /No Orca workspace for the vault/)
  assert.equal(host.callsOf('workspace.create').length, 0)
  assert.equal((await worker.request('board.get', { boardId: snap.board.id })).tickets.find((t) => t.id === free.id)?.stageId, 'backlog')
  await worker.deactivate()
})

test('a no-project ticket runs in the vault, with no worktree', async () => {
  const { host, worker, boardId, vault } = await setup()
  const t = await worker.request('ticket.create', { boardId, title: 'Investigate meter estimates' })
  const moved = await worker.request('ticket.move', { ticketId: t.id, stageId: 'progress' })
  assert.equal(host.callsOf('workspace.create').length, 0)
  const [launch] = host.callsOf('agent.launch') as { workspaceId: string; prompt: string }[]
  assert.equal(launch.workspaceId, 'w-vault')
  assert.match(launch.prompt, /You are in the vault/)
  assert.ok(launch.prompt.includes(join(vault, 'tickets/no-project/1. w - investigate-meter-estimates.md')))
  assert.deepEqual([moved.run?.workspaceId, moved.run?.terminalId], ['w-vault', 'term-v'])
  await worker.deactivate()
})

test('tickets are vault notes: status letter renames, outcome, hand edits, index, delete', async () => {
  const { worker, boardId, ticket, vault } = await setup()
  const first = note(vault, ticket.notePath!)
  assert.match(first, /^---\ntitle: "Fix the login bug!"\nkind: task\ntask_role: ticket\nkey: APP-1\nstatus: open\nboard_stage: backlog\n/)
  assert.match(first, /project: app/)
  assert.match(first, /\n# Fix the login bug!\n\nIt 500s\.\n$/)

  // Review keeps `w`; Done renames to `x` and keeps the old stem as an alias.
  await worker.request('ticket.move', { ticketId: ticket.id, stageId: 'review' })
  assert.deepEqual(notes(vault, 'app'), ['1. w - fix-the-login-bug.md'])
  await worker.request('ticket.move', { ticketId: ticket.id, stageId: 'done' })
  assert.deepEqual(notes(vault, 'app'), ['1. x - fix-the-login-bug.md'])
  const done = note(vault, 'tickets/app/1. x - fix-the-login-bug.md')
  assert.match(done, /status: done/)
  assert.match(done, /  - 1\. w - fix-the-login-bug · tickets\/app/)

  // A hand edit (Obsidian) shows on the board; unknown keys survive the next board write.
  const path = join(vault, 'tickets/app/1. x - fix-the-login-bug.md')
  writeFileSync(path, done.replace('It 500s.', 'It 500s on Safari.').replace('kind: task', 'kind: task\nblast_radius: { services: [auth] }'))
  const t = (await worker.request('board.get', { boardId })).tickets[0] as Ticket
  assert.equal(t.description, 'It 500s on Safari.')
  await worker.request('ticket.update', { ticketId: ticket.id, patch: { priority: 'high' } })
  const edited = note(vault, t.notePath!)
  assert.match(edited, /\nblast_radius: \{ services: \[auth\] \}\n/)
  assert.match(edited, /\npriority: high\n/)
  assert.match(edited, /\nIt 500s on Safari\.\n$/)

  // The board regenerates tickets/0. tickets - index.md.
  assert.match(readFileSync(join(vault, 'tickets/0. tickets - index.md'), 'utf8'), /\| APP-1 \| \[\[1\. x - fix-the-login-bug\]\] \| Done \| done \|/)

  await worker.request('ticket.delete', { ticketId: ticket.id })
  assert.deepEqual(notes(vault, 'app'), [])
  await worker.deactivate()
})

test('In Progress starts the agent; done moves it to Review; comments reach the terminal', async () => {
  const { host, worker, ticket } = await setup()
  const moved = await worker.request('ticket.move', { ticketId: ticket.id, stageId: 'progress' })
  const [params] = host.callsOf('workspace.create') as { projectId: string; name: string; agent: string; prompt: string }[]
  assert.equal(params.projectId, 'proj-1')
  assert.equal(params.name, 'app-1-fix-the-login-bug')
  assert.equal(params.agent, 'claude')
  assert.match(params.prompt, /APP-1/)
  assert.match(params.prompt, /It 500s\./)
  assert.match(params.prompt, /set_tasks/)
  assert.equal(moved.run?.state, 'starting')
  assert.equal(moved.run?.workspaceId, 'ws-1')
  assert.equal(moved.run?.terminalId, 'term-1')

  // A second trigger while active starts nothing.
  await worker.request('run.start', { ticketId: ticket.id })
  assert.equal(host.callsOf('workspace.create').length, 1)

  const status = (state: 'working' | 'blocked' | 'waiting' | 'done') =>
    worker.emit('agent.status.changed', { workspaceId: 'ws-1', paneKey: 'p1', terminalId: 'term-1', state, receivedAt: Date.now() })
  // Orca's idle `done` right after launch (before the prompt lands) must not finish the run.
  await status('done')
  const early = (await worker.request('board.get', { boardId: ticket.boardId })).tickets.find((x) => x.id === ticket.id) as Ticket
  assert.equal(early.run?.state, 'starting')
  assert.equal(early.stageId, 'progress')
  await status('working')
  await worker.request('ticket.comment', { ticketId: ticket.id, markdown: 'Also check\nthe logout page' })
  assert.deepEqual(host.callsOf('terminal.sendText'), [
    { terminalId: 'term-1', text: '[Ticket APP-1] Comment: Also check the logout page', enter: true }
  ])

  // Unknown terminals are ignored.
  await worker.emit('agent.status.changed', { workspaceId: 'other', paneKey: 'p9', terminalId: 'term-9', state: 'done', receivedAt: Date.now() })

  await status('done')
  const snap = await worker.request('board.get', { boardId: ticket.boardId })
  const t = snap.tickets.find((x) => x.id === ticket.id) as Ticket
  assert.equal(t.run?.state, 'done')
  assert.equal(t.stageId, 'review')
  assert.ok(host.callsOf('notifications.show').length >= 1)
  const overview = await worker.request('overview.get')
  assert.deepEqual(overview.needsYou.map((n) => n.reason), ['review'])

  // Back to In Progress after done: rerun in the SAME worktree, no new one.
  await worker.request('ticket.move', { ticketId: ticket.id, stageId: 'progress' })
  assert.equal(host.callsOf('workspace.create').length, 1)
  assert.equal(host.callsOf('agent.launch').length, 1)
  assert.deepEqual(worker.refusals, [])
  await worker.deactivate()
})

test('MCP: initialize, set_tasks and complete_ticket over HTTP', async () => {
  const { worker, ticket, vault } = await setup()
  await new Promise((r) => setTimeout(r, 50))
  const port = worker.logs.map((l) => /MCP listening on 127\.0\.0\.1:(\d+)/.exec(l)?.[1]).find(Boolean)
  assert.ok(port, `no listen log in ${JSON.stringify(worker.logs)}`)
  const url = `http://127.0.0.1:${port}/mcp`
  const post = (body: unknown, headers: Record<string, string> = {}) =>
    fetch(url, { method: 'POST', headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', ...headers }, body: JSON.stringify(body) })

  const init = await (await post({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 't', version: '1' } } })).json()
  assert.equal(init.result.protocolVersion, '2025-03-26')
  assert.deepEqual(init.result.capabilities, { tools: {} })
  assert.equal((await post({ jsonrpc: '2.0', method: 'notifications/initialized' })).status, 202)

  const list = await (await post({ jsonrpc: '2.0', id: 2, method: 'tools/list' })).json()
  assert.ok(list.result.tools.some((t: { name: string }) => t.name === 'set_tasks'))

  const call = await (
    await post({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'set_tasks', arguments: { key: 'app-1', items: [{ title: 'Reproduce' }, { title: 'Fix', status: 'doing' }] } } })
  ).json()
  assert.equal(call.result.isError, undefined)
  const snap = await worker.request('board.get', { boardId: ticket.boardId })
  assert.deepEqual(snap.tickets[0].tasks.map((t) => [t.title, t.status]), [['Reproduce', 'todo'], ['Fix', 'doing']])

  const done = await (await post({ jsonrpc: '2.0', id: 6, method: 'tools/call', params: { name: 'complete_ticket', arguments: { key: 'APP-1', summary: 'Fixed the redirect. PR #12.' } } })).json()
  assert.equal(done.result.isError, undefined)
  const after = (await worker.request('board.get', { boardId: ticket.boardId })).tickets[0] as Ticket
  assert.equal(after.summary, 'Fixed the redirect. PR #12.')
  assert.match(note(vault, after.notePath!), /\n## Outcome\n\nFixed the redirect\. PR #12\.\n$/)

  const bad = await (await post({ jsonrpc: '2.0', id: 4, method: 'tools/call', params: { name: 'post_comment', arguments: { key: 'ZZ-9', markdown: 'hi' } } })).json()
  assert.equal(bad.result.isError, true)
  assert.match(bad.result.content[0].text, /No ticket ZZ-9/)

  assert.equal((await fetch(url)).status, 405)
  assert.equal((await post({ jsonrpc: '2.0', id: 5, method: 'ping' }, { origin: 'https://evil.example' })).status, 403)
  await worker.deactivate()
})

test('untracked sessions show on the board; dragging one in makes it a ticket', async () => {
  const vault = newVault()
  const host = mockHost({
    results: {
      'project.list': () => ({ projects: [{ id: 'proj-1', name: 'app', kind: 'git', hostId: 'local', path: '/r/app' }], truncated: false }),
      'workspace.list': () => ({
        workspaces: [
          { id: 'w-main', kind: 'worktree', name: 'main', projectId: 'proj-1', path: '/r/app', branch: 'main', hostId: 'local' },
          { id: 'w-fix', kind: 'worktree', name: 'fix-login', projectId: 'proj-1', path: '/w/fix', branch: 'me/fix-login', hostId: 'local', status: { state: 'working', unread: false, terminalCount: 1, lastActivityAt: null } },
          { id: 'w-other', kind: 'worktree', name: 'x', projectId: 'proj-2', path: '/w/x', branch: 'x', hostId: 'local' }
        ],
        truncated: false
      }),
      'agents.list': () => ({ agents: [{ terminalId: 'term-9', title: null, agent: 'codex', state: 'working', stateStartedAt: 0 }] }),
      'statusBar.update': () => ({ ok: true })
    }
  })
  const worker = await mountWorker(main, { host })
  const { board } = await worker.request('board.create', { name: 'App', keyPrefix: 'NP' })
  await worker.request('board.update', { boardId: board.id, patch: { projectId: 'proj-1' } })
  const snap = await worker.request('board.get', { boardId: board.id })
  assert.deepEqual(snap.sessions.map((s) => s.name), ['fix-login']) // main checkout and other projects left out

  const t = await worker.request('session.adopt', { boardId: board.id, workspaceId: 'w-fix', stageId: 'progress' })
  assert.equal(t.title, 'fix-login')
  assert.equal(t.key, 'APP-1')
  assert.deepEqual(notes(vault, 'app'), ['1. w - fix-login.md'])
  assert.deepEqual([t.run?.workspaceId, t.run?.terminalId, t.run?.agent, t.run?.state], ['w-fix', 'term-9', 'codex', 'working'])
  assert.equal(host.callsOf('workspace.create').length, 0) // already running: no new agent
  assert.deepEqual((await worker.request('board.get', { boardId: board.id })).sessions, [])
  await worker.deactivate()
})

test('prompts and typed comments stay within Orca’s 4096-character limit', async () => {
  const { host, worker, ticket } = await setup()
  try {
  await worker.request('ticket.update', { ticketId: ticket.id, patch: { description: 'x'.repeat(10_000) } })
  await worker.request('ticket.move', { ticketId: ticket.id, stageId: 'progress' })
  const [{ prompt }] = host.callsOf('workspace.create') as { prompt: string }[]
  assert.ok(prompt.length <= 4096, `prompt is ${prompt.length}`)
  assert.match(prompt, /call get_ticket key="APP-1"/)
  assert.match(prompt, /complete_ticket/) // instructions survive the cut

  await worker.emit('agent.status.changed', { workspaceId: 'ws-1', paneKey: 'p1', terminalId: 'term-1', state: 'working', receivedAt: Date.now() })
  await worker.request('ticket.comment', { ticketId: ticket.id, markdown: 'y'.repeat(6000) })
  const [{ text }] = host.callsOf('terminal.sendText') as { text: string }[]
  assert.ok(text.length <= 4096, `typed text is ${text.length}`)
  assert.match(text, /get_ticket/)
  } finally {
    await worker.deactivate() // closes the MCP server even when an assert fails
  }
})

test('repo modes: none, the board default, or a picked project', async () => {
  const { worker, boardId, vault } = await setup() // board default = proj-1 (app)
  const byDefault = await worker.request('ticket.create', { boardId, title: 'Uses the default', repoMode: 'default' })
  assert.deepEqual([byDefault.project, byDefault.repoMode, byDefault.key], ['app', 'default', 'APP-2'])
  const picked = await worker.request('ticket.create', { boardId, title: 'Picked', project: 'api' })
  assert.deepEqual([picked.project, picked.repoMode], ['api', 'manual'])
  const none = await worker.request('ticket.create', { boardId, title: 'Investigate' })
  assert.deepEqual([none.project, none.repoMode, none.notePath], [null, 'none', 'tickets/no-project/1. o - investigate.md'])
  assert.match(note(vault, byDefault.notePath!), /\nrepo_mode: default\nproject: app\nrepos: \[\]\n/)

  await worker.request('board.update', { boardId, patch: { projectId: null } })
  const noDefault = await worker.request('ticket.create', { boardId, title: 'No default yet', repoMode: 'default' })
  assert.deepEqual([noDefault.project, noDefault.repoMode], [null, 'default']) // runs as none
  await worker.deactivate()
})

test('starting records the primary repo; agents add repos with a reason and link PRs', async () => {
  const { host, worker, boardId, ticket, vault } = await setup()
  await worker.request('ticket.move', { ticketId: ticket.id, stageId: 'progress' })
  let t = (await worker.request('board.get', { boardId })).tickets.find((x) => x.id === ticket.id) as Ticket
  assert.deepEqual(t.repos.map((r) => [r.name, r.role, r.workspaceId, r.path, r.branch]), [['app', 'primary', 'ws-1', '/w/app-1', 'app-1-fix']])

  const call = await mcpClient(worker)
  assert.match((await call('list_repos', { key: 'APP-1' })).text, /- api: \/r\/api[\s\S]*- app \(primary\): path \/w\/app-1/)
  const noReason = await call('add_repo', { key: 'APP-1', repo: 'api' })
  assert.ok(noReason.error)
  assert.match(noReason.text, /reason is required/)
  const unknown = await call('add_repo', { key: 'APP-1', repo: 'billing', reason: 'x' })
  assert.match(unknown.text, /orca repo add --path/)

  const added = await call('add_repo', { key: 'APP-1', repo: 'api', reason: 'The login API returns the 500' })
  assert.equal(added.error, false)
  assert.deepEqual(JSON.parse(added.text).path, '/w/api-1')
  const creates = host.callsOf('workspace.create') as { projectId: string; agent?: string }[]
  assert.deepEqual(creates.map((c) => [c.projectId, c.agent]), [['proj-1', 'claude'], ['proj-2', undefined]]) // no second agent
  await call('add_repo', { key: 'APP-1', repo: '/r/api', reason: 'again' }) // by path, idempotent
  assert.equal(host.callsOf('workspace.create').length, 2)

  assert.ok((await call('link_repo', { key: 'APP-1', repo: 'api', kind: 'pr', url: 'javascript:alert(1)' })).error)
  assert.ok((await call('link_repo', { key: 'APP-1', repo: 'billing', kind: 'pr', url: 'https://x.test/1' })).error)
  assert.equal((await call('link_repo', { key: 'APP-1', repo: 'api', kind: 'pr', url: 'https://github.test/acme/api/pull/7', title: 'Fix 500' })).error, false)

  t = (await worker.request('board.get', { boardId })).tickets.find((x) => x.id === ticket.id) as Ticket
  const api = t.repos.find((r) => r.name === 'api')!
  assert.deepEqual([api.role, api.reason, api.addedBy.kind, api.links.map((l) => [l.kind, l.url])], ['linked', 'The login API returns the 500', 'agent', [['pr', 'https://github.test/acme/api/pull/7']]])
  // Repos live in the note as one JSON line each, and read back.
  assert.match(note(vault, t.notePath!), /\nrepos:\n  - \{"name":"app","role":"primary","projectId":"proj-1","workspaceId":"ws-1","path":"\/w\/app-1","branch":"app-1-fix",[^\n]*\n  - \{"name":"api","role":"linked"[^\n]*"reason":"The login API returns the 500"/)
  assert.match((await call('get_ticket', { key: 'APP-1' })).text, /## Repos\n- app \(primary\)[\s\S]*- api \(linked\)[\s\S]*pr https:\/\/github\.test\/acme\/api\/pull\/7/)

  // The linked worktree removed: forgotten, the run goes on.
  await worker.emit('workspace.removed', { workspaceId: 'ws-2', kind: 'worktree', path: '/w/api-1' })
  t = (await worker.request('board.get', { boardId })).tickets.find((x) => x.id === ticket.id) as Ticket
  assert.deepEqual([t.repos[1].workspaceId, t.repos[1].path, t.run?.endedAt], [null, null, null])
  await worker.deactivate()
})

test('a person adds and removes repos and links; the primary stays', async () => {
  const { worker, boardId, ticket } = await setup()
  await worker.request('ticket.move', { ticketId: ticket.id, stageId: 'progress' })
  let t = await worker.request('ticket.repo.add', { ticketId: ticket.id, repo: 'api' })
  assert.deepEqual(t.repos.map((r) => [r.name, r.workspaceId]), [['app', 'ws-1'], ['api', null]])
  t = await worker.request('ticket.link.add', { ticketId: ticket.id, repo: 'app', kind: 'branch', url: 'https://github.test/acme/app/tree/app-1-fix' })
  assert.equal(t.repos[0].links.length, 1)
  t = await worker.request('ticket.link.remove', { ticketId: ticket.id, repo: 'app', url: 'https://github.test/acme/app/tree/app-1-fix' })
  assert.equal(t.repos[0].links.length, 0)
  await assert.rejects(worker.request('ticket.repo.remove', { ticketId: ticket.id, repo: 'app' }), /primary repo cannot be removed/)
  t = await worker.request('ticket.repo.remove', { ticketId: ticket.id, repo: 'api' })
  assert.deepEqual(t.repos.map((r) => r.name), ['app'])
  const prompt = (await worker.request('board.get', { boardId })).tickets[0] as Ticket
  assert.equal(prompt.repos.length, 1)
  await worker.deactivate()
})

/** A TechLead pack like the vault's: index with project_path on the Meta line, tasks with lanes and Jira keys. */
function writePack(vault: string): string {
  const fm = (lines: string[]) => `---\n${lines.join('\n')}\n---\n`
  const put = (dir: string, file: string, text: string) => {
    mkdirSync(join(vault, dir), { recursive: true })
    writeFileSync(join(vault, dir, file), text)
  }
  const dir = 'projects/measurabl/initiatives/1. w - demo-pack/3. tasks'
  put(dir, '0. task - index.md', fm(['title: Demo — Task Index', 'kind: task', 'task_role: index', 'status: active']) + '\n> - **Product repo (`project_path`):** `/r/app`\n')
  put(dir, '1. o - BLAI-1 - first-task.md', fm(['title: First task', 'kind: task', 'task_role: work', 'status: open', 'sequence: 1', 'jira: BLAI-1', 'depends_on: []', 'blast_radius:', '  in_scope:', '    - src/a.ts', 'aliases:', '  - 1. o - first-task · demo-pack']) + '\n# First task\n\n## Objective\n\nDo A.\n')
  put(dir, '2. b - [qa] - second-task.md', fm(['title: Second task', 'kind: task', 'task_role: work', 'status: blocked', 'sequence: 2', 'depends_on: [1]']) + '\n# Second task\n\nCheck A.\n')
  put(dir, '3. x - done-task.md', fm(['title: Done task', 'kind: task', 'status: done', 'sequence: 3']) + '\nDone.\n')
  put(dir, '4. c - dropped.md', fm(['title: Dropped', 'kind: task', 'status: cancelled', 'sequence: 4']) + '\nNo.\n')
  put(dir, '5. o - legacy.md', fm(['title: Legacy status', 'kind: task', 'status: ready', 'sequence: 5']) + '\nOld.\n')
  put('projects/measurabl/initiatives/2. x - old-pack/3. tasks', '1. o - stale.md', fm(['title: Stale', 'status: open', 'sequence: 1']) + '\n')
  put('projects/inveniam.io/initiatives/3. w - all-done/3. tasks', '1. x - only.md', fm(['title: Only', 'status: done', 'sequence: 1']) + '\n')
  return dir
}

test('TechLead packs show in place; the board changes only status, letter, aliases and Outcome', async () => {
  const { host, worker, boardId, vault } = await setup()
  const dir = writePack(vault)
  const get = async () => (await worker.request('board.get', { boardId })).tickets as Ticket[]
  const byKey = async (k: string) => (await get()).find((t) => t.key === k)!
  let tickets = await get()
  assert.deepEqual(tickets.filter((t) => t.pack).map((t) => [t.key, t.stageId]).sort(), [['DEMO-1', 'todo'], ['DEMO-2', 'todo'], ['DEMO-3', 'done'], ['DEMO-5', 'todo']])
  const first = tickets.find((t) => t.key === 'DEMO-1')!
  assert.deepEqual(first.pack, { vaultProject: 'measurabl', initiative: 'demo-pack', sequence: 1, lane: null, jira: 'BLAI-1', repoPath: '/r/app' })
  assert.match(first.description, /## Objective\n\nDo A\./)
  const second = tickets.find((t) => t.key === 'DEMO-2')!
  assert.deepEqual([second.pack?.lane, second.dependsOn], ['qa', ['DEMO-1']])

  // Other board writes leave pack notes alone, a status the board doesn't know included.
  const legacyBefore = note(vault, `${dir}/5. o - legacy.md`)
  await worker.request('ticket.create', { boardId, title: 'Unrelated' })
  assert.equal(note(vault, `${dir}/5. o - legacy.md`), legacyBefore)
  assert.ok(!readFileSync(join(vault, 'tickets/0. tickets - index.md'), 'utf8').includes('DEMO-'))

  await assert.rejects(worker.request('ticket.update', { ticketId: first.id, patch: { title: 'x' } }), /TechLead task: edit its note/)
  await assert.rejects(worker.request('ticket.delete', { ticketId: first.id }), /cancel it in its pack/)

  // In Progress: a worktree of the pack's repo, with TechLead's hand-off line.
  await worker.request('ticket.move', { ticketId: first.id, stageId: 'progress' })
  const create = (host.callsOf('workspace.create') as { projectId: string; prompt: string }[]).at(-1)!
  assert.equal(create.projectId, 'proj-1')
  assert.ok(create.prompt.startsWith(`Execute ${join(vault, dir)}/1. w - BLAI-1 - first-task.md with developer-task-execution; Jira BLAI-1; respect blast_radius; stop at exit criteria.`))
  assert.deepEqual(readdirSync(join(vault, dir)).filter((f) => f.startsWith('1.')), ['1. w - BLAI-1 - first-task.md'])
  let text = note(vault, `${dir}/1. w - BLAI-1 - first-task.md`)
  assert.match(text, /\nstatus: in_progress\n/)
  assert.match(text, /\nblast_radius:\n  in_scope:\n    - src\/a\.ts\n/)
  assert.match(text, /aliases:\n  - 1\. o - first-task · demo-pack\n  - 1\. o - BLAI-1 - first-task · demo-pack\n/)
  assert.match(text, /\n# First task\n\n## Objective\n\nDo A\.\n$/)
  assert.deepEqual((await byKey('DEMO-1')).repos.map((r) => [r.name, r.role]), [['app', 'primary']])

  // Review is still in_progress in the vault; the board keeps its own stage.
  await worker.request('ticket.move', { ticketId: first.id, stageId: 'review' })
  assert.equal((await byKey('DEMO-1')).stageId, 'review')

  const call = await mcpClient(worker)
  assert.equal((await call('complete_ticket', { key: 'DEMO-1', summary: 'Done in PR #3.' })).error, false)
  text = note(vault, `${dir}/1. w - BLAI-1 - first-task.md`)
  assert.match(text, /## Objective\n\nDo A\.\n\n## Outcome\n\nDone in PR #3\.\n$/)

  // A blocked task moved within Backlog/Todo stays blocked; Done renames to x.
  await worker.request('ticket.move', { ticketId: second.id, stageId: 'backlog' })
  assert.match(note(vault, `${dir}/2. b - [qa] - second-task.md`), /\nstatus: blocked\n/)
  await worker.request('ticket.move', { ticketId: first.id, stageId: 'done' })
  assert.match(note(vault, `${dir}/1. x - BLAI-1 - first-task.md`), /\nstatus: done\n/)

  // Packs can be hidden.
  await worker.request('board.update', { boardId, patch: { showPacks: false } })
  tickets = await get()
  assert.equal(tickets.filter((t) => t.pack).length, 0)
  await worker.deactivate()
})

test('labels: on the board with colors, in ticket notes, runtime-only on pack tasks', async () => {
  const { host, worker, boardId, ticket, vault } = await setup()
  // A color outside the palette (an old or hand-made client) is refused.
  await assert.rejects(worker.request('board.update', { boardId, patch: { labels: [{ name: 'bug', color: 'pink' as 'red' }] } }), /color must be one of/)
  await assert.rejects(worker.request('board.update', { boardId, patch: { labels: [{ name: 'Bug', color: 'red' }, { name: 'bug', color: 'blue' }] } }), /unique/)
  await worker.request('board.update', { boardId, patch: { labels: [{ name: 'bug', color: 'red' }] } })

  // Unknown names join the board (gray); known ones keep the board's spelling.
  const t = await worker.request('ticket.create', { boardId, title: 'Labelled', labels: ['BUG', 'investigation'] })
  assert.deepEqual(t.labels, ['bug', 'investigation'])
  let snap = await worker.request('board.get', { boardId })
  assert.deepEqual(snap.board.labels, [{ name: 'bug', color: 'red' }, { name: 'investigation', color: 'gray' }])
  assert.match(note(vault, t.notePath!), /\npriority: none\nlabels: \[bug, investigation\]\n/)

  // A hand edit reads back; removing a label from the board strips it from notes.
  const path = join(vault, t.notePath!)
  writeFileSync(path, note(vault, t.notePath!).replace('labels: [bug, investigation]', 'labels: [investigation, "needs data"]'))
  snap = await worker.request('board.get', { boardId })
  assert.deepEqual(snap.tickets.find((x) => x.id === t.id)!.labels, ['investigation', 'needs data'])
  await worker.request('board.update', { boardId, patch: { labels: [{ name: 'bug', color: 'red' }] } })
  assert.match(note(vault, t.notePath!), /\nlabels: \[\]\n/)

  // The agent sees labels.
  await worker.request('ticket.update', { ticketId: ticket.id, patch: { labels: ['bug'] } })
  await worker.request('ticket.move', { ticketId: ticket.id, stageId: 'progress' })
  const [{ prompt }] = host.callsOf('workspace.create') as { prompt: string }[]
  assert.match(prompt, /\nLabels: bug\n/)

  // Pack tasks: labels stay in the board, the TechLead note is untouched.
  const dir = writePack(vault)
  const before = note(vault, `${dir}/1. o - BLAI-1 - first-task.md`)
  const demo = (await worker.request('board.get', { boardId })).tickets.find((x) => x.key === 'DEMO-1')!
  await worker.request('ticket.update', { ticketId: demo.id, patch: { labels: ['bug'] } })
  assert.equal(note(vault, `${dir}/1. o - BLAI-1 - first-task.md`), before)
  assert.deepEqual((await worker.request('board.get', { boardId })).tickets.find((x) => x.key === 'DEMO-1')!.labels, ['bug'])
  await worker.deactivate()
})

test('depends on: validation, blocked letter, the gate and Start anyway, upstream outcome in the prompt', async () => {
  const { host, worker, boardId, vault } = await setup()
  const a = await worker.request('ticket.create', { boardId, title: 'Investigate', stageId: 'todo' })
  const b = await worker.request('ticket.create', { boardId, title: 'Implement', project: 'app', stageId: 'todo' })
  await assert.rejects(worker.request('ticket.update', { ticketId: b.id, patch: { dependsOn: [b.key] } }), /cannot depend on itself/)
  await assert.rejects(worker.request('ticket.update', { ticketId: b.id, patch: { dependsOn: ['ZZ-9'] } }), /No ticket ZZ-9/)
  let bb = await worker.request('ticket.update', { ticketId: b.id, patch: { dependsOn: [a.key.toLowerCase()] } })
  assert.deepEqual(bb.dependsOn, ['TB-1'])
  await assert.rejects(worker.request('ticket.update', { ticketId: a.id, patch: { dependsOn: [b.key] } }), /cycle: TB-1 → APP-2 → TB-1/)

  // Waiting in Todo: the note is blocked (b) until TB-1 is done.
  assert.deepEqual(notes(vault, 'app'), ['1. o - fix-the-login-bug.md', '2. b - implement.md'])
  assert.match(note(vault, 'tickets/app/2. b - implement.md'), /\nstatus: blocked\nboard_stage: todo\n[\s\S]*\ndepends_on: \[TB-1\]\n/)

  await assert.rejects(worker.request('ticket.move', { ticketId: b.id, stageId: 'progress' }), /blocked by TB-1\. Use Start anyway/)
  assert.equal(host.callsOf('workspace.create').length, 0)

  // A's outcome reaches B's agent.
  const call = await mcpClient(worker)
  await call('complete_ticket', { key: 'TB-1', summary: 'The 500 comes from the token refresh.' })
  assert.match((await call('get_ticket', { key: b.key })).text, /## Depends on\n- TB-1 Investigate \(note tickets\/no-project\/1\. w - investigate\.md\)\n  Outcome: The 500 comes from the token refresh\./)
  bb = await worker.request('ticket.move', { ticketId: b.id, stageId: 'progress', force: true })
  assert.ok(bb.comments.some((c) => /Started anyway while blocked by TB-1/.test(c.markdown)))
  const [{ prompt }] = host.callsOf('workspace.create') as { prompt: string }[]
  assert.match(prompt, /Depends on \(use what they produced[^\n]*\n- TB-1 Investigate — The 500 comes from the token refresh\./)

  // Done unblocks; deleting a dependency removes it from its dependents.
  const c = await worker.request('ticket.create', { boardId, title: 'Docs', stageId: 'todo' })
  await worker.request('ticket.update', { ticketId: c.id, patch: { dependsOn: ['TB-1'] } })
  assert.deepEqual(notes(vault, 'no-project'), ['1. w - investigate.md', '2. b - docs.md'])
  await worker.request('ticket.move', { ticketId: a.id, stageId: 'done' })
  assert.deepEqual(notes(vault, 'no-project'), ['1. x - investigate.md', '2. o - docs.md'])
  await worker.request('ticket.delete', { ticketId: a.id })
  const snap = await worker.request('board.get', { boardId })
  assert.deepEqual(snap.tickets.find((t) => t.id === c.id)!.dependsOn, [])
  assert.match(note(vault, 'tickets/no-project/2. o - docs.md'), /\ndepends_on: \[\]\n/)
  await worker.deactivate()
})

test('auto-start: when a ticket is done, its unblocked dependents in Todo start', async () => {
  const { host, worker, boardId } = await setup()
  await worker.request('board.update', { boardId, patch: { autoStart: true } })
  const a = await worker.request('ticket.create', { boardId, title: 'First', stageId: 'review' })
  const b = await worker.request('ticket.create', { boardId, title: 'Second', project: 'app', stageId: 'todo' })
  const later = await worker.request('ticket.create', { boardId, title: 'Not yet', project: 'app', stageId: 'backlog' })
  await worker.request('ticket.update', { ticketId: b.id, patch: { dependsOn: [a.key] } })
  await worker.request('ticket.update', { ticketId: later.id, patch: { dependsOn: [a.key] } })
  await worker.request('ticket.move', { ticketId: a.id, stageId: 'done' })
  const snap = await worker.request('board.get', { boardId })
  const sb = snap.tickets.find((t) => t.id === b.id)!
  assert.deepEqual([sb.stageId, sb.run?.state], ['progress', 'starting'])
  assert.ok(sb.comments.some((c) => /Started automatically: TB-1 is done/.test(c.markdown)))
  assert.equal(snap.tickets.find((t) => t.id === later.id)!.stageId, 'backlog') // only Todo waits to start
  assert.equal(host.callsOf('workspace.create').length, 1)
  await worker.deactivate()
})

test('pack tasks are gated by their depends_on, which stays read-only', async () => {
  const { worker, boardId, vault } = await setup()
  writePack(vault)
  const tickets = (await worker.request('board.get', { boardId })).tickets
  const second = tickets.find((t) => t.key === 'DEMO-2')!
  await assert.rejects(worker.request('ticket.move', { ticketId: second.id, stageId: 'progress' }), /DEMO-2 is blocked by DEMO-1/)
  await assert.rejects(worker.request('ticket.update', { ticketId: second.id, patch: { dependsOn: [] } }), /its depends_on is in its note/)
  await worker.deactivate()
})

/** Starts APP-1 (worktree ws-1) and has its agent report done, with the given approval mode. */
async function workDone(approval: 'hitl' | 'auto') {
  const ctx = await setup()
  const { worker, ticket } = ctx
  await worker.request('ticket.update', { ticketId: ticket.id, patch: { approval } })
  await worker.request('ticket.move', { ticketId: ticket.id, stageId: 'progress' })
  const call = await mcpClient(worker)
  const get = async () => (await worker.request('board.get', { boardId: ctx.boardId })).tickets.find((t) => t.id === ticket.id) as Ticket
  return { ...ctx, call, get }
}

test('hitl: the agent finishes into Review; a person approves or requests changes', async () => {
  const { host, worker, ticket, call, get, vault } = await workDone('hitl')
  assert.ok((await call('submit_review', { key: 'APP-1', verdict: 'approved', findings: 'x' })).error) // not a reviewer
  await call('complete_ticket', { key: 'APP-1', summary: 'Fixed.' })
  assert.equal((await get()).stageId, 'review')
  assert.equal(host.callsOf('agent.launch').length, 0) // no reviewer

  let t = await worker.request('ticket.requestChanges', { ticketId: ticket.id, markdown: 'Add a test for Safari.' })
  assert.deepEqual([t.stageId, t.review.verdict, t.run?.role, t.run?.workspaceId], ['progress', 'changes_requested', 'work', 'ws-1'])
  const [relaunch] = host.callsOf('agent.launch') as { workspaceId: string; prompt: string }[]
  assert.equal(relaunch.workspaceId, 'ws-1') // same worktree
  assert.match(relaunch.prompt, /Changes requested: Add a test for Safari\./)

  await call('complete_ticket', { key: 'APP-1', summary: 'Fixed, with a Safari test.' })
  t = await worker.request('ticket.approve', { ticketId: ticket.id })
  assert.deepEqual([t.stageId, t.review.verdict, t.review.approvedBy?.kind], ['done', 'approved', 'person'])
  assert.match(note(vault, (await get()).notePath!), /\napproval: hitl\nreview: approved by person\n/)
  await worker.deactivate()
})

test('auto: Claude Opus 5.5 reviews in the worktree; approved → Done', async () => {
  const { host, worker, call, get, vault } = await workDone('auto')
  assert.match((await call('complete_ticket', { key: 'APP-1', summary: "Fixed the user's redirect." })).text, /automated reviewer/)
  let t = await get()
  assert.deepEqual([t.stageId, t.run?.role, t.run?.agent, t.run?.terminalId, t.review.round], ['ai-review', 'review', 'claude', 'term-v', 1])
  // Started like any agent (Orca's Claude setup, status hooks), in the ticket's worktree...
  const [launch] = host.callsOf('agent.launch') as { workspaceId: string; agent: string; prompt: string }[]
  assert.deepEqual([launch.workspaceId, launch.agent], ['ws-1', 'claude'])
  assert.ok(launch.prompt.startsWith('You are the reviewer for ticket APP-1: Fix the login bug! (round 1 of 2)'), launch.prompt.slice(0, 90))
  assert.match(launch.prompt, /submit_review with key="APP-1"/)
  // ...and the launch hook gives that one launch the board's model and effort.
  const hooked = await worker.hooks.fire('agent.launch.before', { agent: 'claude', workspaceId: 'ws-1', workspaceKind: 'worktree', command: 'claude', env: {} })
  assert.deepEqual(hooked, { kind: 'continue', event: { agent: 'claude', workspaceId: 'ws-1', workspaceKind: 'worktree', command: "claude --model 'claude-opus-5-5' --effort 'medium'", env: {} } })
  const other = await worker.hooks.fire('agent.launch.before', { agent: 'claude', workspaceId: 'ws-1', workspaceKind: 'worktree', command: 'claude', env: {} })
  assert.deepEqual(other, { kind: 'continue', event: { agent: 'claude', workspaceId: 'ws-1', workspaceKind: 'worktree', command: 'claude', env: {} } }) // used once

  assert.ok((await call('complete_ticket', { key: 'APP-1', summary: 'x' })).error) // the reviewer can't complete
  await call('submit_review', { key: 'APP-1', verdict: 'approved', findings: 'Diff matches the objective; tests pass.' })
  t = await get()
  assert.deepEqual([t.stageId, t.review.verdict, t.review.approvedBy], ['done', 'approved', { kind: 'agent', agent: 'claude' }])
  assert.match(note(vault, t.notePath!), /\nreview: approved by claude \(round 1\)\n/)
  assert.ok(t.comments.some((c) => c.author.kind === 'agent' && /Review round 1: approved/.test(c.markdown)))
  await worker.deactivate()
})

test('auto: changes go back to the agent; after two rounds a person decides', async () => {
  const { host, worker, ticket, call, get } = await workDone('auto')
  await call('complete_ticket', { key: 'APP-1', summary: 'v1' })
  await call('submit_review', { key: 'APP-1', verdict: 'changes_requested', findings: 'Handle the expired token.' })
  let t = await get()
  assert.deepEqual([t.stageId, t.run?.role, t.run?.workspaceId, t.review.round], ['progress', 'work', 'ws-1', 1])
  assert.match((host.callsOf('agent.launch') as { prompt: string }[])[1].prompt, /Handle the expired token\./) // [0] was the reviewer

  await call('complete_ticket', { key: 'APP-1', summary: 'v2' })
  assert.equal((await get()).review.round, 2)
  await call('submit_review', { key: 'APP-1', verdict: 'changes_requested', findings: 'Still fails on refresh.' })
  t = await get()
  assert.deepEqual([t.stageId, t.review.verdict], ['review', 'changes_requested']) // a person decides
  assert.ok(t.comments.some((c) => /No approval after 2 review rounds/.test(c.markdown)))
  assert.equal((host.callsOf('agent.launch') as { prompt: string }[]).filter((c) => c.prompt.startsWith('You are the reviewer')).length, 2)
  const overview = await worker.request('overview.get')
  assert.deepEqual(overview.needsYou.map((n) => [n.key, n.reason]), [['APP-1', 'review']])
  await worker.request('ticket.approve', { ticketId: ticket.id })
  assert.equal((await get()).stageId, 'done')
  await worker.deactivate()
})

test('auto: a reviewer that stops without a verdict hands it to a person; Done by hand is recorded', async () => {
  const { worker, ticket, call, get } = await workDone('auto')
  await call('complete_ticket', { key: 'APP-1', summary: 'v1' })
  const status = (state: 'working' | 'done') => worker.emit('agent.status.changed', { workspaceId: 'ws-1', paneKey: 'r', terminalId: 'term-v', state, receivedAt: Date.now() })
  await status('working')
  await status('done')
  let t = await get()
  assert.equal(t.stageId, 'review')
  assert.ok(t.comments.some((c) => /stopped without a verdict/.test(c.markdown)))

  // Dragging an auto ticket to Done is a person's override, and recorded.
  await worker.request('ticket.move', { ticketId: ticket.id, stageId: 'done' })
  t = await get()
  assert.deepEqual([t.review.verdict, t.review.approvedBy?.kind], ['approved', 'person'])
  assert.ok(t.comments.some((c) => /skipping the automated review/.test(c.markdown)))
  await worker.deactivate()
})

test('dragging into AI Review starts the reviewer; reviewer settings are validated', async () => {
  const { host, worker, boardId, ticket } = await workDone('hitl')
  await worker.emit('agent.status.changed', { workspaceId: 'ws-1', paneKey: 'p1', terminalId: 'term-1', state: 'working', receivedAt: Date.now() })
  await worker.emit('agent.status.changed', { workspaceId: 'ws-1', paneKey: 'p1', terminalId: 'term-1', state: 'done', receivedAt: Date.now() })
  await worker.request('ticket.move', { ticketId: ticket.id, stageId: 'ai-review' })
  assert.ok((host.callsOf('agent.launch') as { prompt: string }[]).some((c) => c.prompt.startsWith('You are the reviewer')))

  const bad = (reviewer: object) => worker.request('board.update', { boardId, patch: { reviewer: reviewer as never } })
  await assert.rejects(bad({ agent: 'claude', model: 'claude-opus-5-5', effort: 'huge', maxRounds: 2 }), /effort must be one of/)
  await assert.rejects(bad({ agent: 'claude', model: 'claude-opus-5-5', effort: 'medium', maxRounds: 9 }), /maxRounds must be 1 to 5/)
  const snap = await worker.request('board.update', { boardId, patch: { defaultApproval: 'auto', reviewer: { agent: 'claude', model: 'claude-opus-5-5', effort: 'high', maxRounds: 3 } } })
  // Saving stages (settings) keeps the AI Review flag: no second AI Review column on the next load.
  await worker.request('board.update', { boardId, patch: { stages: snap.board.stages } })
  assert.deepEqual((await worker.request('board.get', { boardId })).board.stages.filter((x) => x.isAutoReview).map((x) => x.id), ['ai-review'])
  assert.deepEqual([snap.board.defaultApproval, snap.board.reviewer.effort, snap.board.reviewer.maxRounds], ['auto', 'high', 3])
  await worker.deactivate()
})

test('runtime state is one storage value per ticket, without the note text; untouched pack tasks are not stored', async () => {
  const { host, worker, boardId, ticket, vault } = await setup()
  writePack(vault)
  await worker.request('ticket.update', { ticketId: ticket.id, patch: { description: 'd'.repeat(5000) } })
  await worker.request('ticket.comment', { ticketId: ticket.id, markdown: 'hello' })
  const demo = (await worker.request('board.get', { boardId })).tickets.find((t) => t.key === 'DEMO-2')!
  await worker.request('ticket.update', { ticketId: demo.id, patch: { priority: 'high' } })

  const storage = host.data().storage
  const rt = Object.keys(storage).filter((k) => k.startsWith(`rt:${boardId}:`)).sort()
  assert.deepEqual(rt, [`rt:${boardId}:APP-1`, `rt:${boardId}:DEMO-2`]) // DEMO-1/3/5 untouched
  const app = storage[`rt:${boardId}:APP-1`] as Record<string, unknown>
  assert.equal(app.description, undefined) // the note has it
  assert.equal((app.comments as unknown[]).length, 1)
  assert.equal(storage[`tickets:${boardId}`], undefined) // no single big array

  // Runtime survives a reload from storage, merged with the note.
  const t = (await worker.request('board.get', { boardId })).tickets.find((x) => x.key === 'DEMO-2')!
  assert.deepEqual([t.priority, t.title], ['high', 'Second task'])
  await worker.deactivate()
})

test('an idle `done` in the first seconds after launch is not a finished reviewer (seen live)', async () => {
  const { worker, call, get } = await workDone('auto')
  await call('complete_ticket', { key: 'APP-1', summary: 'v1' })
  process.env.TICKET_BOARD_EARLY_DONE_MS = '30000'
  try {
    for (const state of ['working', 'done', 'working'] as const)
      await worker.emit('agent.status.changed', { workspaceId: 'ws-1', paneKey: 'r', terminalId: 'term-v', state, receivedAt: Date.now() })
  } finally {
    process.env.TICKET_BOARD_EARLY_DONE_MS = '0'
  }
  const t = await get()
  assert.deepEqual([t.stageId, t.run?.state], ['ai-review', 'working'])
  assert.ok(!t.comments.some((c) => /stopped without a verdict/.test(c.markdown)))
  await worker.deactivate()
})
