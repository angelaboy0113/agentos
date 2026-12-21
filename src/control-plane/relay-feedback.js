import {digest} from './relay-policy.js';

// Same-day only. A vote is bound to an actual recipient of a verified reply.
// We never follow a parent ID to a different message, fetch a user's inbox,
// train on a vote, or acknowledge one with another message.
export class RelayFeedback {
  constructor(store){
    this.store=store;this.db=store.db;
    this.db.exec('CREATE TABLE IF NOT EXISTS votes (batch TEXT, participant TEXT, source TEXT, at INTEGER, value TEXT, PRIMARY KEY(batch,participant,source));'+
      'CREATE TABLE IF NOT EXISTS reactions_read (batch TEXT PRIMARY KEY, at INTEGER);'+
      'CREATE INDEX IF NOT EXISTS vote_message ON votes(source);');
  }
  purge(){
    this.db.exec('DELETE FROM votes WHERE NOT EXISTS (SELECT 1 FROM outbox WHERE id=votes.batch);'+
      'DELETE FROM reactions_read WHERE NOT EXISTS (SELECT 1 FROM outbox WHERE id=reactions_read.batch);');
  }
  participant(batch,author){
    const key=digest([batch.question,author]);
    return this.db.prepare('SELECT participant FROM seen WHERE batch=? AND participant=?').get(batch.id,key)?.participant;
  }
  observe(row,input){
    const hash=digest(row.message_id);
    if(!input?.feedback){
      if(row.deleted===true||row.updated===true||Number(row.update_time)>Number(row.create_time))
        this.db.prepare('DELETE FROM votes WHERE source=?').run(hash);
      return false;
    }
    const batch=this.db.prepare('SELECT id,question,started FROM outbox WHERE parent IS NOT NULL AND receipt=? AND checked=1').get(input.parent);
    if(!batch||input.at<batch.started)return true;
    const key=this.participant(batch,input.author);
    if(key)this.db.prepare('INSERT OR REPLACE INTO votes VALUES (?,?,?,?,?)').run(batch.id,key,hash,input.at,input.feedback);
    return true;
  }
  // Check at most one previously verified card per scan, oldest check first.
  // Re-read the whole reaction list to account for a removed thumbs-up.
  async poll(now,read){
    const batch=this.db.prepare('SELECT o.id,o.question,o.receipt FROM outbox o LEFT JOIN reactions_read r ON o.id=r.batch '+
      'WHERE o.parent IS NOT NULL AND o.checked=1 AND o.started<=? AND (r.at IS NULL OR r.at<=?) ORDER BY r.at,o.started LIMIT 1')
      .get(now-30000,now-180000);
    if(!batch)return;
    try{
      const authors=await read(batch.receipt);
      this.store.transaction(()=>{
        this.db.prepare("DELETE FROM votes WHERE batch=? AND source='like'").run(batch.id);
        const add=this.db.prepare("INSERT OR IGNORE INTO votes VALUES (?,?,'like',0,'helpful')");
        for(const author of authors){
          const key=this.participant(batch,author);
          if(key)add.run(batch.id,key);
        }
      });
      this.failed=false;
    }catch{this.failed=true;}
    this.db.prepare('INSERT OR REPLACE INTO reactions_read VALUES (?,?)').run(batch.id,now);
  }
  blocked(id){
    return !!this.db.prepare("SELECT 1 FROM votes v JOIN outbox o ON v.batch=o.id WHERE o.question=? AND v.value='unresolved' LIMIT 1").get(id);
  }
  stats(){
    const counts=this.db.prepare('SELECT value,count(*) AS n FROM (SELECT value,row_number() OVER ('+
      'PARTITION BY batch,participant ORDER BY at DESC,source DESC) AS position FROM votes) WHERE position=1 GROUP BY value').all();
    return {helpful:0,unresolved:0,...Object.fromEntries(counts.map(r=>[r.value,r.n])),readError:!!this.failed};
  }
}
