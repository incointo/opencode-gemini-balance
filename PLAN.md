# 实施计划：修复默认提醒线 Bug 并新增低余额自动停止 Google/Gemini 任务功能

## 1. 背景与目标

本次改造针对 `opencode-gemini-balance-release` 插件进行两项变更，并构建部署到本机 OpenCode Desktop：

1. **修复默认提醒线 Bug**：
   - 现状：`src/gui.tsx` 中 `Store.global(Snapshot, ...)` 的初始值错误地包含了 `alertConfigured: true`（同时 `threshold: null`）。
   - 影响：根据 `src/balance.mjs` 的 `effectiveAlertThreshold(snapshot)`，当 `alertConfigured` 为 `true` 时会直接返回 `snapshot.threshold`（即 `null`），导致全新安装用户**默认关闭低余额提醒**，与 `README.md` 声明的“默认提醒线为 ¥300”矛盾。
   - 修复方案：从 `Store.global` 初始值中移除 `alertConfigured: true`，保持 `threshold: null` 与未配置标记状态，使默认提醒线按预期生效为 `¥300`。

2. **新增低余额自动停止 Google/Gemini 任务功能**：
   - **触发条件**：赠金余额严格小于自动停止线（`promo < stopThreshold`），默认停止线为 **¥100**。
   - **可配置性**：在 `/gemini-balance` 面板中展示当前自动停止线状态，并支持点击「设置停止线」修改金额或留空关闭；输入 `<= 0` 的金额将被拒绝并提示“自动停止线须大于 0，留空可关闭。”
   - **中断范围**：仅中断正在使用 **Google/Gemini** 提供商（`providerID === 'google'`）的运行中 OpenCode 会话（通过 `client.session.active()` 枚举活跃会话，经 `client.session.get({ sessionID })` 获取 `model?.providerID`，若缺失则沿 `parentID` 向上追溯父会话，若根会话仍无 `model` 则回退查询 `client.model.default()`；仅对解析为 `'google'` 的会话调用 `client.session.interrupt({ sessionID })`）。
   - **安全前提**：自动停止仅在 Edge 在线（心跳 ≤ 90s）、快照有效且距核对时间在 5 分钟内、且最近一次尝试非 `error`（`recentVerification`）时触发，防止用陈旧或离线缓存误杀任务。
   - **刷新协同与即时响应**：
     - 只要提醒线或停止线任一开启，监控加速刷新的参考上限取两者的最大值（`promo <= 2 * max(alertThreshold, stopThreshold)` 时约每 5 分钟刷新一次，75s 请求节流）。
     - 除每 10 秒轮询外，通过 Solid `createEffect` 监听 `ctx.servers.list()` 与各 `server.data.session.active()`，在开启自动停止且检测到有会话进入运行态时立即触发一次余额检查与中断判断。
   - **通知与 Toast 提示**：仅当本次实际中断了至少 1 个会话（`interrupted === true`）时，发送 `variant: 'error'`、`sound: true` 的桌面通知；若未弹系统通知则回退显示持久化错误 Toast。

---

## 2. 模块改动清单

| 文件 | 改动说明 |
| :--- | :--- |
| `src/balance.mjs` | 导出 `DEFAULT_ALERT_THRESHOLD = 300`、`DEFAULT_STOP_THRESHOLD = 100`；新增 `parseStopThreshold`、`effectiveStopThreshold`、`lowBalanceStopTriggered`。 |
| `src/balance-monitor.mjs` | `balanceMonitorDecision` 接收 `{ alertThreshold, stopThreshold }`（兼容旧单值入参），统一计算 `watchCeiling` 刷新条件，并在 `recentVerification` 下产出 `stop: { threshold, snapshot } \| null`。 |
| `src/session-guard.mjs` | 新增纯 ESM 会话守卫模块，导出 `GOOGLE_PROVIDER_ID`、`resolveSessionProvider`、`stopGoogleSessions`。 |
| `src/edge-ipc.ts` | 更新 `EdgeBalance.methods.monitor` 的输入输出 Schema，携带 `alertThreshold` / `stopThreshold` 与 `{ alert, stop }`。 |
| `src/gui.tsx` | 移除初始值中的 `alertConfigured: true` 修复 Bug；接入 `stopThreshold` 持久化、IPC 调用、会话中断与错误通知、`createEffect` 即时检测以及「设置停止线」UI 交互。 |
| `package.json` | 将 `test/session-guard.test.mjs` 纳入 `npm test`。 |
| `test/balance.test.mjs` | 补充默认停止线 ¥100、留空关闭、拒绝 `<= 0`、严格 `<` 判定及初始 Store 未误设 `Configured: true` 的回归测试。 |
| `test/balance-monitor.test.mjs` | 适配新签名，补充自动停止边界条件、防误杀（陈旧/离线/错误）及与提醒线解耦/联合加速刷新的测试。 |
| `test/session-guard.test.mjs` | 新增单测覆盖 `google` 命中中断、非 `google` 放行、子会话追溯 `parentID`、回退 `model.default()`、`interrupted: false` 及异常隔离。 |
| `README.md` | 更新说明，补充赠金低于 ¥100 自动停止 Google/Gemini 任务的功能描述与配置方式。 |

---

## 3. 测试、构建与本机部署验收方案

1. **单元测试**：在 `opencode-gemini-balance-release` 下运行 `npm.cmd test`，确保全部原有及新增测试 100% 通过。
2. **原生宿主测试**：设置 `GEMINI_BALANCE_TEST_HOST` 指向 `native\publish\GeminiBalanceHost.exe`，运行 `npm.cmd run test:native` 通过。
3. **构建校验**：运行 `npm.cmd run build` 生成 `dist\gui-experimental.cjs`，校验产物初始 store 不含 `alertConfigured:!0` / `stopConfigured:!0`，且包含新停止线与通知逻辑。
4. **零中断本机部署**：因当前 `GeminiBalanceHost.exe` 正在持有 `native.lock` 且 Edge 扩展与宿主代码无改动，不运行 `install.ps1`，而是直接：
   - 复制 `dist\gui-experimental.cjs` 至 `%USERPROFILE%\.config\opencode\plugins\gemini-balance-local\dist\gui-experimental.cjs` 并核对 SHA256；
   - 原子写入 `%LOCALAPPDATA%\OpenCode\GeminiBalance\settings.json`（`{"billingAccountId":"AAAAAA-BBBBBB-CCCCCC"}`）；
   - 校验 `GeminiBalanceHost.exe` 运行正常，且 `readBillingAccount()` / `readEdgeState()` 可正确读取配置与实时余额快照。
