import assert from 'node:assert/strict'
import test from 'node:test'
import { balanceMonitorDecision, createAlertDelivery } from '../src/balance-monitor.mjs'
import { sanitizeEdgeState } from '../src/edge-state.mjs'

const now = Date.parse('2025-01-10T01:00:00.000Z')
const fiveMinutes = 5 * 60_000
const ago = (age) => new Date(now - age).toISOString()
const state = (promo, {
  prepaid = 640,
  snapshotAge = 1000,
  heartbeatAge = 1000,
  status = 'ok',
  attemptAge = snapshotAge,
} = {}) => sanitizeEdgeState({
  snapshot: promo === null ? null : { promo, prepaid, checkedAt: ago(snapshotAge) },
  heartbeat: heartbeatAge === null ? null : ago(heartbeatAge),
  attempt: status === null ? null : { id: 'latest', status, at: ago(attemptAge), error: status === 'error' ? 'timeout' : null },
}, now)

function decide(current, thresholds, alertedThreshold = null, lastRequest = null) {
  return balanceMonitorDecision(current, thresholds, alertedThreshold, lastRequest, now)
}

test('disabled monitoring clears the previous threshold latch', () => {
  assert.deepEqual(decide(state(0), null, 100), { refresh: false, alert: null, nextAlertedThreshold: null, stop: null })
  assert.deepEqual(
    decide(state(0), { alertThreshold: null, stopThreshold: null }, 100),
    { refresh: false, alert: null, nextAlertedThreshold: null, stop: null },
  )
})

test('exactly at the threshold alerts once on a recent verified snapshot regardless of Prepay', () => {
  const exhausted = state(100, { prepaid: -450 })
  const first = decide(exhausted, 100)
  assert.deepEqual(first, { refresh: false, alert: exhausted.snapshot, nextAlertedThreshold: 100, stop: null })
  assert.deepEqual(decide(exhausted, 100, first.nextAlertedThreshold), { refresh: false, alert: null, nextAlertedThreshold: 100, stop: null })
})

test('recent above-threshold verification rearms the same threshold, and changing threshold has its own latch', () => {
  const above = state(100.01)
  const lowAgain = state(90)
  const rearmed = decide(above, 100, 100)
  assert.equal(rearmed.nextAlertedThreshold, null)
  assert.equal(decide(lowAgain, 100, rearmed.nextAlertedThreshold).alert, lowAgain.snapshot)
  assert.equal(decide(lowAgain, 95, 100).nextAlertedThreshold, 95)
  assert.equal(decide(above, 120, 100).alert, above.snapshot)
})

test('stale, offline, and failed verification never alert or clear the same-threshold latch', () => {
  for (const unusable of [
    { snapshotAge: fiveMinutes + 1 },
    { snapshotAge: -1 },
    { heartbeatAge: 90_001 },
    { heartbeatAge: null },
    { status: 'error' },
  ]) {
    assert.equal(decide(state(99, unusable), 100).alert, null)
    assert.equal(decide(state(105, unusable), 100, 100).nextAlertedThreshold, 100)
  }
  assert.equal(decide(state(105, { status: 'error' }), 80, 100).nextAlertedThreshold, null)
})

test('zero is a valid threshold and only zero is near it', () => {
  const zero = state(0, { snapshotAge: fiveMinutes })
  assert.deepEqual(decide(zero, 0), { refresh: true, alert: zero.snapshot, nextAlertedThreshold: 0, stop: null })
  assert.equal(decide(zero, 0, 0).alert, null)
  assert.deepEqual(decide(state(0.01, { snapshotAge: fiveMinutes }), 0), { refresh: false, alert: null, nextAlertedThreshold: null, stop: null })
})

test('auto-stop triggers strictly below stopThreshold on recent verified snapshots even when alerts are disabled', () => {
  const below = state(99.99, { prepaid: 800 })
  assert.deepEqual(decide(below, { alertThreshold: null, stopThreshold: 100 }, 300), {
    refresh: false,
    alert: null,
    nextAlertedThreshold: null,
    stop: { threshold: 100, snapshot: below.snapshot },
  })
  assert.equal(decide(state(100), { alertThreshold: 300, stopThreshold: 100 }).stop, null)
  assert.equal(decide(state(50, { snapshotAge: fiveMinutes + 1 }), { alertThreshold: 300, stopThreshold: 100 }).stop, null)
  assert.equal(decide(state(50, { heartbeatAge: 90_001 }), { alertThreshold: 300, stopThreshold: 100 }).stop, null)
  assert.equal(decide(state(50, { status: 'error' }), { alertThreshold: 300, stopThreshold: 100 }).stop, null)
})

test('accelerated refresh uses the maximum of active alert and stop thresholds', () => {
  const ready = { snapshotAge: fiveMinutes, attemptAge: fiveMinutes }
  assert.equal(decide(state(200, ready), { alertThreshold: null, stopThreshold: 100 }).refresh, true)
  assert.equal(decide(state(200.01, ready), { alertThreshold: null, stopThreshold: 100 }).refresh, false)
  assert.equal(decide(state(550, ready), { alertThreshold: 300, stopThreshold: 100 }).refresh, true)
  assert.equal(decide(state(601, ready), { alertThreshold: 300, stopThreshold: 100 }).refresh, false)
})

test('faster refresh waits five minutes from both the last snapshot and the last attempt, including a failure', () => {
  const ready = { snapshotAge: fiveMinutes, attemptAge: fiveMinutes, status: 'error' }
  assert.equal(decide(state(200, ready), 100).refresh, true)
  assert.equal(decide(state(200.01, ready), 100).refresh, false)
  assert.equal(decide(state(200, { ...ready, snapshotAge: fiveMinutes - 1 }), 100).refresh, false)
  assert.equal(decide(state(200, { ...ready, attemptAge: fiveMinutes - 1 }), 100).refresh, false)
  assert.equal(decide(state(200, { ...ready, status: 'running' }), 100).refresh, false)
  assert.equal(decide(state(200, { ...ready, heartbeatAge: 90_001 }), 100).refresh, false)
  assert.equal(decide(state(null, ready), 100).refresh, false)
})

test('a queued refresh has a separate 75-second throttle even before the bridge records a running attempt', () => {
  const ready = state(195, { snapshotAge: fiveMinutes, status: null })
  assert.equal(decide(ready, 100, null, now - 74_999).refresh, false)
  assert.equal(decide(ready, 100, null, now - 75_000).refresh, true)
})

test('an undelivered alert can be retried and only its current receipt marks it sent', () => {
  const latch = { value: null, set(value) { this.value = value } }
  const delivery = createAlertDelivery(latch)
  const low = decide(state(90), 100)
  const abandoned = delivery.claim(low, now)
  assert.ok(abandoned?.id)
  assert.equal(latch.value, null)
  assert.equal(delivery.claim(low, now + 1), null)

  const retry = delivery.claim(low, now + 21_000)
  assert.notEqual(retry.id, abandoned.id)
  delivery.acknowledge(abandoned.id)
  assert.equal(latch.value, null)
  delivery.acknowledge(retry.id)
  assert.equal(latch.value, 100)
  assert.equal(delivery.claim(decide(state(90), 100, latch.value), now + 22_000), null)

  delivery.claim(decide(state(105), 100, latch.value), now + 23_000)
  assert.equal(latch.value, null)
})
