import assert from 'node:assert/strict';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { makeCommand, newState, pickAccount, validateConfig } from '@/policy.ts';
import { T3Client } from '@/t3-client.ts';
import { WriterGuard } from '@/writer-guard.ts';

const home = process.env.T3CODE_HOME ?? join(homedir(), '.t3');
const client = await new T3Client({ t3Home: home, t3Command: join(home, 'bin/t3'), writable: true }).connect();
try {
  const { providers } = await client.getConfig();
  const { threads } = await client.getShell();
  const accounts = providers.filter(provider => provider.driver === 'codex' && provider.enabled);
  assert.ok(accounts.length >= 2, 'At least two enabled Codex providers are required.');
  const policy = validateConfig({ accountOrder: accounts.map(account => account.instanceId) });
  const state = newState();
  const guard = new WriterGuard();
  let verified: { target: string; writer: 'free' | 'held' } | undefined;

  for (const thread of threads) {
    if (!Array.isArray(thread.modelSelection.options)) continue;
    const source = accounts.find(account => account.instanceId === thread.providerInstanceId);
    if (!source) continue;
    const target = pickAccount(accounts, thread, state, policy, Date.now());
    if (!target) continue;

    const projection = await client.getProjection(thread.id);
    const writer = await guard.probe(projection, source);
    if (writer.status === 'unknown') continue;

    const command = makeCommand(thread, { id: 'validation-only' }, target.instanceId);
    assert.deepEqual(command.modelSelection.options, thread.modelSelection.options);
    verified = { target: target.instanceId, writer: writer.status };
    break;
  }

  assert.ok(verified, 'No Codex thread had an eligible replacement and an inspectable writer lock.');
  assert.ok(client.compatibility);
  assert.ok(client.compatibility.checks.includes('dispatch rejection'));
  assert.ok(client.compatibility.checks.includes('writer-release rejection'));
  console.log(`PASS: T3 ${client.version} passed protocol ${client.compatibility.protocol} capability validation without a version allowlist.`);
  console.log(`PASS: live account selection chose ${verified.target} and preserved model options; writer probe returned ${verified.writer}.`);
  console.log('No existing thread was stopped, created, or resumed.');
} finally {
  await client.close();
}
