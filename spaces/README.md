# Loop 桌面空间交付协议 v1

这是**可信源码随桌面包集成**的协议，不是运行时插件市场。外部团队只交付 `spaces/<id>/`，集成方审查后复制到同名目录，按正常流程重新构建并安装桌面应用。不需要改菜单、路由、Rust 空间清单或注册表。首次安装默认显示；用户在「空间」中移除后，本机记住隐藏状态，可再次安装。移除入口不会删账号、终止任务或清理发布记录。删除源码目录并重构建才会从包中移除代码。

## 最小交付样例

内置会议空间的宿主接入说明见 [会议空间说明](../doc/MEETING.md)。会议空间使用 `meeting` 能力，由桌面宿主启动本地引擎并负责文件访问和模型调用。

使用 React 19、TypeScript 和 `../sdk` 的类型。独立开发时将 `sdk.ts` 放在空间目录的上一级，注入模拟 `SpaceProps` 即可。交付时不要覆盖宿主的 SDK。下面两个文件可直接作为独立样例；复杂示例见 `broadcast/`。

`spaces/team-demo/space.json`

```json
{
  "protocol": 1,
  "id": "team-demo",
  "version": "1.0.0",
  "name": "团队账号簿",
  "short": "账号簿",
  "color": "#8FB3FF",
  "desc": "按平台查看绑定账号",
  "features": ["账号列表"],
  "capabilities": ["accounts"]
}
```

`spaces/team-demo/index.tsx`

```tsx
import type { SpaceProps } from "../sdk";

export default function TeamDemo({ accounts = [], addAccount }: SpaceProps) {
  return <section className="team-demo">
    <h1>团队账号簿</h1>
    {accounts.map(a => <p key={a.id}>{a.platformName} · {a.handle} · {a.phone}</p>)}
    <button className="btn" onClick={addAccount}>添加账号</button>
  </section>;
}
```

- `id` 必须与目录同名，首字符为小写英文，后续可用小写英文、数字、连字符，总长 ≤48；所有空间共用同一注册规则，不能覆盖已有目录。版本用 `X.Y.Z`。侧栏的 `short` 可用一至三个字符或四个大写英文字母。升级沿用原 ID。
- `index.tsx` 默认导出页面，按需加载。样式、素材、工具放在本目录并用相对路径引用；CSS 使用专属前缀或 CSS Modules。可用宿主变量 `--fg`、`--fg3`、`--panel`、`--line`、`--orange` 及 `btn`、`btn pri`。不引用 `src/` 内部实现，不直接调用 Tauri，不带 `node_modules`、密钥或可执行脚本。新依赖和新原生能力需先与宿主约定。
- `capabilities` 是宿主注入约定，不是安全沙箱。空间与桌面主页面同权限运行，打包前必须人工审查目录、依赖、网络访问和数据处理；未审查源码不能直接集成。

## 官方空间与第三方空间

`ops/` 和 `broadcast/` 与第三方目录共用同一条加载路径。Vite 自动发现入口，Rust 构建时从同一目录嵌入清单；新增、移除或修改清单后要重新构建桌面端。可选 `order` 控制侧栏顺序（默认 100，升序），`iconPath` 是 20×20 SVG 的路径数据，`skillPrefixes` 是本空间展示的内置流程 ID 前缀。用户自建流程仍可见。

安装开关由宿主持久化。旧运营安装选择、之前通过界面隐藏的空间都会保留。暂时从安装包拿掉空间不清空选择。可以移出所有业务子目录，保留 `sdk.ts`；对话和通用任务仍能使用宿主流程目录。

构建会检查空间代码的静态依赖：允许本目录相对导入、`../sdk` 类型、React 和 React DOM；不允许导入宿主、其他空间、Tauri 或动态路径。不要提交符号链接。

## 对接能力

所有空间都有 `manifest`、`revision`（数据更新时变化）、`tab`、`refresh()` 和 `toast()`。其余能力在清单 `capabilities` 中声明后注入，具体类型见 `sdk.ts`。可参考 `ops/index.tsx`：

| 声明 | 用途 |
| --- | --- |
| `devices` | 只读设备列表、区域和调度摘要，不含连接地址 |
| `analytics` | `live()` 实时互动、`posts()` 内容表现 |
| `calendar` | `calendar(from)` 查询从本地零点时间戳起的一周计划 |
| `comments` | `send` 与 `drop` 处理回复草稿，只能由用户主动触发 |
| `skills` | `list()` 获取空间流程，`run()` 启动一次执行 |
| `tasks` | `create()` 打开宿主的任务编辑器 |
| `navigation` | `account()` 打开账号页，`previewPhone()` 查看手机 |
| `recording` | [录制空间](../doc/RECORDING.md)使用的本机手机采集、悬浮控制和视频保存 |
| `aigc` | [AIGC 空间](../doc/AIGC.md)在画布中导入收到的素材、查询模型、提交生成并跟踪视频任务。仅向内置 AIGC 空间提供 |


`accounts` 注入只读账号摘要和 `addAccount()`。唯一标识用 `id`，不是显示名；同一手机、不同平台允许同名。`blocked` 非空的账号不可投递。预置目录在 `src/loop/platforms.json`，其他应用以 `app:<Android 包名>` 绑定。绑定不等于登录校验或平台官方授权。

`publish` 注入 `pickMedia()`、`check(post)`、`submit(post, fingerprint)`、`status(receipt)`、`openThread(threadId)`。字段以 `sdk.ts` 为准。仅用户明确确认最终正文、素材和目标后才允许调用 `submit`；禁止在挂载、刷新和超时重试时自动提交。

- 在最终确认前调用 `check(post)`。只读采样当前窗口，不启动应用、不传素材、不建任务。逐个显示 `rows`；`blocked` 非空整批阻断；`review` 要求用户亲自核实后明确确认。检查只识别部分常见登录和协议文案，不证明已登录或身份正确，也不是发布试运行。
- 仅在确认后把同一份稿件与检查返回的 `fingerprint` 交给 `submit`。宿主重新检查，正文、目标、素材路径/大小/修改时间或检查结果不同则拒绝，需重检。摘要用于变化检测，不是授权凭证。不要自动重试。旧版单参数调用需更新。
- 正文必填。纯文字、最多 9 张 JPG/PNG/WebP 图片或一个 MP4/MOV；平台是否接受由对应 App 决定。素材复制到目标手机独立的 `Pictures/LoopPost-<taskId>` 相册，任务结束后不会自动删除。不要在源码中预填本机路径。
- 校验失败会整批退回。提交成功只表示手机任务已创建；同一手机串行，不同手机可并行。运行中的账号不能重复提交。查看 `status` 获取等待、失败、停止或完成状态，需协助时跳转对话；任务完成不等于已取得平台发布回执。遇到结果不明先核实，不自动重发。宿主重启时未完成的运行任务沿用手机任务中断机制。
- 需要在线手机、对应 App、正确登录身份和已配置的手机操作模型。身份由手机操作引擎根据界面核对，并非平台账号 ID 的强校验。没有通用换号、格式转换或平台官方接口保证。原小红书运营流程仍只适用于小红书。

## 集成验收

1. 在仓库根目录执行 `pnpm install --frozen-lockfile`、`node --test scripts/check-spaces.test.mjs`、`pnpm build`。检查协议、类型和入口，再确认 `dist/assets` 包含空间代码。添加或删除目录后重启开发服务。
2. `pnpm dev` 后在开发地址加 `?mock` 验证侧栏、移除重装、空状态和按账号结果。演示模式不实际发布；文件选择、手机投递要在桌面环境验证。
3. 按仓库发布流程安装 `agent/`、`engine/` 子包依赖，分别执行 `sh scripts/build-agent.sh` 和 `sh scripts/build-engine.sh`，再 `pnpm tauri build`。不要用 CI 占位二进制打包。用隔离测试机核对任务、素材和账号，真实发布须获得明确授权。
