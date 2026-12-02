export type LogEntry = { event: string; [key: string]: unknown };

export type ModelOption = { id: string; value: string | boolean };
export type ModelSelection = {
  instanceId: string;
  model: string;
  options?: ModelOption[] | Record<string, string | boolean>;
};

type OptionDescriptor = { id: string; type: string; options?: { id: string }[] };
type Model = { slug: string; capabilities?: { optionDescriptors?: OptionDescriptor[] } };
export type UsageWindow = {
  id?: string;
  kind?: string;
  label?: string;
  windowDurationMins?: number;
  usedPercent: number;
  resetsAt?: string | null;
};

export type ProviderSnapshot = {
  instanceId: string;
  driver: string;
  enabled: boolean;
  installed?: boolean;
  status?: string;
  availability?: string;
  auth?: { status?: string; type?: string; email?: string | null; workspaceId?: string | null };
  models?: Model[];
  supportedRuntimeModes?: string[];
  runtimePaths?: { homePath?: string | null };
  continuation?: { groupKey?: string };
  usageLimits?: {
    checkedAt: string;
    windows: UsageWindow[];
    unavailable?: unknown;
    credentialFingerprint?: string;
  };
};

export type ThreadSnapshot = {
  id: string;
  providerInstanceId: string;
  modelSelection: ModelSelection;
  projectId?: string;
  status?: string;
  activeRunId?: string | null;
  latestRunId?: string | null;
  runtimeMode?: string;
  lastErrorClass?: string | null;
  lastError?: string | null;
  latestRunCompletedAt?: string | null;
  pendingRuntimeRequest?: unknown;
  pendingBackgroundTasks?: unknown[];
  archivedAt?: string | null;
  deletedAt?: string | null;
  settledOverride?: string | null;
  snoozedUntil?: string | null;
  lineage?: { relationshipToParent?: string | null };
  limitRecovery?: { runId: string } | null;
  activeProviderThreadId?: string | null;
};

export type RunSnapshot = {
  id: string;
  providerInstanceId?: string;
  status: string;
  rootNodeId?: string;
  startedAt?: string | null;
  completedAt?: string | null;
  ordinal?: number;
  userMessageId: string;
};

export type Failure = { class: string; resetAt?: string | null; message?: string };
export type TurnItem = {
  id: string;
  type: string;
  status?: string;
  runId?: string;
  nodeId?: string;
  ordinal?: number;
  updatedAt?: string;
  messageId?: string;
  idleCompaction?: unknown;
  failure?: Failure;
  text?: string;
};

export type MessageMetadata = { id: string; role?: string; idleCompaction?: unknown; text?: string };
export type NativeThread = { id: string; nativeThreadRef?: { nativeId?: string } };
export type ThreadProjection = {
  thread: ThreadSnapshot;
  runs: RunSnapshot[];
  turnItems: TurnItem[];
  messages: MessageMetadata[];
  runtimeRequests: { status: string }[];
  providerThreads?: NativeThread[];
};

export type ProviderCatalog = { providers: ProviderSnapshot[] };
export type ThreadShell = { threads: ThreadSnapshot[] };

export type ContinuationCommand = {
  type: 'message.dispatch';
  commandId: string;
  messageId: string;
  threadId: string;
  text: string;
  attachments: [];
  createdBy: 'user';
  creationSource: 'mcp';
  modelSelection: ModelSelection;
  manualContinuationOfRunId: string;
  dispatchMode: { type: 'start_immediately' };
};

export type Compatibility = {
  ready: boolean;
  writable: boolean;
  protocol: string;
  serverVersion: string;
  checkedAt: string;
  refreshedAt?: string;
  checks: string[];
};
