export type OrchestratorRole = 'lead' | 'worker';

export interface OrchestratorEnv {
  serverUrl: string;
  roomId: string;
  role: OrchestratorRole;
  agentId: string;
  taskId?: string;
}

/**
 * The server always injects these variables when it registers this MCP; running without them
 * would silently target the wrong room or agent, so startup fails instead of guessing defaults.
 */
export function readOrchestratorEnv(env: NodeJS.ProcessEnv): OrchestratorEnv {
  const read = (name: string) => env[name]?.trim() || undefined;
  const serverUrl = read('AGENT_OFFICE_SERVER_URL');
  const roomId = read('AGENT_OFFICE_ROOM_ID');
  const agentId = read('AGENT_OFFICE_AGENT_ID');
  const rawRole = read('AGENT_OFFICE_ROLE');

  const problems: string[] = [];
  if (!serverUrl) problems.push('AGENT_OFFICE_SERVER_URL is required');
  else if (!/^https?:\/\//i.test(serverUrl)) {
    problems.push(
      `AGENT_OFFICE_SERVER_URL must be an http(s) URL (got "${serverUrl}")`,
    );
  }
  if (!roomId) problems.push('AGENT_OFFICE_ROOM_ID is required');
  if (!agentId) problems.push('AGENT_OFFICE_AGENT_ID is required');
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
    agentId: agentId!,
    // Least privilege when the role is not declared: workers cannot delegate or touch other agents.
    role: rawRole === 'lead' ? 'lead' : 'worker',
    taskId: read('AGENT_OFFICE_TASK_ID'),
  };
}
