// A ChatGPT conversation is a tree: editing an earlier prompt forks it and the
// export keeps both arms in `mapping`, with `current_node` marking the one on
// screen. Reading the mapping in key order would interleave the branches and
// resurrect edits the user threw away; the transcript is the path only.
//
// These run the real entry point against a synthetic already-extracted export,
// so no zip tool and no network are involved.
import { test } from 'node:test';
import assert from 'node:assert';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

function sandbox() {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'arca-chatgpt-'));
  const dir = path.join(home, 'export');
  fs.mkdirSync(dir, { recursive: true });
  return { home, dir };
}

async function withHome(home, fn) {
  const saved = { HOME: process.env.HOME, USERPROFILE: process.env.USERPROFILE };
  process.env.HOME = home;
  process.env.USERPROFILE = home;
  try {
    return await fn(await import('../import-chatgpt.js'));
  } finally {
    process.env.HOME = saved.HOME;
    process.env.USERPROFILE = saved.USERPROFILE;
  }
}

const quiet = () => {};

const text = (parts) => ({ content_type: 'text', parts });
const msg = (role, content, create_time) => ({ author: { role }, content, create_time });
const node = (id, parent, children, message) => ({ id, parent, children, message });

function writeExport(dir, convs, assets) {
  fs.writeFileSync(path.join(dir, 'conversations.json'), JSON.stringify(convs));
  if (assets) {
    fs.writeFileSync(path.join(dir, 'conversation_asset_file_names.json'), JSON.stringify(assets));
  }
}

const readRows = (home, id) => fs.readFileSync(
  path.join(home, '.claude-vault', 'chatgpt-web', `${id}.jsonl`), 'utf8',
).trim().split('\n').map((l) => JSON.parse(l));

test('the transcript is the current branch of the mapping tree', () => {
  const { home, dir } = sandbox();
  const conv = {
    title: 'one chat',
    conversation_id: 'c-1',
    current_node: 'a-kept',
    create_time: 99,
    mapping: {
      root: node('root', null, ['u-1'], null),
      'u-1': node('u-1', 'root', ['a-old', 'a-kept'], msg('user', text(['first question']), 100)),
      'a-old': node('a-old', 'u-1', [], msg('assistant', text(['old branch']), 101)),
      'a-kept': node('a-kept', 'u-1', [], msg('assistant', text(['kept branch']), 102)),
    },
  };
  writeExport(dir, [conv]);
  return withHome(home, ({ runImport }) => {
    const stats = runImport(dir, { log: quiet });
    assert.equal(stats.created, 1);
    const rows = readRows(home, 'c-1');
    assert.deepEqual(rows.map((r) => r.message.content), ['first question', 'kept branch']);
    assert.deepEqual(rows.map((r) => r.message.role), ['user', 'assistant']);
    assert.equal(rows[0].source, 'chatgpt');
    assert.equal(rows[1].timestamp, new Date(102 * 1000).toISOString());
  });
});

test('attachments become named markers and interface noise is dropped', () => {
  const { home, dir } = sandbox();
  const conv = {
    conversation_id: 'c-2',
    current_node: 'recap',
    create_time: '2026-04-07T04:54:02.503Z',
    mapping: {
      root: node('root', null, ['u-1'], null),
      'u-1': node('u-1', 'root', ['a-1'], msg('user', {
        content_type: 'multimodal_text',
        parts: [
          { content_type: 'image_asset_pointer', asset_pointer: 'sediment://file_abc' },
          'переделай балкон',
        ],
      }, 100)),
      'a-1': node('a-1', 'u-1', ['a-thoughts'], msg('assistant', text(['вот вариант']), 101)),
      'a-thoughts': node('a-thoughts', 'a-1', ['recap'], msg('assistant', {
        content_type: 'thoughts', thoughts: [],
      }, 102)),
      recap: node('recap', 'a-thoughts', [], msg('assistant', {
        content_type: 'reasoning_recap', content: 'Worked for 4s',
      }, 103)),
    },
  };
  writeExport(dir, [conv], { 'file_abc.dat': 'photo_2026-07-17.jpg' });
  return withHome(home, ({ runImport }) => {
    const stats = runImport(dir, { log: quiet });
    assert.equal(stats.media, 1);
    const rows = readRows(home, 'c-2');
    assert.equal(rows.length, 2, 'thoughts and the recap are not conversation');
    assert.equal(rows[0].message.content, '[image: photo_2026-07-17.jpg]\nпеределай балкон');
    assert.equal(rows[1].message.content, 'вот вариант');
  });
});

test('re-running an unchanged export writes nothing', () => {
  const { home, dir } = sandbox();
  const conv = {
    conversation_id: 'c-3',
    current_node: 'a-1',
    mapping: {
      root: node('root', null, ['u-1'], null),
      'u-1': node('u-1', 'root', ['a-1'], msg('user', text(['привет']), 100)),
      'a-1': node('a-1', 'u-1', [], msg('assistant', text(['здравствуй']), 101)),
    },
  };
  writeExport(dir, [conv]);
  return withHome(home, ({ runImport }) => {
    assert.equal(runImport(dir, { log: quiet }).created, 1);
    const again = runImport(dir, { log: quiet });
    assert.equal(again.created, 0);
    assert.equal(again.updated, 0);
    assert.equal(again.unchanged, 1);
  });
});

test('a missing current_node falls back to the newest leaf', () => {
  const { home, dir } = sandbox();
  const conv = {
    conversation_id: 'c-4',
    current_node: 'gone',
    mapping: {
      root: node('root', null, ['u-1'], null),
      'u-1': node('u-1', 'root', ['a-old', 'a-new'], msg('user', text(['вопрос']), 100)),
      'a-old': node('a-old', 'u-1', [], msg('assistant', text(['старый']), 101)),
      'a-new': node('a-new', 'u-1', [], msg('assistant', text(['новый']), 200)),
    },
  };
  writeExport(dir, [conv]);
  return withHome(home, ({ runImport }) => {
    runImport(dir, { log: quiet });
    const rows = readRows(home, 'c-4');
    assert.deepEqual(rows.map((r) => r.message.content), ['вопрос', 'новый']);
  });
});
