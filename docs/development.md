# Build, test and package Agent Office

[简体中文快速上手](../README.md) · [English quick start](../README.en.md) · [使用手册](guide.md)

## Local development

Use Git, Node.js 22.12 or newer and the pnpm version in `package.json`. The repository sets a regional registry in `.npmrc`. The following commands use the public npm registry.

```sh
pnpm install --frozen-lockfile --registry=https://registry.npmjs.org
pnpm dev
```

Open the URL printed by Vite. The API listens on loopback. Use `pnpm desktop:dev` for Electron development, `pnpm desktop:start` to build and run the embedded version, or `pnpm desktop:dist` to build packages for the host OS without publishing. Outputs go to `apps/desktop/release/`. Building native modules may require platform compilers if prebuilt binaries are unavailable.

## Validation

| Command                                 | Coverage                                                                                                                                               |
| --------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `pnpm typecheck`                        | Rebuild the shared package and check the workspace                                                                                                     |
| `pnpm lint`                             | TypeScript, React and Node scripts                                                                                                                     |
| `pnpm test`                             | Build the server and MCP, then run the Node suite                                                                                                      |
| `pnpm exec playwright install chromium` | One-time Chromium setup for browser tests                                                                                                              |
| `pnpm test:e2e`                         | Build the production UI and backend, run Playwright                                                                                                    |
| `pnpm test:e2e:only`                    | Run Playwright using existing build outputs                                                                                                            |
| `pnpm test:claude`                      | Optional native Claude Code run against a loopback Messages API fixture and the real MCP server. Requires the CLI on PATH or `AGENT_OFFICE_CLAUDE_BIN` |
| `pnpm test:desktop`                     | Build and open the real Electron host with an isolated profile                                                                                         |
| `pnpm docs:screenshots`                 | Regenerate the three images from the read-only preview                                                                                                 |

On a fresh Linux runner, install the browser dependencies with `pnpm exec playwright install --with-deps chromium`. Run desktop tests under `xvfb-run -a` if no display is available.

Browser tests launch the production NestJS server on an ephemeral loopback port. Each test owns its SQLite database and project. Only the CLI adapter and browser notification delivery are simulated. Tests use the real WebSocket connection, approval actions, restart lifecycle and Git operations. No application endpoint enables the test adapter. Chromium traces and screenshots are retained under `test-results/` on failure.

Run `pnpm exec playwright test tests/e2e/goals.spec.mjs` after `pnpm build:e2e` to check goal navigation, cross-member follow-ups, draft isolation, narrow screens and history after restart. The preview test in `office.spec.mjs` opens a sample goal for the workbench screenshot.

Desktop tests open a real Electron window. They intercept the final OS notification and badge delivery to check the payload and simulate a click without displaying a real notification. Set `AGENT_OFFICE_TEST_EXECUTABLE` to an unpacked packaged executable and run `node --test tests/desktop/*.test.mjs` to test a specific build. The terminal suite can also point at the bundled server by setting `AGENT_OFFICE_TEST_BUNDLE=1` before running

```sh
node --require ./tests/git-test-context.cjs --experimental-strip-types --test tests/member-terminal.test.mjs
```

### Manual CLI check

1. Sign in to the target CLI. Use a temporary project without secrets, enable the desired engine on the lead, and open the engine diagnostic in the footer.
2. Choose Supervisor mode. Ask the lead to call `list_room_agents` once and report member names without delegation or edits. Confirm the tool step appears in task details.
3. Ask a follow-up in the same session. Review the session and token information in the log. Do not share raw logs containing private prompts or file paths.
4. For Claude Code, the diagnostic probes version, help and local auth without inference. Aliases depend on the CLI account and provider. A successful probe cannot guarantee network access or quota.

## Dispatch lifecycle

The [runtime service](../apps/server/src/runtime/runtime.service.ts) exposes the public API. [TaskDispatcher](../apps/server/src/runtime/task-dispatcher.ts) reserves slots synchronously and releases them after execution. The following modules own their respective steps.

| Module                                                                      | Responsibility                                                                            |
| --------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------- |
| [DispatchPlanner](../apps/server/src/runtime/dispatch-plan.ts)              | Validate the assignment, resolve its parent and derive collaboration settings             |
| [Goal history](../apps/server/src/runtime/goal-thread.ts)                   | Validate the original user instruction and bound the context passed to a follow-up        |
| [DispatchDependencies](../apps/server/src/runtime/dispatch-dependencies.ts) | Wait for accepted upstream work without holding a worker slot                             |
| [DispatchWorkspace](../apps/server/src/runtime/dispatch-workspace.ts)       | Prepare or verify the checkout and project dependencies                                   |
| [TaskExecution](../apps/server/src/runtime/task-execution.ts)               | Stream output, checkpoint the session, inspect changes, close logs and persist the result |
| [DispatchRestart](../apps/server/src/runtime/dispatch-restart.ts)           | Check the saved assignment and claim an interrupted row before any async continuation     |
| [Engine registry](../apps/server/src/runtime/engine-registry.ts)            | Construct CLI adapters and run bounded, sanitized probes                                  |

A request with `newGoal: true` starts an independent conversation. A follow-up provides the original user task's `goalId` in that workspace. The planner derives the owning turn for callbacks and delegated work. These runs leave the general member session untouched. Worktrees with unmerged changes remain attached to their own tasks. The sidebar searches user instructions and loads older goals independently of the WebSocket snapshot.

After restart only a never-started row with verified settings can be returned to the queue automatically. A previously running row retains its task ID, log, session ID when known and workspace reference. Resuming ordinary work checks the original assignment and branch. Continuing a managed collaboration starts a new trace. The pipeline can reuse verified prior stages. Approval requests from a previous process cannot authorize a new action.

## Prereleases

A push to a `feat/**` or `release/**` branch with `[desktop]` in the head commit message runs the packaging checks without publishing. The [desktop workflow](../.github/workflows/release.yml) builds on native Windows x64, Ubuntu x64, macOS arm64 and macOS Intel runners, tests each unpacked desktop, then verifies all five binary filenames and writes `SHA256SUMS.txt`.

To publish an approved prerelease, match the root and desktop versions, add `docs/releases/vX.Y.Z.md`, verify the branch run, then push the version tag on that exact commit. Only the tag job has release write permission. The job checks the tag, release notes, filenames and checksums before publishing as a GitHub prerelease. No branch is merged by the workflow.
