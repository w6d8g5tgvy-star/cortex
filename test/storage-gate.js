// Run in a disposable export only: node test/storage-gate.js
// Exit 1 = gate failed. Exit 2 = unexpected test error. No sockets or service.
'use strict';
const fs=require('fs'), path=require('path'), cp=require('child_process'), assert=require('node:assert/strict');
const pf=require('../src/projectfiles'), sync=require('../src/projectfiles-sync');
const p='fixture', old=Buffer.from('existing'), data=Buffer.alloc(1024,71);
const put=(v,b=data,k='a',o={baseRevision:1})=>pf.put(v,p,k,b,o);
const get=(v,k='a',revision)=>pf.get(v,p,k,{revision}).content;
const sleep=ms=>Atomics.wait(new Int32Array(new SharedArrayBuffer(4)),0,0,ms);
const [mode,v,id]=process.argv.slice(2);
function attempt(fn){try{fn();return 'OK'}catch(e){return e.code||e.message}}
function fault(kind,phase,fn,n=1){
  const before={}, patch=(k,f)=>{before[k]=fs[k];fs[k]=f};
  let fd,hit=false;
  const match=f=>String(f).endsWith('.tmp') && String(f).includes('meta.json.')===(kind==='meta');
  const fail=()=>{throw Object.assign(Error('injected'),{code:'ENOSPC'})};
  patch('openSync',function(f,...a){const x=before.openSync(f,...a);if(match(f)&&!--n)fd=x;return x});
  patch('writeSync',function(x,b,...a){
    if(x===fd&&!hit&&['short','partial','exit'].includes(phase)){
      hit=true;const written=before.writeSync(x,b,0,b.length-1);
      if(phase==='exit')process.exit(42);
      if(phase==='partial')fail();
      return written;
    }
    return before.writeSync(x,b,...a);
  });
  patch('fsyncSync',x=>{if(x===fd&&!hit&&phase==='flush'){hit=true;fail()}return before.fsyncSync(x)});
  patch('renameSync',(f,t)=>{if(match(f)&&n===0&&!hit&&phase==='rename'){hit=true;fail()}return before.renameSync(f,t)});
  try{return fn()}finally{Object.assign(fs,before);assert(hit,'fault missed '+kind+phase)}
}
if(mode){
  assert(path.basename(v).startsWith('gate-')&&fs.existsSync(path.join(v,'fixture-only')));
  if(mode==='exit')fault(id,'exit',()=>put(v));
  else if(mode==='read') console.log(attempt(()=>assert.deepEqual(get(v),old)));
  else if(mode==='ack'){put(v);process.exit(43)}
  else {
    fs.writeFileSync(path.join(v,'ready'+id),'');
    for(let i=0;!fs.existsSync(path.join(v,'go'));i++){assert(i<1000);sleep(5)}
    pf.hooks.afterBlobs=()=>sleep(120);
    console.log(attempt(()=>put(v,Buffer.alloc(128,+id),mode==='race'?'a':id,
      {baseRevision:mode==='race'?1:0,limits:{quotaBytes:136}})));
  }
  return;
}
const roots=[];
function vault(seed=true){
  const d=fs.mkdtempSync(path.join(__dirname,'gate-'));roots.push(d);
  fs.writeFileSync(path.join(d,'fixture-only'),'');
  if(seed)put(d,old,'a',{baseRevision:0});
  return d;
}
const files=d=>fs.readdirSync(d,{recursive:true});
const temps=d=>files(d).filter(f=>f.endsWith('.tmp')).length;
let reds=0;
function check(test,ok,details){console.log(ok?'PASS':'FAIL',test,JSON.stringify(details));if(!ok)reds++}
function child(...args){return cp.spawnSync(process.execPath,[__filename,...args],{encoding:'utf8',timeout:10000})}
async function main(){
  for(const kind of ['blob','meta']){
    for(const phase of ['partial','flush','rename','short']){
      const d=vault(), result=fault(kind,phase,()=>attempt(()=>put(d)));
      const prior=attempt(()=>assert.deepEqual(get(d,'a',1),old));
      const visible=attempt(()=>assert.deepEqual(get(d),result==='OK'?data:old));
      check(kind+' '+phase+' integrity',prior==='OK'&&visible==='OK'&&(phase==='short'||result==='ENOSPC'),{result,prior,visible});
      if(phase==='short'){assert(['OK','EIO'].includes(result));continue;}
      const retry=put(d); assert.deepEqual(get(d),data);assert.deepEqual(get(d,'a',1),old);
      const used=pf.usage(d,p).used;
      check(kind+' '+phase+' retry + cleanup',retry.revision===2&&used===1032&&!temps(d),{used,tmp:temps(d),revision:retry.revision});
      if(kind==='meta'&&phase==='rename'){
        const extra=attempt(()=>put(d,Buffer.alloc(64,2),'extra',{baseRevision:0,limits:{quotaBytes:1032}}));
        check('quota after retry',extra==='QUOTA',{extra,used:pf.usage(d,p).used});
      }
    }
    const d=vault(); assert.equal(child('exit',d,kind).status,42);
    const read=child('read',d);assert.equal(read.stdout.trim(),'OK');
    const lock=files(d).find(x=>x.endsWith('.lock'));assert(lock);
    const past=new Date(Date.now()-30000);fs.utimesSync(path.join(d,lock),past,past);
    put(d);assert.deepEqual(get(d),data);
    check(kind+' process exit + restart (aged lock)',!temps(d)&&pf.usage(d,p).used===1032,{oldRead:'OK',retry:'OK',tmp:temps(d),used:pf.usage(d,p).used});
  }
  const d=vault();assert.equal(child('ack',d).status,43);
  assert.deepEqual(get(d),data);assert.equal(attempt(()=>put(d)),'CONFLICT');
  check('commit before lost reply',pf.history(d,p,'a').length===2,'CAS retry refused, content verified');
  const a=vault(false),b=vault(false);
  for(const k of ['x','y','z'])put(a,Buffer.alloc(80,k),k,{baseRevision:0});
  const batch=pf.entries(a,p,['x','y','z']);
  const r=fault('meta','rename',()=>pf.applyRemote(b,p,batch),2);
  assert.deepEqual(r.rejected.map(e=>e.code),['ENOSPC']);assert.deepEqual(r.applied.map(e=>e.path),['x','z']);
  assert.deepEqual(pf.applyRemote(b,p,batch).unchanged,['x','z']);
  for(const k of ['x','y','z']){assert.deepEqual(get(b,k),get(a,k));assert.equal(pf.history(b,p,k).length,1)}
  check('partial batch replay',pf.usage(b,p).used===240,{contents:'OK',used:pf.usage(b,p).used,expected:240});
  const l=vault(),h=vault();put(l);put(h,Buffer.alloc(256,2));
  await assert.rejects(faultAsyncConflict(l,h),{code:'ENOSPC'});
  assert.deepEqual(get(l),data);assert.deepEqual(get(h),Buffer.alloc(256,2));
  await pf.syncPair(l,h,p);await pf.syncPair(l,h,p);
  for(const x of [l,h]){
    const paths=pf.list(x,p);assert.equal(paths.length,2);
    assert.deepEqual(paths.map(y=>get(x,y.path)).sort((u,v)=>u.length-v.length),[Buffer.alloc(256,2),data]);
    assert.deepEqual(get(x,'a',1),old);
  }
  check('conflict copy interruption + replay',true,'both versions and base on both sides');
  for(const type of ['race','quota']){
    const x=vault();
    const jobs=['1','2'].map(i=>new Promise((resolve,reject)=>cp.execFile(process.execPath,[__filename,type,x,i],{timeout:12000},(e,s)=>e?reject(e):resolve(s.trim()))));
    for(let j=0;!['1','2'].every(i=>fs.existsSync(path.join(x,'ready'+i)));j++){assert(j<800);sleep(5)}
    fs.writeFileSync(path.join(x,'go'),'');
    const out=await Promise.all(jobs);const win=out.indexOf('OK');
    assert.deepEqual(get(x,type==='race'?'a':String(win+1)),Buffer.alloc(128,win+1));assert.deepEqual(get(x,'a',1),old);
    check(type+' simultaneous writers',out.includes(type==='race'?'CONFLICT':'QUOTA')&&pf.usage(x,p).used===136,out.sort());
  }
  await transport();
  console.log('Failed checks:',reds);process.exitCode=reds?1:0;
}
async function faultAsyncConflict(l,h){
  const side=pf.localSide(l),original=side.put;
  side.put=(...args)=>fault('meta','rename',()=>original(...args));
  return pf.syncSides(side,pf.localSide(h),p);
}
async function transport(){
  const from=vault(false),to=vault(false),hub=require('../src/hublink');
  const payload=Buffer.alloc(4096,12);
  put(from,payload,'big',{baseRevision:0});put(from,old,'small',{baseRevision:0});
  sync.LIM.batch=1024;sync.LIM.part=512;pf.DEFAULTS.quotaBytes=100;
  let bytes=0,interrupt=true;
  hub.request=async(url,req)=>{
    const body=JSON.parse(req.body), route=new URL(url).pathname;
    if(body.content)bytes+=Buffer.from(body.content,'base64').length;
    if(interrupt&&body.index===2){interrupt=false;throw Error('interrupted')}
    let response;
    await sync.handleRunner(null,null,{p:route,m:'POST',store:{items:new Set(['projects/'+p])},vault:to,device:'fixture',body,
      send:(_,status,j)=>{response={ok:status===200,status,json:async()=>j}}});
    return response;
  };
  const round=()=>pf.syncSides(pf.localSide(from),sync.remoteSide('https://fixture.invalid'),p);
  await assert.rejects(round(),/interrupted/);assert.equal(sync.staged.size,1);assert.equal(pf.list(to,p).length,0);
  const counts=[];
  for(let i=0;i<3;i++){
    bytes=0;const out=await round();assert.equal(out.rejected[0].code,'QUOTA');counts.push(bytes);
    assert.deepEqual(get(to,'small'),old);assert.equal(sync.staged.size,0);
  }
  check('resume + stage cleanup + small file',counts[0]===3072,counts);
  check('unchanged quota avoids full retransmission',counts[1]===0&&counts[2]===0,counts);
  pf.DEFAULTS.quotaBytes=5000;await round();await round();assert.deepEqual(get(to,'big'),payload);
  check('capacity restored',pf.history(to,p,'big').length===1&&pf.history(to,p,'small').length===1,'one revision each');
}
main().catch(e=>{console.error(e);process.exitCode=2}).finally(()=>{
  for(const d of roots)if(path.dirname(d)===__dirname&&path.basename(d).startsWith('gate-')&&fs.existsSync(path.join(d,'fixture-only')))fs.rmSync(d,{recursive:true,force:true});
});

