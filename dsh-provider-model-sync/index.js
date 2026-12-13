/**
 * Provider model sync — Host half of the `dsh-provider-model-sync` bundle.
 *
 * An LLM route whose model list is hand-written in `cordis.patch.yml` freezes
 * the day it is written: a gateway that ships `glm-5.4` and `minimax-m4` two
 * weeks later keeps serving whatever the file last named, and the picker keeps
 * hiding the new models. This row removes that freeze for every route it is
 * pointed at by treating the provider's own listing endpoint as the source:
 *
 * 1. read the route's current profile from the Loader entry that owns it
 *    (`llm-pi-ai` by default) — base URL, deployment headers, credential ref,
 *    exactly as that plugin already resolves them;
 * 2. `GET {baseURL}/models` with the same credential the route uses;
 * 3. project each listing row onto the adapter's model-profile fields —
 *    display name, context window, request modalities, reasoning-effort levels
 *    (and the output cap only when asked) — keeping the ids the endpoint
 *    actually advertises;
 * 4. write the resulting list back through `configEditor.edit`, which is the
 *    same seam the Models settings page uses: it validates the new profile
 *    against the adapter's own schema, persists it in the profile patch, and
 *    lets the Loader hot-reload the route. Nothing is invented locally, and a
 *    rejected write leaves the previous list serving;
 * 5. intercept `llm.discoverModels` for configured targets when the Settings
 *    surface interrogates an endpoint (`baseURL` present), so clicking "fetch
 *    available models" queries `{baseURL}/models` even when `pi-ai` ships a
 *    built-in catalog for that provider key.
 *
 * A refresh runs once shortly after mount and then every `refreshMinutes`. It
 * writes only when the materialized list actually differs, so a steady
 * endpoint costs no file churn. Every failure (route not configured yet,
 * credential missing, endpoint down, malformed reply) is logged once and
 * leaves the stored list untouched — a boot without network still starts.
 *
 * @module dsh-provider-model-sync
 */

import { appendFileSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'

/** Refresh period used when the row names none. */
const DEFAULT_REFRESH_MINUTES = 360

/** Shortest refresh period the row may name; anything faster is a typo, not a policy. */
const MIN_REFRESH_MINUTES = 5

/** One listing request's ceiling; a hung gateway must not stall the loop forever. */
const REQUEST_TIMEOUT_MS = 20_000

/** A listing larger than this is refused rather than parsed. */
const MAX_LISTING_BYTES = 4 * 1024 * 1024

/** Listing types projected by default: chat models are what a conversation route serves. */
const DEFAULT_INCLUDE_TYPES = ['chat']

/** Every reasoning level a model profile may declare, strongest last (pi-ai's own order without `off`). */
const THINKING_LEVELS = ['minimal', 'low', 'medium', 'high', 'xhigh', 'max']

/**
 * The endpoint path each pi-ai protocol calls, for gateways whose listing
 * states per-model support. A route is one protocol, so a model advertised for
 * a different one cannot be served by this route at all.
 */
const PROTOCOL_ENDPOINTS = {
  'openai-completions': '/chat/completions',
  'openai-responses': '/responses',
  'anthropic-messages': '/messages',
}

/**
 * Wait before the first attempt. The Loader builds the profile tree around the
 * mounting plugin, so the route entry this row reads may not exist yet on the
 * first tick; the delay is retried a bounded number of times rather than
 * treated as a configuration error.
 */
const START_DELAY_MS = 2_000

/** Upper bound on "the route entry is not there yet" retries before waiting a full period. */
const MAX_PENDING_ATTEMPTS = 15

/**
 * Where each refresh outcome is recorded. The row has no settings surface of
 * its own, so a timestamped line per attempt is what makes "did it run, and
 * what did the endpoint say" answerable without attaching a debugger. Rotated
 * at {@link LOG_MAX_BYTES} by truncation, so it cannot grow without bound.
 */
/** Resolve `$DSH_HOME` when non-empty, otherwise `~/.dsh`. */
function resolveDshHome() {
  const configured = process.env.DSH_HOME
  if (typeof configured === 'string' && configured.trim() !== '') return configured
  return join(homedir(), '.dsh')
}

/** Size past which the status log is restarted rather than appended to. */
const LOG_MAX_BYTES = 256 * 1024

/** Append one timestamped status line; logging never breaks a refresh. */
function record(line) {
  const logPath = join(resolveDshHome(), 'provider-model-sync.log')
  try {
    try {
      if (statSync(logPath).size > LOG_MAX_BYTES) writeFileSync(logPath, '')
    } catch {
      // Absent on the first run, which is not a problem worth reporting.
    }
    appendFileSync(logPath, `${new Date().toISOString()} ${line}\n`)
  } catch {
    // A status log that cannot be written must not fail the refresh it describes.
  }
}

/** Read the full persisted seen-models state file, or an empty object on first run / error. */
function readSyncState() {
  const statePath = join(resolveDshHome(), 'provider-model-sync-state.json')
  try {
    const parsed = JSON.parse(readFileSync(statePath, 'utf8'))
    return isRecord(parsed) && isRecord(parsed.targets) ? parsed : { version: 1, targets: {} }
  } catch {
    return { version: 1, targets: {} }
  }
}

/** Return the set of model IDs previously seen from the endpoint for `targetKey`, or `undefined` if never recorded. */
function readKnownModels(targetKey) {
  const state = readSyncState()
  const listed = state.targets[targetKey]
  if (!Array.isArray(listed)) return undefined
  return new Set(listed.filter(id => typeof id === 'string' && id.length > 0))
}

/** Persist the union of all endpoint model IDs seen for `targetKey`; never throws. */
function saveKnownModels(targetKey, knownSet) {
  const statePath = join(resolveDshHome(), 'provider-model-sync-state.json')
  try {
    const state = readSyncState()
    const nextIds = [...knownSet]
    const prevIds = Array.isArray(state.targets[targetKey]) ? state.targets[targetKey] : undefined
    if (prevIds !== undefined && prevIds.length === nextIds.length && prevIds.every((id, i) => id === nextIds[i])) {
      return
    }
    state.version = 1
    state.targets[targetKey] = nextIds
    writeFileSync(statePath, `${JSON.stringify(state, null, 2)}\n`)
  } catch {
    // State persistence failure must not break model synchronization.
  }
}

/** True for a plain JSON object, the only shape this plugin reads. */
function isRecord(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

/** A positive safe integer, or `undefined` for anything else. */
function positiveInt(value) {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0 ? value : undefined
}

/** A non-negative safe integer, or `undefined` for anything else. */
function nonNegativeInt(value) {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : undefined
}

/** A non-empty string, or `undefined`. */
function text(value) {
  return typeof value === 'string' && value.length > 0 ? value : undefined
}

/** Key-sorted JSON, so two structurally equal model lists compare equal regardless of field order. */
function canonical(value) {
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`
  if (isRecord(value)) {
    const keys = Object.keys(value).sort()
    return `{${keys.map(key => `${JSON.stringify(key)}:${canonical(value[key])}`).join(',')}}`
  }
  return JSON.stringify(value ?? null)
}

/** Resolve one credential reference through the credentials seam, then the process environment. */
async function resolveCredential(ctx, ref) {
  const credentials = ctx.get('credentials')
  if (credentials !== undefined) {
    try {
      const hit = await credentials.resolve(ref)
      const value = text(hit?.value)
      if (value !== undefined) return value
    } catch {
      // A malformed or unknown reference is answered by the environment below;
      // the route's own request path reports the real credential failure.
    }
  }
  return text(process.env[ref])
}

/** Read one row's request modalities as the adapter's `input` list. */
function modalitiesOf(row) {
  const listed = isRecord(row.modalities) ? row.modalities.input : row.inputModalities
  if (!Array.isArray(listed) || listed.length === 0) return undefined
  const hasText = listed.some(entry => entry === 'text')
  const hasImage = listed.some(entry => typeof entry === 'string' && (entry === 'image' || entry.startsWith('image/')))
  if (!hasText && !hasImage) return undefined
  return [...hasText ? ['text'] : [], ...hasImage ? ['image'] : []]
}

/**
 * Project one row's advertised reasoning levels onto `reasoningEfforts`.
 * `off` is always declared with no wire value — "supported, send nothing" —
 * because every other level the endpoint omits is pinned unsupported by the
 * adapter, and a model that cannot be turned off is worse than one whose
 * effortless form is simply the absence of the parameter.
 *
 * Two spellings are read: the enriched `capabilities.reasoning.effort` list and
 * a bare top-level `reasoningEfforts` array, which is what a gateway that skips
 * the capability block advertises.
 */
function reasoningEffortsOf(row) {
  const reasoning = isRecord(row.capabilities) ? row.capabilities.reasoning : undefined
  let stated
  if (isRecord(reasoning) && reasoning.supported === true) {
    stated = Array.isArray(reasoning.effort) ? reasoning.effort : []
  } else if (Array.isArray(row.reasoningEfforts)) {
    stated = row.reasoningEfforts
  } else {
    return undefined
  }
  const efforts = { off: null }
  for (const level of THINKING_LEVELS) if (stated.includes(level)) efforts[level] = level
  return Object.keys(efforts).length > 1 ? efforts : undefined
}

/** True when `id` matches one allowlist pattern: an exact id or a `*` glob. */
function matchesPattern(pattern, id) {
  if (!pattern.includes('*')) return pattern.toLowerCase() === id.toLowerCase()
  const body = pattern.split('*').map(part => part.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&')).join('.*')
  return new RegExp(`^${body}$`, 'iu').test(id)
}

/**
 * Project the endpoint's raw listing rows onto model-profile entries, in endpoint order.
 * @param rows - the endpoint's listing rows.
 * @param options - resolved projection options.
 * @param api - the route's wire protocol, selecting the endpoint a row must serve.
 * @returns all matching model entries from the endpoint.
 */
function projectEndpointEntries(rows, options, api) {
  const required = options.requireEndpoint ? PROTOCOL_ENDPOINTS[api] : undefined
  const entries = []
  const seen = new Set()
  for (const row of rows) {
    if (!isRecord(row)) continue
    const id = text(row.id) ?? text(row.model)
    if (id === undefined || seen.has(id)) continue
    const type = text(row.type)
    if (options.includeTypes.length > 0 && !options.includeTypes.includes(type)) continue
    if (options.includeIds.length > 0 && !options.includeIds.some(pattern => matchesPattern(pattern, id))) continue
    // A gateway that lists a model's supported endpoints is telling us which
    // protocol can actually reach it; adopting a model this route cannot call
    // would put an entry in the picker that fails on its first request.
    if (required !== undefined && Array.isArray(row.supported_endpoints)
      && !row.supported_endpoints.includes(required)) continue
    seen.add(id)
    const entry = { id }
    const name = text(row.name) ?? text(row.display_name)
    if (name !== undefined) entry.name = name
    const limit = isRecord(row.limit) ? row.limit : {}
    const contextWindow = positiveInt(limit.context) ?? positiveInt(row.context_length)
    if (contextWindow !== undefined) entry.contextWindow = contextWindow
    if (options.includeMaxTokens) {
      const maxTokens = positiveInt(limit.output)
        ?? positiveInt(row.maxOutputTokens)
        ?? positiveInt(row.max_output_tokens)
      if (maxTokens !== undefined) entry.maxTokens = maxTokens
    }
    const input = modalitiesOf(row) ?? (options.assumeImageInput ? ['text', 'image'] : undefined)
    if (input !== undefined) entry.input = input
    if (options.includeReasoningEfforts) {
      const efforts = reasoningEffortsOf(row)
      if (efforts !== undefined) entry.reasoningEfforts = efforts
    }
    entries.push(entry)
  }
  return entries
}

/**
 * Reconcile projected endpoint entries with the route's stored list and
 * previously seen endpoint IDs so manually removed models stay removed.
 * @param candidates - all matching entries from the endpoint.
 * @param options - resolved projection options.
 * @param previous - the route's currently stored models.
 * @param knownIds - model IDs previously seen from the endpoint, or `undefined` on first run.
 * @returns reconciled model entries ready for `providers.<route>.models`.
 */
function reconcileModels(candidates, options, previous, knownIds) {
  const storedIds = new Set()
  for (const entry of previous) {
    if (!isRecord(entry)) continue
    const id = text(entry.id)
    if (id !== undefined) storedIds.add(id)
  }
  const bootstrapAll = knownIds === undefined && storedIds.size === 0
  const entries = []
  const seen = new Set()
  for (const entry of candidates) {
    const keep = bootstrapAll
      || storedIds.has(entry.id)
      || (knownIds !== undefined && !knownIds.has(entry.id) && options.adoptNew)
    if (!keep) continue
    seen.add(entry.id)
    entries.push(entry)
  }
  if (!options.prune) {
    for (const entry of previous) {
      if (!isRecord(entry)) continue
      const id = text(entry.id)
      if (id === undefined || seen.has(id)) continue
      seen.add(id)
      entries.push(entry)
    }
  }
  return entries
}

/** Normalize one `targets` row, or reject it with a message naming the problem. */
function normalizeTarget(raw) {
  if (!isRecord(raw)) throw new Error('each target must be a mapping')
  const provider = text(raw.provider)
  if (provider === undefined) throw new Error('a target needs a provider route')
  const target = {
    entryId: text(raw.entryId) ?? 'llm-pi-ai',
    provider,
  }
  const baseURL = text(raw.baseURL)
  if (baseURL !== undefined) target.baseURL = baseURL
  const apiKeyRef = text(raw.apiKeyRef)
  if (apiKeyRef !== undefined) target.apiKeyRef = apiKeyRef
  if (raw.headers !== undefined) {
    if (!isRecord(raw.headers)) throw new Error(`target "${provider}" headers must be a mapping`)
    target.headers = Object.fromEntries(Object.entries(raw.headers).filter(([, value]) => typeof value === 'string'))
  }
  // Listing shapes differ enough between gateways that every projection switch
  // is overridable per target: one endpoint states `type: chat`, another states
  // nothing, and a route whose rows have no `type` must not inherit a filter
  // that would drop all of them.
  if (raw.includeTypes !== undefined) {
    if (!Array.isArray(raw.includeTypes)) throw new Error(`target "${provider}" includeTypes must be a list`)
    target.includeTypes = raw.includeTypes.filter(entry => typeof entry === 'string' && entry.length > 0)
  }
  if (raw.includeIds !== undefined) {
    if (!Array.isArray(raw.includeIds)) throw new Error(`target "${provider}" includeIds must be a list`)
    target.includeIds = raw.includeIds.filter(entry => typeof entry === 'string' && entry.length > 0)
  }
  for (const flag of ['includeMaxTokens', 'includeReasoningEfforts', 'prune', 'adoptNew', 'requireEndpoint', 'assumeImageInput']) {
    if (raw[flag] !== undefined) target[flag] = raw[flag] === true
  }
  return target
}

/** Validate the row's config once, at activation. */
export function normalizeConfig(raw) {
  const source = isRecord(raw) ? raw : {}
  const minutes = nonNegativeInt(source.refreshMinutes) ?? DEFAULT_REFRESH_MINUTES
  const includeTypes = Array.isArray(source.includeTypes)
    ? source.includeTypes.filter(entry => typeof entry === 'string' && entry.length > 0)
    : DEFAULT_INCLUDE_TYPES
  const options = {
    intervalMs: Math.max(minutes, MIN_REFRESH_MINUTES) * 60_000,
    includeTypes,
    includeIds: Array.isArray(source.includeIds)
      ? source.includeIds.filter(entry => typeof entry === 'string' && entry.length > 0)
      : [],
    includeMaxTokens: source.includeMaxTokens === true,
    includeReasoningEfforts: source.includeReasoningEfforts !== false,
    prune: source.prune !== false,
    adoptNew: source.adoptNew !== false,
    requireEndpoint: source.requireEndpoint !== false,
    assumeImageInput: source.assumeImageInput === true,
    targets: [],
  }
  if (source.targets === undefined) return options
  if (!Array.isArray(source.targets)) throw new Error('targets must be a list')
  options.targets = source.targets.map(normalizeTarget)
  return options
}

/** Printable ASCII without whitespace — the one character class HTTP auth headers accept. */
const LEGAL_API_KEY = /^[\x21-\x7E]+$/

/** Trim and validate one caller-supplied probe API key. */
function usableProbeKey(raw) {
  const value = raw.trim()
  if (value.length === 0) {
    throw new Error('this provider\'s API key is blank; enter it on the Models page, or clear it to probe unauthenticated')
  }
  if (!LEGAL_API_KEY.test(value)) {
    throw new Error('this provider\'s API key contains characters no HTTP header can carry; paste the raw key only')
  }
  return value
}

/** Merge global defaults with one target's projection overrides. */
function effectiveOptions(target, options) {
  return {
    includeTypes: target.includeTypes ?? options.includeTypes,
    includeIds: target.includeIds ?? options.includeIds,
    includeMaxTokens: target.includeMaxTokens ?? options.includeMaxTokens,
    includeReasoningEfforts: target.includeReasoningEfforts ?? options.includeReasoningEfforts,
    prune: target.prune ?? options.prune,
    adoptNew: target.adoptNew ?? options.adoptNew,
    requireEndpoint: target.requireEndpoint ?? options.requireEndpoint,
    assumeImageInput: target.assumeImageInput ?? options.assumeImageInput,
  }
}

/** Extract listing rows from `{ data: [...] }`, `{ models: [...] }`, or `{ models: { id: {...} } }`. */
function extractListingRows(listing, url) {
  if (Array.isArray(listing?.data)) return listing.data
  if (Array.isArray(listing?.models)) return listing.models
  if (isRecord(listing?.models)) {
    return Object.entries(listing.models)
      .filter(([, value]) => isRecord(value))
      .map(([id, value]) => ({ id, ...value }))
  }
  throw new Error(`${url} answered with no "data" array of models`)
}

/** Build request headers and resolve credentials for one target listing request. */
async function buildListingHeaders(ctx, target, profile, api, suppliedApiKey, url) {
  const headers = new Headers()
  headers.set('accept', 'application/json')
  for (const source of [profile?.headers, target.headers]) {
    if (!isRecord(source)) continue
    for (const [name, value] of Object.entries(source)) if (typeof value === 'string') headers.set(name, value)
  }
  const hasExplicitAuth = isRecord(target.headers)
    && Object.keys(target.headers).some((name) => {
      const lower = name.toLowerCase()
      return lower === 'authorization' || lower === 'x-api-key' || lower === 'x-goog-api-key'
    })
  let apiKey
  if (suppliedApiKey !== undefined) {
    apiKey = usableProbeKey(suppliedApiKey)
  } else if (!hasExplicitAuth) {
    const keyRef = target.apiKeyRef ?? text(profile?.apiKeyEnv)
    if (keyRef !== undefined) {
      apiKey = await resolveCredential(ctx, keyRef)
      if (apiKey === undefined) {
        throw new Error(`credential "${keyRef}" is not stored, so ${url} cannot be read`)
      }
    }
  }
  if (apiKey !== undefined) {
    if (api === 'anthropic-messages') {
      headers.set('x-api-key', apiKey)
      if (!headers.has('anthropic-version')) headers.set('anthropic-version', '2023-06-01')
    } else if (api === 'google-generative-ai') {
      headers.set('x-goog-api-key', apiKey)
    } else {
      headers.set('authorization', `Bearer ${apiKey}`)
    }
  }
  return headers
}

/** Fetch and parse `{baseURL}/models` for one configured target. */
async function fetchListing(ctx, target, profile, overrides, signal, logPrefix) {
  const baseURL = text(overrides?.baseURL) ?? target.baseURL ?? text(profile?.baseURL)
  if (baseURL === undefined) throw new Error(`route "${target.provider}" has no baseURL to list models from`)
  const api = text(overrides?.api) ?? text(profile?.api) ?? 'openai-completions'
  const url = `${baseURL.replace(/\/+$/, '')}/models`
  const headers = await buildListingHeaders(ctx, target, profile, api, overrides?.apiKey, url)
  if (signal?.aborted) return undefined
  record(`${target.provider}: ${logPrefix}${url}`)
  const timeoutSignal = AbortSignal.timeout(REQUEST_TIMEOUT_MS)
  const requestSignal = signal !== undefined ? AbortSignal.any([signal, timeoutSignal]) : timeoutSignal
  const response = await fetch(url, {
    method: 'GET',
    headers,
    redirect: 'follow',
    signal: requestSignal,
  })
  if (!response.ok) {
    throw new Error(`${url} answered ${response.status}${response.status === 401 || response.status === 403 ? '; check the credential' : ''}`)
  }
  const body = await response.text()
  if (body.length > MAX_LISTING_BYTES) throw new Error(`${url} answered with more than ${MAX_LISTING_BYTES} bytes`)
  let listing
  try {
    listing = JSON.parse(body)
  } catch (error) {
    throw new Error(`${url} did not answer with JSON (${String(error)})`)
  }
  const rows = extractListingRows(listing, url)
  record(`${target.provider}: ${url} answered ${String(response.status)} with ${String(rows.length)} row(s)`)
  return { url, api, rows }
}

/** Find a configured target matching a model-discovery request. */
function findTarget(options, settingsNs, request) {
  if (!isRecord(request)) return undefined
  const provider = text(request.provider)
  if (provider === undefined) return undefined
  return options.targets.find(target => target.entryId === settingsNs && target.provider === provider)
}

/** Interrogate one configured target's `/models` endpoint for UI model discovery. */
export async function discoverTarget(ctx, target, options, request, signal) {
  const entry = ctx.configEditor.entries().find(candidate => candidate.options.id === target.entryId)
  const current = isRecord(entry?.options.config) ? entry.options.config : {}
  const providers = isRecord(current.providers) ? current.providers : {}
  const profile = isRecord(providers[target.provider]) ? providers[target.provider] : undefined
  const fetched = await fetchListing(ctx, target, profile, request, signal, 'discovery ')
  if (fetched === undefined) throw new Error('model discovery aborted by caller')
  const effective = { ...effectiveOptions(target, options), prune: true }
  const entries = projectEndpointEntries(fetched.rows, effective, fetched.api)
  if (entries.length === 0) {
    throw new Error(`${fetched.url} listed no model matching this row's filters`)
  }
  return entries.map(entry => ({
    id: entry.id,
    name: entry.name ?? entry.id,
    ...(entry.contextWindow === undefined ? {} : { contextWindow: entry.contextWindow }),
    ...(entry.maxTokens === undefined ? {} : { maxTokens: entry.maxTokens }),
    ...(entry.input === undefined ? {} : { inputModalities: entry.input }),
  }))
}

/**
 * Synchronize one route.
 * @returns `'written'`, `'unchanged'`, or `'pending'` while the route entry is not mounted yet.
 */
export async function syncTarget(ctx, target, options, signal) {
  if (signal?.aborted) return 'aborted'
  const editor = ctx.configEditor
  const entry = editor.entries().find(candidate => candidate.options.id === target.entryId)
  // The Loader may still be composing the tree this row reads from.
  if (entry === undefined) return 'pending'
  const current = isRecord(entry.options.config) ? entry.options.config : {}
  const providers = isRecord(current.providers) ? current.providers : {}
  const profile = providers[target.provider]
  if (!isRecord(profile)) {
    throw new Error(`route "${target.provider}" is not configured on entry "${target.entryId}"; add it on the Models page first`)
  }
  const fetched = await fetchListing(ctx, target, profile, undefined, signal, 'listing ')
  if (fetched === undefined) return 'aborted'
  const { url, api, rows } = fetched
  const stored = Array.isArray(profile.models) ? profile.models : []
  // The route's own switches win over the row's, field by field, so one target
  // can adopt a listing shape the global defaults would have filtered away.
  const effective = effectiveOptions(target, options)
  const candidates = projectEndpointEntries(rows, effective, api)
  if (candidates.length === 0) throw new Error(`${url} listed no model matching this row's filters; the stored list is left alone`)
  const targetKey = `${target.entryId}/${target.provider}`
  const knownIds = readKnownModels(targetKey)
  const next = reconcileModels(candidates, effective, stored, knownIds)
  const mergedKnown = new Set(knownIds ?? [])
  for (const candidate of candidates) mergedKnown.add(candidate.id)
  saveKnownModels(targetKey, mergedKnown)
  // An empty projection would withdraw every model from a working route; that
  // is far more likely a filter typo or an unannounced gateway change than a
  // provider that now serves nothing, so it is reported instead of applied.
  if (next.length === 0) {
    if (stored.length === 0) return 'unchanged'
    throw new Error(`${url} listed no model matching this row's filters; the stored list is left alone`)
  }
  if (canonical(next) === canonical(stored)) {
    record(`${target.provider}: ${String(next.length)} model(s) already current`)
    return 'unchanged'
  }
  if (signal?.aborted) return 'aborted'
  let applied = false
  await editor.edit(entry, (raw) => {
    const rawProviders = isRecord(raw.providers) ? { ...raw.providers } : {}
    if (!isRecord(rawProviders[target.provider])) return raw
    rawProviders[target.provider] = { ...rawProviders[target.provider], models: next }
    applied = true
    return { ...raw, providers: rawProviders }
  })
  if (!applied) {
    record(`${target.provider}: skipped write because route was removed during fetch`)
    return 'unchanged'
  }
  // Announce the new catalog. A pi-ai route keeps its adapter registration and
  // its configurable-provider directory entry unchanged when only the model
  // list moves, so the Loader apply that follows this write publishes no
  // `llm/adapters-updated`; a client renders the model picker from a catalog it
  // loads once and reloads only on a forwarded event. Without this emit the
  // file, the log, and the host all show the synced list while an already-open
  // window keeps offering the models it loaded at startup.
  try {
    ctx.emit('llm/models-updated', target.provider)
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    record(`${target.provider}: wrote the list but could not announce it: ${message}`)
  }
  ctx.logger.info(`provider-model-sync: ${target.provider}: ${next.length} model(s) adopted from ${url}`)
  record(`${target.provider}: adopted ${String(next.length)} model(s) from ${url}`)
  return 'written'
}

/**
 * Run `operation` outside any in-flight HMR transaction.
 *
 * `configEditor.edit` performs its own `hmr.runExclusive`, which refuses to be
 * entered from inside another transaction — and this row is usually *mounted*
 * by one (installing or toggling the bundle, or a configuration reload), so a
 * timer scheduled straight from `apply` inherits that transaction's async
 * context and every later write fails with "HMR transactions cannot be
 * nested". Leaving the context once, before the loop schedules its first
 * timer, detaches the whole chain from the activation that created it. On a
 * cold boot there is no transaction to leave, and the operation simply runs.
 * @param ctx - a context that can resolve the `hmr` service.
 * @param operation - synchronous starter for the detached work.
 */
function outsideHmrTransaction(ctx, operation) {
  const executing = ctx.get('hmr')?.executing
  if (typeof executing?.exit !== 'function' || executing.getStore() === undefined) {
    operation()
    return
  }
  executing.exit(operation)
}

/**
 * Mount the refresh loop.
 * @param ctx - the plugin context; the row's config is the second argument.
 * @param config - `refreshMinutes`, projection switches, and `targets`.
 */
export function apply(ctx, config) {
  const options = normalizeConfig(config)
  record(`mounted: ${String(options.targets.length)} target(s), every ${String(Math.round(options.intervalMs / 60_000))} minute(s)`)
  if (options.targets.length === 0) {
    ctx.logger.info('provider-model-sync: no targets configured; nothing to synchronize')
    return
  }
  ctx.inject(['configEditor'], (editorCtx) => {
    record('configEditor available; refresh loop started')
    let stopped = false
    const controller = new AbortController()
    let sleepTimer
    let wakeSleep
    const sleep = (ms) => new Promise((resolve) => {
      if (stopped) {
        resolve()
        return
      }
      wakeSleep = resolve
      sleepTimer = setTimeout(() => {
        sleepTimer = undefined
        wakeSleep = undefined
        resolve()
      }, ms)
      if (typeof sleepTimer.unref === 'function') sleepTimer.unref()
    })
    /** Last error per target; cleared on recovery so a recurring failure logs again. */
    const lastError = new Map()
    const run = async () => {
      let delay = START_DELAY_MS
      let pendingAttempts = 0
      let queue = options.targets
      for (;;) {
        await sleep(delay)
        if (stopped) return
        const nextPending = []
        for (const target of queue) {
          if (stopped) return
          const targetKey = `${target.entryId}/${target.provider}`
          try {
            const outcome = await syncTarget(editorCtx, target, options, controller.signal)
            if (outcome === 'aborted') return
            if (outcome === 'pending') {
              nextPending.push(target)
              record(`${target.provider}: waiting for entry "${target.entryId}" to mount`)
            } else {
              lastError.delete(targetKey)
            }
          } catch (error) {
            if (stopped || controller.signal.aborted) return
            const message = error instanceof Error ? error.message : String(error)
            if (lastError.get(targetKey) !== message) {
              lastError.set(targetKey, message)
              editorCtx.logger.warn(`provider-model-sync: ${targetKey}: ${message}`)
            }
            record(`${target.provider}: failed: ${message}`)
          }
        }
        if (nextPending.length > 0 && pendingAttempts < MAX_PENDING_ATTEMPTS) {
          pendingAttempts += 1
          queue = nextPending
          delay = START_DELAY_MS
          continue
        }
        pendingAttempts = 0
        queue = options.targets
        delay = options.intervalMs
      }
    }
    editorCtx.inject(['llm'], (llmCtx) => {
      llmCtx.effect(() => {
        const runtime = llmCtx.llm?.typertRemote?.service ?? llmCtx.llm
        if (runtime === undefined || typeof runtime.discoverModels !== 'function') return undefined
        let active = true
        const previous = runtime.discoverModels
        const hadOwn = Object.hasOwn(runtime, 'discoverModels')
        const wrapped = async (settingsNs, request, signal) => {
          if (active && isRecord(request) && text(request.baseURL) !== undefined) {
            const matched = findTarget(options, settingsNs, request)
            if (matched !== undefined) {
              try {
                return await discoverTarget(editorCtx, matched, options, request, signal)
              } catch (error) {
                const message = error instanceof Error ? error.message : String(error)
                record(`${matched.provider}: discovery failed: ${message}`)
                throw error
              }
            }
          }
          return await previous.call(runtime, settingsNs, request, signal)
        }
        runtime.discoverModels = wrapped
        record('llm.discoverModels hook installed')
        return () => {
          active = false
          if (runtime.discoverModels === wrapped) {
            if (hadOwn) runtime.discoverModels = previous
            else delete runtime.discoverModels
          }
        }
      }, 'provider-model-sync: discovery override')
    })
    editorCtx.effect(() => {
      outsideHmrTransaction(editorCtx, () => { void run() })
      return () => {
        stopped = true
        controller.abort()
        if (sleepTimer !== undefined) {
          clearTimeout(sleepTimer)
          sleepTimer = undefined
        }
        if (wakeSleep !== undefined) {
          const resolve = wakeSleep
          wakeSleep = undefined
          resolve()
        }
      }
    }, 'provider-model-sync: model refresh loop')
  })
}
