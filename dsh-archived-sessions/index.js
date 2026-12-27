/**
 * Archived Sessions — Host half of the `dsh-archived-sessions` bundle.
 *
 * DSH archives a Session by moving its id into the Workspace registry's
 * global archive set; the log, projection cache, and workspace accounting all
 * stay in place. DSH itself ships no deletion API, so this Host half gives the
 * Settings page the two operations that need authoritative Host state:
 *
 * - `unarchive` — put one archived Session back into the sidebar through the
 *   public registry method (the workspace feed then pushes the new archive
 *   set to every connected page).
 * - `delete` — permanently remove archived Sessions: delete the Session log
 *   directory and the projection-cache record, then clean the workspace
 *   accounting and pin set through the registry's public mutation methods.
 *   The archive id stays as a process-local deletion tombstone so a cached or
 *   resident Session cannot reappear under Ungrouped; a cold-start reconcile
 *   clears that marker once no live remnant can expose it. Only ids currently
 *   in the archive set can be deleted from Settings.
 *
 * A Session that was opened in this Host process stays resident in memory
 * (its Agent is owned by the session API for the whole process lifetime);
 * no public API releases it. Deletion therefore completes in this process:
 * any running turn is cancelled and awaited, the Session's buffered events are
 * pushed through `sessions.flush()` so the still-open write handle holds
 * nothing a later shutdown drain could rewrite to the path just removed, and
 * the durable data is deleted. The memory remnant stays hidden and unusable:
 * its archive tombstone keeps it out of Ungrouped and `agent/pre-step` rejects
 * every later turn. `api-session/removed` also drops the Client's cached row,
 * so no restart is needed to finish the visible deletion.
 *
 * The operations are exposed as same-origin HTTP routes under
 * `/plugin-archived-sessions/api` because a plain-JavaScript third-party
 * bundle has no generated Remote namespace; the browser half fetches them.
 *
 * @module dsh-archived-sessions
 */

import { readdir, rm, stat } from 'node:fs/promises'
import { homedir } from 'node:os'
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'

/** Browser API path prefix owned by this bundle (one `prefix` webServer route). */
export const API_PREFIX = '/plugin-archived-sessions/api'

/** Request bodies are short arrays of ids; anything larger is a mistake. */
const MAX_BODY_BYTES = 64 * 1024

/** Session ids are path-safe by construction; refuse anything that is not. */
const SESSION_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/

/** Upper bound on waiting for a cancelled Agent to reach idle before deletion. */
const QUIESCE_TIMEOUT_MS = 3000

/**
 * One HTTP-facing failure with a stable machine code.
 */
class ApiError extends Error {
  /**
   * @param status - HTTP status code to answer with.
   * @param code - stable machine-readable error code.
   * @param message - human-readable explanation for the page.
   */
  constructor(status, code, message) {
    super(message)
    this.name = 'ApiError'
    this.status = status
    this.code = code
  }
}

/**
 * Resolve the Harness home exactly the way the shipped composition does:
 * `$DSH_HOME` when set, otherwise the default `~/.dsh`.
 * @returns {string} absolute Harness home directory.
 */
function resolveDshHome() {
  const configured = process.env.DSH_HOME
  if (typeof configured === 'string' && configured.trim() !== '') return configured
  return join(homedir(), '.dsh')
}

/**
 * The one safe path segment a Session id contributes to its log directory.
 * Mirrors the current JSONL persistence layout: safe ASCII stays literal and
 * every other UTF-16 code unit uses its `~XXXX` escape (so `:` becomes `~003A`).
 * @param {string} value - raw segment.
 * @returns {string} path-safe segment.
 */
function encodeSegment(value) {
  let out = ''
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index)
    const character = String.fromCharCode(code)
    out += character !== '~' && /^[A-Za-z0-9._-]$/.test(character)
      ? character
      : `~${code.toString(16).toUpperCase().padStart(4, '0')}`
  }
  return out
}

/**
 * Promote one raw JSON session id into a validated id.
 * @param {unknown} value - untrusted request value.
 * @returns {string} the validated Session id.
 * @throws {ApiError} when the value is missing or not a safe Session id.
 */
function requireSessionId(value) {
  if (typeof value !== 'string' || !SESSION_ID_PATTERN.test(value)) {
    throw new ApiError(400, 'bad-request', `invalid Session id: ${JSON.stringify(value)}`)
  }
  return value
}

/**
 * Promote a request field into a de-duplicated list of validated Session ids.
 * @param {unknown} value - untrusted request value.
 * @returns {string[]} validated ids in request order.
 * @throws {ApiError} when the field is absent or not an array of ids.
 */
function requireSessionIds(value) {
  if (!Array.isArray(value)) throw new ApiError(400, 'bad-request', 'sessionIds must be an array of Session ids')
  const seen = new Set()
  const ids = []
  for (const item of value) {
    const id = requireSessionId(item)
    if (seen.has(id)) continue
    seen.add(id)
    ids.push(id)
  }
  if (ids.length === 0) throw new ApiError(400, 'bad-request', 'at least one Session id is required')
  return ids
}

/**
 * Read and parse a bounded JSON request body.
 * @param {import('node:http').IncomingMessage} request - the HTTP request.
 * @returns {Promise<Record<string, unknown>>} the parsed JSON object.
 * @throws {ApiError} for an oversized or malformed body.
 */
async function readJsonBody(request) {
  const chunks = []
  let size = 0
  for await (const chunk of request) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
    size += buffer.byteLength
    if (size > MAX_BODY_BYTES) throw new ApiError(413, 'payload-too-large', 'request body is too large')
    chunks.push(buffer)
  }
  if (size === 0) return {}
  let parsed
  try {
    parsed = JSON.parse(Buffer.concat(chunks).toString('utf8'))
  } catch {
    throw new ApiError(400, 'bad-request', 'request body is not valid JSON')
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new ApiError(400, 'bad-request', 'request body must be a JSON object')
  }
  return parsed
}

/**
 * Write one JSON response.
 * @param {import('node:http').ServerResponse} response - the HTTP response.
 * @param {number} status - HTTP status code.
 * @param {unknown} body - JSON-serializable payload.
 */
function sendJson(response, status, body) {
  const text = JSON.stringify(body)
  response.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    'content-length': Buffer.byteLength(text),
  })
  response.end(text)
}

/**
 * Read one lower-cased header value.
 * @param {import('node:http').IncomingMessage} request - the HTTP request.
 * @param {string} name - lower-case header name.
 * @returns {string | undefined} the header value when it is a single string.
 */
function headerValue(request, name) {
  const value = request.headers[name]
  return typeof value === 'string' ? value : undefined
}

/**
 * Normalize a Host/authority string (or full URL when `allowUrl` is true)
 * into `hostname` and `host`.
 * @param {string} authority - `host` header, trusted-host entry, or advertised URL.
 * @param {{ allowUrl?: boolean }} [options] - whether full `http(s)://` URLs are accepted.
 * @returns {{ hostname: string, host: string } | undefined} parsed authority.
 */
function parseAuthority(authority, { allowUrl = false } = {}) {
  try {
    const hasScheme = /^https?:\/\//i.test(authority)
    if (!allowUrl && (hasScheme || /[\s/?#@]/.test(authority))) return undefined
    const url = new URL(hasScheme ? authority : `http://${authority}`)
    return { hostname: url.hostname, host: url.host }
  } catch {
    return undefined
  }
}

/**
 * Whether a hostname names the local loopback authority.
 * @param {string} hostname - parsed hostname.
 * @returns {boolean} true for `localhost`, `[::1]`, or `127.0.0.0/8`.
 */
function isLoopbackHostname(hostname) {
  if (hostname === 'localhost' || hostname === '[::1]' || hostname === '::1') return true
  const parts = hostname.split('.')
  return parts.length === 4 && parts[0] === '127' && parts.every((part) => /^\d{1,3}$/.test(part) && Number(part) <= 255)
}

/**
 * The non-loopback authorities this deployment serves, from the Host's
 * `connection.trustedHosts` (optional service) and the advertised Web URL.
 * @param {import('@deepseek-ai/cordis').Context} ctx - Host plugin context.
 * @returns {Set<string>} lower-cased `host` and `hostname` spellings.
 */
function trustedAuthorities(ctx) {
  const allowed = new Set()
  const remember = (value) => {
    if (typeof value !== 'string' || value.trim() === '') return
    const parsed = parseAuthority(value.trim(), { allowUrl: true })
    if (parsed === undefined) return
    allowed.add(parsed.host.toLowerCase())
    allowed.add(parsed.hostname.toLowerCase())
  }
  try {
    const connection = ctx.get('connection')
    const hosts = Array.isArray(connection?.trustedHosts) ? connection.trustedHosts : []
    for (const entry of hosts) remember(entry)
  } catch {
    /* An absent or still-initializing optional service narrows the fence to loopback. */
  }
  try {
    const webApp = ctx.get('webApp')
    remember(webApp?.getAdvertisedUrl?.())
  } catch {
    /* Advertised URL is unavailable before listen; loopback still works. */
  }
  return allowed
}

/**
 * Browser-trust fence for the bundle's routes, following the Host's own `/api`
 * rule: the request authority must be loopback or a declared trusted host, a
 * browser must not call it cross-site, and a stated Origin must match the Host.
 * @param {import('@deepseek-ai/cordis').Context} ctx - Host plugin context.
 * @param {import('node:http').IncomingMessage} request - the HTTP request.
 * @returns {boolean} whether the request may reach the routes.
 */
function isTrustedRequest(ctx, request) {
  const host = headerValue(request, 'host')
  let parsedHost
  if (host !== undefined && host !== '') {
    parsedHost = parseAuthority(host)
    if (parsedHost === undefined) return false
    const allowed = trustedAuthorities(ctx)
    const trusted = isLoopbackHostname(parsedHost.hostname)
      || allowed.has(parsedHost.host.toLowerCase())
      || allowed.has(parsedHost.hostname.toLowerCase())
    if (!trusted) return false
  }
  if (headerValue(request, 'sec-fetch-site') === 'cross-site') return false
  const origin = headerValue(request, 'origin')
  if (origin !== undefined && origin !== '') {
    if (parsedHost === undefined) return false
    try {
      const originUrl = new URL(origin)
      const normalizedHost = originUrl.protocol === 'https:' && parsedHost.host.endsWith(':443')
        ? parsedHost.host.slice(0, -4)
        : parsedHost.host
      return originUrl.host.toLowerCase() === normalizedHost.toLowerCase()
    } catch {
      return false
    }
  }
  return true
}

/**
 * The Host's in-memory Session store, when the composition mounts one.
 * @param {import('@deepseek-ai/cordis').Context} ctx - Host plugin context.
 * @returns {{ get(id: string): unknown } | undefined} Session store face.
 */
function sessionStoreOf(ctx) {
  const sessions = ctx.get('sessions')
  return typeof sessions?.get === 'function' ? sessions : undefined
}

/**
 * The live Agent for one Session id, when this process has one.
 * @param {import('@deepseek-ai/cordis').Context} ctx - Host plugin context.
 * @param {string} sessionId - Session id.
 * @returns {any} the live Agent, or undefined.
 */
function agentOf(ctx, sessionId) {
  const agents = ctx.get('agents')
  if (typeof agents?.get !== 'function') return undefined
  try {
    return agents.get(sessionId)
  } catch {
    return undefined
  }
}

/**
 * Whether the id is resident in this process (attached Session or live Agent).
 * DSH keeps every Session opened through the Web API resident for the whole
 * process lifetime; its Agent itself owns the Session write handle.
 * @param {import('@deepseek-ai/cordis').Context} ctx - Host plugin context.
 * @param {string} sessionId - Session id.
 * @returns {boolean} whether the id is live in memory.
 */
function isLive(ctx, sessionId) {
  return sessionStoreOf(ctx)?.get(sessionId) !== undefined || agentOf(ctx, sessionId) !== undefined
}

/**
 * Whether the live Agent for one Session is executing a turn.
 * @param {import('@deepseek-ai/cordis').Context} ctx - Host plugin context.
 * @param {string} sessionId - Session id.
 * @returns {boolean} true while the Agent reports `running`.
 */
function isAgentRunning(ctx, sessionId) {
  return agentOf(ctx, sessionId)?.status === 'running'
}

/**
 * Cancel any running turn of one Session and wait (bounded) until idle.
 * Archiving already stops work for archived Sessions; this covers descendants
 * that were never archived, whose live Agent could still be mid-turn when
 * their files are deleted.
 * @param {import('@deepseek-ai/cordis').Context} ctx - Host plugin context.
 * @param {string} sessionId - Session id.
 * @returns {Promise<void>} resolution once idle, cancelled, or the bound elapsed.
 */
async function quiesceAgent(ctx, sessionId) {
  const agent = agentOf(ctx, sessionId)
  if (agent === undefined || agent.status !== 'running') return
  try {
    if (typeof agent.cancel === 'function') agent.cancel({ kind: 'user' })
  } catch {
    /* A failed cancel still leaves the plugin's gate holding; deletion proceeds. */
  }
  if (typeof agent.whenIdle !== 'function') return
  await Promise.race([
    Promise.resolve(agent.whenIdle()).catch(() => undefined),
    new Promise((resolve) => {
      const timer = setTimeout(resolve, QUIESCE_TIMEOUT_MS)
      if (typeof timer.unref === 'function') timer.unref()
    }),
  ])
}

/**
 * Push every buffered event of one live Session through the durability barrier
 * BEFORE its log is deleted. The write handle batches live events and drains
 * them again from `close()`, which DSH runs when the Agent tears down; flushing
 * first leaves that drain with nothing to write, so a deleted Session cannot
 * reappear on disk when the process later shuts down.
 * @param {import('@deepseek-ai/cordis').Context} ctx - Host plugin context.
 * @param {string} sessionId - Session id.
 * @returns {Promise<void>} resolution after the barrier settles (success or not).
 */
async function flushSession(ctx, sessionId) {
  const sessions = sessionStoreOf(ctx)
  const session = sessions?.get(sessionId)
  if (session === undefined || typeof sessions?.flush !== 'function') return
  try {
    await sessions.flush(session)
  } catch (error) {
    /* The files are deleted either way; a partial drain only risks a stray rewrite. */
    ctx.logger.warn(`archived-sessions: could not flush "${sessionId}" before deleting its log: ${String(error)}`)
  }
}

/**
 * Every existing Session log directory for one id under the configured
 * Session root. Ids are unique, so at most one directory normally matches,
 * but every project directory is checked so a recorded-cwd mismatch cannot
 * leave the log behind.
 * @param {string} sessionsRoot - absolute `<DSH_HOME>/sessions`.
 * @param {string} sessionId - the Session to locate.
 * @returns {Promise<string[]>} absolute Session directories on disk.
 */
async function findSessionDirectories(sessionsRoot, sessionId) {
  const segments = new Set([sessionId, encodeSegment(sessionId)])
  let entries
  try {
    entries = await readdir(sessionsRoot, { withFileTypes: true })
  } catch {
    return []
  }
  const matches = []
  for (const entry of entries) {
    if (!entry.isDirectory()) continue
    for (const segment of segments) {
      const candidate = join(sessionsRoot, entry.name, segment)
      if (matches.includes(candidate)) continue
      try {
        if ((await stat(candidate)).isDirectory()) matches.push(candidate)
      } catch {
        /* A project directory that does not own this Session. */
      }
    }
  }
  return matches
}

/**
 * The Host session-persistence service when this composition mounts one.
 * @param {import('@deepseek-ai/cordis').Context} ctx - Host plugin context.
 * @returns {{ stat: Function, list?: Function } | undefined} persistence service face.
 */
function persistenceOf(ctx) {
  const persistence = ctx.get('sessionPersistence')
  return typeof persistence?.stat === 'function' ? persistence : undefined
}

/**
 * Whether the durable Session log still exists on disk. Live Sessions are
 * checked separately so a resident memory remnant is not mistaken for disk.
 * @param {import('@deepseek-ai/cordis').Context} ctx - Host plugin context.
 * @param {string} sessionId - Session id.
 * @returns {Promise<boolean>} true when Session storage exists on disk.
 */
async function sessionLogPresent(ctx, sessionId) {
  const persistence = persistenceOf(ctx)
  if (persistence !== undefined) return (await persistence.stat(sessionId)) !== undefined
  return (await findSessionDirectories(join(resolveDshHome(), 'sessions'), sessionId)).length > 0
}

/**
 * Whether one resolved directory is a Session leaf below `$DSH_HOME/sessions`,
 * never the sessions root or a project directory itself.
 * @param {string} home - resolved Harness home.
 * @param {string} directory - absolute candidate directory.
 * @returns {boolean} safe Session directory candidate.
 */
function isSessionDirectory(home, directory) {
  const root = resolve(home, 'sessions')
  const rel = relative(root, resolve(directory))
  if (rel === '' || rel.startsWith('..') || isAbsolute(rel)) return false
  return rel.split(sep).filter(Boolean).length >= 2
}

/**
 * Locate everything the plugin may remove for one Session: the session log
 * directory reported by session persistence, plus any directory the fallback
 * layout scan finds. Projection cache is tracked separately because the
 * official DSH 0.4 deletion API removes session history and workspace state,
 * while this plugin clears the cache record afterwards.
 * @param {import('@deepseek-ai/cordis').Context} ctx - Host plugin context.
 * @param {string} home - resolved Harness home.
 * @param {string} sessionId - Session id.
 * @returns {Promise<{ directories: string[], cachePath: string, cachePresent: boolean, bytes: number }>} storage plan.
 */
async function planSessionStorage(ctx, home, sessionId) {
  const directories = new Set()
  const persistence = persistenceOf(ctx)
  if (persistence !== undefined) {
    try {
      const snapshot = await persistence.stat(sessionId)
      const location = snapshot?.location
      if (location?.kind === 'jsonl' && typeof location.path === 'string') {
        const directory = resolve(dirname(location.path))
        if (isSessionDirectory(home, directory)) directories.add(directory)
      }
    } catch (error) {
      ctx.logger.warn(`archived-sessions: could not inspect persistence for "${sessionId}": ${String(error)}`)
    }
  }
  for (const directory of await findSessionDirectories(join(home, 'sessions'), sessionId)) {
    directories.add(directory)
  }
  let bytes = 0
  for (const directory of directories) bytes += await pathBytes(directory)
  const cachePath = join(home, 'storages', 'session_projcache', 'sessions', `${sessionId}.json`)
  let cachePresent = false
  try {
    const info = await stat(cachePath)
    if (info.isFile()) {
      cachePresent = true
      bytes += info.size
    }
  } catch {
    /* No projection cache record for this Session. */
  }
  return { directories: [...directories], cachePath, cachePresent, bytes }
}

/**
 * Remove the Session leaf directories and projection cache described by a plan.
 * @param {{ directories: string[], cachePath: string, cachePresent: boolean, bytes: number }} plan - storage plan.
 * @returns {Promise<{ bytes: number, removed: number }>} freed bytes and removed path count.
 */
async function removeSessionStorage(plan) {
  let removed = 0
  for (const directory of plan.directories) {
    await rm(directory, { recursive: true, force: true })
    removed += 1
  }
  if (plan.cachePresent) {
    await rm(plan.cachePath, { force: true })
    removed += 1
  }
  return { bytes: plan.bytes, removed }
}

/**
 * Total byte size of one file or directory tree.
 * @param {string} path - absolute path.
 * @returns {Promise<number>} summed byte size; unreadable entries count as 0.
 */
async function pathBytes(path) {
  let info
  try {
    info = await stat(path)
  } catch {
    return 0
  }
  if (info.isFile()) return info.size
  if (!info.isDirectory()) return 0
  let total = 0
  let entries
  try {
    entries = await readdir(path, { withFileTypes: true })
  } catch {
    return 0
  }
  for (const entry of entries) total += await pathBytes(join(path, entry.name))
  return total
}

/**
 * Delete one Session's persisted projection-cache record.
 * @param {string} home - resolved Harness home.
 * @param {string} sessionId - Session id.
 * @returns {Promise<{ removed: boolean, bytes: number, path: string }>} outcome.
 */
async function removeProjectionCache(home, sessionId) {
  const path = join(home, 'storages', 'session_projcache', 'sessions', `${sessionId}.json`)
  let info
  try {
    info = await stat(path)
  } catch {
    return { removed: false, bytes: 0, path }
  }
  if (info.isFile() !== true) return { removed: false, bytes: 0, path }
  await rm(path, { force: true })
  return { removed: true, bytes: info.size, path }
}

/**
 * Announce a removed Session to Client listeners. Cordis 4 executes every
 * listener and throws an aggregated error if any fails; isolating that error
 * keeps durable cleanup and reconcile from aborting mid-flight.
 * @param {import('@deepseek-ai/cordis').Context} ctx - Host plugin context.
 * @param {string} sessionId - removed Session id.
 */
function emitSessionRemoved(ctx, sessionId) {
  try {
    ctx.emit('api-session/removed', sessionId)
  } catch (error) {
    ctx.logger?.warn?.(`archived-sessions: failed to announce removal of "${sessionId}": ${String(error)}`)
  }
}

/**
 * Collect the canonical deletion set rooted at `rootId`: the root followed by
 * durable `subagent` and `side` descendants. Ordinary forks and `rewind`
 * children are excluded, matching DSH 0.4's WorkspaceRegistry.deleteSession.
 * @param {import('@deepseek-ai/cordis').Context} ctx - Host plugin context.
 * @param {string} rootId - validated root Session id.
 * @returns {Promise<string[]>} root first, then descendants in breadth-first order.
 */
async function collectDeletionIds(ctx, rootId) {
  const headers = new Map()
  const sessions = ctx.get('sessions')
  if (typeof sessions?.list === 'function') {
    try {
      for (const session of sessions.list()) {
        const header = session?.header
        if (header?.id !== undefined) headers.set(String(header.id), header)
      }
    } catch (error) {
      ctx.logger.warn(`archived-sessions: could not list live sessions: ${String(error)}`)
    }
  }
  const persistence = persistenceOf(ctx)
  let listed = false
  if (typeof persistence?.list === 'function') {
    try {
      for (const snapshot of await persistence.list()) {
        const header = snapshot?.header
        if (header?.id !== undefined) headers.set(String(header.id), header)
      }
      listed = true
    } catch (error) {
      ctx.logger.warn(`archived-sessions: could not list persisted sessions: ${String(error)}`)
    }
  }
  const children = new Map()
  for (const header of headers.values()) {
    if (header.parentSession === undefined) continue
    if (header.origin !== 'subagent' && header.origin !== 'side') continue
    const parentId = String(header.parentSession)
    const siblings = children.get(parentId) ?? []
    siblings.push(String(header.id))
    children.set(parentId, siblings)
  }
  if (!listed && typeof ctx.get('subagents')?.listDescendants === 'function') {
    try {
      for (const entry of await ctx.get('subagents').listDescendants(rootId)) {
        if (entry?.kind !== 'child') continue
        const parentId = String(entry.parentId ?? rootId)
        const siblings = children.get(parentId) ?? []
        const childId = String(entry.id)
        if (!siblings.includes(childId)) siblings.push(childId)
        children.set(parentId, siblings)
      }
    } catch (error) {
      ctx.logger.warn(`archived-sessions: could not list subagent descendants: ${String(error)}`)
    }
  }
  const collected = [rootId]
  const seen = new Set(collected)
  for (let index = 0; index < collected.length; index += 1) {
    for (const childId of children.get(collected[index]) ?? []) {
      if (seen.has(childId)) continue
      seen.add(childId)
      collected.push(childId)
    }
  }
  return collected
}

/**
 * Delete a cold Session through DSH 0.4's WorkspaceRegistry.deleteSession, which
 * also removes its subagent/side descendants, durable locks, accounting and
 * archive state. Projection cache cleanup and the Client catalog notification
 * remain this plugin's responsibility because the built-in API owns persistence
 * and Workspace state, not the browser-facing projection and event stream.
 * @param {import('@deepseek-ai/cordis').Context} ctx - Host plugin context.
 * @param {any} registry - Host workspace registry.
 * @param {string} rootId - validated root Session id.
 * @param {string[]} expectedIds - root plus collected descendants.
 * @returns {Promise<Record<string, unknown>[]>} per-Session outcomes.
 */
async function deleteUsingRegistry(ctx, registry, rootId, expectedIds) {
  const home = resolveDshHome()
  const plans = new Map()
  for (const id of expectedIds) plans.set(id, await planSessionStorage(ctx, home, id))
  const returned = await registry.deleteSession(rootId)
  const removedIds = Array.isArray(returned) && returned.length > 0 ? returned.map(String) : expectedIds
  const results = []
  for (const id of removedIds) {
    const plan = plans.get(id)
    const cache = await removeProjectionCache(home, id)
    const removedCount = (plan?.directories.length ?? 0) + (cache.removed ? 1 : 0)
    emitSessionRemoved(ctx, id)
    results.push({ sessionId: id, ok: true, bytes: plan?.bytes ?? 0, removed: removedCount, resident: false })
  }
  return results
}

/**
 * Delete Sessions that cannot go through WorkspaceRegistry.deleteSession:
 * a resident root still owns its JSONL writer until process restart, and the
 * Settings dialog can explicitly exclude descendants. This path archives first,
 * gates resident remnants with process-local tombstones, cancels and flushes
 * live Agents, removes modern storage directories plus projection caches,
 * detaches workspace accounting/pins, and broadcasts api-session/removed.
 * @param {import('@deepseek-ai/cordis').Context} ctx - Host plugin context.
 * @param {any} registry - Host workspace registry.
 * @param {string} rootId - validated root Session id.
 * @param {string[]} ids - Sessions to remove (root first).
 * @param {Set<string>} deleted - process-local deletion tombstones.
 * @returns {Promise<Record<string, unknown>[]>} per-Session outcomes.
 */
async function deleteManually(ctx, registry, rootId, ids, deleted) {
  const uniqueIds = [...new Set(ids)]
  for (const id of uniqueIds) {
    if (!registry.archivedSessionIds.some((rawId) => String(rawId) === id)) {
      await registry.archiveSession(id, { stopActivity: true })
    }
  }
  const live = new Map(uniqueIds.map((id) => [id, isLive(ctx, id)]))
  const keepTombstones = [...live.values()].some(Boolean)
  const newTombstones = []
  if (keepTombstones) {
    for (const id of uniqueIds) {
      if (deleted.has(id)) continue
      deleted.add(id)
      newTombstones.push(id)
    }
  }
  const home = resolveDshHome()
  const touchedIds = new Set()
  try {
    for (const id of uniqueIds) {
      if (!live.get(id)) continue
      await quiesceAgent(ctx, id)
      await flushSession(ctx, id)
    }
    const results = []
    for (const id of uniqueIds) {
      const plan = await planSessionStorage(ctx, home, id)
      const { bytes, removed } = await removeSessionStorage(plan)
      if (removed > 0) touchedIds.add(id)
      for (const workspace of registry.list()) await workspace.detachSession(id)
      await registry.unpinSession(id)
      if (!keepTombstones) await registry.unarchiveSession(id)
      emitSessionRemoved(ctx, id)
      results.push({ sessionId: id, ok: true, bytes, removed, resident: live.get(id) === true })
    }
    return results
  } catch (error) {
    for (const id of touchedIds) emitSessionRemoved(ctx, id)
    if (keepTombstones) {
      for (const id of newTombstones) if (!touchedIds.has(id)) deleted.delete(id)
    }
    throw error
  }
}
/**
 * Reconcile one archive record whose log is gone. Live and previously deleted
 * ids keep their tombstone; other stale ids are unarchived after cache removal.
 * @param {import('@deepseek-ai/cordis').Context} ctx - Host plugin context.
 * @param {string} sessionId - archived Session id without a log.
 * @param {Set<string>} deleted - process-local deletion tombstones.
 * @returns {Promise<Record<string, unknown>>} hidden status entry.
 */
async function reconcileMissingArchive(ctx, sessionId, deleted) {
  const live = isLive(ctx, sessionId)
  if (live) deleted.add(sessionId)
  emitSessionRemoved(ctx, sessionId)
  if (!live && !deleted.has(sessionId)) {
    await ctx.get('workspaceRegistry').unarchiveSession(sessionId)
  }
  await removeProjectionCache(resolveDshHome(), sessionId)
  return { sessionId, present: false, live, running: isAgentRunning(ctx, sessionId) }
}

/**
 * Reconcile every archive record whose log is already gone.
 * @param {import('@deepseek-ai/cordis').Context} ctx - Host plugin context.
 * @param {Set<string>} deleted - process-local deletion tombstones.
 * @returns {Promise<number>} number of records cleaned.
 */
async function reconcileArchivedSessions(ctx, deleted) {
  const registry = ctx.get('workspaceRegistry')
  if (registry === undefined) return 0
  let cleaned = 0
  for (const rawId of [...registry.archivedSessionIds]) {
    const sessionId = String(rawId)
    let present = true
    try {
      present = await sessionLogPresent(ctx, sessionId)
    } catch (error) {
      ctx.logger.warn(`archived-sessions: could not check archived Session "${sessionId}": ${String(error)}`)
    }
    if (present) continue
    try {
      await reconcileMissingArchive(ctx, sessionId, deleted)
      cleaned += 1
    } catch (error) {
      ctx.logger.warn(`archived-sessions: could not clear stale archive record "${sessionId}": ${String(error)}`)
    }
  }
  if (cleaned > 0) ctx.logger.info(`archived-sessions: reconciled ${cleaned} archived Session record(s) whose log was already deleted`)
  return cleaned
}

/**
 * `GET /ping`: proves the Host half is mounted and reports the live count.
 * @param {import('@deepseek-ai/cordis').Context} ctx - Host plugin context.
 * @returns {Record<string, unknown>} small diagnostic payload.
 */
function handlePing(ctx) {
  const registry = ctx.get('workspaceRegistry')
  return {
    name: 'dsh-archived-sessions',
    archivedCount: registry === undefined ? 0 : registry.archivedSessionIds.length,
  }
}

/**
 * `GET /status`: the authoritative existence/liveness view of the archive set.
 * @param {import('@deepseek-ai/cordis').Context} ctx - Host plugin context.
 * @param {Set<string>} deleted - process-local deletion tombstones.
 * @returns {Promise<Record<string, unknown>>} archived entries.
 */
async function handleStatus(ctx, deleted) {
  const registry = ctx.get('workspaceRegistry')
  if (registry === undefined) throw new ApiError(503, 'unavailable', 'the workspace registry is unavailable in this Host')
  const entries = []
  for (const rawId of [...registry.archivedSessionIds]) {
    const sessionId = String(rawId)
    let present
    try {
      present = await sessionLogPresent(ctx, sessionId)
    } catch (error) {
      ctx.logger.warn(`archived-sessions: could not check archived Session "${sessionId}": ${String(error)}`)
      entries.push({ sessionId, present: true, live: isLive(ctx, sessionId), running: isAgentRunning(ctx, sessionId) })
      continue
    }
    if (present) {
      entries.push({
        sessionId,
        present: true,
        live: isLive(ctx, sessionId),
        running: isAgentRunning(ctx, sessionId),
      })
      continue
    }
    try {
      entries.push(await reconcileMissingArchive(ctx, sessionId, deleted))
    } catch (error) {
      ctx.logger.warn(`archived-sessions: could not clear stale archive record "${sessionId}": ${String(error)}`)
      entries.push({
        sessionId,
        present: false,
        live: isLive(ctx, sessionId),
        running: isAgentRunning(ctx, sessionId),
      })
    }
  }
  return { entries }
}

/**
 * `POST /unarchive`: restore one archived Session to the sidebar.
 * @param {import('@deepseek-ai/cordis').Context} ctx - Host plugin context.
 * @param {Record<string, unknown>} body - the request body.
 * @returns {Promise<Record<string, unknown>>} the restored id.
 */
async function handleUnarchive(ctx, body, deleted) {
  const registry = ctx.get('workspaceRegistry')
  if (registry === undefined) throw new ApiError(503, 'unavailable', 'the workspace registry is unavailable in this Host')
  const sessionId = requireSessionId(body.sessionId)
  if (!registry.archivedSessionIds.some((rawId) => String(rawId) === sessionId)) {
    throw new ApiError(409, 'not-archived', `Session ${sessionId} is not archived`)
  }
  if (deleted.has(sessionId) || !(await sessionLogPresent(ctx, sessionId))) {
    throw new ApiError(409, 'deleted', `Session ${sessionId} was deleted permanently and cannot be restored`)
  }
  await registry.unarchiveSession(sessionId)
  return { sessionId }
}

/**
 * `POST /delete`: permanently delete archived Sessions, optionally together
 * with their durable subagent descendants. `allowUnarchived` serves the
 * sidebar menu row, which deletes the Session it was opened on: those ids are
 * archived (with `stopActivity`) immediately before deletion, so the same
 * gated, restart-free path applies and the Settings page keeps its archive-only
 * guard.
 * @param {import('@deepseek-ai/cordis').Context} ctx - Host plugin context.
 * @param {Record<string, unknown>} body - the request body.
 * @param {Set<string>} deleted - process-local deletion tombstones.
 * @returns {Promise<Record<string, unknown>>} per-Session outcomes.
 */
async function handleDelete(ctx, body, deleted) {
  const registry = ctx.get('workspaceRegistry')
  if (registry === undefined) throw new ApiError(503, 'unavailable', 'the workspace registry is unavailable in this Host')
  const rootIds = requireSessionIds(body.sessionIds)
  const allowUnarchived = body.allowUnarchived === true
  const includeDescendants = body.includeDescendants === true
  const archived = new Set(registry.archivedSessionIds.map(String))
  const rejected = rootIds.filter((id) => !archived.has(id))
  if (rejected.length > 0 && !allowUnarchived) {
    throw new ApiError(409, 'not-archived', `refusing to delete Sessions that are not archived: ${rejected.join(', ')}`)
  }
  const results = []
  for (const rootId of rootIds) {
    try {
      if (!registry.archivedSessionIds.some((rawId) => String(rawId) === rootId)) {
        await registry.archiveSession(rootId, { stopActivity: true })
      }
      const ids = includeDescendants ? await collectDeletionIds(ctx, rootId) : [rootId]
      const useRegistryDelete = includeDescendants
        && !isLive(ctx, rootId)
        && typeof registry.deleteSession === 'function'
      if (!useRegistryDelete) {
        results.push(...await deleteManually(ctx, registry, rootId, ids, deleted))
        continue
      }
      try {
        results.push(...await deleteUsingRegistry(ctx, registry, rootId, ids))
      } catch (error) {
        if (error instanceof Error && error.name === 'SessionAlreadyOwnedError') {
          results.push(...await deleteManually(ctx, registry, rootId, ids, deleted))
        } else {
          throw error
        }
      }
    } catch (error) {
      results.push({
        sessionId: rootId,
        ok: false,
        code: error instanceof ApiError ? error.code : 'delete-failed',
        message: error instanceof Error ? error.message : String(error),
      })
    }
  }
  return { results, warnings: [] }
}

/**
 * Dispatch one request under {@link API_PREFIX}.
 * @param {import('@deepseek-ai/cordis').Context} ctx - Host plugin context.
 * @param {import('node:http').IncomingMessage} request - the HTTP request.
 * @param {import('node:http').ServerResponse} response - the HTTP response.
 * @param {Set<string>} deleted - process-local deletion tombstones.
 * @returns {Promise<void>} resolution once the response is written.
 */
async function handleRequest(ctx, request, response, deleted) {
  let pathname
  try {
    pathname = new URL(request.url ?? '/', 'http://dsh.internal').pathname
  } catch {
    sendJson(response, 400, { ok: false, error: { code: 'bad-request', message: 'malformed request URL' } })
    return
  }
  if (!isTrustedRequest(ctx, request)) {
    sendJson(response, 403, { ok: false, error: { code: 'forbidden', message: 'request refused by the browser-trust fence' } })
    return
  }
  const route = pathname.slice(API_PREFIX.length) || '/'
  try {
    if (route === '/ping' || route === '/status') {
      if (request.method !== 'GET' && request.method !== 'HEAD') {
        response.writeHead(405, { allow: 'GET, HEAD' })
        response.end()
        return
      }
      const value = route === '/ping' ? handlePing(ctx) : await handleStatus(ctx, deleted)
      sendJson(response, 200, { ok: true, value })
      return
    }
    if (route === '/unarchive' || route === '/delete') {
      if (request.method !== 'POST') {
        response.writeHead(405, { allow: 'POST' })
        response.end()
        return
      }
      const body = await readJsonBody(request)
      const value = route === '/unarchive'
        ? await handleUnarchive(ctx, body, deleted)
        : await handleDelete(ctx, body, deleted)
      sendJson(response, 200, { ok: true, value })
      return
    }
    sendJson(response, 404, { ok: false, error: { code: 'not-found', message: `unknown route ${route}` } })
  } catch (error) {
    const status = error instanceof ApiError ? error.status : 500
    const code = error instanceof ApiError ? error.code : 'internal'
    const message = error instanceof Error ? error.message : String(error)
    sendJson(response, status, { ok: false, error: { code, message } })
  }
}

/**
 * Register the browser routes once the Web carrier service exists, repair
 * stale archive records once the registry is up, and gate the memory remnant
 * of every Session deleted in this process.
 * @param {import('@deepseek-ai/cordis').Context} ctx - Host plugin context.
 */
export function apply(ctx) {
  /** Deleted ids whose archive marker hides Client/Host remnants until a cold start. */
  const deleted = new Set()

  ctx.on('agent/pre-step', (payload, next) => {
    const id = payload?.agent?.id
    if (id !== undefined && id !== null && deleted.has(String(id)) && isLive(ctx, String(id))) {
      return Promise.resolve({ kind: 'reject' })
    }
    return next()
  })

  // The built-in Workspace restore action calls the registry directly rather
  // than this plugin's /unarchive route. The registry explicitly retains the
  // archive state when one of these listeners rejects, so use that public seam
  // to keep a deleted tombstone from being restored into Ungrouped.
  ctx.on('workspace/session-unarchiving', ({ sessionId }) => {
    const id = String(sessionId)
    if (deleted.has(id)) {
      throw new ApiError(409, 'deleted', `Session ${id} was deleted permanently and cannot be restored`)
    }
  })

  ctx.inject(['webServer'], (hostCtx) => {
    hostCtx.effect(
      () => hostCtx.webServer.register({
        kind: 'prefix',
        path: API_PREFIX,
        handler: (request, response) => handleRequest(hostCtx, request, response, deleted),
      }),
      'dsh-archived-sessions: browser api routes',
    )
    hostCtx.inject(['workspaceRegistry'], (registryCtx) => {
      void reconcileArchivedSessions(registryCtx, deleted).catch((error) => {
        registryCtx.logger.warn(`archived-sessions: startup reconcile failed: ${String(error)}`)
      })
    })
  })
}
