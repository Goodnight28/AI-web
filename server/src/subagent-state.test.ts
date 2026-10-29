import { test } from 'node:test';
import assert from 'node:assert/strict';
import { claudeAgentEvent } from './subagent-state.ts';

test('Claude agents: foreground lifecycle, progress, resume and late completion', () => {
  const event = (subtype: string, extra: object = {}) => ({ type: 'system', subtype, task_id: 'agent1', ...extra });
  let agents = claudeAgentEvent(undefined, event('task_started', { task_type: 'local_agent', subagent_type: 'researcher', description: 'Find the bug', run_id: '01' }));
  assert.equal(agents?.[0].status, 'running');
  assert.equal(agents?.[0].name, 'researcher');
  agents = claudeAgentEvent(agents, event('task_progress', { run_id: '01', description: 'Find the bug', last_tool_name: 'Read' }));
  assert.equal(agents?.[0].task, 'Find the bug');
  agents = claudeAgentEvent(agents, event('task_notification', { run_id: '01', status: 'completed' }));
  assert.equal(agents?.[0].status, 'completed');
  agents = claudeAgentEvent(agents, event('task_started', { task_type: 'local_agent', run_id: '02' }));
  agents = claudeAgentEvent(agents, event('task_notification', { run_id: '01', status: 'failed' }));
  assert.equal(agents?.[0].status, 'running');
  assert.equal(agents?.length, 1);
});

test('Claude agents: shell tasks and unrelated events do not become subagents', () => {
  assert.equal(claudeAgentEvent(undefined, { type: 'system', subtype: 'task_started', task_type: 'local_bash', task_id: 'shell1' }), undefined);
  assert.equal(claudeAgentEvent(undefined, { type: 'system', subtype: 'task_notification', task_id: 'shell1', status: 'completed' }), undefined);
  const agents = claudeAgentEvent(undefined, { type: 'system', subtype: 'background_tasks_changed', tasks: [{ task_id: 'agent1', task_type: 'local_agent', subagent_type: 'reviewer', description: 'Review' }, { task_id: 'shell1', task_type: 'local_bash' }] });
  assert.deepEqual(agents?.map((a) => a.id), ['agent1']);
});

test('Claude agents: task_updated applies paused/terminal status and description; late progress cannot revive a finished run', () => {
  let agents = claudeAgentEvent(undefined, { type: 'system', subtype: 'task_started', task_id: 'a', task_type: 'local_agent', run_id: '01' });
  for (const [status, expected] of [['paused', 'waiting'], ['running', 'running'], ['completed', 'completed'], ['failed', 'failed'], ['killed', 'stopped']] as const) {
    agents = claudeAgentEvent(agents, { type: 'system', subtype: 'task_updated', task_id: 'a', run_id: '01', patch: { status, description: 'Updated task' } });
    assert.equal(agents?.[0].status, expected);
    assert.equal(agents?.[0].task, 'Updated task');
  }
  agents = claudeAgentEvent(agents, { type: 'system', subtype: 'task_progress', task_id: 'a', run_id: '01' });
  assert.equal(agents?.[0].status, 'stopped');
});
