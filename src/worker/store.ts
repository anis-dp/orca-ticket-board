// Boards in orca.storage (`board:<id>`); tickets are vault notes (definition, src/worker/vault.ts)
// merged by key with runtime state in orca.storage (`tickets:<boardId>` → Ticket[]).
// Every write goes through one promise chain, so UI requests, MCP calls and agent events never
// interleave a read-modify-write and lose an update.
import type { JsonValue } from 'orca/worker'
import type { Board, Stage, Ticket } from '../protocol'
import { defaultVaultPath, deleteNote, readNotes, readPacks, statusOf, writeIndex, writeNote, type NoteDef } from './vault'
import { blockedBy } from './deps'

type Storage = {
  get(key: string): Promise<JsonValue | null>
  set(key: string, value: JsonValue): Promise<void>
  delete(key: string): Promise<void>
  keys(): Promise<string[]>
}

export type Store = ReturnType<typeof createStore>

/** A failure the person (or agent) can read. `code` reaches the panel as the host error code. */
export function fail(message: string, code = 'invalid_params'): never {
  throw Object.assign(new Error(message), { code })
}

/** A required (or optional) string, trimmed and capped. */
export function text(value: unknown, name: string, max: number, optional = false): string {
  if (value === undefined || value === null || value === '') {
    if (optional) return ''
    fail(`${name} is required`)
  }
  if (typeof value !== 'string') fail(`${name} must be a string`)
  const s = value.trim()
  if (!s && !optional) fail(`${name} is required`)
  if (s.length > max) fail(`${name} is longer than ${max} characters`)
  return s
}

export const newId = (prefix: string) => prefix + crypto.randomUUID().replace(/-/g, '').slice(0, 12)

export const defaultStages = (): Stage[] => [
  { id: 'backlog', name: 'Backlog' },
  { id: 'todo', name: 'Todo' },
  { id: 'progress', name: 'In Progress', triggersAgent: true },
  { id: 'review', name: 'Review', isReview: true },
  { id: 'done', name: 'Done', isDone: true }
]

/** Put `ticket` at `position` in its column (end when omitted) and renumber the column. */
export function placeInColumn(tickets: Ticket[], ticket: Ticket, position?: number): void {
  const column = tickets
    .filter((t) => t.stageId === ticket.stageId && t.id !== ticket.id)
    .sort((a, b) => a.position - b.position)
  const at = position === undefined ? column.length : Math.max(0, Math.min(column.length, Math.floor(position)))
  column.splice(at, 0, ticket)
  column.forEach((t, i) => (t.position = i))
}

export function createStore(storage: Storage, onChange: (boardId: string, ticket?: Ticket) => void) {
  let queue: Promise<unknown> = Promise.resolve()
  const serial = <T>(fn: () => Promise<T>): Promise<T> => {
    const run = queue.then(fn)
    queue = run.catch(() => {})
    return run
  }

  const board = async (id: string) => {
    const b = (await storage.get(`board:${id}`)) as unknown as Board | null
    // Boards saved before tickets moved to the vault.
    if (b) {
      b.vaultPath ??= defaultVaultPath()
      b.prefixes ??= {}
      b.showPacks ??= true
      b.labels ??= []
      b.autoStart ??= false
    }
    return b
  }
  const runtime = async (id: string) => ((await storage.get(`tickets:${id}`)) ?? []) as unknown as Ticket[]
  // JSON round trip drops undefined fields, which storage would refuse.
  const save = (key: string, value: unknown) => storage.set(key, JSON.parse(JSON.stringify(value)))

  /** The board's tickets: one per vault note, its runtime state found by key. Runtime without a note is dropped. */
  async function tickets(b: Board): Promise<Ticket[]> {
    const byKey = new Map((await runtime(b.id)).map((t) => [t.key, t]))
    const fresh: Ticket[] = []
    const notes = [...(await readNotes(b)), ...(await readPacks(b))]
    const out = notes.map((n: NoteDef) => {
      const { createdAt, ...def } = n
      const known = byKey.get(n.key)
      // A pack task's note only says in_progress: keep the board's own stage (In Progress vs Review) while they agree.
      if (n.pack && known && statusOf(b, known.stageId).status === statusOf(b, n.stageId).status) def.stageId = known.stageId
      const t: Ticket = known
        ? { ...known, ...def }
        : // A stable id from the key: a note read twice before anything is saved is still one ticket.
          { id: `t_${n.key.toLowerCase().replace(/[^a-z0-9]+/g, '_')}`, boardId: b.id, position: 0, createdAt, updatedAt: createdAt, priority: 'none', agent: null, repos: [], labels: [], run: null, comments: [], tasks: [], questions: [], ...def }
      if (!known) fresh.push(t)
      return t
    })
    for (const t of fresh) placeInColumn(out, t) // notes made outside the board go to the end of their column
    return out
  }

  /** Writes changed notes (create/update/rename), removes notes of deleted tickets, then the index and storage. */
  async function persist(b: Board, ts: Ticket[], before: Ticket[]) {
    const blocked = (t: Ticket) => blockedBy(b, ts, t).length > 0
    for (const t of ts) await writeNote(b, t, blocked(t))
    for (const t of before) if (!ts.some((x) => x.id === t.id)) await deleteNote(b, t)
    await writeIndex(b, ts, blocked)
    await save(`board:${b.id}`, b)
    await save(`tickets:${b.id}`, ts)
  }

  async function boards(): Promise<Board[]> {
    const ids = (await storage.keys()).filter((k) => k.startsWith('board:')).map((k) => k.slice(6))
    const all = await Promise.all(ids.map(board))
    return all.filter((b): b is Board => !!b).sort((a, b) => a.createdAt - b.createdAt)
  }

  async function all(): Promise<{ board: Board; tickets: Ticket[] }[]> {
    return Promise.all((await boards()).map(async (b) => ({ board: b, tickets: await tickets(b) })))
  }

  async function load(boardId: string) {
    const b = await board(boardId)
    if (!b) fail(`No board ${boardId}`, 'not_found')
    return { board: b, tickets: await tickets(b) }
  }

  /** Serialized edit of one board and its tickets: `fn` mutates them in place; both are saved. */
  function editBoard<T>(boardId: string, fn: (board: Board, tickets: Ticket[]) => T | Promise<T>): Promise<T> {
    return serial(async () => {
      const { board: b, tickets: ts } = await load(boardId)
      const before = [...ts]
      const result = await fn(b, ts)
      await persist(b, ts, before)
      onChange(b.id)
      return result
    })
  }

  /** Serialized edit of the first ticket `match` finds, on any board. */
  function editTicket<T>(
    match: (t: Ticket) => boolean,
    fn: (ticket: Ticket, board: Board, tickets: Ticket[]) => T | Promise<T>,
    notFound = 'No such ticket'
  ): Promise<T> {
    return serial(async () => {
      for (const { board: b, tickets: ts } of await all()) {
        const t = ts.find(match)
        if (!t) continue
        const before = [...ts]
        const result = await fn(t, b, ts)
        t.updatedAt = Date.now()
        await persist(b, ts, before)
        onChange(b.id, ts.includes(t) ? t : undefined)
        return result
      }
      fail(notFound, 'not_found')
    })
  }

  function createBoard(name: string, keyPrefix: string, defaultAgent: string): Promise<Board> {
    return serial(async () => {
      if ((await boards()).some((b) => b.keyPrefix === keyPrefix)) fail(`Another board already uses the key prefix ${keyPrefix}`, 'conflict')
      const b: Board = {
        id: newId('b_'),
        name,
        keyPrefix,
        nextNumber: 1,
        projectId: null,
        vaultPath: defaultVaultPath(),
        prefixes: {},
        showPacks: true,
        labels: [],
        autoStart: false,
        defaultAgent,
        stages: defaultStages(),
        createdAt: Date.now()
      }
      await save(`board:${b.id}`, b)
      await save(`tickets:${b.id}`, [])
      onChange(b.id)
      return b
    })
  }

  return { boards, all, load, editBoard, editTicket, createBoard }
}
