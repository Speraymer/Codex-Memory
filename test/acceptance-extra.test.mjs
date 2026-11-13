import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { spawnSync } from 'node:child_process'
import { MemoryStore } from '../plugins/global-memory/runtime/store.mjs'
const scratch=resolve('test-results');mkdirSync(scratch,{recursive:true})
function fixture(fn){const dir=mkdtempSync(join(scratch,'acceptance-extra-')),s=new MemoryStore(dir);try{return fn(s,dir)}finally{s.close()}}
function e(s,text,id,extra={}){return s.addEvidence({thread_id:'review-user',message_id:id,timestamp:'2026-10-01T00:00:00Z',role:'user',source_kind:'user',text,...extra})}
function m(text,id,extra={}){return{text,kind:'fact',subject:'user',scope:'global',factKey:'user.homeAddress',evidenceIds:[id],...extra}}

test('acceptance: forgetting a fact must also suppress automatic raw-evidence resurrection',()=>fixture((s,dir)=>{
 const id=e(s,'我的公寓地址是合成紫霞园。','address');const saved=s.saveMany([m('用户公寓地址是合成紫霞园。',id)])[0];s.forget(saved.id)
 const p=spawnSync(process.execPath,[resolve('plugins/global-memory/runtime/hook.mjs')],{env:{...process.env,GLOBAL_MEMORY_HOME:dir},input:JSON.stringify({hook_event_name:'UserPromptSubmit',session_id:'after-forget',prompt:'公寓地址的信息',cwd:scratch}),encoding:'utf8'})
 assert.equal(p.status,0,p.stderr);assert.ok(!p.stdout.includes('合成紫霞园'),'forgotten fact re-injected through evidence fallback')
}))

test('acceptance: CLI import failure during review ledger update rolls back memory import',()=>fixture((s,dir)=>{
 const id=e(s,'我的名字是合成甲。','name');const batch=join(dir,'malformed-review.json')
 writeFileSync(batch,JSON.stringify({memories:[m('用户名字是合成甲。',id,{factKey:'user.name'})],reviewed_threads:[{}]}))
 const p=spawnSync(process.execPath,[resolve('plugins/global-memory/runtime/cli.mjs'),'import-reviewed',batch],{env:{...process.env,GLOBAL_MEMORY_HOME:dir},encoding:'utf8'})
 assert.notEqual(p.status,0,'malformed review unexpectedly accepted');assert.equal(s.status().active,0,'failed CLI import committed memory before review ledger failed')
}))

test('acceptance: short direct passwords must be redacted, not just long API keys',()=>fixture(s=>{
 const id=e(s,'密码：482691','short-password');assert.ok(!s.evidence([id])[0].text.includes('482691'))
}))

test('acceptance: assistant claim plus unrelated user acknowledgement cannot be pinned user identity',()=>fixture(s=>{
 const a=e(s,'据我猜测用户是高中语文教师。','guess',{role:'assistant_final',source_kind:'assistant'}),u=e(s,'继续','continue')
 assert.throws(()=>s.saveMany([m('用户是高中语文教师。',u,{factKey:'user.occupation',evidenceIds:[a,u],quotes:['据我猜测用户是高中语文教师。'],evidenceStatus:'user_confirmed',pinned:true})]),/用户|引用|确认|证据/)
}))

test('acceptance: forgetting a historical ID removes its lineage without touching other scopes',()=>fixture(s=>{
 s.put('projects',[{id:'a',roots:[]},{id:'b',roots:[]}]);const aOld=e(s,'A邮箱验证尚未完成。','a-old',{project_id:'a'}),aNew=e(s,'A邮箱验证已完成。','a-new',{project_id:'a'}),b=e(s,'B邮箱验证已完成。','b',{project_id:'b'}),g=e(s,'用户偏好使用邮箱验证。','global')
 const opts={scope:'project',projectId:'a',kind:'state',subject:'world',factKey:'email.verification'}
 const old=s.saveMany([m('邮箱验证尚未完成。',aOld,opts)])[0];s.saveMany([m('邮箱验证已完成。',aNew,opts)])
 const other=s.saveMany([m('邮箱验证已完成。',b,{...opts,projectId:'b'})])[0]
 const global=s.saveMany([m('用户偏好使用邮箱验证。',g,{scope:'global',kind:'preference',subject:'user',factKey:opts.factKey})])[0]
 assert.equal(s.forget(old.id).ok,true,'asOf-discovered old ID must remain forgettable')
 const active=s.get('store').memories;assert.ok(!active.some(x=>x.projectId==='a'));assert.ok(active.some(x=>x.id===other.id));assert.ok(active.some(x=>x.id===global.id))
}))

test('acceptance: restoring an older version cannot replace the restored latest version',()=>fixture(s=>{
 const a=e(s,'用户偏好甲格式。','old-format'),b=e(s,'用户偏好乙格式。','new-format')
 const old=s.saveMany([m('用户偏好甲格式。',a,{factKey:'user.format'})])[0],newer=s.saveMany([m('用户偏好乙格式。',b,{factKey:'user.format'})])[0]
 assert.equal(s.forget(newer.id).ok,true);assert.equal(s.restore(newer.id).ok,true);assert.equal(s.restore(old.id).ok,true)
 const active=s.get('store').memories.filter(x=>!x.supersededBy);assert.equal(active.length,1);assert.equal(active[0].id,newer.id)
}))
