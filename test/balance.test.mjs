import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { test } from 'node:test'
import {
  balanceSnapshot,
  DEFAULT_ALERT_THRESHOLD,
  DEFAULT_STOP_THRESHOLD,
  effectiveAlertThreshold,
  effectiveStopThreshold,
  lowBalanceStopTriggered,
  lowBalanceWarning,
  parseAlertThreshold,
  parseStopThreshold,
} from '../src/balance.mjs'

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

test('stop threshold defaults to 100 yen, rejects zero or negative values, and triggers strictly below threshold', () => {
  assert.equal(DEFAULT_ALERT_THRESHOLD, 300)
  assert.equal(DEFAULT_STOP_THRESHOLD, 100)
  assert.equal(effectiveStopThreshold({ stopThreshold: null }), 100)
  assert.equal(effectiveStopThreshold({ stopThreshold: 150 }), 150)
  assert.equal(effectiveStopThreshold({ stopThreshold: null, stopConfigured: true }), null)
  assert.equal(parseStopThreshold('￥120.50'), 120.5)
  assert.equal(parseStopThreshold('   '), null)
  assert.throws(() => parseStopThreshold('0'), /自动停止线须大于 0/)
  assert.throws(() => parseStopThreshold('-50'), /金额/)

  assert.equal(lowBalanceStopTriggered({ promo: 99.99, prepaid: 800, stopThreshold: 100 }), true)
  assert.equal(lowBalanceStopTriggered({ promo: 100, prepaid: 800, stopThreshold: 100 }), false)
  assert.equal(lowBalanceStopTriggered({ promo: 0, prepaid: 800, stopThreshold: null }), false)
})

test('initial GUI store does not pre-mark alertConfigured or stopConfigured as true', async () => {
  const source = await readFile(new URL('../src/gui.tsx', import.meta.url), 'utf8')
  const storeBlock = source.match(/stores:\s*\{[\s\S]*?\n\s*\},/)?.[0] ?? ''
  assert.ok(storeBlock.length > 0)
  assert.doesNotMatch(storeBlock, /alertConfigured\s*:\s*true/)
  assert.doesNotMatch(storeBlock, /stopConfigured\s*:\s*true/)
})
