import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createLinearIssue, linearDestination, type LinearBinding } from './linear.ts';

const binding: LinearBinding = {
  apiKey: 'key', teamKey: 'DEV', teamId: 'target', groupId: -1,
  groupName: 'team', engine: 'codex', since: 0,
};

test('a team alone is sufficient, but an absent or ambiguous named project never falls back to the team', async t => {
  let projects: { id: string }[] = [];
  t.mock.method(globalThis, 'fetch', async (_url: string, options: RequestInit) => {
    const { query, variables } = JSON.parse(String(options.body));
    assert.equal(query.includes('projects('), Boolean(variables.project));
    return Response.json({ data: { teams: { nodes: [{ id: 'target', projects: { nodes: projects } }] } } });
  });
  assert.deepEqual(await linearDestination('key', 'DEV'), { teamId: 'target' });
  assert.equal(await linearDestination('key', 'DEV', 'AI-web'), undefined);
  projects = [{ id: 'a' }, { id: 'b' }];
  assert.equal(await linearDestination('key', 'DEV', 'AI-web'), undefined);
});

test('Linear partial errors and untrusted links never count as a successful write and are not retried', async t => {
  let count = 0;
  t.mock.method(globalThis, 'fetch', async () => {
    count++;
    const issue = { identifier: 'DEV-1', url: count === 1 ? 'https://linear.app/x/issue/DEV-1' : 'https://linear.app.example/other' };
    return Response.json({ data: { issueCreate: { success: true, issue } }, errors: count === 1 ? [{ message: 'secret' }] : [] });
  });
  const create = () => createLinearIssue(binding, { title: 'Title', description: 'Body' }, new AbortController().signal);
  await assert.rejects(create(), /^Error: Linear API request failed$/);
  await assert.rejects(create(), /Linear did not confirm/);
  assert.equal(count, 2);
});
