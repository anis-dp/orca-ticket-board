// Ticket dependencies: `dependsOn` holds ticket keys (any project, any pack). A dependency is met
// once that ticket is in a Done stage. Unmet dependencies block the agent start (unless the person
// starts it anyway) and make a ticket note's status `blocked` (letter `b`) while it waits.
import type { Board, Ticket } from '../protocol'
import { fail } from './store'

const isDone = (board: Board, t: Ticket) => !!board.stages.find((s) => s.id === t.stageId)?.isDone

/** Keys this ticket still waits on. A key no ticket on the board has (a closed pack, a typo) doesn't block. */
export function blockedBy(board: Board, tickets: Ticket[], t: Ticket): string[] {
  return t.dependsOn.filter((k) => {
    const dep = tickets.find((x) => x.key === k)
    return !!dep && !isDone(board, dep)
  })
}

/** Validates a new dependency list for `t`: known keys, not itself, no cycle. Returns it normalized. */
export function checkDeps(tickets: Ticket[], t: Ticket, deps: unknown): string[] {
  if (!Array.isArray(deps) || deps.length > 50) fail('dependsOn must be an array of at most 50 ticket keys')
  const keys = [...new Set(deps.map((d) => String(d).trim().toUpperCase()).filter(Boolean))]
  for (const k of keys) {
    if (k === t.key) fail(`${t.key} cannot depend on itself`)
    if (!tickets.some((x) => x.key === k)) fail(`No ticket ${k}`, 'not_found')
  }
  // A cycle exists when t is reachable from one of its new dependencies.
  const byKey = new Map(tickets.map((x) => [x.key, x]))
  const seen = new Set<string>()
  const walk = (k: string, path: string[]): void => {
    if (k === t.key) fail(`That makes a cycle: ${[t.key, ...path].join(' → ')}`, 'conflict')
    if (seen.has(k)) return
    seen.add(k)
    for (const next of byKey.get(k)?.dependsOn ?? []) walk(next, [...path, next])
  }
  for (const k of keys) walk(k, [k])
  return keys
}

/** Tickets that list `key` as a dependency. */
export const dependents = (tickets: Ticket[], key: string) => tickets.filter((x) => x.dependsOn.includes(key))
