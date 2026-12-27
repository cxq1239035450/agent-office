# Agent Office

简体中文 · [English](README.en.md) · [下载 v0.1.0 预发行版](https://github.com/cxq1239035450/agent-office/releases/tag/v0.1.0) · [使用手册](docs/guide.md)

把本地项目交给一支 AI 团队。在工作台发出目标，到 2D 办公室看谁在执行，回到对话核对交付、审批和代码改动。每个工作区对应一个项目文件夹，成员可以分别使用 **Claude Code、Codex CLI、Antigravity CLI 或 Factory CLI**。

![工作台显示一项蜂巢协作任务，三位专员已提交两份回执，第三位正在校验构建](docs/images/workbench.png)

## 下载安装

桌面包已包含界面、本地服务和协作工具。无需克隆仓库或安装 Node.js，打开后点右上角 **预览** 即可先看演示。

| 系统        | v0.1.0 下载                                                                                                                                                                                                                                              | 打开方式                         |
| ----------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------- |
| Windows x64 | [安装版](https://github.com/cxq1239035450/agent-office/releases/download/v0.1.0/Agent-Office-0.1.0-windows-x64-setup.exe) · [便携版](https://github.com/cxq1239035450/agent-office/releases/download/v0.1.0/Agent-Office-0.1.0-windows-x64-portable.exe) | 运行安装程序，或直接启动便携版   |
| macOS       | [Apple 芯片](https://github.com/cxq1239035450/agent-office/releases/download/v0.1.0/Agent-Office-0.1.0-macos-arm64.dmg) · [Intel](https://github.com/cxq1239035450/agent-office/releases/download/v0.1.0/Agent-Office-0.1.0-macos-x64.dmg)               | 打开 DMG，将应用拖入「应用程序」 |
| Linux x64   | [AppImage](https://github.com/cxq1239035450/agent-office/releases/download/v0.1.0/Agent-Office-0.1.0-linux-x86_64.AppImage)                                                                                                                              | 给文件添加执行权限后运行         |

本版为预发行版，Windows 没有发行证书签名，macOS 仅做临时签名，未经 Apple 公证。系统可能拦截启动。请从 [GitHub Release](https://github.com/cxq1239035450/agent-office/releases/tag/v0.1.0) 下载并[校验 SHA-256](docs/releases/v0.1.0.md#verify)。升级前建议备份应用数据和项目中的 `.agent-office/`。

## 发出第一条任务

1. 在本机安装并登录一种 CLI。在终端运行 `claude`、`codex`、`agy` 或 `droid`，确认可以正常对话。模型和账号由对应 CLI 提供，使用时可能产生费用。
2. 点击 **新建工作区**，选择一个可信的项目目录和主管引擎。底栏可打开引擎诊断。要隔离代码改动，请先安装 Git，并确保仓库至少有一次提交。
3. 保留 **自动模式**，发送「只读检查这个项目的启动步骤，列出缺少的依赖，先不要改文件」。想并行拆分任务时，添加至少两位专员，点击输入框下方的模式菜单，选择 **蜂巢协作**。
4. 点开 **交付摘要** 查看分工、结果和复查证据。需要合并代码时，先查看分支差异，再手动确认。首次试用可选择临时项目，工作区会在项目内写入团队和工具配置。

## 运行时会发生什么

- **后台提醒**　窗口在后台时可收到审批、完成、失败和复查等提醒。系统通知隐藏任务正文，点击可回到对应事项。在「待我处理 → 通知设置」选择提醒类型和免打扰时间。
- **重启续办**　尚未开始且设置一致的任务自动排队。已经开始的任务保留记录，核对后从「待我处理」继续或结束。原审批失效，已有写入不会在重启时自动重放。协作任务可能需要重新发起。
- **协作方式**　自动模式、独立执行、主管派发、蜂巢协作、流水线、圆桌会议、方案竞争和自组织协作。查看[各模式的使用条件](docs/guide.md#选择协作方式)。

![2D 办公室展示主管、专员、任务状态和协作连线](docs/images/office.png)

[查看大楼总览截图](docs/images/building.png) · 截图取自内置只读预览，使用演示数据。

## 开发与测试

使用 Node.js 22.12+、pnpm 10 和 Git。在仓库根目录执行以下命令即可启动 Web 开发版。

```sh
pnpm install --frozen-lockfile
pnpm dev
```

桌面版可用 `pnpm desktop:start`。查看[构建与测试说明](docs/development.md)、[工程手册](agent.md)或[视觉设计](docs/design/README.md)。
