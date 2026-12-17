import {addAbortSignal} from 'node:stream';

export const mysqlReaderRevision = 1;

// Only the verified statement builder supplies SQL/parameters. Never switch
// transports, acquire another connection or pass parameters to a text query.
export function streamReader(client,timeout,signal) {
  if(!client.streamBatches && typeof client.connection?.execute!=='function')return null;
  return {
    async estimate(statement){
      signal.throwIfAborted();
      let plan;
      try{
        [plan]=await client.execute({sql:'EXPLAIN '+statement.sql,timeout},statement.params);
      }catch(error){
        // EXPLAIN may require extra privileges. Never escalate; a permitted
        // SELECT can still run. Fatal/transport/authorization errors propagate.
        if(error.fatal||![1142,1227,1345].includes(error.errno))throw error;
        return {rows:null,costly:true};
      }
      // Joined / grouped row estimates describe input scans, not output rows.
      const single=plan.length===1&&!statement.sql.includes(' GROUP BY ');
      const rows=single?Math.round(Number(plan[0].rows)*Number(plan[0].filtered??100)/100):0;
      const costly=plan.some(p=>/filesort|temporary/i.test(p.Extra??'')||Number(p.rows)>5000);
      return {rows:Number.isSafeInteger(rows)&&rows>0?rows:null,costly};
    },
    async *batches(sql,params,plan={}){
      signal.throwIfAborted();
      if(client.streamBatches){
        yield* client.streamBatches({sql,timeout},params);
        return;
      }
      const cmd=client.connection.execute({sql,timeout},params);
      // mysql2 detaches the readable's listener on early consumer return.
      // Disposing the socket may still give the command a late error.
      cmd.on('error',()=>{});
      const source=addAbortSignal(signal,cmd.stream({highWaterMark:64}));
      const disconnect=err=>source.destroy(err instanceof Error?err:Error('数据库连接中断'));
      client.connection.once?.('error',disconnect);
      client.connection.stream?.once('close',disconnect);
      let batch=[],bytes=0,limit=plan.costly?2048:512;
      try{
        let started=Date.now();
        for await(const row of source){
          batch.push(row);
          bytes+=Buffer.byteLength(JSON.stringify(row,asText));
          if(bytes>=2_000_000||batch.length>=limit||batch.length%64===0&&Date.now()-started>=3000){
            const ms=Date.now()-started;
            // Adjust consumer batch size without restarting a scan or
            // competing for more server connections.
            if(ms>=3000)limit=Math.max(64,Math.floor(batch.length/2));
            else if(ms<500)limit=Math.min(2048,limit*2);
            yield batch;batch=[];bytes=0;started=Date.now();
          }
        }
        if(!source.readableEnded)throw Error('数据库流提前关闭，未取得完整结果');
        if(batch.length)yield batch;
      }finally{
        client.connection.off?.('error',disconnect);
        client.connection.stream?.off('close',disconnect);
        if(!source.readableEnded){
          source.destroy();
          clearTimeout(cmd.queryTimeout);
        }
      }
    }
  };
}
const asText=(_,value)=>typeof value==='bigint'?String(value):value;

export function readProgress(p){
  if(p.phase==='upgrading')return '取数引擎已升级（'+p.from+' → '+p.to+'），原连接已释放，正按原条件重新读取并核验';
  const elapsed=Math.round(p.elapsedMs/1000);
  const prefix=p.pagination==='stream'?'流式取数':'完整取数';
  let status=p.phase==='collected'?'，正在保存核验':'，继续读取';
  if(p.phase==='reading'&&p.rows>0&&p.total>p.rows&&elapsed>0){
    const eta=Math.ceil((p.total-p.rows)*p.elapsedMs/p.rows/1000);
    status='，预计共 '+p.total+' 行，约 '+Math.floor(100*p.rows/p.total)+'%，预计剩余 '+(eta>=60?Math.ceil(eta/60)+' 分钟':eta+' 秒');
  }
  if(p.phase==='starting'&&p.costly)status='，已选择单次查询，等待首批结果';
  return prefix+'：已读取 '+p.rows+' 行 · '+p.pages+(p.pagination==='stream'?' 批':' 页')+' · '+elapsed+' 秒'+status;
}
