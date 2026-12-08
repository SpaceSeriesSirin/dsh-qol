// Mock-context integration test for the dsh-archived-sessions Host routes.
// Runs the real plugin module against a fake Cordis context and a temporary
// DSH_HOME, so route validation, the browser-trust fence, file deletion, and
// the resident-Session path (flush before unlink, immediate archive drop, and
// the pre-step gate on the memory remnant) are exercised without touching the
// live profile. Nothing here may require a restart: a resident deletion has to
// finish inside the same request.
import { mkdir, mkdtemp, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const PLUGIN = fileURLToPath(new URL('../index.js', import.meta.url))
const PREFIX = '/plugin-archived-sessions/api'

let failures = 0
function check(name, condition, detail) {
  if (condition) {
    console.log(`ok   ${name}`)
  } else {
    failures += 1
    console.log(`FAIL ${name}${detail === undefined ? '' : ` :: ${JSON.stringify(detail)}`}`)
  }
}

const home = await mkdtemp(join(tmpdir(), 'dsh-archived-sessions-test-'))
process.env.DSH_HOME = home
const sessionsRoot = join(home, 'sessions')
const projectDir = join(sessionsRoot, '--tmp-project--')
const cacheDir = join(home, 'storages', 'session_projcache', 'sessions')
await mkdir(projectDir, { recursive: true })
await mkdir(cacheDir, { recursive: true })

async function makeSession(id, logBytes, cacheBytes, storedId = id) {
  const dir = join(projectDir, storedId)
  await mkdir(dir, { recursive: true })
  await writeFile(join(dir, 'session.v4.jsonl.zstd'), Buffer.alloc(logBytes, 0x41))
  await writeFile(join(dir, 'session.lock'), Buffer.alloc(8, 0x42))
  await writeFile(join(cacheDir, `${id}.json`), Buffer.alloc(cacheBytes, 0x43))
  return { dir, logBytes: logBytes + 8, cacheBytes }
}

const A = 'session-aaaaaaaa-1111-4111-8111-aaaaaaaaaaaa'
const B = 'session-bbbbbbbb-2222-4222-8222-bbbbbbbbbbbb'
const C = 'session-cccccccc-3333-4333-8333-cccccccccccc'
const D = 'session-dddddddd-4444-4444-8444-dddddddddddd'
const E = 'session-eeeeeeee-5555-4555-8555-eeeeeeeeeeee'
const sizes = {
  [A]: await makeSession(A, 1000, 200),
  [B]: await makeSession(B, 2000, 300),
  [C]: await makeSession(C, 3000, 400),
  [E]: await makeSession(E, 4000, 500),
}

const calls = []
const detached = new Set()
const archived = new Set([A, B, C, E])
const accounted = new Set([A, B, C, D, E])
// The browser keeps a Session summary cache independently of Workspace
// accounting. Once accounting and archive state both drop an id, that cached
// summary is rendered under "Ungrouped" — the reported deletion regression.
const cachedSummaries = new Set([A, B, C, D, E])
const subagentIds = new Set([D])
const emitted = []
const workspaces = [{
  path: '/tmp/project',
  title: 'project',
  get sessionIds() { return [...accounted] },
  async detachSession(id) { detached.add(id); accounted.delete(id); calls.push(`detach:${id}`) },
}]
function isUngrouped(id) {
  return cachedSummaries.has(id) && !archived.has(id) && !workspaces.some((workspace) => workspace.sessionIds.includes(id))
}
const fakeRegistry = {
  get archivedSessionIds() { return [...archived] },
  list: () => workspaces,
  async archiveSession(id) { calls.push(`archive:${id}`); archived.add(id) },
  async unarchiveSession(id) {
    calls.push(`unarchive:${id}`)
    // Match WorkspaceRegistry: a rejecting unarchiving listener retains the
    // archived state and prevents the mutation.
    for (const listener of eventHandlers.get('workspace/session-unarchiving') ?? []) {
      await listener({ sessionId: id })
    }
    archived.delete(id)
  },
  async unpinSession(id) { calls.push(`unpin:${id}`) },
}
const liveSessions = new Set([C, E])
const liveAgents = new Map()
const cancelled = []
liveAgents.set(E, {
  id: E,
  status: 'running',
  cancel(cause) { cancelled.push([E, cause]); calls.push(`cancel:${E}`) },
  whenIdle() { return Promise.resolve() },
})
const services = new Map(Object.entries({
  workspaceRegistry: fakeRegistry,
  sessions: {
    get: (id) => (liveSessions.has(id) ? { id } : undefined),
    // Persistence materializes on flush: the plugin must flush BEFORE unlinking,
    // so this file has to be gone again once the request settles.
    async flush(session) {
      calls.push(`flush:${session.id}`)
      await mkdir(join(projectDir, session.id), { recursive: true })
      await writeFile(join(projectDir, session.id, 'session.v4.jsonl.zstd'), Buffer.alloc(16, 0x44))
      return true
    },
  },
  agents: { get: (id) => liveAgents.get(id) },
  subagents: {
    async listDescendants(rootId) {
      if (rootId !== B) return []
      return [
        { kind: 'child', id: D, parentId: B, depth: 0 },
        { kind: 'diagnostic', id: 'session-nope', reason: 'unavailable' },
      ]
    },
  },
}))

let capturedRoute
const eventHandlers = new Map()
const fakeCtx = {
  get: (name) => services.get(name),
  on: (name, handler) => {
    const list = eventHandlers.get(name) ?? []
    list.push(handler)
    eventHandlers.set(name, list)
    return () => {}
  },
  inject: (deps, callback) => { callback(fakeCtx); return () => {} },
  effect: (fn) => { const disposer = fn(); return () => { if (typeof disposer === 'function') disposer() } },
  emit(name, ...args) {
    emitted.push([name, ...args])
    // Mirror ClientSessions.handleSessionRemoved: ordinary rows leave the
    // catalog, while durable subagent rows remain available to their lineage.
    if (name === 'api-session/removed' && !subagentIds.has(args[0])) cachedSummaries.delete(args[0])
  },
  logger: { info() {}, warn() {}, error() {} },
  webServer: {
    register(route) { capturedRoute = route; return () => { capturedRoute = undefined } },
  },
}

const module = await import(pathToFileURL(PLUGIN).href)
module.apply(fakeCtx)
await new Promise((resolve) => setTimeout(resolve, 20))
check('route registered with prefix kind', capturedRoute?.kind === 'prefix' && capturedRoute?.path === PREFIX, capturedRoute)
check('route has handler', typeof capturedRoute?.handler === 'function')

const preStep = (eventHandlers.get('agent/pre-step') ?? [])[0]
check('pre-step gate registered', typeof preStep === 'function')

function makeRequest(method, route, body, headers = {}) {
  const text = body === undefined ? '' : typeof body === 'string' ? body : JSON.stringify(body)
  return {
    method,
    url: `${PREFIX}${route}`,
    headers: { host: '127.0.0.1:65092', 'content-type': 'application/json', ...headers },
    async *[Symbol.asyncIterator]() {
      if (text !== '') yield Buffer.from(text)
    },
  }
}

function makeResponse() {
  const response = {
    status: 0,
    headers: undefined,
    body: '',
    writeHead(status, headers) { response.status = status; response.headers = headers },
    end(text) { response.body = text === undefined ? '' : String(text) },
  }
  return response
}

async function call(method, route, body, headers) {
  const response = makeResponse()
  await capturedRoute.handler(makeRequest(method, route, body, headers), response)
  let json
  try { json = JSON.parse(response.body) } catch { json = undefined }
  return { status: response.status, headers: response.headers, json, raw: response.body }
}

// --- ping / status --------------------------------------------------------
const ping = await call('GET', '/ping')
check('ping 200', ping.status === 200, ping)
check('ping reports archived count', ping.json?.value?.archivedCount === 4, ping.json)
const statusAll = await call('GET', '/status')
check('status 200', statusAll.status === 200, statusAll)
check('status reports every archived entry', statusAll.json?.value?.entries?.length === 4, statusAll.json)
check('status marks resident sessions live', statusAll.json?.value?.entries?.find((row) => row.sessionId === C)?.live === true, statusAll.json?.value)
check('status has no restart bookkeeping', statusAll.json?.value?.pendingRestart === undefined, statusAll.json?.value)

// --- fence ----------------------------------------------------------------
const crossSite = await call('GET', '/ping', undefined, { 'sec-fetch-site': 'cross-site' })
check('cross-site refused', crossSite.status === 403, crossSite)
const badOrigin = await call('GET', '/ping', undefined, { origin: 'http://evil.example:65092' })
check('mismatched origin refused', badOrigin.status === 403, badOrigin)
const trustedOrigin = await call('GET', '/ping', undefined, { origin: 'http://127.0.0.1:65092' })
check('same-origin accepted', trustedOrigin.status === 200, trustedOrigin)
const badHost = await call('GET', '/ping', undefined, { host: 'evil.example' })
check('non-loopback host refused', badHost.status === 403, badHost)

// --- validation -----------------------------------------------------------
const wrongMethod = await call('GET', '/delete')
check('wrong method 405', wrongMethod.status === 405, wrongMethod)
const badJson = await call('POST', '/delete', '{not json')
check('malformed json 400', badJson.status === 400 && badJson.json?.error?.code === 'bad-request', badJson)
const emptyBody = await call('POST', '/delete', {})
check('missing ids 400', emptyBody.status === 400, emptyBody)
const badId = await call('POST', '/delete', { sessionIds: ['../../etc/passwd'] })
check('path-traversal id refused', badId.status === 400, badId)
const unarchivedDelete = await call('POST', '/delete', { sessionIds: [D] })
check('unarchived delete refused 409', unarchivedDelete.status === 409 && unarchivedDelete.json?.error?.code === 'not-archived', unarchivedDelete)
const unknownRoute = await call('GET', '/nope')
check('unknown route 404', unknownRoute.status === 404, unknownRoute)

// --- delete: not resident -> fully cleaned --------------------------------
const deleteA = await call('POST', '/delete', { sessionIds: [A] })
check('delete A 200', deleteA.status === 200, deleteA)
check('delete A one ok result', deleteA.json?.value?.results?.length === 1 && deleteA.json.value.results[0].ok === true, deleteA.json)
check('delete A not resident', deleteA.json?.value?.results?.[0]?.resident === false, deleteA.json?.value?.results?.[0])
check('delete A reported exact bytes', deleteA.json?.value?.results?.[0]?.bytes === sizes[A].logBytes + sizes[A].cacheBytes, deleteA.json?.value?.results?.[0])
check('delete A removed log dir', await stat(sizes[A].dir).then(() => false, () => true))
check('delete A removed projcache', await stat(join(cacheDir, `${A}.json`)).then(() => false, () => true))
check('delete A detached workspace accounting', detached.has(A))
check('delete A retains its archive tombstone', archived.has(A) && !calls.includes(`unarchive:${A}`))
check('delete A notifies the Client catalog', emitted.some(([name, id]) => name === 'api-session/removed' && id === A))
check('delete A unpinned', calls.includes(`unpin:${A}`))
check('delete A never flushed a non-resident Session', !calls.includes(`flush:${A}`))
check('deleted cached Session does not reappear in Ungrouped', !isUngrouped(A), { archived: [...archived], cached: [...cachedSummaries] })

// --- delete: descendants --------------------------------------------------
const deleteB = await call('POST', '/delete', { sessionIds: [B], includeDescendants: true })
check('delete B + descendants 200', deleteB.status === 200, deleteB)
const bResults = deleteB.json?.value?.results ?? []
check('delete B expanded descendant D', bResults.some((row) => row.sessionId === D), bResults)
check('delete B and D both ok', bResults.length === 2 && bResults.every((row) => row.ok === true), bResults)
check('unarchived descendant is archived before deletion', calls.indexOf(`archive:${D}`) !== -1 && calls.indexOf(`archive:${D}`) < calls.indexOf(`detach:${D}`), calls)
check('deleted descendant keeps its archive tombstone', archived.has(D))
check('deleted descendant does not reappear in Ungrouped', !isUngrouped(D), { archived: [...archived], cached: [...cachedSummaries] })

// --- delete: resident running Session -> completed in-process -------------
const deleteE = await call('POST', '/delete', { sessionIds: [E] })
check('delete resident running Session 200', deleteE.status === 200, deleteE)
check('running agent was cancelled', cancelled.length === 1 && cancelled[0][0] === E, cancelled)
check('resident delete is complete without restart', deleteE.json?.value?.results?.[0]?.ok === true && deleteE.json.value.results[0].resident === true, deleteE.json)
check('resident delete flushed before registry cleanup', calls.indexOf(`flush:${E}`) !== -1 && calls.indexOf(`flush:${E}`) < calls.indexOf(`detach:${E}`), calls)
check('resident delete left no rewritten log', await stat(join(projectDir, E)).then(() => false, () => true))
check('resident delete retains its archive tombstone', archived.has(E) && !calls.includes(`unarchive:${E}`))
check('resident delete detached accounting', detached.has(E))
check('resident deleted Session does not reappear in Ungrouped', !isUngrouped(E), { archived: [...archived], cached: [...cachedSummaries] })
// A reconnect can re-list the live remnant under the archived-only view. The
// built-in restore path must reject it before the archive marker is removed.
cachedSummaries.add(E)
let builtInRestoreError
try { await fakeRegistry.unarchiveSession(E) } catch (error) { builtInRestoreError = error }
check('built-in restore rejects a deleted live tombstone', builtInRestoreError?.code === 'deleted', builtInRestoreError)
check('relisted live tombstone stays out of Ungrouped', archived.has(E) && !isUngrouped(E), { archived: [...archived], cached: [...cachedSummaries] })

// --- delete: resident idle Session -> same treatment ----------------------
const deleteC = await call('POST', '/delete', { sessionIds: [C] })
check('delete resident idle Session cancelled nothing', cancelled.length === 1, cancelled)
check('resident idle delete flushed', calls.includes(`flush:${C}`), calls)
check('resident idle delete retains its archive tombstone', archived.has(C))
check('resident idle delete removed log', await stat(sizes[C].dir).then(() => false, () => true))

// The plugin's own pre-step gate keeps the deleted memory remnant unusable.
let gateNextCalled = false
const gateDecision = await preStep({ agent: { id: C } }, () => { gateNextCalled = true; return Promise.resolve({ kind: 'allow' }) })
check('deleted remnant turn rejected by gate', gateDecision?.kind === 'reject' && gateNextCalled === false, gateDecision)
let passNextCalled = false
const passDecision = await preStep({ agent: { id: A } }, () => { passNextCalled = true; return Promise.resolve({ kind: 'allow' }) })
check('ordinary session turn passes the gate', passDecision?.kind === 'allow' && passNextCalled === true, passDecision)

const statusAfter = await call('GET', '/status')
check('status has no visible rows once every row is gone', (statusAfter.json?.value?.entries ?? []).every((row) => row.present === false), statusAfter.json)
check('status preserves deletion tombstones', archived.has(A) && archived.has(D) && !isUngrouped(D), [...archived])
check('status replay removes the relisted live summary', archived.has(E) && !cachedSummaries.has(E), { archived: [...archived], cached: [...cachedSummaries] })

// --- legacy leftover records are repaired on the spot ---------------------
const LEGACY_GONE = 'session-legacy-gone'
const LEGACY_LIVE = 'session-legacy-live'
archived.add(LEGACY_GONE)
archived.add(LEGACY_LIVE)
liveSessions.add(LEGACY_LIVE)
cachedSummaries.add(LEGACY_GONE)
cachedSummaries.add(LEGACY_LIVE)
const statusLegacy = await call('GET', '/status')
check('legacy record without a log is repaired', !archived.has(LEGACY_GONE), [...archived])
check('legacy cleanup removes the cached summary before unarchiving', emitted.some(([name, id]) => name === 'api-session/removed' && id === LEGACY_GONE) && !isUngrouped(LEGACY_GONE), { archived: [...archived], cached: [...cachedSummaries] })
check('legacy live remnant stays archived and hidden', archived.has(LEGACY_LIVE) && !isUngrouped(LEGACY_LIVE), [...archived])
check('status marks every unbacked row hidden', (statusLegacy.json?.value?.entries ?? []).every((row) => row.present === false), statusLegacy.json)
let legacyGateNext = false
const legacyDecision = await preStep({ agent: { id: LEGACY_LIVE } }, () => { legacyGateNext = true; return Promise.resolve({ kind: 'allow' }) })
check('repaired memory remnant is gated', legacyDecision?.kind === 'reject' && legacyGateNext === false, legacyDecision)

// --- sidebar menu path: delete an unarchived Session -----------------------
// The menu row sends `allowUnarchived`, which archives the target first and then
// runs the same deletion, so the archive-only guard stays for the Settings page.
const G = 'session-gggggggg-7777-4777-8777-gggggggggggg'
await makeSession(G, 120, 60)
const unarchivedAllowed = await call('POST', '/delete', { sessionIds: [G], includeDescendants: true, allowUnarchived: true })
check('menu delete accepts an unarchived Session', unarchivedAllowed.status === 200 && unarchivedAllowed.json?.value?.results?.[0]?.ok === true, unarchivedAllowed)
check('menu delete archived before deleting', calls.indexOf(`archive:${G}`) !== -1 && calls.indexOf(`archive:${G}`) < calls.indexOf(`detach:${G}`), calls)
check('menu delete cleared the log', await stat(join(projectDir, G)).then(() => false, () => true))
check('menu delete left an archive tombstone', archived.has(G) && !isUngrouped(G), [...archived])
const NEVER_ARCHIVED = 'session-never-archived'
await makeSession(NEVER_ARCHIVED, 80, 40)
const guardStillOn = await call('POST', '/delete', { sessionIds: [NEVER_ARCHIVED] })
check('archive-only guard still holds without the flag', guardStillOn.status === 409 && guardStillOn.json?.error?.code === 'not-archived', guardStillOn)

// --- unarchive semantics --------------------------------------------------
const F = 'session-ffffffff-6666-4666-8666-ffffffffffff'
await makeSession(F, 100, 50)
archived.add(F)
const restoreF = await call('POST', '/unarchive', { sessionId: F })
check('unarchive restores a live row', restoreF.status === 200 && !archived.has(F), restoreF)
archived.add(LEGACY_GONE)
const unarchiveGone = await call('POST', '/unarchive', { sessionId: LEGACY_GONE })
check('unarchive refuses a deleted row', unarchiveGone.status === 409 && unarchiveGone.json?.error?.code === 'deleted', unarchiveGone)
const unarchiveTwice = await call('POST', '/unarchive', { sessionId: F })
check('unarchive refuses a row that is not archived', unarchiveTwice.status === 409 && unarchiveTwice.json?.error?.code === 'not-archived', unarchiveTwice)

// --- current JSONL path encoding ------------------------------------------
// The shipped backend escapes ':' as '~003A'. Exercise the public delete route
// with that independently known physical layout, not the plugin's own encoder.
const COLON = 'session:colon'
const colonStored = await makeSession(COLON, 640, 70, 'session~003Acolon')
archived.add(COLON)
const deleteColon = await call('POST', '/delete', { sessionIds: [COLON] })
check('delete accepts an id requiring JSONL path escaping', deleteColon.status === 200 && deleteColon.json?.value?.results?.[0]?.ok === true, deleteColon)
check('delete removes the current JSONL-encoded log directory', await stat(colonStored.dir).then(() => false, () => true), deleteColon.json?.value?.results?.[0])
check('delete removes the escaped id projection cache', await stat(join(cacheDir, `${COLON}.json`)).then(() => false, () => true))

// --- activation reconcile on a fresh Host --------------------------------
const home2 = await mkdtemp(join(tmpdir(), 'dsh-archived-sessions-reconcile-'))
process.env.DSH_HOME = home2
await mkdir(join(home2, 'sessions', '--project--'), { recursive: true })
// Both records are dangling (their logs were deleted); only one is still live.
const GHOST = 'session-ghost-dangling'
const LIVE_GHOST = 'session-ghost-live'
const archived2 = new Set([GHOST, LIVE_GHOST])
const unarchived2 = []
const fakeRegistry2 = {
  get archivedSessionIds() { return [...archived2] },
  list: () => [],
  async archiveSession(id) { archived2.add(id) },
  async unarchiveSession(id) { archived2.delete(id); unarchived2.push(id) },
  async unpinSession() {},
}
const live2 = new Set([LIVE_GHOST])
const services2 = new Map(Object.entries({
  workspaceRegistry: fakeRegistry2,
  sessions: { get: (id) => (live2.has(id) ? { id } : undefined), async flush() { return false } },
  agents: { get: () => undefined },
}))
let route2
const handlers2 = new Map()
const fakeCtx2 = {
  get: (name) => services2.get(name),
  on: (name, handler) => {
    const list = handlers2.get(name) ?? []
    list.push(handler)
    handlers2.set(name, list)
    return () => {}
  },
  inject: (deps, callback) => { callback(fakeCtx2); return () => {} },
  effect: (fn) => { const disposer = fn(); return () => { if (typeof disposer === 'function') disposer() } },
  emit() {},
  logger: { info() {}, warn() {}, error() {} },
  webServer: { register(route) { route2 = route; return () => { route2 = undefined } } },
}
module.apply(fakeCtx2)
await new Promise((resolve) => setTimeout(resolve, 30))
check('activation reconcile unarchived nonresident dangling record', unarchived2.includes(GHOST), { unarchived2, archived2: [...archived2] })
check('activation reconcile retains only the live tombstone', archived2.size === 1 && archived2.has(LIVE_GHOST), [...archived2])
check('fresh host registered its route', route2?.path === PREFIX)
const preStep2 = (handlers2.get('agent/pre-step') ?? [])[0]
let next2Called = false
const reconcileGate = await preStep2({ agent: { id: LIVE_GHOST } }, () => { next2Called = true; return Promise.resolve({ kind: 'allow' }) })
check('activation reconcile gates the live remnant', reconcileGate?.kind === 'reject' && next2Called === false, reconcileGate)
const unarchiving2 = (handlers2.get('workspace/session-unarchiving') ?? [])[0]
let reconcileRestoreError
try { await unarchiving2({ sessionId: LIVE_GHOST }) } catch (error) { reconcileRestoreError = error }
check('activation tombstone rejects built-in restoration', reconcileRestoreError?.code === 'deleted' && archived2.has(LIVE_GHOST), reconcileRestoreError)

process.env.DSH_HOME = home
await rm(home, { recursive: true, force: true })
await rm(home2, { recursive: true, force: true })
check('cleaned up temp homes', await stat(home).then(() => false, () => true))

console.log(failures === 0 ? '\nALL PASSED' : `\n${failures} FAILED`)
process.exitCode = failures === 0 ? 0 : 1
