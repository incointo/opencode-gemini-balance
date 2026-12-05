import assert from 'node:assert/strict'
import { test } from 'node:test'
import { balanceSnapshot, effectiveAlertThreshold, lowBalanceWarning, parseAlertThreshold } from '../src/balance.mjs'

test('existing alert values survive the default and an explicitly blank setting disables reminders', () => {
  assert.equal(effectiveAlertThreshold({ threshold: null }), 300)
  assert.equal(effectiveAlertThreshold({ threshold: 650 }), 650)
  assert.equal(effectiveAlertThreshold({ threshold: null, alertConfigured: true }), null)
  assert.equal(effectiveAlertThreshold({ threshold: 0, alertConfigured: true }), 0)
  assert.equal(parseAlertThreshold('￥３０１.５０'), 301.5)
  assert.equal(parseAlertThreshold('   '), null)
  assert.throws(() => parseAlertThreshold('-1'), /金额/)
})

const checkedAt = '2025-01-09T02:30:00.000Z'

test('records verified amounts independently and keeps the check time', () => {
  const result = balanceSnapshot({ promo: '￥１,５０７', prepaid: '−¥12.50', threshold: '¥200' }, checkedAt)

  assert.deepEqual(result, { promo: 1507, prepaid: -12.5, threshold: 200, checkedAt })
})

test('clearing the threshold disables warnings while zero remains a valid value', () => {
  const result = balanceSnapshot({ promo: '0', prepaid: '0', threshold: ' ' }, checkedAt)

  assert.deepEqual(result, { promo: 0, prepaid: 0, threshold: null, checkedAt })
  assert.equal(lowBalanceWarning(result), false)
})

test('rejects an incomplete or ambiguous update instead of saving it', () => {
  for (const values of [
    { promo: '', prepaid: '640', threshold: '' },
    { promo: '15,07', prepaid: '640', threshold: '' },
    { promo: '-1', prepaid: '640', threshold: '' },
    { promo: '1507', prepaid: '80 USD', threshold: '' },
    { promo: '1507', prepaid: '640', threshold: '-1' },
  ]) {
    assert.throws(() => balanceSnapshot(values, checkedAt), /金额/)
  }
})

test('warning uses only the promotional balance and includes the exact threshold', () => {
  assert.equal(lowBalanceWarning({ promo: 200, prepaid: 640, threshold: 200 }), true)
  assert.equal(lowBalanceWarning({ promo: 201, prepaid: 0, threshold: 200 }), false)
  assert.equal(lowBalanceWarning({ promo: 0, prepaid: 640, threshold: 0 }), true)
})
