export type SubagentStatus = 'running' | 'waiting' | 'completed' | 'stopped' | 'failed' | 'unknown';
export interface SubagentInfo {
  id: string;
  name: string;
  task: string;
  status: SubagentStatus;
  updatedAt: number;
  model?: string;
  depth?: number;
  runId?: string;
}

export function claudeAgentEvent(current: SubagentInfo[] | undefined, event: any): SubagentInfo[] | undefined {
  if (event?.type !== 'system') return current;
  if (event.subtype === 'background_tasks_changed') {
    let next = current;
    for (const t of event.tasks ?? []) if (t.task_type === 'local_agent' && !t.ambient && t.subagent_type !== 'main-session') next = claudeAgentEvent(next, { type: 'system', subtype: 'task_started', task_id: t.task_id, task_type: 'local_agent', subagent_type: t.subagent_type, description: t.description, run_id: t.run_id });
    return next;
  }
  if (!['task_started', 'task_progress', 'task_notification', 'task_updated'].includes(event.subtype) || typeof event.task_id !== 'string') return current;
  if (event.ambient || event.subagent_type === 'main-session') return current;
  const old = current?.find((a) => a.id === event.task_id);
  if (!old && event.task_type !== 'local_agent' && !event.subagent_type) return current;
  if (old?.runId && event.run_id && event.run_id < old.runId) return current;
  if (old && ['completed', 'stopped', 'failed'].includes(old.status) && event.subtype === 'task_progress' && (!event.run_id || event.run_id === old.runId)) return current;
  const patched: SubagentStatus | undefined = event.patch?.status === 'paused' || event.patch?.status === 'pending' ? 'waiting'
    : event.patch?.status === 'killed' ? 'stopped'
    : ['running', 'completed', 'failed'].includes(event.patch?.status) ? event.patch.status : undefined;
  const status: SubagentStatus = event.subtype === 'task_notification'
    ? event.status === 'failed' ? 'failed' : event.status === 'stopped' ? 'stopped' : 'completed'
    : event.subtype === 'task_updated' ? patched ?? old?.status ?? 'running' : 'running';
  const agent: SubagentInfo = {
    ...old, id: event.task_id, name: event.subagent_type || old?.name || 'Сабагент',
    task: event.patch?.description ?? event.description ?? old?.task ?? '', status, updatedAt: Date.now(),
    ...(event.run_id ? { runId: event.run_id } : {}),
    ...(event.spawn_depth ? { depth: event.spawn_depth } : {}),
  };
  return [...(current ?? []).filter((a) => a.id !== agent.id), agent].slice(-200);
}
