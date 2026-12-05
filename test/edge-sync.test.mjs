import assert from 'node:assert/strict'
import { mkdtemp, readFile, readdir, rmdir, unlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { createRefreshRequest, readBillingAccount, readEdgeState } from '../src/edge-bridge.mjs'
import { acceptNewerSnapshot, edgeRefreshResult, isEdgeOnline, sanitizeEdgeState } from '../src/edge-state.mjs'

const checkedAt = '2025-01-09T02:30:00.000Z'
const now = Date.parse(checkedAt)

test('an Edge refresh keeps zero or negative prepaid values and strips unrelated data', () => {
  assert.deepEqual(sanitizeEdgeState({
    snapshot: { promo: 0, prepaid: -12.5, checkedAt, unused: 'discard' },
    attempt: { id: 'refresh-id', status: 'ok', at: '2025-01-09T02:30:00.0003374+00:00' },
    heartbeat: '2025-01-09T02:30:00.0009763+00:00',
    unused: 'discard',
  }, now), {
    snapshot: { promo: 0, prepaid: -12.5, checkedAt },
    attempt: { id: 'refresh-id', status: 'ok', error: null, at: checkedAt },
    heartbeat: checkedAt,
  })
})

test('invalid balances, fabricated times, and incomplete rows cannot replace verified amounts', () => {
  for (const snapshot of [
    { promo: -1, prepaid: 640, checkedAt },
    { promo: '1507', prepaid: 640, checkedAt },
    { promo: 1507, checkedAt },
    { promo: 1507, prepaid: 640, checkedAt: '2025-01-09T03:00:00.000Z' },
    { promo: 1507, prepaid: 640, checkedAt: '2025-02-30T02:30:00Z' },
  ]) {
    assert.equal(sanitizeEdgeState({ snapshot }, now).snapshot, null)
  }
})

test('refresh preserves a user reminder and only replaces older snapshots', () => {
  const current = { promo: 1507, prepaid: 640, threshold: 200, checkedAt }
  assert.equal(acceptNewerSnapshot(current, { promo: 100, prepaid: 5, checkedAt }), null)
  assert.equal(acceptNewerSnapshot(current, { promo: 100, prepaid: 5, checkedAt: '2025-01-09T02:29:59.000Z' }), null)
  assert.deepEqual(acceptNewerSnapshot(current, { promo: 100, prepaid: 5, checkedAt: '2025-01-09T02:31:00.000Z' }), {
    promo: 100, prepaid: 5, checkedAt: '2025-01-09T02:31:00.000Z', threshold: 200,
  })
  const disabled = { ...current, threshold: null, alertConfigured: true }
  assert.deepEqual(acceptNewerSnapshot(disabled, { promo: 100, prepaid: 5, checkedAt: '2025-01-09T02:31:00.000Z' }), {
    promo: 100, prepaid: 5, checkedAt: '2025-01-09T02:31:00.000Z', threshold: null, alertConfigured: true,
  })
  assert.equal(isEdgeOnline(checkedAt, now + 90_000), true)
  assert.equal(isEdgeOnline(checkedAt, now + 90_001), false)
  assert.equal(isEdgeOnline(null, now), false)
})

test('a request can share a scheduled refresh that completes just after the click', () => {
  const request = { id: 'button', started: now + 100 }
  const snapshot = { promo: 500, prepaid: 640, checkedAt }
  const attempt = { id: 'scheduled', status: 'ok', at: '2025-01-09T02:30:00.200Z' }
  assert.equal(edgeRefreshResult(request, { snapshot, attempt }), 'ok')
  assert.equal(edgeRefreshResult(request, { snapshot, attempt: { ...attempt, at: checkedAt } }), null)
  assert.equal(edgeRefreshResult(request, { snapshot, attempt: { ...attempt, status: 'error', error: 'login' } }), 'login')
})

test('the IPC file exchange ignores incomplete state and writes one complete UUID request', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'gemini-edge-sync-test-'))
  t.after(async () => {
    for (const name of await readdir(directory)) await unlink(join(directory, name))
    await rmdir(directory)
  })

  assert.deepEqual(await readEdgeState(directory), { snapshot: null, attempt: null, heartbeat: null })
  await writeFile(join(directory, 'state.json'), '{"snapshot":', 'utf8')
  assert.deepEqual(await readEdgeState(directory), { snapshot: null, attempt: null, heartbeat: null })
  await writeFile(join(directory, 'state.json'), '\uFEFF' + JSON.stringify({
    snapshot: { promo: 1, prepaid: 2, checkedAt },
  }), 'utf8')
  assert.equal((await readEdgeState(directory)).snapshot.promo, 1)

  const id = await createRefreshRequest(directory)
  assert.match(id, /^[0-9a-f-]{36}$/)
  assert.deepEqual((await readdir(directory)).sort(), [`request-${id}.json`, 'state.json'].sort())
  const request = JSON.parse(await readFile(join(directory, `request-${id}.json`), 'utf8'))
  assert.equal(request.id, id)
  assert.ok(Number.isFinite(Date.parse(request.createdAt)))
})

test('the configured billing account must be a Cloud Billing account ID', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'gemini-edge-settings-test-'))
  const settings = join(directory, 'settings.json')
  t.after(async () => {
    await unlink(settings)
    await rmdir(directory)
  })

  assert.equal(await readBillingAccount(directory), null)
  await writeFile(settings, '{"billingAccountId":"not-an-account"}', 'utf8')
  assert.equal(await readBillingAccount(directory), null)
  await writeFile(settings, '{"billingAccountId":"ABCDEF-012345-6789AB"}', 'utf8')
  assert.equal(await readBillingAccount(directory), 'ABCDEF-012345-6789AB')
})
