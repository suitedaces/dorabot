// telegram polling, supervised: restarts when the runner dies (409, network, long sleep),
// one chat handled in order, retries and throttling on every api call, owner-only.
import { Bot, type Context } from 'grammy';
import { run, sequentialize, type RunnerHandle } from '@grammyjs/runner';
import { apiThrottler } from '@grammyjs/transformer-throttler';
import { autoRetry } from '@grammyjs/auto-retry';
import { resolveTelegramToken } from './bot.js';
import { downloadTelegramFile } from './media.js';
import { redactSecrets } from '../../lib/redact.js';

export type TgMedia = { kind: string; path?: string; mime?: string; error?: string };

export type TgInbound = {
  chatId: string;
  messageId: number;
  threadId?: number;
  fromId: string;
  fromName?: string;
  text: string;
  date: number;
  replyToMessageId?: number;
  replyToText?: string;
  forwardedFrom?: string;
  media: TgMedia[];
};

export type TgCallback = { id: string; chatId: string; messageId: number; threadId?: number; fromId: string; data: string };
export type TgCommand = { chatId: string; messageId: number; threadId?: number; fromId: string; cmd: string; args: string };

export type TgStatus = { connected: boolean; error: string | null };

export type TelegramServiceOptions = {
  tokenFile?: string;
  allowFrom?: string[];
  commands: string[];
  onInbound: (m: TgInbound) => void | Promise<void>;
  onCallback: (c: TgCallback) => void | Promise<void>;
  onCommand: (c: TgCommand) => void | Promise<void>;
  onStatus: (s: TgStatus) => void;
  onWake?: () => void;
};

export type TelegramService = {
  bot: Bot;
  stop: () => Promise<void>;
  status: () => TgStatus;
  restart: () => void;
};

const MAX_FILE_BYTES = 20 * 1024 * 1024; // bot api getFile limit
const ALBUM_WAIT_MS = 1200;

const log = (...args: unknown[]) => console.log('[telegram]', ...args.map(a => typeof a === 'string' ? redactSecrets(a) : a));
const logErr = (msg: string, err: unknown) => console.error('[telegram]', msg, redactSecrets(err instanceof Error ? `${err.name}: ${err.message}` : String(err)));

export async function startTelegramService(opts: TelegramServiceOptions): Promise<TelegramService> {
  const token = resolveTelegramToken(opts.tokenFile);
  const bot = new Bot(token);
  bot.api.config.use(autoRetry({ maxRetryAttempts: 3, maxDelaySeconds: 30, rethrowHttpErrors: false }));
  bot.api.config.use(apiThrottler());

  const allow = new Set((opts.allowFrom || []).map(String));
  let warnedEmpty = false;
  // fail closed: an empty allowlist lets nobody in
  const allowed = (fromId?: number) => {
    if (allow.size === 0) {
      if (!warnedEmpty) { warnedEmpty = true; log('allowFrom is empty: ignoring everyone. add your Telegram user id to channels.telegram.allowFrom'); }
      return false;
    }
    return fromId !== undefined && allow.has(String(fromId));
  };

  // messages of one chat run in order
  bot.use(sequentialize((ctx: Context) => ctx.chat?.id.toString()));

  bot.on('callback_query:data', async (ctx) => {
    if (!allowed(ctx.from?.id)) { await ctx.answerCallbackQuery().catch(() => {}); return; }
    const msg = ctx.callbackQuery.message;
    await opts.onCallback({
      id: ctx.callbackQuery.id,
      chatId: String(msg?.chat.id ?? ctx.from.id),
      messageId: msg?.message_id ?? 0,
      threadId: (msg as any)?.message_thread_id,
      fromId: String(ctx.from.id),
      data: ctx.callbackQuery.data,
    });
  });

  for (const cmd of opts.commands) {
    bot.command(cmd, async (ctx) => {
      if (!allowed(ctx.from?.id) || ctx.chat.type !== 'private') return;
      await opts.onCommand({
        chatId: String(ctx.chat.id),
        messageId: ctx.message!.message_id,
        threadId: ctx.message!.message_thread_id,
        fromId: String(ctx.from!.id),
        cmd,
        args: (ctx.match as string || '').trim(),
      });
    });
  }

  // albums arrive as several messages with one media_group_id: deliver them as one
  const albums = new Map<string, { items: any[]; timer: ReturnType<typeof setTimeout> }>();

  bot.on('message', async (ctx) => {
    const m = ctx.message;
    if (ctx.chat.type !== 'private') return;
    // service messages (topic created, pinned) and the bot's own posts are not input
    if (m.from?.is_bot || m.forum_topic_created || m.forum_topic_edited || m.pinned_message) return;
    if (!allowed(m.from?.id)) { log(`ignored sender ${m.from?.id}`); return; }
    if (m.media_group_id) {
      const g = albums.get(m.media_group_id) || { items: [] as any[], timer: undefined as any };
      g.items.push(m);
      clearTimeout(g.timer);
      g.timer = setTimeout(() => { albums.delete(m.media_group_id!); void deliver(g.items); }, ALBUM_WAIT_MS);
      albums.set(m.media_group_id, g);
      return;
    }
    await deliver([m]);
  });

  async function deliver(msgs: any[]) {
    const first = msgs[0];
    const text = msgs.map(m => m.text || m.caption || '').filter(Boolean).join('\n');
    const media: TgMedia[] = [];
    for (const m of msgs) media.push(...await mediaOf(m));
    const fwd = first.forward_origin;
    const forwardedFrom = fwd
      ? fwd.type === 'user' ? `${fwd.sender_user.first_name || ''} ${fwd.sender_user.last_name || ''}`.trim()
        : fwd.type === 'hidden_user' ? fwd.sender_user_name
          : fwd.type === 'chat' ? fwd.sender_chat.title
            : fwd.type === 'channel' ? fwd.chat.title : 'someone'
      : undefined;
    // a message type we don't read still gets an answer instead of silence
    const unsupported = !text && !media.length ? describeUnsupported(first) : '';
    try {
      await opts.onInbound({
        chatId: String(first.chat.id),
        messageId: first.message_id,
        threadId: first.message_thread_id,
        fromId: String(first.from?.id),
        fromName: [first.from?.first_name, first.from?.last_name].filter(Boolean).join(' ') || first.from?.username,
        text: text || unsupported,
        date: first.date * 1000,
        replyToMessageId: first.reply_to_message?.message_id,
        replyToText: first.reply_to_message?.text || first.reply_to_message?.caption,
        forwardedFrom,
        media,
      });
    } catch (err) {
      logErr('inbound handler failed', err);
    }
  }

  async function mediaOf(m: any): Promise<TgMedia[]> {
    const pick = (): { kind: string; id: string; size?: number; ext: string; mime?: string } | null => {
      if (m.photo) { const p = m.photo[m.photo.length - 1]; return { kind: 'photo', id: p.file_id, size: p.file_size, ext: 'jpg', mime: 'image/jpeg' }; }
      if (m.voice) return { kind: 'voice note', id: m.voice.file_id, size: m.voice.file_size, ext: 'ogg', mime: m.voice.mime_type };
      if (m.video_note) return { kind: 'video note', id: m.video_note.file_id, size: m.video_note.file_size, ext: 'mp4', mime: 'video/mp4' };
      if (m.animation) return { kind: 'animation', id: m.animation.file_id, size: m.animation.file_size, ext: 'mp4', mime: m.animation.mime_type };
      for (const k of ['video', 'audio', 'document'] as const) {
        if (m[k]) return { kind: k, id: m[k].file_id, size: m[k].file_size, ext: k === 'video' ? 'mp4' : k === 'audio' ? 'mp3' : 'bin', mime: m[k].mime_type };
      }
      return null;
    };
    const f = pick();
    if (!f) return [];
    if (f.size && f.size > MAX_FILE_BYTES) {
      return [{ kind: f.kind, error: `it's ${Math.round(f.size / 1048576)} MB and bots can only download files up to 20 MB` }];
    }
    try {
      const { path, mimeType } = await downloadTelegramFile(bot.api, f.id, f.ext, f.mime);
      return [{ kind: f.kind, path, mime: mimeType }];
    } catch (err) {
      logErr(`download ${f.kind} failed`, err);
      return [{ kind: f.kind, error: redactSecrets(err instanceof Error ? err.message : String(err)) }];
    }
  }

  // supervisor
  let runner: RunnerHandle | null = null;
  let stopped = false;
  let status: TgStatus = { connected: false, error: null };
  let backoff = 1000;
  let restartTimer: ReturnType<typeof setTimeout> | null = null;

  const setStatus = (s: TgStatus) => { status = s; opts.onStatus(s); };

  const schedule = (ms: number) => {
    if (stopped || restartTimer) return;
    restartTimer = setTimeout(() => { restartTimer = null; void start(); }, ms);
  };

  async function start() {
    if (stopped) return;
    try {
      await bot.init();
    } catch (err: any) {
      if (err?.error_code === 401) {
        setStatus({ connected: false, error: 'Telegram rejected the bot token (401). Update the token and restart.' });
        return;
      }
      setStatus({ connected: false, error: `can't reach Telegram: ${redactSecrets(err?.message || String(err))}` });
      schedule(backoff = Math.min(backoff * 2, 60_000));
      return;
    }
    // persistent ui only exists in private chats; polling ends at the first error and we restart it
    runner = run(bot, { runner: { fetch: { allowed_updates: ['message', 'callback_query'] }, maxRetryTime: 10 * 60_000, silent: true } });
    backoff = 1000;
    setStatus({ connected: true, error: null });
    log(`polling as @${bot.botInfo.username}`);
    const task = runner.task();
    task?.then(() => {
      if (!stopped) { setStatus({ connected: false, error: 'polling stopped' }); schedule(1000); }
    }).catch((err: any) => {
      const conflict = err?.error_code === 409;
      const unauthorized = err?.error_code === 401;
      logErr('polling died', err);
      if (unauthorized) {
        setStatus({ connected: false, error: 'Telegram rejected the bot token (401). Update the token and restart.' });
        return;
      }
      setStatus({ connected: false, error: conflict ? 'another program is polling this bot (409)' : `polling failed: ${redactSecrets(err?.message || String(err))}` });
      schedule(conflict ? 30_000 : (backoff = Math.min(backoff * 2, 60_000)));
    });
  }

  bot.catch(err => logErr('handler error', err.error));

  // a laptop that slept leaves a dead long-poll behind: restart polling when the clock jumps
  let lastTick = Date.now();
  const wakeTimer = setInterval(() => {
    const now = Date.now();
    if (now - lastTick > 60_000) {
      log(`woke after ${Math.round((now - lastTick) / 60_000)} min, restarting polling`);
      restart();
      opts.onWake?.();
    }
    lastTick = now;
  }, 5000);

  function restart() {
    const r = runner;
    runner = null;
    if (r?.isRunning()) void r.stop().catch(() => {});
    if (restartTimer) { clearTimeout(restartTimer); restartTimer = null; }
    schedule(500);
  }

  await start();

  return {
    bot,
    status: () => status,
    restart,
    async stop() {
      stopped = true;
      clearInterval(wakeTimer);
      if (restartTimer) clearTimeout(restartTimer);
      if (runner?.isRunning()) await runner.stop().catch(() => {});
      setStatus({ connected: false, error: null });
    },
  };
}

function describeUnsupported(m: any): string {
  const kind = m.sticker ? 'a sticker' : m.location ? 'a location' : m.contact ? 'a contact' : m.poll ? 'a poll' : m.venue ? 'a venue' : m.dice ? 'a dice roll' : 'a message type';
  if (m.location) return `[shared location: ${m.location.latitude}, ${m.location.longitude}]`;
  if (m.contact) return `[shared contact: ${[m.contact.first_name, m.contact.last_name].filter(Boolean).join(' ')} ${m.contact.phone_number || ''}]`.trim();
  return `[sent ${kind} dorabot can't read]`;
}
