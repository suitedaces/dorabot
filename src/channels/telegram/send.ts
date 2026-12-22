import { lookup } from 'mime-types';
import type { Api } from 'grammy';
import { InputFile, InlineKeyboard } from 'grammy';
import type { InlineKeyboardMarkup, ReplyKeyboardMarkup } from 'grammy/types';
import { markdownToEntities, splitFormatted, TG_CAPTION_LIMIT, TG_TEXT_LIMIT, type Formatted } from './format.js';

export type SendOpts = {
  threadId?: number;
  replyTo?: number;
  silent?: boolean;
  keyboard?: InlineKeyboard | InlineKeyboardMarkup | ReplyKeyboardMarkup;
  preview?: boolean;
};

export function normalizeTelegramChatId(target: string): number | string {
  const trimmed = target.trim();
  const num = Number(trimmed);
  if (!isNaN(num) && String(num) === trimmed) return num;
  return trimmed.startsWith('@') ? trimmed : `@${trimmed}`;
}

const thread = (threadId?: number) => (threadId && threadId !== 1 ? { message_thread_id: threadId } : {});

function baseOpts(o: SendOpts) {
  return {
    ...thread(o.threadId),
    ...(o.replyTo ? { reply_parameters: { message_id: o.replyTo, allow_sending_without_reply: true } } : {}),
    ...(o.silent ? { disable_notification: true } : {}),
    link_preview_options: { is_disabled: !o.preview },
  };
}

// sends formatted text, split into as many messages as needed; buttons go on the last one.
// returns every message id, in order
export async function sendFormatted(api: Api, chatId: number | string, f: Formatted, o: SendOpts = {}): Promise<number[]> {
  const parts = splitFormatted(f.text ? f : { text: ' ', entities: [] }, TG_TEXT_LIMIT);
  const ids: number[] = [];
  for (let i = 0; i < parts.length; i++) {
    const last = i === parts.length - 1;
    const p = parts[i];
    const opts: any = { ...baseOpts({ ...o, replyTo: i === 0 ? o.replyTo : undefined }), ...(last && o.keyboard ? { reply_markup: o.keyboard } : {}) };
    try {
      const m = await api.sendMessage(chatId, p.text, { ...opts, entities: p.entities });
      ids.push(m.message_id);
    } catch (err: any) {
      // a bad entity must never cost the reply: resend the same part as plain text
      if (err?.error_code === 400 && /entit|parse/i.test(err?.description || '')) {
        const m = await api.sendMessage(chatId, p.text, opts);
        ids.push(m.message_id);
      } else if (err?.error_code === 400 && /thread not found|TOPIC_/i.test(err?.description || '') && o.threadId) {
        // the topic is gone: deliver in the main chat rather than not at all
        const m = await api.sendMessage(chatId, p.text, { ...opts, message_thread_id: undefined, entities: p.entities });
        ids.push(m.message_id);
      } else {
        throw err;
      }
    }
  }
  return ids;
}

export async function sendMarkdown(api: Api, chatId: number | string, md: string, o: SendOpts = {}): Promise<number[]> {
  return sendFormatted(api, chatId, markdownToEntities(md), o);
}

// edits in place; text that no longer fits is cut at the limit (status messages only)
export async function editFormatted(api: Api, chatId: number | string, messageId: number, f: Formatted, keyboard?: InlineKeyboard | InlineKeyboardMarkup): Promise<void> {
  const p = splitFormatted(f, TG_TEXT_LIMIT)[0] || { text: ' ', entities: [] };
  try {
    await api.editMessageText(chatId, messageId, p.text, { entities: p.entities, reply_markup: keyboard as InlineKeyboardMarkup | undefined, link_preview_options: { is_disabled: true } });
  } catch (err: any) {
    if (/message is not modified/i.test(err?.description || '')) return;
    if (err?.error_code === 400 && /entit|parse/i.test(err?.description || '')) {
      await api.editMessageText(chatId, messageId, p.text, { reply_markup: keyboard as InlineKeyboardMarkup | undefined });
      return;
    }
    throw err;
  }
}

export async function sendFile(api: Api, chatId: number | string, path: string, caption?: Formatted, o: SendOpts = {}): Promise<number> {
  const mime = lookup(path) || 'application/octet-stream';
  const file = new InputFile(path);
  // a long caption goes in its own message after the file
  const fits = !caption || caption.text.length <= TG_CAPTION_LIMIT;
  const opts: any = { ...baseOpts(o), ...(fits && caption ? { caption: caption.text, caption_entities: caption.entities } : {}), ...(o.keyboard ? { reply_markup: o.keyboard } : {}) };
  delete opts.link_preview_options;
  let m;
  if (mime.startsWith('image/') && !mime.includes('svg') && !mime.includes('gif')) m = await api.sendPhoto(chatId, file, opts);
  else if (mime === 'image/gif') m = await api.sendAnimation(chatId, file, opts);
  else if (mime.startsWith('video/')) m = await api.sendVideo(chatId, file, opts);
  else if (mime.startsWith('audio/')) m = await api.sendAudio(chatId, file, opts);
  else m = await api.sendDocument(chatId, file, opts);
  if (!fits && caption) await sendFormatted(api, chatId, caption, { threadId: o.threadId, silent: o.silent });
  return m.message_id;
}

export async function react(api: Api, chatId: number | string, messageId: number, emoji: string | null): Promise<void> {
  await api.setMessageReaction(chatId, messageId, emoji ? [{ type: 'emoji', emoji: emoji as any }] : []).catch(() => {});
}

// message tool path: markdown text, optional media, plain chat id targets
export async function sendTelegramMessage(api: Api, target: string, text: string, opts?: { replyTo?: number; media?: string; threadId?: number }): Promise<{ id: string; chatId: string }> {
  const chatId = normalizeTelegramChatId(target);
  if (opts?.media) {
    const id = await sendFile(api, chatId, opts.media, text ? markdownToEntities(text) : undefined, { replyTo: opts.replyTo, threadId: opts.threadId });
    return { id: String(id), chatId: String(chatId) };
  }
  const ids = await sendMarkdown(api, chatId, text, { replyTo: opts?.replyTo, threadId: opts?.threadId });
  return { id: String(ids[0]), chatId: String(chatId) };
}

export async function editTelegramMessage(api: Api, chatId: string, messageId: string, newText: string): Promise<void> {
  await editFormatted(api, normalizeTelegramChatId(chatId), Number(messageId), markdownToEntities(newText));
}

export async function deleteTelegramMessage(api: Api, chatId: string, messageId: string): Promise<void> {
  await api.deleteMessage(normalizeTelegramChatId(chatId), Number(messageId));
}
