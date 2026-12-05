import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import test from 'node:test'
import { runInNewContext } from 'node:vm'

const source = await readFile(new URL('./background.js', import.meta.url), 'utf8')

function listener() {
  let callback
  return { addListener(registered) { callback = registered }, emit(value) { callback(value) } }
}

function activate({ login = false, activePrepayTab = false, prepay = 'ready', inaccessibleURL = false } = {}) {
  const outgoing = []
  const requestedHost = []
  const createdTabs = []
  const closedTabs = []
  const reloadedTabs = []
  const navigatedTabs = []
  const titles = []
  const browserMessages = []
  const tabState = new Map()
  let now = Date.now()
  class Clock extends Date {
    static now() { return now }
  }
  const port = { onMessage: listener(), onDisconnect: listener(), postMessage(message) {
    outgoing.push(JSON.parse(JSON.stringify(message)))
  } }
  const chrome = {
    runtime: {
      onInstalled: listener(), onStartup: listener(),
      connectNative(host) { requestedHost.push(host); return port },
    },
    alarms: { onAlarm: listener(), async create() {}, async get() {} },
    action: { onClicked: listener(), async setTitle({ title }) { titles.push(title) } },
    tabs: {
      async create(tab) {
        createdTabs.push(tab)
        const id = createdTabs.length
        const actual = { ...tab, id, status: 'complete', active: tab.url.includes('aistudio.google.com') && activePrepayTab }
        tabState.set(id, actual)
        return actual
      },
      async get(id) {
        const tab = tabState.get(id)
        return inaccessibleURL && tab?.url.includes('aistudio.google.com') ? { ...tab, url: undefined } : tab
      },
      async reload(id, options) { reloadedTabs.push([id, options.bypassCache]) },
      async update(id, options) { navigatedTabs.push([id, options.url]) },
      async sendMessage(id, message, options) {
        browserMessages.push([id, message.type, options?.frameId])
        if (tabState.get(id).url.includes('console.cloud.google.com')) return { kind: 'promo', amount: 1264.39 }
        if (login) return { kind: 'prepaid', state: 'login' }
        if (prepay === 'frame') return message.type === 'gemini-balance.read-prepay-frame'
          ? { kind: 'prepaid', amount: 640 } : { kind: 'prepaid', state: 'frame' }
        if (prepay === 'persistent-failure') return { kind: 'prepaid', state: 'not_found' }
        if (prepay === 'after-reload' && !reloadedTabs.length) return { kind: 'prepaid', state: 'not_found' }
        if (prepay === 'after-navigation' && !navigatedTabs.length) throw new Error('No content script')
        return { kind: 'prepaid', amount: 640 }
      },
      async remove(id) { closedTabs.push(id); tabState.delete(id) },
    },
  }
  runInNewContext(source, { chrome, setTimeout: (fn, ms) => setImmediate(() => { now += ms; fn() }), Date: Clock })
  return { chrome, port, requestedHost, outgoing, createdTabs, closedTabs, reloadedTabs, navigatedTabs, titles, browserMessages }
}

async function waitForResults(outgoing, expected) {
  for (let attempt = 0; attempt < 140 && outgoing.filter((message) => message.type === 'result').length < expected; attempt++) {
    await new Promise((resolve) => setImmediate(resolve))
  }
  return outgoing.filter((message) => message.type === 'result')
}

test('a concurrent native refresh shares both exact billing reads and only returns the amounts and verification time', async () => {
  const setup = activate({ activePrepayTab: true })
  setup.port.onMessage.emit({ type: 'refresh', id: 'first' })
  setup.port.onMessage.emit({ type: 'refresh', id: 'second' })
  const results = await waitForResults(setup.outgoing, 2)
  assert.deepEqual(setup.requestedHost, ['com.opencodex.gemini_balance'])
  assert.deepEqual(setup.createdTabs.map((tab) => [tab.url, tab.active]), [
    ['https://console.cloud.google.com/billing/AAAAAA-BBBBBB-CCCCCC/credits/all', false],
    ['https://aistudio.google.com/billing?billing=AAAAAA-BBBBBB-CCCCCC', false],
  ])
  assert.deepEqual(setup.closedTabs, [1])
  assert.equal(setup.browserMessages.some(([, type]) => type === 'gemini-balance.read-prepay-frame'), false)
  assert.equal(results.length, 2)
  for (const [index, result] of results.entries()) {
    const { checkedAt, ...values } = result
    assert.equal(new Date(checkedAt).toISOString(), checkedAt)
    assert.deepEqual(values, { type: 'result', id: index === 0 ? 'first' : 'second', ok: true, promo: 1264.39, prepaid: 640 })
  }
})

test('if a billing page requires sign-in, it sends only a failure and closes both owned inactive tabs', async () => {
  const setup = activate({ login: true })
  setup.port.onMessage.emit({ type: 'refresh', id: 'signed-out' })
  const results = await waitForResults(setup.outgoing, 1)
  assert.deepEqual(results, [{ type: 'result', id: 'signed-out', ok: false, error: 'login' }])
  assert.deepEqual(setup.closedTabs.toSorted(), [1, 2])
  assert.deepEqual(setup.reloadedTabs, [])
})

test('a not-found Prepay card retries once, without reloading the successfully read Cloud tab', async () => {
  const setup = activate({ prepay: 'after-reload' })
  setup.port.onMessage.emit({ type: 'refresh', id: 'recover' })
  const [result] = await waitForResults(setup.outgoing, 1)
  assert.equal(result?.ok, true)
  assert.deepEqual(setup.reloadedTabs, [[2, true]])
  assert.match(setup.titles.at(-1), /Cloud Credits: ok.*AI Studio Prepay: ok/)
})

test('persistent failure makes exactly one retry and sets a sanitized per-source diagnostic', async () => {
  const setup = activate({ prepay: 'persistent-failure' })
  setup.port.onMessage.emit({ type: 'refresh', id: 'still-unavailable' })
  const results = await waitForResults(setup.outgoing, 1)
  assert.deepEqual(results, [{ type: 'result', id: 'still-unavailable', ok: false, error: 'not_found' }])
  assert.deepEqual(setup.reloadedTabs, [[2, true]])
  assert.match(setup.titles.at(-1), /Cloud Credits: ok.*AI Studio Prepay: not_found/)
  assert.doesNotMatch(setup.titles.at(-1), /1264|640|https/)
})

test('if the current tab URL is inaccessible and its content script never loaded, retry navigates to the exact billing source', async () => {
  const setup = activate({ prepay: 'after-navigation', inaccessibleURL: true })
  setup.port.onMessage.emit({ type: 'refresh', id: 'renavigate' })
  const [result] = await waitForResults(setup.outgoing, 1)
  assert.equal(result?.ok, true)
  assert.deepEqual(setup.reloadedTabs, [])
  assert.deepEqual(setup.navigatedTabs, [[2, 'https://aistudio.google.com/billing?billing=AAAAAA-BBBBBB-CCCCCC']])
})

test('only a guarded prepay top frame response allows broadcasting its dedicated child-frame message', async () => {
  const setup = activate({ prepay: 'frame' })
  setup.port.onMessage.emit({ type: 'refresh', id: 'iframe' })
  const [result] = await waitForResults(setup.outgoing, 1)
  assert.equal(result?.prepaid, 640)
  assert.deepEqual(setup.browserMessages.filter(([id]) => id === 2), [
    [2, 'gemini-balance.read', 0],
    [2, 'gemini-balance.read-prepay-frame', undefined],
    [2, 'gemini-balance.read', 0],
    [2, 'gemini-balance.read-prepay-frame', undefined],
  ])
  assert.ok(setup.browserMessages.filter(([id]) => id === 1).every(([, type, frameId]) => type === 'gemini-balance.read' && frameId === 0))
})
