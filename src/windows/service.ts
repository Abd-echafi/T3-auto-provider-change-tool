import { access, mkdtemp, open, rm } from 'node:fs/promises';
import { constants } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { T3Client, type T3Connection } from '@/t3-client.ts';
import type { WindowConfig } from '@/policy.ts';
import type { LogEntry } from '@/protocol.ts';
import { activateCodexReset, codexProfile } from './codex-activation';
import { Scheduler } from './scheduler';
import { StateStore } from './store';
import { T3WindowSource } from './t3-provider';
import { serveWebhook } from './webhook';

type Settings = T3Connection & { usageMaxAgeSeconds: number; codexWindows: WindowConfig };

export async function startCodexWindows(config: Settings, stateDir: string, log: (entry: LogEntry) => void) {
  const { providerIds, webhookPort, webhookTokenFile, activateOnReset, codexBinary } = config.codexWindows;
  const token = await readWebhookToken(webhookTokenFile);
  const binary = activateOnReset ? codexBinary ?? Bun.which('codex') : null;
  if (activateOnReset && !binary) throw new Error('Codex activation requires codexBinary or codex on PATH.');
  if (binary) await access(binary, constants.X_OK);

  const store = new StateStore(join(stateDir, 'codex-windows.sqlite'));
  let activationCwd: string | undefined;
  try {
    const cwd = binary ? await mkdtemp(join(tmpdir(), 't3-codex-activation-')) : undefined;
    activationCwd = cwd;
    const activate = binary && cwd
      ? async (id: string, accountKey: string, resetAt: number, claim: () => boolean) => {
          const profile = await codexProfile(config.t3Home, id, binary);
          return activateCodexReset(profile, cwd, accountKey, resetAt, claim);
        }
      : undefined;
    const source = new T3WindowSource(
      () => new T3Client({ t3Home: config.t3Home, t3Command: config.t3Command, writable: false }),
      config.usageMaxAgeSeconds * 1000,
      Date.now,
      activate,
    );
    const scheduler = new Scheduler(providerIds.map(id => source.provider(id)), store, (provider, outcome) => {
      log({ event: 'codex-window', provider, outcome });
    });
    const server = serveWebhook(scheduler, token, webhookPort);
    scheduler.start();
    log({ event: 'codex-window-listening', port: webhookPort, activateOnReset: Boolean(activate) });
    return async () => {
      try {
        await server.stop(true);
        await scheduler.stop();
        await source.close();
      } finally {
        store.close();
        if (cwd) await rm(cwd, { recursive: true, force: true });
      }
    };
  } catch (error) {
    store.close();
    if (activationCwd) await rm(activationCwd, { recursive: true, force: true });
    throw error;
  }
}

async function readWebhookToken(path: string): Promise<string> {
  const file = await open(path, 'r');
  try {
    const info = await file.stat();
    if (!info.isFile() || (info.mode & 0o077) !== 0 || info.size > 1024) {
      throw new Error('The Codex window webhook token must be stored in a private regular file.');
    }
    return (await file.readFile('utf8')).trim();
  } finally {
    await file.close();
  }
}
