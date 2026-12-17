import {createHash} from 'node:crypto';
import {createWriteStream} from 'node:fs';
import {Readable} from 'node:stream';
import {pipeline} from 'node:stream/promises';

export function reportCsvCell(value) {
  let text = String(value ?? '');
  if (/^[\s\uFEFF]*[=+@-]/.test(text) && !/^-[0-9]+(?:\.[0-9]+)?$/.test(text)) text = "'" + text;
  return '"' + text.replaceAll('"', '""') + '"';
}

export function* csvChunks(headers, rows) {
  const line = row => row.map(reportCsvCell).join(',') + '\r\n';
  let pending = '\uFEFF' + line(headers);
  for (const row of rows) {
    pending += line(row);
    if (pending.length >= 256 * 1024) {
      yield pending;
      pending = '';
    }
  }
  if (pending) yield pending;
}

export async function streamReportCsv(headers, rows, {file, check} = {}) {
  const digest = createHash('sha256');
  let bytes = 0;
  async function* chunks() {
    for (const text of csvChunks(headers, rows)) {
      if (check) await check();
      const chunk = Buffer.from(text);
      digest.update(chunk);
      bytes += chunk.length;
      yield chunk;
    }
  }
  if (file) await pipeline(Readable.from(chunks(), {objectMode: false}), createWriteStream(file, {flags: 'wx', mode: 0o600}));
  else for await (const chunk of chunks()) { /* Recompute the canonical byte digest. */ }
  return {bytes, sha256: digest.digest('hex')};
}
