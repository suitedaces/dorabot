import type { Config } from '../config.js';

export type ImageAttachment = {
  /** base64-encoded image data */
  data: string;
  /** MIME type, e.g. 'image/png', 'image/jpeg' */
  mediaType: string;
};

export type AudioAttachment = {
  /** base64-encoded audio data */
  data: string;
  /** MIME type, e.g. 'audio/mpeg', 'audio/ogg', 'audio/wav' */
  mediaType: string;
};

export type ProviderInputItem =
  | { type: 'skill'; name: string; path: string }
  | { type: 'mention'; name: string; path: string };

export type RunHandle = {
  /** Push a user message into the active run; returns its queue id, or false when the run has ended */
  inject(text: string, images?: ImageAttachment[], inputItems?: ProviderInputItem[]): string | false;
  /** Take a message sent mid-turn back out before its turn starts; false means it already started */
  cancelQueued?(id: string): Promise<boolean>;
  /** End the generator → SDK CLI process exits */
  close(): void;
  /** Close only if no message is waiting to start a turn; false means it stayed open (Claude SDK only) */
  idleClose?(): boolean;
  /** Whether the generator is still alive */
  readonly active: boolean;
  /** Move one running Bash command or subagent to the background; the turn carries on (Claude SDK only) */
  backgroundTask?(toolUseId: string): Promise<boolean>;
  /** End the running turn so the messages queued behind it start now */
  sendNow?(): Promise<void>;
  /** Interrupt current processing (Claude SDK only) */
  interrupt?(): Promise<void>;
  /** Change model mid-conversation (Claude SDK only) */
  setModel?(model: string): Promise<void>;
  /** Turn fast mode on/off mid-run, applies from the next turn (Claude SDK only) */
  setFastMode?(on: boolean): Promise<void>;
  /** Change effort mid-run (Claude SDK only) */
  setEffort?(level: string): Promise<void>;
  /** Change permission mode mid-run (Claude SDK only) */
  setPermissionMode?(mode: string): Promise<void>;
  /** Stop a running subagent task (Claude SDK only) */
  stopTask?(taskId: string): Promise<void>;
  /** Get MCP server status (Claude SDK only) */
  mcpServerStatus?(): Promise<unknown[]>;
  /** Reconnect an MCP server (Claude SDK only) */
  reconnectMcpServer?(name: string): Promise<void>;
  /** Toggle MCP server enabled state (Claude SDK only) */
  toggleMcpServer?(name: string, enabled: boolean): Promise<void>;
  /** Context window usage breakdown for the live run (Claude SDK only) */
  getContextUsage?(detail?: 'summary' | 'full'): Promise<ContextUsage>;
};

/** A single row of the context breakdown. */
export type ContextUsageCategory = {
  name: string;
  tokens: number;
  /** deferred rows are out-of-window tool schemas — shown for awareness, excluded from usage math */
  isDeferred?: boolean;
};

/**
 * Context window usage for a live run. `percentage` is measured against
 * `rawMaxTokens`, which is the resolved autocompact window — that may be
 * smaller than the model's hard limit (e.g. the 200K boundary on a 1M model),
 * so `percentage` can exceed 100 without the API refusing the next request.
 */
export type ContextUsage = {
  model: string;
  totalTokens: number;
  maxTokens: number;
  rawMaxTokens: number;
  percentage: number;
  categories: ContextUsageCategory[];
  /** per-tool MCP cost, so a caller can attribute the MCP category to a server */
  mcpTools: { name: string; serverName: string; tokens: number; isLoaded?: boolean }[];
};

export type ProviderRunOptions = {
  prompt: string;
  images?: ImageAttachment[];
  /** voice notes etc. — codex 0.145+ accepts audio input on models with audio modality */
  audio?: AudioAttachment[];
  inputItems?: ProviderInputItem[];
  systemPrompt: string;
  model: string;
  config: Config;
  channel?: string;
  resumeId?: string;
  cwd: string;
  env: Record<string, string>;
  maxTurns?: number;
  abortController?: AbortController;
  canUseTool?: (toolName: string, input: Record<string, unknown>, options: unknown) => Promise<unknown>;
  // Agent definitions, hooks, MCP servers - provider-specific, passed via config
  agents?: Record<string, unknown>;
  hooks?: unknown;
  mcpServer?: unknown; // in-process MCP server (Claude) or command spec (Codex)
  sandbox?: unknown;
  outputSchema?: unknown;
  /** fast mode opt-in for this run (Claude SDK only) */
  fastMode?: boolean;
  /** Called once the async message generator is ready, before SDK query starts */
  onRunReady?: (handle: RunHandle) => void;
};

// Messages emitted by providers - matches Claude SDK message format
// so the gateway and desktop don't need changes
export type ProviderMessage = {
  type: string;
  [key: string]: unknown;
};

export type ProviderAuthStatus = {
  authenticated: boolean;
  method?: 'api_key' | 'oauth';
  identity?: string;
  accountEmail?: string;
  planType?: string;
  error?: string;
  storageBackend?: 'keychain' | 'file';
  tokenHealth?: 'valid' | 'expiring' | 'expired';
  nextRefreshAt?: number;
  reconnectRequired?: boolean;
  /** Model currently configured (e.g. "claude-opus-4-7" or "gpt-5.5") */
  model?: string;
  /** Claude Code CLI version (e.g. "2.0.76") */
  cliVersion?: string;
  /** Permission mode (e.g. "default", "bypassPermissions") */
  permissionMode?: string;
};

export type ProviderQueryResult = {
  result: string;
  sessionId: string;
  usage: {
    inputTokens: number;
    outputTokens: number;
    totalCostUsd: number;
  };
};

export type ClaudeModelCatalog = {
  models: Array<{
    value: string;
    resolvedModel?: string;
    displayName: string;
    description: string;
    supportedEffortLevels?: string[];
    supportsFastMode?: boolean;
  }>;
  fastMode: { available: boolean; reason?: string };
};

export interface Provider {
  readonly name: string;

  /** Check if this provider is ready to run (binary exists, auth valid, etc.) */
  checkReady(): Promise<{ ready: boolean; reason?: string }>;

  /** Get current auth status */
  getAuthStatus(): Promise<ProviderAuthStatus>;

  /** Authenticate with an API key */
  loginWithApiKey(apiKey: string): Promise<ProviderAuthStatus>;

  /** Start OAuth flow - returns URL to open in browser */
  loginWithOAuth?(): Promise<{ authUrl: string; loginId: string }>;

  /** Wait for OAuth completion after user completes browser flow */
  completeOAuthLogin?(loginId: string): Promise<ProviderAuthStatus>;

  /** Run a query - yields SDK-compatible messages, returns final result */
  query(opts: ProviderRunOptions): AsyncGenerator<ProviderMessage, ProviderQueryResult, unknown>;

  /** Models the signed-in account can use, plus fast mode availability (Claude SDK only) */
  getModelCatalog?(): Promise<ClaudeModelCatalog>;

  /** Clear transient auth caches before re-checking status */
  invalidateAuthCache?(): Promise<void> | void;

  /** Clean up resources */
  dispose?(): Promise<void>;
}
