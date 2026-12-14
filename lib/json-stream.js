// Reading a JSON array file one element at a time.
//
// conversations.json arrives as a single top-level array — claude.ai's is
// ~150MB, ChatGPT's grows with the attachments listed inline — and JSON.parse
// on it costs well over a gigabyte of heap. Every importer that reads such an
// export shares this scanner.
import fs from 'node:fs';
import { StringDecoder } from 'node:string_decoder';

const BRACE_OPEN = 123;   // {
const BRACE_CLOSE = 125;  // }
const QUOTE = 34;         // "
const BACKSLASH = 92;

/**
 * Yield each top-level object of a JSON array file without holding the whole
 * document in memory.
 */
export function* streamArrayObjects(filePath) {
  const decoder = new StringDecoder('utf8');   // chunk boundaries split UTF-8
  const fd = fs.openSync(filePath, 'r');
  const chunk = Buffer.alloc(1 << 20);
  let buf = '';
  let scanned = 0;        // brace state already applied up to here — never re-scan
  let depth = 0;
  let start = -1;
  let inString = false;
  let escaped = false;

  try {
    for (;;) {
      const read = fs.readSync(fd, chunk, 0, chunk.length, null);
      if (read === 0) break;
      buf += decoder.write(chunk.subarray(0, read));

      for (let i = scanned; i < buf.length; i++) {
        const c = buf.charCodeAt(i);
        if (inString) {
          if (escaped) escaped = false;
          else if (c === BACKSLASH) escaped = true;
          else if (c === QUOTE) inString = false;
          continue;
        }
        if (c === QUOTE) { inString = true; continue; }
        if (c === BRACE_OPEN) {
          if (depth === 0) start = i;
          depth++;
        } else if (c === BRACE_CLOSE) {
          depth--;
          if (depth === 0 && start !== -1) {
            yield JSON.parse(buf.slice(start, i + 1));
            buf = buf.slice(i + 1);
            i = -1;
            scanned = 0;
            start = -1;
          }
        }
      }
      scanned = buf.length;
      // Between objects nothing but separators is left; drop it so the buffer
      // never grows past a single conversation.
      if (depth === 0) { buf = ''; scanned = 0; }
    }
    // A file cut short mid-array leaves the scanner inside an object or a
    // string. Reporting that as a clean import silently drops the conversation
    // it stopped in — and every one after it, if the truncation is early.
    if (depth !== 0 || inString) {
      throw new Error(`${filePath} ends inside a JSON value — the export looks truncated`);
    }
  } finally {
    fs.closeSync(fd);
  }
}

/**
 * Which assistant's conversations.json this is, judged by the first object's
 * keys: claude.ai keeps `chat_messages`, ChatGPT keeps a `mapping` tree.
 * Returns 'claude_ai', 'chatgpt', or null for an empty or foreign array.
 */
export function conversationsKind(filePath) {
  for (const first of streamArrayObjects(filePath)) {
    if (first && typeof first === 'object') {
      if (first.mapping && typeof first.mapping === 'object') return 'chatgpt';
      if (Array.isArray(first.chat_messages)) return 'claude_ai';
    }
    return null;
  }
  return null;
}
