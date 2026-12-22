// telegram as a second renderer of the gateway's session events, plus the inbound router.
// every session gets a topic (when the client supports it), a receipt on your message,
// one silent progress message, and exactly one outcome: the answer or a one-line failure.
import { InlineKeyboard, type Api } from 'grammy';
import type { WsEvent } from './types.js';
import { startTelegramService, type TelegramService, type TgCallback, type TgCommand, type TgInbound, type TgStatus } from '../channels/telegram/monitor.js';
import { sendFormatted, editFormatted, sendMarkdown, sendFile, react, sendTelegramMessage, editTelegramMessage, deleteTelegramMessage } from '../channels/telegram/send.js';
import { registerChannelHandler } from '../tools/messaging.js';
import { markdownToEntities, fmt, bold, italic, code, link, expandable, quote, localTime, type Formatted } from '../channels/telegram/format.js';
import { topics, msgmap, inbox, kv, type Topic } from '../channels/telegram/store.js';
import { redactSecrets } from '../lib/redact.js';
import { AUTONOMOUS_SCHEDULE_ID } from '../autonomous.js';

export type SessionMeta = {
  title?: string;
  channel: string;
  source?: string;
  active: boolean;
  model?: string;
  effort?: string;
  fast?: boolean;
  provider: string;
};

export type HomeData = {
  waiting: Array<{ sessionKey: string; what: string }>;
  running: Array<{ sessionKey: string; title: string; headline?: string; since?: number }>;
  tasks: Array<{ id: string; title: string }>;
  next: Array<{ title: string; at: number }>;
  failed: Array<{ sessionKey: string; title: string; reason: string }>;
};

export type ModelChoice = { value: string; label: string };

export type SurfaceBridge = {
  sendToSession: (p: { sessionKey: string; prompt: string; images?: Array<{ data: string; mediaType: string }>; source: string; channel: string; chatId: string; replyToId?: string }) => Promise<void>;
  telegramSessionKey: (chatId: string, threadId?: number) => string;
  meta: (sessionKey: string) => SessionMeta | undefined;
  recentSessions: (limit: number) => Array<{ sessionKey: string; title: string; updatedAt: number; active: boolean }>;
  interrupt: (sessionKey: string) => Promise<boolean>;
  reset: (sessionKey: string) => Promise<void>;
  setModel: (sessionKey: string | null, model: string) => Promise<void>;
  setEffort: (sessionKey: string, level: string) => Promise<void>;
  setFast: (sessionKey: string, on: boolean) => Promise<void>;
  models: () => Promise<ModelChoice[]>;
  efforts: (model?: string) => string[];
  answerQuestion: (requestId: string, answers: Record<string, string>) => boolean;
  resolveApproval: (requestId: string, approved: boolean, opts?: { reason?: string; allowForSession?: boolean }) => boolean;
  switchAndRetry: (sessionKey: string, target: { model?: string; provider?: 'codex' }) => Promise<string>;
  home: () => HomeData;
  desktopConnected: () => boolean;
  recap: (sessionKey: string) => string;
  scheduleTitle: (id: string) => string | undefined;
  tryReauth: (chatId: string, text: string) => Promise<boolean>;
};

export type SurfaceConfig = {
  tokenFile?: string;
  allowFrom?: string[];
  topics: boolean;
  autoSwitchOnLimit: boolean;
};

type Progress = {
  chatId: string;
  threadId?: number;
  messageId?: number;
  creating?: Promise<void>;
  headline: string;
  // every tool call of the turn, in order; the last one is running while toolRunning
  log: Array<{ tool: string; detail?: string }>;
  toolRunning: boolean;
  startedAt: number;
  lastEditAt: number;
  editTimer?: ReturnType<typeof setTimeout>;
  silent: boolean;
};

type QuestionUi = {
  requestId: string;
  sessionKey: string;
  questions: Array<{ question: string; options: Array<{ label: string; description?: string }>; multiSelect?: boolean }>;
  index: number;
  answers: Record<string, string>;
  picked: Set<number>;
  chatId: string;
  threadId?: number;
  messageId?: number;
};

const TOPIC_KEEP_DAYS = 7;
const TOPIC_CAP = 20;
const EDIT_GAP_MS = 3000;
const HOME_GAP_MS = 10_000;
const KEEP_KEYBOARD = { keyboard: [[{ text: 'Home' }, { text: 'Stop' }, { text: 'Model' }]], is_persistent: true, resize_keyboard: true };
const COMMANDS = ['status', 'model', 'stop', 'new', 'sessions'];

// automations share one topic per schedule; everything else gets its own
export function topicKeyFor(sessionKey: string, source?: string): string {
  const cal = source?.match(/^calendar\/(.+)$/);
  if (cal) return cal[1] === AUTONOMOUS_SCHEDULE_ID ? 'schedule:pulse' : `schedule:${cal[1]}`;
  return sessionKey;
}

export class TelegramSurface {
  private svc: TelegramService | null = null;
  private api!: Api;
  private ownerChat: string | null;
  private progress = new Map<string, Progress>();
  private questions = new Map<string, QuestionUi>();
  private approvals = new Map<string, { chatId: string; messageId: number; text: Formatted }>();
  private topicCreating = new Map<string, Promise<Topic | null>>();
  private homeTimer?: ReturnType<typeof setTimeout>;
  private homeLastAt = 0;
  private topicsOn = false;
  private sessionSource = new Map<string, string>();
  private activeInbound = new Map<string, Array<{ chatId: string; messageId: number }>>();
  private limitCardAt = new Map<string, number>();
  private sweepTimer?: ReturnType<typeof setInterval>;
  private statusListeners: Array<(s: TgStatus) => void> = [];
  // desktop sessions you pulled into telegram (/sessions, or by replying to one); the rest stay on the mac
  private followed = new Set<string>(JSON.parse(kv.get('followed') || '[]'));

  constructor(private bridge: SurfaceBridge, private cfg: SurfaceConfig) {
    this.ownerChat = cfg.allowFrom?.[0] || null;
  }

  onStatus(fn: (s: TgStatus) => void) { this.statusListeners.push(fn); }
  status(): TgStatus { return this.svc?.status() || { connected: false, error: null }; }
  restart() { this.svc?.restart(); }
  get botApi(): Api | null { return this.svc ? this.api : null; }
  private get username(): string { return this.svc?.bot.botInfo.username || ''; }

  async start() {
    this.svc = await startTelegramService({
      tokenFile: this.cfg.tokenFile,
      allowFrom: this.cfg.allowFrom,
      commands: COMMANDS,
      onInbound: m => this.onInbound(m),
      onCallback: c => this.onCallback(c),
      onCommand: c => this.onCommand(c),
      onStatus: s => this.statusListeners.forEach(fn => fn(s)),
      onWake: () => { void this.resumeAfterWake(); },
    });
    this.api = this.svc.bot.api;
    const api = this.api;
    registerChannelHandler('telegram', {
      send: async (target, message, o) => sendTelegramMessage(api, target, message, { replyTo: o?.replyTo ? Number(o.replyTo) : undefined, media: o?.media, threadId: o?.threadId }),
      edit: async (messageId, message, chatId) => { if (!chatId) throw new Error('chatId required for Telegram edit'); await editTelegramMessage(api, chatId, messageId, message); },
      delete: async (messageId, chatId) => { if (!chatId) throw new Error('chatId required for Telegram delete'); await deleteTelegramMessage(api, chatId, messageId); },
      typing: async (chatId) => { await api.sendChatAction(Number(chatId), 'typing').catch(() => {}); },
    });
    await this.setupBot().catch(err => this.warn('bot setup', err));
    this.sweepTimer = setInterval(() => { void this.sweepTopics(); msgmap.prune(30 * 86400_000); inbox.prune(7 * 86400_000); }, 3600_000);
    void this.resumeAfterWake(true);
  }

  async stop() {
    clearInterval(this.sweepTimer);
    await this.setPresence(false).catch(() => {});
    await this.svc?.stop();
    this.svc = null;
  }

  private warn(what: string, err: unknown) {
    console.warn(`[telegram-surface] ${what}:`, redactSecrets(err instanceof Error ? err.message : String(err)));
  }

  private async setupBot() {
    await this.api.setMyCommands([
      { command: 'status', description: 'What this session is doing' },
      { command: 'model', description: 'Switch model' },
      { command: 'stop', description: 'Stop the running turn' },
      { command: 'new', description: 'Start a new session' },
      { command: 'sessions', description: 'Open a recent session' },
    ]);
    if (this.cfg.topics) {
      // topics in the private chat with the bot, a sidebar, and new threads from the general chat
      await (this.api as any).setMySettings?.({ has_topics_enabled: true, allows_users_to_create_topics: true, has_topic_sidebar: true }).catch((err: unknown) => this.warn('topics setting', err));
      const me: any = await this.api.getMe().catch(() => null);
      this.topicsOn = !!me?.has_topics_enabled;
    } else {
      await (this.api as any).setMySettings?.({ has_topics_enabled: false }).catch(() => {});
      this.topicsOn = false;
    }
    await this.setPresence(true);
  }

  // the bot's profile line is the only presence telegram gives bots
  async setPresence(awake: boolean) {
    if (!this.svc) return;
    const time = new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
    const text = awake ? '🟢 Mac awake' : `😴 Mac asleep since ${time}. Messages wait (Telegram keeps them 24 h)`;
    await this.api.setMyShortDescription(text).catch(() => {});
  }

  async onSuspend() { await this.setPresence(false); }
  async onResume() { this.svc?.restart(); await this.resumeAfterWake(); }

  // fresh = the gateway just started, so nothing accepted earlier is still being worked on
  private async resumeAfterWake(fresh = false) {
    await this.setPresence(true).catch(() => {});
    // anything we accepted but never answered (restart, sleep) runs again, oldest first
    for (const item of inbox.open()) {
      if (item.state === 'working' && !fresh) continue;
      try {
        const m = JSON.parse(item.payload) as TgInbound;
        if (Date.now() - item.createdAt > 24 * 3600_000) { inbox.setState(item.chatId, item.messageId, 'failed'); continue; }
        await this.dispatch(m, item.sessionKey);
      } catch (err) { this.warn('replay inbox', err); }
    }
  }

  // ---- inbound ----

  private async onInbound(m: TgInbound) {
    this.ownerChat = this.ownerChat || m.chatId;
    // a pasted oauth code (or /done, /cancel) finishes a pending re-login first
    if (await this.bridge.tryReauth(m.chatId, m.text).catch(() => false)) return;
    const label = m.text.trim();
    if (label === 'Home') return this.showHome(m.chatId, true);
    if (label === 'Stop') return this.onCommand({ chatId: m.chatId, messageId: m.messageId, threadId: m.threadId, fromId: m.fromId, cmd: 'stop', args: '' });
    if (label === 'Model') return this.onCommand({ chatId: m.chatId, messageId: m.messageId, threadId: m.threadId, fromId: m.fromId, cmd: 'model', args: '' });

    // a reply to an open question with text answers it (the "other" answer)
    if (m.replyToMessageId) {
      for (const q of this.questions.values()) {
        if (q.chatId === m.chatId && q.messageId === m.replyToMessageId) {
          await react(this.api, m.chatId, m.messageId, '👍');
          return this.answerCurrent(q, label);
        }
      }
    }

    const sessionKey = await this.routeSession(m);
    if (!sessionKey) return;
    inbox.add({ chatId: m.chatId, messageId: m.messageId, sessionKey, payload: JSON.stringify(m) });
    await this.dispatch(m, sessionKey);
  }

  // which session a message belongs to: reply target, then topic, then general -> new session
  private async routeSession(m: TgInbound): Promise<string | null> {
    if (m.replyToMessageId) {
      const sk = msgmap.get(m.chatId, m.replyToMessageId);
      if (sk) return sk;
    }
    if (this.topicsOn && m.threadId && m.threadId !== 1) {
      const t = topics.byThread(m.chatId, m.threadId);
      if (t) return kv.get(`topic-current:${t.sessionKey}`) || t.sessionKey;
      // a thread the client made from the general chat: it becomes a new session
      const sk = this.bridge.telegramSessionKey(m.chatId, m.threadId);
      topics.put({ sessionKey: sk, chatId: m.chatId, threadId: m.threadId, title: null });
      void this.nameTopicLater(sk, m.text);
      return sk;
    }
    if (this.topicsOn) {
      const sk = this.bridge.telegramSessionKey(m.chatId, Date.now());
      const t = await this.ensureTopic(sk, titleFrom(m.text));
      if (t) {
        await sendFormatted(this.api, m.chatId, fmt(link('Opened', topicUrl(this.username, t.threadId)), ' in its own thread'), { replyTo: m.messageId, silent: true }).catch(() => {});
        await sendFormatted(this.api, m.chatId, quote(m.text || '(attachment)'), { threadId: t.threadId, silent: true }).catch(() => {});
      }
      return sk;
    }
    // one-chat mode: the last telegram session of this chat
    return kv.get(`chat-current:${m.chatId}`) || this.bridge.telegramSessionKey(m.chatId);
  }

  private async dispatch(m: TgInbound, sessionKey: string) {
    // replying to a desktop session from the phone pulls it in
    this.follow(sessionKey);
    if (!this.topicsOn) kv.set(`chat-current:${m.chatId}`, sessionKey);
    await react(this.api, m.chatId, m.messageId, '👀');
    inbox.setState(m.chatId, m.messageId, 'working');
    const list = this.activeInbound.get(sessionKey) || [];
    list.push({ chatId: m.chatId, messageId: m.messageId });
    this.activeInbound.set(sessionKey, list);
    topics.touch(topicKeyFor(sessionKey, this.sessionSource.get(sessionKey)));

    const images: Array<{ data: string; mediaType: string }> = [];
    const notes: string[] = [];
    for (const md of m.media) {
      if (md.error) { notes.push(`[${md.kind} not received: ${md.error}]`); continue; }
      if (md.kind === 'photo' && md.path && md.mime) {
        try {
          const { readFileSync } = await import('node:fs');
          images.push({ data: readFileSync(md.path).toString('base64'), mediaType: md.mime });
          notes.push(`[photo saved at ${md.path}]`);
          continue;
        } catch { /* fall through to the path */ }
      }
      if (md.kind === 'voice note') notes.push(`[voice note at ${md.path}: dorabot can't listen to audio yet; ask the user to type it if you need the content]`);
      else notes.push(`[${md.kind} at ${md.path} (${md.mime})]`);
    }
    // tell the user straight away when something didn't arrive
    const missing = m.media.filter(x => x.error);
    if (missing.length) await sendFormatted(this.api, m.chatId, fmt(`Couldn't get the ${missing[0].kind}: ${missing[0].error}`), { replyTo: m.messageId, silent: true }).catch(() => {});

    const parts = [
      m.forwardedFrom ? `[forwarded from ${m.forwardedFrom}]` : '',
      m.replyToText && !msgmap.get(m.chatId, m.replyToMessageId || 0) ? `[replying to: ${m.replyToText.slice(0, 500)}]` : '',
      m.text,
      ...notes,
    ].filter(Boolean);
    try {
      await this.bridge.sendToSession({
        sessionKey,
        prompt: parts.join('\n'),
        images: images.length ? images : undefined,
        source: `telegram/${m.chatId}`,
        channel: 'telegram',
        chatId: m.chatId,
        replyToId: m.replyToMessageId ? String(m.replyToMessageId) : undefined,
      });
    } catch (err) {
      await this.fail(sessionKey, `couldn't start: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  // ---- topics ----

  private async ensureTopic(topicKey: string, title?: string): Promise<Topic | null> {
    if (!this.topicsOn || !this.ownerChat) return null;
    const existing = topics.bySession(topicKey);
    if (existing) return existing;
    const pending = this.topicCreating.get(topicKey);
    if (pending) return pending;
    const p = (async () => {
      try {
        const name = (title || this.bridge.meta(topicKey)?.title || 'Session').slice(0, 120);
        const color = topicKey.startsWith('schedule:') ? 16766590 : topicKey.startsWith('desktop:') ? 7322096 : 9367192;
        const t = await this.api.createForumTopic(Number(this.ownerChat), name, { icon_color: color as any });
        topics.put({ sessionKey: topicKey, chatId: this.ownerChat!, threadId: t.message_thread_id, title: name });
        void this.sweepTopics();
        return topics.bySession(topicKey) || null;
      } catch (err) {
        this.warn('create topic', err);
        return null;
      } finally {
        this.topicCreating.delete(topicKey);
      }
    })();
    this.topicCreating.set(topicKey, p);
    return p;
  }

  // "thinking" arrives before the prompt, so a topic can be born without a name: name it from the prompt
  private async nameFromPrompt(sk: string, prompt: string) {
    const tk = topicKeyFor(sk, this.sessionSource.get(sk));
    if (tk.startsWith('schedule:')) return;
    await this.topicCreating.get(tk);
    const t = topics.bySession(tk);
    if (!t || (t.title && t.title !== 'Session' && t.title !== 'New session')) return;
    const name = titleFrom(prompt.replace(/\n\n\(sent from Telegram on the phone\)$/, ''));
    await this.api.editForumTopic(Number(t.chatId), t.threadId, { name }).catch(() => {});
    topics.rename(tk, name);
  }

  private async nameTopicLater(sessionKey: string, text: string) {
    const t = topics.bySession(sessionKey);
    if (!t) return;
    const name = titleFrom(text);
    await this.api.editForumTopic(Number(t.chatId), t.threadId, { name }).catch(() => {});
    topics.rename(sessionKey, name);
  }

  // topics of sessions idle over a week go, newest twenty stay; dorabot keeps the history
  private async sweepTopics() {
    const all = topics.all();
    const cutoff = Date.now() - TOPIC_KEEP_DAYS * 86400_000;
    for (const [i, t] of all.entries()) {
      const active = this.bridge.meta(kv.get(`topic-current:${t.sessionKey}`) || t.sessionKey)?.active;
      if (active || t.sessionKey === 'schedule:pulse') continue;
      if (t.lastActiveAt < cutoff || i >= TOPIC_CAP) {
        await this.api.deleteForumTopic(Number(t.chatId), t.threadId).catch(() => {});
        topics.remove(t.sessionKey);
        this.unfollow(kv.get(`topic-current:${t.sessionKey}`) || t.sessionKey);
      }
    }
  }

  // where a session's output goes: its topic, or the main chat
  private async place(sessionKey: string, titleHint?: string): Promise<{ chatId: string; threadId?: number } | null> {
    const chat = this.ownerChat;
    if (!chat) return null;
    const tk = topicKeyFor(sessionKey, this.sessionSource.get(sessionKey));
    if (tk !== sessionKey) kv.set(`topic-current:${tk}`, sessionKey);
    if (!this.topicsOn) return { chatId: chat };
    const name = tk === 'schedule:pulse' ? 'Pulse' : tk.startsWith('schedule:') ? this.bridge.scheduleTitle(tk.slice(9)) : (this.bridge.meta(sessionKey)?.title || (titleHint ? titleFrom(titleHint) : undefined));
    const t = await this.ensureTopic(tk, name);
    if (t) topics.touch(tk);
    return { chatId: chat, threadId: t?.threadId };
  }

  // the message tool asks this before sending to the owner chat, so automation pings land in their topic
  async threadFor(sessionKey: string, source?: string): Promise<number | undefined> {
    if (source) this.sessionSource.set(sessionKey, source);
    return (await this.place(sessionKey))?.threadId;
  }

  noteOutbound(chatId: string, messageId: number, sessionKey: string) {
    msgmap.put(chatId, messageId, sessionKey);
  }

  // ---- events from the gateway ----

  handleEvent(ev: WsEvent) {
    if (!this.svc || !this.ownerChat) return;
    const d = (ev.data || {}) as any;
    const sk: string | undefined = d.sessionKey;
    try {
      switch (ev.event) {
        case 'agent.user_message':
          if (sk && d.source) this.sessionSource.set(sk, d.source);
          if (sk && d.prompt) void this.nameFromPrompt(sk, d.prompt);
          if (sk && !String(d.source || '').startsWith('telegram/') && this.mirrors(sk)) void this.mirrorPrompt(sk, d.prompt);
          break;
        case 'agent.status':
          if (sk && this.mirrors(sk)) this.onAgentStatus(sk, d.status, d.toolName, d.toolDetail);
          break;
        case 'agent.result':
          if (sk) void this.onResult(sk, d.result || '', d.end);
          break;
        case 'agent.error':
          if (sk) void this.fail(sk, d.error || 'unknown error');
          break;
        case 'agent.ask_user':
          if (sk && this.renders(sk)) void this.showQuestion(d.requestId, sk, d.questions || []);
          break;
        case 'agent.question_state':
          if (d.requestId && d.status && d.status !== 'pending') void this.closeQuestion(d.requestId, d.status);
          break;
        case 'agent.question_dismissed':
          if (d.requestId) void this.closeQuestion(d.requestId, 'dismissed');
          break;
        case 'agent.tool_approval':
          if (sk && this.renders(sk)) void this.showApproval(d.requestId, sk, d.toolName, d.input || {});
          break;
        case 'agent.tool_approval_resolved':
          if (d.requestId) void this.closeApproval(d.requestId, !!d.approved);
          break;
        case 'agent.notice':
          if (sk) void this.onNotice(sk, d.message || {});
          break;
      }
      if (['status.update', 'session.update', 'agent.result', 'agent.error', 'agent.ask_user', 'agent.tool_approval', 'tasks.run', 'calendar.result', 'projects.update'].includes(ev.event)) this.scheduleHome();
    } catch (err) {
      this.warn(`event ${ev.event}`, err);
    }
  }

  private isAutomation(sk: string) {
    return (this.sessionSource.get(sk) || '').startsWith('calendar/');
  }

  // what telegram mirrors: its own sessions and desktop sessions you pulled in.
  // automation runs only speak through their own message tool sends
  private mirrors(sk: string): boolean {
    if (this.isAutomation(sk)) return false;
    return this.isTelegram(sk) || this.followed.has(sk);
  }

  // questions and approvals reach the phone for mirrored sessions and scheduled runs
  renders(sk?: string): boolean {
    if (!sk || !this.svc?.status().connected) return false;
    return this.mirrors(sk) || this.isAutomation(sk);
  }

  private follow(sk: string) {
    if (this.isTelegram(sk) || this.followed.has(sk)) return;
    this.followed.add(sk);
    kv.set('followed', JSON.stringify([...this.followed]));
  }

  private unfollow(sk: string) {
    if (!this.followed.delete(sk)) return;
    kv.set('followed', JSON.stringify([...this.followed]));
  }

  private isTelegram(sk: string) {
    return (this.sessionSource.get(sk) || '').startsWith('telegram/') || sk.startsWith('telegram:');
  }

  // desktop sessions mirror quietly while you sit at the mac
  private quiet(sk: string) {
    return !this.isTelegram(sk) && this.bridge.desktopConnected();
  }

  private async mirrorPrompt(sk: string, prompt: string) {
    const where = await this.place(sk, prompt);
    if (!where || !prompt) return;
    const ids = await sendFormatted(this.api, where.chatId, fmt(italic('you, on the Mac'), '\n', quote(prompt.slice(0, 3500))), { threadId: where.threadId, silent: true }).catch(() => []);
    for (const id of ids) msgmap.put(where.chatId, id, sk);
  }

  private onAgentStatus(sk: string, status: string, tool?: string, detail?: string) {
    if (status === 'idle') return;
    let p = this.progress.get(sk);
    if (!p) {
      p = { chatId: '', headline: 'Thinking', log: [], toolRunning: false, startedAt: Date.now(), lastEditAt: 0, silent: true };
      this.progress.set(sk, p);
      p.creating = this.createProgress(sk, p);
      for (const m of this.activeInbound.get(sk) || []) void react(this.api, m.chatId, m.messageId, '👨‍💻');
    }
    if (status === 'tool_use' && tool) {
      const name = tool.replace(/^mcp__[^_]+__/, '');
      const clean = detail?.replace(/\s+/g, ' ').trim();
      const last = p.log[p.log.length - 1];
      // the detail arrives right after the bare tool name, for the same call
      if (p.toolRunning && last && last.tool === name && !last.detail && clean) last.detail = clean;
      else if (!(p.toolRunning && last && last.tool === name && last.detail === clean)) p.log.push({ tool: name, detail: clean });
      p.toolRunning = true;
      p.headline = headlineFor(tool, detail);
    } else if (status === 'responding') {
      p.toolRunning = false;
      p.headline = 'Writing the answer';
    } else if (status === 'thinking') {
      p.toolRunning = false;
      if (!p.log.length) p.headline = 'Thinking';
    }
    this.scheduleProgressEdit(sk, p);
  }

  private async createProgress(sk: string, p: Progress) {
    const where = await this.place(sk);
    if (!where) return;
    p.chatId = where.chatId;
    p.threadId = where.threadId;
    try {
      const ids = await sendFormatted(this.api, where.chatId, this.progressText(p), { threadId: where.threadId, silent: true, keyboard: stopKeyboard(sk) });
      p.messageId = ids[0];
      p.lastEditAt = Date.now();
    } catch (err) { this.warn('progress', err); }
  }

  // headline, then each tool call on its own line: the recent ones in view, older ones folded
  private progressText(p: Progress): Formatted {
    const mins = Math.floor((Date.now() - p.startedAt) / 60_000);
    const head = fmt(bold(p.headline), mins >= 1 ? ` · ${mins}m` : '');
    if (!p.log.length) return head;
    const step = (e: { tool: string; detail?: string }, running: boolean): Formatted => {
      const d = e.detail ? (e.detail.length > 90 ? e.detail.slice(0, 89) + '…' : e.detail) : '';
      return fmt(running ? '⏳ ' : '✓ ', e.tool, d ? ' ' : '', d ? code(d) : '');
    };
    const VISIBLE = 6;
    const lines = p.log.map((e, i) => step(e, p.toolRunning && i === p.log.length - 1));
    const older = lines.slice(0, Math.max(0, lines.length - VISIBLE));
    const recent = lines.slice(-VISIBLE);
    const join = (ls: Formatted[]) => fmt(...ls.flatMap((l, i) => (i ? ['\n', l] : [l])));
    return older.length
      ? fmt(head, '\n', expandableOf(join(older)), '\n', join(recent))
      : fmt(head, '\n', join(recent));
  }

  private scheduleProgressEdit(sk: string, p: Progress) {
    if (p.editTimer) return;
    const wait = Math.max(0, EDIT_GAP_MS - (Date.now() - p.lastEditAt));
    p.editTimer = setTimeout(async () => {
      p.editTimer = undefined;
      await p.creating;
      if (!p.messageId || this.progress.get(sk) !== p) return;
      p.lastEditAt = Date.now();
      await editFormatted(this.api, p.chatId, p.messageId, this.progressText(p), stopKeyboard(sk)).catch(err => this.warn('progress edit', err));
    }, wait);
  }

  private async clearProgress(sk: string) {
    const p = this.progress.get(sk);
    if (!p) return;
    this.progress.delete(sk);
    clearTimeout(p.editTimer);
    await p.creating;
    if (p.messageId) await this.api.deleteMessage(p.chatId, p.messageId).catch(() => {});
  }

  private async onResult(sk: string, result: string, end?: { isError?: boolean; subtype?: string; errors?: string[]; message?: string }) {
    const delivered = consumeDelivered(sk);
    await this.clearProgress(sk);
    const limitText = end?.message && /limit/i.test(end.message) ? end.message : (/^You've hit your .* limit/i.test(result) ? result : '');
    if (limitText) { await this.limitCard(sk, limitText); return; }
    if (end?.isError) {
      await this.fail(sk, end.errors?.[0] || end.message || end.subtype || 'the turn failed');
      return;
    }
    if (this.mirrors(sk) && result.trim() && !delivered) {
      const where = await this.place(sk);
      if (where) {
        const ids = await sendMarkdown(this.api, where.chatId, result, { threadId: where.threadId, silent: this.quiet(sk) })
          .catch(async err => { this.warn('answer', err); return [] as number[]; });
        for (const id of ids) msgmap.put(where.chatId, id, sk);
        if (!ids.length) { await this.fail(sk, "the answer couldn't be delivered"); return; }
      }
    }
    this.finishInbound(sk, '👍');
  }

  private finishInbound(sk: string, emoji: string) {
    for (const m of this.activeInbound.get(sk) || []) {
      void react(this.api, m.chatId, m.messageId, emoji);
      inbox.setState(m.chatId, m.messageId, emoji === '👍' ? 'done' : 'failed');
    }
    this.activeInbound.delete(sk);
  }

  private async fail(sk: string, reason: string) {
    await this.clearProgress(sk);
    const where = await this.place(sk);
    if (where && (this.mirrors(sk) || this.activeInbound.has(sk))) {
      const ids = await sendFormatted(this.api, where.chatId, fmt('❌ ', redactSecrets(reason).slice(0, 600)), { threadId: where.threadId, silent: this.quiet(sk), keyboard: new InlineKeyboard().text('Retry', `retry:${sk}`) }).catch(() => []);
      for (const id of ids) msgmap.put(where.chatId, id, sk);
    }
    this.finishInbound(sk, '👎');
    this.recordFailure(sk, reason);
  }

  private recordFailure(sk: string, reason: string) {
    const list = JSON.parse(kv.get('failed-recent') || '[]') as Array<{ sk: string; reason: string; at: number }>;
    list.unshift({ sk, reason: reason.slice(0, 120), at: Date.now() });
    kv.set('failed-recent', JSON.stringify(list.slice(0, 5)));
  }

  // ---- limits ----

  private async onNotice(sk: string, m: any) {
    if (m.subtype === 'api_retry' && m.usage_limit) {
      const resets = m.usage_limit.resets_at as number;
      await this.limitCard(sk, `limit reached`, resets, m.usage_limit.rate_limit_type);
    } else if (m.subtype === 'model_refusal_fallback' && this.mirrors(sk)) {
      const where = await this.place(sk);
      if (where) await sendFormatted(this.api, where.chatId, fmt(italic(`${m.original_model} declined this, answered on ${m.fallback_model}`)), { threadId: where.threadId, silent: true }).catch(() => {});
    }
  }

  private async limitCard(sk: string, text: string, resetsAt?: number, type?: string) {
    // desktop sessions you didn't pull in handle their own limits on the mac
    if (!this.mirrors(sk)) return;
    if (resetsAt) kv.set('limit-until', String(resetsAt));
    // one card per session per wait
    const last = this.limitCardAt.get(sk) || 0;
    if (Date.now() - last < 10 * 60_000) return;
    this.limitCardAt.set(sk, Date.now());
    await this.clearProgress(sk);
    const meta = this.bridge.meta(sk);
    const model = meta?.model || '';
    const modelOnly = !!type && /opus|sonnet/.test(type);
    const fallback = /opus|fable/.test(model) || type === 'seven_day_opus' ? 'claude-sonnet-5-6' : undefined;
    if (this.cfg.autoSwitchOnLimit && fallback && (modelOnly || !type) && meta?.provider === 'claude') {
      const msg = await this.bridge.switchAndRetry(sk, { model: fallback }).catch(err => `couldn't switch: ${err.message}`);
      const where = await this.place(sk);
      if (where) await sendFormatted(this.api, where.chatId, fmt(italic(`${prettyModel(model)} limit${resetsAt ? ' until ' : ''}`), resetsAt ? localTime(resetsAt, new Date(resetsAt * 1000).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })) : '', italic(`. ${msg}`)), { threadId: where.threadId, silent: true }).catch(() => {});
      return;
    }
    const where = await this.place(sk);
    if (!where) return;
    // a whole-plan limit blocks every model of the plan: only offer a switch when it helps
    const kb = fallback && (modelOnly || !type) ? new InlineKeyboard().text(prettyModel(fallback), `switch:${sk}:${fallback}`) : undefined;
    const until = resetsAt ? fmt(' until ', localTime(resetsAt, new Date(resetsAt * 1000).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }))) : fmt('');
    const ids = await sendFormatted(this.api, where.chatId, fmt(bold(`${prettyModel(model) || 'Plan'} limit`), until, resetsAt ? '' : `\n${text.slice(0, 300)}`), { threadId: where.threadId, keyboard: kb }).catch(() => [] as number[]);
    for (const id of ids) msgmap.put(where.chatId, id, sk);
    this.finishInbound(sk, '😴');
  }

  // ---- questions ----

  private async showQuestion(requestId: string, sk: string, questions: any[]) {
    const where = await this.place(sk);
    if (!where) return;
    const q: QuestionUi = {
      requestId, sessionKey: sk, index: 0, answers: {}, picked: new Set(), chatId: where.chatId, threadId: where.threadId,
      questions: questions.map(x => ({ question: x.question || '', options: x.options || [], multiSelect: !!x.multiSelect })),
    };
    this.questions.set(requestId, q);
    await this.clearProgress(sk);
    await this.renderQuestion(q, true);
  }

  private questionText(q: QuestionUi): Formatted {
    const cur = q.questions[q.index];
    const lines = cur.options.filter(o => o.description).map(o => fmt('• ', bold(o.label), `: ${o.description}`));
    return fmt('❓ ', markdownToEntities(cur.question), lines.length ? '\n' : '', ...lines.flatMap((l, i) => (i ? ['\n', l] : [l])), '\n', italic(cur.multiSelect ? 'Pick any, then Done. Or reply with your own answer.' : 'Or reply with your own answer.'));
  }

  private questionKeyboard(q: QuestionUi): InlineKeyboard {
    const cur = q.questions[q.index];
    const kb = new InlineKeyboard();
    cur.options.forEach((o, i) => {
      const mark = cur.multiSelect && q.picked.has(i) ? '✓ ' : '';
      kb.text(`${mark}${o.label}`.slice(0, 60), `q:${q.requestId}:${i}`);
      if (i % 2 === 1) kb.row();
    });
    if (cur.multiSelect) kb.row().text('Done', `qd:${q.requestId}`);
    return kb;
  }

  private async renderQuestion(q: QuestionUi, fresh: boolean) {
    const text = this.questionText(q);
    const kb = this.questionKeyboard(q);
    if (fresh || !q.messageId) {
      // questions always notify: they block the session
      const ids = await sendFormatted(this.api, q.chatId, text, { threadId: q.threadId, keyboard: kb }).catch(err => { this.warn('question', err); return [] as number[]; });
      q.messageId = ids[ids.length - 1];
      for (const id of ids) msgmap.put(q.chatId, id, q.sessionKey);
    } else {
      await editFormatted(this.api, q.chatId, q.messageId, text, kb).catch(() => {});
    }
  }

  private async answerCurrent(q: QuestionUi, answer: string) {
    const cur = q.questions[q.index];
    q.answers[cur.question] = answer;
    if (q.messageId) await editFormatted(this.api, q.chatId, q.messageId, fmt('❓ ', markdownToEntities(cur.question), '\n', bold(answer))).catch(() => {});
    q.index++;
    q.picked.clear();
    if (q.index < q.questions.length) { await this.renderQuestion(q, true); return; }
    this.questions.delete(q.requestId);
    if (!this.bridge.answerQuestion(q.requestId, q.answers)) {
      // the wait ended already: the answer goes in as a normal message
      await this.bridge.sendToSession({ sessionKey: q.sessionKey, prompt: Object.entries(q.answers).map(([k, v]) => `${k}\n-> ${v}`).join('\n\n'), source: `telegram/${q.chatId}`, channel: 'telegram', chatId: q.chatId });
    }
  }

  private async closeQuestion(requestId: string, state: string) {
    const q = this.questions.get(requestId);
    if (!q) return;
    this.questions.delete(requestId);
    if (!q.messageId) return;
    const cur = q.questions[q.index];
    const note = state === 'answered' ? 'answered on the Mac' : state === 'timeout' ? 'no answer in time' : 'closed';
    await editFormatted(this.api, q.chatId, q.messageId, fmt('❓ ', markdownToEntities(cur?.question || ''), '\n', italic(note))).catch(() => {});
  }

  // ---- approvals ----

  private async showApproval(requestId: string, sk: string, toolName: string, input: Record<string, unknown>) {
    const where = await this.place(sk);
    if (!where) return;
    const detail = toolName.toLowerCase() === 'bash' ? String(input.command || '') : JSON.stringify(input, null, 2);
    const text = fmt('⚠️ ', bold(toolName), '\n', expandable(detail.length > 3500 ? detail.slice(0, 3500) : detail));
    const kb = new InlineKeyboard().text('Allow', `ap:${requestId}:1`).text('Allow for this session', `ap:${requestId}:s`).row().text('Deny', `ap:${requestId}:0`);
    const ids = await sendFormatted(this.api, where.chatId, text, { threadId: where.threadId, keyboard: kb }).catch(err => { this.warn('approval', err); return [] as number[]; });
    // too long to show whole: send it as a file too, so nothing is approved unseen
    if (detail.length > 3500) {
      const { writeFileSync, mkdtempSync } = await import('node:fs');
      const { join } = await import('node:path');
      const { tmpdir } = await import('node:os');
      const f = join(mkdtempSync(join(tmpdir(), 'dorabot-approval-')), `${toolName}.txt`);
      writeFileSync(f, detail);
      await sendFile(this.api, where.chatId, f, undefined, { threadId: where.threadId, silent: true }).catch(() => {});
    }
    const id = ids[ids.length - 1];
    if (id) { this.approvals.set(requestId, { chatId: where.chatId, messageId: id, text }); msgmap.put(where.chatId, id, sk); }
  }

  private async closeApproval(requestId: string, approved: boolean) {
    const a = this.approvals.get(requestId);
    if (!a) return;
    this.approvals.delete(requestId);
    await editFormatted(this.api, a.chatId, a.messageId, fmt(a.text, '\n', italic(approved ? 'allowed' : 'denied'))).catch(() => {});
  }

  // ---- buttons ----

  private async onCallback(c: TgCallback) {
    const ack = (text?: string, alert = false) => this.api.answerCallbackQuery(c.id, text ? { text, show_alert: alert } : {}).catch(() => {});
    const [kind, ...rest] = c.data.split(':');
    try {
      if (kind === 'noop') return void ack();
      if (kind === 'q' || kind === 'qd') {
        const q = this.questions.get(rest[0]);
        if (!q) return void ack('This question is closed', true);
        const cur = q.questions[q.index];
        if (kind === 'qd') {
          const labels = [...q.picked].sort().map(i => cur.options[i].label);
          if (!labels.length) return void ack('Pick at least one');
          await ack();
          return this.answerCurrent(q, labels.join(', '));
        }
        const i = Number(rest[1]);
        if (cur.multiSelect) {
          q.picked.has(i) ? q.picked.delete(i) : q.picked.add(i);
          await ack();
          return this.renderQuestion(q, false);
        }
        await ack();
        return this.answerCurrent(q, cur.options[i]?.label || `Option ${i + 1}`);
      }
      if (kind === 'ap') {
        const [requestId, how] = rest;
        const ok = this.bridge.resolveApproval(requestId, how !== '0', { reason: how === '0' ? 'denied on Telegram' : undefined, allowForSession: how === 's' });
        if (!ok) { await this.closeApproval(requestId, false); return void ack('This request expired', true); }
        await ack();
        return this.closeApproval(requestId, how !== '0');
      }
      if (kind === 'stop') {
        const sk = rest.join(':');
        const ok = await this.bridge.interrupt(sk);
        return void ack(ok ? 'Stopping' : 'Nothing running');
      }
      if (kind === 'retry') {
        const sk = rest.join(':');
        await ack();
        const msg = await this.bridge.switchAndRetry(sk, {});
        return void this.say(c, msg);
      }
      if (kind === 'switch') {
        const target = rest.pop()!;
        const sk = rest.join(':');
        await ack();
        const msg = await this.bridge.switchAndRetry(sk, target === 'codex' ? { provider: 'codex' } : { model: target });
        return void this.say(c, msg);
      }
      if (kind === 'm') {
        // m:<scope>:<model>; scope is a session key or "*" for every session
        const model = rest.pop()!;
        const scope = rest.join(':');
        await this.bridge.setModel(scope === '*' ? null : scope, model);
        await ack(`${prettyModel(model)}${scope === '*' ? ' everywhere' : ''}`);
        return this.renderStatusCard(c.chatId, c.threadId, scope === '*' ? null : scope, c.messageId);
      }
      if (kind === 'mv') {
        // m view: show the model list on the card
        const scope = rest.join(':');
        await ack();
        return this.renderModelPicker(c.chatId, c.threadId, scope === '*' ? null : scope, c.messageId);
      }
      if (kind === 'e') {
        const level = rest.pop()!;
        const sk = rest.join(':');
        await this.bridge.setEffort(sk, level);
        await ack(`Effort ${level}`);
        return this.renderStatusCard(c.chatId, c.threadId, sk, c.messageId);
      }
      if (kind === 'ev') {
        const sk = rest.join(':');
        await ack();
        const meta = this.bridge.meta(sk);
        const kb = new InlineKeyboard();
        for (const lvl of this.bridge.efforts(meta?.model)) kb.text(lvl === meta?.effort ? `• ${lvl}` : lvl, `e:${sk}:${lvl}`);
        kb.row().text('Back', `card:${sk}`);
        return void editFormatted(this.api, c.chatId, c.messageId, fmt(bold('Effort')), kb).catch(() => {});
      }
      if (kind === 'f') {
        const on = rest.pop() === '1';
        const sk = rest.join(':');
        await this.bridge.setFast(sk, on);
        await ack(on ? 'Fast on' : 'Fast off');
        return this.renderStatusCard(c.chatId, c.threadId, sk, c.messageId);
      }
      if (kind === 'card') {
        const sk = rest.join(':');
        await ack();
        return this.renderStatusCard(c.chatId, c.threadId, sk || null, c.messageId);
      }
      if (kind === 'new') {
        await ack();
        return this.startNew(c.chatId);
      }
      if (kind === 'open') {
        const sk = rest.join(':');
        await ack();
        return this.openSession(c.chatId, sk);
      }
      await ack();
    } catch (err) {
      this.warn('callback', err);
      await ack('That failed, try again', true);
    }
  }

  private async say(c: { chatId: string; threadId?: number }, text: string) {
    await sendFormatted(this.api, c.chatId, fmt(italic(text)), { threadId: c.threadId, silent: true }).catch(() => {});
  }

  // ---- commands ----

  private sessionForPlace(chatId: string, threadId?: number): string | null {
    if (this.topicsOn && threadId && threadId !== 1) {
      const t = topics.byThread(chatId, threadId);
      return t ? kv.get(`topic-current:${t.sessionKey}`) || t.sessionKey : null;
    }
    return this.topicsOn ? null : kv.get(`chat-current:${chatId}`) || null;
  }

  private async onCommand(c: TgCommand) {
    const sk = this.sessionForPlace(c.chatId, c.threadId);
    switch (c.cmd) {
      case 'status':
        if (!sk) return this.showHome(c.chatId, true);
        return this.renderStatusCard(c.chatId, c.threadId, sk);
      case 'model':
        return this.renderModelPicker(c.chatId, c.threadId, sk);
      case 'stop': {
        if (sk) {
          const ok = await this.bridge.interrupt(sk);
          if (!ok) await sendFormatted(this.api, c.chatId, fmt(italic('Nothing running here')), { threadId: c.threadId, silent: true });
          return;
        }
        const running = this.bridge.home().running;
        if (!running.length) return void sendFormatted(this.api, c.chatId, fmt(italic('Nothing running')), { silent: true });
        if (running.length === 1) { await this.bridge.interrupt(running[0].sessionKey); return; }
        const kb = new InlineKeyboard();
        for (const r of running.slice(0, 8)) kb.text(r.title.slice(0, 40), `stop:${r.sessionKey}`).row();
        return void sendFormatted(this.api, c.chatId, fmt(bold('Stop which?')), { keyboard: kb, silent: true });
      }
      case 'new':
        if (sk && !this.topicsOn) await this.bridge.reset(sk);
        return this.startNew(c.chatId);
      case 'sessions': {
        const list = this.bridge.recentSessions(10);
        if (!list.length) return void sendFormatted(this.api, c.chatId, fmt(italic('No sessions yet')), { threadId: c.threadId, silent: true });
        const kb = new InlineKeyboard();
        for (const s of list) kb.text(`${s.active ? '● ' : ''}${s.title}`.slice(0, 50), `open:${s.sessionKey}`).row();
        return void sendFormatted(this.api, c.chatId, fmt(bold('Recent sessions')), { threadId: c.threadId, keyboard: kb, silent: true });
      }
    }
  }

  private async startNew(chatId: string) {
    const sk = this.bridge.telegramSessionKey(chatId, Date.now());
    if (this.topicsOn) {
      const t = await this.ensureTopic(sk, 'New session');
      if (t) {
        await sendFormatted(this.api, chatId, fmt(italic('New session. Type here to start.')), { threadId: t.threadId, silent: true, keyboard: KEEP_KEYBOARD as any });
        return;
      }
    }
    kv.set(`chat-current:${chatId}`, sk);
    await sendFormatted(this.api, chatId, fmt(italic('New session. Type to start.')), { silent: true, keyboard: KEEP_KEYBOARD as any });
  }

  private async openSession(chatId: string, sk: string) {
    // pulling a desktop session in: from now on it lives in its thread too
    this.follow(sk);
    if (!this.topicsOn) {
      kv.set(`chat-current:${chatId}`, sk);
      await sendFormatted(this.api, chatId, fmt(italic(`Now in: ${this.bridge.meta(sk)?.title || 'session'}`), '\n', this.bridge.recap(sk)), { silent: true });
      return;
    }
    const existed = !!topics.bySession(topicKeyFor(sk, this.sessionSource.get(sk)));
    const where = await this.place(sk);
    if (!where?.threadId) return;
    if (!existed) {
      const recap = this.bridge.recap(sk);
      if (recap) await sendMarkdown(this.api, chatId, recap, { threadId: where.threadId, silent: true }).catch(() => {});
    }
    await sendFormatted(this.api, chatId, fmt(link(this.bridge.meta(sk)?.title || 'Open', topicUrl(this.username, where.threadId))), { silent: true });
  }

  private async renderStatusCard(chatId: string, threadId: number | undefined, sk: string | null, editId?: number) {
    if (!sk) return this.renderModelPicker(chatId, threadId, null, editId);
    const meta = this.bridge.meta(sk);
    if (!meta) return void sendFormatted(this.api, chatId, fmt(italic('This session is gone')), { threadId, silent: true });
    const p = this.progress.get(sk);
    const lines: Formatted[] = [];
    lines.push(meta.active ? fmt(bold(p?.headline || 'Working'), p ? ` · ${Math.max(1, Math.floor((Date.now() - p.startedAt) / 60_000))}m` : '') : fmt(bold('Idle')));
    lines.push(fmt(`${prettyModel(meta.model || '')}${meta.effort ? ` · ${meta.effort}` : ''}${meta.fast ? ' · fast' : ''}`));
    const usage = this.limitLine();
    if (usage) lines.push(usage);
    const kb = new InlineKeyboard()
      .text('Model', `mv:${sk}`).text('Effort', `ev:${sk}`).text(meta.fast ? 'Fast off' : 'Fast on', `f:${sk}:${meta.fast ? 0 : 1}`).row();
    if (meta.active) kb.text('Stop', `stop:${sk}`);
    kb.text('New session', 'new');
    const text = fmt(...lines.flatMap((l, i) => (i ? ['\n', l] : [l])));
    if (editId) await editFormatted(this.api, chatId, editId, text, kb).catch(() => {});
    else await sendFormatted(this.api, chatId, text, { threadId, keyboard: kb, silent: true });
  }

  private limitLine(): Formatted | null {
    const raw = kv.get('limit-until');
    if (!raw) return null;
    const until = Number(raw);
    if (until * 1000 < Date.now()) return null;
    return fmt('Limit until ', localTime(until, new Date(until * 1000).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })));
  }

  private async renderModelPicker(chatId: string, threadId: number | undefined, sk: string | null, editId?: number) {
    const models = await this.bridge.models().catch(() => [] as ModelChoice[]);
    const current = sk ? this.bridge.meta(sk)?.model : undefined;
    const kb = new InlineKeyboard();
    const scope = sk || '*';
    models.forEach((m, i) => {
      kb.text(m.value === current ? `• ${m.label}` : m.label, `m:${scope}:${m.value}`);
      if (i % 2 === 1) kb.row();
    });
    if (sk) {
      kb.row();
      for (const m of models.filter(x => x.value === current)) kb.text(`Use ${m.label} everywhere`, `m:*:${m.value}`);
      kb.row().text('Back', `card:${sk}`);
    }
    const text = fmt(bold(sk ? 'Model for this session' : 'Default model for every session'));
    if (editId) await editFormatted(this.api, chatId, editId, text, kb).catch(() => {});
    else await sendFormatted(this.api, chatId, text, { threadId, keyboard: kb, silent: true });
  }

  // ---- home ----

  private scheduleHome() {
    if (this.homeTimer) return;
    const wait = Math.max(0, HOME_GAP_MS - (Date.now() - this.homeLastAt));
    this.homeTimer = setTimeout(() => { this.homeTimer = undefined; void this.showHome(this.ownerChat!, false); }, wait);
  }

  private homeText(): Formatted {
    const h = this.bridge.home();
    const user = this.svc?.bot.botInfo.username || '';
    const at = (sk: string, label: string) => {
      const t = topics.bySession(topicKeyFor(sk, this.sessionSource.get(sk)));
      return t && this.topicsOn ? link(label, topicUrl(user, t.threadId)) : fmt(label);
    };
    const sections: Formatted[] = [];
    const section = (title: string, rows: Formatted[]) => { if (rows.length) sections.push(fmt(bold(title), '\n', ...rows.flatMap((r, i) => (i ? ['\n', r] : [r])))); };
    section('Waiting on you', h.waiting.map(w => fmt('• ', at(w.sessionKey, w.what.slice(0, 80)))));
    section('Running', h.running.map(r => fmt('• ', at(r.sessionKey, r.title.slice(0, 60)), r.headline ? ` · ${r.headline}` : '')));
    section('Tasks in progress', h.tasks.map(t => fmt(`• #${t.id} ${t.title.slice(0, 70)}`)));
    section('Next up', h.next.slice(0, 5).map(n => fmt('• ', localTime(Math.floor(n.at / 1000), new Date(n.at).toLocaleString([], { weekday: 'short', hour: '2-digit', minute: '2-digit' })), ` ${n.title.slice(0, 60)}`)));
    const failed = (JSON.parse(kv.get('failed-recent') || '[]') as Array<{ sk: string; reason: string; at: number }>).filter(f => Date.now() - f.at < 12 * 3600_000);
    section('Failed', failed.slice(0, 3).map(f => fmt('• ', at(f.sk, this.bridge.meta(f.sk)?.title || 'session'), `: ${f.reason}`)));
    return sections.length ? fmt(...sections.flatMap((s, i) => (i ? ['\n\n', s] : [s]))) : fmt(italic('All quiet'));
  }

  private async showHome(chatId: string, explicit: boolean) {
    if (!chatId) return;
    this.homeLastAt = Date.now();
    const text = this.homeText();
    const kb = new InlineKeyboard().text('New session', 'new');
    const existing = Number(kv.get(`home:${chatId}`) || 0);
    if (existing && !explicit) {
      try { await editFormatted(this.api, chatId, existing, text, kb); return; } catch { /* gone: make a new one */ }
    }
    if (existing && explicit) await this.api.deleteMessage(chatId, existing).catch(() => {});
    const ids = await sendFormatted(this.api, chatId, text, { silent: true, keyboard: kb }).catch(() => [] as number[]);
    if (!ids[0]) return;
    kv.set(`home:${chatId}`, String(ids[0]));
    await this.api.pinChatMessage(chatId, ids[0], { disable_notification: true }).catch(() => {});
  }
}

// ---- small helpers ----

// the message tool marks a turn delivered when it sent to the session's own chat
const deliveredTurns = new Set<string>();
export function markDelivered(sessionKey: string) { deliveredTurns.add(sessionKey); }
function consumeDelivered(sessionKey: string) { const had = deliveredTurns.has(sessionKey); deliveredTurns.delete(sessionKey); return had; }

// a collapsed quote around already formatted text (keeps its own entities)
function expandableOf(f: Formatted): Formatted {
  return { text: f.text, entities: [{ type: 'expandable_blockquote', offset: 0, length: f.text.length } as Formatted['entities'][number], ...f.entities] };
}

function stopKeyboard(sk: string) { return new InlineKeyboard().text('Stop', `stop:${sk}`); }

function topicUrl(username: string, threadId: number) { return `https://t.me/${username}/${threadId}`; }

function titleFrom(text: string): string {
  const t = (text || 'New session').replace(/\s+/g, ' ').trim();
  return t.length > 48 ? t.slice(0, 47) + '…' : t || 'New session';
}

export function prettyModel(id: string): string {
  const m = id.match(/claude-(opus|sonnet|haiku|fable)-(\d+)-(\d+)/);
  if (m) return `${m[1][0].toUpperCase()}${m[1].slice(1)} ${m[2]}.${m[3]}`;
  return id;
}

function headlineFor(tool: string, detail?: string): string {
  const d = (detail || '').replace(/\s+/g, ' ').trim();
  const short = d.length > 60 ? d.slice(0, 59) + '…' : d;
  const t = tool.replace(/^mcp__[^_]+__/, '');
  switch (t) {
    case 'Bash': return short ? `Running ${short}` : 'Running a command';
    case 'Read': return short ? `Reading ${short.split('/').pop()}` : 'Reading';
    case 'Edit': case 'Write': case 'MultiEdit': return short ? `Editing ${short.split('/').pop()}` : 'Editing';
    case 'Grep': case 'Glob': return 'Searching the code';
    case 'WebSearch': return short ? `Searching: ${short}` : 'Searching the web';
    case 'WebFetch': return 'Reading a page';
    case 'browser': return 'Using the browser';
    case 'Task': case 'Agent': return 'Running a subagent';
    case 'message': return 'Sending a message';
    default: return short ? `${t}: ${short}` : t;
  }
}

