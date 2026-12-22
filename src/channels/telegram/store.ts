// telegram state that must survive restarts: which topic belongs to which session,
// which bot message belongs to which session (reply routing), inbound not yet answered.
import { getDb } from '../../db.js';

let ready = false;
function db() {
  const d = getDb();
  if (!ready) {
    d.exec(`
      CREATE TABLE IF NOT EXISTS tg_topics (
        session_key TEXT PRIMARY KEY,
        chat_id TEXT NOT NULL,
        thread_id INTEGER NOT NULL,
        title TEXT,
        created_at INTEGER NOT NULL,
        last_active_at INTEGER NOT NULL
      );
      CREATE UNIQUE INDEX IF NOT EXISTS tg_topics_thread ON tg_topics(chat_id, thread_id);
      CREATE TABLE IF NOT EXISTS tg_msgmap (
        chat_id TEXT NOT NULL,
        message_id INTEGER NOT NULL,
        session_key TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        PRIMARY KEY (chat_id, message_id)
      );
      CREATE TABLE IF NOT EXISTS tg_inbox (
        chat_id TEXT NOT NULL,
        message_id INTEGER NOT NULL,
        session_key TEXT NOT NULL,
        payload TEXT NOT NULL,
        state TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        PRIMARY KEY (chat_id, message_id)
      );
      CREATE TABLE IF NOT EXISTS tg_kv (key TEXT PRIMARY KEY, value TEXT);
    `);
    ready = true;
  }
  return d;
}

export type Topic = { sessionKey: string; chatId: string; threadId: number; title: string | null; createdAt: number; lastActiveAt: number };

const rowToTopic = (r: any): Topic => ({ sessionKey: r.session_key, chatId: r.chat_id, threadId: r.thread_id, title: r.title, createdAt: r.created_at, lastActiveAt: r.last_active_at });

export const topics = {
  bySession(sessionKey: string): Topic | undefined {
    const r = db().prepare('SELECT * FROM tg_topics WHERE session_key = ?').get(sessionKey);
    return r ? rowToTopic(r) : undefined;
  },
  byThread(chatId: string, threadId: number): Topic | undefined {
    const r = db().prepare('SELECT * FROM tg_topics WHERE chat_id = ? AND thread_id = ?').get(chatId, threadId);
    return r ? rowToTopic(r) : undefined;
  },
  put(t: Omit<Topic, 'createdAt' | 'lastActiveAt'>) {
    const now = Date.now();
    db().prepare(`INSERT INTO tg_topics (session_key, chat_id, thread_id, title, created_at, last_active_at) VALUES (?, ?, ?, ?, ?, ?)
      ON CONFLICT(session_key) DO UPDATE SET chat_id = excluded.chat_id, thread_id = excluded.thread_id, title = excluded.title, last_active_at = excluded.last_active_at`)
      .run(t.sessionKey, t.chatId, t.threadId, t.title, now, now);
  },
  touch(sessionKey: string) {
    db().prepare('UPDATE tg_topics SET last_active_at = ? WHERE session_key = ?').run(Date.now(), sessionKey);
  },
  rename(sessionKey: string, title: string) {
    db().prepare('UPDATE tg_topics SET title = ? WHERE session_key = ?').run(title, sessionKey);
  },
  remove(sessionKey: string) {
    db().prepare('DELETE FROM tg_topics WHERE session_key = ?').run(sessionKey);
  },
  all(): Topic[] {
    return (db().prepare('SELECT * FROM tg_topics ORDER BY last_active_at DESC').all() as any[]).map(rowToTopic);
  },
};

export const msgmap = {
  put(chatId: string, messageId: number, sessionKey: string) {
    db().prepare('INSERT OR REPLACE INTO tg_msgmap (chat_id, message_id, session_key, created_at) VALUES (?, ?, ?, ?)').run(chatId, messageId, sessionKey, Date.now());
  },
  get(chatId: string, messageId: number): string | undefined {
    const r = db().prepare('SELECT session_key FROM tg_msgmap WHERE chat_id = ? AND message_id = ?').get(chatId, messageId) as { session_key: string } | undefined;
    return r?.session_key;
  },
  prune(olderThanMs: number) {
    db().prepare('DELETE FROM tg_msgmap WHERE created_at < ?').run(Date.now() - olderThanMs);
  },
};

export type InboxState = 'received' | 'working' | 'done' | 'failed';
export type InboxItem = { chatId: string; messageId: number; sessionKey: string; payload: string; state: InboxState; createdAt: number };

export const inbox = {
  add(i: Omit<InboxItem, 'state' | 'createdAt'>) {
    db().prepare('INSERT OR IGNORE INTO tg_inbox (chat_id, message_id, session_key, payload, state, created_at) VALUES (?, ?, ?, ?, ?, ?)')
      .run(i.chatId, i.messageId, i.sessionKey, i.payload, 'received', Date.now());
  },
  setState(chatId: string, messageId: number, state: InboxState) {
    db().prepare('UPDATE tg_inbox SET state = ? WHERE chat_id = ? AND message_id = ?').run(state, chatId, messageId);
  },
  // everything a session is still answering, oldest first
  open(sessionKey?: string): InboxItem[] {
    const rows = sessionKey
      ? db().prepare("SELECT * FROM tg_inbox WHERE session_key = ? AND state IN ('received','working') ORDER BY created_at").all(sessionKey)
      : db().prepare("SELECT * FROM tg_inbox WHERE state IN ('received','working') ORDER BY created_at").all();
    return (rows as any[]).map(r => ({ chatId: r.chat_id, messageId: r.message_id, sessionKey: r.session_key, payload: r.payload, state: r.state, createdAt: r.created_at }));
  },
  prune(olderThanMs: number) {
    db().prepare("DELETE FROM tg_inbox WHERE state IN ('done','failed') AND created_at < ?").run(Date.now() - olderThanMs);
  },
};

export const kv = {
  get(key: string): string | undefined {
    return (db().prepare('SELECT value FROM tg_kv WHERE key = ?').get(key) as { value: string } | undefined)?.value;
  },
  set(key: string, value: string) {
    db().prepare('INSERT OR REPLACE INTO tg_kv (key, value) VALUES (?, ?)').run(key, value);
  },
};
