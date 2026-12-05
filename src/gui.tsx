import { Command, Plugin, Store } from '@opencode/plugin/gui'
import { Schema } from 'effect'
import { createSignal, onCleanup, Show } from 'solid-js'
import { balanceSnapshot, effectiveAlertThreshold, lowBalanceWarning, parseAlertThreshold } from './balance.mjs'
import { balanceMonitorDecision, createAlertDelivery } from './balance-monitor.mjs'
import { createRefreshRequest, readBillingAccount, readEdgeState } from './edge-bridge.mjs'
import { EdgeBalance } from './edge-ipc'
import { acceptNewerSnapshot, edgeRefreshResult, isEdgeOnline } from './edge-state.mjs'

const billingLinks = (id: string | null) => ({
  credits: id ? `https://console.cloud.google.com/billing/${id}/credits/all` : 'https://console.cloud.google.com/billing/credits',
  prepaid: id ? `https://aistudio.google.com/billing?billing=${id}` : 'https://aistudio.google.com/billing',
})

const Snapshot = Schema.Struct({
  promo: Schema.Number,
  prepaid: Schema.Number,
  threshold: Schema.NullOr(Schema.Number),
  alertConfigured: Schema.optional(Schema.Boolean),
  billingAccountId: Schema.optional(Schema.String),
  checkedAt: Schema.NullOr(Schema.String),
})

const numbers = new Intl.NumberFormat('zh-CN', { maximumFractionDigits: 2 })
const yen = (amount: number) => `${amount < 0 ? '−' : ''}¥${numbers.format(Math.abs(amount))}`
const clock = new Intl.DateTimeFormat('zh-CN', {
  dateStyle: 'medium',
  timeStyle: 'short',
  hour12: false,
  timeZone: 'Asia/Shanghai',
})

const failureText = {
  login: '请在 Edge 登录拥有此账单权限的 Google 账号，再刷新。',
  not_found: '未能从账单页确认两笔余额，已保留上次核对结果。',
  timeout: '读取账单超时，已保留上次核对结果。',
}

const disconnectedText = '未连接 Edge。请打开安装了 Gemini 余额扩展的 Edge。'

export default Plugin.define({
  stores: {
    balance: Store.global(Snapshot, {
      promo: 0,
      prepaid: 0,
      threshold: null,
      alertConfigured: true,
      checkedAt: null,
    }),
  },
  main(ctx) {
    const alerted = ctx.storage.store('alerted-threshold', { schema: Schema.NullOr(Schema.Number), initial: null })
    const alerts = createAlertDelivery(alerted)
    let lastRefreshRequestedAt = 0
    ctx.provide(EdgeBalance, {
      async read() {
        const [state, billingAccountId] = await Promise.all([readEdgeState(), readBillingAccount()])
        return { ...state, billingAccountId }
      },
      request: () => createRefreshRequest(),
      async monitor(threshold) {
        const state = await readEdgeState()
        const decision = balanceMonitorDecision(state, threshold, alerted.value, lastRefreshRequestedAt)
        if (decision.refresh) {
          lastRefreshRequestedAt = Date.now()
          void createRefreshRequest().catch(() => {})
        }
        return alerts.claim(decision)
      },
      acknowledgeAlert: (id) => alerts.acknowledge(id),
    })
  },
  setup(ctx) {
    const { ui } = ctx
    const store = ctx.stores.balance
    const alertThreshold = () => effectiveAlertThreshold(store.value)
    const edge = ctx.main(EdgeBalance)
    const monitor = new AbortController()
    let checking = false

    async function checkBalance() {
      if (checking || monitor.signal.aborted) return
      checking = true
      const limit = alertThreshold()
      try {
        const pendingAlert = await edge.monitor(limit, { signal: monitor.signal })
        if (!pendingAlert || limit === null || limit !== alertThreshold() || monitor.signal.aborted) return
        const alert = pendingAlert.snapshot
        const title = 'Gemini API 赠金余额偏低'
        const description = `赠金剩余 ${yen(alert.promo)}，已达 ${yen(limit)} 提醒线。自费预付余额 ${yen(alert.prepaid)}。`
        const delivery = await ctx.attention.notify({
          title,
          message: description,
          sound: false,
          id: `gemini-balance-low:${alert.checkedAt}:${limit}`,
        })
        if (monitor.signal.aborted) return
        if (!delivery.notification) {
          ctx.toast.show({ title, description, persistent: true })
        }
        await edge.acknowledgeAlert(pendingAlert.id, { signal: monitor.signal })
      } catch {
        // The next check can retry when the desktop bridge becomes available again.
      } finally {
        checking = false
      }
    }

    const monitorTimer = setInterval(() => void checkBalance(), 10_000)
    void checkBalance()

    ctx.add(Command, {
      id: 'view',
      title: 'Gemini 余额',
      description: '从 Edge 同步 Gemini 赠金和自费预付余额',
      keywords: 'gemini balance credits 赠金 账单',
      slash: { name: 'gemini-balance' },
      run() {
        ctx.dialogs.open((dialog) => {
          const [editMode, setEditMode] = createSignal<'balance' | 'alert'>()
          const editing = () => editMode() !== undefined
          const [promo, setPromo] = createSignal('')
          const [prepaid, setPrepaid] = createSignal('')
          const [threshold, setThreshold] = createSignal('')
          const [error, setError] = createSignal('')
          const [online, setOnline] = createSignal<boolean | undefined>()
          const [billingAccountId, setBillingAccountId] = createSignal<string | null | undefined>()
          const checkedAt = () => billingAccountId() === (store.value.billingAccountId ?? null) ? store.value.checkedAt : null
          const [pending, setPending] = createSignal<{ started: number; id?: string }>()
          const [feedback, setFeedback] = createSignal('')
          const controller = new AbortController()
          const { signal } = controller
          let reading = false
          let autoRequested = false

          function finish(message: string) {
            setPending(undefined)
            setFeedback(message)
          }

          async function refresh() {
            if (pending() || signal.aborted) return
            setFeedback('')
            if (!online()) {
              setFeedback(disconnectedText)
              return
            }
            autoRequested = true
            const request = { started: Date.now() }
            setPending(request)
            try {
              const id = await edge.request({ signal })
              if (!signal.aborted && pending() === request) setPending({ ...request, id })
            } catch {
              if (!signal.aborted) finish('无法发起同步，已保留上次核对结果。')
            }
          }

          async function poll() {
            if (reading || signal.aborted) return
            reading = true
            try {
              const state = await edge.read({ signal })
              if (signal.aborted) return
              const now = Date.now()
              const connected = isEdgeOnline(state.heartbeat, now)
              setOnline(connected)
              setBillingAccountId(state.billingAccountId)
              const newer = !editing() && acceptNewerSnapshot({ ...store.value, checkedAt: checkedAt() }, state.snapshot)
              if (newer) store.set({ ...newer, billingAccountId: state.billingAccountId ?? undefined })

              const waiting = pending()
              if (!waiting) {
                if (newer) setFeedback('已从官方账单同步。')
                const previousCheck = checkedAt()
                if (connected && !autoRequested && !editing() && (!previousCheck || now - Date.parse(previousCheck) >= 60_000)) {
                  void refresh()
                }
                return
              }

              const result = edgeRefreshResult(waiting, state)
              if (result === 'ok') {
                finish('已从官方账单同步。')
              } else if (result) {
                finish(failureText[result])
              } else if (!connected) {
                finish(disconnectedText)
              } else if (now - waiting.started > 75_000) {
                finish(failureText.timeout)
              }
            } catch {
              if (!signal.aborted) {
                setOnline(false)
                finish('暂时无法读取本地同步状态，已保留上次核对结果。')
              }
            } finally {
              reading = false
            }
          }

          const pollTimer = setInterval(() => void poll(), 2_000)
          onCleanup(() => {
            clearInterval(pollTimer)
            controller.abort()
          })
          void poll()

          function editBalance() {
            setPromo(checkedAt() ? String(store.value.promo) : '')
            setPrepaid(checkedAt() ? String(store.value.prepaid) : '')
            setError('')
            setEditMode('balance')
          }

          function editAlert() {
            const limit = alertThreshold()
            setThreshold(limit === null ? '' : String(limit))
            setError('')
            setEditMode('alert')
          }

          function save() {
            try {
              if (editMode() === 'alert') {
                const limit = parseAlertThreshold(threshold())
                store.update((draft) => {
                  draft.threshold = limit
                  draft.alertConfigured = true
                })
                void checkBalance()
              } else {
                const next = balanceSnapshot({ promo: promo(), prepaid: prepaid(), threshold: '' }, new Date().toISOString())
                store.update((draft) => {
                  draft.promo = next.promo
                  draft.prepaid = next.prepaid
                  draft.checkedAt = next.checkedAt
                  draft.billingAccountId = billingAccountId() ?? undefined
                })
              }
              setEditMode(undefined)
            } catch (issue) {
              setError(issue instanceof Error ? issue.message : '保存失败，请重新核对金额。')
            }
          }

          return (
            <ui.Dialog
              title="Gemini 余额"
              footer={
                <Show when={editing()} fallback={<>
                  <ui.Button onClick={editBalance}>手动更新</ui.Button>
                  <ui.Button busy={Boolean(pending())} onClick={() => void refresh()}>立即刷新</ui.Button>
                  <ui.Button variant="contrast" onClick={dialog.close}>关闭</ui.Button>
                </>}>
                  <ui.Button variant="ghost" onClick={() => setEditMode(undefined)}>取消</ui.Button>
                  <ui.Button variant="contrast" onClick={save}>{editMode() === 'alert' ? '保存提醒线' : '保存核对结果'}</ui.Button>
                </Show>
              }
            >
              <div style={{ display: 'grid', gap: '14px' }}>
                <div style={{ display: 'grid', 'grid-template-columns': '1fr 1fr', gap: '12px' }}>
                  <div><div>赠金余额</div><strong style={{ 'font-size': '23px' }}>{checkedAt() ? yen(store.value.promo) : '—'}</strong></div>
                  <div><div>自费预付余额</div><strong style={{ 'font-size': '23px' }}>{checkedAt() ? yen(store.value.prepaid) : '—'}</strong></div>
                </div>
                <div><Show when={checkedAt()} fallback="等待首次同步或手动核对。">
                  {(time) => <>上次核对 {clock.format(new Date(time()))}（北京时间）</>}
                </Show></div>
                <div role="status">{pending() ? '正在从 Edge 读取两笔余额…'
                  : online() === false ? disconnectedText
                  : feedback() || (online() ? '已连接 Edge。' : '正在检查 Edge 连接…')}
                </div>
                <div style={{ display: 'flex', 'align-items': 'center', 'flex-wrap': 'wrap', gap: '8px' }}>
                  <div role="status">
                    {alertThreshold() === null ? '赠金提醒已关闭' : `赠金提醒线 ${yen(alertThreshold() ?? 0)}`}
                    {checkedAt() && lowBalanceWarning({ ...store.value, threshold: alertThreshold() }) ? '。上次核对的余额已到提醒线。' : ''}
                  </div>
                  <Show when={!editing()}>
                    <ui.Button size="small" onClick={editAlert}>设置提醒线</ui.Button>
                  </Show>
                </div>
                <div style={{ display: 'flex', 'flex-wrap': 'wrap', gap: '8px' }}>
                  <ui.Button size="small" onClick={() => ctx.system.openExternal(billingLinks(billingAccountId() ?? null).credits)}>打开赠金账单</ui.Button>
                  <ui.Button size="small" onClick={() => ctx.system.openExternal(billingLinks(billingAccountId() ?? null).prepaid)}>打开预付账单</ui.Button>
                </div>
                <Show when={editMode() === 'balance'}>
                  <div><div>赠金余额（日元）</div>
                    <ui.TextInput label="赠金余额（日元）" value={promo()} onInput={setPromo} autofocus />
                  </div>
                  <div><div>自费预付余额（日元）</div>
                    <ui.TextInput label="自费预付余额（日元）" value={prepaid()} onInput={setPrepaid} />
                  </div>
                  <div>保存会记录新的核对时间。</div>
                </Show>
                <Show when={editMode() === 'alert'}>
                  <div><div>赠金提醒线（日元）</div>
                    <ui.TextInput label="赠金提醒线（日元）" value={threshold()} onInput={setThreshold} autofocus />
                  </div>
                  <div>留空可关闭提醒。OpenCode 运行时，余额降到提醒线会自动提示。</div>
                </Show>
                <Show when={editing() && error()}><div role="alert">{error()}</div></Show>
              </div>
            </ui.Dialog>
          )
        })
      },
    })
    return () => {
      clearInterval(monitorTimer)
      monitor.abort()
    }
  },
})
