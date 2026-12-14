import type { Engine } from './engine.ts';

export interface LinearBinding {
  groupId: number;
  groupName: string;
  engine: Engine;
  apiKey: string;
  teamKey: string;
  teamId: string;
  project?: string;
  projectId?: string;
  since: number;
}

export interface IssueDraft { title: string; description: string }

async function graphql<T>(key: string, query: string, variables: object, signal?: AbortSignal): Promise<T> {
  const timeout = AbortSignal.timeout(12_000);
  const response = await fetch('https://api.linear.app/graphql', {
    method: 'POST',
    headers: { authorization: key, 'content-type': 'application/json' },
    body: JSON.stringify({ query, variables }),
    signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
    redirect: 'error',
  });
  const result = await response.json() as { data?: T; errors?: unknown[] };
  if (!response.ok || result.errors?.length || !result.data) throw new Error('Linear API request failed');
  return result.data;
}

/** Resolve names only at setup. A later rename cannot redirect a task to another team or project. */
export async function linearDestination(apiKey: string, key: string, project?: string) {
  type Team = { id: string; projects?: { nodes: { id: string }[] } };
  const data = await graphql<{ teams: { nodes: Team[] } }>(apiKey, `
    query Destination($key: String!${project ? ', $project: String!' : ''}) {
      teams(first: 2, filter: { key: { eq: $key } }) {
        nodes { id ${project ? 'projects(first: 2, filter: { name: { eq: $project } }) { nodes { id } }' : ''} }
      }
    }`, { key, project });
  const team = data.teams.nodes[0];
  if (data.teams.nodes.length !== 1 || !team?.id) return;
  if (!project) return { teamId: team.id };
  const projects = team.projects?.nodes;
  if (projects?.length !== 1 || !projects[0]?.id) return;
  return { teamId: team.id, projectId: projects[0].id };
}

export async function createLinearIssue(binding: LinearBinding, draft: IssueDraft, signal: AbortSignal, id?: string) {
  type Issue = { identifier: string; url: string };
  const { issueCreate } = await graphql<{ issueCreate: { success: boolean; issue?: Issue } }>(binding.apiKey, `
    mutation CreateIssue($input: IssueCreateInput!) {
      issueCreate(input: $input) { success issue { identifier url } }
    }`, { input: {
      id, teamId: binding.teamId, projectId: binding.projectId, title: draft.title, description: draft.description,
    } }, signal);
  const issue = issueCreate?.issue;
  if (!issueCreate?.success || !issue || !/^[\w-]+-\d+$/.test(issue.identifier) || !/^https:\/\/linear\.app\/[^\s]+$/.test(issue.url)) {
    throw new Error('Linear did not confirm issue creation');
  }
  return issue;
}
