import { afterEach, beforeEach, expect, mock, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ProviderFailure, WINDOW_MS, type ActivationResult, type WindowStatus } from "@/windows/provider";
import { Scheduler } from "@/windows/scheduler";
import { StateStore } from "@/windows/store";
import { serveWebhook } from "@/windows/webhook";

let directory: string;
let path: string;
let store: StateStore;
let clock: number;
let schedulers: Scheduler[];
let events: string[];

const inactive = (cycleId = "one"): Extract<WindowStatus, { kind: "inactive" }> => ({
  kind: "inactive", cycleId, durationMs: WINDOW_MS, quotaAllowsActivation: true,
});
const active = (cycleId = "one"): WindowStatus => ({
  kind: "active", cycleId, resetsAt: clock + WINDOW_MS,
});

function provider(id = "codex", initial: WindowStatus = inactive(), enabled = true) {
  const state: { status: WindowStatus } = { status: initial };
  const readWindow = mock(async () => state.status);
  const activate = mock(async (cycle: string, _message: "Hello"): Promise<ActivationResult> => {
    state.status = active(cycle);
    return { kind: "submitted" };
  });
  return { id, enabled, state, readWindow, activate };
}

function scheduler(...providers: ConstructorParameters<typeof Scheduler>[0]) {
  const instance = new Scheduler(providers, store, (id, event) => events.push(`${id}:${event}`), () => clock);
  schedulers.push(instance);
  return instance;
}

beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), "window-test-"));
  path = join(directory, "test.sqlite");
  store = new StateStore(path);
  schedulers = [];
  clock = 1_800_000_000_000;
  events = [];
});

afterEach(async () => {
  await Promise.all(schedulers.map((instance) => instance.stop()));
  store.close();
  rmSync(directory, { recursive: true, force: true });
});

test("sends exactly Hello, verifies the matching countdown, and activates the next inactive cycle", async () => {
  const codex = provider();
  const service = scheduler(codex);
  await service.check();
  expect(codex.activate.mock.calls).toEqual([["one", "Hello"]]);
  expect(events).toContain("codex:countdown-verified");

  await service.check();
  clock += WINDOW_MS;
  await service.check(); // An expired timestamp alone provides no inactive-state evidence.
  expect(codex.activate).toHaveBeenCalledTimes(1);

  codex.state.status = inactive("two");
  await service.check();
  expect(codex.activate.mock.calls).toEqual([["one", "Hello"], ["two", "Hello"]]);
  expect(events.filter((event) => event === "codex:countdown-verified")).toHaveLength(2);
});

test("checks providers independently and skips disabled, active, unknown, non-five-hour, and exhausted providers", async () => {
  const eligible = provider("eligible");
  const disabled = provider("disabled", inactive(), false);
  const running = provider("running", active());
  const unknown = provider("unknown", { kind: "unknown", reason: "inactive-state-unavailable" });
  const wrongLength = provider("wrong-length", { ...inactive(), durationMs: WINDOW_MS - 1 });
  const exhausted = provider("exhausted", { kind: "inactive", cycleId: "quota", durationMs: WINDOW_MS, quotaAllowsActivation: false });
  const unavailable = provider("unavailable");
  unavailable.readWindow.mockRejectedValueOnce(new Error("credential-shaped upstream error"));
  await scheduler(eligible, disabled, running, unknown, wrongLength, exhausted, unavailable).check();

  expect(eligible.activate).toHaveBeenCalledTimes(1);
  expect(disabled.readWindow).not.toHaveBeenCalled();
  for (const blocked of [disabled, running, unknown, wrongLength, exhausted, unavailable]) {
    expect(blocked.activate).not.toHaveBeenCalled();
  }
  expect(events).toContain("unavailable:unavailable");
  expect(events.join()).not.toContain("credential-shaped");
});

test("coalesces concurrent checks and polls for delayed verification without resending", async () => {
  const codex = provider();
  const canFinish = Promise.withResolvers<ActivationResult>();
  const entered = Promise.withResolvers<void>();
  codex.activate.mockImplementationOnce(() => {
    entered.resolve();
    return canFinish.promise;
  });
  const service = scheduler(codex);
  const first = service.check();
  await entered.promise;
  const concurrent = [service.check(), service.check(codex.id)];
  canFinish.resolve({ kind: "submitted" });
  await Promise.all([first, ...concurrent, service.check()]);
  expect(codex.activate).toHaveBeenCalledTimes(1);
  expect(events).not.toContain("codex:countdown-verified");

  codex.state.status = active("unrelated");
  await service.check();
  expect(events).not.toContain("codex:countdown-verified");

  codex.state.status = active();
  await service.check();
  expect(events).toContain("codex:countdown-verified");
});

test("backs off status failures exponentially, including across restarts", async () => {
  const codex = provider();
  codex.readWindow
    .mockRejectedValueOnce(new Error("connection reset"))
    .mockRejectedValueOnce(new ProviderFailure("authentication"));
  const first = scheduler(codex);
  await first.check();
  await first.check();
  expect(codex.readWindow).toHaveBeenCalledTimes(1);
  clock += 60_000;
  await first.check();
  expect(codex.readWindow).toHaveBeenCalledTimes(2);
  expect(events).toContain("codex:authentication");
  await first.stop();
  store.close();
  store = new StateStore(path);

  const restarted = scheduler(codex);
  clock += 119_999;
  await restarted.check();
  expect(codex.readWindow).toHaveBeenCalledTimes(2);
  clock += 1;
  await restarted.check();
  expect(codex.activate).toHaveBeenCalledTimes(1);
});

test("honors retry-after for definite rate-limit rejections and checks the window again before retrying", async () => {
  const codex = provider();
  codex.activate.mockResolvedValueOnce({ kind: "rejected", failure: new ProviderFailure("rate-limit", 180_000) });
  const instance = scheduler(codex);
  await instance.check();
  clock += 179_999;
  await instance.check();
  expect(codex.readWindow).toHaveBeenCalledTimes(1);

  codex.state.status = active();
  clock += 1;
  await instance.check();
  expect(codex.activate).toHaveBeenCalledTimes(1);
  expect(events).not.toContain("codex:countdown-verified");

  codex.state.status = inactive();
  await instance.check();
  expect(codex.activate).toHaveBeenCalledTimes(2);
  expect(events).toContain("codex:countdown-verified");
});

test("reconciles an ambiguous submission after restart without resending for that cycle", async () => {
  const codex = provider();
  codex.activate.mockRejectedValueOnce(new Error("connection lost after dispatch"));
  const first = scheduler(codex);
  await first.check();
  expect(events).toContain("codex:submission-unconfirmed");
  await first.stop();
  store.close();
  store = new StateStore(path);

  const restarted = scheduler(codex);
  clock += 60_000;
  await restarted.check();
  expect(codex.activate).toHaveBeenCalledTimes(1);
  codex.state.status = active();
  await restarted.check();
  expect(events).toContain("codex:countdown-verified");

  codex.state.status = inactive("next");
  await restarted.check();
  expect(codex.activate.mock.calls).toEqual([["one", "Hello"], ["next", "Hello"]]);
});

test("releases the service lock after process death and preserves its committed claim", async () => {
  expect(() => new StateStore(path)).toThrow("Could not acquire scheduler state lock");
  store.close();
  const script = `import { StateStore } from "./src/windows/store"; const store = new StateStore(process.argv[1]!); if (!store.claim("codex", "one")) process.exit(3); process.kill(process.pid, "SIGKILL");`;
  const child = Bun.spawnSync([process.execPath, "--eval", script, path]);
  expect(child.signalCode).toBe("SIGKILL");
  store = new StateStore(path);
  const codex = provider();
  await scheduler(codex).check();
  expect(codex.activate).not.toHaveBeenCalled();

  codex.state.status = inactive("two");
  await schedulers[0]!.check();
  expect(codex.activate.mock.calls).toEqual([["two", "Hello"]]);
});

test("runs repeated background checks without webhook calls", async () => {
  const codex = provider("codex", active());
  const service = scheduler(codex);
  const checked = Promise.withResolvers<void>();
  const repeated = Promise.withResolvers<void>();
  codex.readWindow.mockImplementationOnce(async () => {
    checked.resolve();
    return active();
  }).mockImplementationOnce(async () => {
    repeated.resolve();
    return inactive("two");
  });
  service.start(15);
  await checked.promise;
  await repeated.promise;
  await service.check("codex");
  expect(codex.activate.mock.calls).toEqual([["two", "Hello"]]);
});

test("authenticates real HTTP webhook requests and checks only the requested providers", async () => {
  const first = provider("first");
  const second = provider("second");
  const token = "valid_test_token_with_32_characters";
  const service = scheduler(first, second);
  const server = serveWebhook(service, token, 0);
  const post = (path: string, suppliedToken?: string, method = "POST") => fetch(new URL(path, server.url), {
    method,
    headers: suppliedToken ? { Authorization: `Bearer ${suppliedToken}` } : undefined,
  });
  try {
    expect((await post("/webhook/first")).status).toBe(401);
    expect((await post("/webhook/first", "wrong")).status).toBe(401);
    expect((await post("/webhook/first", token, "GET")).status).toBe(405);
    expect((await post("/webhook/missing", token)).status).toBe(404);
    expect(first.readWindow).not.toHaveBeenCalled();
    expect(second.readWindow).not.toHaveBeenCalled();

    const called = Promise.withResolvers<void>();
    first.readWindow.mockImplementationOnce(async () => {
      called.resolve();
      return first.state.status;
    });
    expect((await post("/webhook/first", token)).status).toBe(202);
    await called.promise;
    expect(second.readWindow).not.toHaveBeenCalled();

    const all = Promise.withResolvers<void>();
    second.readWindow.mockImplementationOnce(async () => {
      all.resolve();
      return second.state.status;
    });
    expect((await post("/webhook", token)).status).toBe(202);
    await all.promise;
    await service.check();
    expect(first.activate.mock.calls).toEqual([["one", "Hello"]]);
    expect(second.activate.mock.calls).toEqual([["one", "Hello"]]);
  } finally {
    await server.stop(true);
  }
});
