# Loop 账号（fast-sso）

Loop 用 fast-sso 的 `consumer` Realm 做账号：注册、登录、找回密码、积分、充值、签到都在 Loop 里完成，不跳到外部浏览器。代码在 `src-tauri/src/account.rs`（协议）、`account_cmds.rs`（命令），界面在 `src/loop/ui/Account.tsx` 和「账单」页。

## 上线前要在 fast-sso 做的（一次）

Loop 还没在 fast-sso 登记，现在登录会提示「Loop 还没在账号中心登记」。在员工控制台「应用接入 → 接入应用」，或调用 `POST /api/v1/apps`，登记：

```json
{
  "id": "loop",
  "name": "Loop",
  "shortName": "Loop",
  "host": "loop.callfansai.com",
  "protocol": "OIDC",
  "trust": "一方",
  "owner": "Loop",
  "description": "Loop 桌面端：替创作者运营社媒账号",
  "clientId": "loop-desktop",
  "redirect": "http://127.0.0.1:47321/callback",
  "redirectUris": ["http://127.0.0.1:47321/callback"],
  "clientType": "public",
  "scopes": ["openid", "profile", "email"],
  "realm": "consumer"
}
```

然后启用它（审核中 → active），并在「应用详情 → 可用模型」里按需收窄模型清单。回调地址不会真的被访问：Loop 在跳转发生时直接读走授权码。

要换地址或客户端，不用改代码：在 `~/.loop/settings.json` 加

```json
"account": { "issuer": "https://sso.callfansai.com/realms/consumer", "api": "https://account.callfansai.com/api/v1", "clientId": "loop-desktop", "redirect": "http://127.0.0.1:47321/callback" }
```

## 流程

| 做什么 | 怎么做 |
|---|---|
| 注册 | `POST /public/consumer/registrations` 发验证码 → `…/complete`（带条款版本、`X-Client-Id`）→ 用刚设的密码直接登录 |
| 登录 | 授权码 + PKCE(S256)。Loop 自己填 Keycloak 的登录表单（用户在 Loop 的表单里输入）；Keycloak 要求额外步骤（改密码、验证等）时，在 Loop 的应用内窗口里打开同一页面完成 |
| 保持登录 | access token 只在内存；refresh token（一次性、轮换）存 `~/.loop/account.json`（0600）。会话 30 天不用或满 180 天要重新登录 |
| 找回密码 | `passwords/forgot` → `passwords/reset` |
| 积分 | `GET /app/entitlements/balance`、`/consumer/entitlements/ledger`，只读 |
| 充值 | `/consumer/recharge/skus`、`channels` → 下单（`Idempotency-Key`）→ `prepay` 拿到支付串 → Loop 画成二维码 → 每 3 秒查订单直到 `paid` |
| 签到 | `POST /consumer/entitlements/checkin` |
| 模型密钥 | 登录后 `POST /app/llm-keys {deviceId}`；409 `litellm_key_exists` 且本机没有副本时带 `recover:true` 再换一次；409 `billing_account_provisioning` 半分钟后自动重试 |

## 已登录时能不能改 Loop 官方的密钥：不能

结论：**登录状态下 Loop 官方的密钥由账号提供，界面和接口都不允许手动修改；要用别的密钥，先退出登录。** 未登录时可以照常手动填 Loop 官方的密钥。

原因：

1. **扣费去向会变，而且 Loop 看不见。** 网关按密钥扣费：账号换来的密钥扣「这个用户在 Loop 这个应用池」的积分。手填的密钥可能属于别的账号、别的应用池或企业租户池。Loop 没有接口反查一把密钥属于谁，所以无法知道钱从哪扣。
2. **界面会和实际扣费对不上。** 积分余额、积分流水、「积分不足，去充值」、账单页显示的都是登录账号的池。实际用的若是另一把密钥，就会出现「余额充足却被拒绝（另一个池没钱）」或「充了值还是不足」，用户无从排查。
3. **密钥按用户 + 应用 + 设备签发。** 平台只存哈希、不能重发，每台设备一把，丢了靠 `recover` 补发。允许覆盖会让本机副本丢失，下次又要走一次 `recover`（吊销旧的）。
4. **退出登录才是切换计费路径的唯一入口。** 退出时：撤销 refresh token，删除本机的账号密钥，把登录前手填的那把放回去。这样计费路径永远只有一条，且用户能看到当前走的是哪条。

另外：积分的扣减全部在 fast-sso 的 billing-api 完成，Loop 只读。用 Loop 官方的模型调用被网关拒绝（预算耗尽，`Budget has been exceeded`）时，Loop 提示「Loop 官方积分不足」，标题栏出现「积分不足 · 去充值」，充值到账后自动消失。
