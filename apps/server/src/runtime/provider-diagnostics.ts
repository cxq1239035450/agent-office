import {
  CLI_EFFORTS,
  type CliRuntimeAdapter,
  type ProviderAvailability,
} from '@agent-office/shared';
import { supportedEfforts } from '../common/cli-effort';
import { sanitizeCliIdentifier } from '../common/fs-safety';

type Diagnostic =
  | 'detected'
  | 'unavailable'
  | 'login_required'
  | 'timeout'
  | 'models_unverified'
  | 'incompatible'
  | 'error';

const guidance = {
  claude:
    '请安装 Claude Code，或将 AGENT_OFFICE_CLAUDE_BIN 指向本机的 claude 可执行文件。',
  antigravity:
    '确认已安装 Antigravity CLI，并在启动后端的终端运行 agy --version。',
  codex: '确认已安装 Codex CLI，并在启动后端的终端运行 codex --version。',
  factory: '检查 Droid 安装路径，或设置 AGENT_OFFICE_FACTORY_BIN 后重启后端。',
};

function publicModelId(raw?: string) {
  if (!raw || raw.includes('://')) return undefined;
  try {
    return sanitizeCliIdentifier(raw, 'model');
  } catch {
    return undefined;
  }
}

/** One failed adapter must not hide the other engines. Never forward arbitrary stderr or exceptions. */
export async function safeProbe(adapter: CliRuntimeAdapter): Promise<
  ProviderAvailability & {
    diagnostic: Diagnostic;
    checkedAt: string;
  }
> {
  try {
    const probe = await adapter.checkAvailable();
    const message = probe.reason ?? '';
    let diagnostic: Diagnostic = probe.available ? 'detected' : 'unavailable';
    let reason: string | undefined;
    if (
      /尚未登录|登录已失效|authentication required|not logged in/i.test(message)
    ) {
      diagnostic = 'login_required';
      reason =
        adapter.provider === 'antigravity'
          ? '请在本机终端运行 agy 完成登录，然后重新检测。'
          : '登录已失效或尚未登录。请在本机终端完成登录，然后重新检测。';
    } else if (
      probe.available &&
      adapter.provider === 'antigravity' &&
      message
    ) {
      diagnostic = 'models_unverified';
      reason = '未能获取模型列表，当前使用本地预设。请检查网络和账号后重试。';
    } else if (probe.available && adapter.provider === 'claude') {
      reason =
        '模型列表为 Claude Code 别名，实际可用模型由账号和 CLI 设置决定。';
    } else if (probe.available && adapter.provider === 'factory') {
      reason =
        '模型目录来自本机 Droid；实际调用需要有效的 Factory 登录或 FACTORY_API_KEY。';
    } else if (!probe.available) {
      if (/超时|timeout/i.test(message)) {
        diagnostic = 'timeout';
        reason = 'CLI 检测超时。请检查能否在本机正常启动，再重新检测。';
      } else if (/不支持.*headless/.test(message)) {
        diagnostic = 'incompatible';
        reason =
          adapter.provider === 'claude'
            ? '请更新 Claude Code，以支持流式输出、受限复查及 MCP 配置。'
            : '当前 Droid 不支持所需的 headless JSON 模式，请更新 Factory CLI。';
      } else {
        reason = guidance[adapter.provider];
      }
    }
    // Version commands can emit banners or login URLs. Keep just the version number.
    const version = probe.version?.match(
      /\bv?\d+\.\d+\.\d+(?:-(?:alpha|beta|rc)[.-]?\d*)?\b/i,
    )?.[0];
    const models = probe.models?.flatMap((model) => {
      const id = publicModelId(model.id);
      if (!id) return [];
      const label = model.label?.trim();
      const reasoningEfforts = Array.isArray(model.reasoningEfforts)
        ? supportedEfforts(adapter.provider, model.reasoningEfforts)
        : undefined;
      return [
        {
          id,
          label:
            !label ||
            /:\/\/|[\r\n]|(?:api[_-]?key|token|authorization)\s*[:=]/i.test(
              label,
            )
              ? id
              : label,
          reasoningEfforts,
        },
      ];
    });
    if (
      adapter.provider === 'antigravity' &&
      diagnostic === 'detected' &&
      models
    ) {
      // Only a live model list proves which variants this account can use.
      const ids = new Set(models.map((model) => model.id));
      for (const model of models) {
        const base = model.id.replace(/-(none|low|medium|high|xhigh|max)$/, '');
        if (base !== model.id) {
          model.reasoningEfforts = CLI_EFFORTS.antigravity.filter((level) =>
            ids.has(`${base}-${level}`),
          );
        }
      }
    }
    return {
      available: probe.available && diagnostic !== 'login_required',
      diagnostic,
      checkedAt: new Date().toISOString(),
      version,
      reason,
      defaultModel: publicModelId(probe.defaultModel),
      models,
    };
  } catch {
    return {
      available: false,
      diagnostic: 'error',
      checkedAt: new Date().toISOString(),
      reason: 'CLI 检测失败。' + guidance[adapter.provider],
    };
  }
}
