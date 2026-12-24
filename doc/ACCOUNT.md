# Loop 账号（fast-sso）

Loop 用 fast-sso 的 `consumer` Realm 做账号：注册、登录、找回密码、积分、充值、签到都在 Loop 里完成，不跳到外部浏览器。代码在 `src-tauri/src/account.rs`（协议）、`account_cmds.rs`（命令），界面在 `src/loop/ui/Account.tsx` 和「设置 → 账单与用量」。

## 桌面端入口

- 首次接入时先注册或登录 Loop，确认官方 AI 已连接后再添加社媒账号。已配置独立对话模型的用户可继续使用原有配置。
- 注册成功但自动登录失败时，保留手机号或邮箱并进入登录页。登录成功但官方 AI 尚未接通时，可直接重新连接，无需再次输入密码。
- 工作区顶部可直接登录，登录后点击账号可进入「设置 → 账单与用量」。在对话框中登录会保留草稿，由用户确认发送。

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
| 同意条款 | 注册、登录都要先勾选「我已阅读并同意《服务条款》与《隐私政策》」（链接 `https://callfansai.com/#/terms`、`#/privacy`），不勾选按钮不可用。版本号取自 `GET /public/consumer/documents`，不写死 |
| 注册 | `POST /public/consumer/registrations`（带 `acceptedTerms: true`、`termsVersion`、`privacyVersion`）发验证码 → `…/complete`（`consents` 带 `accepted: true` 和两个版本、`X-Client-Id`）→ 用刚设的密码直接登录。缺同意字段平台返回 400 `consent_required`，版本过期 409。昵称里的 `< > " $ % & ! # ? ; * ~ / \ \| ^ = [ ] { } ( )` 会被平台去掉，不填默认「用户」+ 手机号后 4 位 |
| 登录 | 授权码 + PKCE(S256)。Loop 自己填 Keycloak 的登录表单（用户在 Loop 的表单里输入并勾选同意）；Keycloak 要求额外步骤（还没同意过新条款的老用户会先看到「同意服务条款与隐私政策」页、改密码、验证等）时，在 Loop 的应用内窗口里打开同一页面完成 |
| 保持登录 | access token 只在内存；refresh token（一次性、轮换）存 `~/.loop/account.json`（0600）。会话 30 天不用或满 180 天要重新登录 |
| 找回密码 | `passwords/forgot` → `passwords/reset` |
| 积分 | 一人一个积分池，Callfans 旗下所有产品和用户自己的脚本共用（ADR 0004）。`GET /app/entitlements/balance`、`/consumer/entitlements/ledger`（不按应用过滤），只读；界面不按应用展示余额、赠送或充值 |
| 充值 | 只支持支付宝（微信渠道平台会拒，Loop 不显示；汇付聚合通道显示为「支付宝支付」）。`/consumer/recharge/skus`、`channels` → 下单（`Idempotency-Key`，`appId` 只作归因）→ `prepay` 拿到支付串 → Loop 画成二维码 → 每 3 秒查订单直到 `paid` |
| 签到 | 平台默认关闭。`GET /consumer/entitlements` 的 `checkin.enabled` 为 true 时才显示签到按钮；`POST /consumer/entitlements/checkin` 关闭时返回 403 `checkin_disabled` |
| 模型密钥 | 登录后 `POST /app/llm-keys`（空请求体），总是返回用户唯一的**主 Key**（不再按设备签发，也不会 409 `litellm_key_exists`）；本地副本丢了直接再取。409 `billing_account_provisioning` 半分钟后自动重试。网关拒绝这把 Key（401：用户在账户中心轮换了、或被吊销）时，Loop 每分钟最多自动重取一次；账单页「重试」也会重取 |
| 成员 Key | **不使用。** 用户在账户中心建的命名成员 Key（给脚本或别人用的）Loop 一律不读、不缓存、不当作 Loop 官方的密钥；也不调用 `/consumer/api-keys/members`（对应用令牌本来就是 403）。一方应用只用主 Key |
| 来源标记 | 模型进程调 Loop 官方网关（`api.callfansai.com`）时都带请求头 `X-OneCloud-App: loop`，账户中心「用量」据此按来源显示；不影响扣费 |
| 请求内容 | 平台不保存 prompt 和输出，只留计费元数据；Loop 的对话、操作轨迹都存在本机，不依赖从平台取回 |

## 已登录时能不能改 Loop 官方的密钥：不能

结论：**登录状态下 Loop 官方的密钥由账号提供，界面和接口都不允许手动修改；要用别的密钥，先退出登录。** 未登录时可以照常手动填 Loop 官方的密钥。

原因：

1. **扣费去向会变，而且 Loop 看不见。** 网关按密钥扣费：账号换来的主 Key 扣这个用户的积分池。手填的密钥可能属于别的账号、企业租户池，或者是带周 / 月上限的成员 Key。Loop 没有接口反查一把密钥属于谁，所以无法知道钱从哪扣、还剩多少额度。
2. **界面会和实际扣费对不上。** 积分余额、积分流水、「积分不足，去充值」、账单页显示的都是登录账号的池。实际用的若是另一把密钥，就会出现「余额充足却被拒绝（另一个池没钱）」或「充了值还是不足」，用户无从排查。
3. **一方应用只用主 Key。** 平台规定 Loop 这类一方应用只能用主 Key，成员 Key 是用户留给脚本或别人的；允许在登录状态下手填，就可能把成员 Key 填进来，和平台的约定冲突。
4. **退出登录才是切换计费路径的唯一入口。** 退出时：撤销 refresh token，删除本机的账号密钥，把登录前手填的那把放回去。这样计费路径永远只有一条，且用户能看到当前走的是哪条。

另外：积分的扣减全部在 fast-sso 的 billing-api 完成，Loop 只读。用 Loop 官方的模型调用被网关拒绝（预算耗尽，`Budget has been exceeded`）时，Loop 提示「Loop 官方积分不足」，标题栏出现「积分不足 · 去充值」，充值到账后自动消失。
