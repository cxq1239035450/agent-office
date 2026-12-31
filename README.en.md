# Agent Office

[简体中文](README.md) · English · [Releases](https://github.com/cxq1239035450/agent-office/releases) · [Build and test](docs/development.md)

Run a team of local coding agents from one desktop. Give the team a goal, watch assignments in a 2D office, then inspect replies, reviews and diffs before merging. Each workspace maps to a project folder. Each member can use **Claude Code, Codex CLI, Antigravity CLI or Factory CLI**.

![The workbench shows a coordinated task with two replies received and one check in progress](docs/images/workbench.png)

## Install

Check [GitHub Releases](https://github.com/cxq1239035450/agent-office/releases) for a package for your platform. If only a Git tag is available, install Git, Node.js 22.12+ and pnpm 10, then run these commands from the repository root.

```sh
pnpm install --frozen-lockfile --registry=https://registry.npmjs.org
pnpm desktop:start
```

The interface is in Simplified Chinese. Choose **预览** (Preview) in the top right to explore the workbench, 2D office and building overview using sample data. No model account is required.

For packaged builds, check the SHA-256 digest and signing notes for that release. Choose the installer or portable executable on Windows, the DMG for your chip on macOS, or the AppImage on Linux x64.

## First task

1. Install and sign in to one CLI. Check that `claude`, `codex`, `agy` or `droid` can answer in your terminal. Your CLI provider handles access, model availability and charges.
2. Choose **新建工作区** (New workspace), a trusted project folder and a lead engine. Select the engine in the bottom bar for diagnostics. The app writes team and tool configuration to the project. Git worktree isolation requires Git and at least one commit.
3. Choose **新目标** (New goal), keep **自动模式** (Auto) and try “Read the startup instructions, list missing prerequisites and leave all files unchanged.” For a parallel task, add at least two specialists and select **蜂巢协作** (Hive) below the composer.
4. Open **交付摘要** (Delivery summary) to inspect assignments, evidence and review outcomes. Check the diff before confirming a merge.

## Continue a goal

- Open a goal under its workspace, or select **追问** (Follow up) below a reply. The thread shows the conversation, assignments and results.
- Ask a follow-up or use `@name` to direct one message to a specialist. Search the sidebar by instruction, follow-up, member or workspace to find older goals.
- Choose **全部对话** (All conversations) to return to the member view. **新目标** starts a separate session. Drafts stay separate while the window is open and are discarded on close.

## Collaboration and interruptions

- Choose Auto, Solo, Supervisor, Hive, Pipeline, Roundtable, Arena or Swarm. The [Chinese guide](docs/guide.md#选择协作方式) includes examples and team requirements.
- When the desktop is in the background, notifications can bring you back to a pending approval, completion, failure or review. Notification bodies hide task text. Configure event types and quiet hours in **待我处理 → 通知设置** (Inbox → Notification settings).
- After restart, untouched jobs with matching settings return to the queue. Work that had started is paused with its history. Check progress, then choose **继续执行** (Continue) or **结束任务** (End) in the inbox. Previous approvals expire. A coordinated task may require a new run.

![The 2D office shows team members and their current assignments](docs/images/office.png)

[See the building overview](docs/images/building.png). Screenshots use the built-in read-only demo.

## Development

Run `pnpm dev` after installing dependencies to start the web development server. See [development and tests](docs/development.md), the [engineering guide](agent.md) and the [design history](docs/design/README.md).
