import { lstat, mkdir, mkdtemp, open, readFile, rename, rm } from 'node:fs/promises';
import path from 'node:path';
import { atomicJson, fileDigest } from './maintenance-backups.js';

const digestPattern = /^[a-f0-9]{64}$/;
const keyPattern = /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$/;

async function completedPartition(directory, key, fingerprint) {
  let info;
  try {
    info = await lstat(directory);
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    throw error;
  }
  if (!info.isDirectory() || info.isSymbolicLink()) throw new Error('Invalid report partition directory');
  const receiptPath = path.join(directory, 'verification.json');
  const receiptInfo = await lstat(receiptPath);
  if (!receiptInfo.isFile() || receiptInfo.isSymbolicLink()) throw new Error('Invalid report partition verification');
  const receipt = JSON.parse(await readFile(receiptPath, 'utf8'));
  if (receipt.version !== 1 || receipt.key !== key || receipt.fingerprint !== fingerprint || receipt.verification?.passed !== true) {
    throw new Error('Report partition checkpoint does not match the current inputs');
  }
  const file = path.join(directory, 'report.xlsx');
  const actual = await fileDigest(file);
  if (actual.sha256 !== receipt.sha256 || actual.bytes !== receipt.bytes) throw new Error('Report partition file digest mismatch');
  return { ...receipt, file };
}

// Build and independently verify one partition before opening the next.
// The fingerprint binds the saved sources, recipe, schema and partition semantics.
export async function runPartitionedReport({ directory, keys, fingerprint, build, verify, check = async () => {} }) {
  if (!digestPattern.test(fingerprint) || !Array.isArray(keys) || !keys.length ||
      new Set(keys).size !== keys.length || keys.some(key => typeof key !== 'string' || !keyPattern.test(key))) {
    throw new Error('Invalid report partition plan');
  }
  await mkdir(directory, { recursive: true, mode: 0o700 });
  if ((await lstat(directory)).isSymbolicLink()) throw new Error('Invalid report checkpoint root');

  const reports = [];
  for (const key of keys) {
    await check();
    const target = path.join(directory, key);
    let result = await completedPartition(target, key, fingerprint);
    if (!result) {
      const staged = await mkdtemp(path.join(directory, '.partial-'));
      try {
        const file = path.join(staged, 'report.xlsx');
        await build({ key, file });
        await check();
        const expected = await fileDigest(file);
        const verification = await verify({ key, file });
        if (verification?.passed !== true) throw new Error('Report partition verification failed: ' + key);
        const actual = await fileDigest(file);
        if (expected.signature !== actual.signature || expected.sha256 !== actual.sha256) throw new Error('Report changed during verification');
        const handle = await open(file, 'r');
        try { await handle.sync(); } finally { await handle.close(); }
        await atomicJson(path.join(staged, 'verification.json'), {
          version: 1, key, fingerprint, sha256: actual.sha256, bytes: actual.bytes, verification,
        });
        await check();
        try {
          await rename(staged, target);
        } catch (error) {
          // Another run can finish the same partition, but cannot replace it.
          if (!['EEXIST', 'ENOTEMPTY'].includes(error.code)) throw error;
        }
        const parent = await open(directory, 'r');
        try { await parent.sync(); } finally { await parent.close(); }
        result = await completedPartition(target, key, fingerprint);
        if (!result) throw new Error('Report partition checkpoint was not committed');
      } finally {
        await rm(staged, { recursive: true, force: true });
      }
    }
    reports.push(result);
  }
  return reports;
}
