import {chmod,lstat,mkdir,open,realpath} from 'node:fs/promises';
import path from 'node:path';
import {randomUUID} from 'node:crypto';
import {digest} from './relay-policy.js';
import {trialSummary} from './relay-trial.js';

// Each mutation commits before the next external effect. A crash can repeat a
// read, never turn a delivery retry into a second business query.
export class RelayStore {
  static async open(dataDir,scope,liveChat=null) {
    const dir=path.resolve(dataDir,'group-relay');
    await mkdir(dir,{recursive:true,mode:0o700});
    if((await lstat(dir)).isSymbolicLink()||await realpath(dir)!==path.join(await realpath(dataDir),'group-relay'))
      throw Error('Invalid relay directory');
    await chmod(dir,0o700);
    const file=path.join(dir,liveChat?'live-'+digest(liveChat)+'.sqlite':'preview.sqlite');
    try{await (await open(file,'wx',0o600)).close();}catch(e){if(e.code!=='EEXIST')throw e;}
    const stat=await lstat(file);
    if(!stat.isFile()||stat.nlink!==1)throw Error('Invalid relay file');
    await chmod(file,0o600);
    const {DatabaseSync}=await import('node:sqlite');
    const db=new DatabaseSync(file);
    try{
      db.exec(`PRAGMA journal_mode=DELETE; PRAGMA secure_delete=ON; PRAGMA busy_timeout=3000;
        CREATE TABLE IF NOT EXISTS settings (id INTEGER PRIMARY KEY, scope TEXT NOT NULL, through INTEGER NOT NULL);
        CREATE TABLE IF NOT EXISTS questions (id TEXT PRIMARY KEY, day TEXT NOT NULL, detail TEXT NOT NULL,
          answer TEXT, answered INTEGER, retry INTEGER DEFAULT 0, attempts INTEGER DEFAULT 0);
        CREATE TABLE IF NOT EXISTS seen (hash TEXT PRIMARY KEY, day TEXT NOT NULL, question TEXT, member TEXT, participant TEXT,
          batch TEXT, done INTEGER DEFAULT 0);
        CREATE INDEX IF NOT EXISTS subscriptions ON seen(question,done,batch);
        CREATE INDEX IF NOT EXISTS participants ON seen(question,participant);
        CREATE TABLE IF NOT EXISTS outbox (id TEXT PRIMARY KEY, question TEXT NOT NULL, body TEXT NOT NULL,
          started INTEGER, retry INTEGER DEFAULT 0, attempts INTEGER DEFAULT 0, receipt TEXT, checked INTEGER, held INTEGER DEFAULT 0);`);
      db.prepare('INSERT OR IGNORE INTO settings VALUES (1,?,0)').run(scope);
      if(db.prepare('SELECT scope FROM settings WHERE id=1').get().scope!==scope)throw Error('Relay identity or scope changed');
      // Old records always remain private. Even a retry after a migration
      // needs its original immutable destination and idempotency key.
      const columns=db.prepare('PRAGMA table_info(outbox)').all().map(c=>c.name);
      if(!columns.includes('parent'))db.exec('ALTER TABLE outbox ADD COLUMN parent TEXT');
      if(!columns.includes('trial'))db.exec('ALTER TABLE outbox ADD COLUMN trial TEXT');
      db.exec(`CREATE TABLE IF NOT EXISTS trial_counts(
        id TEXT PRIMARY KEY, accepted INTEGER DEFAULT 0, joined INTEGER DEFAULT 0,
        replies INTEGER DEFAULT 0, mentions INTEGER DEFAULT 0, verified INTEGER DEFAULT 0,
        previews INTEGER DEFAULT 0, held INTEGER DEFAULT 0, report TEXT, attempted INTEGER,
        reported INTEGER DEFAULT 0)`);
      return new RelayStore(db,file);
    }catch(error){db.close();throw error;}
  }
  constructor(db,file){this.db=db;this.file=file;}
  transaction(fn){
    this.db.exec('BEGIN IMMEDIATE');
    try{const v=fn();this.db.exec('COMMIT');return v;}
    catch(e){this.db.exec('ROLLBACK');throw e;}
  }
  get through(){return this.db.prepare('SELECT through FROM settings WHERE id=1').get().through;}
  recordTrial(trial){
    this.db.prepare('INSERT OR IGNORE INTO trial_counts(id) VALUES (?)').run(trial.id);
  }
  trialStats(id){
    return this.db.prepare('SELECT accepted,joined,replies,mentions,verified,previews,held,reported FROM trial_counts WHERE id=?').get(id);
  }
  report(id,now){
    const row=this.db.prepare('SELECT * FROM trial_counts WHERE id=?').get(id);
    if(!row||row.reported)return null;
    if(row.attempted!==null&&now-row.attempted>=55*60000){
      this.reported(id,-1);return null;
    }
    const text=row.report??trialSummary(row);
    this.db.prepare('UPDATE trial_counts SET report=?,attempted=coalesce(attempted,?) WHERE id=?').run(text,now,id);
    return {text,uuid:'relay-report-'+id.slice(0,32)};
  }
  reported(id,value){
    this.db.prepare('UPDATE trial_counts SET reported=?,report=NULL WHERE id=?').run(value,id);
  }
  advance(to){this.db.prepare('UPDATE settings SET through=max(through,?) WHERE id=1').run(to);}
  seen(input){return !!this.db.prepare('SELECT 1 FROM seen WHERE hash=?').get(digest(input.id));}
  accept(input,day,question,join){
    this.transaction(()=>{
      const participant=question?digest([question.id,input.author]):null;
      // An in-flight batch already owns this participant. A repeated ask
      // cannot obtain a second UUID while the first result is ambiguous.
      const done=!question||!!this.db.prepare('SELECT 1 FROM seen WHERE question=? AND participant=? AND batch IS NOT NULL')
        .get(question.id,participant);
      const member=done?null:JSON.stringify({id:input.id,author:input.author,at:input.at,signature:input.signature,
        text:input.text,trace:input.trace,parts:input.parts});
      if(question&&!join)this.db.prepare('INSERT INTO questions(id,day,detail) VALUES (?,?,?)')
        .run(question.id,day,JSON.stringify(question));
      if(question?.trial)this.db.prepare('UPDATE trial_counts SET accepted=accepted+1,joined=joined+? WHERE id=?')
        .run(join?1:0,question.trial);
      this.db.prepare('INSERT INTO seen(hash,day,question,member,participant,done) VALUES (?,?,?,?,?,?)')
        .run(digest(input.id),day,question?.id??null,member,participant,done?1:0);
      for(const part of input.parts??[])this.db.prepare('INSERT INTO seen(hash,day,done) VALUES (?,?,1)').run(digest(part.id),day);
    });
  }
  candidates(day){
    return this.db.prepare('SELECT * FROM questions WHERE day=? AND (answer IS NOT NULL OR EXISTS (SELECT 1 FROM seen WHERE question=questions.id AND done=0)) ORDER BY rowid DESC').all(day)
      .map(q=>({...JSON.parse(q.detail),answer:q.answer&&JSON.parse(q.answer),answered:q.answered}));
  }
  question(id){
    const q=this.db.prepare('SELECT * FROM questions WHERE id=?').get(id);
    if(q)return {...JSON.parse(q.detail),answer:q.answer&&JSON.parse(q.answer),answered:q.answered};
  }
  replaceSource(id,member){
    const q=JSON.parse(this.db.prepare('SELECT detail FROM questions WHERE id=?').get(id).detail);
    const {text,author,at}=member;
    this.db.prepare('UPDATE questions SET detail=? WHERE id=?').run(JSON.stringify({...q,source:member.id,text,author,at}),id);
  }
  ready(now){
    return this.db.prepare(`SELECT * FROM questions q WHERE retry<=? AND
      (EXISTS (SELECT 1 FROM seen WHERE question=q.id AND batch IS NULL AND done=0) OR
       EXISTS (SELECT 1 FROM outbox WHERE question=q.id AND receipt IS NULL AND held=0 AND retry<=?))
      ORDER BY q.answer IS NULL,q.rowid`).all(now,now)
      .map(row=>({...JSON.parse(row.detail),answer:row.answer&&JSON.parse(row.answer)}));
  }
  answered(id,answer,now){
    this.db.prepare('UPDATE questions SET answer=?,answered=?,retry=0,attempts=0 WHERE id=?')
      .run(JSON.stringify(answer),now,id);
  }
  postpone(id,now){
    this.db.prepare('UPDATE questions SET attempts=attempts+1,retry=?+min(300000,5000*(1<<min(6,attempts))) WHERE id=?')
      .run(now,id);
  }
  members(id,batch=null){
    return this.db.prepare('SELECT member FROM seen WHERE question=? AND done=0 AND batch IS ? ORDER BY rowid')
      .all(id,batch).map(({member})=>JSON.parse(member));
  }
  cancel(members){
    const statement=this.db.prepare('UPDATE seen SET done=1,member=NULL WHERE hash=? AND batch IS NULL');
    this.transaction(()=>{for(const m of members)statement.run(digest(m.id));});
  }
  prepare(id,members,text,parent=null){
    const uuid='relay-'+randomUUID();
    this.transaction(()=>{
      const trial=this.question(id)?.trial??null;
      if(parent!==null&&(!trial||parent!==members[0]?.id))throw Error('Missing pinned question');
      this.db.prepare('INSERT INTO outbox(id,question,body,parent,trial) VALUES (?,?,?,?,?)').run(uuid,id,text,parent,trial);
      const update=this.db.prepare('UPDATE seen SET batch=? WHERE hash=? AND done=0 AND batch IS NULL');
      for(const m of members)if(update.run(uuid,digest(m.id)).changes!==1)throw Error('Relay subscription changed');
    });
    return this.batch(uuid);
  }
  batch(id){return this.db.prepare('SELECT * FROM outbox WHERE id=?').get(id);}
  pending(id,now){return this.db.prepare('SELECT * FROM outbox WHERE question=? AND receipt IS NULL AND held=0 AND retry<=? ORDER BY rowid').all(id,now);}
  attempt(id,now){
    this.db.prepare(`UPDATE outbox SET started=coalesce(started,?), attempts=attempts+1,
      retry=?+min(300000,10000*(1<<min(5,attempts))) WHERE id=?`).run(now,now,id);
  }
  hold(id){
    this.transaction(()=>{
      const batch=this.batch(id);
      if(batch.parent&&!batch.held)this.db.prepare('UPDATE trial_counts SET held=held+1 WHERE id=?').run(batch.trial);
      this.db.prepare("UPDATE outbox SET held=1,body='' WHERE id=?").run(id);
      this.db.prepare('UPDATE seen SET done=1,member=NULL WHERE batch=?').run(id);
    });
  }
  delivered(id,receipt){
    this.transaction(()=>{
      const batch=this.batch(id);
      if(batch.trial&&!batch.receipt){
        const count=new Set(this.members(batch.question,id).map(m=>m.author)).size;
        this.db.prepare('UPDATE trial_counts SET replies=replies+?,mentions=mentions+?,previews=previews+? WHERE id=?')
          .run(batch.parent?1:0,batch.parent?count:0,batch.parent?0:1,batch.trial);
      }
      this.db.prepare("UPDATE outbox SET receipt=?,body='' WHERE id=?").run(receipt,id);
      this.db.prepare('UPDATE seen SET done=1,member=NULL WHERE batch=?').run(id);
      this.db.prepare('UPDATE seen SET done=1,member=NULL WHERE batch IS NULL AND participant IN (SELECT participant FROM seen WHERE batch=?)').run(id);
    });
  }
  checked(id,ok){
    this.transaction(()=>{
      const batch=this.batch(id);
      if(ok&&batch.parent&&batch.receipt&&!batch.checked)
        this.db.prepare('UPDATE trial_counts SET verified=verified+1 WHERE id=?').run(batch.trial);
      this.db.prepare('UPDATE outbox SET checked=? WHERE id=? AND receipt IS NOT NULL').run(ok?1:0,id);
    });
  }
  closePublicRetries(live){
    const pending=this.db.prepare('SELECT id FROM outbox WHERE parent IS NOT NULL AND held=0 AND receipt IS NULL AND trial IS NOT ?').all(live??null);
    for(const row of pending)this.hold(row.id);
  }
  purge(day){
    this.transaction(()=>{
      this.db.prepare(`DELETE FROM questions WHERE day<? AND NOT EXISTS
        (SELECT 1 FROM seen WHERE question=questions.id AND done=0)`).run(day);
      this.db.exec('DELETE FROM outbox WHERE NOT EXISTS (SELECT 1 FROM questions WHERE id=outbox.question)');
      this.db.prepare('DELETE FROM seen WHERE day<? AND done=1').run(day);
    });
  }
  stats(){
    const count=sql=>this.db.prepare('SELECT count(*) n FROM '+sql).get().n;
    return {retained:count('questions'),pending:count('seen WHERE done=0'),
      delivered:count('outbox WHERE receipt IS NOT NULL'),verified:count('outbox WHERE checked=1'),
      unverified:count('outbox WHERE receipt IS NOT NULL AND checked IS NOT 1'),uncertain:count('outbox WHERE held=1')};
  }
  close(){this.db.close();}
}
