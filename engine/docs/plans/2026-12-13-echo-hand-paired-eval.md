# Echo-hand Paired Evaluation Implementation Plan

> **For Claude:** REQUIRED SUB-SKILL: Use superpowers:executing-plans to implement this plan task-by-task.

**Goal:** 用相同起点和验收规则跑 `xhs.my_stats` 的 errand / Node 影子配对预演。

**Architecture:** 两边使用同一份不含预置脚本的 YAML 和宿主 `run_checks`。按相反顺序串行做两组配对，隔离输出；这是产品路径预演，不是 M1 正式样本。

**Tech Stack:** `loopd eval`、Bun errand sidecar、独立 Node 引擎、YAML、JSON/JSONL。

---

### 任务 1：冻结输入与起点

- 使用 `eval-dev/m1/echo-hand-pair.yaml`。任务文本和三项检查与宿主原任务相同；显式给两边 `steps: 16`，但两边的步数预算计数语义不保证相同。
- 每次都在已授权测试机 `172.25.58.1:5555` 上，由人工切回已登录的小红书「首页」标签，用页面内容核对，不用 Activity 名称代替。遇到登录、验证码、接管或无关弹窗就停止；不修改账号、输入法、额度或模型文件。不开两个循环同时抢同一台设备。
- 运行前核对两边当前模型路由、角色和已同意的数据范围；只记录非敏感的模型/角色信息。若不相同，标作端到端产品路径对照，不推断为决策内核的单变量差异。errand 也不是影子入口的单按钮白名单，须监看；对任务之外的设备操作应停止本轮。

### 任务 2：按相反顺序跑两组配对

从 `loop` 目录设置变量并创建新的私有输出目录；以下命令仅在用户授权开跑后执行：

```bash
umask 077; LOOP_ROOT="$PWD"; HOST_ROOT="$(cd ../echo-hand && pwd)"; OUT="$(mktemp -d "$LOOP_ROOT/eval-dev/m1/pair.XXXXXXXX")"; SERIAL=172.25.58.1:5555; SUITE="$LOOP_ROOT/eval-dev/m1/echo-hand-pair.yaml"
```

第 1 组顺序 errand → shadow，第 2 组顺序 shadow → errand。每次运行前重新核对首页；第 2 组将 `ROUND=1` 换成 `ROUND=2`。同一终端保留上述变量。

```bash
ROUND=1
```

errand（`--no-learn`，保留默认核验，使用独立评测数据库）：

```bash
(cd "$HOST_ROOT" && cargo run --offline --locked -p loopd -- eval "$SERIAL" "$SUITE" --only xhs.my_stats --agent 'bun agent/src/main.ts' --no-learn --label "errand-r$ROUND" --out "$OUT/errand-r$ROUND" --db "$OUT/errand-r$ROUND/eval.db")
```

shadow（显式使用现有模型路由，不复制凭据）：

```bash
(cd "$HOST_ROOT" && cargo run --offline --locked -p loopd -- eval "$SERIAL" "$SUITE" --only xhs.my_stats --shadow-engine "$LOOP_ROOT" --model-routes "$LOOP_ROOT/models.local.json" --out "$OUT/shadow-r$ROUND")
```

### 任务 3：核对报告与可比性

- 以报告中的任务 `pass`、终态和三项检查为准，不以进程退出码或自报成功代替。检查只验证结果格式，不独立核验数字真值，也不要求拆分「获赞与收藏」合计；两边保持此限制一致。
- 报告每边的通过次数、耗时（连同起停口径）、失败归因和是否需要人工；设备/额度异常保留原记录并标记，不悄悄剔除。双方的 `steps` 和费用字段口径未对齐，不直接比较。宿主审计检查影子动作是否只点「我」，无未知或多次执行；影子侧用轨迹对应审计，errand 不假定有同款审计。
- 影子时限 180 秒，errand 默认每次 12 分钟且可能做设备恢复重跑；记录 `retries`，超时/恢复产生的结果不宣称严格可比。不拿 1 个任务、2 组运行来验收 −3pp。正式 M1 仍需同一批只读任务、两轮均值、100% 失败归因和 0 条未授权动作。
