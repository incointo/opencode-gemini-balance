import { readFile } from 'node:fs/promises'
import assert from 'node:assert/strict'
import test from 'node:test'
import { runInNewContext } from 'node:vm'
import { parse } from 'parse5'

const source = await readFile(new URL('./read-balance.js', import.meta.url), 'utf8')
const id = 'AAAAAA-BBBBBB-CCCCCC'
const cloud = `https://console.cloud.google.com/billing/${id}/credits/all`
const studio = `https://aistudio.google.com/billing?billing=${id}`
const paymentsFrame = 'https://payments.google.com/payments/u/0/embedded_landing_page?version=1'

function matches(node, query) {
  return query.split(',').some((selector) => {
    const [, tag, classname, attribute, value] = selector.trim().match(/^([\w-]+)?(?:\.([\w-]+))?(?:\[([\w-]+)(?:="([^"]+)")?\])?$/)
    return (!tag || node.tagName === tag) && (!classname || node.attrs?.some((attr) => attr.name === 'class' && attr.value.split(/\s+/).includes(classname))) && (!attribute || node.attrs?.some((attr) =>
      attr.name === attribute && (value === undefined || attr.value === value)))
  })
}

function fixture(html) {
  const document = parse(html)
  const descendants = (node) => (node.childNodes ?? []).flatMap((child) => [child, ...descendants(child)])
  function visit(node) {
    node.querySelectorAll = (query) => descendants(node).filter((child) => child.tagName && matches(child, query))
    node.querySelector = (query) => node.querySelectorAll(query)[0] ?? null
    node.closest = (query) => matches(node, query) ? node : node.parentElement?.closest(query) ?? null
    node.getAttribute = (name) => node.attrs?.find((attr) => attr.name === name)?.value ?? null
    Object.defineProperties(node, {
      children: { get: () => (node.childNodes ?? []).filter((child) => child.tagName) },
      parentElement: { get: () => node.parentNode?.tagName ? node.parentNode : null },
      textContent: { get: () => node.value ?? (node.childNodes ?? []).map((child) => child.textContent).join('') },
    })
    for (const child of node.childNodes ?? []) visit(child)
  }
  visit(document)
  document.body = document.querySelector('body')
  return document
}

function read(url, markup, { type = 'gemini-balance.read', ancestors = [], child = false, senderId = 'extension' } = {}) {
  let receive
  let result
  const chrome = { runtime: { id: 'extension', onMessage: { addListener(callback) { receive = callback } } } }
  const window = {}
  window.top = child ? {} : window
  const location = Object.assign(new URL(url), { ancestorOrigins: ancestors })
  runInNewContext(source, { chrome, document: fixture(markup), location, URL, window })
  receive?.({ type }, { id: senderId }, (data) => { result = data })
  return result === undefined ? result : JSON.parse(JSON.stringify(result))
}

const cloudTable = `<main><table role="treegrid"><thead><tr><th>Credit name</th><th>Original value</th><th>Status</th><th>Remaining value</th></tr></thead><tbody>
 <tr><td role="gridcell">Google Developer Program premium benefit - CREDIT_TYPE_MONTHLY</td><td>¥1,507.00</td><td>&nbsp;Available</td><td>¥1,264.39</td></tr>
 <tr><td role="gridcell">Google Developer Program premium benefit</td><td>¥1,507.00</td><td>Expired</td><td>¥0</td></tr>
 <tr><td role="gridcell">Google Cloud Free Credit</td><td>¥42,000</td><td>Available</td><td>¥36,621</td></tr>
</tbody></table></main>`

test('picks the promotion by name and reads Remaining value instead of Original value', () => {
  assert.deepEqual(read(cloud, cloudTable), { kind: 'promo', amount: 1264.39 })
})

test('combines multiple available allocations of the same benefit', () => {
  const second = '<tr><td>Google Developer Program premium benefit</td><td>¥1,507</td><td>Available</td><td>¥18.50</td></tr>'
  assert.deepEqual(read(cloud, cloudTable.replace('</tbody>', `${second}</tbody>`)), { kind: 'promo', amount: 1282.89 })
})

test('does not mistake an unrelated grant or a partially displayed table for a verified balance', () => {
  assert.deepEqual(read(cloud, cloudTable.replaceAll('Google Developer Program premium benefit', 'Other grant')), { kind: 'promo', state: 'not_found' })
  assert.deepEqual(read(cloud, cloudTable.replace('</main>', '<div>1 – 10 of 20</div></main>')), { kind: 'promo', state: 'not_found' })
})

test('reads signed prepay JPY from the credit card and skips other costs or dialog balances', () => {
  const markup = `<main><div><h3>Credit balance</h3><span>−￥640.25</span><p>Check payment setup</p></div>
  <aside><p>Monthly spend</p><span>¥6,000</span></aside></main>
  <div role="dialog"><h3>Credit balance</h3><strong>¥500</strong></div>`
  assert.deepEqual(read(studio, markup), { kind: 'prepaid', amount: -640.25 })
  assert.deepEqual(read(studio, '<main><div><h2>Credit balance</h2><strong>¥0</strong></div></main>'), { kind: 'prepaid', amount: 0 })
  assert.deepEqual(read(studio, '<main><section><div>Credit balance</div><h2>¥640</h2></section></main>'), { kind: 'prepaid', amount: 640 })
})

test('rejects mismatched billing accounts, wrong currency, and ambiguous figures', () => {
  assert.equal(read(`${studio}5`, '<main><div><h2>Credit balance</h2><strong>¥640</strong></div></main>'), undefined)
  assert.deepEqual(read(studio, '<main><div><h2>Credit balance</h2><strong>$640</strong></div></main>'), { kind: 'prepaid', state: 'not_found' })
  assert.deepEqual(read(studio, '<main><div><h2>Credit balance</h2><strong>¥640</strong><strong>¥900</strong></div></main>'), { kind: 'prepaid', state: 'not_found' })
})

test('cannot fall through to a neighboring card when Prepay is still loading', () => {
  const markup = `<main><div>
    <section><h2>Credit balance</h2><div>Loading</div></section>
    <section><h2>Month-to-date charges</h2><strong>¥900</strong></section>
  </div></main>`
  assert.deepEqual(read(studio, markup), { kind: 'prepaid', state: 'not_found' })
})

test('reports a sign-in page without reading balances', () => {
  assert.deepEqual(read(studio, '<main><a href="https://accounts.google.com/signin">Sign in</a></main>'), { kind: 'prepaid', state: 'login' })
})

test('top Studio page identifies only the specific Google Payments widget on the exact billing account', () => {
  const widget = `<main><iframe id="payments-widget-containerIframe" src="${paymentsFrame}"></iframe></main>`
  assert.deepEqual(read(studio, widget), { kind: 'prepaid', state: 'frame' })
  assert.equal(read(`${studio}wrong`, widget), undefined)
  assert.deepEqual(read(studio, widget.replace('payments.google.com', 'payments.example.com')), { kind: 'prepaid', state: 'not_found' })
  assert.deepEqual(read(studio, widget.replace('payments-widget-containerIframe', 'bystander')), { kind: 'prepaid', state: 'not_found' })
})

const paymentsMarkup = `<main>
  <section class="b3-balance-card-header"><span class="b3-balance-card-title">Credit balance</span><span>¥640</span></section>
  <section><h2>Transactions</h2><span>¥400</span></section>
</main>`
const frameRead = { type: 'gemini-balance.read-prepay-frame', child: true, ancestors: ['https://aistudio.google.com'] }

test('embedded Google Payments reads only the anchored balance card, never a transaction', () => {
  assert.deepEqual(read(paymentsFrame, paymentsMarkup, frameRead), { kind: 'prepaid', amount: 640 })
  assert.deepEqual(read(paymentsFrame, paymentsMarkup.replace('<span>¥640</span>', ''), frameRead), { kind: 'prepaid', state: 'not_found' })
})

test('embedded Payments reader ignores top-level, nested, unrelated, and wrong-sender requests', () => {
  assert.equal(read(paymentsFrame, paymentsMarkup, { ...frameRead, child: false }), undefined)
  assert.equal(read(paymentsFrame, paymentsMarkup, { ...frameRead, ancestors: ['https://aistudio.google.com', 'https://aistudio.google.com'] }), undefined)
  assert.equal(read(paymentsFrame, paymentsMarkup, { ...frameRead, ancestors: ['https://www.google.com'] }), undefined)
  assert.equal(read(paymentsFrame, paymentsMarkup, { ...frameRead, senderId: 'bystander' }), undefined)
  assert.equal(read(paymentsFrame, paymentsMarkup, { ...frameRead, type: 'gemini-balance.read' }), undefined)
  assert.equal(read(paymentsFrame.replace('/embedded_landing_page', '/other'), paymentsMarkup, frameRead), undefined)
})
