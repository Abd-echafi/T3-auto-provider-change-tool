import { readFile } from 'node:fs/promises';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Compatibility, ContinuationCommand, MessageMetadata } from './protocol.ts';
import { CompatibilityError, ORCHESTRATION_PROTOCOL, inspectCapabilities,
  validateProviders, validateShell, validateProjection } from './compatibility.ts';

export { CompatibilityError } from './compatibility.ts';

type Runtime = { origin: string; pid: number; startedAt: string; serverVersion: string };
type Session = { token: string; sessionId: string; expiresAt: string };
type PendingRequest = { resolve(value: unknown): void; reject(error: Error): void; timer: ReturnType<typeof setTimeout> };
type FailedFrame = { error?: { _tag?: string } };
type Frame = {
  _tag?: string;
  requestId?: string;
  exit?: { _tag?: string; value?: unknown; cause?: FailedFrame | FailedFrame[] };
};

export type T3Connection = { t3Home: string; t3Command: string; pythonCommand?: string };
type ClientOptions = T3Connection & { writable?: boolean };
export type WriterRelease = { outcome: string };
const execute = promisify(execFile);
const decoder = new TextDecoder();
const HANDSHAKE_TIMEOUT_MS = 10_000;

async function waitForOpen(socket: WebSocket): Promise<void> {
  const listeners = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await new Promise<void>((resolve, reject) => {
      const fail = () => reject(new Error('Could not open T3 RPC connection.'));
      const options = { once: true, signal: listeners.signal };
      socket.addEventListener('open', () => resolve(), options);
      socket.addEventListener('error', fail, options);
      socket.addEventListener('close', fail, options);
      timer = setTimeout(fail, HANDSHAKE_TIMEOUT_MS);
    });
  } finally {
    clearTimeout(timer);
    listeners.abort();
  }
}
const runtimeIdentity = (runtime: Runtime) => JSON.stringify([runtime.origin, runtime.pid, runtime.startedAt, runtime.serverVersion]);

export class RpcError extends Error {
  constructor(readonly tag: string) {
    super(`T3 rejected the request (${tag}).`);
    this.name = 'RpcError';
  }
}

// Never propagate CLI stdout/stderr: session issuance returns a bearer token.
async function cli(command: string, args: string[]) {
  try {
    return (await execute(command, args, { timeout: 20_000, maxBuffer: 1_000_000 })).stdout;
  } catch {
    throw new Error(`T3 CLI ${args.slice(0, 3).join(' ')} failed. Check that T3 is installed and running.`);
  }
}

export class T3Client {
  readonly pending = new Map<string, PendingRequest>();
  private nextId = 0;
  private socket?: WebSocket;
  private origin?: string;
  private runtimeIdentity?: string;
  private auth: Session | null = null;
  private expiresAt = NaN;
  version = '';
  compatibility: Compatibility | null = null;

  private readonly home: string;
  private readonly command: string;
  private readonly writable: boolean;
  private readonly pythonCommand: string;

  constructor({ t3Home, t3Command, writable = false,
    pythonCommand = process.platform === 'darwin' ? '/usr/bin/python3' : 'python3' }: ClientOptions) {
    this.home = t3Home;
    this.command = t3Command;
    this.writable = writable;
    this.pythonCommand = pythonCommand;
  }

  async connect() {
    const runtime: Runtime = JSON.parse(await readFile(join(this.home, 'userdata/server-runtime.json'), 'utf8'));
    const origin = new URL(runtime.origin);
    if (!['127.0.0.1', 'localhost', '[::1]'].includes(origin.hostname) ||
        !['http:', 'https:'].includes(origin.protocol) || origin.username || origin.password) {
      throw new Error('Only a local T3 server is supported. Refusing to send credentials to a remote origin.');
    }
    this.origin = origin.origin;
    this.version = runtime.serverVersion;
    this.runtimeIdentity = runtimeIdentity(runtime);
    const args = ['auth', 'session', 'issue', '--base-dir', this.home,
      '--scope', 'orchestration:read'];
    if (this.writable) args.push('--scope', 'orchestration:operate');
    args.push('--ttl', '12h', '--label', 'T3 account failover', '--json');
    const auth: Session = JSON.parse(await cli(this.command, args));
    this.auth = auth;
    this.expiresAt = Date.parse(auth.expiresAt);
    try {
      const { ticket } = await this.http('/api/auth/websocket-ticket/rpc', 'POST') as { ticket: string };
      const url = new URL('/ws', this.origin);
      url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:';
      url.searchParams.set('wsTicket', ticket);
      url.searchParams.set('orchestrationProtocol', ORCHESTRATION_PROTOCOL);
      const socket = this.socket = new WebSocket(url.href);
      socket.binaryType = 'arraybuffer';
      socket.addEventListener('error', () => this.disconnect(socket, new Error('T3 connection failed.')));
      socket.addEventListener('close', () => this.disconnect(socket, new Error('T3 connection closed.')));
      socket.addEventListener('message', ({ data }) => {
        if (this.socket === socket) this.receive(data);
      });
      await waitForOpen(socket);
      this.compatibility = await inspectCapabilities(this, this.writable);
    } catch (error) {
      await this.close();
      throw error;
    }
    return this;
  }

  async http(path: string, method = 'GET'): Promise<unknown> {
    if (!this.origin || !this.auth) throw new Error('T3 is disconnected.');
    const response = await fetch(new URL(path, this.origin), {
      method, redirect: 'error', signal: AbortSignal.timeout(20_000),
      headers: { authorization: `Bearer ${this.auth.token}`, 'x-t3-orchestration-protocol': ORCHESTRATION_PROTOCOL },
    });
    if ([400, 404, 405, 406, 426].includes(response.status)) {
      throw new CompatibilityError(path, `HTTP ${response.status} for orchestration protocol ${ORCHESTRATION_PROTOCOL}`);
    }
    if (!response.ok) throw new Error(`T3 HTTP request failed (${response.status}).`);
    try { return await response.json(); }
    catch { throw new CompatibilityError(path, 'server did not return JSON'); }
  }

  receive(data: string | ArrayBuffer | Uint8Array) {
    let frames: Frame | Frame[];
    try { frames = JSON.parse(typeof data === 'string' ? data : decoder.decode(data)); } catch { return; }
    for (const frame of Array.isArray(frames) ? frames : [frames]) {
      if (!frame) continue;
      if (frame._tag === 'Ping') {
        this.socket?.send(JSON.stringify({ _tag: 'Pong' }));
        continue;
      }
      const pending = this.pending.get(String(frame.requestId));
      if (!pending || frame._tag !== 'Exit') continue;
      clearTimeout(pending.timer);
      this.pending.delete(String(frame.requestId));
      if (frame.exit?._tag === 'Success') pending.resolve(frame.exit.value);
      else {
        const cause = frame.exit?.cause;
        const reason = (Array.isArray(cause) ? cause[0] : cause)?.error?._tag ?? 'RPC failure';
        pending.reject(new RpcError(reason));
      }
    }
  }

  rpc(tag: string, payload: object = {}): Promise<unknown> {
    const socket = this.socket;
    if (socket?.readyState !== WebSocket.OPEN) return Promise.reject(new Error('T3 is disconnected.'));
    const id = String(++this.nextId);
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`T3 ${tag} timed out; any recovery command will be retried with the same ID.`));
        this.disconnect(socket, new Error('T3 connection closed.'));
      }, 45_000);
      this.pending.set(id, { resolve, reject, timer });
      try {
        socket.send(JSON.stringify({ _tag: 'Request', id, tag, payload, headers: [] }));
      } catch {
        clearTimeout(timer);
        this.pending.delete(id);
        reject(new Error('Could not send the T3 request.'));
      }
    });
  }

  private disconnect(socket: WebSocket | undefined, error: Error): void {
    if (this.socket !== socket) return;
    this.socket = undefined;
    this.rejectPending(error);
    socket?.terminate();
  }

  rejectPending(error: Error) {
    for (const pending of this.pending.values()) {
      clearTimeout(pending.timer);
      pending.reject(error);
    }
    this.pending.clear();
  }

  async requiredRead(tag: string, payload: object = {}) {
    try { return await this.rpc(tag, payload); }
    catch (error) {
      if (error instanceof RpcError && /Unknown|MethodNotFound|InvalidRequest|Schema/.test(error.tag)) {
        throw new CompatibilityError(tag, `required method rejected the request (${error.tag})`);
      }
      throw error;
    }
  }

  async getConfig() { return validateProviders(await this.requiredRead('server.getConfig')); }
  async getShell() { return validateShell(await this.http('/api/orchestration/shell')); }
  async getProjection(threadId: string) {
    const projection = validateProjection(await this.requiredRead('orchestration.getThreadProjection', { threadId }), threadId);
    const latest = projection.runs.filter(r => r.status !== 'queued' && !(r.status === 'cancelled' && !r.startedAt))
      .sort((a, b) => (Date.parse(b.completedAt ?? '') - Date.parse(a.completedAt ?? '')) || (b.ordinal ?? NaN) - (a.ordinal ?? NaN))[0];
    if (latest?.status === 'failed' && !projection.messages.some(m => m.id === latest.userMessageId) &&
        projection.turnItems.some(i => i.type === 'error' && i.runId === latest.id &&
          i.nodeId === latest.rootNodeId && i.failure?.class === 'usage_limit')) {
      const metadata = await this.readMessageMetadata(threadId, latest.id, latest.userMessageId);
      if (metadata) projection.messages.push(metadata);
    }
    return projection;
  }

  async readMessageMetadata(threadId: string, runId: string, messageId: string): Promise<MessageMetadata | null> {
    try {
      const { stdout } = await execute(this.pythonCommand, [
        fileURLToPath(new URL('../scripts/read-message-metadata.py', import.meta.url)),
        join(this.home, 'userdata/statev2.sqlite'), threadId, runId, messageId,
      ], { timeout: 5000, maxBuffer: 4000 });
      const value = JSON.parse(stdout);
      if (value?.id !== messageId || value.role !== 'user' ||
          !Object.hasOwn(value, 'idleCompaction')) return null;
      return { id: value.id, role: value.role, idleCompaction: value.idleCompaction };
    } catch { return null; } // Unknown DB layouts leave the run ineligible, never guess.
  }
  refreshProviders() { return this.requiredRead('server.refreshProviders'); }
  async releaseWriter(threadId: string, runId: string) {
    if (!this.writable) throw new Error('Writer release is disabled in read-only mode.');
    await this.requireWritableCapability('writer release');
    // T3 rejects this when a newer run superseded the stopped run. It also
    // protects other working threads that share the provider's process.
    return await this.rpc('orchestration.forceStopThread', { threadId, runId }) as WriterRelease;
  }
  async dispatch(command: ContinuationCommand) {
    if (!this.writable) throw new Error('Recovery is disabled in read-only mode.');
    await this.requireWritableCapability('dispatch');
    return this.rpc('orchestration.dispatchCommand', command);
  }
  get connected() {
    return this.compatibility?.ready && this.socket?.readyState === WebSocket.OPEN && this.expiresAt > Date.now() + 60_000;
  }

  async runtimeUnchanged() {
    try {
      const runtime: Runtime = JSON.parse(await readFile(join(this.home, 'userdata/server-runtime.json'), 'utf8'));
      return runtimeIdentity(runtime) === this.runtimeIdentity;
    } catch { return false; }
  }

  async requireWritableCapability(capability: string) {
    if (!this.compatibility?.ready || !this.compatibility.writable) {
      throw new CompatibilityError(capability, 'connection has not passed write capability validation');
    }
    if (!await this.runtimeUnchanged()) {
      const error = new Error('T3 restarted or updated; reconnecting to revalidate its recovery interface.');
      this.disconnect(this.socket, error);
      throw error;
    }
  }

  async close() {
    this.compatibility = null;
    this.disconnect(this.socket, new Error('T3 client stopped.'));
    if (this.auth) {
      const sessionId = this.auth.sessionId;
      this.auth = null;
      // A crash can leave a token active until its TTL; no token is written to disk.
      await cli(this.command, ['auth', 'session', 'revoke', '--base-dir', this.home, sessionId]).catch(() => {});
    }
  }
}
