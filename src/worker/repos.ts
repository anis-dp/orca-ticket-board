// A ticket's repos: the primary (where its agent starts) and linked repos agents add with add_repo
// when the work needs code there. Each repo may get its own worktree on a branch named after the
// ticket, and carries branch/PR/commit/issue links.
import type { Author, RepoLink, RepoLinkKind, Session, Ticket, TicketRepo } from '../protocol'
import { fail, text } from './store'
import type { Ctx } from './runs'

type WorkspaceRow = { id: string; kind: string; name: string; projectId?: string | null; path: string; branch: string | null; hostId: string | null; status?: { state: Session['state'] } }

export const listWorkspaces = async (ctx: Ctx): Promise<WorkspaceRow[]> =>
  ((await ctx.orca.host.call('workspace.list', { includeStatus: true })) as { workspaces: WorkspaceRow[] }).workspaces

/** A ticket's run and a workspace.list row may name the same worktree differently; compare loosely. */
export const sameWorkspace = (a: string, b: string) => a === b || a.endsWith(`:${b}`) || b.endsWith(`:${a}`)

export const LINK_KINDS: RepoLinkKind[] = ['branch', 'pr', 'commit', 'issue', 'other']

type Project = { id: string; name: string; path: string }

/** An Orca Git project by name or path (local first). Refuses with the command that registers it. */
export async function findProject(ctx: Ctx, repo: string): Promise<Project> {
  const { projects } = await ctx.orca.host.call('project.list', {})
  const norm = (p: string) => p.replace(/\/+$/, '')
  const git = projects.filter((p) => p.kind === 'git' && !p.hidden)
  const match = git.filter((p) => p.name === repo || norm(p.path) === norm(repo))
  const p = match.find((x) => !x.hostId || x.hostId === 'local') ?? match[0]
  if (!p) fail(`Orca has no Git project "${repo}". Ask the person to add it: orca repo add --path <path to ${repo}>`, 'not_found')
  return { id: p.id, name: p.name, path: p.path }
}

/** Path and branch Orca lists for a workspace (null when it is not listed yet). */
export async function worktreeOf(ctx: Ctx, workspaceId: string): Promise<{ path: string | null; branch: string | null }> {
  const row = (await listWorkspaces(ctx).catch(() => [])).find((w) => sameWorkspace(w.id, workspaceId))
  return { path: row?.path ?? null, branch: row?.branch ?? null }
}

export const repoOf = (t: Ticket, name: string) => t.repos.find((r) => r.name === name)

/** Adds the repo to the ticket (or returns the one it has). The primary is always first. */
export function upsertRepo(t: Ticket, r: Omit<TicketRepo, 'links'> & { links?: RepoLink[] }): TicketRepo {
  const have = repoOf(t, r.name)
  if (have) {
    Object.assign(have, { ...r, links: have.links, role: have.role === 'primary' ? 'primary' : r.role, reason: have.reason ?? r.reason })
    return have
  }
  const repo: TicketRepo = { links: [], ...r }
  if (repo.role === 'primary') t.repos.unshift(repo)
  else t.repos.push(repo)
  return repo
}

export function linkFrom(input: { kind?: unknown; url?: unknown; title?: unknown }, by: Author): RepoLink {
  const kind = LINK_KINDS.includes(input.kind as RepoLinkKind) ? (input.kind as RepoLinkKind) : fail(`kind must be one of ${LINK_KINDS.join(', ')}`)
  const url = text(input.url, 'url', 2000)
  if (!/^https?:\/\/\S+$/i.test(url)) fail('url must be an http(s) link')
  const title = text(input.title, 'title', 200, true)
  return { kind, url, ...(title ? { title } : {}), at: Date.now(), by }
}

export function addLink(repo: TicketRepo, link: RepoLink): void {
  const same = repo.links.findIndex((l) => l.url === link.url)
  if (same >= 0) repo.links[same] = link
  else repo.links.push(link)
}

/** Repos block for prompts and get_ticket. */
export function reposMarkdown(t: Ticket): string {
  if (!t.repos.length) return ''
  return t.repos
    .map((r) => {
      const where = [r.path && `path ${r.path}`, r.branch && `branch ${r.branch}`].filter(Boolean).join(', ')
      const links = r.links.map((l) => `${l.kind} ${l.url}`).join('; ')
      return `- ${r.name} (${r.role})${where ? `: ${where}` : ''}${r.reason ? ` — ${r.reason}` : ''}${links ? ` [${links}]` : ''}`
    })
    .join('\n')
}
