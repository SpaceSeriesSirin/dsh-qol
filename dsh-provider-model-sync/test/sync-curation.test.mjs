import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { normalizeConfig, syncTarget, discoverTarget } from '../index.js'

const tempHome = mkdtempSync(join(tmpdir(), 'dsh-pms-test-'))
process.env.DSH_HOME = tempHome

function makeRows(count, { extra = [], omit = [], nameSuffix = '' } = {}) {
  const omitSet = new Set(omit)
  const rows = []
  for (let i = 1; i <= count; i += 1) {
    const id = `model-${i}`
    if (omitSet.has(id)) continue
    rows.push({
      id,
      name: `Model ${i}${nameSuffix}`,
      type: 'chat',
      limit: { context: 128000 },
      modalities: { input: ['text'] },
    })
  }
  for (const row of extra) rows.push(row)
  return rows
}

function makeHarness(initialModels, { provider = 'demo-gw' } = {}) {
  let storedModels = structuredClone(initialModels)
  const emitted = []
  const editArgumentCounts = []
  const entry = {
    options: {
      id: 'llm-pi-ai',
      get config() {
        return {
          providers: {
            [provider]: {
              api: 'openai-completions',
              baseURL: 'https://example.test/v1',
              models: storedModels,
            },
          },
        }
      },
    },
  }
  const ctx = {
    configEditor: {
      entries: () => [entry],
      edit: async (_entry, updater) => {
        const current = {
          providers: {
            [provider]: {
              api: 'openai-completions',
              baseURL: 'https://example.test/v1',
              models: storedModels,
            },
          },
        }
        // DSH 0.4 calls the change callback with (current, inherited).
        const inherited = structuredClone(current)
        const next = updater(current, inherited)
        editArgumentCounts.push(2)
        storedModels = next.providers[provider].models
      },
    },
    get: () => undefined,
    emit: (event, payload) => emitted.push([event, payload]),
    logger: { info() {}, warn() {} },
  }
  return {
    ctx,
    getModels: () => storedModels,
    setModels: (models) => { storedModels = structuredClone(models) },
    emitted,
    editArgumentCounts,
  }
}

let currentRows = []
globalThis.fetch = async () => ({
  ok: true,
  status: 200,
  text: async () => JSON.stringify({ data: currentRows }),
})

let passed = 0
async function test(name, fn) {
  await fn()
  passed += 1
  console.log(`ok   ${name}`)
}

try {
  // 1. Fresh empty route bootstraps all 50 models.
  await test('empty route bootstraps all endpoint models', async () => {
    currentRows = makeRows(50)
    const h = makeHarness([], { provider: 'gw-bootstrap' })
    const options = normalizeConfig({ targets: [{ provider: 'gw-bootstrap' }] })
    const outcome = await syncTarget(h.ctx, options.targets[0], options)
    assert.equal(outcome, 'written')
    assert.equal(h.getModels().length, 50)
    assert.equal(h.editArgumentCounts.at(-1), 2)
    assert.deepEqual(h.emitted.at(-1), ['llm/models-updated', 'gw-bootstrap'])
  })

  // 2. Exact bug reproduction: user removes 45 models keeping 5; next sync must NOT re-add the 45.
  await test('user-removed models are not re-added on reopen/refresh', async () => {
    currentRows = makeRows(50)
    const h = makeHarness([], { provider: 'gw-curated' })
    const options = normalizeConfig({ targets: [{ provider: 'gw-curated' }] })
    await syncTarget(h.ctx, options.targets[0], options)
    assert.equal(h.getModels().length, 50)

    // User manually keeps only 5 models in Settings UI.
    h.setModels(h.getModels().slice(0, 5))
    // Provider also updates model metadata on next boot.
    currentRows = makeRows(50, { nameSuffix: ' v2' })
    const outcome = await syncTarget(h.ctx, options.targets[0], options)
    assert.equal(outcome, 'written')
    assert.deepEqual(
      h.getModels().map((m) => m.id),
      ['model-1', 'model-2', 'model-3', 'model-4', 'model-5'],
    )
    assert.equal(h.getModels()[0].name, 'Model 1 v2')
  })

  // 3. Pre-existing curated route before any state file exists keeps only the stored subset.
  await test('pre-existing curated route without state file preserves user subset', async () => {
    currentRows = makeRows(50)
    const h = makeHarness([
      { id: 'model-2', name: 'Model 2' },
      { id: 'model-7', name: 'Model 7' },
    ], { provider: 'gw-preexisting' })
    const options = normalizeConfig({ targets: [{ provider: 'gw-preexisting' }] })
    await syncTarget(h.ctx, options.targets[0], options)
    assert.deepEqual(h.getModels().map((m) => m.id), ['model-2', 'model-7'])
  })

  // 4. Genuinely new model launched by provider is adopted when adoptNew is true (default),
  //    and skipped when adoptNew is false.
  await test('brand-new provider model is adopted by default without resurrecting removed models', async () => {
    currentRows = makeRows(50)
    const h = makeHarness([], { provider: 'gw-new' })
    const options = normalizeConfig({ targets: [{ provider: 'gw-new' }] })
    await syncTarget(h.ctx, options.targets[0], options)
    h.setModels(h.getModels().slice(0, 5))

    currentRows = makeRows(50, {
      extra: [{ id: 'model-51-new', name: 'Model 51 New', type: 'chat', limit: { context: 256000 } }],
    })
    await syncTarget(h.ctx, options.targets[0], options)
    assert.deepEqual(
      h.getModels().map((m) => m.id),
      ['model-1', 'model-2', 'model-3', 'model-4', 'model-5', 'model-51-new'],
    )
  })

  await test('adoptNew: false never adds newly launched models automatically', async () => {
    currentRows = makeRows(50)
    const h = makeHarness([], { provider: 'gw-no-new' })
    const options = normalizeConfig({ adoptNew: false, targets: [{ provider: 'gw-no-new' }] })
    await syncTarget(h.ctx, options.targets[0], options)
    h.setModels(h.getModels().slice(0, 5))

    currentRows = makeRows(50, {
      extra: [{ id: 'model-51-new', name: 'Model 51 New', type: 'chat' }],
    })
    const outcome = await syncTarget(h.ctx, options.targets[0], options)
    assert.equal(outcome, 'unchanged')
    assert.equal(h.getModels().length, 5)
  })

  // 5. User manually re-adds a previously removed model in UI -> stays kept.
  await test('manually re-added model stays kept on subsequent syncs', async () => {
    currentRows = makeRows(50)
    const h = makeHarness([], { provider: 'gw-readd' })
    const options = normalizeConfig({ targets: [{ provider: 'gw-readd' }] })
    await syncTarget(h.ctx, options.targets[0], options)
    h.setModels(h.getModels().slice(0, 5))
    await syncTarget(h.ctx, options.targets[0], options)

    // User manually re-adds model-10 in UI.
    h.setModels([...h.getModels(), { id: 'model-10', name: 'Model 10' }])
    await syncTarget(h.ctx, options.targets[0], options)
    assert.deepEqual(
      h.getModels().map((m) => m.id),
      ['model-1', 'model-2', 'model-3', 'model-4', 'model-5', 'model-10'],
    )
  })

  // 6. Transient endpoint blip does not resurrect a previously removed model.
  await test('transient endpoint disappearance does not resurrect a removed model', async () => {
    currentRows = makeRows(50)
    const h = makeHarness([], { provider: 'gw-blip' })
    const options = normalizeConfig({ targets: [{ provider: 'gw-blip' }] })
    await syncTarget(h.ctx, options.targets[0], options)
    h.setModels(h.getModels().slice(0, 5))

    // Blip: model-20 temporarily disappears from endpoint.
    currentRows = makeRows(50, { omit: ['model-20'] })
    await syncTarget(h.ctx, options.targets[0], options)

    // Recovery: model-20 returns on endpoint; must still stay excluded.
    currentRows = makeRows(50)
    await syncTarget(h.ctx, options.targets[0], options)
    assert.deepEqual(
      h.getModels().map((m) => m.id),
      ['model-1', 'model-2', 'model-3', 'model-4', 'model-5'],
    )
  })

  // 7. Prune removes a kept model that the provider dropped when prune: true.
  await test('prune removes a kept model dropped by provider', async () => {
    currentRows = makeRows(10)
    const h = makeHarness([], { provider: 'gw-prune' })
    const options = normalizeConfig({ prune: true, targets: [{ provider: 'gw-prune' }] })
    await syncTarget(h.ctx, options.targets[0], options)
    h.setModels(h.getModels().slice(0, 3))

    currentRows = makeRows(10, { omit: ['model-2'] })
    await syncTarget(h.ctx, options.targets[0], options)
    assert.deepEqual(h.getModels().map((m) => m.id), ['model-1', 'model-3'])
  })

  // 8. UI discovery still returns all 50 endpoint models.
  await test('discoverTarget still returns full endpoint list for UI picker', async () => {
    currentRows = makeRows(50)
    const h = makeHarness([{ id: 'model-1', name: 'Model 1' }], { provider: 'gw-discover' })
    const options = normalizeConfig({ targets: [{ provider: 'gw-discover' }] })
    const discovered = await discoverTarget(h.ctx, options.targets[0], options, {
      provider: 'gw-discover',
      baseURL: 'https://example.test/v1',
    })
    assert.equal(discovered.length, 50)
  })

  console.log(`\nALL PASSED (${passed} tests)`)
} finally {
  rmSync(tempHome, { recursive: true, force: true })
}
