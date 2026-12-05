(() => {
  const account = 'AAAAAA-BBBBBB-CCCCCC'
  const url = new URL(location.href)
  const path = url.pathname.replace(/\/$/, '')
  const topFrame = window.top === window
  const studioOrigin = 'https://aistudio.google.com'
  const isPaymentsWidget = (address) => address.origin === 'https://payments.google.com' && address.pathname === '/payments/u/0/embedded_landing_page'
  const studio = topFrame && url.origin === studioOrigin && path === '/billing' &&
    url.searchParams.getAll('billing').length === 1 && url.searchParams.get('billing') === account
  const promo = topFrame && url.origin === 'https://console.cloud.google.com' && path === `/billing/${account}/credits/all`
  const embedded = !topFrame && isPaymentsWidget(url) && location.ancestorOrigins?.length === 1 && location.ancestorOrigins[0] === studioOrigin
  const kind = promo ? 'promo' : studio || embedded ? 'prepaid' : null

  if (!kind) return

  function label(node) {
    return String(node?.textContent ?? '').normalize('NFKC').replace(/\s+/g, ' ').trim().toLowerCase()
  }

  function yen(raw, signed = false) {
    const text = raw.normalize('NFKC').trim().replace(/[−–]/g, '-')
    const match = text.match(/^(?:([-+])?\s*(?:¥|jpy)\s*([-+])?\s*((?:\d+|\d{1,3}(?:,\d{3})+)(?:\.\d{1,2})?)|([-+])?\s*((?:\d+|\d{1,3}(?:,\d{3})+)(?:\.\d{1,2})?)\s*(?:円|日元))$/i)
    if (!match || (match[1] && match[2])) return null
    const minus = (match[1] ?? match[2] ?? match[4]) === '-'
    const amount = Number((match[3] ?? match[5]).replaceAll(',', '')) * (minus ? -1 : 1)
    return Number.isFinite(amount) && Math.abs(amount) <= Number.MAX_SAFE_INTEGER / 100 && (signed || amount >= 0) ? amount : null
  }

  const visible = (node) => !node.closest('[hidden]') && (!node.getClientRects || node.getClientRects().length > 0)
  const remainingHeaders = new Set(['remaining value', 'remaining balance', '剩余价值', '剩余金额', '剩余余额', '残額', '残りの金額'])
  const statusHeaders = new Set(['status', '状态', 'ステータス'])
  const activeStatuses = new Set(['available', 'active', '可用', '有效', '利用可能', '有効'])
  const inactiveStatuses = new Set(['used', 'exhausted', 'expired', '已用完', '已使用', '已过期', '使用済み', '期限切れ'])
  const promoTitles = ['google developer program premium benefit', 'google developer program 高级会员权益', 'google developer program プレミアム特典']

  function readPromo() {
    const main = document.querySelector('main,[role="main"]') ?? document.body
    const pageText = main.innerText ?? main.textContent
    const page = pageText.match(/\b([\d,]+)\s*[-–—]\s*([\d,]+)\s+of\s+([\d,]+)\b/i)
    if (page && (Number(page[1].replaceAll(',', '')) > 1 || Number(page[2].replaceAll(',', '')) < Number(page[3].replaceAll(',', '')))) return null
    const nextPageLabels = new Set(['next page', '下一页', '次のページ'])
    const hasMoreRows = Array.from(main.querySelectorAll('button,[role="button"]')).some((button) => {
      const name = (button.getAttribute('aria-label') ?? button.getAttribute('title') ?? '').trim().toLowerCase()
      return nextPageLabels.has(name) && button.getAttribute('disabled') === null && button.getAttribute('aria-disabled') !== 'true' && visible(button)
    })
    if (hasMoreRows) return null

    const amounts = new Set()
    for (const table of main.querySelectorAll('table,[role="table"],[role="grid"],[role="treegrid"]')) {
      if (!visible(table)) continue
      const rows = Array.from(table.querySelectorAll('tr,[role="row"]')).filter(visible)
      const header = rows.find((row) => Array.from(row.querySelectorAll('th,[role="columnheader"]')).some((cell) => remainingHeaders.has(label(cell))))
      if (!header) continue
      const columns = Array.from(header.querySelectorAll('th,[role="columnheader"]'), label)
      const remaining = columns.findIndex((heading) => remainingHeaders.has(heading))
      const status = columns.findIndex((heading) => statusHeaders.has(heading))
      const matches = rows.filter((row) => Array.from(row.querySelectorAll('td,[role="cell"],[role="gridcell"]'), label)
        .some((name) => promoTitles.some((title) => name === title || name.startsWith(`${title} `))))
      if (!matches.length) continue

      let cents = 0
      for (const row of matches) {
        const cells = Array.from(row.querySelectorAll('td,[role="cell"],[role="gridcell"]'))
        const state = label(cells[status])
        if (status >= 0 && inactiveStatuses.has(state)) continue
        if (status >= 0 && !activeStatuses.has(state)) return null
        const amount = yen(label(cells[remaining]))
        if (amount === null) return null
        cents += Math.round(amount * 100)
      }
      if (!Number.isSafeInteger(cents)) return null
      amounts.add(cents / 100)
    }
    return amounts.size === 1 ? amounts.values().next().value : null
  }

  const prepaidLabels = new Set(['credit balance', 'prepay credit balance', 'prepaid credit balance', '预付余额', '预付信用额度余额', '信用额度余额', 'クレジット残高', '前払いクレジット残高'])
  const headingSelector = 'h1,h2,h3,h4,h5,h6,[role="heading"]'
  const labelSelector = `${headingSelector},p,span,div,dt`
  const amountSelector = `${headingSelector},strong,b,span,div,p,dd`

  function amountsWithin(card) {
    return new Set(Array.from(card.querySelectorAll(amountSelector))
      .filter((node) => visible(node) && !node.closest('[role="dialog"]'))
      .map((node) => yen(label(node), true))
      .filter((amount) => amount !== null))
  }

  function hasPaymentsWidget() {
    const widget = document.querySelector('iframe[id="payments-widget-containerIframe"]')
    if (!widget || !visible(widget)) return false
    try {
      return isPaymentsWidget(new URL(widget.getAttribute('src')))
    } catch {
      return false
    }
  }

  function readEmbeddedPrepay() {
    const headers = Array.from(document.querySelectorAll('.b3-balance-card-header')).filter(visible)
    if (!headers.length) return readPrepay()
    const values = new Set()
    for (const header of headers) {
      const title = header.querySelector('.b3-balance-card-title')
      if (!title || !prepaidLabels.has(label(title))) continue
      const amounts = amountsWithin(header)
      if (amounts.size !== 1) return null
      values.add(amounts.values().next().value)
    }
    return values.size === 1 ? values.values().next().value : null
  }

  function readPrepay() {
    const main = document.querySelector('main,[role="main"]') ?? document.body
    const amounts = new Set()
    for (const heading of main.querySelectorAll(labelSelector)) {
      if (!prepaidLabels.has(label(heading)) || !visible(heading) || heading.closest('[role="dialog"]')) continue
      let card = heading.parentElement
      for (let depth = 0; card && card !== main && depth < 4; depth++, card = card.parentElement) {
        if (card.closest('[aria-busy="true"]')) break
        const anotherHeading = Array.from(card.querySelectorAll(headingSelector)).some((node) => {
          const text = label(node)
          return visible(node) && !prepaidLabels.has(text) && yen(text, true) === null
        })
        if (anotherHeading) break
        const candidates = amountsWithin(card)
        if (candidates.size > 1) return null
        if (candidates.size === 1) {
          amounts.add(candidates.values().next().value)
          break
        }
        if (card.closest('article,section,mat-card,[role="region"]') === card) break
      }
    }
    return amounts.size === 1 ? amounts.values().next().value : null
  }

  function hasLogin() {
    const main = document.querySelector('main,[role="main"]') ?? document.body
    const signIn = new Set(['sign in', 'sign in to continue', '登录', 'ログイン'])
    return Array.from(main.querySelectorAll('a,button')).some((node) => {
      return visible(node) && signIn.has(label(node)) && (node.getAttribute('href') ?? '').startsWith('https://accounts.google.com/')
    })
  }

  chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
    const expectedType = embedded ? 'gemini-balance.read-prepay-frame' : 'gemini-balance.read'
    if (sender.id !== chrome.runtime.id || message?.type !== expectedType) return
    if (studio && hasPaymentsWidget()) {
      sendResponse({ kind, state: 'frame' })
      return
    }
    const amount = promo ? readPromo() : embedded ? readEmbeddedPrepay() : readPrepay()
    sendResponse(amount === null ? { kind, state: hasLogin() ? 'login' : 'not_found' } : { kind, amount })
  })
})()
