const maxAmount = Number.MAX_SAFE_INTEGER / 100
const validStatuses = new Set(['running', 'ok', 'error'])
const validErrors = new Set(['login', 'not_found', 'timeout'])

function utcTimestamp(value, now) {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,7})?(?:Z|\+00:00)$/.test(value)) return null
  const time = Date.parse(value)
  if (!Number.isFinite(time) || time > now + 60_000) return null
  const canonical = new Date(time).toISOString()
  return canonical.slice(0, 19) === value.slice(0, 19) ? canonical : null
}

export function sanitizeEdgeState(value, now = Date.now()) {
  const candidate = value?.snapshot
  const checkedAt = utcTimestamp(candidate?.checkedAt, now)
  const snapshot = checkedAt && Number.isFinite(candidate?.promo) && candidate.promo >= 0 && candidate.promo <= maxAmount
    && Number.isFinite(candidate?.prepaid) && Math.abs(candidate.prepaid) <= maxAmount
    ? { promo: candidate.promo, prepaid: candidate.prepaid, checkedAt }
    : null

  const pending = value?.attempt
  const at = utcTimestamp(pending?.at, now)
  const attempt = at && typeof pending?.id === 'string' && pending.id.length > 0 && pending.id.length <= 80
    && validStatuses.has(pending.status)
    ? { id: pending.id, status: pending.status, error: validErrors.has(pending.error) ? pending.error : null, at }
    : null

  return { snapshot, attempt, heartbeat: utcTimestamp(value?.heartbeat, now) }
}

export function isEdgeOnline(heartbeat, now = Date.now()) {
  return Boolean(heartbeat && now - Date.parse(heartbeat) <= 90_000)
}

export function acceptNewerSnapshot(current, refreshed) {
  if (!refreshed || Date.parse(refreshed.checkedAt) <= Date.parse(current.checkedAt)) return null
  return { ...current, ...refreshed }
}

export function edgeRefreshResult(request, { snapshot, attempt }) {
  if (snapshot && Date.parse(snapshot.checkedAt) >= request.started) return 'ok'
  if (!attempt || (attempt.id !== request.id && Date.parse(attempt.at) < request.started)) return null
  if (attempt.status === 'ok' && snapshot) return 'ok'
  if (attempt.status === 'error') return attempt.error ?? 'not_found'
  return null
}
