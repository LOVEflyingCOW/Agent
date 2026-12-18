# 单机分布式改造 · 完整迭代清单（历史存档）

## Status

**Superseded.** 本文是改造启动前的原始计划稿，保留仅作历史记录。

- 阶段划分与验收口径已被
  [32-SINGLE-HOST-DISTRIBUTED-IMPLEMENTATION-PLAN.md](../32-SINGLE-HOST-DISTRIBUTED-IMPLEMENTATION-PLAN.md)
  取代，以 32 号文档为准；
- 实际落地结果见
  [33-DISTRIBUTED-RUNTIME-IMPLEMENTATION.md](../33-DISTRIBUTED-RUNTIME-IMPLEMENTATION.md)；
- 当前发布结论见
  [37-FINAL-PRODUCTION-AUDIT-AND-HARDENING.md](../37-FINAL-PRODUCTION-AUDIT-AND-HARDENING.md)。

文中「134 测试」「schema 3」等数字均为启动时的基线，**不代表当前状态**。当前状态：本地
SQLite schema 11、分布式 PostgreSQL schema 5、后端 165 个测试（156 通过 / 9 个环境门控跳过）。

---


> 目标：在**一台电脑**上，把 Tandem Agent Workspace 从"单进程 + SQLite 权威"改造成"水平可扩展形态"，
> 并用可执行的验收手段逐项证明。
>
> 本文档中的每条验收标准都必须在本地 `docker compose` 环境中可复现。

---

## 0. 先定义"单机能做到的最好水平"

| 维度 | 单机可以达到 | 单机做不到（必须真机 / staging） |
| --- | --- | --- |
| 控制面 | 多副本无状态，任一副本随时 kill | 跨可用区延迟、真实 failover |
| 任务调度 | 多 worker 并发 claim，`SKIP LOCKED` | 跨物理机时钟漂移量级 |
| 事件流 | 多副本间事件一致、断线续传 | 真实网络分区长尾行为 |
| 存储 | PG 单主 + 读写分离验证 | 托管 PG 的 HA 演练 |
| 隔离 | 应用层校验 + 数据库 RLS | 物理隔离、外部安全审计 |
| 运维 | 指标 / 日志 / 追踪 + 备份恢复演练 | 容量规划、真实故障复盘 |

**本次目标**：把架构做成"水平可扩展形态"，且每一项都在本机被证明过。
**不追求**："生产就绪"这四个字。

### 现状量化（改造起点）

| 指标 | 数值 |
| --- | --- |
| `server/database.mjs` store 方法数 | 164 |
| 调用 store 的外部文件 | 9 个 |
| store 调用点总数 | 231 处 |
| `server/app.mjs` 行数 | 2798 |
| 进程内状态 `activeRuns` | `new Map()`，唯一真相 |
| 现有 compose 文件 | 无 |

---

## 总览

```text
Phase 0  Harness（compose + 验收脚本 + 故障注入工具）
   │
   ├─ Phase 1  同步 DB → 异步边界        [164 方法 / 231 调用点]
   ├─ Phase 2  SQLite → PG 运行时        [SKIP LOCKED claim]
   ├─ Phase 3  SSE 多实例               [事件游标]
   │        └─ 到这里：控制面可多副本
   ├─ Phase 4  仓库去本地化             [共享存储 或 仓库服务]
   ├─ Phase 5  控制面 / worker 分离      [无状态 API + 独立 worker]
   │        └─ 到这里：worker 可跨机
   ├─ Phase 6  可观测性
   ├─ Phase 7  多租户硬化（RLS）
   └─ Phase 8  故障注入套件 + 发布门禁
```

---

## Phase 0 — Harness

**必须最先做，不改任何业务代码。**

### 目标

有一个"随时能证明对错"的环境。先搭环境再改代码，否则无法判断每一步是对是错。

### 交付物

| 文件 | 说明 |
| --- | --- |
| `compose.yaml` | `postgres:17`、`redis`（可选）、`toxiproxy`、`api`（可 `--scale`）、`worker`（可 `--scale`） |
| `Dockerfile.api` | 复用现有 `server/index.mjs` |
| `scripts/chaos.mjs` | 子命令：`kill-worker` / `pause-db` / `partition`（toxiproxy）/ `clock-skew` |
| `scripts/smoke-distributed.mjs` | 一条命令跑完：建工作流 → 3 worker 抢任务 → 断言恰好一次执行 |

### 验收

```bash
docker compose up -d --scale worker=3
node scripts/smoke-distributed.mjs   # 必须打印 claimed=1 duplicated=0
node scripts/chaos.mjs kill-worker   # 任务在 lease 过期后被重新 claim
```

### 风险

无。纯新增文件，零业务影响。

---

## Phase 1 — 同步 DB → 异步边界

### 目标

让 `WorkspaceStore` 变成 `async`，但**底层仍是 SQLite**（用 `Promise.resolve` 包一层，行为不变）。
这一步只做形状改造，不做能力升级。

### 改动

| 位置 | 说明 |
| --- | --- |
| `server/database.mjs` | 164 个方法全部返回 `Promise`；`transaction()` 改成 `async`，内部仍用 `BEGIN IMMEDIATE` |
| 9 个调用方 | `app.mjs` / `auth.mjs` / `runtime.mjs` / `task-runtime.mjs` / `multi-agent-orchestrator.mjs` / `planner.mjs` / `provider-state.mjs` / `repository-manager.mjs` / `worker-api.mjs` —— 231 处加 `await` |
| 事务边界 | 禁止在事务回调里混入未 `await` 的调用 |
| 静态检查 | ESLint 增加 `no-floating-promises` 级别规则 |

### 验收

```bash
npm run verify                  # 必须全绿
node --test server/*.test.mjs   # 134 测试全过
grep -rn "DatabaseSync" server/*.mjs | grep -v database.mjs   # 必须为空
```

### 风险

**高**（改动面最大）。

对策：

- 纯机械改造，不改任何逻辑；
- 一次只改一个文件并跑测试；
- 不允许顺手修 bug、不允许顺手重构。

### 诚实说明

包一层 Promise **不会**让 SQLite 变并发。它的唯一价值是拆掉结构阻塞，让 Phase 2 可以无痛替换实现。

---

## Phase 2 — SQLite → PostgreSQL 运行时

### 目标

不只是"能导出数据"，而是**真的跑在 PG 上**。

### 改动

| 位置 | 说明 |
| --- | --- |
| `server/store-postgres.mjs`（新） | 实现与 Phase 1 完全相同的 async 接口，用 `pg.Pool` |
| claim 逻辑 | `UPDATE ... FROM (SELECT ... FOR UPDATE SKIP LOCKED) RETURNING` |
| 租约 | `lease_expires_at TIMESTAMPTZ` + `attempt` 作为 fencing token，保持现有语义 |
| 事件表 | `agent_workflow_events` 用 `BIGSERIAL` 保证单调 sequence |
| 迁移 | 复用 `scripts/migrate-sqlite-to-postgres.mjs`，补上 sequence 的 identity 对齐 |
| 选型开关 | `TANDEM_STORE=sqlite\|postgres`，两种实现必须通过**同一套测试** |

### 验收

```bash
TANDEM_STORE=postgres docker compose up -d --scale worker=5 --scale api=2
node scripts/smoke-distributed.mjs        # 5 worker 抢 1 任务 → claimed=1
node scripts/chaos.mjs pause-db           # 任务不丢，恢复后继续
node scripts/chaos.mjs kill-worker        # lease 过期 → 重新 claim，attempt 递增
npm run test:postgres:embedded            # 已有 4 个测试继续通过
```

### 风险

中高。

对策：

- **双实现并存**，SQLite 保留为默认；
- PG 通过环境变量开启；
- 任何未通过的测试不允许把 PG 设为默认。

---

## Phase 3 — SSE 多实例

### 目标

客户端连 API-A、任务跑在 API-B，事件仍然完整有序到达。

### 改动

| 位置 | 说明 |
| --- | --- |
| `server/app.mjs` | `activeRuns` 从"唯一真相"降级为"本进程连接表"，只用于本地 abort |
| 事件源 | 统一走 `agent_workflow_events` + `?after=sequence` 游标（已有基础，直接复用） |
| 推送 | 方案 A：客户端轮询游标；方案 B：Redis Pub/Sub 广播 `workflowId:seq`。**先做 A，B 作为加速层** |
| 取消 | 取消请求写入 DB（`workflow.status=cancelled`），各副本通过轮询感知，不再依赖本地 Map |
| 慢客户端 | 复用现有 `server/sse.mjs` 的 `writableLength` 上限逻辑 |

### 验收

```bash
docker compose up -d --scale api=2
node scripts/chaos.mjs sse-failover
# 连 A 收事件，中途 kill A，重连 B 必须补齐 sequence
# 断言：sequence 无空洞、无重复、顺序单调
```

### 风险

中。

对策：先保留单机行为，用 feature flag `TANDEM_SSE_SOURCE=local|durable` 切换。

---

## Phase 4 — 仓库工具去本地化

### 目标

worker 在另一个容器 / 机器上，仍能正确读仓库并应用 proposal。

### 三种方案

| 方案 | 改动 | 适合 |
| --- | --- | --- |
| A. 共享卷 | `repository.mjs` 路径改可配置，compose 挂同一个 volume | **先做这个**，最快验证链路 |
| B. 仓库服务 | 抽 `repository-service.mjs`，worker 走 HTTP | 跨机器必需 |
| C. worker 本地 clone + push | worker 自管 git | 大仓库 |

### 关键风险

现有的**多文件补偿事务**（journal + 备份 + 回滚）在共享存储上语义会削弱（NFS 的 rename 不是原子的）。
必须重新评估，并在文档里降级为"补偿事务在共享存储上的可靠性低于本地"。

### 验收

```bash
# worker 容器内能读写仓库
docker compose exec worker node -e "..."
node scripts/chaos.mjs apply-fail-middle    # 中间文件失败 → 全部回滚
```

---

## Phase 5 — 控制面 / worker 分离

### 目标

API 无状态、worker 独立部署单元。

### 改动

| 位置 | 说明 |
| --- | --- |
| `server/app.mjs` | 移除进程内 `runDurableTaskWorkflow` 主循环（仅保留 `local` 模式用于开发） |
| `worker-api.mjs` + `scripts/remote-worker.mjs` | 变成唯一执行路径，worker 只认 bearer token + 队列 |
| worker 注册 | 已有 `workers` 表，补心跳与容量上报，支持按 role 路由 |
| 滚动升级 | API 副本可任意重启；worker 重启后未完成任务由 lease 过期回收 |

### 验收

```bash
docker compose up -d --scale api=2 --scale worker=3
# 1. kill 任一 api → 任务继续
# 2. kill 任一 worker → 任务被其它 worker 接管
# 3. 全部 worker 停掉 → 任务静默排队，恢复后继续，无重复执行
```

---

## Phase 6 — 可观测性

| 项 | 改动 |
| --- | --- |
| 指标 | 进程内 `/api/metrics` → OTel SDK + Prometheus remote write；保留 `/metrics/external` 作为兼容 |
| 追踪 | `requestId` 已有 → 加 `traceId`，贯穿 API → PG → worker |
| 日志 | 结构化 JSON + 统一字段（`traceId`、`workspaceId`、`workflowId`、`taskKey`） |
| 看板 | 关键 SLO：first-token 延迟、任务排队时长、claim 冲突率、lease 过期率 |

### 验收

Prometheus 能从 2 个 API 副本聚合；一次请求的 trace 能串起 API 与 worker 两段。

---

## Phase 7 — 多租户硬化

| 项 | 改动 |
| --- | --- |
| RLS | 所有租户表加 `ENABLE ROW LEVEL SECURITY` + `current_setting('app.workspace_id')` |
| 连接 | 每个请求进入时 `SET LOCAL app.workspace_id` |
| 密钥 | 环境变量 → 外部 secret（本地用 docker secret） |
| 测试 | 现有跨租户 404 测试 + 新增直接 SQL 越权测试（绕过应用层仍被 RLS 拒绝） |

---

## Phase 8 — 故障注入套件 + 发布门禁

| 套件 | 场景 |
| --- | --- |
| `chaos:claim` | N worker × M 任务，断言执行次数恰好等于 1 |
| `chaos:lease` | worker 挂起超过 lease，断言被重新 claim 且 attempt 递增 |
| `chaos:partition` | toxiproxy 断 PG 10s，断言无数据丢失 |
| `chaos:sse` | 副本轮换，断言 sequence 无空洞 |
| `chaos:apply` | 多文件 apply 中间失败，断言全回滚 |
| `chaos:clock` | 时钟回拨，断言 lease 不误判 |

并入：

- `npm run verify` —— 快速子集
- `npm run verify:distributed` —— 全量，CI 手动触发

---

## 依赖关系

```text
Phase 0 ──► Phase 1 ──► Phase 2 ──► Phase 3 ──► Phase 5
                │                        │
                └──► Phase 4 ────────────┘

Phase 6、7 可在 Phase 1 之后任何时间并行
Phase 8 随每个 Phase 增量补充，最后一个统一收口
```

- **严格串行**：0 → 1 → 2 → 3 → 5
- **可并行**：4 与 6/7 同时进行；8 分散到各阶段

---

## 明确不做（避免范围失控）

- ❌ k8s / Helm / 服务网格 —— 先证明逻辑，再谈编排
- ❌ 多主 PG / 分库分表 —— 单主足够
- ❌ 语义知识图谱式记忆 —— 现有有界记忆够用
- ❌ OCR / 音视频 —— 明确不支持
- ❌ 跨云部署、CDN、负载均衡器调优
- ❌ 把 SQLite 删掉 —— 它仍是本地开发和测试的默认

---

## Definition of Done

全部满足才算"单机最好水平"：

- [ ] `npm run verify` 全绿（lint + typecheck + test + build + docs audit）
- [ ] `TANDEM_STORE=postgres` 下 134 后端测试全过
- [ ] `docker compose --scale api=2 --scale worker=5` 下 `smoke-distributed` 通过
- [ ] `chaos:claim` → `claimed=1 duplicated=0`
- [ ] `chaos:lease` → 过期任务被重新 claim，attempt 递增
- [ ] `chaos:sse` → sequence 无空洞、无重复、单调
- [ ] `chaos:partition` → 断库 10s 无数据丢失
- [ ] `chaos:apply` → 中途失败全部回滚
- [ ] kill 任意 api / worker，工作流不中断、不重复
- [ ] 跨租户请求（含绕过应用层的直接 SQL）全部被拒绝
- [ ] Prometheus 能聚合 2 个 API 副本指标
- [ ] 文档明确标注：Podman 未验证、托管 CI 未观察、跨机未演练

---

## 如果只能做三件事（最小可行）

1. **Phase 0**（环境）—— 否则后面全是盲改
2. **Phase 1 + 2**（异步 + PG）—— 拆掉最硬的阻塞
3. **Phase 3**（SSE 游标）—— 拆掉第二硬的阻塞

做完这三件，架构就是"单机多副本可水平扩展"。

- Phase 4 / 5 决定 worker 能不能跨机
- Phase 6 / 7 决定能不能运营
- Phase 8 决定敢不敢上线

---

## 附：执行纪律

1. 每个 Phase 结束**必须**跑一次完整 `npm run verify`，不允许累积债务。
2. 每个 Phase 都要更新 `PROJECT_DOCUMENTATION/production-runtime-upgrade/` 下的对应文档，
   保持"实现了什么 / 边界在哪 / 什么没验证"三段式记录。
3. 任何"未验证"的能力，文档里必须明确写"未验证"，不允许用"已支持"代替。
4. 不允许在没有失败注入测试的情况下声称某个恢复路径"可用"。
5. Phase 1 是纯重构，零功能产出，**不可跳过**，也不允许与其它 Phase 合并。
