import { query } from '@anthropic-ai/claude-agent-sdk';
import { readFileSync, writeFileSync, existsSync, mkdirSync, chmodSync } from 'node:fs';
import { execFile, execSync, spawn } from 'node:child_process';
import { randomBytes, createHash, randomUUID } from 'node:crypto';
import { dirname } from 'node:path';
import { homedir } from 'node:os';
import type { Provider, ProviderRunOptions, ProviderMessage, ProviderAuthStatus, ProviderQueryResult, RunHandle, ClaudeModelCatalog } from './types.js';
import { guardImages } from './image-guard.js';
import { DORABOT_DIR, CLAUDE_KEY_PATH, CLAUDE_OAUTH_PATH } from '../workspace.js';
import { cleanEnvForSdk } from '../sdk-env.js';
import { getSecretStorageBackend, keychainDelete, keychainLoad, keychainStore, type SecretStorageBackend } from '../auth/keychain.js';
import { canReuseAccessTokenAfterRefreshFailure } from './oauth-refresh.js';
import { claudeUsageFromRateLimitInfo, getProviderUsage, setProviderUsage } from './usage.js';

// ── Node binary resolution ──────────────────────────────────────────
// Electron apps get a minimal PATH. Resolve the full path to node once at startup
// so the SDK can spawn its CLI subprocess regardless of PATH state.
let _nodeBinary: string | null = null;
function resolveNodeBinary(): string {
  if (_nodeBinary) return _nodeBinary;

  // 1. If current process IS node (not Electron), use its path directly
  if (!process.versions.electron && process.execPath) {
    _nodeBinary = process.execPath;
    console.log(`[claude] node binary (execPath): ${_nodeBinary}`);
    return _nodeBinary;
  }

  // 2. Try resolving from login shell (handles nvm, fnm, volta, homebrew)
  try {
    const shell = process.env.SHELL || '/bin/zsh';
    _nodeBinary = execSync(`${shell} -lc 'command -v node'`, {
      timeout: 5000,
      encoding: 'utf-8',
    }).trim();
    if (_nodeBinary && existsSync(_nodeBinary)) {
      console.log(`[claude] node binary (shell): ${_nodeBinary}`);
      return _nodeBinary;
    }
  } catch { /* continue */ }

  // 3. Check common locations
  const candidates = [
    '/usr/local/bin/node',
    '/opt/homebrew/bin/node',
    `${process.env.HOME}/.nvm/current/bin/node`,
    `${process.env.HOME}/.fnm/current/bin/node`,
    `${process.env.HOME}/.volta/bin/node`,
  ];
  // Also check nvm versioned paths
  try {
    const nvmDir = process.env.NVM_DIR || `${process.env.HOME}/.nvm`;
    const defaultAlias = `${nvmDir}/alias/default`;
    if (existsSync(defaultAlias)) {
      const version = readFileSync(defaultAlias, 'utf-8').trim();
      candidates.unshift(`${nvmDir}/versions/node/${version}/bin/node`);
    }
  } catch { /* ignore */ }

  for (const c of candidates) {
    if (existsSync(c)) {
      _nodeBinary = c;
      console.log(`[claude] node binary (fallback): ${_nodeBinary}`);
      return _nodeBinary;
    }
  }

  // 4. Last resort: just "node" and hope PATH is fixed elsewhere
  _nodeBinary = 'node';
  console.log('[claude] node binary: using bare "node" (not resolved)');
  return _nodeBinary;
}

// ── File paths ──────────────────────────────────────────────────────
const KEY_FILE = CLAUDE_KEY_PATH;
const OAUTH_FILE = CLAUDE_OAUTH_PATH;
const KEYCHAIN_API_KEY_ACCOUNT = 'anthropic-api-key';
const KEYCHAIN_OAUTH_ACCOUNT = 'anthropic-oauth';
const REFRESH_LEAD_MS = 30 * 60 * 1000;

// ── OAuth constants (same as Claude Code CLI) ───────────────────────
const OAUTH_CLIENT_ID = '9d1c250a-e61b-44d9-88ed-5944d1962f5e';
const OAUTH_AUTHORIZE_URL = 'https://claude.ai/oauth/authorize';
const OAUTH_TOKEN_URL = 'https://console.anthropic.com/v1/oauth/token';
const OAUTH_REDIRECT_URI = 'https://console.anthropic.com/oauth/code/callback';
const OAUTH_SCOPES = 'user:inference user:profile';

// ── API key helpers ─────────────────────────────────────────────────
function loadPersistedKey(): string | undefined {
  const keychainValue = keychainLoad(KEYCHAIN_API_KEY_ACCOUNT);
  if (keychainValue) return keychainValue;
  try {
    if (existsSync(KEY_FILE)) {
      const key = readFileSync(KEY_FILE, 'utf-8').trim();
      if (key) return key;
    }
  } catch { /* ignore */ }
  return undefined;
}

function persistKey(apiKey: string): void {
  const storedInKeychain = keychainStore(KEYCHAIN_API_KEY_ACCOUNT, apiKey);
  if (storedInKeychain) return;
  try {
    mkdirSync(DORABOT_DIR, { recursive: true });
    writeFileSync(KEY_FILE, apiKey, { mode: 0o600 });
    chmodSync(KEY_FILE, 0o600);
  } catch (err) {
    console.error('[claude] failed to persist API key:', err);
  }
}

function clearPersistedKey(): void {
  keychainDelete(KEYCHAIN_API_KEY_ACCOUNT);
  try {
    if (existsSync(KEY_FILE)) writeFileSync(KEY_FILE, '', { mode: 0o600 });
  } catch { /* ignore */ }
}

function getApiKey(): string | undefined {
  return process.env.ANTHROPIC_API_KEY || loadPersistedKey();
}

async function validateApiKey(apiKey: string): Promise<{ valid: boolean; error?: string }> {
  try {
    const res = await fetch('https://api.anthropic.com/v1/models', {
      method: 'GET',
      headers: {
        'x-api-key': apiKey,
        'anthropic-version': '2023-06-01',
      },
    });
    if (res.status === 200) return { valid: true };
    if (res.status === 401) return { valid: false, error: 'Invalid API key' };
    if (res.status === 403) return { valid: false, error: 'API key lacks permissions' };
    return { valid: false, error: `Unexpected status ${res.status}` };
  } catch (err) {
    return { valid: false, error: err instanceof Error ? err.message : 'Network error' };
  }
}

// ── OAuth token persistence ─────────────────────────────────────────
type OAuthTokens = {
  access_token: string;
  refresh_token: string;
  expires_at: number; // ms since epoch
};

let nextRefreshAt: number | null = null;
let refreshTimer: ReturnType<typeof setTimeout> | null = null;
let reconnectRequired = false;
// Consecutive refresh failures. Drives the retry backoff; reset on any success.
let refreshFailureStreak = 0;
// Whether the last refresh failure came from the token endpoint rejecting us rather than
// from the request never reaching it. Only a rejection is evidence of an auth problem.
let lastRefreshRejected = false;
// Set once per outage when the backoff first reaches its ceiling, so a long offline
// stretch surfaces one notification rather than one per retry. Cleared on success.
let refreshCapNotified = false;
const REFRESH_RETRY_BASE_MS = 30_000;
const REFRESH_RETRY_MAX_MS = 10 * 60 * 1000;
let lastAuthRequiredEmit = 0;
const AUTH_REQUIRED_COOLDOWN_MS = 60_000;
const authRequiredListeners = new Set<(reason: string) => void>();

function emitAuthRequired(reason: string): void {
  reconnectRequired = true;
  const now = Date.now();
  if (now - lastAuthRequiredEmit < AUTH_REQUIRED_COOLDOWN_MS) return;
  lastAuthRequiredEmit = now;
  for (const listener of authRequiredListeners) {
    try {
      listener(reason);
    } catch {
      // ignore listener errors
    }
  }
}

export function onClaudeAuthRequired(listener: (reason: string) => void): () => void {
  authRequiredListeners.add(listener);
  return () => authRequiredListeners.delete(listener);
}

export function getClaudeTokenState(): {
  storageBackend: SecretStorageBackend;
  tokenHealth: 'valid' | 'expiring' | 'expired';
  nextRefreshAt?: number;
  reconnectRequired: boolean;
} {
  const tokens = loadOAuthTokens();
  return {
    storageBackend: getSecretStorageBackend(),
    tokenHealth: tokenHealth(tokens),
    nextRefreshAt: nextRefreshAt || undefined,
    reconnectRequired,
  };
}

function loadOAuthTokens(): OAuthTokens | null {
  const raw = keychainLoad(KEYCHAIN_OAUTH_ACCOUNT);
  if (raw) {
    try {
      return JSON.parse(raw) as OAuthTokens;
    } catch {
      // fall through to file
    }
  }
  try {
    if (existsSync(OAUTH_FILE)) {
      return JSON.parse(readFileSync(OAUTH_FILE, 'utf-8'));
    }
  } catch { /* ignore */ }
  return null;
}

function persistOAuthTokens(tokens: OAuthTokens): void {
  reconnectRequired = false;
  const savedToKeychain = keychainStore(KEYCHAIN_OAUTH_ACCOUNT, JSON.stringify(tokens));
  if (savedToKeychain) {
    scheduleTokenRefresh(tokens);
    return;
  }
  try {
    mkdirSync(DORABOT_DIR, { recursive: true });
    writeFileSync(OAUTH_FILE, JSON.stringify(tokens), { mode: 0o600 });
    chmodSync(OAUTH_FILE, 0o600);
    scheduleTokenRefresh(tokens);
  } catch (err) {
    console.error('[claude] failed to persist OAuth tokens:', err);
  }
}

function clearOAuthTokens(): void {
  keychainDelete(KEYCHAIN_OAUTH_ACCOUNT);
  nextRefreshAt = null;
  if (refreshTimer) {
    clearTimeout(refreshTimer);
    refreshTimer = null;
  }
  try {
    if (existsSync(OAUTH_FILE)) writeFileSync(OAUTH_FILE, '', { mode: 0o600 });
  } catch { /* ignore */ }
}

function tokenHealth(tokens: OAuthTokens | null): 'valid' | 'expiring' | 'expired' {
  if (!tokens) return 'expired';
  if (Date.now() >= tokens.expires_at) return 'expired';
  if (Date.now() >= tokens.expires_at - REFRESH_LEAD_MS) return 'expiring';
  return 'valid';
}

/** Refresh the access token using the refresh token */
async function refreshAccessToken(refreshToken: string): Promise<OAuthTokens | null> {
  try {
    const res = await fetch(OAUTH_TOKEN_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        grant_type: 'refresh_token',
        refresh_token: refreshToken,
        client_id: OAUTH_CLIENT_ID,
      }),
    });
    if (!res.ok) {
      console.error(`[claude] token refresh failed: ${res.status}`);
      lastRefreshRejected = res.status === 400 || res.status === 401 || res.status === 403;
      return null;
    }
    lastRefreshRejected = false;
    const data = await res.json() as { access_token: string; refresh_token?: string; expires_in?: number };
    const tokens: OAuthTokens = {
      access_token: data.access_token,
      refresh_token: data.refresh_token || refreshToken,
      expires_at: Date.now() + ((data.expires_in || 28800) * 1000),
    };
    persistOAuthTokens(tokens);
    reconnectRequired = false;
    return tokens;
  } catch (err) {
    // Network-class failure (offline, DNS not up yet after a wake, captive portal). This
    // is not an auth problem and must not raise authRequired: the retry schedule will
    // recover on its own, and raising it here means a desktop notification and sound
    // every time a sleeping machine wakes without a network.
    console.error('[claude] token refresh error:', err);
    lastRefreshRejected = false;
    return null;
  }
}

// Single-flight refresh. The token endpoint rotates the refresh_token, so a
// second concurrent POST carrying the same one is rejected with 400. Without
// this, a chat turn and a subagent turn starting together race and one of them
// permanently poisons the stored credential.
let inflightRefresh: Promise<OAuthTokens | null> | null = null;

function refreshAccessTokenShared(refreshToken: string): Promise<OAuthTokens | null> {
  if (inflightRefresh) return inflightRefresh;
  inflightRefresh = refreshAccessToken(refreshToken).finally(() => {
    inflightRefresh = null;
  });
  return inflightRefresh;
}

/**
 * Arm the next token refresh.
 *
 * Pass `retryDelayMs` to re-arm after a failure instead of scheduling off the
 * token's expiry. A refresh failure must never leave the process with no timer
 * armed: the common causes are transient (DNS is not up yet on wake from sleep,
 * captive portal, brief offline) and recovering from them used to require the
 * user to quit and relaunch the app.
 */
function scheduleTokenRefresh(tokens: OAuthTokens, retryDelayMs?: number): void {
  if (refreshTimer) {
    clearTimeout(refreshTimer);
    refreshTimer = null;
  }

  const runAt = retryDelayMs !== undefined
    ? Date.now() + retryDelayMs
    : Math.max(Date.now() + 1_000, tokens.expires_at - REFRESH_LEAD_MS);
  nextRefreshAt = runAt;
  const delay = runAt - Date.now();
  refreshTimer = setTimeout(async () => {
    refreshTimer = null;
    const latest = loadOAuthTokens();
    if (!latest) {
      emitAuthRequired('Missing OAuth tokens');
      nextRefreshAt = null;
      return;
    }
    // ensureOAuthToken() may have refreshed while this timer was pending.
    if (tokenHealth(latest) === 'valid') {
      refreshFailureStreak = 0;
      refreshCapNotified = false;
      scheduleTokenRefresh(latest);
      return;
    }
    const refreshed = await refreshAccessTokenShared(latest.refresh_token);
    if (refreshed) {
      refreshFailureStreak = 0;
      refreshCapNotified = false;
      scheduleTokenRefresh(refreshed);
      return;
    }
    // Keep trying. The refresh token outlives the access token, so a failure
    // here is almost always the network rather than a dead credential.
    refreshFailureStreak++;
    const backoff = Math.min(
      REFRESH_RETRY_BASE_MS * 2 ** (refreshFailureStreak - 1),
      REFRESH_RETRY_MAX_MS,
    );
    console.log(
      `[claude] token refresh failed (attempt ${refreshFailureStreak}), retrying in ${Math.round(backoff / 1000)}s`,
    );
    // only rejected credentials require reconnect
    if (lastRefreshRejected && refreshFailureStreak >= 3) {
      emitAuthRequired('OAuth refresh rejected, still retrying in background');
    } else if (backoff >= REFRESH_RETRY_MAX_MS && !refreshCapNotified) {
      refreshCapNotified = true;
      console.warn('[claude] OAuth refresh is still unavailable; background retries will continue');
    }
    scheduleTokenRefresh(latest, backoff);
  }, delay);
  refreshTimer.unref?.();
}

/**
 * Write the credential for `method` into an env object destined for an SDK
 * subprocess, clearing the competing one so behaviour does not depend on a
 * precedence order that lives in the CLI binary rather than the SDK.
 *
 * Shared by query() and verifyAuth() on purpose. verifyAuth() used to call the
 * SDK with no env at all, so it inherited process.env while real runs received
 * the cached login-shell snapshot. It could therefore pass against a credential
 * that no real session would ever see, and report healthy while every chat
 * failed. A health check has to exercise the same path as the thing it checks.
 */
function applyAuthEnv(env: Record<string, string>, method: AuthMethod, freshToken?: string | null): void {
  if (method === 'api_key') {
    const key = getApiKey();
    if (key) env.ANTHROPIC_API_KEY = key;
    delete env.CLAUDE_CODE_OAUTH_TOKEN;
    return;
  }
  if (method === 'dorabot_oauth') {
    const stored = loadOAuthTokens();
    const token = freshToken || (stored && Date.now() < stored.expires_at
      ? stored.access_token
      : undefined);
    if (token) env.CLAUDE_CODE_OAUTH_TOKEN = token;
    else delete env.CLAUDE_CODE_OAUTH_TOKEN;
    delete env.ANTHROPIC_API_KEY;
    return;
  }
  if (method === 'cli_keychain') {
    // The CLI owns and refreshes this credential. Deliberately do not override it with
    // dorabot's token: they can be different accounts, and silently switching which one
    // is billed is worse than the expiry it would fix. Clear snapshot credentials so
    // they cannot shadow the keychain.
    delete env.CLAUDE_CODE_OAUTH_TOKEN;
    delete env.ANTHROPIC_API_KEY;
  }
}

/** Ensure we have a valid access token, refreshing if needed. Sets CLAUDE_CODE_OAUTH_TOKEN env. */
async function ensureOAuthToken(): Promise<string | null> {
  const tokens = loadOAuthTokens();
  if (!tokens) return null;

  if (Date.now() > tokens.expires_at - 300_000) {
    console.log('[claude] access token expired or expiring, refreshing...');
    const refreshed = await refreshAccessTokenShared(tokens.refresh_token);
    if (!refreshed) {
      if (lastRefreshRejected) emitAuthRequired('OAuth token expired');
      // Arm a background retry so recovery does not require an app restart, but only
      // if nothing is armed already. This runs at the top of every turn, so re-arming
      // unconditionally would clear the pending retry each time a user sends a message
      // and the background timer would never fire while they are actively chatting.
      // The streak is deliberately not touched here: it counts consecutive retry
      // cycles, and incrementing it per turn pins the backoff at its ceiling, which
      // makes recovery slower the more the user types.
      if (!refreshTimer) scheduleTokenRefresh(tokens, REFRESH_RETRY_BASE_MS);
      if (canReuseAccessTokenAfterRefreshFailure(tokens.expires_at, lastRefreshRejected)) {
        process.env.CLAUDE_CODE_OAUTH_TOKEN = tokens.access_token;
        return tokens.access_token;
      }
      return null;
    }
    refreshFailureStreak = 0;
    refreshCapNotified = false;
    scheduleTokenRefresh(refreshed);
    process.env.CLAUDE_CODE_OAUTH_TOKEN = refreshed.access_token;
    return refreshed.access_token;
  }

  scheduleTokenRefresh(tokens);
  process.env.CLAUDE_CODE_OAUTH_TOKEN = tokens.access_token;
  return tokens.access_token;
}

// ── PKCE helpers ────────────────────────────────────────────────────
function generateCodeVerifier(): string {
  return randomBytes(32).toString('base64url');
}

function generateCodeChallenge(verifier: string): string {
  return createHash('sha256').update(verifier).digest('base64url');
}

// ── CLI auth detection ──────────────────────────────────────────────

// resolved once at startup, never blocks the event loop again
let _cliHasAuth: boolean | null = null;

/** Check if the Claude CLI has its own valid auth. Cached after first call. */
function cliHasOwnAuth(): boolean {
  if (_cliHasAuth !== null) return _cliHasAuth;
  try {
    const raw = execSync('claude auth status', {
      timeout: 5000,
      stdio: ['pipe', 'pipe', 'pipe'],
      env: { ...process.env, CLAUDECODE: '' },
    }).toString().trim();
    const data = JSON.parse(raw);
    _cliHasAuth = data?.loggedIn === true;
  } catch {
    _cliHasAuth = false;
  }
  console.log(`[claude] CLI has own auth: ${_cliHasAuth}`);
  return _cliHasAuth;
}

// ── Auth method enum ────────────────────────────────────────────────

export type AuthMethod = 'api_key' | 'cli_keychain' | 'dorabot_oauth' | 'none';

/** Determine which auth method will be used (no side effects) */
export function getActiveAuthMethod(): AuthMethod {
  if (getApiKey()) return 'api_key';
  if (cliHasOwnAuth()) return 'cli_keychain';
  const tokens = loadOAuthTokens();
  if (tokens?.access_token) return 'dorabot_oauth';
  return 'none';
}

/** Check if dorabot's OAuth token is expired or expiring soon */
export function isOAuthTokenExpired(): boolean {
  const tokens = loadOAuthTokens();
  if (!tokens) return true;
  return Date.now() > tokens.expires_at - 300_000;
}

// ── Detection helpers (exported for gateway provider.detect) ────────

/** Check if we have persisted OAuth tokens (doesn't validate them) */
export function hasOAuthTokens(): boolean {
  const tokens = loadOAuthTokens();
  return !!tokens?.access_token;
}

export async function isClaudeInstalled(): Promise<boolean> {
  return new Promise((resolve) => {
    execFile('claude', ['--version'], { timeout: 15000 }, (err) => {
      resolve(!err);
    });
  });
}

export { getApiKey };

// ── Provider ────────────────────────────────────────────────────────

export class ClaudeProvider implements Provider {
  readonly name = 'claude';
  private _cachedAuth: ProviderAuthStatus | null = null;
  // PKCE state for in-flight OAuth
  private _pkceVerifier: string | null = null;
  private _pkceState: string | null = null;
  private _pkceLoginId: string | null = null;

  constructor() {
    if (!process.env.ANTHROPIC_API_KEY) {
      const saved = loadPersistedKey();
      if (saved) process.env.ANTHROPIC_API_KEY = saved;
    }
    // only set env token if CLI can't handle auth itself.
    // CLI subprocess prioritizes env var over its own keychain, and the env
    // token can't be refreshed mid-run.
    const method = getActiveAuthMethod();
    if (method === 'dorabot_oauth') {
      const tokens = loadOAuthTokens();
      if (tokens?.access_token) {
        process.env.CLAUDE_CODE_OAUTH_TOKEN = tokens.access_token;
        scheduleTokenRefresh(tokens);
      }
    }
    console.log(`[claude] auth method: ${method}`);
  }

  async checkReady(): Promise<{ ready: boolean; reason?: string }> {
    const status = await this.getAuthStatus();
    if (!status.authenticated) {
      return { ready: false, reason: status.error || 'Not authenticated.' };
    }
    return { ready: true };
  }

  async getAuthStatus(): Promise<ProviderAuthStatus> {
    const method = getActiveAuthMethod();
    if (this._cachedAuth && (method === 'api_key' || method === 'cli_keychain')) {
      return this._cachedAuth;
    }
    switch (method) {
      case 'api_key': {
        const v = await validateApiKey(getApiKey()!);
        if (v.valid) {
          this._cachedAuth = {
            authenticated: true,
            method: 'api_key',
            identity: 'Anthropic API key',
            storageBackend: getSecretStorageBackend(),
          };
          return this._cachedAuth;
        }
        return {
          authenticated: false,
          method: 'api_key',
          error: v.error,
          storageBackend: getSecretStorageBackend(),
        };
      }
      case 'cli_keychain':
        this._cachedAuth = {
          authenticated: true,
          method: 'oauth',
          identity: 'Claude CLI (keychain)',
          storageBackend: 'keychain',
          tokenHealth: 'valid',
        };
        return this._cachedAuth;
      case 'dorabot_oauth': {
        const token = await ensureOAuthToken();
        const tokens = loadOAuthTokens();
        const tokenState = getClaudeTokenState();
        if (token) {
          this._cachedAuth = {
            authenticated: true,
            method: 'oauth',
            identity: 'Claude subscription',
            storageBackend: tokenState.storageBackend,
            tokenHealth: tokenHealth(tokens),
            nextRefreshAt: tokenState.nextRefreshAt,
            reconnectRequired: tokenState.reconnectRequired,
          };
          return this._cachedAuth;
        }
        const needsReconnect = tokenState.reconnectRequired;
        return {
          authenticated: false,
          method: 'oauth',
          error: needsReconnect
            ? 'OAuth token expired. Re-authentication required.'
            : 'OAuth token refresh is temporarily unavailable.',
          storageBackend: tokenState.storageBackend,
          tokenHealth: tokenState.tokenHealth,
          nextRefreshAt: tokenState.nextRefreshAt,
          reconnectRequired: needsReconnect,
        };
      }
      default:
        return {
          authenticated: false,
          error: 'Not authenticated. Sign in with your Claude account or provide an API key.',
          storageBackend: getSecretStorageBackend(),
          tokenHealth: 'expired',
        };
    }
  }

  async loginWithApiKey(apiKey: string): Promise<ProviderAuthStatus> {
    const v = await validateApiKey(apiKey);
    if (!v.valid) {
      return { authenticated: false, method: 'api_key', error: v.error };
    }
    process.env.ANTHROPIC_API_KEY = apiKey;
    persistKey(apiKey);
    reconnectRequired = false;
    this._cachedAuth = {
      authenticated: true,
      method: 'api_key',
      identity: 'Anthropic API key',
      storageBackend: getSecretStorageBackend(),
    };
    return this._cachedAuth;
  }

  /**
   * Start OAuth PKCE flow. Returns the authorization URL for the user to open.
   * The user will authorize, get redirected, and paste the auth code back.
   */
  async loginWithOAuth(): Promise<{ authUrl: string; loginId: string }> {
    const loginId = `claude-oauth-${Date.now()}`;
    const codeVerifier = generateCodeVerifier();
    const codeChallenge = generateCodeChallenge(codeVerifier);
    const state = randomBytes(32).toString('hex');

    this._pkceVerifier = codeVerifier;
    this._pkceState = state;
    this._pkceLoginId = loginId;

    const params = new URLSearchParams({
      response_type: 'code',
      client_id: OAUTH_CLIENT_ID,
      redirect_uri: OAUTH_REDIRECT_URI,
      scope: OAUTH_SCOPES,
      state,
      code_challenge: codeChallenge,
      code_challenge_method: 'S256',
    });

    const authUrl = `${OAUTH_AUTHORIZE_URL}?${params}`;
    return { authUrl, loginId };
  }

  /**
   * Complete OAuth by exchanging the auth code for tokens.
   * The loginId is the code#state string the user pastes from the callback page.
   */
  async completeOAuthLogin(loginId: string): Promise<ProviderAuthStatus> {
    if (!this._pkceVerifier || !this._pkceState) {
      return { authenticated: false, error: 'No pending OAuth flow. Start login first.' };
    }

    const parts = loginId.split('#');
    const code = parts[0];
    const returnedState = parts[1];

    if (!code) {
      return { authenticated: false, error: 'Invalid auth code.' };
    }

    if (returnedState && returnedState !== this._pkceState) {
      return { authenticated: false, error: 'OAuth state mismatch, please retry authorization.' };
    }

    try {
      const res = await fetch(OAUTH_TOKEN_URL, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          grant_type: 'authorization_code',
          code,
          state: returnedState || this._pkceState || '',
          redirect_uri: OAUTH_REDIRECT_URI,
          client_id: OAUTH_CLIENT_ID,
          code_verifier: this._pkceVerifier,
        }),
      });

      if (!res.ok) {
        const body = await res.text();
        console.error(`[claude] token exchange failed: ${res.status} ${body}`);
        // don't clear PKCE state — let user retry with a new code
        return { authenticated: false, error: `Token exchange failed (${res.status})` };
      }

      const data = await res.json() as { access_token: string; refresh_token: string; expires_in?: number };

      const tokens: OAuthTokens = {
        access_token: data.access_token,
        refresh_token: data.refresh_token,
        expires_at: Date.now() + ((data.expires_in || 28800) * 1000),
      };

      persistOAuthTokens(tokens);
      process.env.CLAUDE_CODE_OAUTH_TOKEN = tokens.access_token;
      scheduleTokenRefresh(tokens);

      this._pkceVerifier = null;
      this._pkceState = null;
      this._pkceLoginId = null;

      reconnectRequired = false;
      this._cachedAuth = {
        authenticated: true,
        method: 'oauth',
        identity: 'Claude subscription',
        storageBackend: getSecretStorageBackend(),
        tokenHealth: tokenHealth(tokens),
        nextRefreshAt: nextRefreshAt || undefined,
      };
      return this._cachedAuth;
    } catch (err) {
      return { authenticated: false, error: err instanceof Error ? err.message : 'Token exchange failed' };
    }
  }

  invalidateAuthCache(): void {
    this._cachedAuth = null;
    _cliHasAuth = null;
  }

  /**
   * Verify auth by running a real SDK test query.
   * This is the most definitive check — if the model responds, auth is valid.
   * Uses the same pattern as automaker's verify-claude-auth endpoint.
   */
  // starts the cli without sending a prompt: no tokens spent. the fastMode opt-in
  // makes init report real availability instead of sdk_opt_in_required.
  async getModelCatalog(): Promise<ClaudeModelCatalog> {
    const method = getActiveAuthMethod();
    const oauthToken = method === 'dorabot_oauth' ? await ensureOAuthToken() : null;
    const env = cleanEnvForSdk();
    applyAuthEnv(env, method, oauthToken);

    let release!: () => void;
    const held = new Promise<void>(r => { release = r; });
    async function* idle(): AsyncGenerator<never, void, unknown> { await held; }

    const q = query({
      prompt: idle() as any,
      options: { env, cwd: homedir(), persistSession: false, settings: { fastMode: true } },
    });
    try {
      const init = await q.initializationResult();
      const models = await q.supportedModels();
      return {
        models: models.map(m => ({
          value: m.value,
          resolvedModel: m.resolvedModel,
          displayName: m.displayName,
          description: m.description,
          supportedEffortLevels: m.supportedEffortLevels,
          supportsFastMode: m.supportsFastMode,
        })),
        fastMode: { available: init.fast_mode_state !== 'off', reason: init.fast_mode_disabled_reason },
      };
    } finally {
      release();
      q.close();
    }
  }

  async verifyAuth(): Promise<{ authenticated: boolean; authType?: string; error?: string }> {
    const AUTH_ERROR_PATTERNS = [
      'oauth token revoked', 'please run /login', 'token revoked',
      'invalid_api_key', 'authentication_error', 'unauthorized',
      'not authenticated', 'authentication failed', 'invalid api key',
    ];
    const BILLING_PATTERNS = [
      'credit balance is too low', 'insufficient credits', 'payment required',
    ];
    const RATE_LIMIT_PATTERNS = [
      'rate limit', 'rate_limit', 'limit reached',
    ];

    const containsPattern = (text: string, patterns: string[]): boolean =>
      patterns.some(p => text.toLowerCase().includes(p));

    const abortController = new AbortController();
    const timeout = setTimeout(() => abortController.abort(), 30_000);

    try {
      const method = getActiveAuthMethod();
      const oauthToken = method === 'dorabot_oauth'
        ? await ensureOAuthToken()
        : null;

      // Build the env exactly as a real run does, then apply the same credential
      // selection. Calling the SDK bare here meant this check ran against a different
      // environment than every actual session, which is how it could pass while chats
      // were failing.
      const verifyEnv = cleanEnvForSdk();
      applyAuthEnv(verifyEnv, method, oauthToken);

      const stream = query({
        prompt: "Reply with only the word 'ok'",
        options: {
          model: 'claude-sonnet-5',
          maxTurns: 1,
          allowedTools: [],
          abortController,
          env: verifyEnv,
        },
      });

      let receivedContent = false;
      let errorMessage = '';

      for await (const msg of stream) {
        const msgStr = JSON.stringify(msg);

        if (containsPattern(msgStr, BILLING_PATTERNS)) {
          errorMessage = 'Credit balance is too low. Please add credits to your Anthropic account.';
          break;
        }
        if (containsPattern(msgStr, AUTH_ERROR_PATTERNS)) {
          errorMessage = method === 'dorabot_oauth' || method === 'cli_keychain'
            ? 'OAuth authentication failed. Please re-authenticate.'
            : 'API key is invalid or has been revoked.';
          break;
        }

        const m = msg as Record<string, unknown>;
        if (m.type === 'assistant' && m.message) {
          const content = (m.message as any)?.content;
          if (Array.isArray(content)) {
            for (const block of content) {
              if (block.type === 'text' && block.text?.length > 0) {
                receivedContent = true;
              }
            }
          }
        }
        if (m.type === 'result') {
          receivedContent = true;
          const resultStr = JSON.stringify(m);
          if (containsPattern(resultStr, RATE_LIMIT_PATTERNS)) {
            // Rate limit means auth worked but usage is limited
            return { authenticated: true, authType: method === 'api_key' ? 'api_key' : 'oauth' };
          }
        }
      }

      if (errorMessage) {
        return { authenticated: false, error: errorMessage };
      }
      if (receivedContent) {
        return { authenticated: true, authType: method === 'api_key' ? 'api_key' : 'oauth' };
      }
      return { authenticated: false, error: 'No response received from Claude.' };
    } catch (err) {
      const errMsg = err instanceof Error ? err.message : String(err);
      if (errMsg.includes('abort') || errMsg.includes('timeout')) {
        return { authenticated: false, error: 'Verification timed out. Please try again.' };
      }
      if (containsPattern(errMsg, AUTH_ERROR_PATTERNS)) {
        return { authenticated: false, error: 'Authentication failed.' };
      }
      return { authenticated: false, error: errMsg };
    } finally {
      clearTimeout(timeout);
    }
  }

  resetAuth(): void {
    this._cachedAuth = null;
    _cliHasAuth = null;
    delete process.env.ANTHROPIC_API_KEY;
    delete process.env.CLAUDE_CODE_OAUTH_TOKEN;
    clearPersistedKey();
    clearOAuthTokens();
    reconnectRequired = false;
  }

  async *query(opts: ProviderRunOptions): AsyncGenerator<ProviderMessage, ProviderQueryResult, unknown> {
    // refresh env token for dorabot_oauth only (cli_keychain handles its own)
    const method = getActiveAuthMethod();
    let freshOAuthToken: string | null = null;
    if (method === 'dorabot_oauth') {
      freshOAuthToken = await ensureOAuthToken();
    }

    // Put the current credential into the env the SDK will actually spawn with.
    //
    // The SDK does not merge options.env with process.env, it replaces it
    // (`env: c = {...process.env}` is a destructuring default, so passing env wins
    // outright). opts.env comes from cleanEnvForSdk(), which snapshots a login shell
    // once and caches it for the life of the process. That snapshot inherits whatever
    // process.env held at the time, so it captures the token from gateway startup and
    // then never changes. Everything this file does with process.env after a refresh is
    // therefore invisible to the CLI subprocess, which keeps using the startup token
    // until it expires and every request begins failing. Restarting the app is the only
    // thing that reloads it, which is exactly the reported symptom.
    //
    // opts.env is rebuilt per run (mergeSkillEnv returns a fresh object), so mutating it
    // here cannot leak into the cached snapshot or into another run.
    if (opts.env) applyAuthEnv(opts.env, method, freshOAuthToken);

    // ── Async generator message feed (buffett pattern) ──────────────
    // Instead of passing a string prompt to query(), we create an async
    // generator that keeps the SDK CLI process alive for message injection.
    // SDK constraint: string prompt → isSingleUserTurn=true → closes stdin
    // after first result. AsyncIterable prompt → keeps stdin open.

    type ContentBlock =
      | { type: 'text'; text: string }
      | { type: 'image'; source: { type: 'base64'; media_type: string; data: string } };

    type UserMsg = {
      type: 'user';
      session_id: string;
      message: { role: 'user'; content: ContentBlock[] };
      parent_tool_use_id: null;
    };

    const messageQueue: UserMsg[] = [];
    // ids of messages sent mid-turn: issued here, given to the cli, cancelled before or after that
    const issuedIds = new Set<string>();
    const handedToCli = new Set<string>();
    const cancelledBeforeSend = new Set<string>();
    const cancelledIds = new Set<string>();
    let waitingForMessage: ((msg: UserMsg) => void) | null = null;
    let closed = false;
    // messages taken in (the prompt + every inject), handed to the cli, and handed by the last result
    let accepted = 1;
    let sent = 0;
    let sentAtLastResult = 0;

    const makeUserMsg = async (text: string, images?: import('./types.js').ImageAttachment[]): Promise<UserMsg> => {
      const content: ContentBlock[] = [];
      if (images?.length) {
        const { valid, warnings } = await guardImages(images);
        for (const img of valid) {
          content.push({ type: 'image', source: { type: 'base64', media_type: img.mediaType, data: img.data } });
        }
        if (warnings.length) {
          text += '\n\n[Image warning: ' + warnings.join('; ') + ']';
        }
      }
      content.push({ type: 'text', text });
      return {
        type: 'user',
        session_id: '',
        message: { role: 'user', content },
        parent_tool_use_id: null,
      };
    };

    // Seed the queue with the initial prompt (async for image processing)
    const seedReady = makeUserMsg(opts.prompt, opts.images).then(msg => messageQueue.push(msg));

    async function* messageGenerator(): AsyncGenerator<UserMsg, void, unknown> {
      await seedReady;
      while (!closed && !opts.abortController?.signal.aborted) {
        let msg: UserMsg;
        if (messageQueue.length > 0) {
          msg = messageQueue.shift()!;
        } else {
          msg = await new Promise<UserMsg>((resolve) => {
            waitingForMessage = resolve;
          });
          waitingForMessage = null;
          if (closed || opts.abortController?.signal.aborted) break;
        }
        const uuid = (msg as UserMsg & { uuid?: string }).uuid;
        if (uuid) handedToCli.add(uuid);
        sent++;
        yield msg;
      }
    }

    // Create RunHandle for the gateway to inject messages
    // SDK query methods are attached after q is created (deferred binding)
    let queryRef: ReturnType<typeof query> | null = null;

    const handle: RunHandle = {
      get active() { return !closed; },
      inject(text: string, images?: import('./types.js').ImageAttachment[]): string | false {
        if (closed) return false;
        accepted++;
        // the cli files the message under this uuid, so it can be taken back out before its turn
        const id = randomUUID();
        issuedIds.add(id);
        makeUserMsg(text, images).then(msg => {
          if (closed) return;
          if (cancelledBeforeSend.delete(id)) return;
          // a message sent while a turn runs waits for that turn to end and starts the next one
          Object.assign(msg, { priority: 'later', uuid: id });
          if (waitingForMessage) {
            waitingForMessage(msg);
          } else {
            messageQueue.push(msg);
          }
        });
        return id;
      },
      async cancelQueued(id: string) {
        // not one this run is holding (cancelled already, or the run ended): it will not run here
        if (closed || cancelledIds.has(id) || !issuedIds.has(id)) return true;
        const i = messageQueue.findIndex(m => (m as UserMsg & { uuid?: string }).uuid === id);
        if (i >= 0) {
          messageQueue.splice(i, 1);
          accepted--;
        } else if (!handedToCli.has(id)) {
          // still being built (image checks): drop it when it is ready
          cancelledBeforeSend.add(id);
          accepted--;
        } else {
          // cancelAsyncMessage is in the sdk runtime but not in its Query type; false = its turn started
          const q = queryRef as unknown as { cancelAsyncMessage?(uuid: string): Promise<boolean> } | null;
          if (!(await q?.cancelAsyncMessage?.(id))) return false;
        }
        cancelledIds.add(id);
        return true;
      },
      idleClose() {
        // a message not yet sent would be lost, and one whose turn has not ended would run with its input closed
        if (closed || sent !== accepted || sentAtLastResult !== sent) return false;
        this.close();
        return true;
      },
      close() {
        closed = true;
        if (waitingForMessage) {
          waitingForMessage({
            type: 'user',
            session_id: '',
            message: { role: 'user', content: [{ type: 'text', text: '' }] },
            parent_tool_use_id: null,
          });
        }
      },
      async interrupt() {
        // 0.3.220+: interrupt resolves to a receipt with still_queued uuids of
        // async messages that will still run unless cancelled (older CLIs: undefined)
        const receipt = await queryRef?.interrupt() as { still_queued?: string[] } | undefined;
        if (receipt?.still_queued?.length) {
          console.warn(`[claude] interrupt: ${receipt.still_queued.length} queued message(s) survive and will still run`);
        }
      },
      // queued messages carry priority 'later': an interrupt ends the turn and the cli starts them
      async sendNow() { await queryRef?.interrupt(); },
      async backgroundTask(toolUseId: string) { return (await queryRef?.backgroundTasks(toolUseId)) ?? false; },
      async setModel(model: string) { await queryRef?.setModel(model); },
      async setFastMode(on: boolean) { await queryRef?.applyFlagSettings({ fastMode: on }); },
      async setEffort(level: string) { await queryRef?.applyFlagSettings({ effortLevel: level as any }); },
      async setPermissionMode(mode: string) { await queryRef?.setPermissionMode(mode as any); },
      async stopTask(taskId: string) { await (queryRef as any)?.stopTask?.(taskId); },
      async mcpServerStatus() { return queryRef?.mcpServerStatus() ?? []; },
      async reconnectMcpServer(name: string) { await (queryRef as any)?.reconnectMcpServer?.(name); },
      async toggleMcpServer(name: string, enabled: boolean) { await (queryRef as any)?.toggleMcpServer?.(name, enabled); },
      // 0.3.258+. 'summary' answers from the last response's usage and local
      // estimates; 'full' (SDK default) makes a token-count API call per
      // category, so default to summary for a UI poll.
      async getContextUsage(detail: 'summary' | 'full' = 'summary') {
        const fn = (queryRef as any)?.getContextUsage;
        if (!fn) throw new Error('getContextUsage not supported by this CLI version');
        const r = await fn.call(queryRef, { detail });
        return {
          model: r.model,
          totalTokens: r.totalTokens,
          maxTokens: r.maxTokens,
          rawMaxTokens: r.rawMaxTokens,
          percentage: r.percentage,
          categories: (r.categories ?? []).map((c: any) => ({
            name: c.name,
            tokens: c.tokens,
            isDeferred: c.isDeferred,
          })),
          mcpTools: (r.mcpTools ?? []).map((t: any) => ({
            name: t.name,
            serverName: t.serverName,
            tokens: t.tokens,
            isLoaded: t.isLoaded,
          })),
        };
      },
    };

    // Notify caller that the handle is ready (before SDK query starts)
    opts.onRunReady?.(handle);

    // ── Map effort + thinking config ──────────────────────────────────
    const EFFORT_MAP: Record<string, 'low' | 'medium' | 'high' | 'max' | 'xhigh'> = {
      minimal: 'low',
      low: 'low',
      medium: 'medium',
      high: 'high',
      max: 'max',
      xhigh: 'xhigh',
    };
    const effort = opts.config.reasoningEffort
      ? EFFORT_MAP[opts.config.reasoningEffort]
      : undefined;

    // Build thinking config — auto-coerce to adaptive for 4.6+ models, all 5+ majors, and the Fable/Mythos family
    // (adaptive thinking always-on, extended thinking / budgetTokens unsupported → 400)
    let thinking: { type: 'adaptive'; display?: 'summarized' | 'omitted' } | { type: 'enabled'; budgetTokens: number } | { type: 'disabled' } | undefined;
    const thinkingCfg = opts.config.thinking;
    const modelNeedAdaptive = /claude-(?:opus|sonnet)-4-(?:[6-9]|\d{2,})(?:-|$)|claude-(?:opus|sonnet|haiku)-(?:[5-9]|\d{2,})(?:-|$)|claude-(?:fable|mythos)-/.test(opts.model);
    if (modelNeedAdaptive && thinkingCfg && typeof thinkingCfg === 'object' && 'type' in thinkingCfg && (thinkingCfg as any).type === 'enabled') {
      // budgetTokens is deprecated on 4.6, removed on 4.7 (returns 400) — force adaptive
      console.warn(`[claude] budgetTokens not supported on ${opts.model}, using adaptive thinking instead`);
      thinking = { type: 'adaptive' };
    } else if (thinkingCfg === 'adaptive') {
      thinking = { type: 'adaptive' };
    } else if (thinkingCfg === 'disabled') {
      thinking = { type: 'disabled' };
    } else if (thinkingCfg && typeof thinkingCfg === 'object' && 'type' in thinkingCfg) {
      thinking = thinkingCfg as any;
    }

    // the api defaults display to omitted on 4.7+ (empty thinking blocks). ask for summaries unless the
    // config says otherwise: same billing, and the chat has something to show.
    if (!thinking && modelNeedAdaptive) thinking = { type: 'adaptive' };
    if (thinking && thinking.type === 'adaptive') {
      thinking.display = opts.config.thinkingDisplay || 'summarized';
    }

    // ── SDK query with async generator prompt ───────────────────────
    // Resolve node binary for spawnClaudeCodeProcess (fixes ENOENT in Electron)
    const nodePath = resolveNodeBinary();

    const q = query({
      prompt: messageGenerator() as any,
      options: {
        model: opts.model,
        systemPrompt: opts.systemPrompt,
        tools: { type: 'preset', preset: 'claude_code' } as any,
        // ToolSearch stays ALLOWED: MCP tool schemas arrive deferred (isLoaded:false)
        // and ToolSearch is what loads them on demand. Blocking it strands them —
        // we'd carry the awareness cost for tools that could never be called.
        disallowedTools: ['EnterPlanMode', 'ExitPlanMode'],
        agents: opts.agents as any,
        hooks: opts.hooks as any,
        mcpServers: opts.mcpServer as any,
        resume: opts.resumeId,
        permissionMode: opts.config.permissionMode as any,
        allowDangerouslySkipPermissions: opts.config.permissionMode === 'bypassPermissions',
        sandbox: opts.sandbox as any,
        cwd: opts.cwd,
        env: opts.env,
        maxTurns: opts.maxTurns,
        maxBudgetUsd: opts.config.maxBudgetUsd,
        effort,
        thinking,
        betas: opts.config.betas,
        // fast mode needs an explicit sdk opt-in, it bills to usage credits on subscriptions
        settings: opts.fastMode ? { fastMode: true } : undefined,
        promptSuggestions: !!opts.config.promptSuggestions,
        settingSources: opts.config.settingSources,
        agentProgressSummaries: opts.config.agentProgressSummaries ?? true,
        includePartialMessages: true,
        // Interrupt aborts only the current turn; background tasks survive and are
        // stopped individually. Safe because the desktop exposes a per-task stop
        // (chip ✕ → agent.stopTask). The CLI fails closed without this declaration,
        // so do NOT set it if that control is ever removed.
        perTaskStopAffordance: true,
        canUseTool: opts.canUseTool as any,
        abortController: opts.abortController,
        stderr: (data: string) => console.error(`[claude:stderr] ${data.trimEnd()}`),
        // Custom spawner: use resolved node path instead of bare "node" lookup
        spawnClaudeCodeProcess: (spawnOpts: { command: string; args: string[]; cwd?: string; env: Record<string, string | undefined>; signal: AbortSignal }) => {
          // If the SDK resolved a native binary, use it directly. Otherwise use our resolved node.
          const cmd = spawnOpts.command === 'node' ? nodePath : spawnOpts.command;
          const proc = spawn(cmd, spawnOpts.args, {
            cwd: spawnOpts.cwd,
            env: spawnOpts.env as NodeJS.ProcessEnv,
            stdio: ['pipe', 'pipe', 'pipe'],
            signal: spawnOpts.signal,
          });
          return {
            stdin: proc.stdin!,
            stdout: proc.stdout!,
            get killed() { return proc.killed; },
            get exitCode() { return proc.exitCode; },
            kill: proc.kill.bind(proc),
            on: proc.on.bind(proc),
            once: proc.once.bind(proc),
            off: proc.off.bind(proc),
          };
        },
      } as any,
    });

    // Bind SDK query methods to the handle for gateway access
    queryRef = q;

    let result = '';
    let sessionId = '';
    let usage = { inputTokens: 0, outputTokens: 0, totalCostUsd: 0 };

    try {
      for await (const msg of q) {
        const m = msg as Record<string, unknown>;
        // before the yield, so whoever reads this result already sees the run as idle
        if (m.type === 'result' && m.subtype !== 'tool_result' && m.subtype !== 'tool_output_delta') sentAtLastResult = sent;
        yield msg as ProviderMessage;

        if (m.type === 'rate_limit_event') {
          setProviderUsage(claudeUsageFromRateLimitInfo(m.rate_limit_info, getProviderUsage('claude')));
        }
        if (m.type === 'system' && m.subtype === 'init' && m.session_id) {
          sessionId = m.session_id as string;
        }
        if (m.type === 'assistant' && m.message) {
          const content = (m.message as any)?.content;
          if (Array.isArray(content)) {
            for (const b of content) {
              if (b.type === 'text') result = b.text;
            }
          }
        }
        if (m.type === 'result') {
          result = (m.result as string) || result;
          sessionId = (m.session_id as string) || sessionId;
          const u = m.usage as Record<string, number> | undefined;
          usage = {
            inputTokens: u?.input_tokens || 0,
            outputTokens: u?.output_tokens || 0,
            totalCostUsd: (m.total_cost_usd as number) || 0,
          };
        }
      }
    } finally {
      closed = true;
    }

    return { result, sessionId, usage };
  }
}
