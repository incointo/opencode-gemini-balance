export const DEFAULT_ALERT_THRESHOLD = 300
export const DEFAULT_STOP_THRESHOLD = 100

function amount(input, label, allowNegative = false) {
  const value = input.normalize('NFKC').trim().replace('−', '-')
  if (!/^(?:-?¥?|¥-?)(?:\d+|\d{1,3}(?:,\d{3})+)(?:\.\d{1,2})?$/.test(value)) {
    throw new Error(`${label}金额无效，请输入日元金额。`)
  }
  const parsed = Number(value.replace(/[¥,]/g, ''))
  if (!Number.isFinite(parsed) || Math.abs(parsed) > Number.MAX_SAFE_INTEGER / 100 || (!allowNegative && parsed < 0)) {
    throw new Error(`${label}金额超出有效范围。`)
  }
  return parsed
}

export function balanceSnapshot(values, checkedAt) {
  return {
    promo: amount(values.promo, '赠金'),
    prepaid: amount(values.prepaid, '自费预付', true),
    threshold: parseAlertThreshold(values.threshold),
    checkedAt,
  }
}

export function parseAlertThreshold(value) {
  return value.trim() ? amount(value, '提醒') : null
}

export function effectiveAlertThreshold(snapshot) {
  return snapshot.alertConfigured ? snapshot.threshold : snapshot.threshold ?? DEFAULT_ALERT_THRESHOLD
}

export function lowBalanceWarning(snapshot) {
  return snapshot.threshold !== null && snapshot.promo <= snapshot.threshold
}

export function parseStopThreshold(value) {
  if (!value.trim()) return null
  const parsed = amount(value, '自动停止')
  if (parsed <= 0) {
    throw new Error('自动停止线须大于 0，留空可关闭。')
  }
  return parsed
}

export function effectiveStopThreshold(snapshot) {
  return snapshot.stopConfigured ? (snapshot.stopThreshold ?? null) : (snapshot.stopThreshold ?? DEFAULT_STOP_THRESHOLD)
}

export function lowBalanceStopTriggered(snapshot) {
  return snapshot.stopThreshold !== null && snapshot.stopThreshold !== undefined && snapshot.promo < snapshot.stopThreshold
}
