// Tickets as vault notes: `<vault>/tickets/<project>/<n>. <st> - <slug>.md` (the vault's AGENTS.schema.md,
// "Ticket"). The note holds the definition: frontmatter, body, and `## Outcome` once the agent finishes.
// Runtime state (run, thread, checklist, questions, position) stays in plugin storage, keyed by ticket key.
// Frontmatter edits are line-based: keys the board does not manage pass through exactly as written.
import { mkdir, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { basename, dirname, join } from 'node:path'
import type { Board, Priority, RepoMode, Ticket, TicketRepo } from '../protocol'

export const TICKETS_DIR = 'tickets'
export const NO_PROJECT = 'no-project'
const INDEX_NOTE = '0. tickets - index.md'
const NOTE_FILE = /^(\d+)\. ([a-z]{1,3}) - (.+)\.md$/
const PRIORITIES: Priority[] = ['none', 'low', 'medium', 'high', 'urgent']
const REPO_MODES: RepoMode[] = ['none', 'default', 'manual']

/** Tests set TICKET_BOARD_VAULT to a temp dir; Orca's worker env never has it. */
export const defaultVaultPath = () => process.env.TICKET_BOARD_VAULT || join(homedir(), 'Documents', 'brain')

/** Folder name for an Orca project; `no-project/` for tickets without a repo. */
export const folderOf = (project: string | null) => (project ? project.replace(/[\\/:*?"<>|]+/g, '-') : NO_PROJECT)

export function prefixFrom(name: string, taken: Set<string>): string {
  const base = (name.replace(/[^A-Za-z0-9]/g, '').replace(/^[0-9]+/, '').toUpperCase() || 'TB').slice(0, 4)
  let p = base
  for (let i = 2; taken.has(p); i++) p = `${base}${i}`
  return p
}

/** Key prefix of a project folder: the board's own prefix for no-project, else one per project (DM, APP …). */
export function prefixFor(board: Board, folder: string): string {
  if (folder === NO_PROJECT) return board.keyPrefix
  return (board.prefixes[folder] ??= prefixFrom(folder, new Set([board.keyPrefix, ...Object.values(board.prefixes)])))
}

const keyNumber = (key: string) => Number(/-(\d+)$/.exec(key)?.[1] ?? 0)

/** Next key in the ticket's project folder: <prefix>-<max n + 1>. The note's file number is the same n. */
export function nextKey(board: Board, tickets: Ticket[], project: string | null): string {
  const folder = folderOf(project)
  const n = Math.max(0, ...tickets.filter((t) => folderOf(t.project) === folder).map((t) => keyNumber(t.key)))
  return `${prefixFor(board, folder)}-${n + 1}`
}

/** Vault status and file letter for a stage (AGENTS.md "Status letters", work-task column). */
export function statusOf(board: Board, stageId: string): { status: string; letter: string } {
  const stage = board.stages.find((s) => s.id === stageId)
  if (stage?.isDone) return { status: 'done', letter: 'x' }
  if (stage?.triggersAgent || stage?.isReview) return { status: 'in_progress', letter: 'w' }
  return { status: 'open', letter: 'o' }
}

function stageFrom(board: Board, boardStage: string, status: string): string {
  if (board.stages.some((s) => s.id === boardStage)) return boardStage
  const by = (f: (s: Board['stages'][number]) => boolean | undefined) => board.stages.find(f)?.id
  if (status === 'done') return by((s) => s.isDone) ?? board.stages[0].id
  if (status === 'in_progress') return by((s) => s.triggersAgent) ?? board.stages[0].id
  return by((s) => s.id === 'todo') ?? board.stages[0].id
}

// ── frontmatter, line-based ─────────────────────────────────────────────────────────────────

type Block = { key: string | null; lines: string[] }

function splitNote(text: string): { blocks: Block[]; body: string } {
  const m = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?/.exec(text)
  if (!m) return { blocks: [], body: text }
  const blocks: Block[] = []
  for (const line of m[1].split(/\r?\n/)) {
    const key = /^([A-Za-z_][\w-]*):/.exec(line)?.[1]
    if (key) blocks.push({ key, lines: [line] })
    else if (blocks.length && /^(\s|-)/.test(line)) blocks[blocks.length - 1].lines.push(line)
    else blocks.push({ key: null, lines: [line] })
  }
  return { blocks, body: text.slice(m[0].length) }
}

function unquote(s: string): string {
  s = s.trim()
  if (/^".*"$/.test(s)) {
    try {
      return JSON.parse(s)
    } catch {
      return s.slice(1, -1)
    }
  }
  if (/^'.*'$/.test(s)) return s.slice(1, -1).replace(/''/g, "'")
  return s
}

function valueOf(blocks: Block[], key: string): string | string[] | null {
  const b = blocks.find((x) => x.key === key)
  if (!b) return null
  const rest = b.lines[0].slice(key.length + 1).trim()
  if (rest.startsWith('[')) return rest.replace(/^\[|\]$/g, '').split(',').map(unquote).filter(Boolean)
  if (!rest && b.lines.length > 1) return b.lines.slice(1).map((l) => /^\s*-\s+(.*)$/.exec(l)?.[1]).filter((x): x is string => !!x).map(unquote)
  return unquote(rest.replace(/\s+#.*$/, ''))
}
const str = (v: string | string[] | null) => (typeof v === 'string' ? v : '')
const list = (v: string | string[] | null) => (Array.isArray(v) ? v : v ? [v] : [])

const PLAIN = /^[A-Za-z0-9_./(][\w ./()@+,·-]*$/
const q = (s: string) => (PLAIN.test(s) && !/^(true|false|null|yes|no|on|off)$/i.test(s) ? s : JSON.stringify(s))
const scalar = (key: string, v: string): Block => ({ key, lines: [v ? `${key}: ${q(v)}` : `${key}:`] })
const flow = (key: string, v: string[]): Block => ({ key, lines: [`${key}: [${v.map(q).join(', ')}]`] })
const blockList = (key: string, v: string[]): Block => ({ key, lines: v.length ? [`${key}:`, ...v.map((x) => `  - ${q(x)}`)] : [`${key}: []`] })
/** One JSON object per item: valid YAML flow mappings, and no YAML parser needed to read them back. */
const jsonList = (key: string, v: object[]): Block => ({ key, lines: v.length ? [`${key}:`, ...v.map((x) => `  - ${JSON.stringify(x)}`)] : [`${key}: []`] })

/** Fixed key order, so a note's repos lines only change when a value does. */
const repoLine = (r: TicketRepo) => ({
  name: r.name,
  role: r.role,
  projectId: r.projectId,
  workspaceId: r.workspaceId,
  path: r.path,
  branch: r.branch,
  ...(r.reason ? { reason: r.reason } : {}),
  addedBy: r.addedBy,
  links: r.links
})

function reposOf(v: string | string[] | null): TicketRepo[] {
  const out: TicketRepo[] = []
  for (const item of list(v)) {
    try {
      const r = JSON.parse(item)
      if (r && typeof r.name === 'string')
        out.push({ projectId: null, workspaceId: null, path: null, branch: null, links: [], addedBy: { kind: 'person' }, ...r, role: r.role === 'primary' ? 'primary' : 'linked' })
    } catch {
      // a hand-written entry that is not JSON: ignored, and dropped on the next board write
    }
  }
  return out
}

function setBlock(blocks: Block[], b: Block, after?: string): void {
  const i = blocks.findIndex((x) => x.key === b.key)
  if (i >= 0) return void (blocks[i] = b)
  const at = after ? blocks.findIndex((x) => x.key === after) : -1
  blocks.splice(at >= 0 ? at + 1 : blocks.length, 0, b)
}

// ── body ───────────────────────────────────────────────────────────────────────────────────

const OUTCOME = /^## Outcome[ \t]*$/m

function parseBody(body: string): { description: string; summary: string | null } {
  let text = body.replace(/^\s*\n/, '').replace(/^# .*\r?\n?/, '')
  let summary: string | null = null
  const m = OUTCOME.exec(text)
  if (m) {
    const after = text.slice(m.index + m[0].length)
    const next = /^## /m.exec(after)
    summary = (next ? after.slice(0, next.index) : after).trim() || null
    text = text.slice(0, m.index) + (next ? after.slice(next.index) : '')
  }
  return { description: text.trim(), summary }
}

const renderBody = (t: Ticket) =>
  `\n# ${t.title}\n\n${t.description.trim()}\n` + (t.summary ? `\n## Outcome\n\n${t.summary.trim()}\n` : '')

const renderNote = (blocks: Block[], body: string) => `---\n${blocks.flatMap((b) => b.lines).join('\n')}\n---\n${body}`

const today = () => new Date().toISOString().slice(0, 10)
const slugify = (s: string) => s.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 60).replace(/-$/, '') || 'ticket'

// ── read ───────────────────────────────────────────────────────────────────────────────────

/** What a note defines. Merged over the runtime ticket by key (store.ts). */
export type NoteDef = Pick<Ticket, 'key' | 'title' | 'description' | 'stageId' | 'priority' | 'agent' | 'project' | 'repoMode' | 'repos' | 'summary' | 'notePath'> & {
  createdAt: number
}

const exists = (p: string) => stat(p).then(() => true, () => false)

export async function readNotes(board: Board): Promise<NoteDef[]> {
  const root = join(board.vaultPath, TICKETS_DIR)
  const folders = await readdir(root, { withFileTypes: true }).catch(() => [])
  const out: NoteDef[] = []
  for (const dir of folders) {
    if (!dir.isDirectory() || dir.name.startsWith('.')) continue
    for (const file of await readdir(join(root, dir.name)).catch(() => [] as string[])) {
      const m = NOTE_FILE.exec(file)
      if (!m || m[1] === '0') continue
      const notePath = join(TICKETS_DIR, dir.name, file)
      const abs = join(board.vaultPath, notePath)
      const [text, info] = await Promise.all([readFile(abs, 'utf8'), stat(abs)])
      const { blocks, body } = splitNote(text)
      const project = str(valueOf(blocks, 'project')) || (dir.name === NO_PROJECT ? null : dir.name)
      const key = str(valueOf(blocks, 'key')).toUpperCase() || `${prefixFor(board, dir.name)}-${m[1]}`
      // A note made by hand (or before this board knew the folder) teaches the folder's prefix.
      if (dir.name !== NO_PROJECT && !board.prefixes[dir.name]) board.prefixes[dir.name] = key.replace(/-\d+$/, '')
      const priority = str(valueOf(blocks, 'priority')) as Priority
      const repoMode = str(valueOf(blocks, 'repo_mode')) as RepoMode
      out.push({
        key,
        notePath,
        title: str(valueOf(blocks, 'title')) || /^# (.*)$/m.exec(body)?.[1] || m[3],
        ...parseBody(body),
        stageId: stageFrom(board, str(valueOf(blocks, 'board_stage')), str(valueOf(blocks, 'status'))),
        priority: PRIORITIES.includes(priority) ? priority : 'none',
        agent: str(valueOf(blocks, 'agent')) || null,
        project,
        repoMode: REPO_MODES.includes(repoMode) ? repoMode : project ? 'manual' : 'none',
        repos: reposOf(valueOf(blocks, 'repos')),
        createdAt: info.birthtimeMs || info.mtimeMs
      })
    }
  }
  return out
}

// ── write ──────────────────────────────────────────────────────────────────────────────────

/** Writes the ticket's note when its content changed: creates, updates, and renames on a status-letter change. */
export async function writeNote(board: Board, t: Ticket): Promise<void> {
  const folder = folderOf(t.project)
  const { status, letter } = statusOf(board, t.stageId)
  const oldAbs = t.notePath ? join(board.vaultPath, t.notePath) : null
  const current = oldAbs ? await readFile(oldAbs, 'utf8').catch(() => null) : null
  const oldFile = t.notePath ? basename(t.notePath) : null
  const slug = (oldFile && NOTE_FILE.exec(oldFile)?.[3]) || slugify(t.title)
  const notePath = join(TICKETS_DIR, folder, `${keyNumber(t.key)}. ${letter} - ${slug}.md`)

  const { blocks } = current === null ? { blocks: newBlocks(t, folder, letter, slug) } : splitNote(current)
  setBlock(blocks, scalar('title', t.title))
  setBlock(blocks, scalar('key', t.key), 'task_role')
  setBlock(blocks, scalar('status', status), 'key')
  setBlock(blocks, scalar('board_stage', t.stageId), 'status')
  setBlock(blocks, scalar('priority', t.priority), 'board_stage')
  setBlock(blocks, scalar('agent', t.agent ?? ''), 'priority')
  setBlock(blocks, scalar('repo_mode', t.repoMode), 'depends_on')
  if (t.project) setBlock(blocks, scalar('project', t.project), 'repo_mode')
  else if (blocks.some((b) => b.key === 'project')) blocks.splice(blocks.findIndex((b) => b.key === 'project'), 1)
  setBlock(blocks, jsonList('repos', t.repos.map(repoLine)), t.project ? 'project' : 'repo_mode')
  if (t.notePath && t.notePath !== notePath && oldFile) {
    // Renamed (status letter): keep the old stem resolvable, as the vault rules ask.
    const alias = `${oldFile.replace(/\.md$/, '')} · tickets/${folder}`
    const aliases = list(valueOf(blocks, 'aliases'))
    if (!aliases.includes(alias)) setBlock(blocks, blockList('aliases', [...aliases, alias]))
  }
  const body = renderBody(t)
  if (current !== null && notePath === t.notePath && renderNote(blocks, body) === current) return
  setBlock(blocks, scalar('updated', today()))
  const abs = join(board.vaultPath, notePath)
  await mkdir(dirname(abs), { recursive: true })
  await writeFile(abs, renderNote(blocks, body))
  if (oldAbs && t.notePath !== notePath && (await exists(oldAbs))) await rm(oldAbs)
  t.notePath = notePath
}

function newBlocks(t: Ticket, folder: string, letter: string, slug: string): Block[] {
  return [
    scalar('title', t.title),
    scalar('kind', 'task'),
    scalar('task_role', 'ticket'),
    scalar('key', t.key),
    scalar('status', ''),
    scalar('board_stage', ''),
    scalar('priority', t.priority),
    flow('labels', []),
    flow('depends_on', []),
    scalar('repo_mode', t.repoMode),
    ...(t.project ? [scalar('project', t.project)] : []),
    jsonList('repos', t.repos.map(repoLine)),
    scalar('approval', 'hitl'),
    scalar('agent', t.agent ?? ''),
    scalar('updated', today()),
    blockList('sources', []),
    blockList('tags', ['kind/task', 'task/ticket']),
    blockList('aliases', [`${keyNumber(t.key)}. ${letter} - ${slug} · tickets/${folder}`])
  ]
}

export async function deleteNote(board: Board, t: Ticket): Promise<void> {
  if (t.notePath) await rm(join(board.vaultPath, t.notePath), { force: true })
}

/** Regenerates `tickets/0. tickets - index.md` when its table changed. */
export async function writeIndex(board: Board, tickets: Ticket[]): Promise<void> {
  const stageName = (id: string) => board.stages.find((s) => s.id === id)?.name ?? id
  const folders = [...new Set(tickets.map((t) => folderOf(t.project)))].sort((a, b) => (a === NO_PROJECT ? 1 : b === NO_PROJECT ? -1 : a.localeCompare(b)))
  const sections = folders.map((f) => {
    const rows = tickets
      .filter((t) => folderOf(t.project) === f && t.notePath)
      .sort((a, b) => keyNumber(a.key) - keyNumber(b.key))
      .map((t) => `| ${t.key} | [[${basename(t.notePath!, '.md')}]] | ${stageName(t.stageId)} | ${statusOf(board, t.stageId).status} |`)
    return [`## ${f}`, '', '| Key | Ticket | Stage | Status |', '| --- | --- | --- | --- |', ...rows].join('\n')
  })
  const body = `\n# Tickets — index\n\nGenerated by the Ticket Board plugin; do not edit by hand.\n\n${sections.join('\n\n') || '_No tickets yet._'}\n`
  const abs = join(board.vaultPath, TICKETS_DIR, INDEX_NOTE)
  const current = await readFile(abs, 'utf8').catch(() => null)
  if (current !== null && splitNote(current).body === body) return
  const blocks = [scalar('title', 'Tickets — index'), scalar('kind', 'index'), scalar('updated', today()), blockList('tags', ['kind/index', 'task/ticket'])]
  await mkdir(dirname(abs), { recursive: true })
  await writeFile(abs, renderNote(blocks, body))
}
