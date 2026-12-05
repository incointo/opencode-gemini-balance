const host = 'com.opencodex.gemini_balance'
const reconnectAlarm = 'gemini-balance.reconnect'
const account = 'AAAAAA-BBBBBB-CCCCCC'
const sources = {
  promo: `https://console.cloud.google.com/billing/${account}/credits/all`,
  prepaid: `https://aistudio.google.com/billing?billing=${account}`,
}

let port
let reading
const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

async function readPage(kind) {
  const tab = await chrome.tabs.create({ url: sources[kind], active: false })
  if (!Number.isInteger(tab.id)) throw new Error('timeout')

  let previous
  let reachedPage = false
  let retried = false
  const started = Date.now()
  const deadline = started + 44_000
  try {
    while (Date.now() < deadline) {
      const current = await chrome.tabs.get(tab.id).catch(() => null)
      if (!current) throw new Error('timeout')
      if (current.url?.startsWith('https://accounts.google.com/')) throw new Error('login')

      const page = await chrome.tabs.sendMessage(tab.id, { type: 'gemini-balance.read' }, { frameId: 0 }).catch(() => null)
      if (page?.kind === kind) reachedPage = true
      const reply = kind === 'prepaid' && page?.kind === kind && page.state === 'frame'
        ? await chrome.tabs.sendMessage(tab.id, { type: 'gemini-balance.read-prepay-frame' }).catch(() => null)
        : page
      if (reply?.kind === kind) {
        if (reply.state === 'login') throw new Error('login')
        if (Number.isFinite(reply.amount)) {
          if (reply.amount === previous) return reply.amount
          previous = reply.amount
        } else {
          previous = undefined
        }
      } else {
        previous = undefined
      }
      const retryAfter = current.status === 'loading' ? 15_000 : 8_000
      if (!retried && !current.active && previous === undefined && Date.now() >= started + retryAfter) {
        retried = true
        reachedPage = false
        if (current.url === sources[kind] || page?.kind === kind) {
          await chrome.tabs.reload(tab.id, { bypassCache: true }).catch(() => {})
        } else {
          await chrome.tabs.update(tab.id, { url: sources[kind] }).catch(() => {})
        }
      }
      await pause(750)
    }
    throw new Error(reachedPage ? 'not_found' : 'timeout')
  } finally {
    const current = await chrome.tabs.get(tab.id).catch(() => null)
    if (current && !current.active) await chrome.tabs.remove(tab.id).catch(() => {})
  }
}

async function readBoth() {
  const reads = await Promise.allSettled([readPage('promo'), readPage('prepaid')])
  const statuses = reads.map((read) => {
    if (read.status === 'fulfilled') return 'ok'
    const error = read.reason?.message
    return error === 'login' || error === 'not_found' ? error : 'timeout'
  })
  void chrome.action.setTitle({
    title: `刷新 OpenCode Gemini 余额 · Cloud Credits: ${statuses[0]} · AI Studio Prepay: ${statuses[1]}`,
  }).catch(() => {})
  if (statuses.every((status) => status === 'ok')) {
    return { ok: true, promo: reads[0].value, prepaid: reads[1].value, checkedAt: new Date().toISOString() }
  }
  return { ok: false, error: statuses.includes('login') ? 'login' : statuses.includes('not_found') ? 'not_found' : 'timeout' }
}

function connect() {
  if (port) return port
  const connection = chrome.runtime.connectNative(host)
  port = connection
  connection.onDisconnect.addListener(() => {
    void chrome.runtime.lastError
    if (port === connection) port = undefined
  })
  connection.onMessage.addListener((message) => {
    if (message?.type !== 'refresh' || typeof message.id !== 'string' || !message.id || message.id.length > 128) return
    reading ??= readBoth().finally(() => { reading = undefined })
    void reading.then((result) => {
      if (port === connection) connection.postMessage({ type: 'result', id: message.id, ...result })
    }).catch(() => {})
  })
  connection.postMessage({ type: 'hello' })
  return connection
}

function start() {
  void chrome.alarms.get(reconnectAlarm).then((alarm) => {
    if (!alarm) return chrome.alarms.create(reconnectAlarm, { periodInMinutes: 0.5 })
  }).catch(() => {})
  try { return connect() } catch { return undefined }
}

chrome.runtime.onInstalled.addListener(start)
chrome.runtime.onStartup.addListener(start)
chrome.alarms.onAlarm.addListener((alarm) => {
  if (alarm.name === reconnectAlarm) start()
})
chrome.action.onClicked.addListener(() => {
  try { start()?.postMessage({ type: 'request' }) } catch { /* retry on the next alarm */ }
})
start()
