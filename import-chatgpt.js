#!/usr/bin/env node
/**
 * Import a ChatGPT data export into the vault.
 *
 * The export is one zip: conversations.json and the files the chats refer to
 * as file_*.dat. A ChatGPT conversation is a tree, not a list — editing an
 * earlier prompt forks it, `mapping` keeps both arms and `current_node` marks
 * the one on screen. The transcript is that path: from current_node back
 * through parent to the root, reversed. The edited-away branches are not part
 * of the conversation as it was left and are not written.
 *
 *   conversations.json -> chatgpt-web/<conversation-id>.jsonl
 *
 * Same conversion the claude.ai importer does: foreign format in, the JSONL
 * shape Claude Code writes out, and the parser, indexer, embeddings and every
 * layer after them run unchanged. Rows carry source = 'chatgpt'.
 *
 * Idempotent by byte comparison, like the claude.ai importer: a fresh export
 * repeats the whole history, so re-running only writes what changed.
 *
 * Usage:
 *   node import-chatgpt.js <export.zip|extracted-dir>   # extracts, converts
 *   node import-chatgpt.js <...> --dry-run              # report only
 *   node import-chatgpt.js <...> --keep-temp            # leave the unpacked export
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { line as transcriptLine, writeConversation, newStats } from './lib/transcript-write.js';
import { streamArrayObjects } from './lib/json-stream.js';
import { vaultDir } from './lib/transcripts.js';

const SOURCE = 'chatgpt';

// Same shape as every other source; only the tag differs.
const line = (role, text, ts, sessionId) =>
  transcriptLine({ role, text, ts, sessionId, source: SOURCE });

// Conversation create_time is an ISO string in the 2026 exports and a unix
// seconds float in the older ones; message create_time is always seconds.
function isoTime(t) {
  if (typeof t === 'number' && Number.isFinite(t)) return new Date(t * 1000).toISOString();
  return typeof t === 'string' && t ? t : undefined;
}

const timeValue = (m) => (m && typeof m.create_time === 'number' ? m.create_time : 0);

// The branch as it was left. A conversation whose current_node is missing or
// dangling falls back to the newest leaf rather than collapsing to empty.
function activePath(conv) {
  const map = conv.mapping || {};
  let node = map[conv.current_node];
  if (!node) {
    const leaves = Object.values(map).filter((n) => n && !(n.children && n.children.length));
    leaves.sort((a, b) => timeValue(b.message) - timeValue(a.message));
    node = leaves[0];
  }
  const out = [];
  const seen = new Set();
  while (node && !seen.has(node.id)) {
    seen.add(node.id);
    if (node.message) out.push(node.message);
    node = map[node.parent];
  }
  return out.reverse();
}

// Parts are text strings and attachment pointers. A pointer has no words in
// it, so it becomes a marker naming the original file — what was sent stays
// visible to search and to a reader.
const MEDIA_TYPES = new Set(['image_asset_pointer', 'audio_asset_pointer']);

function partsText(parts, assetNames, stats) {
  const out = [];
  for (const p of parts) {
    if (typeof p === 'string') { out.push(p); continue; }
    if (!p || typeof p !== 'object') continue;
    if (MEDIA_TYPES.has(p.content_type)) {
      stats.media++;
      const id = String(p.asset_pointer || '').replace(/^.*\//, '');
      const named = assetNames[id + '.dat'] || assetNames[id] || id;
      const kind = p.content_type === 'image_asset_pointer' ? 'image' : 'audio';
      out.push(`[${kind}: ${named || 'attached'}]`);
      continue;
    }
    if (typeof p.text === 'string') out.push(p.text);
  }
  return out.join('\n');
}

// `thoughts` is the model's working notes (empty in the export) and
// `reasoning_recap` is the "Worked for 4s" line — interface, not conversation.
const SKIPPED_TYPES = new Set(['thoughts', 'reasoning_recap']);
const KNOWN_TYPES = new Set(['text', 'multimodal_text', 'code', 'execution_output', 'tether_browsing_display']);

function messageText(m, assetNames, stats) {
  const c = m && m.content;
  if (!c) return '';
  const type = c.content_type;
  if (SKIPPED_TYPES.has(type)) return '';
  if (type && !KNOWN_TYPES.has(type)) stats.unknownTypes.add(type);
  if (Array.isArray(c.parts)) return partsText(c.parts, assetNames, stats);
  if (type === 'code' || type === 'execution_output') return typeof c.text === 'string' ? c.text : '';
  if (type === 'tether_browsing_display') return typeof c.result === 'string' ? c.result : '';
  if (typeof c.text === 'string') return c.text;
  return '';
}

function loadAssetNames(work) {
  try {
    const raw = JSON.parse(fs.readFileSync(path.join(work, 'conversation_asset_file_names.json'), 'utf8'));
    return raw && typeof raw === 'object' ? raw : {};
  } catch (_) { return {}; }
}

function importConversations(file, assetNames, stats, dryRun) {
  const dest = path.join(vaultDir(), 'chatgpt-web');
  for (const conv of streamArrayObjects(file)) {
    if (!conv || typeof conv !== 'object') continue;
    const id = conv.conversation_id || conv.id;
    const rows = [];
    for (const m of activePath(conv)) {
      if (!m.author) continue;
      const text = messageText(m, assetNames, stats);
      if (!text.trim()) continue;
      const role = m.author.role === 'assistant' ? 'assistant' : 'user';
      const ts = isoTime(m.create_time) || isoTime(conv.create_time) || isoTime(conv.update_time);
      rows.push(line(role, text, ts, id));
    }
    stats.conversations++;
    writeConversation(dest, id, rows, stats, dryRun);
  }
}

function extractZip(zip, log) {
  const work = fs.mkdtempSync(path.join(os.tmpdir(), 'chatgpt-export-'));
  try {
    execFileSync('unzip', ['-q', '-o', zip, '-d', work], { stdio: 'ignore' });
  } catch (e) {
    throw new Error(
      `could not run unzip on ${path.basename(zip)}. arca shells out to unzip, which a plain Windows install does not have — ` +
      `extract the export yourself and pass the directory instead. (${(e && e.message) || e})`
    );
  }
  log(`extracted ${path.basename(zip)} to ${work}`);
  return work;
}

/**
 * Convert a ChatGPT export into vault transcripts.
 * Accepts the export zip itself, a directory extracted from it, or a
 * directory holding that one zip. Returns the tally.
 */
export function runImport(src, { dryRun = false, keepTemp = false, log = console.error } = {}) {
  if (!src) throw new Error('an export zip or extracted directory is required');
  if (!fs.existsSync(src)) throw new Error(`no such path: ${src}`);

  let work = src;
  let temp = null;
  try {
    if (fs.statSync(src).isFile()) {
      temp = extractZip(src, log);
      work = temp;
    } else if (!fs.existsSync(path.join(src, 'conversations.json'))) {
      const zips = fs.readdirSync(src).filter((f) => f.toLowerCase().endsWith('.zip'));
      if (zips.length !== 1) {
        throw new Error(`${src} holds no conversations.json and ${zips.length} zip(s) — pass the export zip itself or a directory extracted from it`);
      }
      temp = extractZip(path.join(src, zips[0]), log);
      work = temp;
    }

    const convFile = path.join(work, 'conversations.json');
    if (!fs.existsSync(convFile)) throw new Error(`${work} has no conversations.json — not a ChatGPT export`);

    const stats = newStats();
    stats.media = 0;
    stats.unknownTypes = new Set();

    log('reading conversations.json...');
    importConversations(convFile, loadAssetNames(work), stats, dryRun);

    if (stats.unknownTypes.size) {
      stats.unknown = [...stats.unknownTypes];
      log('unrecognised message content types: ' + stats.unknown.join(', '));
    }
    if (stats.media) log(`${stats.media} attachment(s) kept as markers`);

    // What the export carried that nothing above reads. The .dat files are
    // the attachments the markers point at; they stay in the export. user.json
    // and user_settings.json are account records, not history. Anything else
    // is a bucket this importer has not learned yet, and saying so is how the
    // next one gets noticed.
    const KNOWN = new Set([
      'conversations.json', 'conversation_asset_file_names.json',
      'THIRD_PARTY_NOTICES.txt', 'ads.json', 'export_manifest.json', 'index.html',
      'library_files.json', 'sectioned_conversations.json', 'sites',
      'user.json', 'user_settings.json',
    ]);
    let present = [];
    try { present = fs.readdirSync(work); } catch (_) { /* nothing to report */ }
    const unknown = present.filter((e) => !KNOWN.has(e) && !/^file[-_].*\.dat$/i.test(e));
    if (unknown.length) log('not imported, unrecognised: ' + unknown.join(', '));

    // Empty in the 2026 export. If a later one fills it, say so rather than
    // drop the conversations it would hold.
    try {
      const sectioned = JSON.parse(fs.readFileSync(path.join(work, 'sectioned_conversations.json'), 'utf8'));
      if (Array.isArray(sectioned) && sectioned.length) {
        log(`sectioned_conversations.json holds ${sectioned.length} conversation(s) — not imported yet`);
      }
    } catch (_) { /* absent or unreadable: nothing to say */ }

    return stats;
  } finally {
    // The unpacked export is a full copy of someone's history; never leave it
    // behind in temp because the parse threw.
    if (temp && !keepTemp) {
      try { fs.rmSync(temp, { recursive: true, force: true }); } catch (_) { /* best effort */ }
    }
  }
}

function main() {
  const args = process.argv.slice(2);
  const src = args.find((a) => !a.startsWith('--'));
  if (!src) {
    console.error('usage: node import-chatgpt.js <export.zip|extracted-dir> [--dry-run] [--keep-temp]');
    process.exit(1);
  }
  const dryRun = args.includes('--dry-run');
  const stats = runImport(src, { dryRun, keepTemp: args.includes('--keep-temp') });
  console.error(
    `${dryRun ? '[dry-run] ' : ''}conversations ${stats.conversations}: ` +
    `${stats.created} new, ${stats.updated} changed, ${stats.unchanged} unchanged, ` +
    `${stats.empty} empty, ${stats.unreadable} unreadable, ` +
    `${stats.media} attachment(s)`
  );
  if (!dryRun && (stats.created || stats.updated)) {
    console.error('next: arca index   (picks the new files up incrementally)');
  }
}

// Only self-run when invoked directly; `arca import` calls runImport().
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main();
}
