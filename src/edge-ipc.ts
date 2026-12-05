import { Ipc } from '@opencode/plugin/gui'
import { Schema } from 'effect'

const Snapshot = Schema.Struct({
  promo: Schema.Number,
  prepaid: Schema.Number,
  checkedAt: Schema.String,
})

const Attempt = Schema.Struct({
  id: Schema.String,
  status: Schema.Literals(['running', 'ok', 'error']),
  error: Schema.NullOr(Schema.Literals(['login', 'not_found', 'timeout'])),
  at: Schema.String,
})

export const EdgeBalance = Ipc.define({
  id: 'gemini-balance-local.edge',
  methods: {
    read: { output: Schema.Struct({
      snapshot: Schema.NullOr(Snapshot),
      attempt: Schema.NullOr(Attempt),
      heartbeat: Schema.NullOr(Schema.String),
      billingAccountId: Schema.NullOr(Schema.String),
    }) },
    request: { output: Schema.String },
    monitor: {
      input: Schema.NullOr(Schema.Number),
      output: Schema.NullOr(Schema.Struct({ id: Schema.String, snapshot: Snapshot })),
    },
    acknowledgeAlert: { input: Schema.String },
  },
})
