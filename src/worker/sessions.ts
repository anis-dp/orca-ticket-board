// One global board, opened in one click from the vault (the pointer file is hidden inside the
// vault's .git/, never in the working tree). Worktrees of the board's default project that no
// ticket owns show as "Untracked sessions".
import { mkdir, stat, writeFile } from 'node:fs/promises'
import { join, relative } from 'node:path'
import type { Board, RunState, Session, Ticket } from '../protocol'
import { fail, newId, placeInColumn, text } from './store'
import { AGENTS, isActive, startRun, vaultWorkspace, type Ctx } from './runs'
import { nextKey } from './vault'
import { listWorkspaces, sameWorkspace } from './repos'


async function projectOf(ctx: Ctx, projectId: string) {
  const { projects } = await ctx.orca.host.call('project.list', {})
  return projects.find((p) => p.id === projectId) ?? fail('That Orca project is gone', 'not_found')
}

export async function sessionsFor(ctx: Ctx, board: Board, tickets: Ticket[]): Promise<Session[]> {
  if (!board.projectId) return []
  try {
    const project = await projectOf(ctx, board.projectId)
    // A ticket owns its run's workspace and every repo worktree it made.
    const owned = tickets.flatMap((t) => [t.run?.workspaceId, ...t.repos.map((r) => r.workspaceId)]).filter(Boolean) as string[]
    return (await listWorkspaces(ctx))
      .filter((w) => w.kind === 'worktree' && w.projectId === board.projectId && w.path !== project.path)
      .filter((w) => !owned.some((id) => sameWorkspace(id, w.id)))
      .map((w) => ({ workspaceId: w.id, name: w.name, branch: w.branch, state: w.status?.state ?? null }))
  } catch (e) {
    ctx.orca.log(`sessions for ${board.id} failed: ${e}`)
    return []
  }
}

/** Opens the global board (the oldest board; created on first use) in the vault's workspace. */
export async function openBoard(ctx: Ctx): Promise<{ boardId: string }> {
  const board = (await ctx.store.boards())[0] ?? (await ctx.store.createBoard('Tickets', 'NP', AGENTS[0]))
  const workspaceId = await vaultWorkspace(ctx, board)
  // Hidden pointer file: inside the vault's .git/ when it is a Git repo, else a dot folder Obsidian ignores.
  const isGit = await stat(join(board.vaultPath, '.git')).then((s) => s.isDirectory(), () => false)
  const dir = join(board.vaultPath, isGit ? '.git' : '', isGit ? 'ticket-board' : '.ticket-board')
  const file = join(dir, 'global.board')
  await mkdir(dir, { recursive: true })
  await writeFile(file, JSON.stringify({ board: board.id }) + '\n')
  await ctx.orca.host.call('editor.open', { workspaceId, path: relative(board.vaultPath, file) })
  return { boardId: board.id }
}

const RUN_FROM: Record<NonNullable<Session['state']>, RunState> = { working: 'working', permission: 'blocked', done: 'done', active: 'done', inactive: 'done' }

export async function adoptSession(ctx: Ctx, input: { boardId: string; workspaceId: string; stageId: string }): Promise<Ticket> {
  const boardId = text(input.boardId, 'boardId', 40)
  const workspaceId = text(input.workspaceId, 'workspaceId', 300)
  const row = (await listWorkspaces(ctx)).find((w) => w.id === workspaceId) ?? fail('That session is gone', 'not_found')
  const agents = await ctx.orca.host.call('agents.list', { workspaceId }).catch(() => ({ agents: [] as { terminalId: string | null; agent: string | null }[] }))
  const agent = agents.agents.find((a) => a.terminalId)
  const project = row.projectId ? (await projectOf(ctx, row.projectId)).name : null
  const t = await ctx.store.editBoard(boardId, (board, tickets) => {
    if (!board.stages.some((s) => s.id === input.stageId)) fail(`No stage ${input.stageId}`)
    if (tickets.some((x) => x.run && sameWorkspace(x.run.workspaceId, workspaceId))) fail('That session already has a ticket', 'conflict')
    const now = Date.now()
    const ticket: Ticket = {
      id: newId('t_'), boardId, key: nextKey(board, tickets, project), project, notePath: null,
      repoMode: project ? 'manual' : 'none',
      pack: null,
      labels: [],
      approval: null,
      review: { round: 0, verdict: null, findings: null, approvedBy: null, approvedAt: null },
      dependsOn: [],
      repos: project ? [{ name: project, projectId: row.projectId ?? null, role: 'primary', workspaceId, path: row.path, branch: row.branch, links: [], addedBy: { kind: 'person' } }] : [],
      title: row.name, description: `Session \`${row.name}\`${row.branch ? ` on branch \`${row.branch}\`` : ''}.`,
      stageId: input.stageId, priority: 'none', agent: agent?.agent ?? null, position: 0, createdAt: now, updatedAt: now,
      run: { role: 'work', agent: agent?.agent ?? board.defaultAgent, workspaceId, terminalId: agent?.terminalId ?? null, state: RUN_FROM[row.status?.state ?? 'inactive'], startedAt: now, stateAt: now, endedAt: null },
      comments: [{ id: newId('c_'), author: { kind: 'system' }, markdown: `Linked to session \`${row.name}\`.`, at: now }],
      tasks: [], questions: [], summary: null
    }
    tickets.push(ticket)
    placeInColumn(tickets, ticket)
    return ticket
  })
  const stage = (await ctx.store.load(boardId)).board.stages.find((s) => s.id === t.stageId)
  return stage?.triggersAgent && !isActive(t.run) ? startRun(ctx, t.id) : t
}
