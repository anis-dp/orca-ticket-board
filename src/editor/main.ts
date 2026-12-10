// The board editor for *.board files. The file only points at a board ({"board":"b_…"}); the
// board itself lives in the worker, reached through orca.plugin.request (see src/protocol.ts).
import { LABEL_COLORS, type AgentKind, type ApprovalMode, type Board, type BoardFile, type BoardLabel, type BoardSnapshot, type LabelColor, type Priority, type Question, type RepoLinkKind, type RunState, type Stage, type Ticket } from '../protocol'
import { renderMarkdown } from './markdown'

// ── tiny DOM helpers (text children are text nodes: never parsed as HTML) ──────────────────

type Child = Node | string | number | null | undefined | false
type Props = Record<string, unknown>
function h<K extends keyof HTMLElementTagNameMap>(tag: K, props: Props = {}, ...kids: Child[]): HTMLElementTagNameMap[K] {
  const el = document.createElement(tag)
  for (const [k, v] of Object.entries(props)) {
    if (v == null || v === false) continue
    if (k.startsWith('on') && typeof v === 'function') el.addEventListener(k.slice(2), v as EventListener)
    else if (k === 'class') el.className = String(v)
    else if (k === 'value' || k === 'checked' || k === 'disabled' || k === 'selected') (el as any)[k] = v
    else el.setAttribute(k, v === true ? '' : String(v))
  }
  for (const kid of kids) if (kid != null && kid !== false) el.append(typeof kid === 'object' ? kid : String(kid))
  return el
}
/** Markdown → element. renderMarkdown escapes everything first; this is the only innerHTML. */
function md(src: string, cls = 'md'): HTMLElement {
  const el = h('div', { class: cls })
  el.innerHTML = renderMarkdown(src)
  return el
}
const PRIORITIES: Priority[] = ['none', 'low', 'medium', 'high', 'urgent']
const PRIORITY_LABEL: Record<Priority, string> = { none: 'No priority', low: 'Low', medium: 'Medium', high: 'High', urgent: 'Urgent' }
const RUN_LABEL: Record<RunState, string> = {
  starting: 'Starting…',
  working: 'Working',
  blocked: 'Needs you (blocked)',
  waiting: 'Needs you (waiting)',
  done: 'Done',
  error: 'Error'
}
function ago(ts: number): string {
  const s = Math.max(0, (Date.now() - ts) / 1000)
  if (s < 60) return 'just now'
  if (s < 3600) return `${Math.floor(s / 60)}m ago`
  if (s < 86400) return `${Math.floor(s / 3600)}h ago`
  return new Date(ts).toLocaleDateString(orca.locale)
}
function select(label: string, value: string, options: [string, string][], onchange: (v: string) => void, disabled = false) {
  return h(
    'label',
    { class: 'field' },
    h('span', {}, label),
    h('select', { disabled, onchange: (e: Event) => onchange((e.target as HTMLSelectElement).value) }, ...options.map(([v, l]) => h('option', { value: v, selected: v === value }, l)))
  )
}
const cmdEnter = (e: KeyboardEvent) => e.key === 'Enter' && (e.metaKey || e.ctrlKey)

// ── toasts ────────────────────────────────────────────────────────────────────────────────

function toast(message: string, kind: 'error' | 'info' = 'error') {
  const el = h('div', { class: `toast ${kind}` }, h('span', {}, message), h('button', { class: 'icon', 'aria-label': 'Dismiss', onclick: () => el.remove() }, '×'))
  document.getElementById('toasts')!.append(el)
  if (kind === 'info') setTimeout(() => el.remove(), 4000)
}
function errorText(e: unknown): string {
  const err = e as { code?: string; message?: string }
  return err?.code ? `${err.code}: ${err.message ?? ''}` : String(err?.message ?? e)
}

/** Every worker request goes through here: failures always reach a toast, then rethrow. */
let busy = 0
async function req<K extends Parameters<typeof orca.plugin.request>[0]>(name: K, ...args: any[]): Promise<any> {
  busy++
  try {
    return await (orca.plugin.request as any)(name, ...args)
  } catch (e) {
    toast(`${name} failed. ${errorText(e)}`)
    throw e
  } finally {
    busy--
  }
}

// ── state ───────────────────────────────────────────────────────────────────────────────

const app = document.getElementById('app')!
let snap: BoardSnapshot | null = null
let lastJson = ''
let openId: string | null = null
let dragId: string | null = null
const drafts = new Map<string, string>() // composer + question text, by ticket/question id

const doc = await orca.document!.session<BoardFile>({
  decode: (c) => {
    try {
      const v = JSON.parse(c.kind === 'text' ? c.text : '')
      return { board: typeof v?.board === 'string' && v.board ? v.board : null }
    } catch {
      return { board: null }
    }
  },
  encode: (v) => ({ kind: 'text', text: JSON.stringify(v) + '\n' })
})
doc.onReplace(() => void load())

const byStage = (stageId: string) => snap!.tickets.filter((t) => t.stageId === stageId).sort((a, b) => a.position - b.position)

// ── filters (per viewer, per board, in localStorage) ──────────────────────────────────────
const ALL = ''
const NONE = '\u0000none'
type Filters = { project: string; label: string; initiative: string; approval: string }
let filters: Filters = { project: ALL, label: ALL, initiative: ALL, approval: ALL }
const approvalOf = (t: Ticket): ApprovalMode => t.approval ?? snap!.board.defaultApproval
const filterKey = () => `ticket-board.filters.${snap?.board.id}`
function loadFilters() {
  try {
    filters = { ...filters, ...JSON.parse(localStorage.getItem(filterKey()) ?? '{}') }
  } catch {
    // private window or blocked storage: filters just don't persist
  }
}
function saveFilters() {
  try {
    localStorage.setItem(filterKey(), JSON.stringify(filters))
  } catch {
    // see loadFilters
  }
}
const projectsOf = (t: Ticket) => [...new Set([t.project, ...t.repos.map((r) => r.name)].filter((x): x is string => !!x))]
function visible(t: Ticket): boolean {
  const { project, label, initiative } = filters
  const ps = projectsOf(t)
  if (project && !(project === NONE ? ps.length === 0 : ps.includes(project))) return false
  if (label && !(label === NONE ? t.labels.length === 0 : t.labels.includes(label))) return false
  if (initiative && !(initiative === NONE ? !t.pack : t.pack?.initiative === initiative)) return false
  if (filters.approval && approvalOf(t) !== filters.approval) return false
  return true
}
const shown = (stageId: string) => byStage(stageId).filter(visible)
const filtering = () => !!(filters.project || filters.label || filters.initiative || filters.approval)

/** Dependencies not Done yet (same rule as the worker's deps.ts). */
function waitingOn(t: Ticket): string[] {
  const done = new Set(snap!.board.stages.filter((s) => s.isDone).map((s) => s.id))
  return t.dependsOn.filter((k) => {
    const d = snap!.tickets.find((x) => x.key === k)
    return !!d && !done.has(d.stageId)
  })
}

const labelColor = (name: string): LabelColor => snap?.board.labels.find((l) => l.name === name)?.color ?? 'gray'
const labelChip = (name: string) => h('span', { class: `label lbl-${labelColor(name)}` }, name)
const agentOf = (t: Ticket): AgentKind => t.agent ?? snap!.board.defaultAgent
const needsYou = (t: Ticket) => t.run?.state === 'blocked' || t.run?.state === 'waiting' || t.questions.some((q) => q.status === 'open')

function setSnap(next: BoardSnapshot, force = false) {
  const json = JSON.stringify(next)
  if (!force && json === lastJson) return
  lastJson = json
  snap = next
  renderBoard()
  if (openId) renderDrawer()
}
function patchTicket(t: Ticket) {
  if (!snap) return
  setSnap({ ...snap, tickets: snap.tickets.map((x) => (x.id === t.id ? t : x)) })
}

async function load() {
  const id = doc.value.board
  if (!id) return renderCreate()
  try {
    const next = await orca.plugin.request('board.get', { boardId: id })
    if (snap?.board.id !== next.board.id) {
      snap = next
      loadFilters()
    }
    setSnap(next, true)
  } catch (e) {
    renderCreate(`This file points at board ${id}, which is not on this machine (${errorText(e)}). Boards are stored per machine in v1.`)
  }
}

// ── live updates: worker posts (if editors get them) + a 3 s poll while visible ────────────

let refetchTimer: ReturnType<typeof setTimeout> | undefined
function refetchSoon() {
  clearTimeout(refetchTimer)
  refetchTimer = setTimeout(async () => {
    if (!snap || busy || dragId) return
    try {
      setSnap(await orca.plugin.request('board.get', { boardId: snap.board.id }))
    } catch {
      /* the poll stays quiet; user actions report their own errors */
    }
  }, 80)
}
orca.plugin.on('board.changed', ({ boardId, ticket }) => {
  if (!snap || boardId !== snap.board.id) return
  if (ticket && !busy) patchTicket(ticket)
  refetchSoon()
})
setInterval(() => document.visibilityState === 'visible' && refetchSoon(), 3000)
document.addEventListener('visibilitychange', () => document.visibilityState === 'visible' && refetchSoon())

// ── create board (empty / unknown file) ──────────────────────────────────────────────────

function suggestPrefix(name: string): string {
  const words = name.toUpperCase().match(/[A-Z0-9]+/g) ?? []
  const p = words.length > 1 ? words.map((w) => w[0]).join('') : (words[0] ?? '').slice(0, 3)
  return p.replace(/^[0-9]+/, '').slice(0, 5)
}
function renderCreate(note?: string) {
  snap = null
  lastJson = ''
  closeDrawer()
  let prefixTouched = false
  const name = h('input', { id: 'b-name', required: true, maxlength: 80, placeholder: 'Payments team', autocomplete: 'off' })
  const prefix = h('input', { id: 'b-prefix', required: true, maxlength: 6, pattern: '[A-Za-z][A-Za-z0-9]{0,5}', placeholder: 'PAY', autocomplete: 'off' })
  name.addEventListener('input', () => !prefixTouched && (prefix.value = suggestPrefix(name.value)))
  prefix.addEventListener('input', () => (prefixTouched = true))
  const submit = h('button', { class: 'primary', type: 'submit', disabled: doc.readOnly }, 'Create board')
  const form = h(
    'form',
    {
      class: 'create-board',
      onsubmit: async (e: Event) => {
        e.preventDefault()
        submit.disabled = true
        try {
          const s: BoardSnapshot = await req('board.create', { name: name.value.trim(), keyPrefix: prefix.value.trim().toUpperCase() })
          doc.change({ board: s.board.id })
          setSnap(s, true)
          toast('Board created. Save the file to keep it linked.', 'info')
        } catch {
          submit.disabled = false
        }
      }
    },
    h('h1', {}, 'New ticket board'),
    note ? h('p', { class: 'note warn' }, note) : h('p', { class: 'muted' }, 'Tickets live on this machine; this file just points at the board.'),
    doc.readOnly ? h('p', { class: 'note warn' }, 'This file is read-only, so a board cannot be linked to it.') : null,
    h('label', { class: 'field', for: 'b-name' }, h('span', {}, 'Board name'), name),
    h('label', { class: 'field', for: 'b-prefix' }, h('span', {}, 'Ticket key prefix'), prefix, h('small', { class: 'muted' }, 'Tickets are numbered PREFIX-1, PREFIX-2 …')),
    submit
  )
  app.replaceChildren(h('div', { class: 'center' }, form))
  name.focus()
}

// ── the board ────────────────────────────────────────────────────────────────────────────

function renderBoard() {
  if (!snap) return
  const { board } = snap
  const scrollLeft = app.querySelector('.columns')?.scrollLeft ?? 0
  const header = h(
    'header',
    { class: 'topbar' },
    h('h1', {}, board.name),
    h('span', { class: 'chip mono' }, board.keyPrefix),
    h('span', { class: 'muted' }, filtering() ? `${snap.tickets.filter(visible).length} of ${snap.tickets.length} tickets` : `${snap.tickets.length} tickets`),
    h('span', { class: 'grow' }),
    h('button', { class: 'primary', onclick: () => openCreateDialog() }, '+ New ticket'),
    h('button', { 'aria-label': 'Board settings', onclick: () => openSettings() }, 'Settings')
  )
  const columns = h('div', { class: 'columns' }, ...(snap.sessions?.length && !filtering() ? [renderSessions()] : []), ...board.stages.map(renderColumn))
  app.replaceChildren(header, renderFilters(), columns)
  columns.scrollLeft = scrollLeft
}

function renderFilters() {
  const t = snap!.tickets
  const projects = [...new Set(t.flatMap(projectsOf))].sort()
  const labels = [...new Set([...snap!.board.labels.map((l) => l.name), ...t.flatMap((x) => x.labels)])].sort()
  const initiatives = [...new Set(t.map((x) => x.pack?.initiative).filter((x): x is string => !!x))].sort()
  const pick = (key: keyof Filters, label: string, values: string[], none: string) =>
    select(label, filters[key], [[ALL, 'All'], [NONE, none], ...values.map((v): [string, string] => [v, v])], (v) => {
      filters = { ...filters, [key]: v }
      saveFilters()
      renderBoard()
    })
  return h(
    'div',
    { class: 'filters row' },
    pick('project', 'Project', projects, 'No project'),
    pick('label', 'Label', labels, 'No label'),
    pick('initiative', 'Initiative', initiatives, 'Not from a pack'),
    select('Approval', filters.approval, [[ALL, 'All'], ['hitl', '👤 Person approves'], ['auto', '🤖 Automated review']], (v) => {
      filters = { ...filters, approval: v }
      saveFilters()
      renderBoard()
    }),
    filtering()
      ? h('button', { class: 'small', onclick: () => ((filters = { project: ALL, label: ALL, initiative: ALL, approval: ALL }), saveFilters(), renderBoard()) }, 'Clear filters')
      : null
  )
}

/** The drop index among the shown cards → the index among all cards of the column. */
function realIndex(stageId: string, shownIndex: number, dragged: string | null): number {
  const all = byStage(stageId).filter((x) => x.id !== dragged)
  const vis = all.filter(visible)
  if (shownIndex < vis.length) return all.indexOf(vis[shownIndex])
  return vis.length ? all.indexOf(vis[vis.length - 1]) + 1 : all.length
}

function renderColumn(stage: Stage, stageIndex: number) {
  const tickets = shown(stage.id)
  const list = h('div', { class: 'cards', 'data-stage': stage.id }, ...tickets.map((t) => renderCard(t, stageIndex)))
  const marker = h('div', { class: 'drop-marker' })
  const indexAt = (y: number) => {
    const cards = Array.from(list.querySelectorAll<HTMLElement>('.card:not(.dragging)'))
    const i = cards.findIndex((c) => {
      const r = c.getBoundingClientRect()
      return y < r.top + r.height / 2
    })
    return i < 0 ? cards.length : i
  }
  list.addEventListener('dragover', (e) => {
    if (!dragId) return
    e.preventDefault()
    e.dataTransfer!.dropEffect = 'move'
    const cards = Array.from(list.querySelectorAll<HTMLElement>('.card:not(.dragging)'))
    const i = indexAt(e.clientY)
    list.insertBefore(marker, cards[i] ?? null)
    list.classList.add('over')
  })
  list.addEventListener('dragleave', (e) => {
    if (!list.contains(e.relatedTarget as Node)) {
      marker.remove()
      list.classList.remove('over')
    }
  })
  list.addEventListener('drop', (e) => {
    e.preventDefault()
    const id = dragId
    const i = indexAt(e.clientY)
    marker.remove()
    list.classList.remove('over')
    if (id?.startsWith('s:')) void adopt(id.slice(2), stage.id)
    else if (id) void move(id, stage.id, realIndex(stage.id, i, id))
  })
  return h(
    'section',
    { class: 'column', 'aria-label': stage.name },
    h(
      'div',
      { class: 'col-head' },
      h('span', { class: `stage-dot ${stage.isDone ? 'done' : stage.isReview ? 'review' : stage.triggersAgent ? 'agent' : ''}` }),
      h('span', { class: 'col-name' }, stage.name),
      h('span', { class: 'count' }, tickets.length),
      stage.triggersAgent ? h('span', { class: 'muted small', title: 'Moving a ticket here starts its agent' }, '⚡ starts agent') : null,
      stage.isAutoReview ? h('span', { class: 'muted small', title: 'A reviewer agent checks automated-review tickets here' }, '🤖 reviewer') : null
    ),
    list,
    renderQuickAdd(stage)
  )
}

const SESSION_LABEL: Record<string, string> = { working: 'Agent working', permission: 'Needs permission', done: 'Agent done', active: 'Open', inactive: 'Idle' }

/** Orca worktrees of this project that no ticket owns. Drag one into a stage to make it a ticket. */
function renderSessions() {
  const sessions = snap!.sessions
  return h(
    'section',
    { class: 'column sessions', 'aria-label': 'Untracked sessions' },
    h('div', { class: 'col-head' }, h('span', { class: 'stage-dot' }), h('span', { class: 'col-name' }, 'Untracked sessions'), h('span', { class: 'count' }, sessions.length)),
    h(
      'div',
      { class: 'cards' },
      ...sessions.map((ss) => {
        const card = h(
          'div',
          {
            class: 'card session-card',
            draggable: 'true',
            title: 'Drag into a stage to track this session as a ticket',
            ondragstart: (e: DragEvent) => {
              dragId = `s:${ss.workspaceId}`
              e.dataTransfer!.setData('text/plain', ss.name)
              e.dataTransfer!.effectAllowed = 'move'
              card.classList.add('dragging')
            },
            ondragend: () => {
              dragId = null
              card.classList.remove('dragging')
              document.querySelectorAll('.drop-marker').forEach((m) => m.remove())
            }
          },
          h('div', { class: 'card-top' }, h('span', { class: 'mono key' }, 'session'), h('span', { class: 'grow' }), ss.state === 'working' ? h('span', { class: 'run-dot live', title: SESSION_LABEL.working }) : ss.state === 'permission' ? h('span', { class: 'needs' }, 'needs you') : null),
          h('div', { class: 'card-title' }, ss.name),
          h('div', { class: 'card-meta' }, ss.branch ? h('span', { class: 'muted small mono' }, ss.branch) : null, ss.state ? h('span', { class: 'muted small' }, SESSION_LABEL[ss.state] ?? ss.state) : null)
        )
        return card
      })
    ),
    h('small', { class: 'muted session-hint' }, 'Drag into a stage to track it')
  )
}

async function adopt(workspaceId: string, stageId: string) {
  try {
    const t: Ticket = await req('session.adopt', { boardId: snap!.board.id, workspaceId, stageId })
    setSnap({ ...snap!, sessions: snap!.sessions.filter((x) => x.workspaceId !== workspaceId), tickets: [...snap!.tickets.filter((x) => x.id !== t.id), t] })
    refetchSoon()
  } catch {
    /* toast shown */
  }
}

function runMark(t: Ticket): HTMLElement | null {
  const s = t.run?.state
  if (!s) return null
  const label = `Agent: ${RUN_LABEL[s]}`
  if (s === 'starting' || s === 'working') return h('span', { class: 'run-dot live', title: label, 'aria-label': label })
  if (s === 'blocked' || s === 'waiting') return h('span', { class: 'needs', title: label }, 'needs you')
  if (s === 'done') return h('span', { class: 'run-done', title: label, 'aria-label': label }, '✓')
  return h('span', { class: 'run-dot error', title: t.run?.error ? `${label}: ${t.run.error}` : label, 'aria-label': label })
}

function renderCard(t: Ticket, stageIndex: number) {
  const done = t.tasks.filter((x) => x.status === 'done').length
  const asked = t.questions.some((q) => q.status === 'open')
  const card = h(
    'button',
    {
      class: `card${needsYou(t) ? ' attention' : ''}${t.id === openId ? ' current' : ''}`,
      draggable: 'true',
      'data-id': t.id,
      title: 'Open ticket. Alt+←/→ moves it between columns.',
      onclick: () => openDrawer(t.id),
      onkeydown: (e: KeyboardEvent) => {
        if (!e.altKey || (e.key !== 'ArrowLeft' && e.key !== 'ArrowRight')) return
        e.preventDefault()
        const target = snap!.board.stages[stageIndex + (e.key === 'ArrowLeft' ? -1 : 1)]
        if (target) void move(t.id, target.id, byStage(target.id).length).then(() => focusCard(t.id))
      },
      ondragstart: (e: DragEvent) => {
        dragId = t.id
        e.dataTransfer!.setData('text/plain', t.key)
        e.dataTransfer!.effectAllowed = 'move'
        requestAnimationFrame(() => card.classList.add('dragging'))
      },
      ondragend: () => {
        dragId = null
        card.classList.remove('dragging')
        document.querySelectorAll('.drop-marker').forEach((m) => m.remove())
      }
    },
    h(
      'span',
      { class: 'card-top' },
      t.priority !== 'none' ? h('span', { class: `prio p-${t.priority}`, title: PRIORITY_LABEL[t.priority], 'aria-label': `${PRIORITY_LABEL[t.priority]} priority` }) : null,
      h('span', { class: 'mono key' }, t.key),
      h('span', { class: 'small', title: approvalOf(t) === 'auto' ? 'Automated review' : 'A person approves' }, approvalOf(t) === 'auto' ? '🤖' : '👤'),
      h('span', { class: 'grow' }),
      asked ? h('span', { title: 'Open question for you', 'aria-label': 'Open question' }, '❓') : null,
      waitingOn(t).length ? h('span', { class: 'blocked', title: `Blocked by ${waitingOn(t).join(', ')}` }, `🔒 ${waitingOn(t).join(', ')}`) : null,
      runMark(t)
    ),
    h('span', { class: 'card-title' }, t.title),
    h(
      'span',
      { class: 'card-meta' },
      t.pack ? h('span', { class: 'project-chip pack', title: `TechLead pack: projects/${t.pack.vaultProject}/initiatives/…${t.pack.initiative}` }, t.pack.initiative) : null,
      t.pack?.lane ? h('span', { class: 'project-chip', title: 'Lane' }, `[${t.pack.lane}]`) : null,
      t.pack?.jira ? h('span', { class: 'mono small muted' }, t.pack.jira) : null,
      // Filtered to one project: its chip would be on every card, so it is hidden (D1).
      ...projectsOf(t).filter((name) => name !== filters.project).map((name) => h('span', { class: 'project-chip', title: `Orca project ${name}` }, name)),
      ...t.labels.map(labelChip),
      t.repos.some((r) => r.links.some((l) => l.kind === 'pr')) ? h('span', { class: 'muted', title: 'Has a pull request' }, '⇅') : null,
      t.run || t.agent ? h('span', { class: 'agent-badge' }, agentOf(t)) : null,
      t.tasks.length ? h('span', { class: `tasks${done === t.tasks.length ? ' all' : ''}`, title: 'Tasks done' }, `☑ ${done}/${t.tasks.length}`) : null,
      t.comments.length ? h('span', { class: 'muted', title: 'Comments' }, `💬 ${t.comments.length}`) : null
    )
  )
  return card
}
function focusCard(id: string) {
  app.querySelector<HTMLElement>(`.card[data-id="${CSS.escape(id)}"]`)?.focus()
}

function renderQuickAdd(stage: Stage) {
  const wrap = h('div', { class: 'quick-add' })
  const showButton = () =>
    wrap.replaceChildren(
      h(
        'button',
        {
          class: 'ghost add',
          onclick: () => {
            const input = h('input', { placeholder: 'Ticket title, Enter to add', 'aria-label': `New ticket in ${stage.name}`, maxlength: 200 })
            input.addEventListener('keydown', async (e) => {
              if (e.key === 'Escape') return showButton()
              if (e.key !== 'Enter' || !input.value.trim()) return
              input.disabled = true
              try {
                const t: Ticket = await req('ticket.create', { boardId: snap!.board.id, title: input.value.trim(), stageId: stage.id })
                setSnap({ ...snap!, tickets: [...snap!.tickets.filter((x) => x.id !== t.id), t] })
                // The column re-rendered: reopen its quick-add for the next one.
                const col = app.querySelector(`.cards[data-stage="${CSS.escape(stage.id)}"]`)?.parentElement
                col?.querySelector<HTMLButtonElement>('.quick-add .add')?.click()
              } catch {
                input.disabled = false
              }
            })
            input.addEventListener('blur', () => !input.value.trim() && setTimeout(showButton))
            wrap.replaceChildren(input)
            input.focus()
          }
        },
        '+ Add ticket'
      )
    )
  showButton()
  return wrap
}

/** Optimistic move: draw it now, roll back if the worker refuses. `index` = place among the
 *  target column's other tickets (0 = top). */
async function move(ticketId: string, stageId: string, index: number) {
  if (!snap) return
  const before = snap
  const t = before.tickets.find((x) => x.id === ticketId)
  if (!t) return
  const column = byStage(stageId).filter((x) => x.id !== ticketId)
  column.splice(index, 0, { ...t, stageId })
  const order = new Map(column.map((x, i) => [x.id, i]))
  setSnap({ ...before, tickets: before.tickets.map((x) => (order.has(x.id) ? { ...x, stageId, position: order.get(x.id)! } : x)) })
  try {
    patchTicket(await req('ticket.move', { ticketId, stageId, position: index }))
    refetchSoon() // positions of the neighbours changed too
  } catch {
    setSnap(before, true)
  }
}

// ── ticket drawer ────────────────────────────────────────────────────────────────────────

let drawerEl: HTMLElement | null = null
let lastDrawerJson = ''
let editingDescription: HTMLTextAreaElement | null = null
let deleteArmed = false

function openDrawer(id: string) {
  openId = id
  lastDrawerJson = ''
  editingDescription = null
  deleteArmed = false
  renderDrawer()
  app.querySelectorAll('.card.current').forEach((c) => c.classList.remove('current'))
  app.querySelector(`.card[data-id="${CSS.escape(id)}"]`)?.classList.add('current')
}
function closeDrawer() {
  const id = openId
  openId = null
  drawerEl?.remove()
  drawerEl = null
  app.querySelectorAll('.card.current').forEach((c) => c.classList.remove('current'))
  if (id) focusCard(id)
}
document.addEventListener('keydown', (e) => {
  if (e.key === 'Escape' && openId && !document.querySelector('dialog[open]')) closeDrawer()
})

function renderDrawer() {
  const t = snap?.tickets.find((x) => x.id === openId)
  if (!t || !snap) return closeDrawer()
  const json = JSON.stringify([t, snap.board.stages, snap.board.defaultAgent, snap.agents])
  if (json === lastDrawerJson && drawerEl) return
  lastDrawerJson = json
  // Keep what the person is typing across live re-renders.
  const active = document.activeElement as HTMLElement | null
  const activeKey = active?.dataset.keep
  const title = h('input', {
    class: 'title-input',
    'data-keep': 'title',
    value: t.title,
    'aria-label': 'Title',
    maxlength: 200,
    onkeydown: (e: KeyboardEvent) => e.key === 'Enter' && (e.target as HTMLInputElement).blur(),
    onchange: (e: Event) => {
      const v = (e.target as HTMLInputElement).value.trim()
      if (v && v !== t.title) void req('ticket.update', { ticketId: t.id, patch: { title: v } }).then(patchTicket)
    }
  })
  if (activeKey === 'title' && drawerEl) title.value = (active as HTMLInputElement).value

  const left = h(
    'div',
    { class: 'pane left' },
    h('div', { class: 'drawer-head' }, h('span', { class: 'mono key' }, t.key), title, h('button', { class: 'icon', 'aria-label': 'Close ticket', title: 'Close (Esc)', onclick: closeDrawer }, '×')),
    renderDescription(t),
    h('h2', {}, 'Repos'),
    renderRepos(t),
    h('h2', {}, 'Dependencies'),
    renderDeps(t),
    h('h2', {}, 'Thread'),
    renderThread(t),
    renderComposer(t)
  )
  const right = h('div', { class: 'pane right' }, ...renderSide(t))
  const next = h('aside', { class: 'drawer', role: 'dialog', 'aria-modal': 'false', 'aria-label': `${t.key} ${t.title}` }, left, right)
  const oldThread = drawerEl?.querySelector('.thread')
  // Chat-like: stay pinned to the newest message if you were at the bottom, else keep your place.
  const atBottom = !oldThread || oldThread.scrollHeight - oldThread.scrollTop - oldThread.clientHeight < 40
  const scroll = drawerEl ? [oldThread?.scrollTop ?? 0, drawerEl.querySelector('.right')?.scrollTop ?? 0] : null
  if (drawerEl) drawerEl.replaceWith(next)
  else document.body.append(next)
  const isNew = !drawerEl
  drawerEl = next
  const thread = next.querySelector('.thread')
  if (scroll) {
    if (thread) thread.scrollTop = scroll[0]
    next.querySelector('.right')!.scrollTop = scroll[1]
  }
  if (activeKey) next.querySelector<HTMLElement>(`[data-keep="${CSS.escape(activeKey)}"]`)?.focus()
  else if (isNew) next.querySelector<HTMLElement>('.drawer-head button')?.focus()
  if (thread && atBottom) thread.scrollTop = thread.scrollHeight
}

function renderDescription(t: Ticket) {
  const box = h('div', { class: 'desc' })
  const view = () => {
    editingDescription = null
    box.replaceChildren(
      h('div', { class: 'section-head' }, h('h2', {}, 'Description'), h('button', { class: 'ghost small', onclick: edit }, 'Edit')),
      t.description.trim() ? md(t.description) : h('p', { class: 'muted' }, 'No description.')
    )
  }
  const save = async (ta: HTMLTextAreaElement) => {
    try {
      const updated: Ticket = await req('ticket.update', { ticketId: t.id, patch: { description: ta.value } })
      t = updated
      editingDescription = null
      patchTicket(updated)
      view()
    } catch {
      /* toast shown; keep editing */
    }
  }
  const edit = () => {
    const ta =
      editingDescription ??
      h('textarea', { 'data-keep': 'desc', rows: 8, 'aria-label': 'Description (markdown)', onkeydown: (e: KeyboardEvent) => cmdEnter(e) && save(ta) }, t.description)
    if (!editingDescription) ta.value = t.description
    editingDescription = ta
    box.replaceChildren(
      h('h2', {}, 'Description'),
      ta,
      h('div', { class: 'row' }, h('button', { class: 'primary small', onclick: () => save(ta) }, 'Save'), h('button', { class: 'ghost small', onclick: view }, 'Cancel'), h('small', { class: 'muted' }, 'Markdown · ⌘/Ctrl+Enter saves'))
    )
    ta.focus()
  }
  editingDescription ? edit() : view()
  return box
}

const LINK_ICON: Record<RepoLinkKind, string> = { pr: '⇅ PR', branch: '⑂ branch', commit: '● commit', issue: '◎ issue', other: '↗ link' }

function renderRepos(t: Ticket) {
  const edit = (name: Parameters<typeof req>[0], data: object) => void req(name, { ticketId: t.id, ...data }).then(patchTicket)
  const rows = t.repos.map((r) =>
    h(
      'div',
      { class: 'repo' },
      h(
        'div',
        { class: 'row' },
        h('strong', {}, r.name),
        h('span', { class: 'muted small' }, r.role === 'primary' ? 'primary' : r.addedBy.kind === 'agent' ? 'added by agent' : 'linked'),
        r.branch ? h('span', { class: 'mono small', title: r.path ?? '' }, r.branch) : h('span', { class: 'muted small' }, 'no worktree yet'),
        h('span', { class: 'grow' }),
        r.role === 'linked' ? h('button', { class: 'small', title: 'Remove from ticket (the worktree stays)', onclick: () => edit('ticket.repo.remove', { repo: r.name }) }, 'Remove') : null
      ),
      r.reason ? h('div', { class: 'muted small' }, r.reason) : null,
      r.links.length
        ? h(
            'div',
            { class: 'links' },
            ...r.links.map((l) =>
              h('span', { class: 'link-chip' }, h('a', { href: l.url, target: '_blank', rel: 'noreferrer' }, `${LINK_ICON[l.kind]} ${l.title ?? l.url.replace(/^https?:\/\//, '')}`), h('button', { class: 'icon', 'aria-label': 'Remove link', onclick: () => edit('ticket.link.remove', { repo: r.name, url: l.url }) }, '×'))
            )
          )
        : null
    )
  )
  const repoName = h('input', { placeholder: 'repo name', maxlength: 200, class: 'small-input' })
  const url = h('input', { placeholder: 'https://… (PR, branch, issue)', maxlength: 2000, class: 'small-input grow' })
  const kind = h('select', { class: 'small-input' }, ...(['pr', 'branch', 'commit', 'issue', 'other'] as RepoLinkKind[]).map((k) => h('option', { value: k }, k)))
  const target = h('select', { class: 'small-input' }, ...t.repos.map((r) => h('option', { value: r.name }, r.name)))
  return h(
    'div',
    { class: 'repos' },
    t.repos.length ? h('div', {}, ...rows) : h('p', { class: 'muted small' }, t.project ? `${t.project} — gets its worktree when the agent starts.` : t.repoMode === 'default' ? 'No repo (the board has no default project). The agent runs in the vault.' : 'No repo. The agent runs in the vault and adds repos if the work needs code.'),
    h('div', { class: 'row' }, repoName, h('button', { class: 'small', onclick: () => repoName.value.trim() && edit('ticket.repo.add', { repo: repoName.value.trim() }) }, '+ repo')),
    t.repos.length ? h('div', { class: 'row' }, target, kind, url, h('button', { class: 'small', onclick: () => url.value.trim() && edit('ticket.link.add', { repo: target.value, kind: kind.value, url: url.value.trim() }) }, '+ link')) : null
  )
}

function renderDeps(t: Ticket) {
  const s = snap!
  const set = (dependsOn: string[]) => void req('ticket.update', { ticketId: t.id, patch: { dependsOn } }).then(patchTicket)
  const waiting = new Set(waitingOn(t))
  const line = (k: string, removable: boolean) => {
    const d = s.tickets.find((x) => x.key === k)
    return h(
      'div',
      { class: 'row dep' },
      h('span', {}, waiting.has(k) ? '🔒' : d ? '✓' : '?'),
      d ? h('button', { class: 'linkish mono', onclick: () => openDrawer(d.id) }, k) : h('span', { class: 'mono' }, k),
      h('span', { class: 'grow' }, d ? d.title : 'not on the board'),
      removable ? h('button', { class: 'icon', 'aria-label': `Remove ${k}`, onclick: () => set(t.dependsOn.filter((x) => x !== k)) }, '×') : null
    )
  }
  const blocks = s.tickets.filter((x) => x.dependsOn.includes(t.key))
  const others = s.tickets.filter((x) => x.id !== t.id && !t.dependsOn.includes(x.key)).sort((a, b) => a.key.localeCompare(b.key, undefined, { numeric: true }))
  const pick = h('select', { class: 'small-input grow' }, h('option', { value: '' }, 'Add a dependency…'), ...others.map((x) => h('option', { value: x.key }, `${x.key} · ${x.title.slice(0, 60)}`)))
  pick.onchange = () => pick.value && set([...t.dependsOn, pick.value])
  return h(
    'div',
    { class: 'repos' },
    h('strong', { class: 'small' }, 'Depends on'),
    ...(t.dependsOn.length ? t.dependsOn.map((k) => line(k, !t.pack)) : [h('p', { class: 'muted small' }, 'Nothing.')]),
    t.pack ? h('p', { class: 'muted small' }, 'From the TechLead note (depends_on); edit it there.') : h('div', { class: 'row' }, pick),
    h('strong', { class: 'small' }, 'Blocks'),
    ...(blocks.length ? blocks.map((x) => line(x.key, false)) : [h('p', { class: 'muted small' }, 'Nothing.')])
  )
}

function renderThread(t: Ticket) {
  // One timeline, like the tracker: comments, the agent's plan, its questions (answerable inline)
  // with your answers as your bubbles, and its final summary.
  const agentName = t.run?.agent ?? 'agent'
  const fromAgent = (at: number, body: HTMLElement, name = agentName) =>
    h('div', { class: 'msg agent' }, h('div', { class: 'msg-head' }, h('span', { class: 'agent-badge' }, name), h('time', {}, ago(at))), body)
  const fromYou = (at: number, body: HTMLElement) => h('div', { class: 'msg person' }, h('div', { class: 'msg-head' }, h('span', {}, 'You'), h('time', {}, ago(at))), body)
  const items: { at: number; el: HTMLElement }[] = []
  for (const c of t.comments) {
    if (c.author.kind === 'system') items.push({ at: c.at, el: h('div', { class: 'msg system' }, h('span', {}, c.markdown), h('time', {}, ago(c.at))) })
    else if (c.author.kind === 'agent') items.push({ at: c.at, el: fromAgent(c.at, md(c.markdown, 'md bubble'), c.author.agent) })
    else items.push({ at: c.at, el: fromYou(c.at, md(c.markdown, 'md bubble')) })
  }
  for (const q of t.questions) {
    items.push({ at: q.askedAt, el: fromAgent(q.askedAt, q.status === 'open' ? renderQuestion(t, q) : renderAnsweredQuestion(q)) })
    if (q.answer) items.push({ at: q.answer.at, el: fromYou(q.answer.at, md([q.answer.choice, q.answer.text].filter(Boolean).join(' — '), 'md bubble')) })
  }
  if (t.tasks.length) {
    const at = t.tasksAt ?? Math.min(t.run?.startedAt ?? t.createdAt, ...t.questions.map((q) => q.askedAt)) + 1
    items.push({ at, el: fromAgent(at, renderTasks(t)) })
  }
  if (t.summary) {
    const at = t.summaryAt ?? t.updatedAt
    items.push({ at, el: fromAgent(at, h('div', { class: 'bubble summary-bubble' }, h('div', { class: 'q-head' }, '✅ ', h('strong', {}, 'Done')), md(t.summary))) })
  }
  if (!items.length) return h('div', { class: 'thread empty muted' }, 'Nothing yet. The agent’s plan, questions and progress show up here.')
  items.sort((x, y) => x.at - y.at)
  return h('div', { class: 'thread' }, ...items.map((i) => i.el))
}

function renderTasks(t: Ticket) {
  const done = t.tasks.filter((x) => x.status === 'done').length
  const pct = Math.round((done / t.tasks.length) * 100)
  return h(
    'div',
    { class: 'bubble tasks-box' },
    h('div', { class: 'row' }, h('strong', {}, 'Plan'), h('span', { class: 'grow' }), h('span', { class: 'muted' }, `${done}/${t.tasks.length}`)),
    h('div', { class: 'progress', role: 'progressbar', 'aria-valuenow': pct, 'aria-valuemin': 0, 'aria-valuemax': 100, 'aria-label': 'Tasks done' }, h('div', { style: `width:${pct}%` })),
    h(
      'ul',
      { class: 'task-list' },
      ...t.tasks.map((x) =>
        h('li', { class: `task ${x.status}` }, h('span', { class: 'task-icon', 'aria-label': x.status }, { todo: '○', doing: '◐', done: '●', skipped: '⊘', failed: '✕' }[x.status]), h('span', {}, x.title, x.note ? h('small', { class: 'muted block' }, x.note) : null))
      )
    )
  )
}

function renderAnsweredQuestion(q: Question) {
  const chosen = q.answer?.choice
  return h(
    'div',
    { class: 'question locked' },
    h('div', { class: 'q-head' }, '❓ ', h('strong', {}, q.title)),
    q.body ? md(q.body) : null,
    q.options.length ? h('div', { class: 'q-options' }, ...q.options.map((o) => h('span', { class: `q-opt${o === chosen ? ' chosen' : ''}` }, o === chosen ? `✓ ${o}` : o))) : null,
    h('small', { class: 'muted' }, q.status === 'cancelled' ? 'Cancelled' : `Answered ${q.answer ? ago(q.answer.at) : ''}`)
  )
}

function renderComposer(t: Ticket) {
  const key = `c:${t.id}`
  const ta = h('textarea', { 'data-keep': 'composer', rows: 3, placeholder: t.run ? 'Comment, also typed into the agent’s terminal…' : 'Write a comment…', 'aria-label': 'Comment' }, drafts.get(key) ?? '')
  const send = async () => {
    const text = ta.value.trim()
    if (!text) return
    btn.disabled = true
    try {
      patchTicket(await req('ticket.comment', { ticketId: t.id, markdown: text }))
      drafts.delete(key)
      ta.value = ''
    } catch {
      /* toast shown, draft kept */
    } finally {
      btn.disabled = false
    }
  }
  ta.addEventListener('input', () => drafts.set(key, ta.value))
  ta.addEventListener('keydown', (e) => cmdEnter(e) && (e.preventDefault(), void send()))
  const btn = h('button', { class: 'primary small', onclick: send }, 'Send')
  return h('div', { class: 'composer' }, ta, h('div', { class: 'row' }, h('small', { class: 'muted' }, '⌘/Ctrl+Enter sends'), h('span', { class: 'grow' }), btn))
}

function renderSide(t: Ticket): Child[] {
  const s = snap!
  const update = (patch: Partial<Pick<Ticket, 'priority' | 'agent'>>) => void req('ticket.update', { ticketId: t.id, patch }).then(patchTicket)
  const run = t.run
  const doneTasks = t.tasks.filter((x) => x.status === 'done').length
  const openQs = t.questions.filter((q) => q.status === 'open').length
  return [
    select('Stage', t.stageId, s.board.stages.map((st) => [st.id, st.name]), (v) => void move(t.id, v, byStage(v).filter((x) => x.id !== t.id).length)),
    select('Priority', t.priority, PRIORITIES.map((p) => [p, PRIORITY_LABEL[p]]), (v) => update({ priority: v as Priority })),
    select('Agent', t.agent ?? '', [['', `Board default (${s.board.defaultAgent})`], ...s.agents.map((a): [string, string] => [a, a])], (v) => update({ agent: v || null })),
    select('Approval', t.approval ?? '', [['', `Board default (${s.board.defaultApproval === 'auto' ? 'automated' : 'person'})`], ['hitl', '👤 Person approves'], ['auto', '🤖 Automated review']], (v) => void req('ticket.update', { ticketId: t.id, patch: { approval: v || null } }).then(patchTicket)),
    renderReview(t),
    renderLabelPicker(t),
    h(
      'div',
      { class: `run-box${run ? ` s-${run.state}` : ''}` },
      h('div', { class: 'row' }, h('strong', {}, 'Agent run'), h('span', { class: 'grow' }), run ? runMark(t) : null),
      run
        ? h('div', {}, h('div', {}, `${run.agent} · ${RUN_LABEL[run.state]}`), h('small', { class: 'muted' }, `started ${ago(run.startedAt)} · updated ${ago(run.stateAt)}`), run.error ? h('p', { class: 'note warn' }, run.error) : null, t.tasks.length ? h('small', { class: 'muted block' }, `Plan ${doneTasks}/${t.tasks.length}`) : null, openQs ? h('small', { class: 'block q-hint' }, `❓ ${openQs} question${openQs > 1 ? 's' : ''} waiting in the thread`) : null)
        : h('small', { class: 'muted' }, `Not started. Moving the ticket into an ⚡ stage starts it ${t.project ? `in a new worktree of ${t.project}` : 'in the vault'}.`),
      h(
        'div',
        { class: 'row' },
        run ? h('button', { class: 'small', onclick: () => void req('run.open', { ticketId: t.id }) }, 'Open terminal') : null,
        waitingOn(t).length && !(run && !run.endedAt && ['starting', 'working', 'blocked', 'waiting'].includes(run.state))
          ? h('button', { class: 'small', title: `Blocked by ${waitingOn(t).join(', ')}`, onclick: () => void req('run.start', { ticketId: t.id, force: true }).then(patchTicket) }, 'Start anyway')
          : h('button', { class: 'small', onclick: () => void req('run.start', { ticketId: t.id }).then(patchTicket) }, run ? 'Restart agent' : 'Start agent')
      )
    ),
    h(
      'div',
      { class: 'meta muted small' },
      t.pack
        ? h('div', {}, `TechLead task ${t.pack.sequence} of ${t.pack.initiative}${t.pack.jira ? ` · ${t.pack.jira}` : ''} · repo: ${t.pack.repoPath ?? 'vault-only'}. Edit it in its note.`)
        : h('div', {}, `Project: ${t.project ?? 'none (runs in the vault)'}`),
      t.dependsOn.length ? h('div', {}, `Depends on: ${t.dependsOn.join(', ')}`) : null,
      t.notePath ? h('div', { class: 'row' }, h('span', { class: 'mono grow', title: t.notePath }, t.notePath.split('/').pop()!), h('button', { class: 'small', onclick: () => void req('note.open', { ticketId: t.id }) }, 'Open note')) : null,
      h('div', {}, `Created ${ago(t.createdAt)} · updated ${ago(t.updatedAt)}`)
    ),
    h(
      'button',
      {
        class: `danger small${deleteArmed ? ' armed' : ''}`,
        onclick: async () => {
          if (!deleteArmed) {
            deleteArmed = true
            lastDrawerJson = ''
            return renderDrawer()
          }
          try {
            await req('ticket.delete', { ticketId: t.id })
            closeDrawer()
            setSnap({ ...snap!, tickets: snap!.tickets.filter((x) => x.id !== t.id) })
          } catch {
            deleteArmed = false
          }
        }
      },
      deleteArmed ? 'Click again to delete' : 'Delete ticket'
    )
  ]
}

function renderReview(t: Ticket) {
  const s = snap!
  const stage = s.board.stages.find((x) => x.id === t.stageId)
  const r = t.review
  const reviewing = t.run?.role === 'review' && !t.run.endedAt && ['starting', 'working', 'blocked', 'waiting'].includes(t.run.state)
  const status = reviewing
    ? `🤖 AI review round ${r.round} running`
    : r.verdict === 'approved'
      ? `✓ Approved by ${r.approvedBy?.kind === 'agent' ? r.approvedBy.agent : 'a person'}`
      : r.verdict === 'changes_requested'
        ? `↺ Changes requested${r.round ? ` (round ${r.round})` : ''}`
        : approvalOf(t) === 'auto'
          ? `🤖 Automated review, up to ${s.board.reviewer.maxRounds} rounds`
          : '👤 A person approves in Review'
  const ask = h('textarea', { rows: 3, placeholder: 'What should change? The agent gets this and restarts in its worktree.', 'data-keep': `changes-${t.id}` })
  const canDecide = !!stage?.isReview && !isRunning(t)
  return h(
    'div',
    { class: 'run-box' },
    h('div', { class: 'row' }, h('strong', {}, 'Review'), h('span', { class: 'grow' }), h('small', { class: 'muted' }, status)),
    r.findings ? h('small', { class: 'muted block' }, r.findings.length > 300 ? `${r.findings.slice(0, 300)}…` : r.findings) : null,
    canDecide
      ? h(
          'div',
          {},
          ask,
          h(
            'div',
            { class: 'row' },
            h('button', { class: 'small primary', onclick: () => void req('ticket.approve', { ticketId: t.id }).then(patchTicket) }, 'Approve'),
            h('button', { class: 'small', onclick: () => ask.value.trim() && void req('ticket.requestChanges', { ticketId: t.id, markdown: ask.value.trim() }).then(patchTicket) }, 'Request changes')
          )
        )
      : null
  )
}
const isRunning = (t: Ticket) => !!t.run && !t.run.endedAt && ['starting', 'working', 'blocked', 'waiting'].includes(t.run.state)

function renderLabelPicker(t: Ticket) {
  const set = (labels: string[]) => void req('ticket.update', { ticketId: t.id, patch: { labels } }).then(patchTicket)
  const names = [...new Set([...snap!.board.labels.map((l) => l.name), ...t.labels])]
  const add = h('input', { placeholder: 'new label, Enter', maxlength: 40, class: 'small-input', 'data-keep': `label-${t.id}` })
  add.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && add.value.trim()) set([...t.labels, add.value.trim()])
  })
  return h(
    'div',
    { class: 'field' },
    h('span', {}, 'Labels'),
    h(
      'div',
      { class: 'links' },
      ...names.map((n) =>
        h(
          'button',
          { class: `label lbl-${labelColor(n)}${t.labels.includes(n) ? ' on' : ''}`, 'aria-pressed': String(t.labels.includes(n)), onclick: () => set(t.labels.includes(n) ? t.labels.filter((x) => x !== n) : [...t.labels, n]) },
          n
        )
      )
    ),
    add
  )
}

function renderQuestion(t: Ticket, q: Question) {
  const key = `q:${q.id}`
  const answer = async (choice?: string) => {
    const text = (input?.value ?? '').trim()
    if (!choice && !text) return
    form.querySelectorAll('button').forEach((b) => (b.disabled = true))
    try {
      patchTicket(await req('question.answer', { ticketId: t.id, questionId: q.id, ...(choice ? { choice } : {}), ...(text ? { text } : {}) }))
      drafts.delete(key)
    } catch {
      form.querySelectorAll('button').forEach((b) => (b.disabled = false))
    }
  }
  const freeText = q.allowText || q.options.length === 0
  const input = freeText ? h('textarea', { 'data-keep': key, rows: 2, placeholder: q.options.length ? 'Or write an answer…' : 'Your answer…', 'aria-label': `Answer: ${q.title}` }, drafts.get(key) ?? '') : null
  input?.addEventListener('input', () => drafts.set(key, input.value))
  input?.addEventListener('keydown', (e) => cmdEnter(e) && (e.preventDefault(), void answer()))
  const form = h(
    'form',
    { class: 'question', onsubmit: (e: Event) => (e.preventDefault(), void answer()) },
    h('div', { class: 'q-head' }, '❓ ', h('strong', {}, q.title)),
    q.body ? md(q.body) : null,
    q.options.length ? h('div', { class: 'q-options' }, ...q.options.map((o) => h('button', { type: 'button', onclick: () => void answer(o) }, o))) : null,
    input,
    input ? h('div', { class: 'row' }, h('small', { class: 'muted' }, `asked ${ago(q.askedAt)}`), h('span', { class: 'grow' }), h('button', { class: 'primary small', type: 'submit' }, 'Send answer')) : h('small', { class: 'muted' }, `asked ${ago(q.askedAt)}`)
  )
  return form
}

// ── dialogs: new ticket, board settings ──────────────────────────────────────────────────

function dialog(title: string, body: Child[], onsubmit: (form: HTMLFormElement) => Promise<void>) {
  const dlg = h('dialog', { class: 'dlg' })
  const submit = h('button', { class: 'primary', type: 'submit' }, 'Save')
  const form = h(
    'form',
    {
      onsubmit: async (e: Event) => {
        e.preventDefault()
        submit.disabled = true
        try {
          await onsubmit(form)
          dlg.close()
        } catch {
          submit.disabled = false
        }
      }
    },
    h('h2', {}, title),
    ...body,
    h('div', { class: 'row end' }, h('button', { type: 'button', class: 'ghost', onclick: () => dlg.close() }, 'Cancel'), submit)
  )
  dlg.append(form)
  dlg.addEventListener('close', () => dlg.remove())
  document.body.append(dlg)
  dlg.showModal()
  return { dlg, submit }
}

const DEFAULT = '\u0000default' // project picker value for "Board default (…)"

function openCreateDialog() {
  if (!snap) return
  const s = snap
  const first = s.board.stages.find((st) => !st.triggersAgent && !st.isDone && !st.isReview) ?? s.board.stages[0]
  const v = { stageId: first?.id ?? '', priority: 'none' as Priority, agent: '', project: '', approval: '' }
  const project = h('select', {}, h('option', { value: '' }, 'No project (runs in the vault)'))
  project.onchange = () => (v.project = project.value)
  void req('projects.list').then(({ projects }: { projects: { id: string; name: string; path: string }[] }) => {
    const fallback = projects.find((p) => p.id === s.board.projectId)?.name
    v.project = fallback ? DEFAULT : ''
    project.replaceChildren(
      h('option', { value: '', selected: !fallback }, 'No project (runs in the vault)'),
      ...(fallback ? [h('option', { value: DEFAULT, selected: true }, `Board default (${fallback})`)] : []),
      ...projects.map((p) => h('option', { value: p.name, title: p.path }, p.name))
    )
  }, () => {})
  const title = h('input', { required: true, maxlength: 200, autocomplete: 'off' })
  const desc = h('textarea', { rows: 6, placeholder: 'Markdown. What should the agent do? How do we know it is done?' })
  const labels = h('input', { placeholder: 'investigation, bug …', maxlength: 400, autocomplete: 'off' })
  const { submit } = dialog(
    'New ticket',
    [
      h('label', { class: 'field' }, h('span', {}, 'Title'), title),
      h('label', { class: 'field' }, h('span', {}, 'Description'), desc),
      h('label', { class: 'field' }, h('span', {}, 'Labels (comma-separated)'), labels),
      select('Approval', '', [['', `Board default (${s.board.defaultApproval === 'auto' ? 'automated' : 'person'})`], ['hitl', '👤 Person approves'], ['auto', '🤖 Automated review']], (x) => (v.approval = x)),
      h('label', { class: 'field' }, h('span', {}, 'Project'), project, h('small', { class: 'muted' }, 'The note goes to tickets/<project>/ in the vault. With a project the agent works in a new worktree of it.')),
      h(
        'div',
        { class: 'row three' },
        select('Stage', v.stageId, s.board.stages.map((st) => [st.id, st.name]), (x) => (v.stageId = x)),
        select('Priority', v.priority, PRIORITIES.map((p) => [p, PRIORITY_LABEL[p]]), (x) => (v.priority = x as Priority)),
        select('Agent', '', [['', `Board default (${s.board.defaultAgent})`], ...s.agents.map((a): [string, string] => [a, a])], (x) => (v.agent = x))
      )
    ],
    async () => {
      const repo = v.project === DEFAULT ? { repoMode: 'default' } : { project: v.project || null }
      const names = labels.value.split(',').map((x) => x.trim()).filter(Boolean)
      const t: Ticket = await req('ticket.create', { boardId: s.board.id, title: title.value.trim(), description: desc.value, stageId: v.stageId, priority: v.priority, agent: v.agent || null, labels: names, approval: (v.approval || null) as ApprovalMode | null, ...repo })
      refetchSoon() // new labels joined the board
      setSnap({ ...snap!, tickets: [...snap!.tickets.filter((x) => x.id !== t.id), t] })
    }
  )
  submit.textContent = 'Create ticket'
  title.focus()
}

function openSettings() {
  if (!snap) return
  const b: Board = snap.board
  const name = h('input', { value: b.name, required: true, maxlength: 80 })
  const vault = h('input', { value: b.vaultPath, required: true, maxlength: 1000, class: 'mono' })
  const packs = h('input', { type: 'checkbox', checked: b.showPacks !== false })
  const autoStart = h('input', { type: 'checkbox', checked: b.autoStart === true })
  const approvalSel = h('select', {}, h('option', { value: 'hitl', selected: b.defaultApproval !== 'auto' }, '👤 A person approves'), h('option', { value: 'auto', selected: b.defaultApproval === 'auto' }, '🤖 Automated review'))
  const rAgent = h('select', {}, ...[...new Set([b.reviewer.agent, ...snap.agents])].map((a) => h('option', { value: a, selected: a === b.reviewer.agent }, a)))
  const rModel = h('input', { value: b.reviewer.model, maxlength: 80, class: 'mono small-input', title: 'Claude only' })
  const rEffort = h('select', { class: 'small-input', title: 'Claude only' }, ...['low', 'medium', 'high', 'xhigh', 'max'].map((e) => h('option', { value: e, selected: e === b.reviewer.effort }, e)))
  const rRounds = h('input', { type: 'number', min: 1, max: 5, value: String(b.reviewer.maxRounds), class: 'small-input' })
  let labels: BoardLabel[] = b.labels.map((l) => ({ ...l }))
  const labelRows = h('div', { class: 'label-rows' })
  const drawLabels = () =>
    labelRows.replaceChildren(
      ...labels.map((l, i) =>
        h(
          'div',
          { class: 'row' },
          h('input', { value: l.name, maxlength: 40, class: 'small-input', oninput: (e: Event) => (labels[i] = { ...l, name: (e.target as HTMLInputElement).value }) }),
          h('select', { class: 'small-input', onchange: (e: Event) => (labels[i] = { ...labels[i], color: (e.target as HTMLSelectElement).value as LabelColor }) }, ...LABEL_COLORS.map((c) => h('option', { value: c, selected: c === l.color }, c))),
          labelChip(l.name),
          h('button', { type: 'button', class: 'small', title: 'Removes it from every ticket', onclick: () => ((labels = labels.filter((_, j) => j !== i)), drawLabels()) }, 'Remove')
        )
      ),
      h('button', { type: 'button', class: 'small', onclick: () => ((labels = [...labels, { name: `label ${labels.length + 1}`, color: 'gray' }]), drawLabels()) }, '+ label')
    )
  drawLabels()
  const project = h('select', {}, h('option', { value: b.projectId ?? '', selected: true }, b.projectId ? 'Loading projects…' : 'Loading…'))
  const agent = h('select', {}, ...[...new Set([b.defaultAgent, ...snap.agents])].map((a) => h('option', { value: a, selected: a === b.defaultAgent }, a)))
  const stageInputs = b.stages.map((st) => h('input', { value: st.name, required: true, maxlength: 40, 'aria-label': `Stage name (${st.name})` }))
  void req('projects.list').then(
    ({ projects }: { projects: { id: string; name: string; path: string }[] }) => {
      project.replaceChildren(
        h('option', { value: '', selected: !b.projectId }, projects.length ? 'None' : 'No Orca Git projects found'),
        ...projects.map((p) => h('option', { value: p.id, selected: p.id === b.projectId, title: p.path }, `${p.name}  ·  ${p.path}`))
      )
    },
    () => project.replaceChildren(h('option', { value: b.projectId ?? '' }, b.projectId ?? 'Could not list projects'))
  )
  dialog(
    'Board settings',
    [
      h('label', { class: 'field' }, h('span', {}, 'Name'), name),
      h('label', { class: 'field' }, h('span', {}, 'Vault'), vault, h('small', { class: 'muted' }, 'Tickets are notes in tickets/<project>/ of this folder. No-project tickets run here.')),
      h('fieldset', { class: 'stages' }, h('legend', {}, 'Labels'), labelRows),
      h('label', { class: 'field' }, h('span', {}, 'Default approval'), approvalSel),
      h('fieldset', { class: 'stages' }, h('legend', {}, 'Automated reviewer'), h('div', { class: 'row' }, rAgent, rModel, rEffort, h('span', { class: 'small muted' }, 'rounds'), rRounds)),
      h('label', { class: 'row' }, autoStart, h('span', {}, 'When a ticket is Done, start the tickets waiting on it in Todo')),
      h('label', { class: 'row' }, packs, h('span', {}, 'Show active TechLead task packs (projects/*/initiatives/*/3. tasks/)')),
      h('label', { class: 'field' }, h('span', {}, 'Default project'), project, h('small', { class: 'muted' }, 'Preselected for new tickets. Its worktrees without a ticket show as untracked sessions.')),
      h('label', { class: 'field' }, h('span', {}, 'Default agent'), agent),
      h(
        'fieldset',
        { class: 'stages' },
        h('legend', {}, 'Stages'),
        ...b.stages.map((st, i) => h('div', { class: 'row' }, stageInputs[i], h('small', { class: 'muted' }, st.triggersAgent ? '⚡ starts agent' : st.isAutoReview ? '🤖 automated review' : st.isReview ? 'review' : st.isDone ? 'done' : '')))
      )
    ],
    async () => {
      const s: BoardSnapshot = await req('board.update', {
        boardId: b.id,
        patch: { name: name.value.trim(), vaultPath: vault.value.trim(), showPacks: packs.checked, autoStart: autoStart.checked, defaultApproval: approvalSel.value as ApprovalMode, reviewer: { agent: rAgent.value, model: rModel.value.trim(), effort: rEffort.value, maxRounds: Number(rRounds.value) }, labels: labels.map((l) => ({ ...l, name: l.name.trim() })).filter((l) => l.name), projectId: project.value || null, defaultAgent: agent.value, stages: b.stages.map((st, i) => ({ ...st, name: stageInputs[i].value.trim() || st.name })) }
      })
      setSnap(s, true)
    }
  )
}

await load()
