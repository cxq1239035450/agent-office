# Agent Office 使用手册

[中文首页](../README.md) · [English](../README.en.md) · [开发与测试](development.md) · [版本与下载](https://github.com/cxq1239035450/agent-office/releases)

每位成员可使用 Codex CLI（`codex`）、Claude Code（`claude`）、Antigravity CLI（`agy`）或 Factory CLI（`droid`，引擎 ID 为 `factory`）。Web 和 Electron 共用 NestJS 调度服务。

每个本地项目文件夹对应一层办公区，配有一位主管和多位专员。不同成员可以使用自己的模型配置、技能、长期记忆和工作准则。

---

## 核心特性

### 成员常驻终端与局域网手机遥控

- **成员级常驻 PTY 终端**：在「工作台」成员页签可一键切换「对话」与「终端」，支持启动该成员配置的 **AI CLI（Codex / Claude Code / Antigravity / Factory）** 或 **系统 Shell（PowerShell / Zsh / Bash）**。终端作为独立子进程托管于后端，切换工作区或刷新页面自动重连并恢复当前屏幕，不干扰自动派单队列。
- **局域网手机扫码遥控终端与智能体**：
  - 点击顶栏 **「手机连接」**（或使用 `pnpm dev:lan` / `AGENT_OFFICE_LAN=1` 启动），即可开启受控局域网网关（默认端口 `3100`，主服务仍严格绑定 `127.0.0.1`）。
  - 系统自动优先识别物理 Wi-Fi / 有线网卡并兼容 Tailscale 虚拟组网（自动降权 WSL / Hyper-V / VMware 等虚拟网卡），支持 **手机相机扫码免输配对** 或 **6 位动态配对码**（带防爆破限流与自动轮换），随时可在电脑端查看或一键断开已配对手机。
  - 手机接入后自动进入 **掌上遥控台**：集中支持跨工作区/全楼群发派单、实时处理 `ask_user` 人工审批、查看隔离分支 Diff 与合并，以及针对移动端优化的 **触控虚拟按键栏**（`CTRL` 锁定、`ESC`、`TAB`、`⇧TAB`、方向键、`^C/^D/^L`）与 **中文/语音缓冲输入行**。

### 内置工作流

工作室的「工作流」入口可以把目标交给主管或指定专员。勾选人工确认后，任务停在审批步骤，刷新页面或重启服务后可从同一条记录继续或拒绝。主管也可以通过 `start_workflow` 提交专员任务，通过 `check_workflow_status` 查看进度。普通并行拆单仍可使用 `delegate_task` 和 `wait_for_tasks`。

工作流使用内置执行器，工作流自身的确认步骤和执行记录存储在 `agent-office.sqlite` 中。运行中的 CLI 通过 `ask_user` 发起的临时审批会在服务重启后关闭。

### 通知与中断任务

在左栏打开 **待我处理**。这里集中显示各工作区的待审批、失败、超时、中断和需要人工处理的复查。失败和复查可以标为已读，待审批要作出决定，中断任务可继续或结束。

- **通知设置** 可按类型关闭提示，或设置本地免打扰时段。开始时间包含在内，结束时间不包含在内，起止相同表示不限制时段。免打扰期间待处理计数照常更新。
- 窗口处于后台时，新事件可触发系统通知。点击会打开对应任务或审批，通知只包含事件类型。Web 版需要浏览器授权，桌面版需要系统允许通知。Windows 使用任务栏角标，部分桌面环境仅显示应用内计数。
- 启动时仅同步待处理计数，不重复弹出历史通知。完全退出应用后，本地服务也会退出。
- 重启后，尚未执行、派单设置可验证的任务按原顺序排队。旧版缺少执行设置的记录、已开工任务和权限变化的记录会暂停。更改过模型或目录时，需要核对并还原原配置，或明确重新派单。
- **继续执行** 会使用保存的 CLI 会话 ID 和已验证的原工作树。缺少会话 ID 时，会将原指令带入新会话。服务无法让已经退出的进程回到中断前那一刻，请先核对已写入的文件和外部操作。失效的审批必须重新申请。
- 流水线按已验收的阶段核对版本。由系统编排的其他协作可能需要新建一轮，已执行的步骤有可能再次运行。中断的复查、返工和协作步骤从原任务处理。
- **结束任务** 将中断记录标记为已取消，依赖它的任务也会停止等待。此操作不会撤销已写入的文件。未发送的草稿和常驻终端进程不属于任务队列。

### 找回工作与核对交付

左栏「最近任务」按用户目标归组，点击可切回对应的工作区、成员和对话。成员正在执行时，可以输入下一条指令并按 Enter 加入队列，Shift+Enter 换行。右侧任务面板默认收起，可通过「任务动态」展开。员工反馈、工作流和文件日志在「更多工具」中。

点击对话下方的「交付摘要」，可以核对每项分工、实际变更文件、专员自述、自动检查和独立复查。摘要会随任务进展更新，可复制或跳转到对应任务。已回执的任务也可能执行失败。详见[工作台设计与验收说明](design/workbench.md)。

### 选择协作方式

在主管输入框下方点击 **自动模式**，可以直接切换方式，或打开菜单底部的 **协作设置** 指定成员、顺序和时间上限。切换模式保留草稿，只影响之后提交的任务。工作台和 2D 办公室共享同一位成员的草稿。直发给专员和向大楼群发仍使用各自的入口。

| 模式       | 适用情形               | 执行方式                                                                           |
| ---------- | ---------------------- | ---------------------------------------------------------------------------------- |
| 自动模式   | 不确定怎么分工         | 根据任务措辞、成员职责、负载和近期结果预测分工。可限制为一人自动选人。             |
| 独立执行   | 指定成员解决一个问题   | 默认主管，可改选一位专员，不再派单。                                               |
| 主管派发   | 交由主管规划           | 沿用主管与 MCP 工具的分工、等待和汇总流程。                                        |
| 蜂巢协作   | 可以分开处理的工作     | 多位专员分工后由主管汇总。可用分号或换行列出子任务。                               |
| 流水线     | 上一步的结果决定下一步 | 用拖动或上下箭头排序。打开「步骤设置」填写每步要求、条件和交接确认。中断后可继续。 |
| 圆桌会议   | 比较观点、梳理分歧     | 只读讨论 1–3 轮。可在轮次间补充意见，最后汇总。                                    |
| 方案竞争   | 独立提案并择优         | 默认只读提案，也可使用独立 Git 工作树实现。支持人工选择，保留候选，不自动合并。    |
| 自组织协作 | 让成员主动认领任务     | 每项工作确定一位负责人，可发起一轮同伴协助。展开任务看板查看归属与进度。           |

例如输入「先确认邀请接口的有效期，再设计前端邀请页面」，自动模式会预览执行顺序。预览沿用本地规则，无需额外调用模型。提交时服务端会按当前成员和队列重新判断，实际选择记录在原任务里。

- 选择和协作设置按设备及工作区保存。桌面版重启后可恢复，手机与桌面独立。未发送的草稿仅保存在内存中，刷新页面会清空。
- 固定团队模式需要 2–8 位专员。自动组队默认最多 4 人。实际并发受 `AGENT_OFFICE_MAX_PARALLEL_WORKERS` 限制，默认每个工作区 4 人。没有 Git 提交时，写入任务可能回退到主目录串行执行。独立实现竞争必须有隔离工作树。
- 流水线交接的是上游报告、依赖和可用的工作树信息，各步骤的修改不会自动合并。失败默认停止，可配置一次无改动失败重试。已拒绝的审批、取消和复查结果不会触发自动重试。
- 回执计数包含认领、发言和协助等独立调用，也包含失败结果。看板只统计工作项。例如 3 份认领、3 项工作、1 次协助会产生 7 份回执和 4 项看板记录。合并仍需通过复查并由用户确认。

### 使用 Claude Code

1. 在运行后端的同一台机器安装[官方 Claude Code CLI](https://code.claude.com/docs/en/overview)，启动 `claude` 并登录。用 `claude --version` 和 `claude auth status` 检查本地状态。底栏诊断只读取本机版本、参数和登录状态，不消耗推理额度。
2. 新建工作区或打开成员设置，选择 **Claude Code**。保留模型为空可沿用本机 CLI 默认值，也可用 `sonnet`、`opus`、`haiku` 或输入具体模型 ID。实际模型和可用思考档位取决于 CLI 和账号。别名与同系列完整型号不会互相充当独立复查模型。
3. 如果桌面应用找不到命令，将 `AGENT_OFFICE_CLAUDE_BIN` 设为原生可执行文件的绝对路径，完全退出并重新启动。Windows 使用 `claude.exe`。如果诊断提示缺少参数，更新到支持 `--restricted`、`--strict-mcp-config` 和 `stream-json` 的版本。
4. 主管可使用工作区协作工具。专员遵循工作区授权，严格询问模式下 CLI 可能拒绝写入。复查使用独立的只读会话，只开放 `Read`、`Glob`、`Grep`。详见 [CLI 参数](https://code.claude.com/docs/en/cli-reference) 和 [非交互执行](https://code.claude.com/docs/en/headless)。
5. 「已检测」表示 CLI 通过本机检查。若上游返回 HTTP 429，请查看服务商的速率和额度限制，等待 CLI 重试，避免反复提交同一任务。

### 为专员准备开发环境

在「文件与日志 → 工作区设置」打开「自动准备开发环境并检查代码」。仅为信任的仓库开启，安装钩子和工作树内的项目脚本会在本机执行。开关默认关闭，复制工作室配置到另一台机器不会自动授权。切换前请等待当前任务和复查结束。

- 专员使用隔离 Git 工作树。准备阶段显示基线提交，主目录未提交的修改不会自动带入。按唯一的锁文件选择 pnpm、npm 或 Yarn 冻结安装，优先使用包管理器缓存。项目可在自己的 `package.json` 里用 `agentOffice.setup` 追加安装后的准备步骤，例如先构建共享包：`"agentOffice": { "setup": [["--filter", "@acme/shared", "run", "build"]] }`。每一项是传给该包管理器的一组参数，不经过命令行解释器。环境准备失败时保留工作树，不启动模型。
- 有业务改动且具备独立复查条件时，系统在同一工作树依次运行已定义的 lint、typecheck、test 和 build。未定义的脚本标为跳过，全部缺失时阻止验收。默认的 `run test` 不适合时，用 `agentOffice.test` 写出要运行的测试命令，例如 `[["--filter", "@acme/server", "run", "test"], ["--filter", "@acme/web", "run", "test"]]`，它们会按顺序代替 `run test`。配置写错时不执行任何命令，并在检查结果里提示。
- 新建工作树只包含 Git 跟踪的文件。需要把 `.env.local` 这类本地文件一并带入时，在项目根目录放一个 `.worktreeinclude`，写法与 `.gitignore` 相同。只带入同时被 Git 忽略的文件，所以它们不会出现在待审阅的改动里。最多 200 个文件、共 20 MB，不带入符号链接和 `.agent-office/`。带入结果记在任务日志里。
- 在任务详情查看进度、耗时、退出码和检查结果，可以停止验证并重新复查。每条初始化命令限时 5 分钟，验证命令限时 15 分钟。环境错误不会触发代码返工。首轮明确失败可退回原专员一次，验证通过后仍需不同模型独立复查。
- 脚本改变候选文件时停止验收。新启用检查的工作室需要对旧版通过记录重新复查后才能合并。无改动的咨询任务不自动触发全套检查。

### 独立站维护、翻译与复查

1. 项目需要有 Git 提交。为维护、翻译人员分别选择明确的模型，另设一名名称或职位含「独立复查」「验收」或「QA」的专员。复查员必须与执行者是不同员工、不同模型。换 CLI、切换推理档位或使用不明确的模型别名不算独立。
2. 从「工作流」选择「独立站维护」或「多语种翻译」，填写目标，核对执行人和验收要求。勾选的人工确认发生在派单前。直接派给专员的 Git 工作树改动也会进入相同复查流程。
3. 在任务详情查看执行状态、复查结论、版本、问题和依据。系统自动检查补丁及常见语言目录中的 JSON 词典。页面、术语和询价流程等由复查员按清单核查；未实测的项目不能当成测试通过。
4. 首轮自动复查发现授权范围内的明确缺陷时，系统把问题和验证依据直接交给原专员，在同一工作树修复一次。版本变化后由独立复查员逐项复测。任务列表可筛选「需处理」。
5. 通过后由用户查看 Diff 并合并。服务端检查复查员工、模型、版本和主目录受影响文件；内容变化或回滚后须重新复查。旧任务未记录执行模型时，需要重新派单。

| 复查情况                                           | 后续处理                                                                               |
| -------------------------------------------------- | -------------------------------------------------------------------------------------- |
| 首轮明确缺陷                                       | 原执行人直接修复，主管等待最终结果，无需重复派单。                                     |
| 需求不明确、跨岗位或超出授权、缺少验证条件         | 复查员报告 `blocked` 并列出待决定的问题。检查环境或基线异常也会停止自动处理。          |
| 返工没有产生新版本、撤销了全部改动、再次复查未通过 | 停止自动重试。仍在等回执的主管协调处理，直派任务或主管已结束后的手动复查由发起人处理。 |
| 服务重启中断、用户撤销合并                         | 核对工作树后再手动复查，不自动重放写操作。                                             |

「复查受阻」提示模型问题时，可从任务详情进入成员设置。缺少复查模型时，配置后对当前改动重新复查即可。缺少原执行模型时，须指定模型并重新执行，避免把新配置当作旧版本的执行记录。

点击底部 CLI 状态可查看检测结果、最近任务和重新检测。检测到可执行文件后，仍需确认相应 CLI 已登录。

**Factory CLI 接入**：在运行 Office 后端的同一台电脑上安装官方 Droid CLI，并先完成 Factory 登录或在启动后端的环境中设置 FACTORY_API_KEY。执行 droid --version 和 droid exec --help 检查安装；GUI 程序本身不等于 CLI 已安装。

打开工作室成员配置，选择 **Factory CLI**，选择发现的模型或输入模型 ID。也可留空使用 CLI 默认值。后端使用 droid exec --output-format stream-json --auto medium 调用，支持实时日志、会话续接、停止任务和 Git worktree 隔离。不会使用 --skip-permissions-unsafe。

若 droid 未加入 PATH，在启动后端的 PowerShell 中设置原生可执行文件的完整路径：

```powershell
$env:AGENT_OFFICE_FACTORY_BIN = 'C:\Users\你的用户名\.local\bin\droid.exe'
pnpm dev
```

Factory 的项目 MCP 配置同步到 .factory/mcp.json，保留用户已有配置。主管通过内置 Orchestrator MCP 派单，运行时传递当前成员身份。权限不足或凭据无效时任务会失败并显示错误，不会绕过限制。

**旧配置迁移**：加载工作室时，原 Mastra 成员改为 Factory；保留成员、记忆和历史任务，清除不兼容的 Agent ID / 会话。原 room.json 备份为 room.json.before-factory.json。请在成员配置里选择 Factory 模型。AGENT_OFFICE_MASTRA_URL / TOKEN / AGENT_ID 已不再用于执行连接。

官方使用说明：https://docs.factory.com/droid-exec/overview

### 成员对话和常驻终端

在「工作台」左栏选择成员。标题栏中的「对话」继续使用原有任务队列，主管自动拆解派单，专员执行直通任务，审批、复查和任务记录保持原流程。

点击「终端」启动该成员配置的交互式 CLI。也可以先点旁边的箭头，选择「系统 Shell」打开 Windows PowerShell 或本机 Shell。终端以当前系统用户的权限在工作区目录下运行，允许直接输入本机命令。手动操作和自动任务共用项目文件，请避免同时修改同一份文件。

- 每个工作区的每位成员各有一个按需创建的 PTY。已有终端时优先重新连接，切换终端类型需先关闭当前终端。修改成员配置不会重启现有进程，新开终端使用新配置。
- 切回对话保留草稿。切换成员、切换场景和刷新界面时，后台进程继续运行。回到原成员并打开终端即可恢复屏幕和最近最多 500 行滚动记录。终端缓冲只保存在内存里，输入和输出不会写入任务或替换自动派单会话。
- 「中断」发送 Ctrl+C，「关闭终端」停止该成员的终端进程。移除成员或工作区也会关闭对应终端。多个窗口手动连接同一终端时，最新连接接管输入。
- Windows 桌面版有终端运行时，关闭窗口会收起到系统托盘。单击托盘图标或再次启动应用可恢复窗口。选择托盘菜单的「完全退出」、停止后台服务或重启电脑会结束终端。开发模式下单独启动的服务自行管理终端生命周期。
- 原生依赖 `node-pty` 随桌面资源包部署。请在目标系统运行 `pnpm install` 和 `pnpm --filter @agent-office/desktop bundle`，没有预编译文件的平台需安装 node-gyp 所需的构建工具。

### 办公区与任务执行

- **工作台与 2D 办公室**
  - 默认打开「工作台」。左侧可以搜索目标、成员和工作区，中间显示当前成员的近期任务与回复，右侧可以查看任务、反馈、工作流和文件日志。点击常用指令会填入草稿，确认后再发送。
  - 顶部可切换「工作台」「2D 办公室」「大楼总览」。工作台和办公室共用对话对象和草稿，进入或离开大楼群发前会提示处理未发送的内容。
  - **新目标与追问**
    - 先选工作区，点「新目标」。首次发送后，侧栏会用这条指令命名目标。可以发给主管、点名专员，或选择全员协作。
    - 点击左侧目标或回复下的「追问」打开目标对话。每次追问都可以切换收件人。输入 `@成员名 指令` 只改变这一条的收件人。按 ↑ 可依次调出这个目标下发给不同成员的指令。
    - 每个工作区默认显示最近 5 个目标。「更多目标」展开已读取的记录，「加载更早的目标」从本地数据库继续读取。搜索会查找原始指令、追问、成员名和工作区名。在目标内使用标题栏的搜索可查找已加载的回复内容。
    - 点击「全部对话」回到成员视图。各个目标、空白目标和成员对话的草稿分别保存在当前窗口内，关闭或重启应用后会清空。目标和已发送的对话保存在本地数据库。
    - 新目标和追问都使用独立的 CLI 上下文。追问附带原始目标和此前最多 3 轮指令及结果摘要。工作区配置与成员记忆仍然生效。此前未合并的代码可能仍在独立工作树中，需要先核对差异。
  - **工作台对话**
    - 标题栏显示成员的实时状态和排队任务数。每条对话显示用时，执行中的对话列出最近几步操作，已完成的对话显示复查或合并状态。
    - 每条对话下方可以复制回复、展开或收起完整回复、把指令重新填回输入框、查看隔离分支改动、停止任务或取消排队。最新一条已完成的对话默认显示完整回复。
    - 成员等待确认时，审批问题、剩余时间、批注和「批准 / 驳回」直接显示在提出问题的那条对话里，右侧「任务动态」中的审批卡片保持不变。
    - 默认显示最近 12 条对话。点击顶部的「加载更早的对话」读取该成员保存的历史记录（最多 100 条），阅读位置保持不变。
    - 点击标题栏的搜索按钮，按指令或回复内容搜索，并可筛选「进行中」「需处理」「隔离分支」。「需处理」包含失败、超时、待审批和复查未通过的对话。
    - 向上翻阅时出现「回到最新」按钮；此时最新一条对话有变化，按钮会改为「有新动态」。
    - 输入框为空时按 ↑ 调出之前发给当前成员的指令，按 ↓ 返回；修改调出的内容后，方向键恢复为移动光标。
  - **2D 办公室**里鼠标会变成鞭子。单击或连续点击工位人物只播放抽击动画，单击铭牌切换对话对象。右键人物（触屏长按，键盘 Shift+F10）打开操作菜单，可选择和 TA 对话、配置与记忆、查看反馈、抽一鞭。点击空桌添加专员。连线显示实际派单、送审和退回修复的方向。直通对话不显示主管派单连线。
  - **任务动态 → 成员进度**按角色显示目标、当前步骤、后续排队数和最近结果。单击成员行或任务标题打开详情，核对复查问题、验证依据和处理人。完整调度指令和复查原文可展开查看。
  - **员工反馈**优先展示正在执行或待审批的任务。展开「后续排队」查看执行顺序，「全文与过程」可查看历史回复和操作记录。
  - **大楼总览视图**：多层立体剖面办公楼，实时展示各楼层成员状态；在总览视图发送目标将自动**向所有楼层主管并行广播**。
- **三 CLI 引擎与员工级模型精准指定**
  - 动态探测本机 `codex`（读取 `~/.codex/models_cache.json` 与 `config.toml`，支持 `CODEX_HOME`）与 `agy`（解析 `agy models`）可用模型列表，支持为每位员工单独指定引擎（Codex CLI / Claude Code / Antigravity CLI / Factory CLI）及具体模型（如 `gpt-6.2-astra`、`gpt-6.1-terra`、`gemini-4-carbon-high` 等），并以 `shell: false` 无 Shell 方式安全调用。
  - 优先使用本机的 `AGENT_OFFICE_CODEX_BIN`、`AGENT_OFFICE_AGY_BIN`、`AGENT_OFFICE_FACTORY_BIN`、`AGENT_OFFICE_CLAUDE_BIN` 覆盖路径。否则探测 PATH 和常用安装目录。Windows 优先直接启动原生程序，避免在成员工作目录下搜索可执行文件。
  - **Codex MCP 启动注入**：每次启动 Codex 时通过 `-c mcp_servers.agent-office-orchestrator.*` 参数直接注入 MCP 的 `command`、`args`、`env`（房间、员工、角色、任务 ID）与免审工具列表，不依赖项目内 `.codex/config.toml` 是否已被 Codex 加载。
- **按成员设置模型和思考程度**
  - 右键点击办公区成员，选择「配置与记忆」，在「基础与模型」中选择执行引擎、模型和思考程度后保存。创建工作区和添加专员时也能设置。切换引擎或模型会重置思考程度，未指定时沿用 CLI 或模型的默认设置。
  - Codex 读取本地模型缓存并用 `-c model_reasoning_effort` 指定档位。Antigravity 与 Claude Code 用 `--effort`，Factory 使用 `--reasoning-effort`。自定义模型的可用档位由 CLI 确认。
  - 保存后对后续派单、续接和复查生效，不会改写本机全局配置。独立复查仍要求不同模型，仅调整思考程度不满足要求。
- **主管与专员通过内置 Orchestrator MCP 的 13 个工具协作**
  - 自动注入 `@agent-office/orchestrator-mcp`，主管通过 `delegate_task` 携带授权边界（`Mandate`）非阻塞并行派单；通过 `check_task_status` 与 `recall_task_log`（**Inline & Spill** 流式日志溢写与按行召回）轻量验收；遇到高风险操作调用 `ask_user` 弹出人工审批卡片（自动暂停 Watchdog 超时计时）。
  - **Fork-Join 汇聚屏障**：主管连续派单后调用一次 `wait_for_tasks(taskIds)` 挂起等待（零轮询、暂停自身 Watchdog，默认最长 900 秒、上限 1800 秒），每位专员完成时推送 `done/total` 进度，全部到达终态后一次性返回所有专员的交付报告（没有报告时返回 Inline 摘要）。传 `returnWhen: "any"` 时任一任务完成即返回，结果里的 `pendingTaskIds` 是仍需等待的任务。若主管未等待就提前结束本轮，服务端会登记 Fan-In 计数闩，待全部专员完成后自动携带汇总回执唤醒主管。
  - **任务依赖**：`delegate_task` 可传 `dependsOn: [taskId]`（最多 20 个）。任务先以排队状态登记，上游全部完成并通过复查后自动开始，并在提示词中附上上游的交付报告；任一上游失败或复查未通过时，本任务不会启动并标记失败，由主管决定是否重新派单。
  - **团队简报与交付报告**：派给专员的任务会附带用户原始目标、同批其他专员的任务与进度、上游交付结果，不再混入该专员上一次无关任务的摘要。专员按「结论 / 改动 / 验证 / 遗留问题」格式在最后输出 `[交付报告]`，服务端解析后保存（最长 3000 字），`wait_for_tasks` 和 `check_task_status` 直接返回这份报告。
  - **排队提示与并发上限**：专员正忙时，`delegate_task` 返回 `queueNotice`，说明前面还有几项任务，方便主管改派给空闲专员。每个工作室同时执行的专员派单默认最多 4 个（`AGENT_OFFICE_MAX_PARALLEL_WORKERS`），超出的任务按到达顺序排队；复查和返工不占名额。
  - **人工审批超时**：`ask_user` 默认等待 10 分钟，可用 `timeoutSeconds` 设为 30–1800 秒，审批卡片显示剩余时间。超时后审批记为 `expired`（不等于驳回，也不写入「避坑铁律」），专员会跳过需要确认的操作，并在交付报告的遗留问题中列出。
- **文件夹级长期记忆与执行流程自优化**
  - 长期记忆以纯 UTF-8 Markdown 直接存储在被管理项目的 `.agent-office/` 目录下（公共记忆 `memory/shared.md` + 每位员工专属目录 `agents/<agentId>/{memory.md,playbook.md,lessons.jsonl}`）。
  - **四步自进化飞轮**：任务前自动按预算注入长期记忆与挂载的 `SKILL.md` 路径 → 执行中通过 MCP 工具 `record_memory` / `evolve_playbook` 主动沉淀架构事实与改进 SOP → 任务后自动提取尾块标记并将报错/审批驳回原因归档为「避坑铁律」→ 超出容量阈值时自动压缩去重，完整流水保留于 `lessons.jsonl`。
- **Git Worktree 并发隔离、三方合并与一键回滚**
  - 专员在 Git 仓库内执行修改时自动分配独立 `.agent-office/worktrees/<agent>-<task>` 分支，基于 `baseCommit + -z` 精确识别已提交（committed）、未跟踪及中文路径变更。
  - 右侧任务面板支持 **「查看 Diff」** 与 **「合并到主目录」**。若三方合并会引入未复查的内容，需先同步主目录改动再复查。合并前自动备份，支持 **「撤销合并」**。
- **无损受管配置同步与多重安全边界**
  - 绝不触碰或污染被管理项目根目录原有的 `AGENTS.md`（团队清单仅保存在 `.agent-office/AGENTS.md`），并使用受管区块（`# BEGIN:agent-office-mcp` 及 `_agentOfficeManaged` JSON 合并）增量更新 `.codex/config.toml` 与 `.agents/mcp_config.json`。
  - 内置 `realpath + path.relative` 防目录越界、文件并发原子写锁（`withFileLock` + `atomicWriteFile`）、单员工任务串行队列、Watchdog 无心跳死锁拦截、本机回环 CORS 限制以及 Electron `sandbox: true` 沙箱隔离。

---

## 核心工作流程图

### 1. 画布交互与多 Agent 调度全景图

```mermaid
flowchart TB
  subgraph UI["前端 · 2.5D 办公区与大楼视图 (React + Zustand)"]
    ClickAgent["单击在座人物：抽一鞭动画；单击铭牌：切换对话对象 (主管统筹 / 专员直通)"]
    ConfigureAgent["右键人物选择「配置与记忆」打开成员工作台 (模型 / Skills / 长期记忆 / SOP)"]
    ClickEmpty["点击空办公桌：入座新专员"]
    LiveCanvas["成员进度、协作连线与任务详情"]
  end

  subgraph Core["后端核心调度层 (NestJS + SQLite)"]
    Scheduler["TaskScheduler：单员工 FIFO 同步占位 · 跨专员全并行"]
    Worktree["WorktreeService：独立 Git Worktree 分支隔离"]
    Context["MemoryService & ConfigSync：按预算注入记忆/Skills · 免审挂载 MCP"]
    Approval["ApprovalService & Watchdog：人工审批暂停计时 · 无心跳死锁保护"]
    Snapshot["SnapshotService & WS：实时事件广播 + revision 断线全量快照恢复"]
  end

  subgraph Runtime["三 CLI 执行池 + 内置 Orchestrator MCP"]
    LeadCLI["统筹主管进程 (Codex CLI / Claude Code / Antigravity CLI / Factory CLI)"]
    McpBus["@agent-office/orchestrator-mcp (delegate_task / wait_for_tasks / start_workflow / recall_task_log / ask_user / record_memory)"]
    WorkerPool["并行专员进程池 (各自独立 Worktree + 独立模型)"]
  end

  subgraph Storage["项目本地目录 (.agent-office/)"]
    MemFiles["长期记忆：memory/shared.md + agents/id/memory.md & playbook.md"]
    SpillLogs["溢写日志与快照：runs/taskId.log + backups/merges/ (SHA-256 校验回滚)"]
  end

  ClickAgent -->|派发指令| Scheduler
  ConfigureAgent -->|读写配置与记忆| MemFiles
  ClickEmpty -->|新增成员并同步受管配置| Context
  Scheduler --> Worktree --> Context
  Context --> LeadCLI
  LeadCLI <-->|免审调用 MCP| McpBus
  McpBus -->|异步拆单 delegate_task| Scheduler
  Context --> WorkerPool
  WorkerPool <-->|沉淀经验 / 发起审批| McpBus
  McpBus --> Approval
  WorkerPool -->|流式写入| SpillLogs
  WorkerPool -->|经验归档| MemFiles
  Worktree -->|三方合并 git merge-file / 安全回滚| SpillLogs
  Approval --> Snapshot
  Scheduler --> Snapshot
  Snapshot -->|"WS 实时推送 + GET /api/snapshot"| LiveCanvas
```

### 2. 主管异步拆单、专员隔离执行与记忆自进化时序图

```mermaid
sequenceDiagram
  autonumber
  actor User as 用户 (2.5D 办公区)
  participant Web as 前端画布 / 任务面板
  participant Server as Runtime & Snapshot 服务
  participant Lead as 主管 Agent (Thin Router)
  participant MCP as Orchestrator MCP
  participant Worker as 专员 Agent (独立 Worktree)
  participant QA as 独立复查员

  User->>Web: 向主管发送目标指令
  Web->>Server: POST /dispatch (routeMode="router", async=true)
  Server->>Server: TaskScheduler 占位 + 注入 shared.md / playbook.md / SKILL.md
  Server->>Lead: 启动 CLI 子进程 (免审挂载内置 MCP)
  Server-->>Web: WS 推送主管状态 (思考分析中)

  Lead->>MCP: 并行调用 delegate_task(agentId, mandate, wait=false)
  MCP->>Server: 为各专员创建 delegated 任务 + 分配独立 Git Worktree
  Server-->>Web: 即时广播专员接单 → 画布亮起「主管→专员」流动虚线与绿色工位光圈
  Lead->>MCP: wait_for_tasks(taskIds) 等待执行与复查结果 (零轮询，暂停主管 Watchdog)

  par 多位专员在不同 Worktree 并行执行
    Server->>Worker: 启动专员 CLI 进程 (注入专属模型、Skills 与个人记忆)
    Worker-->>Server: 流式输出写入 runs/{taskId}.log + 刷新心跳
    Server-->>Web: 铭牌实时刷新动作 + 底部显示绿色并行专员胶囊
    opt 遇到高危操作或边界确认
      Worker->>MCP: ask_user(question)
      MCP->>Server: ApprovalService 暂停 Watchdog 并广播待审批卡片
      User->>Web: 点击批准 / 驳回 (附批注)
      Web->>Server: POST /approvals/:id/resolve (驳回意见自动记入避坑记忆)
      Server-->>Worker: 唤醒专员继续执行
    end
    opt 探明新架构路径或改进流程
      Worker->>MCP: record_memory / evolve_playbook (原子锁写入本地 Markdown)
    end
    Worker-->>Server: 执行完毕，生成 Inline 摘要 + baseCommit 变更清单
  end

  opt 工作树有业务改动且具备复查条件
    Server->>QA: 只读核对需求、授权和改动
    QA-->>Server: 结论、问题和验证依据
    opt 首轮明确要求返工
      Server->>Worker: 直接退回原执行人修复一次
      Worker-->>Server: 修复结果
      opt 产生了新版本
        Server->>QA: 复测上一轮问题并检查回归
        QA-->>Server: 新版结论和依据
      end
    end
  end
  alt 主管仍在 wait_for_tasks 中挂起
    MCP-->>Lead: 全部专员到达终态，返回最新版本摘要及待主管处理的问题
  else 主管已提前结束本轮
    Server->>Lead: Fan-In 计数闩收齐 N/N 回执后自动续接会话唤醒主管
  end
  opt 按需排查细节
    Lead->>MCP: recall_task_log(taskId, grep/offset) 按行召回溢写日志
  end
  Lead-->>Server: 输出汇总验收报告并更新公共记忆 shared.md
  Server-->>Web: 广播 revision 变更，单击成员或任务标题查看详情

  opt 最新版本通过独立复查
    User->>Web: 点击「查看 Diff」→「合并到主目录」
    Web->>Server: WorktreeService 执行 git merge-file 三方合并并保存快照与 SHA-256
    Note over Web,Server: 若后续需回退，点击「撤销合并」将校验目标文件 SHA-256 后安全还原
  end
```

---

## 技术栈与仓库结构

| 子包 / 目录                 | 包名                             | 技术选型与核心职责                                                                                                                                                                                                                                                                                    |
| :-------------------------- | :------------------------------- | :---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `packages/shared`           | `@agent-office/shared`           | 跨端零依赖 TypeScript 契约（工作区、员工、任务、记忆、Diff、WebSocket 事件类型）                                                                                                                                                                                                                      |
| `packages/orchestrator-mcp` | `@agent-office/orchestrator-mcp` | 内置 Stdio MCP 服务器，提供 11 个基础工具：`list_room_agents`、`delegate_task`、`delegate_batch`、`wait_for_tasks`、`check_task_status`、`recall_task_log`、`ask_user`、`read_memory`、`record_memory`、`evolve_playbook`、`recall_lessons`，以及工作流工具 `start_workflow`、`check_workflow_status` |
| `apps/server`               | `@agent-office/server`           | NestJS 11 + `@nestjs/platform-ws` + Node 22 原生 `node:sqlite` 后端服务与 CLI 运行时                                                                                                                                                                                                                  |
| `apps/web`                  | `@agent-office/web`              | React 19 + Vite 8 + Zustand 5。工作台采用 Tailwind CSS 4、shadcn/ui、Radix UI 和 Lucide，2D 办公室采用 SVG 与 WebP 角色图集                                                                                                                                                                           |
| `apps/desktop`              | `@agent-office/desktop`          | Electron 45 桌面端宿主（内嵌独立打包后端、原生文件夹选择、系统浏览器联动与安装包构建）                                                                                                                                                                                                                |
| `tests/`                    | —                                | 基于 Node 原生 `node:test` 的楼层模型、Super-Agent 编排、长期记忆及安全加固集成测试                                                                                                                                                                                                                   |

> 详细的目录规范、数据库表约定、前后端开发准则与新模块 Checklist 请参阅工程手册 **[agent.md](../agent.md)**。

---

## 从源码启动

请先查看[安装与启动方式](../README.md#下载安装)。如果对应系统还没有发布安装包，可以从源码启动。

### 1. 环境准备

- **Node.js**：`>= 22.12.0`（Vite 8、内置 `node:sqlite` 与 `--experimental-strip-types`）
- **包管理器**：`pnpm >= 10`
- **Git**：`>= 2.30`（用于专员 Git Worktree 分支隔离与三方合并）
- **AI CLI 引擎**（至少安装并完成本机登录其一）：
  - Codex CLI：`codex --version`
  - Antigravity CLI：`agy --version`
  - Claude Code：`claude --version`
  - Factory CLI：`droid --version`

### 2. 安装依赖

```bash
pnpm install --frozen-lockfile
# 可选，全仓类型编译与资源构建
pnpm build
```

> 仓库根目录 `.npmrc` 默认使用国内镜像 `registry.npmmirror.com`。海外或企业内网贡献者可在安装时临时覆盖：`pnpm install --registry=https://registry.npmjs.org`，或在用户级 `~/.npmrc` / 环境变量 `npm_config_registry` 中指定自己的源（命令行参数优先于项目 `.npmrc`）。`pnpm-lock.yaml` 不记录镜像地址，切换源不会改动锁文件。

### 3. Web 模式开发启动

```bash
# 并行启动后端热重载 (http://127.0.0.1:3001) 与前端开发服 (http://127.0.0.1:5173)
pnpm dev

# 启动时直接开启局域网手机网关（启动后在电脑端顶栏点击「局域网在线」扫码配对）
pnpm dev:lan
```

浏览器打开 `http://127.0.0.1:5173` 即可使用（为保障本机 CLI 安全，开发服务器默认仅绑定 `127.0.0.1` 本机回环网卡）。

`pnpm dev` 会先构建 `shared` 与 `orchestrator-mcp`，确保注入给 CLI 的 MCP 入口 `packages/orchestrator-mcp/dist/index.js` 已存在。也可以分别启动：`pnpm dev:server`（仅后端）与 `pnpm dev:web`（仅前端）。

### 4. Electron 桌面端运行与打包

```bash
# 桌面端开发模式（联动本地前后端热更新并拉起 Electron 窗口）
pnpm desktop:dev

# 独立资源包构建并直接启动桌面端（不依赖外部 Vite 进程）
pnpm desktop:start

# 打包免安装解压目录版（输出至 apps/desktop/release/win-unpacked/Agent Office.exe）
pnpm desktop:pack

# 打包完整安装程序（输出至 apps/desktop/release/）
pnpm desktop:dist
```

### 5. 可选环境变量

| 变量                                                   | 作用                                                         | 默认值                                    |
| :----------------------------------------------------- | :----------------------------------------------------------- | :---------------------------------------- |
| `PORT`                                                 | 后端监听端口（桌面端内嵌服务使用 `0` 随机端口）              | `3001`                                    |
| `AGENT_OFFICE_DATA_DIR`                                | SQLite 数据目录                                              | `<仓库根目录>/data`                       |
| `AGENT_OFFICE_SERVER_URL`                              | 注入给 Orchestrator MCP 的后端地址                           | `http://127.0.0.1:<PORT>`                 |
| `AGENT_OFFICE_CODEX_BIN` / `AGENT_OFFICE_AGY_BIN`      | 指定 `codex` / `agy` 的可执行文件                            | 自动发现                                  |
| `AGENT_OFFICE_CLAUDE_BIN` / `AGENT_OFFICE_FACTORY_BIN` | 指定 `claude` / `droid` 的原生可执行文件                     | 自动发现                                  |
| `AGENT_OFFICE_CLI_ROOT`                                | 额外的 CLI 安装根目录（自动发现时优先搜索）                  | 无                                        |
| `CODEX_HOME`                                           | Codex 配置与模型缓存目录                                     | `~/.codex`                                |
| `AGENT_OFFICE_WATCHDOG_INTERVAL_MS`                    | Watchdog 心跳检查间隔                                        | `15000`                                   |
| `AGENT_OFFICE_WATCHDOG_TIMEOUT_MS`                     | 无心跳判定为卡死的超时时间                                   | `120000`                                  |
| `AGENT_OFFICE_MAX_PARALLEL_WORKERS`                    | 每个工作室同时执行的专员派单上限（1–32，复查与返工不占名额） | `4`                                       |
| `AGENT_OFFICE_ORCHESTRATOR_SCRIPT`                     | Orchestrator MCP 入口脚本路径（桌面端自动设置）              | `packages/orchestrator-mcp/dist/index.js` |
| `AGENT_OFFICE_WEB_DIST`                                | 由后端直接托管的前端静态资源目录（桌面端自动设置）           | 无                                        |
| `AGENT_OFFICE_LAN`                                     | 设为 `1` 时启动即自动开启局域网手机网关                      | 关闭（可在界面随时开启）                  |
| `AGENT_OFFICE_LAN_PORT`                                | 局域网手机网关首选监听端口                                   | `3100`（占用时自动回退空闲端口）          |
| `AGENT_OFFICE_LAN_PIN`                                 | 固定 6 位数字局域网配对码（可选）                            | 每次开启随机生成                          |
| `AGENT_OFFICE_DEV_URL` / `AGENT_OFFICE_OPEN_DEVTOOLS`  | 桌面端开发模式加载地址 / 设为 `1` 时自动打开 DevTools        | 无                                        |

---

## 数据存储、目录协议与恢复指南

### 1. 应用运行态数据库（SQLite）

SQLite 保存工作区登记、任务记录、排队设置、会话 ID、审批和工作流状态。重启处理详见[通知与中断任务](#通知与中断任务)。备份时先完全退出应用，再复制整个数据目录。

- **Web / 开发模式默认路径**：`<仓库根目录>/data/agent-office.sqlite`（可通过环境变量 `AGENT_OFFICE_DATA_DIR` 自定义目录）
- **Electron 独立打包版路径**：`%APPDATA%\agent-office-desktop\data\agent-office.sqlite`（Windows）

### 2. 被管理项目内的 `.agent-office/` 目录结构

每个接入的工作区文件夹内会自动维护以下结构：

```text
<你的项目目录>/.agent-office/
├── .gitignore                        # 自动忽略 runs/、worktrees/、backups/ 临时目录
├── room.json                         # 工作室配置、员工职责、模型、绑定 Skills 与快捷指令（持久保留）
├── memory/
│   └── shared.md                     # 工作室公共长期记忆（架构路径、预览地址、全局红线）
├── agents/
│   └── <agentId>/
│       ├── memory.md                 # 员工个人长期记忆（项目基线 + 避坑铁律）
│       ├── playbook.md               # 员工自我进化的执行流程 SOP
│       └── lessons.jsonl             # 历次任务沉淀的 JSONL 全量历史流水
├── runs/                             # [临时] 单次任务流式溢写原始日志 (<taskId>.log)
├── worktrees/                        # [临时] 专员并发执行的 Git Worktree 隔离目录
└── backups/                          # [本地保护备份]
    ├── original-configs/             # 首次注入受管区块前的原始 AGENTS.md / config.toml 备份
    └── merges/<taskId>/              # 每次合并专员分支前的主目录原文件快照（供一键撤销回滚）
```

### 3. 备份与故障恢复方法

1. **重新打开已有项目**。移除工作区只会从列表中取消登记。通过「新建工作区」选择原目录，可继续使用 `.agent-office/room.json` 中的团队配置和 `memory/`、`agents/` 中的长期记忆。
2. **短期会话膨胀变慢恢复**：点击对话栏上方或长期记忆窗口中的 **「轻装新会话」**，仅重置 SQLite 中的短期 CLI `session_id`，`.agent-office/` 下的长期记忆完整保留。
3. **撤销专员代码合并**：在右侧任务时间线点击已合并任务的 **「撤销合并」**，系统会从 `.agent-office/backups/merges/<taskId>/manifest.json` 还原主目录文件。
4. **还原原始工具配置文件**：如需移除 Agent Office 注入的受管区块，可直接参考 `.agent-office/backups/original-configs/` 下的 `.bak` 原始备份文件。

---

## 核心接口速览

工作流接口以 `/api/rooms/:roomId/workflows` 为前缀。使用 `GET` 读取房间历史，`GET /availability` 检查运行时，`GET /:runId` 查询单次运行，`POST` 创建流程，`POST /:runId/resume` 提交审批决定。写请求沿用本机会话认证。

- **系统与快照**：`GET /api/health`（`?refresh=1` 强制重新检测 CLI）、`GET /api/snapshot`（返回 `serverId`、`revision`、房间、活跃/近期任务、待办审批与派生员工状态，供初次加载与 WS 重连全量对齐）
- **工作区管理**：`GET|POST /api/rooms`、`POST /api/rooms/init-defaults`、`POST /api/rooms/presets/standalone-site`、`POST /api/rooms/broadcast`、`GET|PATCH|DELETE /api/rooms/:roomId`（删除房间时会先停止其运行中任务）
- **成员与能力**：`POST /api/rooms/:roomId/agents`、`PATCH|DELETE .../agents/:agentId`、`POST /api/rooms/:roomId/skills`、`PATCH|DELETE .../skills/:skillId`、`POST /api/rooms/:roomId/mcp`、`PATCH|DELETE .../mcp/:serverName`
- **独立复查与返工**：`POST /api/rooms/:roomId/tasks/:taskId/review`、`POST .../tasks/:taskId/rework`
- **文件与安全预览**：`GET /api/rooms/:roomId/files`、`GET /api/rooms/:roomId/file-content`（48KB 定长读取，自动屏蔽 `.env` 明文）
- **目标对话**　`GET /api/goals?q=关键词&limit=30` 返回各工作区的目标。用 `GET /api/rooms/:roomId/goals/:goalId` 读取原始任务及每页最多 80 条相关记录。两者均可将响应中的 `before` 传入下一页请求。派发时传 `newGoal: true` 开始独立目标，或传 `goalId` 追问同一工作区的原始目标。两者互斥，不可指定上级任务或 CLI 会话。
- **任务调度**：`POST /api/rooms/:roomId/agents/:agentId/dispatch`、`POST .../run`、`POST .../pass-through`（专员直通续聊）、`POST .../stop`、`POST .../reset-session`、`GET /api/rooms/:roomId/tasks`、`POST /api/rooms/:roomId/tasks/wait`（`wait_for_tasks` 的 Fork-Join 屏障，支持 `returnWhen: "all" | "any"`）、`GET .../tasks/:taskId`、`GET .../detail`、`GET .../log`
- 通过 `POST /api/rooms/:roomId/tasks/:taskId/resume` 继续中断任务，或通过 `POST /api/rooms/:roomId/tasks/:taskId/dismiss` 结束中断任务。
- **分支合并**：`GET .../tasks/:taskId/diff`、`POST .../merge`、`POST .../rollback`（合并回滚前校验目标文件合并后 SHA-256，防止覆盖后续人工新改动）、`DELETE .../tasks/:taskId/worktree`
- **长期记忆与自进化**：`GET|PUT /api/rooms/:roomId/agents/:agentId/memory`、`POST .../memory/record`、`POST .../memory/playbook`、`GET .../memory/lessons`
- **人工审批与实时流**：`GET|POST /api/rooms/:roomId/approvals`、`POST .../approvals/:approvalId/resolve`、`POST .../approvals/:approvalId/wait`（分段等待审批结果，单次最长 240 秒）、`WS /ws/office`（实时动作帧 + `snapshot-invalidated` 通知）
- **常驻终端与局域网手机控制**：`WS /ws/terminal`、`GET /api/terminals`、`GET /api/lan/status`、`POST /api/lan/enable`、`POST /api/lan/disable`、`POST /api/lan/rotate`、`DELETE /api/lan/devices/:deviceId`（局域网端：`GET /api/lan/session`、`POST /api/lan/pair`、`POST /api/lan/logout`）

---

## 质量验证

### 验证命令

```bash
# 构建 shared 后对全仓 5 个子包做 TypeScript 类型检查
pnpm typecheck

# ESLint（@eslint/js + typescript-eslint recommended，web 追加 react-hooks 规则）
pnpm lint

# 仅构建测试依赖（shared / server / orchestrator-mcp），再并行执行 tests/*.test.mjs
pnpm test

# 产物已是最新时跳过构建，直接运行测试
pnpm test:only

# Prettier 格式化 / 检查（作用于整仓；日常请只格式化自己改动的文件）
pnpm format
pnpm format:check
```

[开发与测试说明](development.md)列出 Playwright 浏览器测试、桌面打包测试、跨平台构建和校验清单。

桌面端图标 `apps/desktop/resources/icon.{png,ico}` 已纳入版本库，构建时仅在缺失时生成；如需按脚本重绘，执行 `pnpm --filter @agent-office/desktop icons`。

_注：Windows PowerShell 环境下若 `git` 未加入默认会话 PATH，可先执行 `$env:PATH = "C:\Program Files\Git\cmd;$env:PATH"` 再运行 `pnpm test`。_

## 版本记录

查看 [v0.1.0 预发行说明](releases/v0.1.0.md)。

---

## 文档索引

- [agent.md](../agent.md) 记录目录结构、SQLite 表约定、工程边界与开发检查项。
- [视觉设计](design/README.md) 记录早期视觉概念、角色精灵图集与场景设计。

### 任务生命周期与断线恢复机制摘要

- **Fork-Join 汇聚**：`wait_for_tasks` 挂起期间暂停主管 Watchdog；已通过屏障交付的子任务回执不会再重复唤醒主管。主管提前结束本轮时由 Fan-In 计数闩在 N/N 专员到达终态后统一唤醒。
- **单成员 FIFO 同步占位**：`TaskScheduler` 在任何异步准备前同步获取 `roomId:agentId` 队列槽位，准备阶段异常自动释放槽位；不同成员之间完全独立并行。
- **审批归口与终态保护**：`ApprovalService` 统一托管审批决议与超时关闭（超时记为 `expired`，不视为驳回）；已进入终态（`completed` / `failed` / `cancelled` / `stalled`）的任务不会被延迟回调重新激活。
- **快照驱动断线恢复**：`GET /api/snapshot` 提供带 `revision` 的权威全量状态投影；WebSocket `snapshot-invalidated` 事件触发增量拉取，断线重连始终拉取完整快照对齐。
- **桌面端端口就绪保证**：Electron 桌面端在完成实际绑定端口的 MCP 配置刷新后才宣告服务就绪。
- **SHA-256 防误删回滚**：每次撤销合并前均校验目标文件当前的 SHA-256 与合并后快照一致，若文件在合并后又被人工或其他任务修改则拒绝回滚以防丢失新改动。

### CLI 调度与超时诊断

Factory 主管使用 High 编排权限并限制为工作室 MCP、只读检索和 Script 工具；不开放 shell、文件编辑或其他 MCP。Factory 员工维持 Medium，独立复查仅开放文件读取与检索。独立复查由服务端自动派发，主管通过 `wait_for_tasks` 核对 `effectiveTaskId` 和 `review.status`。员工不得递归委派。

看门狗默认允许启动静默 5 分钟、模型响应静默 10 分钟、工具静默 15 分钟；单次工具执行上限 30 分钟。人工审批和等待子任务暂停计时。不伪造心跳；超时提示包含阶段。可分别使用 AGENT_OFFICE_WATCHDOG_STARTUP_TIMEOUT_MS、AGENT_OFFICE_WATCHDOG_TIMEOUT_MS、AGENT_OFFICE_WATCHDOG_TOOL_IDLE_TIMEOUT_MS、AGENT_OFFICE_WATCHDOG_TOOL_TIMEOUT_MS 配置毫秒值。旧通用超时设置仍覆盖未单独配置的阶段。

Codex Orchestrator MCP 超时为 1860 秒以覆盖服务端最长等待；只在工作室调用中关闭无限重连。agy 认证失败会立即提示重新登录，支持当前 step_update/result 协议并将复查结论交回主管。CLI 已安装不等同于已登录或网络正常，实际请求失败请查看任务日志。

开发模式监控源码并重启后端；运行验收或业务任务期间不要重新构建后端，否则任务会因服务重启而中断。
