import fs from 'node:fs';
import os from 'node:os';
import type { NewSessionResponse } from '@agentclientprotocol/sdk';
import { GEMINI_MODES, geminiModels } from './runner.ts';
import { acpTimeout, connectGemini } from './transport.ts';

const disconnected = { installed: false, configured: false, loggedIn: false, models: [], modes: GEMINI_MODES };
let recent: { binary: string; until: number; probe: Promise<Awaited<ReturnType<typeof probeAccount>>> } | undefined;

async function probeAccount(binary: string) {
  const connection = connectGemini(binary, os.homedir());
  const offline = { ...disconnected, installed: true, configured: true };
  try {
    await connection.initialize();
    const session = await connection.agent.request<NewSessionResponse>('session/new', { cwd: os.homedir(), mcpServers: [] }, acpTimeout(6000));
    await connection.agent.request('session/close', { sessionId: session.sessionId }, acpTimeout(2000)).catch(() => {});
    const meta = session._meta as { antigravity?: { tier?: { name?: unknown } } } | undefined;
    const plan = meta?.antigravity?.tier?.name;
    const mode = session.configOptions?.find((option) => option.category === 'mode');
    const configValues = mode?.type === 'select' ? mode.options.flatMap((option) => 'options' in option ? option.options : [option]).map((option) => option.value) : [];
    const sessionModes = Array.isArray((session as { modes?: { availableModes?: Array<{ id?: string }> } }).modes?.availableModes)
      ? (session as { modes: { availableModes: Array<{ id?: string }> } }).modes.availableModes.map((m) => m.id).filter((v): v is string => Boolean(v))
      : [];
    const values = configValues.length ? configValues : sessionModes;
    const modes = values.length
      ? GEMINI_MODES.filter((m) => m === 'bypassPermissions' || values.includes(m === 'acceptEdits' ? 'accept-edits' : m))
      : [...GEMINI_MODES];
    return { ...offline, loggedIn: true, models: geminiModels(session.configOptions ?? []), modes, plan: typeof plan === 'string' ? plan : undefined };
  } catch { return offline; }
  finally { connection.close(); }
}

export function geminiAccount(binary: string, refresh = false) {
  if (!fs.existsSync(binary)) return Promise.resolve(disconnected);
  if (!refresh && recent?.binary === binary && recent.until >= Date.now()) return recent.probe;
  const probe = probeAccount(binary);
  recent = { binary, until: Date.now() + 30_000, probe };
  return probe;
}
