// manual smoke: scratch gateway under a temp HOME polls the REAL bot (the live gateway must not poll
// at the same time), runs desktop turns and checks what reached telegram. then stays up for a phone
// test until the stop file appears. needs claude auth + ~/.dorabot/telegram/token.
// usage: node --import tsx scripts/smoke-telegram.ts
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync, copyFileSync, existsSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { Agent } from 'node:http';
import { execFileSync } from 'node:child_process';
import { WebSocket } from 'ws';
import Database from 'better-sqlite3';

type Msg = { id?: number; result?: unknown; error?: string; event?: string; data?: any };

async function until<T>(fn: () => T | undefined, label: string, ms: number): Promise<T> {
  const t0 = Date.now();
  while (Date.now() - t0 < ms) {
    const v = fn();
    if (v !== undefined) return v;
    await new Promise(r => setTimeout(r, 300));
  }
  throw new Error(`timeout waiting for ${label}`);
}

async function main() {
  const realHome = process.env.HOME!;
  const owner = process.env.TG_OWNER || '1287386487';
  const home = mkdtempSync(join(tmpdir(), 'dorabot-smoke-tg-'));
  const kc = JSON.parse(execFileSync('security', ['find-generic-password', '-s', 'Claude Code-credentials', '-a', process.env.USER || 'ishan', '-w'], { encoding: 'utf-8' }).trim());
  process.env.HOME = home;
  const dir = join(home, '.dorabot');
  mkdirSync(join(dir, 'telegram'), { recursive: true });
  writeFileSync(join(dir, '.claude-oauth.json'), JSON.stringify({ access_token: kc.claudeAiOauth.accessToken, expires_at: Date.now() + 6 * 3600_000 }));
  copyFileSync(join(realHome, '.dorabot', 'telegram', 'token'), join(dir, 'telegram', 'token'));
  const stopFile = join(tmpdir(), 'dorabot-smoke-tg.stop');
  rmSync(stopFile, { force: true });
  console.log(`scratch home ${home}\nstop file ${stopFile}`);

  // the followed session is pulled into telegram up front, as /sessions would do
  const followedChat = 'tg-smoke-1';
  const seed = new Database(join(dir, 'dorabot.db'));
  seed.exec('CREATE TABLE IF NOT EXISTS tg_kv (key TEXT PRIMARY KEY, value TEXT)');
  seed.prepare('INSERT OR REPLACE INTO tg_kv (key, value) VALUES (?, ?)').run('followed', JSON.stringify([`desktop:dm:${followedChat}`]));
  seed.close();

  const { loadConfig } = await import('../src/config.js');
  const { startGateway } = await import('../src/gateway/server.js');
  const { GATEWAY_TOKEN_PATH, GATEWAY_SOCKET_PATH } = await import('../src/workspace.js');
  const config = await loadConfig();
  config.model = 'claude-sonnet-5-6';
  config.cwd = process.cwd();
  config.permissionMode = 'bypassPermissions';
  (config as any).autonomy = 'manual';
  config.security = { ...(config.security || {}), approvalMode: 'autonomous' } as any;
  config.channels = { telegram: { enabled: true, allowFrom: [owner], topics: true } } as any;
  config.calendar = { enabled: false } as any;

  const gateway = await startGateway({ config, socketPath: GATEWAY_SOCKET_PATH });
  const token = readFileSync(GATEWAY_TOKEN_PATH, 'utf-8').trim();
  const ws = new WebSocket('ws://localhost', { agent: new Agent({ socketPath: GATEWAY_SOCKET_PATH }) });
  const events: Msg[] = [];
  const pending = new Map<number, (m: Msg) => void>();
  let n = 0;
  ws.on('message', raw => {
    const m = JSON.parse(raw.toString()) as Msg;
    if (typeof m.id === 'number') { pending.get(m.id)?.(m); pending.delete(m.id); return; }
    if (m.event) events.push(m);
  });
  await new Promise<void>((res, rej) => { ws.once('open', () => res()); ws.once('error', rej); });
  const rpc = (method: string, params?: Record<string, unknown>) => new Promise<any>((res, rej) => {
    const id = ++n; pending.set(id, m => m.error ? rej(new Error(m.error)) : res(m.result));
    ws.send(JSON.stringify({ method, params, id }));
  });
  await rpc('auth', { token });
  const beat = setInterval(() => { rpc('ping').catch(() => {}); }, 10_000);
  const db = () => new Database(join(dir, 'dorabot.db'), { readonly: true });
  const q = (sql: string, ...args: unknown[]) => { const d = db(); try { return d.prepare(sql).all(...args) as any[]; } finally { d.close(); } };

  const { Bot } = await import('grammy');
  const probe = new Bot(readFileSync(join(dir, 'telegram', 'token'), 'utf-8').trim());

  try {
    console.log('1. polling up, topics on');
    let connected = false;
    for (let i = 0; i < 60 && !connected; i++) {
      const st = await rpc('channels.status');
      connected = (Array.isArray(st) ? st : st?.channels || []).some((c: any) => c.channel === 'telegram' && c.connected);
      if (!connected) await new Promise(r => setTimeout(r, 1000));
    }
    assert.ok(connected, 'telegram connected');
    const me: any = await probe.api.getMe();
    console.log('   getMe topics:', { has_topics_enabled: me.has_topics_enabled, allows_users_to_create_topics: me.allows_users_to_create_topics });

    if (process.env.PHONE_ONLY) {
      console.log('ok - phone test now (PHONE_ONLY); touch the stop file to end.');
      while (!existsSync(stopFile)) await new Promise(r => setTimeout(r, 2000));
      return;
    }

    console.log('2a. a desktop session nobody pulled in stays off telegram');
    const quietChat = 'tg-smoke-quiet';
    const quietSk = `desktop:dm:${quietChat}`;
    await rpc('sessions.subscribe', { sessionKeys: [quietSk], lastSeq: 0, lastSeqBySession: { [quietSk]: 0 }, limit: 500 });
    await rpc('chat.send', { chatId: quietChat, prompt: 'Run `echo quiet` with Bash and reply with its output.' });
    await until(() => events.find(e => e.event === 'agent.result' && e.data?.sessionKey === quietSk) ? true : undefined, 'quiet turn result', 240_000);
    await new Promise(r => setTimeout(r, 4000));
    const quietTopic = q('SELECT * FROM tg_topics WHERE session_key = ?', quietSk)[0];
    const quietMapped = q('SELECT message_id FROM tg_msgmap WHERE session_key = ?', quietSk).length;
    console.log('   topic:', quietTopic ? quietTopic.thread_id : 'none', '| messages:', quietMapped);
    assert.ok(!quietTopic && quietMapped === 0, 'unfollowed desktop session not mirrored');

    console.log('2b. a pulled-in desktop session mirrors into its own topic');
    const chatId = followedChat;
    const sk = `desktop:dm:${chatId}`;
    await rpc('sessions.subscribe', { sessionKeys: [sk], lastSeq: 0, lastSeqBySession: { [sk]: 0 }, limit: 500 });
    await rpc('chat.send', { chatId, prompt: 'Run `echo telegram-smoke-$((6*7))` with Bash, then answer in markdown: one heading, a 3-row table of the numbers 1-3 and their squares, and a short ts code block. Nothing else.' });
    await until(() => events.find(e => e.event === 'agent.result' && e.data?.sessionKey === sk) ? true : undefined, 'turn 1 result', 240_000);
    await new Promise(r => setTimeout(r, 4000));
    const topic = q('SELECT * FROM tg_topics WHERE session_key = ?', sk)[0];
    console.log('   topic:', topic && { thread: topic.thread_id, title: topic.title });
    if (me.has_topics_enabled) assert.ok(topic, 'topic created for the desktop session');
    const mapped = q('SELECT message_id FROM tg_msgmap WHERE session_key = ?', sk);
    console.log('   messages mapped to the session:', mapped.length);
    assert.ok(mapped.length >= 2, 'prompt mirror + answer delivered');

    console.log('3. long answer splits into several messages');
    const firstResultAt = Date.now();
    await rpc('chat.send', { chatId, prompt: 'First run `date` with Bash. Then write about 7000 characters of markdown: 10 sections with headings, each with a paragraph containing **bold**, `code` and a [link](https://example.com), plus one fenced code block in the middle.' });
    const before = mapped.length;
    await until(() => events.filter(e => e.event === 'agent.result' && e.data?.sessionKey === sk).length >= 2 ? true : undefined, 'turn 2 result', 300_000);
    await new Promise(r => setTimeout(r, 6000));
    const after = q('SELECT message_id FROM tg_msgmap WHERE session_key = ?', sk).length;
    console.log('   new messages for the long answer:', after - before);
    assert.ok(after - before >= 2, 'long answer split');
    // the second turn joined the live run: it must still broadcast tool progress
    const statuses = q("SELECT data FROM stream_events WHERE session_key = ? AND event_type = 'agent.status'", sk).map((r: any) => JSON.parse(r.data)).filter((d: any) => d.timestamp >= firstResultAt);
    console.log('   statuses in the joined turn:', statuses.map((d: any) => d.status + (d.toolName ? ':' + d.toolName : '')).join(' '));
    assert.ok(statuses.some((d: any) => d.status === 'tool_use'), 'joined turn broadcast tool progress');

    console.log('4. home pinned');
    const homeId = q("SELECT value FROM tg_kv WHERE key = ?", `home:${owner}`)[0]?.value;
    console.log('   home message id:', homeId);
    assert.ok(homeId, 'home message exists');

    console.log('ok - automated part. phone test now; touch the stop file to end.');
    while (!existsSync(stopFile)) await new Promise(r => setTimeout(r, 2000));
  } catch (err) {
    console.error('smoke failed:', err);
  } finally {
    clearInterval(beat);
    ws.close();
    await gateway.close?.();
    console.log('stopped');
    process.exit(0);
  }
}

main().catch(err => { console.error('smoke failed:', err); process.exit(1); });
