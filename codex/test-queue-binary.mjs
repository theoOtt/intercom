// Exact bundled binary, private HOME/store and loopback-only inference fixture.
// Queue receipt, explicit native idle dispatch and Desktop UI auto-dispatch are
// different claims. This fixture verifies the first two; it never opens Desktop.
import assert from 'node:assert/strict';
import {mkdtempSync,mkdirSync,writeFileSync,readFileSync,statSync,symlinkSync,chmodSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {randomUUID,createHash} from 'node:crypto';
import {spawn} from 'node:child_process';
import {once} from 'node:events';
import {createServer} from 'node:http';
import {pathToFileURL} from 'node:url';
import {deliverQueueMessage} from '../scripts/queue-writer.mjs';
const binary='/Applications/ChatGPT.app/Contents/Resources/codex-cli/CodexCLI.app/Contents/MacOS/codex';
const root=mkdtempSync(join(tmpdir(),'intercom-queue-binary-'));
for(const name of ['home','codex','tmp'])mkdirSync(join(root,name),{mode:0o700});
const env={HOME:join(root,'home'),CODEX_HOME:join(root,'codex'),TMPDIR:join(root,'tmp'),
  PATH:'/usr/bin:/bin:/usr/sbin:/sbin',LANG:'en_US.UTF-8'};
const configFile=join(root,'delivery.json');process.env.INTERCOM_DELIVERY_CONFIG=configFile;
const {isSafeQueueExecutable,desktopQueueStatus}=await import('./desktop-queue.mjs');
const prompt='ISOLATED_NATIVE_IDLE_QUEUE_'+randomUUID(),requests=[],events=[];let stderr='',sequence=0;
const pending=new Map();let child;
const model=createServer(async(req,res)=>{
  let raw='';for await(const part of req)raw+=part;
  if(req.method!=='POST'){res.writeHead(200,{'Content-Type':'application/json'});res.end('{"data":[]}');return;}
  const body=JSON.parse(raw);requests.push({path:req.url,body});
  const responseId='resp-queue-fixture-'+requests.length;
  const output={type:'message',id:'msg-queue-fixture-'+requests.length,role:'assistant',status:'completed',content:[{type:'output_text',text:'ISOLATED_QUEUE_DISPATCH_DONE',annotations:[]}]};
  const chunks=[{type:'response.created',response:{id:responseId}},{type:'response.output_item.done',item:output},{type:'response.completed',response:{id:responseId,status:'completed',output:[output],usage:{input_tokens:1,output_tokens:1,total_tokens:2}}}];
  res.writeHead(200,{'Content-Type':'text/event-stream'});res.end(chunks.map(v=>'event: '+v.type+'\ndata: '+JSON.stringify(v)+'\n\n').join(''));
});
function call(method,params={}){
  const id=++sequence;return new Promise((resolve,reject)=>{
    const timer=setTimeout(()=>{pending.delete(id);reject(Error('fixture RPC timeout: '+method));},15000);
    pending.set(id,{resolve,reject,timer});child.stdin.write(JSON.stringify({id,method,params})+'\n');
  });
}
function notify(method){child.stdin.write(JSON.stringify({method})+'\n');}
try{
  const stat=statSync(binary);assert(isSafeQueueExecutable(stat));
  for(const uid of [0,502])assert(isSafeQueueExecutable({isFile:()=>true,uid,mode:0o100755},502));
  for(const changed of [{uid:503},{mode:0o100775},{mode:0o100757},{mode:0o100644},{isFile:()=>false}])
    assert.equal(isSafeQueueExecutable({isFile:()=>true,uid:0,mode:0o100755,...changed},502),false);
  console.log('PASS secure root/current-user executable ownership; unrelated/writable/nonexecutables rejected');
  const thread=randomUUID(),registry=join(root,'registry.json');
  writeFileSync(registry,JSON.stringify({[thread]:{source:'executor-tool-metadata',registeredAt:Date.now()}}),{mode:0o600});
  writeFileSync(configFile,JSON.stringify({version:1,enabled:true,mode:'enrolled-desktop',idleQueue:true,database:join(root,'chat.db'),registry,generation:randomUUID(),afterMessageId:0}),{mode:0o600});
  assert.equal(desktopQueueStatus(thread).state,'enrolled_queue_configured','bundled binary must pass signature and protocol checks');
  console.log('PASS production gate accepts official signed executable and compatible queue protocol');
  // Private negative-control module copies exercise the production verification,
  // without modifying the installed executable or accepting arbitrary binaries.
  const original=readFileSync(new URL('./desktop-queue.mjs',import.meta.url),'utf8')
    .replace("from './delivery-core.mjs'",'from '+JSON.stringify(new URL('./delivery-core.mjs',import.meta.url).href))
    .replace("from '../scripts/queue-writer.mjs'",'from '+JSON.stringify(new URL('../scripts/queue-writer.mjs',import.meta.url).href));
  const symlink=join(root,'linked-codex');symlinkSync(binary,symlink);
  const writable=join(root,'writable-codex');writeFileSync(writable,'fixture only');chmodSync(writable,0o777);
  for(const [name,source] of [
    ['wrong-signer',original.replace('2DC432GLL2','0000000000')],
    ['wrong-identifier',original.replace('identifier "codex"','identifier "wrong"')],
    ['incompatible',original.replace('thread/queue/add','thread/queue/unsupported')],
    ['wrong-response',original.replace('#/definitions/QueuedSubmission','#/definitions/UnknownShape')],
    ['symlink',original.replace(/const BINARY = '[^']+'/, 'const BINARY = '+JSON.stringify(symlink))],
    ['writable',original.replace(/const BINARY = '[^']+'/, 'const BINARY = '+JSON.stringify(writable))],
  ]){
    const file=join(root,name+'.mjs');writeFileSync(file,source);
    const variant=await import(pathToFileURL(file).href),status=variant.desktopQueueStatus(thread);
    assert.equal(status.state,'unavailable',name+' must fail closed');
    if (['wrong-signer','wrong-identifier'].includes(name)) assert.match(status.error,/signature/);
    if (['incompatible','wrong-response'].includes(name)) assert.match(status.error,/protocol/);
  }
  console.log('PASS actual trust gate rejects wrong signer/identifier, incompatible requests/responses, symlinks and writable files');
  await new Promise(resolve=>model.listen(0,'127.0.0.1',resolve));
  writeFileSync(join(env.CODEX_HOME,'config.toml'),`model="queue-fixture-model"\nmodel_provider="queue_fixture"\ncli_auth_credentials_store="file"\nmcp_oauth_credentials_store="file"\ncheck_for_update_on_startup=false\n[analytics]\nenabled=false\n[feedback]\nenabled=false\n[model_providers.queue_fixture]\nname="Isolated queue fixture"\nbase_url="http://127.0.0.1:${model.address().port}/v1"\nwire_api="responses"\nrequires_openai_auth=false\n`);
  child=spawn(binary,['app-server','--stdio'],{cwd:root,env,stdio:['pipe','pipe','pipe']});
  child.stderr.on('data',x=>stderr+=x);child.stdout.setEncoding('utf8');let buffer='';
  child.stdout.on('data',part=>{buffer+=part;let index;while((index=buffer.indexOf('\n'))>=0){const line=buffer.slice(0,index);buffer=buffer.slice(index+1);let v;try{v=JSON.parse(line)}catch{continue}events.push(v);const p=pending.get(v.id);if(p){clearTimeout(p.timer);pending.delete(v.id);v.error?p.reject(Error(JSON.stringify(v.error))):p.resolve(v.result);}}});
  await call('initialize',{clientInfo:{name:'intercom-isolated-queue-fixture',version:'1'},capabilities:{experimentalApi:true}});notify('initialized');
  const created=await call('thread/start',{model:'queue-fixture-model',modelProvider:'queue_fixture',cwd:root,approvalPolicy:'never',sandbox:'danger-full-access'});
  const id=created.thread.id;assert.equal(created.thread.status.type,'idle');
  assert((await call('thread/loaded/list')).data.includes(id));
  // A thread/start-only thread has no durable rollout yet. Public queue writers
  // require a persisted target, as ordinary existing Desktop chats already have.
  await call('turn/start',{threadId:id,input:[{type:'text',text:'ISOLATED_QUEUE_WARMUP'}]});
  const warmed=Date.now()+15000;
  while(!events.some(v=>v.method==='turn/completed')){assert(Date.now()<warmed,'loopback warmup did not finish');await new Promise(resolve=>setTimeout(resolve,25));}
  const beforeRequests=requests.length, beforeTurns=events.filter(v=>v.method==='turn/completed').length;
  const userId=randomUUID();let guards=0;
  const queued=await deliverQueueMessage({binary,cwd:root,threadId:id,prompt,clientUserMessageId:userId,env},()=>{guards++;return true});
  assert.equal(guards,1);assert.equal(queued.threadId,id);assert.equal(queued.queued,true);
  const listing=await call('thread/queue/list',{threadId:id});
  assert.equal(listing.data.length,1);assert.equal(listing.data[0].id,queued.queueId);assert.equal(listing.data[0].clientUserMessageId,userId);assert.equal(listing.data[0].input[0].text,prompt);
  assert.equal(requests.length,beforeRequests,'queue acceptance must not be counted as dispatch');
  console.log('PASS exact production public queue writer acceptance and durable queue/list identity/input without inference');
  const dispatched=await call('thread/queue/start',{threadId:id,queuedSubmissionId:queued.queueId});
  const deadline=Date.now()+15000;while(events.filter(v=>v.method==='turn/completed').length===beforeTurns){assert(Date.now()<deadline,'native idle queue dispatch did not finish');await new Promise(resolve=>setTimeout(resolve,25));}
  assert.equal(requests.length,beforeRequests+1);assert(JSON.stringify(requests.at(-1).body.input).includes(prompt));
  assert.equal((await call('thread/queue/list',{threadId:id})).data.length,0);
  const items=events.filter(v=>v.method==='item/completed').map(v=>v.params.item);
  assert(items.some(v=>v.type==='userMessage'&&JSON.stringify(v.content).includes(prompt)));
  assert(items.some(v=>v.type==='agentMessage'&&v.text==='ISOLATED_QUEUE_DISPATCH_DONE'));
  await assert.rejects(deliverQueueMessage({binary,cwd:root,threadId:id,prompt,env},()=>false),e=>e.intercomQueueNeverSpawned===true);
  assert.equal((await call('thread/queue/list',{threadId:id})).data.length,0);
  const summary={root,binary,binarySha256:createHash('sha256').update(readFileSync(binary)).digest('hex'),binaryOwner:stat.uid,binaryMode:(stat.mode&0o777).toString(8),threadId:id,queueAcceptance:queued,queueStartResponse:dispatched,warmupLoopbackRequests:beforeRequests,dispatchLoopbackRequests:requests.length-beforeRequests,nativeIdleDispatch:true,desktopUiAutomaticDispatch:'not tested',guardFalseNeverSpawned:true};
  writeFileSync(join(root,'summary.json'),JSON.stringify(summary,null,2));writeFileSync(join(root,'requests.json'),JSON.stringify(requests,null,2));
  console.log('PASS explicit native idle queue/start dispatch reaches only loopback model, consumes exact queued input and completes');console.log('EVIDENCE',root);
}catch(error){console.error(error);process.exitCode=1;console.error('EVIDENCE',root);}
finally{
  for(const p of pending.values())clearTimeout(p.timer);
  if(child){
    if(child.exitCode===null&&child.signalCode===null){const done=once(child,'exit');child.stdin.end();const timer=setTimeout(()=>child.kill('SIGTERM'),3000);await done;clearTimeout(timer);}
    writeFileSync(join(root,'cleanup.json'),JSON.stringify({exitCode:child.exitCode,signal:child.signalCode}));
  }
  model.close();writeFileSync(join(root,'events.json'),JSON.stringify(events,null,2));writeFileSync(join(root,'server.stderr'),stderr);
}
