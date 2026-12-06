import { isEdgeOnline } from './edge-state.mjs'

const refreshInterval = 5 * 60_000
const requestThrottle = 75_000

export function balanceMonitorDecision(state, thresholds, alertedThreshold, lastRefreshRequestedAt, now = Date.now()) {
  const { alertThreshold, stopThreshold } = thresholds && typeof thresholds === 'object'
    ? {
        alertThreshold: thresholds.alertThreshold ?? null,
        stopThreshold: thresholds.stopThreshold ?? null,
      }
    : {
        alertThreshold: thresholds ?? null,
        stopThreshold: null,
      }

  const activeThresholds = [alertThreshold, stopThreshold].filter((value) => value !== null)
  if (activeThresholds.length === 0) {
    return { refresh: false, alert: null, nextAlertedThreshold: null, stop: null }
  }

  const watchCeiling = Math.max(...activeThresholds)
  const { snapshot, attempt, heartbeat } = state
  const connected = isEdgeOnline(heartbeat, now)
  const snapshotAge = now - Date.parse(snapshot?.checkedAt)
  const attemptAge = attempt ? now - Date.parse(attempt.at) : Infinity
  const requestAge = lastRefreshRequestedAt == null ? Infinity : now - lastRefreshRequestedAt

  const refresh = connected && snapshot !== null && snapshot.promo <= 2 * watchCeiling &&
    attempt?.status !== 'running' && snapshotAge >= refreshInterval && attemptAge >= refreshInterval &&
    requestAge >= requestThrottle

  const recentVerification = connected && snapshot !== null && snapshotAge >= 0 &&
    snapshotAge <= refreshInterval && attempt?.status !== 'error'

  let alert = null
  let nextAlertedThreshold = null
  if (alertThreshold !== null) {
    const alreadyAlerted = alertedThreshold === alertThreshold
    const belowAlert = recentVerification && snapshot.promo <= alertThreshold
    alert = belowAlert && !alreadyAlerted ? snapshot : null
    nextAlertedThreshold = belowAlert || (!recentVerification && alreadyAlerted) ? alertThreshold : null
  }

  const stop = stopThreshold !== null && recentVerification && snapshot.promo < stopThreshold
    ? { threshold: stopThreshold, snapshot }
    : null

  return {
    refresh,
    alert,
    nextAlertedThreshold,
    stop,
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
