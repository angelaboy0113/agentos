import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { exportPartitionedWorkbook } from '../src/runner/partitioned-workbook.js';
import { TaskDatasetStore } from '../src/runner/task-dataset-store.js';

test('monthly workbooks stream saved chunks, verify typed amounts and preserve verified checkpoints', async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'agentos-saved-months-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const store = new TaskDatasetStore(root, 'authorized-source', { chunkThresholdBytes: 0, chunkBytes: 100 });
  const ref = 'dataset-12345678-1234-1234-1234-123456789012';
  const saved = await store.save(ref, {
    complete: true, columns: ['period', 'code', 'money'],
    rows: [
      { period: '202601', code: '0001', money: '12.34' },
      { period: '202602', code: '0002', money: null },
      { period: '2026-01', code: '0003', money: '-0.04' },
    ],
  }, 'snapshot');
  const columns = [{ field: 'code', label: '编码' }, { field: 'money', label: '金额', amount: true }];
  const evidence = (rows, sum, blanks) => ({ rows, amounts: { 金额: { sum, blanks } }, evidence: 'independent synthetic control' });
  const plan = {
    months: ['2026-01', '2026-02'],
    sheets: [
      { name: '原模板', columns, datasetRef: ref, dataHash: saved.dataHash, periodColumn: 'period' },
    ],
    expected: {
      '2026-01': { 原模板: evidence(2, '12.3', 0) },
      '2026-02': { 原模板: evidence(1, '0', 1) },
    },
  };
  const opened = [];
  const original = store.openRows.bind(store);
  store.openRows = async (...args) => {
    opened.push(args[0]);
    return original(...args);
  };
  const directory = path.join(root, 'workbooks');
  const result = await exportPartitionedWorkbook({ store, directory, plan });
  assert.deepEqual(opened, [ref, ref]);
  assert.deepEqual(result.map(r => r.verification.sheets.原模板.rows), [2, 1]);
  assert.deepEqual(result.map(r => r.verification.sheets.原模板.amounts.金额.sum), ['12.3', '0']);
  assert.deepEqual(await exportPartitionedWorkbook({ store, directory, plan }), result);
  assert.equal(opened.length, 2);
  await assert.rejects(exportPartitionedWorkbook({
    store, directory: path.join(root, 'mismatch'),
    plan: { ...plan, expected: { ...plan.expected, '2026-01': { 原模板: evidence(2, '20', 0) } } },
  }), /reconciliation failed/);
});
