// Immutable per-record encoding. One atomic JSON file remains authoritative.
import { createWriteStream } from 'node:fs';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';

const json = v => JSON.stringify(v);
const object = v => v !== null && typeof v === 'object';

// Keep large records in their on-disk representation. An update to one job
// must not re-encode all previous results or join them into a UTF-16 string.
function encodedValue(value) {
  const text = json(value) ?? 'null';
  return text.length >= 4096 ? Buffer.from(text, 'utf8') : text;
}

export function encodeState(state, previous) {
  let encodedRecords = 0;
  const root = new Map(), segments = ['{'];
  function unit(value, prior) {
    if (prior && prior.value === value) return prior;
    if (!object(value)) return { value, segments: [encodedValue(value)] };
    const array = Array.isArray(value);
    const keys = array ? Array.from({length:value.length}, (_, i) => String(i))
      : Object.keys(value).filter(k => value[k] !== undefined);
    const entries = new Map(), parts = [array ? '[' : '{'];
    for (const [i, key] of keys.entries()) {
      if (i) parts.push(',');
      if (!array) parts.push(json(key) + ':');
      const v = value[key], old = prior?.entries?.get(key);
      let record;
      if (old && old.value === v) record = old;
      else {
        record = { value:v, text:encodedValue(v) };
        encodedRecords++;
      }
      entries.set(key, record);
      parts.push(record.text);
    }
    parts.push(array ? ']' : '}');
    return { value, entries, segments:parts };
  }
  for (const key of Object.keys(state)) {
    if (state[key] === undefined) continue;
    if (root.size) segments.push(',');
    segments.push(json(key) + ':');
    const next = unit(state[key], previous?.root.get(key));
    root.set(key, next);
    for (const segment of next.segments) segments.push(segment);
  }
  segments.push('}\n');
  return { root, segments, encodedRecords };
}

// The compatibility read API returns a detached graph. Parse at record
// boundaries to avoid allocating another whole-file string for each caller.
export function decodeState(encoding) {
  function decode(unit) {
    if (!unit.entries) return JSON.parse(unit.segments[0]);
    if (Array.isArray(unit.value)) return Array.from(unit.entries.values(), r => JSON.parse(r.text));
    return Object.fromEntries(Array.from(unit.entries, ([k, r]) => [k, JSON.parse(r.text)]));
  }
  return Object.fromEntries(Array.from(encoding.root, ([key, unit]) => [key, decode(unit)]));
}

export function sameEncoding(a, b) {
  return Boolean(a && a.segments.length === b.segments.length && a.segments.every((part, i) => {
    const other = b.segments[i];
    return part === other || (Buffer.isBuffer(part) && Buffer.isBuffer(other) && part.equals(other));
  }));
}

export async function writeEncoding(file, encoding) {
  // Buffer the small JSON separators and entries together. File streams handle
  // backpressure, partial writes and errors. No giant string or output buffer.
  function* chunks() {
    let pending = '';
    for (const s of encoding.segments) {
      if (Buffer.isBuffer(s) || pending.length >= 32768) {
        if (pending) yield Buffer.from(pending, 'utf8');
        pending = '';
      }
      if (Buffer.isBuffer(s)) yield s;
      else pending += s;
    }
    if (pending) yield Buffer.from(pending, 'utf8');
  }
  await pipeline(Readable.from(chunks()), createWriteStream(file, {mode:0o600, highWaterMark:2 * 1024 * 1024}));
}
