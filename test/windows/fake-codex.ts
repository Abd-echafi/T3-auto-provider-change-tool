import { createInterface } from 'node:readline';
import { appendFileSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { WINDOW_MS, WINDOW_SAMPLE_INTERVAL_MS } from '@/windows/provider';

const home = process.env.CODEX_HOME!;
const settings = JSON.parse(readFileSync(join(home, 'fixture.json'), 'utf8'));
const { now, mode } = settings;
const send = (frame: object) => console.log(JSON.stringify(frame));
let initialized = false;
let quotaReads = 0;

for await (const line of createInterface({ input: process.stdin })) {
  const { id, method, params } = JSON.parse(line);
  let result;
  switch (method) {
    case 'initialize':
      result = {};
      break;
    case 'initialized':
      initialized = true;
      continue;
    case 'account/read':
      if (!initialized || params.refreshToken !== false) process.exit(2);
      result = { account: { type: 'chatgpt', email: 'account@example.test' } };
      break;
    case 'thread/start':
      if (!params.ephemeral || params.sandbox !== 'read-only' || params.approvalPolicy !== 'never') process.exit(3);
      result = { thread: { id: 'thread' } };
      break;
    case 'account/rateLimits/read':
      if (params.excludeResetCreditDetails !== true) process.exit(4);
      const sampleOffset = quotaReads++ * WINDOW_SAMPLE_INTERVAL_MS;
      result = {
        accountId: mode === 'wrong-account' ? 'another-workspace' : 'workspace',
        ordinaryUsageAllowed: mode !== 'no-included-quota',
        rateLimits: {
          limitId: 'codex',
          primary: {
            windowDurationMins: 300,
            usedPercent: 0,
            resetsAt: mode === 'rolling' ? (now + WINDOW_MS + sampleOffset) / 1000
              : mode === 'started-elsewhere' ? (now + WINDOW_MS) / 1000 : (now - 1000) / 1000,
          },
          secondary: { windowDurationMins: 10_080, usedPercent: mode === 'weekly-exhausted' ? 100 : 10 },
        },
      };
      break;
    case 'turn/start':
      if (quotaReads < (mode === 'rolling' ? 2 : 1) || params.threadId !== 'thread' || params.serviceTierForTurn !== 'default') process.exit(5);
      appendFileSync(join(home, 'sent.jsonl'), JSON.stringify(params.input) + '\n');
      if (mode === 'connection-lost') process.exit(6);
      send({ id, result: { turn: { id: 'turn' } } });
      send({ method: 'turn/completed', params: { threadId: 'thread', turn: { id: 'turn', status: 'completed' } } });
      continue;
    default:
      process.exit(7);
  }
  send({ id, result });
}
