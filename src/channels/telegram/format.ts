// markdown -> telegram text + entities. entities can't fail to parse the way html can,
// and give exact offsets so long text splits cleanly.
import { Lexer, type Token, type Tokens } from 'marked';
import type { MessageEntity } from 'grammy/types';

export type Formatted = { text: string; entities: MessageEntity[] };

// telegram counts utf-16 units; stay under 4096
export const TG_TEXT_LIMIT = 4000;
export const TG_CAPTION_LIMIT = 1000;

class Builder {
  text = '';
  entities: MessageEntity[] = [];

  add(s: string) { this.text += s; }

  wrap(type: MessageEntity['type'], fn: () => void, extra: Record<string, unknown> = {}) {
    const start = this.text.length;
    fn();
    const length = this.text.length - start;
    if (length > 0) this.entities.push({ type, offset: start, length, ...extra } as MessageEntity);
  }

  ensureBlankLine() {
    if (!this.text) return;
    if (this.text.endsWith('\n\n')) return;
    this.text += this.text.endsWith('\n') ? '\n' : '\n\n';
  }
}

const SAFE_URL = /^(https?:|tg:|mailto:)/i;

// a malformed url makes telegram reject the whole message, so only parseable ones become links
function safeUrl(href: string): string | null {
  if (!SAFE_URL.test(href)) return null;
  try { return new URL(href).href; } catch { return null; }
}

function inline(b: Builder, tokens: Token[] | undefined) {
  for (const t of tokens || []) {
    switch (t.type) {
      case 'strong': b.wrap('bold', () => inline(b, (t as Tokens.Strong).tokens)); break;
      case 'em': b.wrap('italic', () => inline(b, (t as Tokens.Em).tokens)); break;
      case 'del': b.wrap('strikethrough', () => inline(b, (t as Tokens.Del).tokens)); break;
      case 'codespan': b.wrap('code', () => b.add(unescape((t as Tokens.Codespan).text))); break;
      case 'br': b.add('\n'); break;
      case 'link': {
        const l = t as Tokens.Link;
        const label = l.tokens?.length ? null : l.text;
        const url = safeUrl(l.href);
        if (url && l.text !== l.href) {
          b.wrap('text_link', () => (label !== null ? b.add(label) : inline(b, l.tokens)), { url });
        } else {
          b.add(l.text === l.href ? l.href : `${l.text} (${l.href})`);
        }
        break;
      }
      case 'image': {
        const im = t as Tokens.Image;
        const label = im.text || 'image';
        const url = safeUrl(im.href);
        if (url) b.wrap('text_link', () => b.add(label), { url });
        else b.add(label);
        break;
      }
      case 'escape': b.add((t as Tokens.Escape).text); break;
      case 'text': {
        const tt = t as Tokens.Text;
        if (tt.tokens?.length) inline(b, tt.tokens);
        else b.add(unescape(tt.text));
        break;
      }
      // raw html stays literal text: telegram shows it as typed
      default: b.add(unescape((t as { raw?: string }).raw || ''));
    }
  }
}

// marked escapes &, <, > in text tokens
function unescape(s: string): string {
  return s.replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&amp;/g, '&');
}

function cellText(cell: Tokens.TableCell): string {
  const b = new Builder();
  inline(b, cell.tokens);
  return b.text.replace(/\n/g, ' ');
}

function table(b: Builder, t: Tokens.Table) {
  const rows = [t.header.map(cellText), ...t.rows.map(r => r.map(cellText))];
  const widths = rows[0].map((_, i) => Math.max(...rows.map(r => (r[i] || '').length)));
  const line = (r: string[]) => r.map((c, i) => (c || '').padEnd(widths[i])).join('  ').trimEnd();
  const out = [line(rows[0]), widths.map(w => '─'.repeat(w)).join('  '), ...rows.slice(1).map(line)].join('\n');
  b.wrap('pre', () => b.add(out));
}

function list(b: Builder, t: Tokens.List, depth: number) {
  const start = typeof t.start === 'number' ? t.start : 1;
  t.items.forEach((item, i) => {
    if (b.text && !b.text.endsWith('\n')) b.add('\n');
    const marker = item.task ? (item.checked ? '☑ ' : '☐ ') : t.ordered ? `${start + i}. ` : '• ';
    b.add('  '.repeat(depth) + marker);
    item.tokens.forEach((child, ci) => {
      if (child.type === 'list') { list(b, child as Tokens.List, depth + 1); return; }
      if (child.type === 'checkbox') return;
      if (ci > 0 && child.type !== 'text') b.add('\n' + '  '.repeat(depth + 1));
      if (child.type === 'text' || child.type === 'paragraph') inline(b, (child as Tokens.Text).tokens || [{ type: 'text', raw: (child as Tokens.Text).text, text: (child as Tokens.Text).text } as Tokens.Text]);
      else block(b, child, depth + 1);
    });
  });
}

function block(b: Builder, t: Token, depth = 0) {
  switch (t.type) {
    case 'space': return;
    case 'heading': b.ensureBlankLine(); b.wrap('bold', () => inline(b, (t as Tokens.Heading).tokens)); return;
    case 'paragraph': b.ensureBlankLine(); inline(b, (t as Tokens.Paragraph).tokens); return;
    case 'text': b.ensureBlankLine(); inline(b, (t as Tokens.Text).tokens || [t]); return;
    case 'code': {
      const c = t as Tokens.Code;
      b.ensureBlankLine();
      b.wrap('pre', () => b.add(c.text), c.lang ? { language: c.lang.split(/\s/)[0] } : {});
      return;
    }
    case 'blockquote': {
      b.ensureBlankLine();
      b.wrap('blockquote', () => {
        const inner = new Builder();
        for (const child of (t as Tokens.Blockquote).tokens) block(inner, child);
        appendBuilt(b, inner);
      });
      return;
    }
    case 'list': b.ensureBlankLine(); list(b, t as Tokens.List, depth); return;
    case 'table': b.ensureBlankLine(); table(b, t as Tokens.Table); return;
    case 'hr': b.ensureBlankLine(); b.add('───'); return;
    default: b.ensureBlankLine(); b.add(unescape((t as { raw?: string }).raw || '').trim());
  }
}

function appendBuilt(b: Builder, inner: Builder) {
  const base = b.text.length;
  b.text += inner.text;
  for (const e of inner.entities) b.entities.push({ ...e, offset: e.offset + base });
}

export function markdownToEntities(md: string): Formatted {
  const b = new Builder();
  let tokens: Token[];
  try {
    tokens = new Lexer({ gfm: true }).lex(md || '');
  } catch {
    return { text: md || '', entities: [] };
  }
  for (const t of tokens) block(b, t);
  return trim(b);
}

function trim(b: Builder): Formatted {
  const lead = b.text.length - b.text.trimStart().length;
  const text = b.text.trim();
  const entities = b.entities
    .map(e => ({ ...e, offset: e.offset - lead }))
    .map(e => {
      const start = Math.max(0, e.offset);
      const end = Math.min(text.length, e.offset + e.length);
      return { ...e, offset: start, length: end - start };
    })
    .filter(e => e.length > 0);
  return { text, entities };
}

// split at paragraph, then line, then space boundaries; entities crossing a cut are clipped
// into both parts; never cuts a surrogate pair
export function splitFormatted(f: Formatted, limit = TG_TEXT_LIMIT): Formatted[] {
  if (f.text.length <= limit) return [f];
  const parts: Formatted[] = [];
  let start = 0;
  while (start < f.text.length) {
    let end = Math.min(start + limit, f.text.length);
    if (end < f.text.length) {
      const slice = f.text.slice(start, end);
      const min = Math.floor(limit * 0.3);
      const cut = [slice.lastIndexOf('\n\n'), slice.lastIndexOf('\n'), slice.lastIndexOf(' ')].find(i => i > min);
      if (cut !== undefined) end = start + cut;
      const code = f.text.charCodeAt(end - 1);
      if (code >= 0xd800 && code <= 0xdbff) end -= 1;
    }
    const raw = f.text.slice(start, end);
    const lead = raw.length - raw.trimStart().length;
    const text = raw.trim();
    const from = start + lead;
    const entities = f.entities
      .filter(e => e.offset < from + text.length && e.offset + e.length > from)
      .map(e => {
        const s = Math.max(e.offset, from);
        const en = Math.min(e.offset + e.length, from + text.length);
        return { ...e, offset: s - from, length: en - s };
      })
      .filter(e => e.length > 0);
    if (text) parts.push({ text, entities });
    start = end;
  }
  return parts;
}

// small builders for gateway-made messages (status lines, cards)
export function fmt(...pieces: Array<string | Formatted>): Formatted {
  const b = new Builder();
  for (const p of pieces) {
    if (typeof p === 'string') b.add(p);
    else appendBuilt(b, Object.assign(new Builder(), { text: p.text, entities: p.entities }));
  }
  return { text: b.text, entities: b.entities };
}

const ent = (type: MessageEntity['type'], extra: Record<string, unknown> = {}) => (s: string): Formatted =>
  ({ text: s, entities: s ? [{ type, offset: 0, length: s.length, ...extra } as MessageEntity] : [] });

export const bold = ent('bold');
export const italic = ent('italic');
export const code = ent('code');
export const pre = (s: string, language?: string) => ent('pre', language ? { language } : {})(s);
export const link = (s: string, url: string) => ent('text_link', { url })(s);
export const quote = ent('blockquote');
export const expandable = ent('expandable_blockquote');

// telegram renders date_time entities in the reader's own time zone
export function localTime(unixSeconds: number, label: string): Formatted {
  return { text: label, entities: [{ type: 'date_time', offset: 0, length: label.length, unix_time: unixSeconds, date_time_format: 't' } as unknown as MessageEntity] };
}
