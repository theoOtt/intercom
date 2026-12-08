// Actual stdio MCP receive transactions against private fixture databases.
import assert from 'node:assert/strict';
import {Client} from '@modelcontextprotocol/sdk/client/index.js';
import {StdioClientTransport} from '@modelcontextprotocol/sdk/client/stdio.js';
import {mkdtempSync, mkdirSync, writeFileSync, rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {randomUUID} from 'node:crypto';
import {spawnSync} from 'node:child_process';
import {openDb, getDeliveryCursor} from './chat-db.mjs';
import {atomic} from './session-store.mjs';
import {busySchema, reserveBusyRow} from '../codex/delivery-core.mjs';
const root = mkdtempSync(join(tmpdir(), 'intercom-codex-receive-'));
const bridge = process.env.INTERCOM_BRIDGE_PATH || new URL('./bridge.mjs', import.meta.url).pathname;
const hook = process.env.INTERCOM_CODEX_RECEIVE_HOOK_PATH || new URL('../codex/busy-receive.mjs', import.meta.url).pathname;
let tests = 0;
async function test(name, fn) {
  const home = mkdtempSync(join(root, 'case-')), database = join(home, 'chat.db');
  const db = openDb(database), ids = [randomUUID(), randomUUID(), randomUUID()], clients = [];
  const identity = 'codex:' + ids[0], oldTurn = randomUUID(), currentTurn = randomUUID();
  const generation = randomUUID(), configFile = join(home, 'delivery.json'), registry = join(home, 'registry.json');
  mkdirSync(join(home, 'waiters'), {mode: 0o700});
  writeFileSync(registry, JSON.stringify({[ids[0]]: {source: 'executor-tool-metadata', registeredAt: Date.now()}}), {mode: 0o600});
  const config = {version:1,enabled:true,mode:'enrolled-desktop',busyHooks:true,database,registry,
    stateDir:join(home,'waiters'),generation,afterMessageId:0};
  writeFileSync(configFile, JSON.stringify(config), {mode:0o600});
  const env = {PATH:process.env.PATH,HOME:home,CHAT_DB:database,CHAT_AUTOJOIN_PROJECT:'0',
    CHAT_DESKTOP_RELAY:'0',INTERCOM_DELIVERY_CONFIG:configFile};
  const meta = id => ({'x-codex-turn-metadata':JSON.stringify({thread_id:id,turn_id:currentTurn})});
  async function session(index) {
    const client = new Client({name:'codex-mcp-receive-fixture',version:'1'});
    const transport = new StdioClientTransport({command:process.execPath,args:[bridge],env,stderr:'pipe'});
    transport.stderr.on('data', () => {}); await client.connect(transport); clients.push(client);
    return (name, args={}, metadata=meta(ids[index])) => client.callTool({name,arguments:args,_meta:metadata});
  }
  const receiver = await session(0), sender = await session(1), other = await session(2);
  for (const room of ['one','two']) {
    await receiver('join',{chat:room,seat:'Receiver'}); await sender('join',{chat:room,seat:'Sender'});
    await other('join',{chat:room,seat:'Other'});
  }
  busySchema(db);
  function marker(turn=oldTurn) {
    db.prepare(`INSERT INTO intercom_busy_turns VALUES(?,?,?,?,?,?) ON CONFLICT(identity)
      DO UPDATE SET turn_id=excluded.turn_id,lease_until=excluded.lease_until`)
      .run(identity,turn,Date.now(),Date.now(),generation,Date.now()+7200000);
  }
  const send = async (room='one') => (await sender('send',{chat:room,to:'Receiver',body:'REAL_FETCH_'+randomUUID()})).structuredContent.message_id;
  const reserve = id => {marker(); assert.equal(atomic(db,()=>reserveBusyRow(db,identity,oldTurn,{generation,afterMessageId:0})),id);};
  const receipt = id => db.prepare('SELECT * FROM delivery_receipts WHERE identity=? AND message_id=?').get(identity,id);
  const attempt = id => db.prepare('SELECT * FROM delivery_attempts WHERE identity=? AND message_id=?').get(identity,id);
  const cursor = room => getDeliveryCursor(db,room,identity,'codex-app-server');
  const snapshot = id => JSON.stringify({receipt:receipt(id),attempt:attempt(id),cursors:db.prepare("SELECT * FROM delivery_cursors WHERE identity=? AND consumer='codex-app-server' ORDER BY chat").all(identity)});
  const post = (id,result) => {
    const r=spawnSync(process.execPath,[hook],{env,input:JSON.stringify({hook_event_name:'PostToolUse',
      session_id:ids[0],turn_id:currentTurn,tool_name:'mcp__intercom__receive',tool_input:{message_id:id},tool_response:result}),encoding:'utf8'});
    assert.equal(r.status,0,r.stderr); return r.stdout;
  };
  const configure = edits => writeFileSync(configFile,JSON.stringify({...config,...edits}),{mode:0o600});
  try { await fn({db,ids,identity,oldTurn,currentTurn,meta,receiver,sender,other,send,reserve,marker,receipt,attempt,cursor,snapshot,post,configure});
    tests++; console.log('PASS:',name);
  } finally { await Promise.all(clients.map(client=>client.close())); db.close(); rmSync(home,{recursive:true,force:true}); }
}
try {
  for (const phantom of [false,true]) await test(`later-turn real receive ACK with ${phantom?'phantom old':'no'} marker and no Stop tombstone`, async f => {
    const id=await f.send(); f.reserve(id);
    if(!phantom)f.db.prepare('DELETE FROM intercom_busy_turns').run();
    const owner=f.attempt(id).owner_connection, before=f.snapshot(id);
    await f.receiver('history',{chat:'one'}); assert.equal(f.snapshot(id),before,'history must not acknowledge');
    const result=await f.receiver('receive',{message_id:id});
    assert.equal(result.structuredContent.intercom_receive.reader_identity,f.identity);
    assert.equal(result.structuredContent.intercom_receive.message_id,id); assert.match(result.content[0].text,/REAL_FETCH_/);
    assert.equal(f.receipt(id).state,'accepted'); assert.match(f.receipt(id).detail,/fetch completed; model reading not independently confirmed/);
    assert.equal(f.attempt(id).phase,'done'); assert.equal(f.attempt(id).owner_connection,owner);
    assert.equal(f.cursor('one'),id); assert.equal(f.cursor('two'),0);
    const accepted=f.snapshot(id); await f.receiver('receive',{message_id:id}); assert.equal(f.snapshot(id),accepted,'repeat fetch must not rewrite/replay');
  });
  await test('earlier unaccepted row in another room blocks bridge and PostToolUse cursor jump', async f => {
    const first=await f.send('one'); f.reserve(first); const later=await f.send('two');
    const original=f.attempt(first);
    f.db.prepare('INSERT INTO delivery_attempts VALUES(?,?,?,?,?,?,?,?)').run(f.identity,later,randomUUID(),'hook','hook_context_reserved',f.identity,'hook',f.currentTurn);
    f.db.prepare('INSERT INTO delivery_receipts VALUES(?,?,?,?,?,?,?)').run(f.identity,later,'two','submitting',null,'fixture',1);
    f.marker(f.currentTurn); const before=f.snapshot(later);
    const result=await f.receiver('receive',{message_id:later}); f.post(later,result);
    assert.equal(f.snapshot(later),before); assert.equal(f.receipt(first).state,'submitting'); assert.deepEqual(f.attempt(first),original);
    await f.receiver('receive',{message_id:first}); await f.receiver('receive',{message_id:later});
    assert.equal(f.cursor('one'),first); assert.equal(f.cursor('two'),later);
  });
  await test('an accepted older row with a lagging other-room cursor does not block exact fetch', async f => {
    const old=await f.send('one'); f.reserve(old); await f.receiver('receive',{message_id:old});
    const id=await f.send('two'); f.reserve(id);
    f.db.prepare("UPDATE delivery_cursors SET last_read_id=0 WHERE identity=? AND chat='one' AND consumer='codex-app-server'").run(f.identity);
    const preserved=f.receipt(old); await f.receiver('receive',{message_id:id});
    assert.equal(f.receipt(id).state,'accepted'); assert.deepEqual(f.receipt(old),preserved); assert.equal(f.cursor('one'),0); assert.equal(f.cursor('two'),id);
  });
  await test('enrolled exact fetch before watcher reservation prevents a stale later hook receipt', async f => {
    const id=await f.send(); assert.equal(f.receipt(id),undefined); assert.equal(f.attempt(id),undefined);
    await f.receiver('receive',{message_id:id}); assert.equal(f.receipt(id).state,'accepted');
    assert.equal(f.attempt(id).mode,'fetch'); assert.equal(f.attempt(id).phase,'done'); assert.equal(f.cursor('one'),id);
    assert.match(f.receipt(id).detail,/before notification reservation/);
    const completed=f.snapshot(id); f.marker();
    assert.equal(atomic(f.db,()=>reserveBusyRow(f.db,f.identity,f.oldTurn,{generation:f.db.prepare('SELECT generation FROM intercom_busy_turns').get().generation,afterMessageId:0})),null);
    assert.equal(f.snapshot(id),completed);
  });
  for(const [name,edits] of [['disabled',{enabled:false}],['hooks disabled',{busyHooks:false}],['pre-cutover',{afterMessageId:999}]])
    await test(name+' pristine exact fetch remains manual', async f => {
      const id=await f.send(); f.configure(edits); const before=f.snapshot(id);
      await f.receiver('receive',{message_id:id}); assert.equal(f.snapshot(id),before); assert.equal(f.cursor('one'),0);
    });
  await test('unenrolled live reader cannot turn a pristine broadcast fetch into automatic completion', async f => {
    const id=(await f.sender('send',{chat:'one',body:'UNENROLLED_BROADCAST'})).structuredContent.message_id;
    const before=f.db.prepare('SELECT * FROM delivery_receipts').all();
    await f.other('receive',{message_id:id}); assert.deepEqual(f.db.prepare('SELECT * FROM delivery_receipts').all(),before);
    assert.equal(f.db.prepare('SELECT count(*) n FROM delivery_attempts').get().n,0);
  });
  await test('earlier in-flight transport blocks a later pristine fetch from completing', async f => {
    const first=await f.send('one'); f.reserve(first); f.db.prepare("UPDATE delivery_attempts SET mode='ipc',phase='ipc_sending'").run();
    const later=await f.send('two'), before=f.snapshot(first); await f.receiver('receive',{message_id:later});
    assert.equal(f.snapshot(first),before); assert.equal(f.receipt(later),undefined); assert.equal(f.attempt(later),undefined);
  });
  for(const barrier of ['later in-flight','behind-cursor uncertain','orphan attempt'])
    await test(barrier+' blocks pristine completion without changing the competing transport', async f => {
      const id=await f.send('one'), competing=await f.send('two');
      f.db.prepare('INSERT INTO delivery_attempts VALUES(?,?,?,?,?,?,?,?)').run(f.identity,competing,randomUUID(),'ipc','ipc_sending',f.identity,'relay',randomUUID());
      if(barrier!=='orphan attempt')f.db.prepare('INSERT INTO delivery_receipts VALUES(?,?,?,?,?,?,?)').run(f.identity,competing,'two',barrier==='behind-cursor uncertain'?'uncertain':'submitting',null,'fixture',1);
      if(barrier==='behind-cursor uncertain')f.db.prepare("UPDATE delivery_cursors SET last_read_id=? WHERE identity=? AND chat='two' AND consumer='codex-app-server'").run(competing,f.identity);
      const before=f.snapshot(competing); await f.receiver('receive',{message_id:id});
      assert.equal(f.snapshot(competing),before); assert.equal(f.receipt(id),undefined); assert.equal(f.attempt(id),undefined);
    });
  for(const [label,change] of [
    ...['native','ipc','queue','claude-hook'].map(mode=>[mode+' mode',f=>f.db.prepare('UPDATE delivery_attempts SET mode=?').run(mode)]),
    ['uncertain outcome',f=>f.db.exec("UPDATE delivery_receipts SET state='uncertain'")],
    ['wrong hook phase',f=>f.db.exec("UPDATE delivery_attempts SET phase='failed'")],
    ['wrong owner identity',f=>f.db.prepare('UPDATE delivery_attempts SET owner_identity=?').run('codex:'+f.ids[2])],
    ['wrong owner role',f=>f.db.exec("UPDATE delivery_attempts SET owner_role='bridge'")],
  ]) await test(label+' stays unchanged by a successful visible fetch', async f => {
    const id=await f.send(); f.reserve(id); change(f); const before=f.snapshot(id);
    const result=await f.receiver('receive',{message_id:id}); assert.match(result.content[0].text,/REAL_FETCH_/); assert.equal(f.snapshot(id),before);
  });
  await test('wrong reader/task and invalid exact IDs fail without receipt or cursor changes', async f => {
    const id=await f.send(); f.reserve(id); const before=f.snapshot(id);
    await assert.rejects(f.other('receive',{message_id:id}),/not visible/);
    await assert.rejects(f.receiver('receive',{message_id:id},f.meta(f.ids[2])),/different task/);
    await assert.rejects(f.receiver('receive',{message_id:id+.5}),/positive safe integer/);
    await assert.rejects(f.receiver('receive',{message_id:id+999}),/not visible/);
    assert.equal(f.snapshot(id),before);
  });
  for(const reserved of [false,true]) await test(`failed cursor write rolls back ${reserved?'reserved':'pristine'} ACK and attempt; exact retry completes transaction`, async f => {
    const id=await f.send(); if(reserved)f.reserve(id); const before=f.snapshot(id);
    f.db.exec("CREATE TRIGGER fail_fetch_cursor BEFORE UPDATE ON delivery_cursors BEGIN SELECT RAISE(ABORT,'fixture cursor write failure'); END");
    await assert.rejects(f.receiver('receive',{message_id:id}),/fixture cursor write failure/); assert.equal(f.snapshot(id),before);
    f.db.exec('DROP TRIGGER fail_fetch_cursor'); await f.receiver('receive',{message_id:id}); assert.equal(f.receipt(id).state,'accepted'); assert.equal(f.attempt(id).phase,'done'); assert.equal(f.cursor('one'),id);
  });
  await test('bridge ACK preserves hook next-message scheduling and duplicate safe-point fences', async f => {
    const id=await f.send(); f.reserve(id); f.marker(f.currentTurn);
    const next=await f.send('two'), result=await f.receiver('receive',{message_id:id});
    const output=f.post(id,result); assert(output.includes('message_id='+next)); assert.equal(f.receipt(next).state,'submitting');
    const pending=f.snapshot(next), accepted=f.receipt(id); assert.equal(f.post(id,result),''); assert.equal(f.snapshot(next),pending); assert.deepEqual(f.receipt(id),accepted);
  });
  console.log(`${tests} actual Codex MCP receive transaction regressions passed`);
} finally {rmSync(root,{recursive:true,force:true});}
