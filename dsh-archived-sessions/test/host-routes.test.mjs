// Integration test for dsh-archived-sessions on the DSH 0.4 Host contract.
// Runs the real plugin module against fake Context services and temporary
// DSH_HOME directories: cold Sessions use WorkspaceRegistry.deleteSession,
// resident Sessions retain the tombstone/flush fallback, and only subagent or
// side-conversation descendants join a deletion set.
import { mkdir, mkdtemp, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const PLUGIN = fileURLToPath(new URL('../index.js', import.meta.url))
const PREFIX = '/plugin-archived-sessions/api'
const plugin = await import(pathToFileURL(PLUGIN).href)

let failures = 0
function check(name, condition, detail) {
  if (condition) console.log('ok   ' + name)
  else {
    failures += 1
    console.log('FAIL ' + name + (detail === undefined ? '' : ' :: ' + JSON.stringify(detail)))
  }
}

async function pathExists(path) {
  try { await stat(path); return true } catch { return false }
}

async function makeHost(initial = {}) {
  const home = await mkdtemp(join(tmpdir(), 'dsh-archived-sessions-test-'))
  process.env.DSH_HOME = home
  const sessionsRoot = join(home, 'sessions')
  const projectDir = join(sessionsRoot, '--tmp-project--')
  const cacheDir = join(home, 'storages', 'session_projcache', 'sessions')
  await mkdir(projectDir, { recursive: true })
  await mkdir(cacheDir, { recursive: true })

  const h = {
    home, sessionsRoot, projectDir, cacheDir,
    headers: new Map(), logs: new Map(),
    archived: new Set(initial.archived ?? []),
    accounted: new Set(), pinned: new Set(),
    liveSessions: new Set(initial.liveSessions ?? []),
    liveAgents: new Map(),
    calls: [], emitted: [], cancelled: [], operations: [],
    builtinDeleteCalls: 0, builtinDeleteError: null,
    handlers: new Map(), route: undefined,
  }

  h.makeSession = async (id, options = {}) => {
    const logBytes = options.logBytes ?? 100
    const cacheBytes = options.cacheBytes ?? 10
    const project = options.project ?? '--tmp-project--'
    const dirName = options.dirName ?? id
    const dir = join(sessionsRoot, project, dirName)
    await mkdir(dir, { recursive: true })
    await writeFile(join(dir, 'session.v4.jsonl.zstd'), Buffer.alloc(logBytes, 0x41))
    await writeFile(join(dir, 'session.lock'), Buffer.alloc(8, 0x42))
    if (cacheBytes > 0) await writeFile(join(cacheDir, id + '.json'), Buffer.alloc(cacheBytes, 0x43))
    const header = { id }
    if (options.parentSession !== undefined) header.parentSession = options.parentSession
    if (options.origin !== undefined) header.origin = options.origin
    h.headers.set(id, header)
    h.logs.set(id, { dir, logBytes: logBytes + 8, cacheBytes })
    h.accounted.add(id)
    return dir
  }
  h.cachePath = (id) => join(cacheDir, id + '.json')

  const removeFiles = async (id) => {
    const entry = h.logs.get(id)
    if (entry !== undefined) await rm(entry.dir, { recursive: true, force: true })
    await rm(h.cachePath(id), { force: true })
    h.logs.delete(id)
  }
  h.removeFiles = removeFiles

  h.persistence = {
    async stat(id) {
      const entry = h.logs.get(id)
      if (entry === undefined) return undefined
      const artifact = join(entry.dir, 'session.v4.jsonl.zstd')
      if (!(await pathExists(artifact))) return undefined
      return { header: h.headers.get(id), location: { kind: 'jsonl', path: artifact } }
    },
    async list() {
      const rows = []
      for (const id of h.headers.keys()) {
        const snapshot = await this.stat(id)
        if (snapshot !== undefined) rows.push(snapshot)
      }
      return rows
    },
  }

  const workspaces = [{
    get sessionIds() { return [...h.accounted] },
    async detachSession(id) {
      h.calls.push('detach:' + id)
      h.accounted.delete(id)
    },
  }]

  h.registry = {
    get archivedSessionIds() { return [...h.archived] },
    list: () => workspaces,
    async archiveSession(id, options) {
      h.calls.push('archive:' + id + ':' + (options?.stopActivity === true))
      h.archived.add(id)
    },
    async unarchiveSession(id) {
      h.calls.push('unarchive:' + id)
      for (const listener of h.handlers.get('workspace/session-unarchiving') ?? []) {
        await listener({ sessionId: id })
      }
      h.archived.delete(id)
    },
    async unpinSession(id) {
      h.calls.push('unpin:' + id)
      h.pinned.delete(id)
    },
    async deleteSession(rootId) {
      h.builtinDeleteCalls += 1
      h.calls.push('builtinDelete:' + rootId)
      if (h.builtinDeleteError !== null) {
        const error = h.builtinDeleteError
        h.builtinDeleteError = null
        throw error
      }
      if (!h.headers.has(rootId)) {
        const error = new Error('unknown Session ' + rootId)
        error.name = 'WorkspaceUnknownSessionError'
        throw error
      }
      const children = new Map()
      for (const header of h.headers.values()) {
        if (header.parentSession === undefined) continue
        if (header.origin !== 'subagent' && header.origin !== 'side') continue
        const siblings = children.get(header.parentSession) ?? []
        siblings.push(header.id)
        children.set(header.parentSession, siblings)
      }
      const ids = [rootId]
      const seen = new Set(ids)
      for (let index = 0; index < ids.length; index += 1) {
        for (const childId of children.get(ids[index]) ?? []) {
          if (seen.has(childId)) continue
          seen.add(childId)
          ids.push(childId)
        }
      }
      for (const id of [...ids].reverse()) {
        const entry = h.logs.get(id)
        if (entry !== undefined) await rm(entry.dir, { recursive: true, force: true })
        h.logs.delete(id)
      }
      for (const id of ids) {
        h.headers.delete(id)
        h.archived.delete(id)
        h.pinned.delete(id)
        h.accounted.delete(id)
      }
      return ids
    },
  }

  h.services = new Map(Object.entries({
    workspaceRegistry: h.registry,
    sessionPersistence: h.persistence,
    sessions: {
      get: (id) => (h.liveSessions.has(id) ? { id, header: h.headers.get(id) ?? { id } } : undefined),
      list: () => [...h.liveSessions].map((id) => ({ id, header: h.headers.get(id) ?? { id } })),
      async flush(session) {
        h.calls.push('flush:' + session.id)
        return true
      },
    },
    agents: { get: (id) => h.liveAgents.get(id) },
  }))

  h.ctx = {
    get: (name) => h.services.get(name),
    on: (name, handler) => {
      const list = h.handlers.get(name) ?? []
      list.push(handler)
      h.handlers.set(name, list)
      return () => {}
    },
    inject: (_deps, callback) => { callback(h.ctx); return () => {} },
    effect: (fn) => { const dispose = fn(); return () => { if (typeof dispose === 'function') dispose() } },
    emit(name, ...args) {
      h.emitted.push([name, ...args])
      if (name === 'api-session/removed') h.operations.push('removed:' + args[0])
    },
    logger: { info() {}, warn() {}, error() {} },
    webServer: { register(route) { h.route = route; return () => { h.route = undefined } } },
  }

  h.call = async (method, route, body, headers = {}) => {
    const request = {
      method,
      url: PREFIX + route,
      headers: { host: '127.0.0.1:65092', 'content-type': 'application/json', ...headers },
      async *[Symbol.asyncIterator]() {
        if (body === undefined) return
        yield Buffer.from(typeof body === 'string' ? body : JSON.stringify(body))
      },
    }
    const response = {
      status: 0, headers: undefined, body: '',
      writeHead(status, outHeaders) { this.status = status; this.headers = outHeaders },
      end(text) { this.body = text === undefined ? '' : String(text) },
    }
    await h.route.handler(request, response)
    let json
    try { json = JSON.parse(response.body) } catch { json = undefined }
    return { status: response.status, headers: response.headers, json, raw: response.body }
  }
  h.addAgent = (id, status = 'idle') => {
    const agent = {
      id, status,
      cancel(cause) { h.cancelled.push([id, cause]); h.calls.push('cancel:' + id) },
      whenIdle() { return Promise.resolve() },
    }
    h.liveAgents.set(id, agent)
    h.liveSessions.add(id)
    return agent
  }
  return h
}

// --- Host 1: routes, built-in cold deletion, resident fallback -------------
const h = await makeHost()
const A = 'session-aaaaaaaa-1111-4111-8111-aaaaaaaaaaaa'
const B = 'session-bbbbbbbb-2222-4222-8222-bbbbbbbbbbbb'
const D = 'session-dddddddd-4444-4444-8444-dddddddddddd'
const S = 'session-55555555-5555-4555-8555-555555555555'
const D2 = 'session-d2d2d2d2-6666-4666-8666-d2d2d2d2d2d2'
const FORK = 'session-f0f0f0f0-7777-4777-8777-f0f0f0f0f0f0'
const C = 'session-cccccccc-3333-4333-8333-cccccccccccc'
const C2 = 'session-c2c2c2c2-8888-4888-8888-c2c2c2c2c2c2'
const E = 'session-eeeeeeee-9999-4999-8999-eeeeeeeeeeee'
const H = 'session-a1a1a1a1-aaaa-4aaa-8aaa-a1a1a1a1a1a1'
const L = 'session-12121212-bbbb-4bbb-8bbb-121212121212'
const LS = 'session-15151515-cccc-4ccc-8ccc-151515151515'
const LF = 'session-f0f0f0f0-dddd-4ddd-8ddd-f0f0f0f0f0f0'
const COLON = 'session:colon'
const FLAG = 'session-40404040-eeee-4eee-8eee-40404040e040'
const FC = 'session-fcfcfcfc-ffff-4fff-8fff-fcfcfcfcfcfc'
const N = 'session-09090909-ffff-4fff-8fff-090909090909'
const U = 'session-0a0a0a0a-1111-4111-8111-0a0a0a0a0a0a'

const sizes = {}
const seed = async (id, options) => { await h.makeSession(id, options); sizes[id] = { ...h.logs.get(id) } }
await seed(A, { logBytes: 1000, cacheBytes: 200 })
await seed(B, { logBytes: 2000, cacheBytes: 300 })
await seed(D, { logBytes: 100, cacheBytes: 50, parentSession: B, origin: 'subagent' })
await seed(S, { logBytes: 120, cacheBytes: 30, parentSession: B, origin: 'side' })
await seed(D2, { logBytes: 90, cacheBytes: 20, parentSession: D, origin: 'subagent' })
await seed(FORK, { logBytes: 80, cacheBytes: 10, parentSession: B, origin: 'fork' })
await seed(C, { logBytes: 3000, cacheBytes: 400 })
await seed(C2, { logBytes: 500, cacheBytes: 50, parentSession: C, origin: 'subagent' })
await seed(E, { logBytes: 4000, cacheBytes: 500 })
await seed(H, { logBytes: 250, cacheBytes: 60 })
await seed(L, { logBytes: 180, cacheBytes: 25 })
await seed(LS, { logBytes: 70, cacheBytes: 15, parentSession: L, origin: 'side' })
await seed(LF, { logBytes: 60, cacheBytes: 12, parentSession: L, origin: 'fork' })
await seed(COLON, { logBytes: 640, cacheBytes: 70, dirName: 'encoded-session-dir' })
await seed(FLAG, { logBytes: 300, cacheBytes: 30 })
await seed(FC, { logBytes: 110, cacheBytes: 11, parentSession: FLAG, origin: 'subagent' })
await seed(N, { logBytes: 90, cacheBytes: 10 })
await seed(U, { logBytes: 50, cacheBytes: 9 })
for (const id of [A, B, C, E, H, COLON, U, FLAG]) h.archived.add(id)
h.addAgent(E, 'running')
h.addAgent(H, 'idle')
h.addAgent(L, 'running')
h.pinned.add(B)
h.pinned.add(E)
h.pinned.add(H)
h.pinned.add(L)

plugin.apply(h.ctx)
await new Promise((resolve) => setTimeout(resolve, 30))
check('route registered with prefix kind', h.route?.kind === 'prefix' && h.route?.path === PREFIX, h.route)
check('route has handler', typeof h.route?.handler === 'function')
const preStep = (h.handlers.get('agent/pre-step') ?? [])[0]
const unarchiving = (h.handlers.get('workspace/session-unarchiving') ?? [])[0]
check('pre-step and unarchive gates registered', typeof preStep === 'function' && typeof unarchiving === 'function')

const ping = await h.call('GET', '/ping')
check('ping 200 with archive count', ping.status === 200 && ping.json?.value?.archivedCount === 8, ping.json)
const statusAll = await h.call('GET', '/status')
check('status 200 lists every archived record', statusAll.status === 200 && statusAll.json?.value?.entries?.length === 8, statusAll.json)
check('status marks resident Sessions live', statusAll.json?.value?.entries?.find((row) => row.sessionId === E)?.live === true)
check('status reports resident running state', statusAll.json?.value?.entries?.find((row) => row.sessionId === E)?.running === true)
check('status reports idle resident as not running', statusAll.json?.value?.entries?.find((row) => row.sessionId === H)?.running === false)

const crossSite = await h.call('GET', '/ping', undefined, { 'sec-fetch-site': 'cross-site' })
check('cross-site refused', crossSite.status === 403, crossSite)
const badOrigin = await h.call('GET', '/ping', undefined, { origin: 'http://evil.example:65092' })
check('mismatched origin refused', badOrigin.status === 403, badOrigin)
const trustedOrigin = await h.call('GET', '/ping', undefined, { origin: 'http://127.0.0.1:65092' })
check('same-origin accepted', trustedOrigin.status === 200, trustedOrigin)
const badHost = await h.call('GET', '/ping', undefined, { host: 'evil.example' })
check('non-loopback host refused', badHost.status === 403, badHost)
const wrongMethod = await h.call('GET', '/delete')
check('wrong method 405', wrongMethod.status === 405, wrongMethod)
const badJson = await h.call('POST', '/delete', '{not json')
check('malformed json 400', badJson.status === 400 && badJson.json?.error?.code === 'bad-request', badJson)
const badId = await h.call('POST', '/delete', { sessionIds: ['../../etc/passwd'] })
check('path-traversal id refused', badId.status === 400, badId)
const unarchivedDelete = await h.call('POST', '/delete', { sessionIds: [N] })
check('unarchived delete refused 409', unarchivedDelete.status === 409 && unarchivedDelete.json?.error?.code === 'not-archived', unarchivedDelete)
const unknownRoute = await h.call('GET', '/nope')
check('unknown route 404', unknownRoute.status === 404, unknownRoute)

// --- cold leaf: built-in WorkspaceRegistry.deleteSession --------------------
const deleteA = await h.call('POST', '/delete', { sessionIds: [A], includeDescendants: true })
const aResult = deleteA.json?.value?.results?.[0]
check('cold A delete 200', deleteA.status === 200 && aResult?.ok === true, deleteA.json)
check('cold A used WorkspaceRegistry.deleteSession', h.builtinDeleteCalls === 1 && h.calls.includes('builtinDelete:' + A), h.calls)
check('cold A reported exact bytes and path count', aResult?.bytes === sizes[A].logBytes + sizes[A].cacheBytes && aResult?.removed === 2 && aResult?.resident === false, aResult)
check('cold A removed log directory and projection cache', !(await pathExists(sizes[A].dir)) && !(await pathExists(h.cachePath(A))))
check('cold A cleared archive, accounting and pin', !h.archived.has(A) && !h.accounted.has(A) && !h.pinned.has(A))
check('cold A announced api-session/removed', h.emitted.some(([name, id]) => name === 'api-session/removed' && id === A), h.emitted)
check('cold A did not need manual unarchive', !h.calls.includes('unarchive:' + A), h.calls)

// --- cold tree: only subagent + side descendants join the deletion ----------
const deleteB = await h.call('POST', '/delete', { sessionIds: [B], includeDescendants: true })
const bResults = deleteB.json?.value?.results ?? []
check('cold B tree delete 200', deleteB.status === 200 && bResults.length === 4 && bResults.every((row) => row.ok === true), bResults)
check('cold B tree includes root, subagent, side, grandchild', [B, D, S, D2].every((id) => bResults.some((row) => row.sessionId === id)), bResults)
check('cold B tree excludes ordinary fork', !bResults.some((row) => row.sessionId === FORK) && await pathExists(sizes[FORK].dir) && h.accounted.has(FORK), bResults)
check('cold B tree sums bytes', bResults.reduce((total, row) => total + row.bytes, 0) === [B, D, S, D2].reduce((total, id) => total + sizes[id].logBytes + sizes[id].cacheBytes, 0), bResults)
const bRemoved = await Promise.all([B, D, S, D2].map(async (id) => !(await pathExists(sizes[id].dir)) && !(await pathExists(h.cachePath(id)))))
check('cold B tree removed all storage and caches', bRemoved.every(Boolean))
check('cold B tree cleared archive, accounting and pin', !h.archived.has(B) && [B, D, S, D2].every((id) => !h.accounted.has(id)) && !h.pinned.has(B))

// --- explicit includeDescendants:false deletes only the root ----------------
const deleteC = await h.call('POST', '/delete', { sessionIds: [C], includeDescendants: false })
const cResult = deleteC.json?.value?.results?.[0]
check('exclude-descendants root delete 200', deleteC.status === 200 && cResult?.ok === true && cResult?.resident === false, deleteC.json)
check('exclude-descendants skipped built-in tree deletion', h.builtinDeleteCalls === 2 && !h.calls.includes('builtinDelete:' + C), h.calls)
check('exclude-descendants removed only root storage', !(await pathExists(sizes[C].dir)) && !(await pathExists(h.cachePath(C))) && await pathExists(sizes[C2].dir) && await pathExists(h.cachePath(C2)))
check('exclude-descendants kept child header and accounting', h.headers.has(C2) && h.accounted.has(C2))
check('exclude-descendants cold root cleared archive marker', !h.archived.has(C) && h.calls.includes('unarchive:' + C), h.calls)

// --- resident running Session: flush + manual cleanup + tombstone -----------
const deleteE = await h.call('POST', '/delete', { sessionIds: [E], includeDescendants: true })
const eResult = deleteE.json?.value?.results?.[0]
check('resident E delete 200', deleteE.status === 200 && eResult?.ok === true && eResult?.resident === true, deleteE.json)
check('resident E used manual path, not built-in', h.builtinDeleteCalls === 2, h.builtinDeleteCalls)
check('resident E running agent cancelled', h.cancelled.length === 1 && h.cancelled[0][0] === E, h.cancelled)
check('resident E flushed before detach', h.calls.indexOf('flush:' + E) >= 0 && h.calls.indexOf('flush:' + E) < h.calls.indexOf('detach:' + E), h.calls)
check('resident E byte count and storage removal', eResult?.bytes === sizes[E].logBytes + sizes[E].cacheBytes && eResult?.removed === 2 && !(await pathExists(sizes[E].dir)) && !(await pathExists(h.cachePath(E))), eResult)
check('resident E retains archive tombstone and drops accounting/pin', h.archived.has(E) && !h.accounted.has(E) && !h.pinned.has(E))
let gateNextCalled = false
const gateDecision = await preStep({ agent: { id: E } }, () => { gateNextCalled = true; return Promise.resolve({ kind: 'allow' }) })
check('resident E pre-step gate rejects memory remnant', gateDecision?.kind === 'reject' && gateNextCalled === false, gateDecision)
let restoreError
try { await unarchiving({ sessionId: E }) } catch (error) { restoreError = error }
check('resident E tombstone refuses built-in restore', restoreError?.code === 'deleted', restoreError)
let passNextCalled = false
const passDecision = await preStep({ agent: { id: U } }, () => { passNextCalled = true; return Promise.resolve({ kind: 'allow' }) })
check('ordinary Session turn passes pre-step gate', passDecision?.kind === 'allow' && passNextCalled === true, passDecision)

// --- resident idle Session: no cancel, still flushes and hides --------------
const deleteH = await h.call('POST', '/delete', { sessionIds: [H], includeDescendants: true })
check('resident idle H delete 200', deleteH.status === 200 && deleteH.json?.value?.results?.[0]?.resident === true, deleteH.json)
check('resident idle H was not cancelled', !h.cancelled.some(([id]) => id === H), h.cancelled)
check('resident idle H flushed and kept tombstone', h.calls.includes('flush:' + H) && h.archived.has(H) && !(await pathExists(sizes[H].dir)))

// --- sidebar menu path: allowUnarchived + live descendants ------------------
h.calls.length = 0
const deleteL = await h.call('POST', '/delete', { sessionIds: [L], includeDescendants: true, allowUnarchived: true })
const lResults = deleteL.json?.value?.results ?? []
check('menu delete accepts unarchived resident root', deleteL.status === 200 && lResults.length === 2 && lResults.every((row) => row.ok === true) && lResults.find((row) => row.sessionId === L)?.resident === true && lResults.find((row) => row.sessionId === LS)?.resident === false, lResults)
check('menu delete archived root and side child before deletion', h.calls.includes('archive:' + L + ':true') && h.calls.includes('archive:' + LS + ':true') && h.calls.indexOf('archive:' + L + ':true') < h.calls.indexOf('cancel:' + L), h.calls)
const lRemoved = await Promise.all([L, LS].map(async (id) => !(await pathExists(sizes[id].dir)) && !(await pathExists(h.cachePath(id)))))
check('menu delete removed live root and side child storage', lRemoved.every(Boolean))
check('menu delete preserved ordinary fork of live root', await pathExists(sizes[LF].dir) && h.accounted.has(LF) && !h.archived.has(LF))
check('menu delete left tombstones for resident root and child', h.archived.has(L) && h.archived.has(LS) && !h.accounted.has(L) && !h.accounted.has(LS))

// --- fallback on SessionAlreadyOwnedError from the built-in API -------------
const owned = new Error('writer is active in this process')
owned.name = 'SessionAlreadyOwnedError'
h.builtinDeleteError = owned
const deleteFlag = await h.call('POST', '/delete', { sessionIds: [FLAG], includeDescendants: true })
const flagResults = deleteFlag.json?.value?.results ?? []
check('SessionAlreadyOwnedError falls back to manual cleanup', deleteFlag.status === 200 && flagResults.length === 2 && flagResults.every((row) => row.ok === true && row.resident === false), flagResults)
check('fallback removed root and child storage', !(await pathExists(sizes[FLAG].dir)) && !(await pathExists(sizes[FC].dir)) && !(await pathExists(h.cachePath(FLAG))) && !(await pathExists(h.cachePath(FC))))
check('cold fallback cleared archive markers instead of tombstoning', !h.archived.has(FLAG) && !h.archived.has(FC))

// --- modern persistence-reported path wins for unusual directory names ------
const deleteColon = await h.call('POST', '/delete', { sessionIds: [COLON], includeDescendants: true })
check('persistence-located storage delete 200', deleteColon.status === 200 && deleteColon.json?.value?.results?.[0]?.ok === true, deleteColon.json)
check('persistence-located path removed directory and cache', !(await pathExists(sizes[COLON].dir)) && !(await pathExists(h.cachePath(COLON))))

// --- unarchive and stale status handling ------------------------------------
const restoreU = await h.call('POST', '/unarchive', { sessionId: U })
check('unarchive restores a live archived row', restoreU.status === 200 && !h.archived.has(U), restoreU)
const unarchiveTwice = await h.call('POST', '/unarchive', { sessionId: U })
check('unarchive refuses a row that is not archived', unarchiveTwice.status === 409 && unarchiveTwice.json?.error?.code === 'not-archived', unarchiveTwice)
const unarchiveDeleted = await h.call('POST', '/unarchive', { sessionId: E })
check('unarchive refuses a resident deleted tombstone', unarchiveDeleted.status === 409 && unarchiveDeleted.json?.error?.code === 'deleted', unarchiveDeleted)
h.archived.add('session-dangling-record')
const statusDangling = await h.call('GET', '/status')
check('status repairs nonresident missing record', !h.archived.has('session-dangling-record') && statusDangling.json?.value?.entries?.some((row) => row.sessionId === 'session-dangling-record' && row.present === false), statusDangling.json)
check('status keeps resident tombstone archived and marks missing', h.archived.has(E) && statusDangling.json?.value?.entries?.some((row) => row.sessionId === E && row.present === false && row.live === true), statusDangling.json)
h.archived.add('session-deleted-stale')
const unarchiveStale = await h.call('POST', '/unarchive', { sessionId: 'session-deleted-stale' })
check('unarchive refuses a record whose log is gone', unarchiveStale.status === 409 && unarchiveStale.json?.error?.code === 'deleted', unarchiveStale)
await rm(h.home, { recursive: true, force: true })
check('cleaned up host 1 temp home', !(await pathExists(h.home)))

// --- Host 2: startup reconcile on a fresh process ---------------------------
const GHOST = 'session-ghost-dangling'
const LIVE_GHOST = 'session-ghost-live'
const h2 = await makeHost({ archived: [GHOST, LIVE_GHOST], liveSessions: [LIVE_GHOST] })
h2.headers.set(GHOST, { id: GHOST })
h2.headers.set(LIVE_GHOST, { id: LIVE_GHOST })
plugin.apply(h2.ctx)
await new Promise((resolve) => setTimeout(resolve, 30))
check('startup reconcile drops nonresident dangling record', !h2.archived.has(GHOST), [...h2.archived])
check('startup reconcile keeps only live tombstone', h2.archived.size === 1 && h2.archived.has(LIVE_GHOST), [...h2.archived])
check('startup reconcile announced removal of both', [GHOST, LIVE_GHOST].every((id) => h2.emitted.some(([name, emittedId]) => name === 'api-session/removed' && emittedId === id)), h2.emitted)
const preStep2 = (h2.handlers.get('agent/pre-step') ?? [])[0]
let next2 = false
const gate2 = await preStep2({ agent: { id: LIVE_GHOST } }, () => { next2 = true; return Promise.resolve({ kind: 'allow' }) })
check('reconciled live tombstone gates remnant', gate2?.kind === 'reject' && next2 === false, gate2)
let restore2
try { await h2.registry.unarchiveSession(LIVE_GHOST) } catch (error) { restore2 = error }
check('reconciled live tombstone rejects built-in restore', restore2?.code === 'deleted' && h2.archived.has(LIVE_GHOST), restore2)
const status2 = await h2.call('GET', '/status')
check('fresh host status marks live missing row hidden', status2.json?.value?.entries?.length === 1 && status2.json.value.entries[0].present === false && status2.json.value.entries[0].live === true, status2.json)
await rm(h2.home, { recursive: true, force: true })
check('cleaned up host 2 temp home', !(await pathExists(h2.home)))

console.log(failures === 0 ? '\nALL PASSED' : '\n' + failures + ' FAILED')
process.exitCode = failures === 0 ? 0 : 1
