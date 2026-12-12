export type OrchestratorRole = 'lead' | 'worker';

export interface OrchestratorEnv {
  serverUrl: string;
  roomId: string;
  role: OrchestratorRole;
  /** Absent only for an explicitly declared worker launched without an identity. */
  agentId?: string;
  taskId?: string;
  sessionToken?: string;
}

/**
 * The server always injects these variables when it registers this MCP; running without them
 * would silently target the wrong room or agent, so startup fails instead of guessing defaults.
 */
export function readOrchestratorEnv(env: NodeJS.ProcessEnv): OrchestratorEnv {
  const read = (name: string) => {
    const value = env[name]?.trim();
    // Factory writes `${NAME}` placeholders into the shared mcp.json; an unexpanded one means unset.
    return value && !/^\$\{[A-Z0-9_]+\}$/.test(value) ? value : undefined;
  };
  const serverUrl = read('AGENT_OFFICE_SERVER_URL');
  const roomId = read('AGENT_OFFICE_ROOM_ID');
  // Shared CLI workspace configs carry a fallback identity (AGENT_OFFICE_CONFIG_*);
  // the per-run launcher's AGENT_OFFICE_AGENT_ID / AGENT_OFFICE_ROLE take precedence.
  const rawRole = read('AGENT_OFFICE_ROLE') ?? read('AGENT_OFFICE_CONFIG_ROLE');
  // With an explicitly declared role the id may be omitted: a lead then acts as the default
  // 'lead' agent, while an anonymous worker gets no self-scoped memory tools. Without a declared
  // role nothing identifies the session, so startup fails.
  const agentId =
    read('AGENT_OFFICE_AGENT_ID') ??
    read('AGENT_OFFICE_CONFIG_AGENT_ID') ??
    (rawRole === 'lead' ? 'lead' : undefined);

  const problems: string[] = [];
  if (!serverUrl) problems.push('AGENT_OFFICE_SERVER_URL is required');
  else if (!/^https?:\/\//i.test(serverUrl)) {
    problems.push(
      `AGENT_OFFICE_SERVER_URL must be an http(s) URL (got "${serverUrl}")`,
    );
  }
  if (!roomId) problems.push('AGENT_OFFICE_ROOM_ID is required');
  if (!agentId && !rawRole) problems.push('AGENT_OFFICE_AGENT_ID is required');
  if (rawRole && rawRole !== 'lead' && rawRole !== 'worker') {
    problems.push(
      `AGENT_OFFICE_ROLE must be "lead" or "worker" (got "${rawRole}")`,
    );
  }
  if (problems.length > 0) {
    throw new Error(problems.join('; '));
  }

  return {
    serverUrl: serverUrl!,
    roomId: roomId!,
    agentId,
    // Least privilege when the role is not declared: workers cannot delegate or touch other agents.
    role: rawRole === 'lead' ? 'lead' : 'worker',
    taskId: read('AGENT_OFFICE_TASK_ID'),
    sessionToken: read('AGENT_OFFICE_SESSION_TOKEN'),
  };
}
