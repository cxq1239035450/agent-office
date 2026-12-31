# Agent Office 工程研发与 AI 协作规范 (`agent.md`)

本文档面向参与 `agent-office` 研发的工程师与 AI 编码代理（Codex CLI / Antigravity CLI 等），定义本仓库的**目录拓扑、数据库表命名约定、后端与多包边界规范、前端交互规范、代码注释标准、新业务模块 Checklist 与文档索引**。在修改本仓库代码前，请先阅读并遵守以下约束。

---

## 1. 项目结构（Project Structure）

本项目采用 `pnpm workspace` 管理的 TypeScript Monorepo 架构，包含 **2 个基础共享包** 与 **3 个应用端包**。

### 1.1 包依赖流向

```text
@agent-office/shared  (纯类型契约与角色预设常量，零第三方运行时依赖)
   ├──> @agent-office/orchestrator-mcp  (Stdio MCP Server，通过本地 HTTP API 与 server 通信)
   ├──> @agent-office/server            (NestJS 11 后端、SQLite 状态库、CLI 运行时、Worktree 与记忆引擎)
   └──> @agent-office/web               (React 19 + Vite 8 + Zustand 5，工作台与 2D 办公室)
             │
             └──(连同 server + orchestrator-mcp 独立产物打包内嵌)──> @agent-office/desktop (Electron 45)
```

### 1.2 源码目录树与核心模块职责

```text
agent-office/
├── package.json                          # 根脚本入口（dev / build / typecheck / lint / format / test / desktop:*），engines.node >= 22.12.0
├── pnpm-workspace.yaml                   # Workspace 包声明（apps/*, packages/*）
├── tsconfig.base.json                    # 全局 TypeScript 编译基线（ES2022, strict, isolatedModules）；各包 tsconfig 均 extends 它，仅覆盖差异项
├── eslint.config.mjs                     # ESLint flat config（@eslint/js + typescript-eslint recommended，apps/web 追加 react-hooks）
├── .prettierrc.json / .prettierignore    # Prettier 风格基线（单引号、尾逗号、80 列；apps/web 的 .tsx 使用双引号）
├── .github/workflows/ci.yml              # CI：ubuntu + windows × Node 22，install → typecheck → lint → test
├── .npmrc                                # 默认镜像源 registry.npmmirror.com（海外贡献者可覆盖，见 README）
├── README.md / README.en.md              # 中英文首页、安装与工作台截图
├── agent.md                              # 本文件：架构规范、命名约定与开发 Checklist
├── docs/
│   ├── guide.md                          # 工作区、协作、数据、通知与中断任务
│   ├── development.md                    # 开发、测试与桌面预发行构建
│   └── design/README.md                  # 视觉演进记录与角色图集说明
├── packages/
│   ├── shared/                           # 跨端共享契约包
│   │   └── src/
│   │       ├── index.ts                  # 统一导出入口
│   │       └── types/
│   │           ├── workspace.ts          # RoomConfig、AgentProfile、记忆快照、Worktree Diff/Merge、文件预览类型
│   │           ├── runtime.ts            # TaskRecord、ApprovalRequest、CliRuntimeAdapter、模型发现契约
│   │           ├── events.ts             # WebSocket 实时事件 OfficeEvent 与 AgentWorkStatus 状态枚举
│   │           ├── snapshot.ts           # GET /api/snapshot 全量快照 OfficeSnapshot
│   │           ├── desktop.ts            # Electron 预加载桥 AgentOfficeDesktopBridge（preload.ts 与 web desktop.d.ts 共用）
│   │           └── characters.ts         # 13 种像素角色预设 CHARACTER_PRESETS（as const，CharacterPresetId 为字面量联合）
│   └── orchestrator-mcp/                 # 注入到被管理工作区的内置 MCP 服务器
│       └── src/
│           ├── index.ts                  # 11 个基础工具，含 list_room_agents / delegate_task / delegate_batch / wait_for_tasks / check_task_status /
│           │                             #       recall_task_log / ask_user / read_memory / record_memory /
│           │                             #       evolve_playbook / recall_lessons；工作流工具 start_workflow / check_workflow_status
│           ├── api.ts                    # createApiClient（统一超时、网络错误、非 2xx、非 JSON → MCP isError）与 wait_for_tasks 分段长轮询
│           ├── env.ts                    # 启动环境校验（缺少 SERVER_URL / ROOM_ID / AGENT_ID 时 stderr 报错并退出）
│           └── version.ts                # MCP 版本号（须与 package.json 一致，由测试断言）
├── apps/
│   ├── server/                           # NestJS 11 服务端
│   │   └── src/
│   │       ├── main.ts                   # 启动引导、本机回环绑定 (127.0.0.1)、CORS 白名单与优雅退出 IPC
│   │       ├── app.module.ts             # 根依赖注入模块
│   │       ├── common/
│   │       │   └── fs-safety.ts          # 路径防越界 (realpath+relative)、文件锁、原子写、受管区块合并、CLI 防注入
│   │       ├── store/
│   │       │   └── state-store.service.ts# Node 原生 node:sqlite 封装、崩溃恢复、溢写日志与 readline 流式召回
│   │       ├── memory/
│   │       │   └── memory.service.ts     # 文件夹级长期记忆 (shared.md/memory.md/playbook.md/lessons.jsonl) 与自优化
│   │       ├── sync/
│   │       │   └── config-sync.service.ts# 受管区块无损同步 AGENTS.md、.codex/config.toml、.agents/mcp_config.json
│   │       ├── rooms/
│   │       │   ├── rooms.controller.ts   # /api/* REST 控制器（DTO 由全局 ValidationPipe 校验）
│   │       │   ├── rooms.service.ts      # 房间生命周期、Skills/MCP 管理、安全文件浏览
│   │       │   ├── dto/                  # class-validator 请求 DTO（room / agent / capability / task / memory）
│   │       │   ├── presets/              # 内置工作室预设（default-workspaces.preset.ts、standalone-site.preset.ts）
│   │       │   └── query-params.ts       # 整数查询参数安全解析（避免 NaN 进入 LIMIT）
│   │       ├── runtime/
│   │       │   ├── runtime.service.ts    # 运行时公共入口，连接审批、回执、协作与调度
│   │       │   ├── task-dispatcher.ts    # 按成员与工作区占用、移交及释放执行槽位
│   │       │   ├── dispatch-plan.ts      # 检查指令、成员和协作计划
│   │       │   ├── goal-thread.ts        # 验证目标所属工作区，为追问组装有限的历史摘要
│   │       │   ├── dispatch-dependencies.ts # 等待上游验收，等待阶段不占执行槽位
│   │       │   ├── dispatch-workspace.ts # 准备隔离工作树与项目环境
│   │       │   ├── task-execution.ts     # CLI 执行、会话记录、检查与收尾
│   │       │   ├── dispatch-restart.ts    # 重启排队、配置核对与中断任务续办
│   │       │   ├── engine-registry.ts     # 四种 CLI 的实例与健康探测
│   │       │   ├── task-scheduler.ts     # TaskScheduler：roomId:agentId FIFO 同步占位
│   │       │   ├── task-wait.ts          # wait_for_tasks Fork-Join 屏障实现
│   │       │   ├── fan-in-barrier.ts     # 子任务回执汇聚与主管自动唤醒
│   │       │   ├── task-status.ts        # 终态 / 活跃态集合与判定
│   │       │   ├── approval.service.ts   # ApprovalService：人工审批创建、等待与决议
│   │       │   ├── base-cli.adapter.ts   # BaseCliAdapter：无 Shell 子进程、NDJSON 行缓冲、输出滑窗上限、进程树终止
│   │       │   ├── codex.adapter.ts      # Codex CLI 适配器（继承 BaseCliAdapter）、模型缓存探测
│   │       │   ├── claude.adapter.ts     # Claude Code 流式执行、受限复查和会话续接
│   │       │   ├── factory.adapter.ts    # Factory Droid 执行与模型探测
│   │       │   ├── antigravity.adapter.ts# Antigravity CLI 适配器（继承 BaseCliAdapter）、模型探测
│   │       │   ├── worktree.service.ts   # Git Worktree 隔离、baseCommit+-z 变更检测、三方合并与快照回滚
│   │       │   ├── worktree-merge.facade.ts # 任务级合并/撤销合并（仅终态任务可合并，同步 mergedAt）
│   │       │   ├── worktree-janitor.ts   # 已合并且过保留期的 Worktree 后台保守清理
│   │       │   └── watchdog.service.ts   # 子进程心跳监控与超时死锁自动拦截
│   │       └── gateway/
│   │           ├── office.gateway.ts     # /ws/office WebSocket 实时广播网关（升级时校验 Origin）
│   │           ├── origin-policy.ts      # HTTP CORS 与 WS 共用的本机回环 Origin 白名单
│   │           └── snapshot.*.ts         # GET /api/snapshot 快照控制器与服务
│   ├── web/                              # React 19 前端工作台
│   │   └── src/
│   │       ├── App.tsx                   # 应用主壳层：选中状态、派单/群发与弹窗编排（顶栏、抽屉等拆到 components/）
│   │       ├── quickPrompts.ts           # 指令栏内置快捷指令与按成员过滤规则
│   │       ├── desktop.d.ts              # window.agentOfficeDesktop 类型声明
│   │       ├── api/client.ts             # 类型化 REST API 客户端封装
│   │       ├── store/officeStore.ts      # Zustand 全局实时状态（房间列表、员工实时状态、事件去重队列）
│   │       ├── game/                     # 楼层计算模型 (buildingModel.ts)、精灵映射与预览样板数据
│   │       ├── store/draftStore.ts       # 指令栏未发送草稿（独立于 App 状态，输入时只重渲染指令栏）
│   │       ├── hooks/                    # useOfficeConnection（WS 与快照）、usePanelCollapse（侧栏折叠）、useWorktreeActions（文件预览/Diff/合并/回滚）、
│   │       │                             # useGoalThread（目标检索、分页和实时对话）、useEventCallback（稳定回调，避免 memo 场景组件随 App 重渲染）
│   │       ├── components/               # 2.5D 大楼 (Building.tsx / BuildingStage.tsx)、9 工位场景 (StudioScene.tsx)、等轴测图元、
│   │       │                             # 顶栏 (StudioHeader.tsx)、右侧抽屉 (InspectorDrawer.tsx)、指令栏 (FloatingCommandDock.tsx)、
│   │       │                             # 审批卡片、任务时间线、Diff/文件预览弹窗、能力库等
│   │       │   └── agentWorkbench/       # 成员工作台弹窗 (AgentConfigModal.tsx，含长期记忆/SOP) 的各页签、草稿模型与记忆读写 hook│   │       └── styles/                   # 模块化 CSS 与全局设计令牌 (office.css / studioHome.css 等)
│   └── desktop/                          # Electron 45 桌面端
│       ├── scripts/                      # build-electron.mjs / prepare-bundle.mjs（esbuild minify + keepNames + linked sourcemap）/
│       │                                 # dev.mjs / generate-icon.mjs（仅在图标缺失时生成；强制重绘用 pnpm --filter @agent-office/desktop icons）
│       └── src/
│           ├── main.ts                   # Electron 主进程：内嵌后端单例复用、IPC 发送方 Origin 校验、权限默认拒绝、导航/重定向白名单
│           └── preload.ts                # 安全预加载桥：仅暴露 pickDirectory / openPath（仅限已存在目录）/ openExternal（仅 http/https）/ getMeta
└── tests/                                # 自动化回归测试套件（Node native test runner，按文件并行执行）
    ├── git-test-context.cjs              # 仅对一次性临时测试仓库注入 safe.directory，不修改全局 Git 配置
    ├── building.test.mjs                 # 楼层排序与纯函数不变性测试
    ├── workspace-refresh.test.mjs        # 前端 loadOfficeState 刷新逻辑测试
    ├── super-agent.test.mjs              # 异步拆单、Worktree 隔离、日志召回、直通会话、审批与 Watchdog 测试
    ├── memory-self-optimize.test.mjs     # 文件夹长期记忆、后置自反思沉淀、驳回反馈学习与分支合并测试
    ├── security-hardening.test.mjs       # 受管配置无损同步、同前缀防越界、并发写锁、单员工串行队列、三方合并与回滚测试
    ├── lifecycle-regressions.test.mjs    # 调度占位、审批终态、快照与合并回滚等生命周期回归测试
    ├── desktop/                          # Electron 宿主、系统提醒和 IPC
    ├── e2e/                              # Playwright、真实 Web 与服务端、临时 Git 项目
    ├── restart-queue.test.mjs            # SQLite 迁移、等待、配置核对、续办互斥
    ├── runtime-hardening.test.mjs        # CLI 参数转义与二进制解析缓存、UTF-8 分块解码、审批超时 / 停止任务、合并拒绝与多次回滚、Worktree 清理
    ├── server-hardening.test.mjs         # Origin 策略、快照缓存、DTO 校验与 whitelist、Skill/MCP 入参防注入、房间删除停任务
    └── mcp-orchestrator.test.mjs         # Orchestrator MCP：API 错误映射、非 JSON 响应、启动环境校验、wait_for_tasks 分段长轮询、stdio 端到端
```

---

## 2. 数据库与表命名约定（Table & Schema Naming Conventions）

本项目后端采用 Node.js 22 内置 `node:sqlite`（`DatabaseSync`，开启 `WAL` 日志模式），唯一数据访问入口收敛于 `apps/server/src/store/state-store.service.ts`。

### 2.1 命名铁律

1. **表名（Table Names）**：
   - 一律使用**全小写 `snake_case`**，禁止驼峰、连字符或前缀 `tbl_`。
   - **实体流水/集合表用复数名词**：如 `tasks`、`approvals`、`agent_sessions`。
   - **全局映射注册表可用语义单数 `_registry`**：如 `room_registry`。
2. **字段名（Column Names）**：
   - 一律使用**全小写 `snake_case`**。
   - 单列主键统一命名为 `id`（UUID v4 字符串）；映射注册表或复合主键明确带实体前缀（如 `room_id`、`(room_id, agent_id)`）。
   - 关联外键统一为 `<target_singular>_id`（如 `room_id`、`agent_id`、`parent_task_id`、`task_id`）。
   - 时间戳字段统一以 `_at` 结尾（如 `created_at`、`updated_at`、`heartbeat_at`、`completed_at`、`resolved_at`、`merged_at`），值统一存储 **ISO-8601 UTC 字符串**（`new Date().toISOString()`）。
3. **索引命名（Index Names）**：
   - 统一格式：`idx_<table_name>_<col1>[_<col2>]`（例如 `idx_tasks_room_created`、`idx_tasks_status`、`idx_approvals_room_status`）。
4. **ORM / DTO 映射边界**：
   - SQLite 内部的 `snake_case` 列名**严禁泄漏到 `StateStoreService` 之外**。必须通过私有 `map*Row()` 函数统一转换为 `@agent-office/shared` 中定义的 `camelCase` 接口（`null` 列统一转为 `undefined`）。
5. **平滑表结构迁移约定**：
   - 新增表必须使用 `CREATE TABLE IF NOT EXISTS` 与 `CREATE INDEX IF NOT EXISTS`。
   - 表结构变更写成 `state-store.service.ts` 里 `SCHEMA_MIGRATIONS` 末尾的一个新步骤。每一步在事务里执行，并把序号写入 `PRAGMA user_version`，所以每个数据库文件只执行一次。已发布的步骤不得修改或调换顺序。新增可选列用 `addMissingColumns()`，严禁破坏用户已有的 `agent-office.sqlite` 文件。

### 2.2 现有表字典速查

| 表名                     | 主键                             | 职责说明                                                                                              | 核心索引                                     |
| :----------------------- | :------------------------------- | :---------------------------------------------------------------------------------------------------- | :------------------------------------------- |
| `room_registry`          | `room_id` (`folder_path` UNIQUE) | 记录已注册工作区的本地绝对路径（房间详细配置存放在各目录 `.agent-office/room.json`）                  | `UNIQUE(folder_path)`                        |
| `tasks`                  | `id`                             | 任务状态、摘要、溢写日志、工作树与合并状态。`started_at` 和 `dispatch_json` 仅供服务端核对续办条件    | `idx_tasks_room_created`, `idx_tasks_status` |
| `agent_sessions`         | `(room_id, agent_id)`            | 员工短期 CLI 会话句柄（`session_id`）、最近活跃分支与摘要缓存（可随时轻装清空而不影响文件夹长期记忆） | 复合主键索引                                 |
| `approvals`              | `id`                             | `ask_user` 发起的人工审批单（问题、状态 `pending/approved/rejected/expired`、人工批注）               | `idx_approvals_room_status`                  |
| `office_workflow_runs`   | `id`                             | 按房间查询工作流历史、执行目标、审批状态与关联任务，并以原子更新防止重复派单                          | `idx_office_workflows_room`                  |
| `office_workflow_inputs` | `id`                             | 与工作流记录在同一事务写入的派发输入，供后续审批使用                                                  | 主键索引                                     |

内置工作流使用 `agent-office.sqlite`，不依赖 Mastra。工作流定义及运行记录位于 `apps/server/src/workflows/`，通过 `RuntimeService.dispatchTask` 接入任务队列。任务的 `model`、`review_of`、`rework_of` 和 `review_json` 记录执行模型、版本关系及独立验收；`status=completed` 仅表明执行成功。工作流、主管等待和合并入口均需核对最新返工版本。Factory 通过本地 Droid CLI 接入；Mastra Agent HTTP 连接已移除。

---

## 3. 后端规范与包结构规范（Backend & Package Conventions）

### 3.1 Monorepo 包边界规范

1. **`@agent-office/shared` 构建顺序**：
   - `shared` 只放纯 TypeScript 类型与纯数据常量，**严禁引入 `node:*` 或浏览器专属 API**。
   - 每次修改 `packages/shared/src/**` 后，必须先运行 `pnpm --filter @agent-office/shared build` 更新 `dist/*.d.ts`，再执行全仓 `pnpm typecheck`。
2. **`@agent-office/orchestrator-mcp` 进程隔离原则**：
   - 该包会被 `codex` / `claude` / `agy` / `droid` 作为独立子进程拉起，**严禁直接打开 `agent-office.sqlite`**（避免跨进程 SQLite 写锁竞争），所有状态读写必须通过环境变量 `AGENT_OFFICE_SERVER_URL` 调用后端 REST 接口完成。
   - 启动时必须具备 `AGENT_OFFICE_SERVER_URL`、`AGENT_OFFICE_ROOM_ID`、`AGENT_OFFICE_AGENT_ID`（缺失即 stderr 报错并以非 0 退出）；`AGENT_OFFICE_ROLE` 缺省按最小权限视为 `worker`。专员（worker）只能写自己的记忆与 SOP，主管（lead）可代写其他成员。
   - 工具内部禁止裸写 `fetch`，统一使用 `src/api.ts` 的 `api.request()` / `toToolResult()`（默认 15s 超时，网络错误、非 2xx、非 JSON 一律返回 `isError: true`）。单次 HTTP 请求须低于 Node fetch（undici）固定的 300s `headersTimeout`，长等待必须像 `waitForTasksChunked` 一样分段（每段 ≤ 240s）。
3. **`@agent-office/desktop` 打包同步原则**：
   - `apps/desktop/scripts/prepare-bundle.mjs` 使用 `esbuild` 将 `server` 与 `orchestrator-mcp` 打包为独立 CommonJS（外部化 `node:sqlite` 等内置模块，`minify` + `keepNames` + `sourcemap: 'linked'`），并复制 `apps/web/dist`。NestJS 依赖类名生成模块令牌，**严禁关闭 `keepNames`**；`class-validator` / `class-transformer` 是后端真实依赖，必须打进包内而不能外部化。新增后端或前端功能后，需执行 `pnpm --filter @agent-office/desktop bundle` 同步桌面资源包。
   - 桌面预加载桥类型 `AgentOfficeDesktopBridge` 唯一定义于 `packages/shared/src/types/desktop.ts`；`preload.ts` 只能 `import type` 引用（沙箱预加载无法 `require` 工作区包）。

### 3.2 后端安全与并发红线（强制执行）

1. **路径防越界铁律**：
   - 凡是将用户输入或相对路径拼接到工作区目录（文件列表、文件预览、Skill 读写、Worktree 合并/删除），**必须调用 `assertPathInsideRoot(rootDir, candidatePath)`**（内部执行 `realpath` + `path.relative` 校验），**严禁裸写 `targetPath.startsWith(rootDir)`**（会被 `demo` vs `demo-private` 同前缀目录或软链接绕过）。
   - 文件预览必须屏蔽 `.env` 与 `.env.*`（`.env.example` 除外），并使用 `readBoundedTextFile` 定长读取（默认上限 48 KB），严禁把超大文件整块 `readFile` 进内存。
2. **外部配置文件无损合并铁律**：
   - **严禁触碰或修改被管理项目根目录下的 `AGENTS.md`**（Agent Office 生成的团队清单统一存放于 `.agent-office/AGENTS.md`）。同步 `.codex/config.toml`、`.agents/mcp_config.json` 时严禁整文件覆盖，必须使用 `fs-safety.ts` 中的受管区块函数（`upsertManagedTomlBlock`、`mergeManagedMcpConfigJson`），并在首次写入前调用 `backupOriginalFileOnce()` 留存 `.bak` 备份。
3. **文件并发原子写铁律**：
   - 对 `room.json`、`shared.md`、`memory.md`、`playbook.md` 等共享文本做「读取—修改—写回」时，必须包裹 `withFileLock(filePath, ...)` 并使用 `atomicWriteFile()`（临时文件 + `rename`），防止多专员并发写丢数据。
4. **CLI 子进程无 Shell 调用铁律**：
   - 新增或修改 CLI Adapter 时，必须通过 `resolveSafeCliBinary()` 解析可执行文件（原生 `.exe` 一律 `shell: false`），所有模型名、会话 ID 等标识符必须通过 `sanitizeCliIdentifier()` 校验（拦截空白符、特殊字符与前导 `-` 参数注入）。
   - 流式标准输出必须维护跨 chunk 的 `lineBuf` 行缓冲，并对内存捕获字符串做滑动窗口长度限制（`MAX_CAPTURE_CHARS`）。
5. **任务编排与异常收尾铁律**：
   - `RuntimeService.dispatchTask` 必须保持按 `roomId:agentId` 串行排队、跨员工并行。
   - `executeAndFinalize` 必须维持顶层 `try / catch / finally`（`finally` 必调 `watchdog.unregister`；正常运行期间捕获到执行异常时记录 `failed` 并广播，退出时保留未完成状态交由下次启动核对）；长期记忆召回与后置沉淀必须独立 `try/catch`，不得阻塞或弄挂主任务。

---

## 4. 前端规范（Frontend Conventions）

1. **设计系统与样式隔离**：
   - 全局视觉遵循 **Minimalist Linear × 2.5D Isometric** 风格：浅灰白画布、高对比度边框与圆角卡片、30° 等轴测几何投影（统一复用 `IsometricPrimitives.tsx` 与 `Character.tsx`，禁止手写散乱 SVG 角色）。
   - 颜色、圆角、阴影优先复用 `styles/office.css` 与 `styles/studioHome.css` 中的 CSS 自定义属性（`--accent`、`--bg-panel`、`--border-subtle`、`--text-main` 等）。
2. **核心交互不变量**：
   - 使用 Tailwind CSS 4 与现有样式变量，主题映射在 `styles/theme.css`。通用控件复用 `components/ui` 的 shadcn/ui 与 Radix 组件，图标使用 Lucide。保留原有表单与 SVG 默认样式。
   - **目标对话**按工作区分组，使用 `goalId` 关联用户追问，`parentTaskId` 保留给协作流程。`newGoal` 和追问不复用成员的普通 CLI 会话。新目标、各目标和普通成员对话分别保存内存草稿。只读预览仅使用演示数据。
   - **工作台和 2D 办公室**共用选中成员与草稿。点击侧栏成员进入工作台，点击工位名牌切换沟通对象。点击人物仅播放抽鞭反馈，双击不切换对象或打开详情。
   - **常驻终端**由服务端按工作区与成员持有，`/ws/terminal` 只绑定一个成员。界面卸载只分离连接，恢复时不自动启动新进程。终端独立于 `RuntimeService` 的派单、复查和会话记录。桌面终端凭证仅通过受信任的主窗口 IPC 获取，不可写入自动派单环境或项目配置。打包时同时保留 NestJS 的 WebSocket 模块、独立终端宿主和 node-pty 原生文件。
   - **大楼总览视图**：底部输入框固定面向全楼所有工作区主管群发（调用 `POST /api/rooms/broadcast`）。
   - **预览模式（`preview === true`）**：仅展示内置演示数据（`PREVIEW_ROOMS`），所有会触发后端写操作或启动 CLI 的按钮必须禁用或拦截。
3. **API、状态与无障碍规范**：
   - 所有后端 HTTP 调用必须在 `apps/web/src/api/client.ts` 中声明类型化方法，禁止在业务组件内散写 `fetch('/api/...')`。
   - WebSocket 在断线重连成功（`socket.onopen` 且非首次连接）时，必须主动重新拉取房间列表并递增 `taskRevision` 同步断线期间变更的任务与审批状态。
   - 模态框统一采用原生 HTML `<dialog>` + `showModal()`，支持 `Escape` 键与遮罩层点击关闭（Light Dismiss），并为纯图标按钮提供准确的中文 `aria-label`。

---

## 5. 代码注释规范（Code Commenting Guidelines）

1. **必须编写 JSDoc（`/** ... */`）的位置**：
   - `@agent-office/shared` 中所有导出的接口（`interface`）、类型别名与关键可选字段（注明单位、默认值或路径格式约定）。
   - 后端每个 `@Injectable()` 服务类的类头注释（说明该服务的职责边界、持久化位置及并发假设）与核心公共方法。
   - `fs-safety.ts`、`worktree.service.ts`、各 CLI Adapter 中的**安全边界与协议兼容逻辑**（例如：为何禁止 `startsWith`、为何过滤 `collab_tool_call` 心跳帧、为何在 Windows 下对 `worktreesRoot` 做 `realpath` 展开 8.3 短路径）。
2. **注释质量红线**：
   - **写“为什么（Why）”与“不变量（Invariants）”，不复读“代码字面做了什么（What）”**。
   - 修改函数行为、参数或文件路径约定时，**必须同步更新上方注释**，过期的错误注释比没有注释更有害。
   - 严禁在仓库中提交大段被注释掉的废弃 JSX 或旧逻辑代码（历史代码直接交由 Git 追溯）。

---

## 6. 新业务模块开发 Checklist（New Feature / Module Checklist）

新增一个跨端业务能力或领域模块时，请按以下顺序逐项核对：

- [ ] **Step 1 · 定义共享契约（`@agent-office/shared`）**
  - 在 `packages/shared/src/types/` 下新增或扩展请求/响应接口与事件类型，补齐字段 JSDoc。
  - 执行 `pnpm --filter @agent-office/shared build` 生成最新类型声明。
- [ ] **Step 2 · 评估持久化位置与安全边界（`apps/server`）**
  - 判断数据归属：**随项目迁移的配置/知识**存入 `<workspace>/.agent-office/`（加 `withFileLock` + `atomicWriteFile`）；**纯运行态队列/短期会话句柄**存入 `StateStoreService` SQLite（遵循 `snake_case` 表/列命名与幂等迁移）。
  - 凡涉及文件路径入参，接入 `assertPathInsideRoot()`；凡涉及子进程参数，接入 `sanitizeCliIdentifier()`。
- [ ] **Step 3 · 实现后端服务与控制器接口（`apps/server`）**
  - 在对应领域 Service 实现核心逻辑（若新建 Service，注册至 `app.module.ts`；在被测试直接 `new` 构造的服务中对新增依赖使用 `@Optional()` 提供默认实例以保持测试兼容）。
  - 在 `RoomsController`（或新 Controller）暴露 REST 路由，补齐空值、枚举、数值范围（`Number.isFinite`）与 `roomId` 归属校验。
- [ ] **Step 4 · 评估是否暴露给 Agent 自调用（`@agent-office/orchestrator-mcp`）**
  - 若主管或专员需要在执行任务期间主动调用该能力，在 `packages/orchestrator-mcp/src/index.ts` 注册 `server.tool(...)`（使用 `zod` 定义清晰的参数描述并为字符串加 `.min(1)` / `.max(...)`，通过 `api.request<共享类型>()` + `toToolResult()` 调用后端 API）。
  - 同步把工具名加入 `apps/server/src/common/orchestrator-constants.ts` 的 `ORCHESTRATOR_AUTO_APPROVED_TOOLS`（如需免审），并在 `tests/mcp-orchestrator.test.mjs` 补充用例。
- [ ] **Step 5 · 接入前端客户端与界面（`apps/web`）**
  - 在 `apps/web/src/api/client.ts` 增加类型化调用函数。
  - 接入对应组件并验证 `preview` 只读模式隔离、窄屏（`<= 1100px`）抽屉自适应、键盘可访问性与中文提示文案。
- [ ] **Step 6 · 评估桌面端桥接与资源同步（`apps/desktop`）**
  - 如需操作系统原生能力（如文件对话框、打开外部应用），先扩展 `packages/shared/src/types/desktop.ts` 中的 `AgentOfficeDesktopBridge`，再在 `preload.ts` 与 `apps/desktop/src/main.ts` 成对实现 IPC 通道（`apps/web/src/desktop.d.ts` 自动复用共享类型），确保在 `sandbox: true` 下正常工作。
  - 每个 `ipcMain.handle` 必须先调用 `isTrustedSender(event)`（校验 `senderFrame` Origin 等于应用 Origin），并严格校验入参（例如 `openPath` 只接受已存在目录，`openExternal` 只接受 http/https）。新增浏览器权限需求时在 `registerSecurityPolicies()` 中按 Origin 显式放行，其余默认拒绝。
- [ ] **Step 7 · 自动化测试、全仓构建与桌面端同步验收**
  - 在 `tests/` 下新建 `<topic>.test.mjs` 补充集成测试用例（覆盖正常路径与异常/越界/并发边界）。根脚本使用 `tests/*.test.mjs` 通配，**新文件自动纳入，无需修改 `package.json`**。
  - 测试文件之间并行执行（Node 默认 `--test-concurrency`），每个用例必须使用独立的 `mkdtemp` 临时目录与随机端口（`listen(0)`），不得依赖固定端口或共享全局状态。
  - 依次执行并通过：
    1. `pnpm typecheck`（先构建 shared，再对全仓 5 包做零错误类型检查）
    2. `pnpm lint`（ESLint 零 error；warning 视为待清理技术债）
    3. `pnpm test`（`build:test` 仅构建 shared / server / orchestrator-mcp，再并行运行全部 `.test.mjs`；产物已是最新时可直接 `pnpm test:only`）
    4. 如涉及桌面端或前后端运行产物变更，执行 `pnpm --filter @agent-office/desktop bundle` 同步桌面资源包。
  - 提交前可用 `pnpm exec prettier --check <改动文件>` 检查格式；`pnpm format` / `pnpm format:check` 作用于整仓，存量代码尚未统一格式化，请勿整仓重排造成无关 diff。CI（`.github/workflows/ci.yml`）会在 ubuntu 与 windows 上依次执行 `typecheck` → `lint` → `test`。

---

## 7. 文档索引（Documentation Index）

| 文档 / 关键入口文件                                                                          | 适用场景与内容说明                                                                                |
| :------------------------------------------------------------------------------------------- | :------------------------------------------------------------------------------------------------ |
| [README.md](./README.md)                                                                     | 下载入口、首个任务、界面截图与 [使用手册](./docs/guide.md)                                        |
| [agent.md](./agent.md)                                                                       | 工程研发规范总纲（目录拓扑、表命名约定、前后端与安全红线、注释规范、新模块 Checklist）            |
| [docs/design/README.md](./docs/design/README.md)                                             | 早期办公楼视觉设定、`team-atlas.webp` 13 角色精灵图集排列顺序说明                                 |
| [packages/shared/src/types/workspace.ts](./packages/shared/src/types/workspace.ts)           | 房间配置 `RoomConfig`、员工画像 `AgentProfile`、记忆快照与 Worktree Diff/Merge 核心数据结构       |
| [packages/shared/src/types/runtime.ts](./packages/shared/src/types/runtime.ts)               | 任务记录 `TaskRecord`、审批单 `ApprovalRequest` 与各 CLI 运行时适配器统一接口 `CliRuntimeAdapter` |
| [packages/orchestrator-mcp/src/index.ts](./packages/orchestrator-mcp/src/index.ts)           | 注入给主管与专员的 13 个内置 MCP 工具定义与参数协议（HTTP 封装见 `src/api.ts`）                   |
| [apps/server/src/common/fs-safety.ts](./apps/server/src/common/fs-safety.ts)                 | 目录防越界、文件互斥锁、原子写入、受管区块无损合并与 CLI 参数安全校验工具集                       |
| [apps/server/src/memory/memory.service.ts](./apps/server/src/memory/memory.service.ts)       | `.agent-office/memory/shared.md` 与 `agents/<id>/` 长期记忆读写、压缩与后置自反思沉淀实现         |
| [apps/server/src/runtime/runtime.service.ts](./apps/server/src/runtime/runtime.service.ts)   | 运行时公共入口，调度、执行和重启处理分别由独立模块负责                                            |
| [apps/server/src/runtime/worktree.service.ts](./apps/server/src/runtime/worktree.service.ts) | Git Worktree 分支分配、`baseCommit + -z` 变更扫描、`git merge-file` 三方合并与快照回滚实现        |
| [apps/desktop/src/main.ts](./apps/desktop/src/main.ts)                                       | Electron 桌面端内嵌服务拉起、沙箱窗口配置、导航安全白名单与系统级 IPC 实现                        |
| [tests/security-hardening.test.mjs](./tests/security-hardening.test.mjs)                     | 安全边界、并发锁、单员工串行队列、受管配置同步与合并回滚的端到端验收参考示例                      |

## Lifecycle modules (2026-11-29)

TaskScheduler reserves same-agent execution synchronously; ApprovalService owns approvals. SnapshotController/SnapshotService publish durable state through /api/snapshot. useOfficeConnection owns reconnection and snapshot refresh. Add independent cases to tests/lifecycle-regressions.test.mjs for lifecycle changes. Do not restore merge backups over files changed after a merge.
