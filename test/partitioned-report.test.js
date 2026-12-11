import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { runPartitionedReport } from '../src/shared/partitioned-report.js';

test('verified monthly partitions survive a failed month and resume without loading or rebuilding completed months', async t => {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'agentos-report-partitions-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const keys = ['202601', '202602', '202603'];
  const monthlyAmounts = { 202601: '12.34', 202602: '0.00', 202603: '67.89' };
  const attempts = [];
  let interrupted = true;
  let pending = false;
  const plan = {
    directory, keys, fingerprint: 'a'.repeat(64),
    async build({ key, file }) {
      assert.equal(pending, false);
      attempts.push(key);
      pending = true;
      await writeFile(file, JSON.stringify({ key, amount: monthlyAmounts[key] }));
    },
    async verify({ key, file }) {
      pending = false;
      if (key === '202602' && interrupted) throw new Error('simulated worker interruption');
      const parsed = JSON.parse(await readFile(file, 'utf8'));
      return { passed: parsed.key === key && parsed.amount === monthlyAmounts[key], rowCount: 1, amount: parsed.amount };
    },
  };
  await assert.rejects(runPartitionedReport(plan), /simulated worker interruption/);
  interrupted = false;
  const completed = await runPartitionedReport(plan);
  assert.deepEqual(attempts, ['202601', '202602', '202602', '202603']);
  assert.deepEqual(completed.map(p => p.verification.amount), ['12.34', '0.00', '67.89']);
  await assert.rejects(runPartitionedReport({ ...plan, fingerprint: 'b'.repeat(64) }), /does not match/);
  await writeFile(completed[0].file, 'tampered');
  await assert.rejects(runPartitionedReport(plan), /digest mismatch/);
});
