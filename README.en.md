# Agent Office

[简体中文](README.md) · English · [Download v0.1.0 prerelease](https://github.com/cxq1239035450/agent-office/releases/tag/v0.1.0) · [Build and test](docs/development.md)

Run a team of local coding agents from one desktop. Give the team a goal, watch assignments in a 2D office, then inspect replies, reviews and diffs before merging. Each workspace maps to a project folder. Each member can use **Claude Code, Codex CLI, Antigravity CLI or Factory CLI**.

![The workbench shows a coordinated task with two replies received and one check in progress](docs/images/workbench.png)

## Install

The packages include the UI, local server and collaboration tools. No repository clone, Node.js installation or source build is needed. The application UI is currently in Simplified Chinese. Choose **预览** (Preview) at the top right to explore sample data without a model account.

| Platform    | v0.1.0 downloads                                                                                                                                                                                                                                              | Start                                              |
| ----------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------- |
| Windows x64 | [Installer](https://github.com/cxq1239035450/agent-office/releases/download/v0.1.0/Agent-Office-0.1.0-windows-x64-setup.exe) · [Portable](https://github.com/cxq1239035450/agent-office/releases/download/v0.1.0/Agent-Office-0.1.0-windows-x64-portable.exe) | Run the installer or open the portable executable  |
| macOS       | [Apple silicon](https://github.com/cxq1239035450/agent-office/releases/download/v0.1.0/Agent-Office-0.1.0-macos-arm64.dmg) · [Intel](https://github.com/cxq1239035450/agent-office/releases/download/v0.1.0/Agent-Office-0.1.0-macos-x64.dmg)                 | Open the DMG and drag Agent Office to Applications |
| Linux x64   | [AppImage](https://github.com/cxq1239035450/agent-office/releases/download/v0.1.0/Agent-Office-0.1.0-linux-x64.AppImage)                                                                                                                                      | Mark the file executable and run it                |

Windows builds are unsigned. macOS builds are ad hoc signed and have not been notarized by Apple. Your OS may block them. Download from the [GitHub release](https://github.com/cxq1239035450/agent-office/releases/tag/v0.1.0) and [verify the SHA-256 checksum](docs/releases/v0.1.0.md#verify). Before upgrading, back up your app data and each project's `.agent-office/` directory.

## First task

1. Install and sign in to one CLI. Check that `claude`, `codex`, `agy` or `droid` can answer in your terminal. Your CLI provider handles access, model availability and charges.
2. Choose **新建工作区** (New workspace), a trusted project folder and a lead engine. Select the engine in the bottom bar for diagnostics. The app writes team and tool configuration to the project. Git worktree isolation requires Git and at least one commit.
3. Keep **自动模式** (Auto) and try “Read the startup instructions, list missing prerequisites and leave all files unchanged.” For a parallel task, add at least two specialists and select **蜂巢协作** (Hive) below the composer.
4. Open **交付摘要** (Delivery summary) to inspect assignments, evidence and review outcomes. Check the diff before confirming a merge.

## Collaboration and interruptions

- Choose Auto, Solo, Supervisor, Hive, Pipeline, Roundtable, Arena or Swarm. The [Chinese guide](docs/guide.md#选择协作方式) includes examples and team requirements.
- When the desktop is in the background, notifications can bring you back to a pending approval, completion, failure or review. Notification bodies hide task text. Configure event types and quiet hours in **待我处理 → 通知设置** (Inbox → Notification settings).
- After restart, untouched jobs with matching settings return to the queue. Work that had started is paused with its history. Check progress, then choose **继续执行** (Continue) or **结束任务** (End) in the inbox. Previous approvals expire. A coordinated task may require a new run.

![The 2D office shows team members and their current assignments](docs/images/office.png)

[See the building overview](docs/images/building.png). Screenshots use the built-in read-only demo.

## Development

Use Node.js 22.12+, pnpm 10 and Git. From the repository root, run

```sh
pnpm install --frozen-lockfile --registry=https://registry.npmjs.org
pnpm dev
```

Run `pnpm desktop:start` for Electron. See [development and tests](docs/development.md), the [engineering guide](agent.md) and the [design history](docs/design/README.md).
