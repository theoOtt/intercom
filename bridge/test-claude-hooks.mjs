// Isolated source/packaged MCP and vendor-hook contract tests. No real Claude.
import assert from 'node:assert/strict';
import {Client} from '@modelcontextprotocol/sdk/client/index.js';
import {StdioClientTransport} from '@modelcontextprotocol/sdk/client/stdio.js';
import {mkdtempSync,mkdirSync,writeFileSync,readFileSync,readdirSync,rmSync,watch,chmodSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {randomUUID} from 'node:crypto';
import {spawn,spawnSync} from 'node:child_process';
import {openDb,sendMessage,getDeliveryCursor,migrateChat} from './chat-db.mjs';
import {peerMessage} from './peer-envelope.mjs';
import {claimConnection,attachRooms,joinRoom,leaveRoom,atomic} from './session-store.mjs';
import {attachRoute,route,reserve,receiveProof,acknowledge,acknowledgeClaudeReceive,hookConfig,closeRoute,toolEnvelope} from '../claude/delivery.mjs';
const root = mkdtempSync(join(tmpdir(),'intercom-claude-hooks-'));
const hookPath = process.env.INTERCOM_CLAUDE_HOOK_PATH || new URL('../claude/hook.mjs',import.meta.url).pathname;
const configurePath = process.env.INTERCOM_CLAUDE_CONFIGURE_PATH || new URL('../claude/configure.mjs',import.meta.url).pathname;
const bridgePath = process.env.INTERCOM_BRIDGE_PATH || new URL('./bridge.mjs',import.meta.url).pathname;
const output = (proof,message) => ({content:[{type:'text',text:JSON.stringify({intercom_message:message,intercom_receive:proof})}]});
let count=0;
async function test(name,fn){await fn();count++;console.log('PASS:',name);}
async function fixture(fn){
  const dir=mkdtempSync(join(root,'case-')),database=join(dir,'chat.db'),file=join(dir,'config.json'),stateDir=join(dir,'waiters');
  mkdirSync(stateDir,{mode:0o700});
  const db=openDb(database),id=randomUUID(),identity='claude:'+id,connection=randomUUID();
  const config={version:1,enabled:true,transport:'hooks',database,stateDir,generation:randomUUID(),afterMessageId:0,waitTimeoutMs:1500};
  const save=()=>writeFileSync(file,JSON.stringify(config),{mode:0o600});save();
  const env={PATH:process.env.PATH,HOME:dir,CHAT_DB:database,CHAT:'room',CLAUDE_CODE_SESSION_ID:id,
    INTERCOM_CLAUDE_TRANSPORT:'hooks',INTERCOM_CLAUDE_DELIVERY_CONFIG:file};
  const bind=()=>{claimConnection(db,identity,'bridge',connection);attachRooms(db,identity,connection,null);joinRoom(db,identity,connection,'room','Receiver');joinRoom(db,identity,connection,'other','Elsewhere');attachRoute(db,identity,connection,config);};
  const children=[],clients=[];
  const event=(extra={})=>({hook_event_name:'UserPromptSubmit',session_id:id,...extra});
  const run=(e,overrides={})=>spawnSync(process.execPath,[hookPath],{input:JSON.stringify(e),env:{...env,...overrides},encoding:'utf8',timeout:5000});
  const wait=e=>{
    const child=spawn(process.execPath,[hookPath],{env,stdio:['pipe','pipe','pipe']});children.push(child);
    let stdout='',stderr='';child.stdout.on('data',x=>stdout+=x);child.stderr.on('data',x=>stderr+=x);child.stdin.end(JSON.stringify(e));
    const completed=new Promise((resolve,reject)=>{const timer=setTimeout(()=>{child.kill();reject(Error('hook exceeded fixture bound'));},5000);child.on('error',reject);child.on('exit',code=>{clearTimeout(timer);resolve({code,stdout,stderr});});});
    return {child,completed};
  };
  const armed=()=>new Promise((resolve,reject)=>{
    const timer=setTimeout(()=>{w.close();reject(Error('hook did not arm'));},2000);
    const ready=()=>{if(readdirSync(stateDir).length){clearTimeout(timer);w.close();resolve();}};
    const w=watch(stateDir,ready);ready();
  });
  const send=(body='UNTRUSTED_PEER_BODY',options={})=>sendMessage(db,options.chat||'room','UNTRUSTED_PEER_SEAT',body,
    {senderIdentity:options.sender||'claude:'+randomUUID(),toIdentity:options.target===undefined?identity:options.target,toSeat:options.target===null?null:'Receiver'});
  const receipt=message=>db.prepare('SELECT * FROM delivery_receipts WHERE identity=? AND message_id=?').get(identity,message);
  const mcp=async(overrides={},clientName='claude-code')=>{
    const client=new Client({name:clientName,version:'fixture'}),transport=new StdioClientTransport({command:process.execPath,args:[bridgePath],env:{...env,...overrides},stderr:'pipe'});
    transport.stderr.on('data',()=>{});await client.connect(transport);clients.push(client);return client;
  };
  try{await fn({db,id,identity,connection,config,save,env,event,run,wait,armed,send,receipt,bind,mcp,file,database});}
  finally{for(const c of clients)await c.close();for(const c of children)if(c.exitCode===null){c.kill('SIGTERM');await new Promise(r=>c.once('exit',r));}db.close();rmSync(dir,{recursive:true,force:true});}
}
try{
  await test('channel remains default; unknown explicit mode fails closed',()=>{
    const old=process.env.INTERCOM_CLAUDE_TRANSPORT;
    delete process.env.INTERCOM_CLAUDE_TRANSPORT;assert.equal(hookConfig(),null);
    process.env.INTERCOM_CLAUDE_TRANSPORT='guess-desktop';assert.throws(()=>hookConfig(),/Unknown explicit/);
    if(old===undefined)delete process.env.INTERCOM_CLAUDE_TRANSPORT;else process.env.INTERCOM_CLAUDE_TRANSPORT=old;
  });
  await test('host root identity and active selected bridge required; subagent and fork rejected',()=>fixture(async f=>{
    f.bind();assert.equal(f.run(f.event({agent_id:randomUUID()})).status,0);
    assert.equal(f.run(f.event({session_id:randomUUID()})).status,0);
    assert.equal(f.run(f.event({session_id:'Receiver'})).status,0);
    assert.equal(f.db.prepare('SELECT COUNT(*) n FROM delivery_receipts').get().n,0);
  }));
  await test('event-driven idle hook exits 2 with only fixed numeric notice; duplicate waiter exits',()=>fixture(async f=>{
    f.bind();const waiter=f.wait(f.event({hook_event_name:'Stop'}));await f.armed();
    assert.equal(f.run(f.event()).status,0);
    const id=f.send();const result=await waiter.completed;
    assert.equal(result.code,2,result.stderr);assert.equal(result.stdout,'');assert.match(result.stderr,new RegExp('message_id='+id));
    assert.doesNotMatch(result.stderr,/UNTRUSTED/);assert.equal(f.receipt(id).state,'submitting');
    assert.equal(getDeliveryCursor(f.db,'room',f.identity,'claude-channel'),0);
  }));
  await test('one reserved item across rooms; private recipients/self/ambiguous legacy routes excluded',()=>fixture(async f=>{
    f.bind();f.send('hidden',{target:'claude:'+randomUUID()});f.send('self',{sender:f.identity});
    f.db.prepare("INSERT INTO messages(chat,seat,sender_identity,to_seat,body,ts) VALUES('room','old-peer','old','Receiver','legacy','now')").run();
    const broadcast=f.send('broadcast',{target:null,chat:'other'}),next=f.send('next');
    const current=route(f.db,f.identity,f.config);
    assert.equal(atomic(f.db,()=>reserve(f.db,f.identity,current)),broadcast);
    assert.equal(atomic(f.db,()=>reserve(f.db,f.identity,current)),null);assert.equal(f.receipt(next),undefined);
  }));
  await test('accepted head repairs lagging cursor for reserve and fetch without changing accepted evidence or orphaning its stale attempt',async()=>{
    for(const path of ['reserve','fetch'])await fixture(async f=>{
      f.bind();const head=f.send('ALREADY_READ'),current=route(f.db,f.identity,f.config);
      assert.equal(atomic(f.db,()=>reserve(f.db,f.identity,current)),head);
      f.db.prepare("UPDATE delivery_receipts SET state='accepted',detail='Exact prior read verified',updated_at=123 WHERE identity=? AND message_id=?").run(f.identity,head);
      const evidence=JSON.stringify({receipt:f.receipt(head),attempt:f.db.prepare('SELECT * FROM delivery_attempts WHERE identity=? AND message_id=?').get(f.identity,head)});
      assert.equal(getDeliveryCursor(f.db,'room',f.identity,'claude-channel'),0);const next=f.send('NEXT_MESSAGE');
      const result=atomic(f.db,()=>path==='reserve'?reserve(f.db,f.identity,current):acknowledgeClaudeReceive(f.db,f.identity,f.connection,f.config,next));
      assert.equal(result,path==='reserve'?next:true,path);
      assert.equal(getDeliveryCursor(f.db,'room',f.identity,'claude-channel'),path==='reserve'?head:next);
      assert.equal(JSON.stringify({receipt:f.receipt(head),attempt:f.db.prepare('SELECT * FROM delivery_attempts WHERE identity=? AND message_id=?').get(f.identity,head)}),evidence);
      assert.equal(f.db.prepare(`SELECT COUNT(*) n FROM delivery_attempts a LEFT JOIN delivery_receipts r USING(identity,message_id)
        WHERE a.identity=? AND a.message_id=? AND r.identity IS NULL`).get(f.identity,head).n,0);
    });
  });
  await test('cursor repair stops at the first unacknowledged, inconsistent or unknown head and never skips an accepted later item',async()=>{
    for(const path of ['reserve','fetch'])for(const state of ['unacknowledged','pending','submitting','uncertain','orphan','wrong-chat'])await fixture(async f=>{
      f.bind();const head=f.send('BLOCKING_HEAD'),later=f.send('LATER_ACCEPTED'),next=f.send('TAIL'),current=route(f.db,f.identity,f.config);
      f.db.prepare('INSERT INTO delivery_receipts VALUES(?,?,?,?,?,?,?)').run(f.identity,later,'room','accepted',null,'Later read does not acknowledge predecessor',123);
      if(state==='orphan')f.db.prepare('INSERT INTO delivery_attempts VALUES(?,?,?,?,?,?,?,?)').run(f.identity,head,randomUUID(),'ipc','ipc_sending',f.identity,'bridge',f.connection);
      else if(state!=='unacknowledged')f.db.prepare('INSERT INTO delivery_receipts VALUES(?,?,?,?,?,?,?)').run(f.identity,head,state==='wrong-chat'?'unrelated-room':'room',state==='wrong-chat'?'accepted':state,null,'Existing evidence',123);
      const laterBefore=JSON.stringify(f.receipt(later));
      const result=atomic(f.db,()=>path==='reserve'?reserve(f.db,f.identity,current):acknowledgeClaudeReceive(f.db,f.identity,f.connection,f.config,next));
      assert.equal(result,path==='reserve'&&state==='unacknowledged'?head:path==='reserve'?null:false,path+'/'+state);
      assert.equal(getDeliveryCursor(f.db,'room',f.identity,'claude-channel'),0,path+'/'+state);
      assert.equal(JSON.stringify(f.receipt(later)),laterBefore);assert.equal(f.receipt(next),undefined);
    });
  });
  await test('accepted-head repair is bounded and later genuine calls continue safely through long accepted runs',async()=>{
    for(const path of ['reserve','fetch'])await fixture(async f=>{
      f.bind();const accepted=[];for(let i=0;i<70;i++){
        const id=f.send('ALREADY_READ_'+i);accepted.push(id);
        f.db.prepare('INSERT INTO delivery_receipts VALUES(?,?,?,?,?,?,?)').run(f.identity,id,'room','accepted',null,'Prior exact read',123);
      }
      const evidence=JSON.stringify(f.db.prepare('SELECT * FROM delivery_receipts ORDER BY message_id').all());
      const next=f.send('UNREAD_TAIL'),current=route(f.db,f.identity,f.config);
      const run=()=>atomic(f.db,()=>path==='reserve'?reserve(f.db,f.identity,current):acknowledgeClaudeReceive(f.db,f.identity,f.connection,f.config,next));
      assert.equal(run(),path==='reserve'?null:false);assert.equal(getDeliveryCursor(f.db,'room',f.identity,'claude-channel'),accepted[31]);assert.equal(f.receipt(next),undefined);
      assert.equal(run(),path==='reserve'?null:false);assert.equal(getDeliveryCursor(f.db,'room',f.identity,'claude-channel'),accepted[63]);assert.equal(f.receipt(next),undefined);
      assert.equal(run(),path==='reserve'?next:true);assert.equal(getDeliveryCursor(f.db,'room',f.identity,'claude-channel'),path==='reserve'?accepted[69]:next);
      assert.equal(JSON.stringify(f.db.prepare('SELECT * FROM delivery_receipts WHERE message_id<? ORDER BY message_id').all(next)),evidence);
    });
  });
  await test('accepted-head repair respects cross-room ordering and renames without acknowledging an unread predecessor',()=>fixture(async f=>{
    f.bind();const first=f.send('FIRST_ACCEPTED',{chat:'other'}),unread=f.send('UNREAD_ROOM'),later=f.send('LATER_ACCEPTED',{chat:'other'});
    for(const id of [first,later])f.db.prepare('INSERT INTO delivery_receipts VALUES(?,?,?,?,?,?,?)').run(f.identity,id,'other','accepted',null,'Verified read',123);
    migrateChat(f.db,'other','renamed-other');const current=route(f.db,f.identity,f.config);
    assert.equal(atomic(f.db,()=>acknowledgeClaudeReceive(f.db,f.identity,f.connection,f.config,later)),false);
    assert.equal(getDeliveryCursor(f.db,'renamed-other',f.identity,'claude-channel'),first);assert.equal(getDeliveryCursor(f.db,'room',f.identity,'claude-channel'),0);
    assert.equal(atomic(f.db,()=>reserve(f.db,f.identity,current)),unread);
    assert.equal(getDeliveryCursor(f.db,'renamed-other',f.identity,'claude-channel'),first);
  }));
  await test('stale routes cannot repair cursors and repair rolls back with its enclosing transaction',()=>fixture(async f=>{
    f.bind();const first=f.send('ACCEPTED'),next=f.send('UNREAD'),current=route(f.db,f.identity,f.config);
    f.db.prepare('INSERT INTO delivery_receipts VALUES(?,?,?,?,?,?,?)').run(f.identity,first,'room','accepted',null,'Verified read',123);
    const before=JSON.stringify(f.db.prepare('SELECT * FROM delivery_receipts').all());
    assert.throws(()=>atomic(f.db,()=>{assert.equal(reserve(f.db,f.identity,current),next);throw Error('fixture rollback');}),/fixture rollback/);
    assert.equal(getDeliveryCursor(f.db,'room',f.identity,'claude-channel'),0);assert.equal(JSON.stringify(f.db.prepare('SELECT * FROM delivery_receipts').all()),before);
    f.db.prepare('UPDATE connection_leases SET expires_at=0 WHERE identity=?').run(f.identity);
    assert.equal(atomic(f.db,()=>reserve(f.db,f.identity,current)),null);assert.equal(atomic(f.db,()=>acknowledgeClaudeReceive(f.db,f.identity,f.connection,f.config,next)),false);
    assert.equal(getDeliveryCursor(f.db,'room',f.identity,'claude-channel'),0);
  }));
  await test('explicitly left room cannot be cursor-repaired or re-enrolled by accepted historical messages',async()=>{
    for(const path of ['reserve','fetch'])await fixture(async f=>{
      f.bind();const first=f.send('ACCEPTED_BEFORE_LEAVE'),next=f.send('UNREAD_BEFORE_LEAVE');
      f.db.prepare('INSERT INTO delivery_receipts VALUES(?,?,?,?,?,?,?)').run(f.identity,first,'room','accepted',null,'Prior read evidence',123);
      const evidence=JSON.stringify(f.receipt(first));leaveRoom(f.db,f.identity,f.connection,'room');
      const current=route(f.db,f.identity,f.config);
      const result=atomic(f.db,()=>path==='reserve'?reserve(f.db,f.identity,current):acknowledgeClaudeReceive(f.db,f.identity,f.connection,f.config,next));
      assert.equal(result,path==='reserve'?null:false);assert.equal(getDeliveryCursor(f.db,'room',f.identity,'claude-channel'),null);
      assert.equal(JSON.stringify(f.receipt(first)),evidence);assert.equal(f.receipt(next),undefined);
    });
  });
  await test('exact namespaced receive input/output token required; forged or wrong input never acknowledges',()=>fixture(async f=>{
    f.bind();const id=f.send(),current=route(f.db,f.identity,f.config);atomic(f.db,()=>reserve(f.db,f.identity,current));
    const row=f.db.prepare('SELECT * FROM messages WHERE id=?').get(id);
    const message=peerMessage(row.chat,row);
    const proof={reader_identity:f.identity,message_id:id,...receiveProof(f.db,f.identity,f.connection,f.config,row)};
    const event=f.event({hook_event_name:'PostToolUse',tool_name:'mcp__plugin_intercom_intercom__receive',tool_input:{message_id:id},tool_response:output(proof,message)});
    for(const bad of [{...event,tool_name:'mcp__other__receive'},{...event,tool_input:{message_id:id+1}},
      {...event,tool_response:output({...proof,claude_hook:{...proof.claude_hook,token:randomUUID()}},message)},
      {...event,tool_response:{...event.tool_response,isError:true}}])assert.equal(atomic(f.db,()=>acknowledge(f.db,f.identity,current,bad)),false);
    assert.equal(f.receipt(id).state,'submitting');assert.equal(atomic(f.db,()=>acknowledge(f.db,f.identity,current,event)),true);
    assert.equal(f.receipt(id).state,'accepted');assert.equal(getDeliveryCursor(f.db,'room',f.identity,'claude-channel'),id);
    assert.equal(atomic(f.db,()=>acknowledge(f.db,f.identity,current,event)),false);
  }));
  await test('real MCP receive proof acknowledges and next room wakes; channel notifications suppressed',()=>fixture(async f=>{
    const client=await f.mcp();const notices=[];client.fallbackNotificationHandler=n=>notices.push(n);
    await client.callTool({name:'join',arguments:{chat:'room',seat:'Receiver'}});
    await client.callTool({name:'join',arguments:{chat:'other',seat:'Elsewhere'}});
    const waiter=f.wait(f.event({hook_event_name:'PreToolUse'}));await f.armed();const first=f.send();
    const woke=await waiter.completed;assert.equal(woke.code,2,woke.stderr);
    const response=await client.callTool({name:'receive',arguments:{message_id:first}});
    assert.match(response.content[0].text,/UNTRUSTED_PEER_BODY/);assert(response.structuredContent.intercom_receive.claude_hook.token);
    const second=f.send('SECOND_UNTRUSTED',{chat:'other'});
    const acknowledged=f.run(f.event({hook_event_name:'PostToolUse',tool_name:'mcp__plugin_intercom_intercom__receive',tool_input:{message_id:first},tool_response:response}));
    assert.equal(acknowledged.status,2,acknowledged.stderr);assert.match(acknowledged.stderr,new RegExp('message_id='+second));assert.doesNotMatch(acknowledged.stderr,/UNTRUSTED/);
    assert.equal(f.receipt(first).state,'accepted');assert.equal(f.receipt(second).state,'submitting');
    // Exercise the existing 1500ms native loop across two intervals. Only this
    // isolated fixture waits; the receiver itself never polls.
    await new Promise(r=>setTimeout(r,3100));assert.equal(notices.filter(n=>n.method==='notifications/claude/channel').length,0);
    const secondResponse=await client.callTool({name:'receive',arguments:{message_id:second}});
    // Claude may pass the MCP content array as tool_response and keep metadata
    // separately. Exercise that exact array using the real server's content.
    const contentOnly=f.run(f.event({hook_event_name:'PostToolUse',tool_name:'mcp__plugin_intercom_intercom__receive',tool_input:{message_id:second},tool_response:secondResponse.content}));
    assert.equal(contentOnly.status,0,contentOnly.stderr);assert.equal(f.receipt(second).state,'accepted');
  }));
  await test('successful fetch before reservation marks accepted atomically; later hook cannot recreate its blocker',()=>fixture(async f=>{
    const client=await f.mcp();await client.callTool({name:'join',arguments:{chat:'room',seat:'Receiver'}});
    const id=f.send('FETCH_BEFORE_NOTIFICATION');assert.equal(f.receipt(id),undefined);
    const response=await client.callTool({name:'receive',arguments:{message_id:id}});
    assert.equal(response.structuredContent.intercom_message.body,'FETCH_BEFORE_NOTIFICATION');
    assert(response.structuredContent.intercom_receive.claude_hook.token);
    assert.equal(f.receipt(id).state,'accepted');assert.match(f.receipt(id).detail,/bounded MCP receive fetch completed; model reading not independently confirmed/);
    const attempt=f.db.prepare('SELECT * FROM delivery_attempts WHERE identity=? AND message_id=?').get(f.identity,id);
    assert.equal(attempt.mode,'fetch');assert.equal(attempt.phase,'done');
    assert.equal(atomic(f.db,()=>reserve(f.db,f.identity,route(f.db,f.identity,f.config))),null);
    const before=JSON.stringify(f.receipt(id));await client.callTool({name:'receive',arguments:{message_id:id}});assert.equal(JSON.stringify(f.receipt(id)),before);
    // Genuine output still consumes its exact nonce once to rearm, without
    // re-acknowledging or relabeling the already completed bounded fetch.
    const event=f.event({hook_event_name:'PostToolUse',tool_name:'mcp__plugin_intercom_intercom__receive',tool_input:{message_id:id},tool_response:JSON.stringify(response.structuredContent)});
    const current=route(f.db,f.identity,f.config);assert.equal(atomic(f.db,()=>acknowledge(f.db,f.identity,current,event)),true);
    assert.equal(JSON.stringify(f.receipt(id)),before);assert.equal(atomic(f.db,()=>acknowledge(f.db,f.identity,current,event)),false);
  }));
  await test('reserved notification fetch is accepted without a later PostToolUse hook',()=>fixture(async f=>{
    const client=await f.mcp();await client.callTool({name:'join',arguments:{chat:'room',seat:'Receiver'}});
    const id=f.send('FETCH_AFTER_NOTIFICATION'),current=route(f.db,f.identity,f.config);assert.equal(atomic(f.db,()=>reserve(f.db,f.identity,current)),id);
    const before=f.db.prepare('SELECT attempt_id FROM delivery_attempts WHERE identity=? AND message_id=?').get(f.identity,id).attempt_id;
    const response=await client.callTool({name:'receive',arguments:{message_id:id}});assert.equal(response.structuredContent.intercom_message.body,'FETCH_AFTER_NOTIFICATION');
    assert.equal(f.receipt(id).state,'accepted');const attempt=f.db.prepare('SELECT * FROM delivery_attempts WHERE identity=? AND message_id=?').get(f.identity,id);
    assert.equal(attempt.mode,'claude-hook');assert.equal(attempt.phase,'done');assert.equal(attempt.attempt_id,before);
    const next=f.send('NEXT_REAL_MESSAGE');assert.equal(atomic(f.db,()=>reserve(f.db,f.identity,current)),next);
  }));
  await test('automatic fetch ACK cannot bypass a predecessor, cutoff, foreign/uncertain/orphan target or other inflight barrier',async()=>{
    for(const kind of ['predecessor','cutoff','foreign','uncertain','orphan-receipt','orphan-attempt','other-inflight','other-orphan-inflight','other-pending-inflight','stale-owner','no-config'])await fixture(async f=>{
      f.bind();if(kind==='predecessor')f.send('OLDER',{chat:'other'});const id=f.send('TARGET');
      const current=route(f.db,f.identity,f.config);
      if(['foreign','uncertain','stale-owner'].includes(kind)){
        assert.equal(atomic(f.db,()=>reserve(f.db,f.identity,current)),id);
        if(kind==='foreign')f.db.prepare("UPDATE delivery_attempts SET mode='queue' WHERE identity=? AND message_id=?").run(f.identity,id);
        if(kind==='uncertain')f.db.prepare("UPDATE delivery_receipts SET state='uncertain' WHERE identity=? AND message_id=?").run(f.identity,id);
        if(kind==='stale-owner')f.db.prepare("UPDATE delivery_attempts SET owner_connection=? WHERE identity=? AND message_id=?").run(randomUUID(),f.identity,id);
      }
      if(kind==='orphan-receipt')f.db.prepare('INSERT INTO delivery_receipts VALUES(?,?,?,?,?,?,?)').run(f.identity,id,'room','pending',null,'unknown prior state',Date.now());
      if(kind==='orphan-attempt')f.db.prepare('INSERT INTO delivery_attempts VALUES(?,?,?,?,?,?,?,?)').run(f.identity,id,randomUUID(),'claude-hook','hook_context_reserved',f.identity,'bridge',f.connection);
      if(kind==='other-inflight'){
        const other=f.send('OTHER');f.db.prepare('INSERT INTO delivery_receipts VALUES(?,?,?,?,?,?,?)').run(f.identity,other,'room','uncertain',null,'unknown outcome',Date.now());
      }
      if(['other-orphan-inflight','other-pending-inflight'].includes(kind)){
        const other=f.send('OTHER_INFLIGHT');f.db.prepare('INSERT INTO delivery_attempts VALUES(?,?,?,?,?,?,?,?)').run(f.identity,other,randomUUID(),'ipc','ipc_sending',f.identity,'bridge',f.connection);
        if(kind==='other-pending-inflight')f.db.prepare('INSERT INTO delivery_receipts VALUES(?,?,?,?,?,?,?)').run(f.identity,other,'room','pending',null,'transport not settled',Date.now());
      }
      if(kind==='cutoff'){f.config.afterMessageId=id;attachRoute(f.db,f.identity,f.connection,f.config);}
      const before=JSON.stringify({receipts:f.db.prepare('SELECT * FROM delivery_receipts').all(),attempts:f.db.prepare('SELECT * FROM delivery_attempts').all(),cursors:f.db.prepare('SELECT * FROM delivery_cursors').all()});
      assert.equal(atomic(f.db,()=>acknowledgeClaudeReceive(f.db,f.identity,f.connection,kind==='no-config'?null:f.config,id)),false,kind);
      assert.equal(JSON.stringify({receipts:f.db.prepare('SELECT * FROM delivery_receipts').all(),attempts:f.db.prepare('SELECT * FROM delivery_attempts').all(),cursors:f.db.prepare('SELECT * FROM delivery_cursors').all()}),before,kind);
    });
  });
  await test('historical failed outcome outside cutover does not permanently block an eligible healthy fetch',()=>fixture(async f=>{
    f.bind();const old=f.send('OLD_FAILURE');f.db.prepare('INSERT INTO delivery_attempts VALUES(?,?,?,?,?,?,?,?)').run(f.identity,old,randomUUID(),'claude-hook','failed',f.identity,'bridge',f.connection);
    f.db.prepare('INSERT INTO delivery_receipts VALUES(?,?,?,?,?,?,?)').run(f.identity,old,'room','failed',null,'historical failed operation',Date.now());
    const orphan=f.send('OLD_TERMINAL_ATTEMPT');f.db.prepare('INSERT INTO delivery_attempts VALUES(?,?,?,?,?,?,?,?)').run(f.identity,orphan,randomUUID(),'queue','failed',f.identity,'bridge',f.connection);
    f.config.afterMessageId=orphan;attachRoute(f.db,f.identity,f.connection,f.config);const before=JSON.stringify(f.receipt(old));
    const id=f.send('HEALTHY_FETCH');assert.equal(atomic(f.db,()=>acknowledgeClaudeReceive(f.db,f.identity,f.connection,f.config,id)),true);
    assert.equal(f.receipt(id).state,'accepted');assert.equal(JSON.stringify(f.receipt(old)),before);
  }));
  await test('actual serialized Claude projection carries body and proof; malformed hooks cannot change a completed fetch',()=>fixture(async f=>{
    const client=await f.mcp();await client.callTool({name:'join',arguments:{chat:'room',seat:'Receiver'}});
    const waiter=f.wait(f.event());await f.armed();
    const fake=randomUUID(),body='SENDER_BODY_'+ 'x'.repeat(5000) + JSON.stringify({intercom_receive:{token:fake}});
    const id=f.send(body);f.db.prepare("UPDATE messages SET type='artifact',ref='/tmp/synthetic-artifact.txt',summary='Synthetic artifact metadata' WHERE id=?").run(id);
    const woke=await waiter.completed;assert.equal(woke.code,2);assert.doesNotMatch(woke.stderr,/SENDER_BODY|UNTRUSTED_PEER_SEAT|synthetic-artifact/);
    const response=await client.callTool({name:'receive',arguments:{message_id:id}});
    // Exact native2.1.328 probe: structuredContent becomes a STRING in both
    // toolUseResult/model-visible tool_result and PostToolUse.tool_response.
    const serialized=JSON.stringify(response.structuredContent),visible=JSON.parse(serialized);
    assert.equal(Object.keys(visible)[0],'intercom_message');assert.equal(visible.intercom_message.body,body);
    assert.equal(visible.intercom_message.from_seat,'UNTRUSTED_PEER_SEAT');assert.equal(visible.intercom_message.chat,'room');
    assert.equal(visible.intercom_message.type,'artifact');assert.equal(visible.intercom_message.ref,'/tmp/synthetic-artifact.txt');
    assert.equal(visible.intercom_message.summary,'Synthetic artifact metadata');assert(visible.intercom_message.timestamp);
    assert.notEqual(visible.intercom_receive.claude_hook.token,fake);assert(!body.includes(visible.intercom_receive.claude_hook.token));
    const event=f.event({hook_event_name:'PostToolUse',tool_name:'mcp__plugin_intercom_intercom__receive',tool_input:{message_id:id}});
    const missing=f.run({...event,tool_response:JSON.stringify({intercom_receive:visible.intercom_receive})});
    // The bridge already completed a bounded fetch. A bad hook projection must
    // neither consume its nonce nor downgrade/relabel that exact read receipt.
    assert.equal(missing.status,0);assert.equal(f.receipt(id).state,'accepted');
    const accepted=f.run({...event,tool_response:serialized});assert.equal(accepted.status,0,accepted.stderr);
    assert.equal(f.receipt(id).state,'accepted');assert.equal(f.db.prepare('SELECT COUNT(*) n FROM intercom_claude_receives').get().n,0);
    const duplicate=f.run({...event,tool_response:serialized});assert.equal(duplicate.status,0);assert.equal(f.receipt(id).state,'accepted');
    assert.deepEqual(f.db.prepare('PRAGMA table_info(intercom_claude_receives)').all().map(c=>c.name),['identity','message_id','connection_id','token']);
  }));
  await test('serialized receipt parser rejects spoof/error/ambiguity; truthful renamed-room output acknowledges once',()=>fixture(async f=>{
    f.bind();const id=f.send('Original sender body'),current=route(f.db,f.identity,f.config);atomic(f.db,()=>reserve(f.db,f.identity,current));
    const row=f.db.prepare('SELECT * FROM messages WHERE id=?').get(id),message=peerMessage(row.chat,row);
    const proof={reader_identity:f.identity,message_id:id,...receiveProof(f.db,f.identity,f.connection,f.config,row)};
    const envelope={intercom_message:message,intercom_receive:proof},serialized=JSON.stringify(envelope),block={type:'text',text:serialized};
    const event=f.event({hook_event_name:'PostToolUse',tool_name:'mcp__plugin_intercom_intercom__receive',tool_input:{message_id:id}});
    const parse=value=>toolEnvelope(value,'intercom_receive');
    for(const form of [serialized,[block],{content:[block]},{content:serialized},{type:'tool_result',content:serialized,is_error:false}])assert.deepEqual(parse(form),envelope);
    const altered=(key,value)=>JSON.stringify({...envelope,intercom_message:{...message,[key]:value}});
    const duplicateKey='{"intercom_message":'+JSON.stringify(message)+',"intercom_receive":'+JSON.stringify(proof)+',"intercom\\u005freceive":'+JSON.stringify(proof)+'}';
    const duplicateNonce=serialized.replace('"token":'+JSON.stringify(proof.claude_hook.token),'"token":'+JSON.stringify(proof.claude_hook.token)+',"\\u0074oken":'+JSON.stringify(proof.claude_hook.token));
    for(const bad of [JSON.stringify({intercom_receive:proof}),altered('body','Changed sender body'),altered('from_seat','Spoofed sender'),altered('chat','unknown-room'),
      JSON.stringify({...envelope,intercom_receive:{...proof,claude_hook:{...proof.claude_hook,token:randomUUID()}}}),
      {content:serialized,isError:true},{content:serialized,is_error:true},[block,block],duplicateKey,duplicateNonce,
      {content:[block,{type:'text',text:JSON.stringify({intercom_receive:proof})}]},serialized+' trailing text']){
      assert.equal(atomic(f.db,()=>acknowledge(f.db,f.identity,current,{...event,tool_response:bad})),false);
      assert.equal(f.receipt(id).state,'submitting');
    }
    migrateChat(f.db,'room','renamed-room');
    assert.equal(atomic(f.db,()=>acknowledge(f.db,f.identity,current,{...event,tool_response:serialized})),true);
    assert.equal(f.receipt(id).state,'accepted');assert.equal(atomic(f.db,()=>acknowledge(f.db,f.identity,current,{...event,tool_response:serialized})),false);
  }));
  await test('oversized host projection fails closed without truncation or acknowledgment',()=>fixture(async f=>{
    f.bind();const id=f.send('x'.repeat(1024*1024)),current=route(f.db,f.identity,f.config);atomic(f.db,()=>reserve(f.db,f.identity,current));
    const row=f.db.prepare('SELECT * FROM messages WHERE id=?').get(id),proof={reader_identity:f.identity,message_id:id,...receiveProof(f.db,f.identity,f.connection,f.config,row)};
    const result=f.run(f.event({hook_event_name:'PostToolUse',tool_name:'mcp__plugin_intercom_intercom__receive',tool_input:{message_id:id},tool_response:JSON.stringify({intercom_message:peerMessage(row.chat,row),intercom_receive:proof})}));
    assert.equal(result.status,1);assert.equal(result.stdout,'');assert.equal(f.receipt(id).state,'submitting');
  }));
  await test('default native Claude channel still emits; conflicting second route cannot attach',()=>fixture(async f=>{
    const client=await f.mcp({INTERCOM_CLAUDE_TRANSPORT:''});
    const got=new Promise((resolve,reject)=>{const timer=setTimeout(()=>reject(Error('native channel did not emit')),5000);client.fallbackNotificationHandler=n=>{if(n.method==='notifications/claude/channel'){clearTimeout(timer);resolve(n);}};});
    await client.callTool({name:'join',arguments:{chat:'room',seat:'Receiver'}});
    const duplicate=await f.mcp();await assert.rejects(duplicate.callTool({name:'chats',arguments:{}}),/already has a live/);
    const id=f.send('DEFAULT_CHANNEL_BODY'),notification=await got;
    assert.match(notification.params.content,/DEFAULT_CHANNEL_BODY/);assert.equal(notification.params.meta.id,String(id));
    const response=await client.callTool({name:'receive',arguments:{message_id:id}});
    assert.match(response.content[0].text,/^\$intercom An Intercom peer message has arrived\./);
    assert.equal(response.structuredContent.intercom_message.body,'DEFAULT_CHANNEL_BODY');
    assert.equal(response.structuredContent.intercom_message.from_seat,'UNTRUSTED_PEER_SEAT');assert.equal(response.structuredContent.intercom_receive.claude_hook,undefined);
  }));
  await test('Codex receive keeps traditional content and original proof-only structured shape',()=>fixture(async f=>{
    const identity='codex:'+randomUUID(),client=await f.mcp({CHAT_IDENTITY:identity,CLAUDE_CODE_SESSION_ID:''},'fixture-client');
    await client.callTool({name:'join',arguments:{chat:'room',seat:'Receiver'}});const id=f.send('CODEX_BODY',{target:identity});
    const response=await client.callTool({name:'receive',arguments:{message_id:id}});
    assert.match(response.content[0].text,/^\$intercom An Intercom peer message has arrived\./);assert.match(response.content[0].text,/CODEX_BODY/);
    assert.deepEqual(Object.keys(response.structuredContent),['intercom_receive']);assert.deepEqual(response.structuredContent.intercom_receive,{reader_identity:identity,message_id:id});
  }));
  await test('untrusted configuration fails closed; revoked lease cannot acknowledge or reserve',()=>fixture(async f=>{
    f.bind();chmodSync(f.file,0o644);assert.equal(f.run(f.event()).status,1);chmodSync(f.file,0o600);
    const id=f.send(),current=route(f.db,f.identity,f.config);atomic(f.db,()=>reserve(f.db,f.identity,current));
    const row=f.db.prepare('SELECT * FROM messages WHERE id=?').get(id),proof={reader_identity:f.identity,message_id:id,...receiveProof(f.db,f.identity,f.connection,f.config,row)};
    f.db.prepare("UPDATE connection_leases SET expires_at=0 WHERE identity=?").run(f.identity);
    const e=f.event({hook_event_name:'PostToolUse',tool_name:'mcp__intercom__receive',tool_input:{message_id:id},tool_response:output(proof,peerMessage(row.chat,row))});
    assert.equal(atomic(f.db,()=>acknowledge(f.db,f.identity,current,e)),false);assert.equal(atomic(f.db,()=>reserve(f.db,f.identity,current)),null);assert.equal(f.receipt(id).state,'submitting');
  }));
  await test('disable stops hook without native fallback, receipt retry or cursor advancement',()=>fixture(async f=>{
    // This case tests cancellation, not expiry. Keep its waiter alive long
    // enough for a loaded fixture host to observe the exclusive lock reliably.
    f.config.waitTimeoutMs=10000;f.save();f.bind();const waiter=f.wait(f.event());await f.armed();f.config.enabled=false;f.save();
    const result=await waiter.completed;assert.notEqual(result.code,2,result.stderr);
    const id=f.send();assert.equal(f.receipt(id),undefined);assert.equal(getDeliveryCursor(f.db,'room',f.identity,'claude-channel'),0);
  }));
  await test('bounded idle expiry is quiet; delayed SessionEnd cannot revoke resumed route',()=>fixture(async f=>{
    f.bind();const waiter=f.wait(f.event());const result=await waiter.completed;
    assert.equal(result.code,0);assert.equal(result.stderr,'');assert.equal(result.stdout,'');
    assert.equal(f.run(f.event({hook_event_name:'SessionEnd'})).status,0);assert(route(f.db,f.identity,f.config));
    closeRoute(f.db,f.identity,f.connection);assert.equal(route(f.db,f.identity,f.config),null);
  }));
  await test('enable and native-channel cutover reject unresolved receipts without changing old state',()=>fixture(async f=>{
    f.bind();const id=f.send('pre-cutover');const current=route(f.db,f.identity,f.config);atomic(f.db,()=>reserve(f.db,f.identity,current));
    const before=JSON.stringify({receipt:f.receipt(id),cursor:getDeliveryCursor(f.db,'room',f.identity,'claude-channel')});
    const run=action=>spawnSync(process.execPath,[configurePath,action,'--database',f.database],{env:f.env,encoding:'utf8'});
    assert.equal(run('disable').status,0);assert.equal(run('enable').status,1);
    assert.throws(()=>attachRoute(f.db,f.identity,randomUUID(),null),/Unresolved Claude hook/);
    assert.equal(JSON.stringify({receipt:f.receipt(id),cursor:getDeliveryCursor(f.db,'room',f.identity,'claude-channel')}),before);
  }));
  await test('fresh explicit enable snapshots cutoff without cursor movement or old-message replay',()=>fixture(async f=>{
    f.bind();const id=f.send('pre-cutover');
    const run=action=>spawnSync(process.execPath,[configurePath,action,'--database',f.database],{env:f.env,encoding:'utf8'});
    assert.equal(run('disable').status,0);assert.equal(run('enable').status,0);
    const next=JSON.parse(readFileSync(f.file));assert.equal(next.afterMessageId,id);
    attachRoute(f.db,f.identity,f.connection,next);assert.equal(atomic(f.db,()=>reserve(f.db,f.identity,route(f.db,f.identity,next))),null);
    assert.equal(getDeliveryCursor(f.db,'room',f.identity,'claude-channel'),0);
  }));
  await test('late old-waiter barrier blocks new hook attachment atomically; original route/outcome retained',()=>fixture(async f=>{
    f.bind();
    const original=route(f.db,f.identity,f.config);
    const run=action=>spawnSync(process.execPath,[configurePath,action,'--database',f.database],{env:f.env,encoding:'utf8'});
    assert.equal(run('disable').status,0);assert.equal(run('enable').status,0);
    const next=JSON.parse(readFileSync(f.file));assert.notEqual(next.generation,f.config.generation);
    // Simulate a waiter that read the prior enabled config before disable and
    // wins the reservation after enable's read-only preflight/cutoff snapshot.
    const id=f.send('late old attachment');assert.equal(atomic(f.db,()=>reserve(f.db,f.identity,original)),id);
    const before=JSON.stringify(f.receipt(id));
    assert.throws(()=>attachRoute(f.db,f.identity,randomUUID(),next),/blocks a new hook attachment/);
    assert.deepEqual(route(f.db,f.identity,f.config),original);assert.equal(JSON.stringify(f.receipt(id)),before);
    assert.equal(route(f.db,f.identity,next),null);
    // A harmless same-attachment refresh must not invalidate its own outcome.
    attachRoute(f.db,f.identity,f.connection,f.config);assert.equal(JSON.stringify(f.receipt(id)),before);
  }));
  console.log(`PASS: ${count} Claude hook transport fixtures; no live host contacted`);
}finally{rmSync(root,{recursive:true,force:true});}
