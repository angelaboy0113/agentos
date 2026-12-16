import test from 'node:test';
import assert from 'node:assert/strict';
import mysql from 'mysql2';
import {mkdtemp,rm,writeFile} from 'node:fs/promises';
import {spawn} from 'node:child_process';
import path from 'node:path';
import os from 'node:os';
import {createEnvironmentTools} from '../src/runner/environment-tools.js';
import {productionReadStatus} from '../src/shared/production-read-slots.js';

// Exercise the actual client, TCP and MySQL wire protocol on loopback only.
// The stub has no business tables or external authentication.
test('MySQL sockets quit and are closed before a slot changes owners',{timeout:15000},async t=>{
  const dataDir=await mkdtemp(path.join(os.tmpdir(),'aos-wire-'));
  const clients=new Set(),allClosed=[];
  let count=0,peak=0,quits=0,rollbacks=0;
  const server=mysql.createServer(c=>{
    clients.add(c);
    // A server socket can already be closed when Node accepts the next
    // connection but its 'close' callback is still pending. Count the whole
    // live session including the delay between QUIT and server shutdown.
    const live=[...clients].filter(x=>!x.stream.writableEnded&&!x.stream.destroyed);
    peak=Math.max(peak,live.length);
    c.on('error',()=>{});
    allClosed.push(new Promise(resolve=>c.stream.once('close',()=>{clients.delete(c);resolve();})));
    c.serverHandshake({protocolVersion:10,serverVersion:'8.0.0',connectionId:++count,characterSet:45,
      statusFlags:2,capabilityFlags:0x00088201,authPluginName:'mysql_native_password',
      authCallback:(_,accept)=>{accept();c._resetSequenceId();}});
    c.on('stmt_prepare',sql=>{assert(sql.startsWith('SET '));c.writeOk();c._resetSequenceId();});
    c.on('query',sql=>{
      if(sql.startsWith('SHOW GRANTS')) {
        c.writeColumns([{catalog:'def',schema:'',table:'',orgTable:'',name:'Grants',orgName:'Grants',characterSet:45,
          columnLength:128,columnType:mysql.Types.VAR_STRING,flags:0,decimals:0}]);
        c.writeTextRow(['GRANT SELECT ON demo.* TO reader']);c.writeEof();
      }else{
        if(sql==='ROLLBACK')rollbacks++;
        c.writeOk();
      }
      c._resetSequenceId();
    });
    c.on('quit',()=>{quits++;setTimeout(()=>c.stream.end(),40);});
  });
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
  t.after(async()=>{
    for(const c of clients)c.stream.destroy();
    await new Promise(resolve=>server.close(resolve));await rm(dataDir,{recursive:true,force:true});
  });
  const e={kind:'mysql',tier:'prd',host:'127.0.0.1',port:server._server.address().port,database:'demo'};
  const knownHostsFile=path.join(dataDir,'known-hosts');await writeFile(knownHostsFile,'fixture');
  const transport={mode:'ssh-remote-execution',host:'jump.example',port:22,knownHostsFile,credentialRef:'mock'};
  // Replace SSH by a local pipe into the real read-only worker. Skip only the
  // archive length and one-byte mock archive, never contact a jump server.
  let workers=0,exited=0;
  const remote={
    archive:async()=>Buffer.from('x'),credential:async()=>({username:'fixture'}),
    spawn:()=>{
      workers++;
      const worker=spawn(process.execPath,['--input-type=commonjs','-e',`
        let prefix='';
        process.stdin.on('data',function unpack(chunk) {
          prefix+=chunk.toString();
          if(prefix.length<3)return;
          if(!prefix.startsWith('1\\nx'))process.exit(2);
          process.stdin.pause();process.stdin.off('data',unpack);
          process.stdin.unshift(Buffer.from(prefix.slice(3)));
          require('./src/runner/ssh-mysql-worker.cjs');
        });
      `],{stdio:['pipe','pipe','pipe']});
      worker.once('close',()=>{exited++;});
      return worker;
    }
  };
  const readers=await Promise.all(Array.from({length:6},(_,i)=>createEnvironmentTools(i%2?{...e,transport}:e,
    {tables:['orders'],maxRows:1,timeoutMs:2500},{username:'fake',password:'test-only'},
    {dataDir,reportJob:{id:'reader-'+i},...(i%2?remote:{})})));
  try {
    await Promise.all(readers.map(async tools=>{
      await tools.run('connection');await tools.run('connection');
    }));
    assert.equal(count,12);assert.equal(rollbacks,12);assert.equal(quits,12);
    assert.equal(workers,6);assert.equal(exited,workers);
    await Promise.all(allClosed);
    assert.equal(clients.size,0);
    assert.equal((await productionReadStatus(dataDir)).active,0);
    assert(peak<=2,'slot must not be reused before the previous server session shuts down');
  } finally {await Promise.all(readers.map(r=>r.close()));}
});

test('cancelling during a slow TCP handshake closes the real socket and leaves no allocated slot',{timeout:8000},async t=>{
  const {createServer}=await import('node:net');
  const {once}=await import('node:events');
  const dataDir=await mkdtemp(path.join(os.tmpdir(),'aos-waiting-wire-'));
  const ac=new AbortController(),server=createServer();
  const sockets=new Set();
  server.on('connection',s=>{sockets.add(s);s.on('error',()=>{});s.on('close',()=>sockets.delete(s));});
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
  t.after(async()=>{
    for(const s of sockets)s.destroy();
    await new Promise(resolve=>server.close(resolve));await rm(dataDir,{recursive:true,force:true});
  });
  const e={kind:'mysql',tier:'prd',host:'127.0.0.1',port:server.address().port,database:'demo'};
  const reader=await createEnvironmentTools(e,{tables:['orders'],maxRows:1,timeoutMs:20000},
    {username:'fake',password:'test-only'},{dataDir,reportJob:{id:'cancel'},signal:ac.signal});
  const accepted=once(server,'connection'),done=assert.rejects(reader.run('connection'));
  const [socket]=await accepted,closed=once(socket,'close');
  assert.equal((await productionReadStatus(dataDir)).active,1);
  ac.abort();await Promise.all([closed,done,reader.close({abort:true})]);
  assert.equal((await productionReadStatus(dataDir)).active,0);assert.equal(sockets.size,0);
});
