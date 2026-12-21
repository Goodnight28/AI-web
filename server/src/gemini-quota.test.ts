import assert from 'node:assert/strict';
import { test } from 'node:test';
import { parseGeminiLimits, parseGeminiUsageJson } from './gemini/quota.ts';

const screen = `
└ Models & Quota
  Account: example
GEMINI MODELS
  Models within this group: Gemini 4 Neon, Gemini 4 Carbon
  Weekly Limit Remaining
    [████░] 98.84%
    Refreshes in 166h 33m
  Five Hour Limit Remaining
    [████░] 98.36%
    Refreshes in 3h 33m
CLAUDE AND GPT MODELS
  Weekly Limit Remaining
    [█████] 100.00%
    Quota available
  Five Hour Limit Remaining
    [█████] 100.00%
    Quota available
`;

test('Gemini sidebar shows used quota and the reset time for each Gemini window', () => {
  const at = 1_795_591_000_000;
  const hour = 3_600_000;
  const minute = 60_000;
  assert.deepEqual(parseGeminiLimits(screen, at), {
    at,
    fiveHour: { utilization: 1.64, resetsAt: at + 3 * hour + 33 * minute },
    sevenDay: { utilization: 1.16, resetsAt: at + 166 * hour + 33 * minute },
  });
});

test('Gemini quotas with no active reset can still show zero used', () => {
  const available = screen.replace('98.36%', '100.00%').replace('Refreshes in 3h 33m', 'Quota available');
  assert.deepEqual(parseGeminiLimits(available)?.fiveHour, { utilization: 0, resetsAt: undefined });
});

test('Gemini quota parser rejects other groups, invalid percentages and partially drawn panels', () => {
  assert.equal(parseGeminiLimits(screen.replace('GEMINI MODELS', 'OTHER MODELS')), null);
  assert.equal(parseGeminiLimits(screen.replace('98.36%', '198.36%')), null);
  assert.equal(parseGeminiLimits(screen.replace('98.36%', '').replace('Refreshes in 3h 33m', '')), null);
  assert.equal(parseGeminiLimits('/usage  View model quota usage'), null);
});

test('parseGeminiUsageJson parses agy usage --json groups and TSV fallback', () => {
  const at = 1_795_591_000_000;
  const payload = JSON.stringify({
    status: 'SUCCESS',
    command: {
      name: 'usage',
      data: {
        groups: [
          {
            name: 'Gemini Models',
            buckets: [
              { id: 'gemini-weekly', name: 'Weekly Limit Remaining', window: 'weekly', remaining_fraction: 0.8724, reset_time: '2026-12-28T12:11:43Z' },
              { id: 'gemini-5h', name: 'Five Hour Limit Remaining', window: '5h', remaining_fraction: 0.7235, reset_time: '2026-12-21T22:11:43Z' },
            ],
          },
          {
            name: 'Claude and GPT models',
            buckets: [
              { id: '3p-weekly', window: 'weekly', remaining_fraction: 1 },
              { id: '3p-5h', window: '5h', remaining_fraction: 1 },
            ],
          },
        ],
      },
    },
  });
  assert.deepEqual(parseGeminiUsageJson(payload, at), {
    at,
    fiveHour: { utilization: 27.65, resetsAt: Date.parse('2026-12-21T22:11:43Z') },
    sevenDay: { utilization: 12.76, resetsAt: Date.parse('2026-12-28T12:11:43Z') },
  });

  const tsvOnly = JSON.stringify({
    status: 'SUCCESS',
    response: 'Gemini Models\tWeekly Limit Remaining\t85%\t2026-12-28T12:11:43Z\nGemini Models\tFive Hour Limit Remaining\t70%\t\n',
  });
  assert.deepEqual(parseGeminiUsageJson(tsvOnly, at), {
    at,
    fiveHour: { utilization: 30, resetsAt: undefined },
    sevenDay: { utilization: 15, resetsAt: Date.parse('2026-12-28T12:11:43Z') },
  });
});
