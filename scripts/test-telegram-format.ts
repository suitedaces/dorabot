// node --import tsx --test scripts/test-telegram-format.ts
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { markdownToEntities, splitFormatted } from '../src/channels/telegram/format.js';

const slice = (f: { text: string }, e: { offset: number; length: number }) => f.text.slice(e.offset, e.offset + e.length);

test('bold, italic, code, link become entities on the right text', () => {
  const f = markdownToEntities('a **b** _c_ `d` [e](https://x.dev)');
  assert.equal(f.text, 'a b c d e');
  const by = Object.fromEntries(f.entities.map(e => [e.type, slice(f, e)]));
  assert.deepEqual(by, { bold: 'b', italic: 'c', code: 'd', text_link: 'e' });
});

test('tag-like text and & stay literal (A17)', () => {
  const f = markdownToEntities('line with <unknown> tag, Array<string> and AT&T');
  assert.equal(f.text, 'line with <unknown> tag, Array<string> and AT&T');
  assert.equal(f.entities.length, 0);
});

test('html comment stays text instead of breaking the parse', () => {
  const f = markdownToEntities('before <!-- x --> after');
  assert.match(f.text, /before/);
  assert.match(f.text, /after/);
});

test('href with a quote is a plain url entity field, no escaping needed', () => {
  const f = markdownToEntities('[go](https://x.dev/?q="a")');
  const l = f.entities.find(e => e.type === 'text_link') as { url: string } | undefined;
  assert.equal(l?.url, 'https://x.dev/?q=%22a%22');
});

test('unsafe link schemes are not turned into links', () => {
  const f = markdownToEntities('[x](javascript:alert(1))');
  assert.equal(f.entities.length, 0);
});

test('table renders as a monospace block, & not double-escaped', () => {
  const f = markdownToEntities('| a | b |\n|---|---|\n| R&D | 1 |');
  assert.equal(f.entities[0].type, 'pre');
  assert.match(f.text, /R&D/);
  assert.doesNotMatch(f.text, /&amp;/);
});

test('code block keeps language and content', () => {
  const f = markdownToEntities('```ts\nconst a = 1 < 2;\n```');
  assert.equal(f.text, 'const a = 1 < 2;');
  assert.equal((f.entities[0] as { language?: string }).language, 'ts');
});

test('lists, nested lists and task items', () => {
  const f = markdownToEntities('- one\n  - two\n- [x] done\n1. first');
  assert.match(f.text, /• one\n  • two/);
  assert.match(f.text, /☑ done/);
  assert.match(f.text, /1\. first/);
});

test('long text splits under the limit at boundaries, entities stay on their text', () => {
  const para = 'word **bold** AT&T '.repeat(40).trim();
  const f = markdownToEntities(Array(8).fill(para).join('\n\n'));
  const parts = splitFormatted(f, 1000);
  assert.ok(parts.length > 1);
  for (const p of parts) {
    assert.ok(p.text.length <= 1000);
    for (const e of p.entities) {
      assert.ok(e.offset >= 0 && e.offset + e.length <= p.text.length);
      if (e.type === 'bold') assert.equal(slice(p, e), 'bold');
    }
  }
  assert.equal(parts.map(p => p.text).join(' ').replace(/\s+/g, ' '), f.text.replace(/\s+/g, ' '));
});

test('one huge code block splits into code blocks on both sides', () => {
  const f = markdownToEntities('```\n' + 'x'.repeat(2500) + '\n```');
  const parts = splitFormatted(f, 1000);
  assert.ok(parts.length >= 3);
  for (const p of parts) assert.equal(p.entities[0]?.type, 'pre');
});

test('never cuts an emoji in half', () => {
  const f = { text: 'a'.repeat(999) + '😀' + 'b'.repeat(10), entities: [] };
  const parts = splitFormatted(f, 1000);
  for (const p of parts) assert.ok(!/[\ud800-\udbff]$/.test(p.text));
});
