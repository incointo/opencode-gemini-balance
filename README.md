# OpenCode Gemini 余额同步

在 OpenCode 桌面版查看 Google Developer Program 赠金和 Gemini API 自费预付余额。Edge 用已登录的 Google 账号读取官方账单页面，结果保存在本机。查看和刷新余额都不会调用 Gemini API。

## 环境

- Windows、Microsoft Edge 120 或更新版本、PowerShell 7.2 或更新版本。
- OpenCode Desktop 2.3.2 或 2.4.5。GUI 插件接口仍在实验阶段，其他版本的兼容性需要验证。
- Node.js 22.12 或更新版本、npm、.NET 10 SDK。
- Gemini API 使用日元计费，且当前 Edge 配置文件已登录有权查看对应 Google Cloud 账单的账号。

## 安装

1. 打开 [Google Cloud Billing](https://console.cloud.google.com/billing) 获取账单账号 ID。ID 的格式形如 `AAAAAA-BBBBBB-CCCCCC`，可以在 AI Studio 的 Billing 页面核对两处使用的是同一账号。
2. 在仓库根目录打开 PowerShell 7，运行下面的命令，将示例 ID 换成自己的账单账号 ID。

   ```powershell
   .\install.ps1 -BillingAccountId 'AAAAAA-BBBBBB-CCCCCC'
   ```

   安装脚本编译插件和本机通信程序，安装 OpenCode GUI 插件，并将 Edge Native Messaging 写入当前 Windows 用户的注册表。脚本会输出生成的 Edge 扩展目录和预期的扩展 ID。 [Microsoft Edge Native Messaging 文档](https://learn.microsoft.com/en-us/microsoft-edge/extensions/developer-guide/native-messaging)

3. 在已登录 Google 的 Edge 配置文件中打开 `edge://extensions`，启用「开发人员模式」，选择「加载解压缩的扩展」，再选择脚本输出的目录。更新时先停用旧扩展，重新运行安装脚本，然后在 Edge 重新加载并启用扩展。 [Microsoft Edge 本地加载扩展说明](https://learn.microsoft.com/en-us/microsoft-edge/extensions/getting-started/extension-sideloading)
4. 在 OpenCode Desktop 按 `Ctrl+K` 搜索「Gemini 余额」，或在输入框使用 `/gemini-balance`。看不到命令时重开 OpenCode Desktop。

## 怎么看余额

面板打开时会尝试刷新，也可以点「立即刷新」。每次成功核对后，面板显示两笔金额及核对时间。第一次成功同步前，金额显示为 `—`。Edge 未运行、Google 登录失效，或账单页面暂时无法读取时，面板保留最后一次成功核对的金额。

Edge 扩展运行时，每 30 分钟核对一次。OpenCode 同时运行且赠金不超过监控线（提醒线或自动停止线中的较大值）的两倍时，约每 5 分钟核对一次。默认提醒线为 ¥300，首次确认赠金达到提醒线时，会显示赠金和自费预付余额。赠金回升后可以再次触发提醒。「设置提醒线」可以调整金额，留空可关闭提醒。

默认自动停止线为 ¥100：当 OpenCode 运行且 Edge 已连接、并在最近 5 分钟内成功核对到赠金严格低于停止线（`< ¥100`）时，插件会自动中断当前正在使用 Google/Gemini 提供商（`google`）运行中的 OpenCode 任务，并发送桌面通知与错误提示（不会中断其他模型提供商的任务）。通过「设置停止线」可以调整金额（须大于 0），留空可关闭自动停止。官方账单显示的金额可能存在入账延迟。

扩展读取指定账单账号的 Cloud Credits 和 AI Studio Billing，以及 AI Studio 内嵌的 Google Payments 余额组件。Edge 扩展通过本地消息通道与 OpenCode 交换金额和核对时间。运行配置、扩展公钥和上次核对结果在 `%LOCALAPPDATA%\OpenCode\GeminiBalance`，应留在本机。

## 构建与测试

```powershell
npm ci --legacy-peer-deps --ignore-scripts --no-audit --no-fund
npm run build
npm test
dotnet publish .\native\GeminiBalanceHost.csproj --configuration Release --output .\native\publish
$env:GEMINI_BALANCE_TEST_HOST = (Resolve-Path .\native\publish\GeminiBalanceHost.exe).Path
npm run test:native
```

测试使用模拟账单内容，无需登录 Google 或填写真实账单账号 ID。
