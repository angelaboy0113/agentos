import { lstat, readFile, realpath } from 'node:fs/promises';
import path from 'node:path';
import { TaskDatasetStore } from '../src/runner/task-dataset-store.js';
import { exportPartitionedWorkbook } from '../src/runner/partitioned-workbook.js';

// Operator entry point. Plan and checkpoints stay within the original job.
const [dataDir, jobId, planName] = process.argv.slice(2);
if (process.argv.length !== 5 || !path.isAbsolute(dataDir ?? '') ||
    !/^JOB-[a-zA-Z0-9-]+$/.test(jobId ?? '') || !/^[a-zA-Z0-9_-]+\.json$/.test(planName ?? '')) {
  throw new Error('Usage: node scripts/export-saved-monthly-workbooks.mjs <dataDir> <jobId> <planName.json>');
}
const root = path.join(await realpath(dataDir), 'exports', jobId);
const working = path.join(root, 'working');
if (await realpath(working) !== working) throw new Error('Invalid task workspace');
const planFile = path.join(working, planName);
const info = await lstat(planFile);
if (!info.isFile() || info.isSymbolicLink()) throw new Error('Invalid workbook plan file');
const { scope, additionalScopes = [], ...plan } = JSON.parse(await readFile(planFile, 'utf8'));
if (typeof scope !== 'string' || !scope || !Array.isArray(additionalScopes) ||
    additionalScopes.some(s => typeof s !== 'string' || !s)) throw new Error('Missing original dataset scope');
const store = new TaskDatasetStore(root, scope, { additionalScopes });
const reports = await exportPartitionedWorkbook({
  store, directory: path.join(working, path.basename(planName, '.json') + '-checkpoints'), plan,
});
console.log(JSON.stringify(reports.map(({ key, file, sha256, verification }) => ({ key, file, sha256, verification }))));
