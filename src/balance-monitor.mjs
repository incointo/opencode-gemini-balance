import { isEdgeOnline } from './edge-state.mjs'

const refreshInterval = 5 * 60_000
const requestThrottle = 75_000

export function balanceMonitorDecision(state, threshold, alertedThreshold, lastRefreshRequestedAt, now = Date.now()) {
  if (threshold === null) return { refresh: false, alert: null, nextAlertedThreshold: null }

  const { snapshot, attempt, heartbeat } = state
  const connected = isEdgeOnline(heartbeat, now)
  const snapshotAge = now - Date.parse(snapshot?.checkedAt)
  const attemptAge = attempt ? now - Date.parse(attempt.at) : Infinity
  const requestAge = lastRefreshRequestedAt == null ? Infinity : now - lastRefreshRequestedAt

  const refresh = connected && snapshot !== null && snapshot.promo <= 2 * threshold &&
    attempt?.status !== 'running' && snapshotAge >= refreshInterval && attemptAge >= refreshInterval &&
    requestAge >= requestThrottle

  const recentVerification = connected && snapshot !== null && snapshotAge >= 0 &&
    snapshotAge <= refreshInterval && attempt?.status !== 'error'
  const alreadyAlerted = alertedThreshold === threshold
  const belowThreshold = recentVerification && snapshot.promo <= threshold

  return {
    refresh,
    alert: belowThreshold && !alreadyAlerted ? snapshot : null,
    nextAlertedThreshold: belowThreshold || (!recentVerification && alreadyAlerted) ? threshold : null,
  }
}

export function createAlertDelivery(latch) {
  let pending
  let serial = 0

  return {
    claim({ alert, nextAlertedThreshold }, now = Date.now()) {
      if (nextAlertedThreshold === null) {
        pending = undefined
        if (latch.value !== null) latch.set(null)
        return null
      }
      if (!alert || (pending?.threshold === nextAlertedThreshold && pending.expiresAt > now)) return null
      pending = { id: String(++serial), threshold: nextAlertedThreshold, expiresAt: now + 20_000 }
      return { id: pending.id, snapshot: alert }
    },
    acknowledge(id) {
      if (pending?.id !== id) return
      latch.set(pending.threshold)
      pending = undefined
    },
  }
}
