import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { lstat, realpath } from 'node:fs/promises';
import path from 'node:path';

const run = promisify(execFile);
const reserved = new Set(['task-artifacts', 'source-metadata', 'source-references', 'node_modules', 'settings.xml', 'auth.json']);
function safe(value) {
  return typeof value === 'string' && value.length <= 2048 && !/[\\:\x00-\x1f\ufffd]/.test(value)
    && value.split('/').every(part => part && !part.startsWith('.') && !reserved.has(part.toLowerCase()) && !/\.(key|pem|p12)$/i.test(part));
}

async function missing(root, relative) {
  let current = root;
  for (const component of relative.split('/')) {
    current = path.join(current, component);
    try {
      if ((await lstat(current)).isSymbolicLink()) return false;
    } catch (error) { return error.code === 'ENOENT'; }
  }
  return false;
}

async function git(repo, ...args) {
  return (await run('git', ['--no-replace-objects', '-C', repo, ...args],
    { timeout: 4000, maxBuffer: 8 * 1024 * 1024, env: {...process.env, GIT_NO_LAZY_FETCH:'1', GIT_OPTIONAL_LOCKS:'0'} })).stdout;
}

async function tree(repo, commit) {
  if (await realpath(repo) !== repo || (await git(repo, 'rev-parse', '--show-toplevel', 'HEAD')).trim() !== repo + '\n' + commit) return [];
  const entries = await git(repo, 'ls-tree', '-rz', '--full-tree', commit);
  return entries.split('\0').filter(Boolean).map(line => {
    const [mode,,oid] = line.slice(0, line.indexOf('\t')).split(' ');
    return {mode, oid, file:line.slice(line.indexOf('\t') + 1)};
  });
}

// Called only with the runner's verified snapshot. Never use paths supplied as
// snapshot metadata by the model. A miss still goes through the ordinary gate.
export async function reconcileSourceHandoff(job, result, workspace, snapshot) {
  const corrections = [], unchanged = { result, corrections };
  const artifacts = result.handoff?.artifacts;
  if (job.taskIntent !== 'analysis' || !['ready','partial'].includes(result.outcome)
    || snapshot?.policy !== 'isolated-environment-source-v1' || snapshot.workspace !== workspace
    || (snapshot.projectId && snapshot.projectId !== job.projectId)
    || (job.sourceEnvironment && snapshot.environment !== job.sourceEnvironment)
    || !Array.isArray(snapshot.repositories) || !Array.isArray(artifacts) || artifacts.length > 60) return unchanged;
  const cache = new Map(), items = [...artifacts];
  for (const [index, item] of artifacts.entries()) {
    if (item?.kind !== 'code' || !safe(item.path)) continue;
    try {
      const requested = item.path;
      const matches = snapshot.repositories.filter(r => safe(r.path) && requested.startsWith(r.path + '/'));
      if (matches.length !== 1 || !/^[a-f0-9]{40}$/.test(matches[0].commit)) continue;
      const {path:prefix, commit} = matches[0];
      const root = await realpath(workspace);
      if (!await missing(root, requested)) continue;
      const repo = path.join(root, prefix);
      if (!cache.has(repo)) {
        if (cache.size >= 4) continue;
        cache.set(repo, tree(repo, commit));
      }
      const basename = path.basename(requested);
      const choices = (await cache.get(repo)).filter(entry => path.basename(entry.file) === basename);
      if (choices.length !== 1 || !['100644','100755'].includes(choices[0].mode)) continue;
      const {file, oid} = choices[0];
      const resolved = prefix + '/' + file;
      if (!safe(resolved)) continue;
      const expected = requested.slice(prefix.length + 1).split('/');
      const actual = file.split('/');
      if (actual.length !== expected.length + 1 || !expected.some((_,i) =>
        actual.slice(0,i).concat(actual.slice(i+1)).join('/') === expected.join('/'))) continue;
      const local = path.join(repo, file);
      if (await realpath(local) !== local || !(await lstat(local)).isFile()
        || (await git(repo, 'hash-object', '--no-filters', '--', file)).trim() !== oid) continue;
      items[index] = {...item, path:resolved};
      corrections.push({requested, resolved, commit});
    } catch { /* Missing, unreadable or ambiguous evidence remains unmodified. */ }
  }
  return corrections.length ? {result:{...result, handoff:{...result.handoff, artifacts:items}}, corrections} : unchanged;
}
