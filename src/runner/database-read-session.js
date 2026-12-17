import {Socket} from 'node:net';
import {acquireProductionRead,productionDatabase} from '../shared/production-read-slots.js';

// Use the driver handle from the start of the handshake. A half-open socket
// is otherwise invisible until the promise resolves, even after cancellation.
export async function openLocalMysql(options,signal,driver) {
  if(driver)return driver.createConnection(options);
  const mysql=await import('mysql2');
  signal.throwIfAborted();
  const core=mysql.createConnection(options);
  return new Promise((resolve,reject)=>{
    const failed=error=>{
      cleanup();
      core.destroy();
      core.stream?.destroy();
      reject(error);
    };
    const cancel=()=>failed(signal.reason);
    const timer=setTimeout(()=>failed(Object.assign(new Error('timeout'),{code:'ETIMEDOUT'})),options.connectTimeout);
    const cleanup=()=>{
      signal.removeEventListener('abort',cancel);
      clearTimeout(timer);
    };
    signal.addEventListener('abort',cancel,{once:true});
    core.once('error',failed);
    core.once('connect',()=>{cleanup();resolve(core.promise());});
  });
}

async function dispose(client,mysql,abort) {
  const stream=mysql && client.connection?.stream;
  let timer;
  try {
    if(mysql && !abort){
      const graceful=async()=>{
        await client.rollback?.();
        if(!stream || stream.destroyed || !client.end)return;
        const closed=new Promise(resolve=>stream.once('close',resolve));
        await client.end();
        await closed;
      };
      // Bound cleanup only. Never interrupt a page or expire a live export.
      await Promise.race([graceful(),new Promise(resolve=>{timer=setTimeout(resolve,2000);})]);
    }
  } catch { /* A broken peer cannot roll back. Always dispose below. */ }
  finally {
    clearTimeout(timer);
    if(!stream?.destroyed){
      // destroy() initiates close. Hold admission until the direct TCP/TLS
      // handle actually closes. SSH destroy() already awaits child exit.
      const closed=stream instanceof Socket?new Promise(resolve=>stream.once('close',resolve)):null;
      try {await client.destroy();}
      finally {if(stream)stream.destroy();if(closed)await closed;}
    }
  }
}

// One reader owns at most one lease. Only a database operation calls open().
// Do not return the lease while a late handshake or remote teardown can still
// own a connection. A new reader must check authorization after admission.
export class DatabaseReadSession {
  constructor(environment,adapters) {
    this.environment=environment;
    this.production=productionDatabase(environment);
    this.adapters=adapters;
    this.stop=new AbortController();
    this.signal=adapters.signal?AbortSignal.any([adapters.signal,this.stop.signal]):this.stop.signal;
    this.signal.addEventListener('abort',()=>{this.finish(true).catch(()=>{});},{once:true});
  }

  async open(factory) {
    if(this.closing)await this.closing;
    this.signal.throwIfAborted();
    if(this.client)return this.client;
    this.opening??=this.connect(factory).finally(()=>{this.opening=null;});
    return this.opening;
  }

  async connect(factory) {
    const options={...this.adapters,signal:this.signal};
    const unlock=await acquireProductionRead(this.environment,options);
    try {
      this.signal.throwIfAborted();
      if(this.production)await options.authorize?.();
      this.signal.throwIfAborted();
      this.client=await factory(this.signal);
      this.unlock=unlock;
    } catch(error) {
      unlock?.();
      throw error;
    }
    if(this.signal.aborted){
      await this.finish(true);
      this.signal.throwIfAborted();
    }
    return this.client;
  }

  async finish(abort=false) {
    if(this.closing)return this.closing;
    if(!this.client)return;
    const client=this.client,unlock=this.unlock;
    this.client=null;
    this.unlock=null;
    this.closing=Promise.resolve()
      .then(()=>dispose(client,this.environment.kind==='mysql',abort||this.signal.aborted))
      .finally(()=>{this.closing=null;unlock?.();});
    return this.closing;
  }

  async close(abort=false) {
    if(abort || this.opening)this.stop.abort();
    await this.opening?.catch(()=>{});
    try {await this.finish(abort);}
    finally {this.stop.abort();}
  }
}
