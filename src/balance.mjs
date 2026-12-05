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
  return snapshot.alertConfigured ? snapshot.threshold : snapshot.threshold ?? 300
}

export function lowBalanceWarning(snapshot) {
  return snapshot.threshold !== null && snapshot.promo <= snapshot.threshold
}
