// Browser-half test for the sidebar Session-menu row.
//
// The plugin's Client module is a plain script that registers itself through
// `window.__ModuleLoader__.load`, so this harness loads it with a minimal React
// stand-in: enough hooks for one component instance, a synchronous re-render on
// state change, and a stubbed `fetch`/`document`. It asserts the interaction the
// feature promises — first click only arms the row, the second click performs
// the deletion, the menu closes only after the Host confirms — plus the failure
// path that keeps the row on screen.
import { fileURLToPath, pathToFileURL } from 'node:url'

const CLIENT = fileURLToPath(new URL('../client.js', import.meta.url))

let failures = 0
function check(name, condition, detail) {
  if (condition) {
    console.log(`ok   ${name}`)
  } else {
    failures += 1
    console.log(`FAIL ${name}${detail === undefined ? '' : ` :: ${JSON.stringify(detail)}`}`)
  }
}

// --- minimal React -------------------------------------------------------
const elements = []
function createElement(type, props, ...children) {
  const element = { type, props: { ...(props ?? {}), children }, key: props?.key ?? null }
  elements.push(element)
  return element
}

let hookSlots = []
let hookCursor = 0
let pendingEffects = []
let rerenderRequested = false

function useState(initial) {
  const index = hookCursor++
  if (hookSlots[index] === undefined) hookSlots[index] = { value: typeof initial === 'function' ? initial() : initial }
  const slot = hookSlots[index]
  return [slot.value, (next) => {
    slot.value = typeof next === 'function' ? next(slot.value) : next
    rerenderRequested = true
  }]
}
function useRef(initial) {
  const index = hookCursor++
  if (hookSlots[index] === undefined) hookSlots[index] = { current: initial }
  return hookSlots[index]
}
function sameDeps(left, right) {
  return Array.isArray(left) && Array.isArray(right)
    && left.length === right.length && left.every((value, index) => Object.is(value, right[index]))
}
function useCallback(fn, deps) {
  const index = hookCursor++
  if (hookSlots[index] === undefined) hookSlots[index] = {}
  const slot = hookSlots[index]
  if (!sameDeps(slot.deps, deps)) {
    slot.value = fn
    slot.deps = [...deps]
  }
  return slot.value
}
function useEffect(fn, deps) {
  const index = hookCursor++
  if (hookSlots[index] === undefined) hookSlots[index] = {}
  const slot = hookSlots[index]
  const changed = !slot.initialized || !sameDeps(slot.deps, deps)
  pendingEffects.push(() => {
    if (!changed) return
    if (typeof slot.cleanup === 'function') slot.cleanup()
    slot.initialized = true
    slot.deps = [...deps]
    const cleanup = fn()
    slot.cleanup = typeof cleanup === 'function' ? cleanup : undefined
  })
}
function useMemo(fn) { return fn() }
function useId() { return 'test-id' }

const React = { createElement, useState, useRef, useCallback, useEffect, useMemo, useId }

// --- minimal host --------------------------------------------------------
const appended = []
globalThis.document = {
  baseURI: 'http://127.0.0.1:54153/',
  head: { appendChild: (node) => { appended.push(node) } },
  createElement: () => ({ dataset: {}, textContent: '', remove() {} }),
}

const fetchCalls = []
const operations = []
let fetchReply = { ok: true, value: { results: [{ sessionId: 'session-demo', ok: true, bytes: 42 }] } }
globalThis.fetch = async (url, init) => {
  fetchCalls.push({ url, init, body: init?.body === undefined ? undefined : JSON.parse(init.body) })
  if (String(url).endsWith('/plugin-archived-sessions/api/status')) operations.push('status')
  return { status: 200, json: async () => fetchReply }
}

let loaded
globalThis.window = { __ModuleLoader__: { load: (entry) => { loaded = entry } } }

await import(pathToFileURL(CLIENT).href)
check('client module registers itself', loaded?.id === 'dsh-archived-sessions', loaded?.id)

const module = loaded.factory((name) => {
  if (name === 'react') return React
  throw new Error(`unexpected module request: ${name}`)
})
check('module exposes apply', typeof module.apply === 'function')
check('module injects slots and locale', JSON.stringify(module.inject) === JSON.stringify(['slots', 'locale']), module.inject)

const registrations = []
const dictionaries = []
const generationListeners = new Set()
const connection = {
  generation: {
    getSnapshot: () => ({ id: 1 }),
    subscribe: (listener) => {
      generationListeners.add(listener)
      return () => { generationListeners.delete(listener) }
    },
  },
}
const clientSessions = {
  async refresh() {
    operations.push('refresh:start')
    await Promise.resolve()
    operations.push('refresh:end')
  },
}
const fakeCtx = {
  get: (name) => name === 'connection' ? connection : name === 'sessions' ? clientSessions : undefined,
  effect: (fn) => { const dispose = fn(); return () => { if (typeof dispose === 'function') dispose() } },
  locale: {
    register: (namespace, dicts) => { dictionaries.push({ namespace, dicts }); return () => {} },
    bind: (namespace) => {
      const dict = dictionaries.find((entry) => entry.namespace === namespace)?.dicts.zh ?? {}
      return (key, vars) => {
        const template = dict[key]
        if (typeof template !== 'string') throw new Error(`missing dictionary key: ${key}`)
        if (vars === undefined) return template
        return template.replace(/\{(\w+)\}/g, (all, name) => (name in vars ? String(vars[name]) : all))
      }
    },
  },
  slots: {
    inject: (name, callback) => callback(),
    register: (options, component) => { registrations.push({ options, component }); return () => {} },
  },
}
module.apply(fakeCtx)
await new Promise((resolve) => setTimeout(resolve, 10))

check('stylesheet installed once', appended.length === 1 && appended[0].dataset.pluginCss === 'dsh-archived-sessions', appended.length)
const settingsRegistration = registrations.find((entry) => entry.options.name === 'settings.section')
check('settings section still registered', settingsRegistration !== undefined)
const menuRegistration = registrations.find((entry) => entry.options.name === 'sidebar.workspaces.session.menu.item')
check('menu row registered', menuRegistration !== undefined, registrations.map((entry) => entry.options.name))
check('menu row id is namespaced', menuRegistration?.options.id === 'archived-sessions.permanent-delete', menuRegistration?.options.id)
// Ignore the initial reconnect-cleanup status request before driving the row.
fetchCalls.length = 0

// --- render + drive one row ---------------------------------------------
function inflate(node) {
  if (node === null || node === undefined || typeof node !== 'object') return node
  if (Array.isArray(node)) return node.map(inflate)
  if (typeof node.type === 'function') return inflate(node.type({ ...node.props, children: undefined }))
  return { ...node, props: { ...node.props, children: (node.props.children ?? []).map(inflate) } }
}

// A fresh mount resets hook state, exactly as remounting the row does when the
// menu reopens; a re-render keeps it.
function resetMount() { hookSlots = [] }

function renderRow(props) {
  hookCursor = 0
  pendingEffects = []
  rerenderRequested = false
  const tree = inflate(createElement(menuRegistration.component, props))
  hookCursor = 0
  const effects = pendingEffects
  pendingEffects = []
  for (const effect of effects) effect()
  return tree
}

function findButton(node) {
  if (node === null || typeof node !== 'object') return undefined
  if (Array.isArray(node)) {
    for (const child of node) {
      const found = findButton(child)
      if (found !== undefined) return found
    }
    return undefined
  }
  if (node.type === 'button') return node
  for (const child of node.props?.children ?? []) {
    const found = findButton(child)
    if (found !== undefined) return found
  }
  return undefined
}

function textOf(node) {
  if (node === null || node === undefined) return ''
  if (typeof node === 'string' || typeof node === 'number') return String(node)
  if (Array.isArray(node)) return node.map(textOf).join('')
  return textOf(node.props?.children)
}

const menuState = { opened: 0, closed: 0 }
const useMenuOpenState = () => [true, (open) => { if (open) menuState.opened += 1; else menuState.closed += 1 }]
const rowProps = { sessionId: 'session-demo', displayTitle: '示例会话', useMenuOpenState }

let tree = renderRow(rowProps)
let button = findButton(tree)
check('row renders a menuitem button', button?.props.role === 'menuitem' && button?.props.type === 'button', button?.props)
check('row starts with the delete label', textOf(button).includes('永久删除'), textOf(button))
check('row is red through its class', String(button?.props.className).includes('das-menu-row'), button?.props.className)
check('row is not disabled while idle', button?.props.disabled === false || button?.props.disabled === undefined, button?.props.disabled)

// first activation only arms it
button.props.onClick()
check('first click requests a second confirmation', textOf(findButton(renderRow(rowProps))).includes('再次点击确认删除'), textOf(findButton(renderRow(rowProps))))
check('first click calls no Host route', fetchCalls.length === 0, fetchCalls.length)
check('first click keeps the menu open', menuState.closed === 0, menuState)

// second activation performs the deletion
tree = renderRow(rowProps)
button = findButton(tree)
check('armed row shows the confirm label', textOf(button).includes('再次点击确认删除'), textOf(button))
button.props.onClick()
await new Promise((resolve) => setTimeout(resolve, 20))
check('second click calls the delete route once', fetchCalls.length === 1, fetchCalls.map((call) => call.url))
check('delete call targets the plugin route', String(fetchCalls[0]?.url).endsWith('/plugin-archived-sessions/api/delete'), fetchCalls[0]?.url)
check('delete call carries the captured Session', JSON.stringify(fetchCalls[0]?.body) === JSON.stringify({ sessionIds: ['session-demo'], includeDescendants: true, allowUnarchived: true }), fetchCalls[0]?.body)
check('menu closes only after the Host confirmed', menuState.closed === 1, menuState)

// failure path: the menu stays open and the row offers a retry
resetMount()
fetchReply = { ok: false, error: { code: 'delete-failed', message: 'disk busy' } }
fetchCalls.length = 0
tree = renderRow(rowProps)
button = findButton(tree)
button.props.onClick()
button = findButton(renderRow(rowProps))
button.props.onClick()
await new Promise((resolve) => setTimeout(resolve, 20))
check('failed deletion keeps the menu open', menuState.closed === 1, menuState)
const failedButton = findButton(renderRow(rowProps))
check('failed deletion asks for a retry', textOf(failedButton).includes('删除失败'), textOf(failedButton))
check('failed deletion keeps the reason in the title', String(failedButton?.props.title).includes('disk busy'), failedButton?.props.title)
failedButton.props.onClick()
await new Promise((resolve) => setTimeout(resolve, 20))
check('retry issues a second request', fetchCalls.length === 2, fetchCalls.length)

// --- Settings: deletion from another entry point ---------------------------
// The archive tombstone stays unchanged while api-session/removed drops the
// summary. Only a dependency-aware status refresh can hide the already-open
// Settings row instead of leaving a misleading "record missing" entry.
resetMount()
const archivedIds = ['session-external']
const workspaceState = { archivedSessionIds: archivedIds, items: [], state: 'ready' }
const sessionState = {
  byId: {
    'session-external': {
      id: 'session-external', displayTitle: '外部删除记录', blank: false,
      running: false, updatedAt: 1,
    },
  },
}
const useWorkspaces = (selector) => selector(workspaceState)
const useSessions = (selector) => selector(sessionState)
const sectionProps = {
  t: fakeCtx.locale.bind('archived-sessions'),
  useWorkspaces,
  useSessions,
}
function renderSection() {
  hookCursor = 0
  pendingEffects = []
  rerenderRequested = false
  const tree = inflate(createElement(settingsRegistration.component, sectionProps))
  hookCursor = 0
  const effects = pendingEffects
  pendingEffects = []
  for (const effect of effects) effect()
  return tree
}
fetchCalls.length = 0
fetchReply = {
  ok: true,
  value: { entries: [{ sessionId: 'session-external', present: true, live: false, running: false }] },
}
let sectionTree = renderSection()
check('settings initially shows the archived row', textOf(sectionTree).includes('外部删除记录'), textOf(sectionTree))
await new Promise((resolve) => setTimeout(resolve, 20))
sectionTree = renderSection()
check('present status keeps the row visible', textOf(sectionTree).includes('外部删除记录'), textOf(sectionTree))
fetchCalls.length = 0
sessionState.byId = {}
fetchReply = {
  ok: true,
  value: { entries: [{ sessionId: 'session-external', present: false, live: false, running: false }] },
}
sectionTree = renderSection()
await new Promise((resolve) => setTimeout(resolve, 20))
sectionTree = renderSection()
check('summary removal refreshes status once', fetchCalls.length === 1 && String(fetchCalls[0]?.url).endsWith('/plugin-archived-sessions/api/status'), fetchCalls.map((call) => call.url))
check('externally deleted row disappears from the open Settings page', !textOf(sectionTree).includes('session-external') && !textOf(sectionTree).includes('外部删除记录'), textOf(sectionTree))

// --- Settings: descendant confirmation follows DSH 0.4 deletion origins ------
resetMount()
workspaceState.archivedSessionIds = ['session-root']
workspaceState.items = [{ workspaceId: 'w1', path: '/project', title: 'Project', sessionIds: ['session-root'] }]
sessionState.byId = {
  'session-root': { id: 'session-root', displayTitle: '根会话', running: false, updatedAt: 4 },
  'session-sub': { id: 'session-sub', parentId: 'session-root', origin: 'subagent', displayTitle: '子代理', running: false, updatedAt: 3 },
  'session-side': { id: 'session-side', parentId: 'session-root', origin: 'side', displayTitle: '侧边对话', running: false, updatedAt: 2 },
  'session-fork': { id: 'session-fork', parentId: 'session-root', origin: 'fork', displayTitle: '普通分叉', running: false, updatedAt: 1 },
}
fetchCalls.length = 0
fetchReply = { ok: true, value: { entries: [{ sessionId: 'session-root', present: true, live: false, running: false }] } }
sectionTree = renderSection()
await new Promise((resolve) => setTimeout(resolve, 20))
sectionTree = renderSection()
function findButtonsByText(node, needle) {
  const matches = []
  const visit = (current) => {
    if (current === null || current === undefined || typeof current !== 'object') return
    if (Array.isArray(current)) { for (const child of current) visit(child); return }
    if (current.type === 'button' && textOf(current).includes(needle)) matches.push(current)
    for (const child of current.props?.children ?? []) visit(child)
  }
  visit(node)
  return matches
}
const rowDelete = findButtonsByText(sectionTree, '彻底删除')[0]
check('archived row exposes permanent-delete action', rowDelete !== undefined)
rowDelete.props.onClick()
sectionTree = renderSection()
const confirmDelete = findButtonsByText(sectionTree, '确认彻底删除')[0]
check('confirmation counts subagent and side-conversation children only', textOf(sectionTree).includes('同时删除这些会话的 2 个派生会话（子代理与侧边对话）'), textOf(sectionTree))
confirmDelete.props.onClick()
await new Promise((resolve) => setTimeout(resolve, 20))
const settingsDeleteCall = fetchCalls.find((call) => String(call.url).endsWith('/plugin-archived-sessions/api/delete'))
check('settings confirmation posts only the selected root ids', JSON.stringify(settingsDeleteCall?.body) === JSON.stringify({ sessionIds: ['session-root'], includeDescendants: true }), settingsDeleteCall?.body)

// --- reconnect: refresh first, then replay removals ------------------------
operations.length = 0
fetchCalls.length = 0
for (const listener of generationListeners) listener()
await new Promise((resolve) => setTimeout(resolve, 20))
check('reconnect refreshes the Host baseline before replaying removals', JSON.stringify(operations) === JSON.stringify(['refresh:start', 'refresh:end', 'status']), operations)
check('reconnect cleanup is subscribed once', generationListeners.size === 1, generationListeners.size)

console.log(failures === 0 ? '\nALL PASSED' : `\n${failures} FAILED`)
process.exitCode = failures === 0 ? 0 : 1
