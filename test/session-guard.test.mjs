import assert from 'node:assert/strict'
import test from 'node:test'
import { resolveSessionProvider, stopGoogleSessions } from '../src/session-guard.mjs'

function mockClient({
  active = {},
  sessions = {},
  defaultModel = null,
  interruptResult = () => ({ interrupted: true }),
  failActive = false,
  failGet = new Set(),
  failInterrupt = new Set(),
} = {}) {
  const interruptedCalls = []
  return {
    interruptedCalls,
    session: {
      async active() {
        if (failActive) throw new Error('active failed')
        return active
      },
      async get({ sessionID }) {
        if (failGet.has(sessionID)) throw new Error(`get failed: ${sessionID}`)
        return sessions[sessionID]
      },
      async interrupt({ sessionID }) {
        interruptedCalls.push(sessionID)
        if (failInterrupt.has(sessionID)) throw new Error(`interrupt failed: ${sessionID}`)
        return interruptResult(sessionID)
      },
    },
    model: {
      async default() {
        return { data: defaultModel }
      },
    },
  }
}

test('resolveSessionProvider inherits parent model when child omits model and falls back to server default', async () => {
  const client = mockClient({
    sessions: {
      parent: { id: 'parent', model: { providerID: 'google', id: 'gemini-4-neon' } },
      child: { id: 'child', parentID: 'parent' },
      orphan: { id: 'orphan', location: { directory: 'C:\\repo' } },
    },
    defaultModel: { providerID: 'bailian', id: 'qwen3.8-flash' },
  })

  assert.equal((await resolveSessionProvider(client, 'child')).providerID, 'google')
  assert.equal((await resolveSessionProvider(client, 'orphan')).providerID, 'bailian')
})

test('stopGoogleSessions interrupts only running google sessions and skips other providers', async () => {
  const primary = mockClient({
    active: {
      ses_google: { type: 'running' },
      ses_child_google: { type: 'running' },
      ses_bailian: { type: 'running' },
      ses_default_google: { type: 'running' },
    },
    sessions: {
      ses_google: { id: 'ses_google', title: 'Gemini task', model: { providerID: 'google', id: 'gemini-4-neon' } },
      ses_child_google: { id: 'ses_child_google', parentID: 'ses_google', title: 'Subtask' },
      ses_bailian: { id: 'ses_bailian', title: 'Qwen task', model: { providerID: 'bailian', id: 'qwen3.8-flash' } },
      ses_default_google: { id: 'ses_default_google', title: 'Default model task' },
    },
    defaultModel: { providerID: 'google', id: 'gemini-4-hydrogen' },
  })

  const secondary = mockClient({
    active: { ses_not_stopped: { type: 'running' } },
    sessions: {
      ses_not_stopped: { id: 'ses_not_stopped', model: { providerID: 'google', id: 'gemini-4-neon' } },
    },
    interruptResult: () => ({ interrupted: false }),
  })

  const result = await stopGoogleSessions([
    { id: 'sidecar', client: primary },
    { id: 'sidecar', client: primary },
    { id: 'remote', client: secondary },
  ])

  assert.deepEqual(primary.interruptedCalls, ['ses_google', 'ses_child_google', 'ses_default_google'])
  assert.deepEqual(secondary.interruptedCalls, ['ses_not_stopped'])
  assert.equal(result.attempted.length, 4)
  assert.deepEqual(
    result.stopped.map((item) => `${item.serverId}:${item.sessionID}`),
    ['sidecar:ses_google', 'sidecar:ses_child_google', 'sidecar:ses_default_google'],
  )
})

test('stopGoogleSessions isolates server and session errors and returns empty when idle', async () => {
  const broken = mockClient({ failActive: true })
  const partial = mockClient({
    active: {
      ses_bad_get: { type: 'running' },
      ses_bad_interrupt: { type: 'running' },
      ses_ok: { type: 'running' },
    },
    sessions: {
      ses_bad_interrupt: { id: 'ses_bad_interrupt', model: { providerID: 'google', id: 'gemini-4-neon' } },
      ses_ok: { id: 'ses_ok', model: { providerID: 'google', id: 'gemini-4-neon' } },
    },
    failGet: new Set(['ses_bad_get']),
    failInterrupt: new Set(['ses_bad_interrupt']),
  })
  const idle = mockClient({ active: {} })

  const res = await stopGoogleSessions([
    { id: 'broken', client: broken },
    { id: 'partial', client: partial },
    { id: 'idle', client: idle },
  ])

  assert.deepEqual(res.stopped.map((item) => item.sessionID), ['ses_ok'])
  assert.deepEqual(await stopGoogleSessions([{ id: 'idle', client: idle }]), { attempted: [], stopped: [] })
})
