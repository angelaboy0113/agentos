import {createHash,randomUUID} from 'node:crypto';
import {lstatSync,mkdirSync} from 'node:fs';
import path from 'node:path';
import {setTimeout as delay} from 'node:timers/promises';

// Local, process-wide admission for a single AgentOS deployment. No credentials,
// database connection or long-lived broker is needed to wait for capacity.
export const productionReadLimits=Object.freeze({total:4,perEndpoint:2,perCard:1});
export const productionDatabase=e=>e?.tier==='prd' && ['mysql','mongodb'].includes(e.kind);
const digest=value=>createHash('sha256').update(JSON.stringify(value)).digest('hex');
const directory=dataDir=>path.resolve(dataDir??process.env.AGENTOS_DATA_DIR??'./data','database-read-slots');
const unavailable=()=>Object.assign(new Error('生产数据库并发保护不可用，未连接数据库'),{code:'DB_ADMISSION_UNAVAILABLE'});

function regular(file,folder=false) {
  const stat=lstatSync(file,{throwIfNoEntry:false});
  if (stat && !(folder ? stat.isDirectory() : stat.isFile() && stat.nlink===1)) throw unavailable();
  return !!stat;
}

// BEGIN IMMEDIATE is a non-blocking OS-backed write reservation. A process
// exit, including SIGKILL, closes its file handle. Never expire a live export
// by wall-clock time or trust an old PID, timestamp or metadata row.
function tryLock(DatabaseSync,file) {
  regular(file);
  const db=new DatabaseSync(file);
  try {
    db.exec('PRAGMA busy_timeout=0; BEGIN IMMEDIATE');
    return db;
  } catch(error) {
    db.close();
    if (error.code==='ERR_SQLITE_ERROR' && [5,6].includes(error.errcode)) return null;
    throw error;
  }
}

// The gate serializes just this short local inspection, never remote I/O.
// A row is relevant only while its separate slot file is actually locked.
// There are four reusable slot files and at most four opaque bindings.
function inspect(DatabaseSync,dir,request) {
  const gate=tryLock(DatabaseSync,path.join(dir,'gate.sqlite'));
  if (!gate) return null;
  let candidate, index;
  try {
    const occupied=[];
    for (let i=0;i<productionReadLimits.total;i++) {
      const slot=tryLock(DatabaseSync,path.join(dir,'slot-'+i+'.sqlite'));
      if (!slot) occupied.push(i);
      else if (request && !candidate) { candidate=slot; index=i; }
      else slot.close();
    }
    if (!request) return occupied.length;
    if (!candidate) return null;
    gate.exec('CREATE TABLE IF NOT EXISTS bindings (id INTEGER PRIMARY KEY, endpoint TEXT NOT NULL, card TEXT NOT NULL)');
    const lookup=gate.prepare('SELECT endpoint, card FROM bindings WHERE id=?');
    const current=occupied.map(i=>lookup.get(i));
    if (current.some(row=>!row)) throw unavailable();
    if (current.filter(x=>x.endpoint===request.endpoint).length>=productionReadLimits.perEndpoint
      || current.filter(x=>x.card===request.card).length>=productionReadLimits.perCard) return null;
    gate.prepare('INSERT OR REPLACE INTO bindings VALUES (?,?,?)').run(index,request.endpoint,request.card);
    gate.exec('COMMIT');
    const leased=candidate;
    candidate=null;
    let released=false;
    return ()=>{if (!released) {leased.close(); released=true;}};
  } finally {
    try { candidate?.close(); } finally { gate.close(); }
  }
}

export async function acquireProductionRead(e,{dataDir,reportJob,signal,onDatabaseWait}={}) {
  if (!productionDatabase(e)) return null;
  const dir=directory(dataDir);
  const host=String(e.host??'').trim().toLowerCase().replace(/\.+$/,'');
  const port=Number(e.port??(e.kind==='mysql'?3306:27017));
  const scope={
    endpoint:digest([host,port]),
    card:digest(reportJob?.questionId || reportJob?.id || randomUUID())
  };
  let DatabaseSync;
  try {
    ({DatabaseSync}=await import('node:sqlite'));
    mkdirSync(dir,{recursive:true,mode:0o700});
    regular(dir,true);
  } catch {throw unavailable();}
  let notified=false;
  for (;;) {
    signal?.throwIfAborted();
    let release;
    try {release=inspect(DatabaseSync,dir,scope);} catch {throw unavailable();}
    if (release) return release;
    if (!notified) {notified=true;await onDatabaseWait?.();}
    // No partial reservations, remote connection, or query timer while waiting.
    await delay(80+Math.floor(Math.random()*90),undefined,{signal});
  }
}

export async function productionReadStatus(dataDir) {
  const dir=directory(dataDir);
  try {
    const active=regular(dir,true)?inspect((await import('node:sqlite')).DatabaseSync,dir):0;
    return {...productionReadLimits,active,state:active===null?'sampling_busy':'ready'};
  } catch {return {...productionReadLimits,active:null,state:'unavailable'};}
}
