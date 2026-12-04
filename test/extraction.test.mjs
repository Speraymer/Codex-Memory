import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { spawnSync } from 'node:child_process'
import { DatabaseSync } from 'node:sqlite'
import { recoverThread } from '../plugins/global-memory/runtime/history.mjs'
import { MemoryStore } from '../plugins/global-memory/runtime/store.mjs'
import { assess, drain, enqueue, replay } from '../plugins/global-memory/runtime/extraction.mjs'

function fixture(fn) {
  const base=resolve('test-results')
  mkdirSync(base,{recursive:true})
  const dir=mkdtempSync(join(base,'extraction-'))
  const store=new MemoryStore(dir)
  store.put('projects',[{id:'notes',aliases:['实验便签'],roots:[]},{id:'board',aliases:['画板工程'],roots:[]}])
  try { fn(store,dir) } finally { store.close() }
}

function archived(store,n,prompt,text) {
  const at=new Date(Date.UTC(2026,10,19,4,n)).toISOString()
  const user=store.addEvidence({thread_id:'chat',message_id:'u'+n,role:'user',text:prompt,timestamp:at})
  return store.addEvidence({thread_id:'chat',message_id:'f'+n,role:'assistant_final',turn_id:user,text,timestamp:at,confirmed_root:true})
}
const report=n=>'实验便签 2.3.'+n+' 已安装并启动。右侧标签已经更新。'

test('a later mention of an older version cannot downgrade current state without a reported rollback',()=>fixture(store=>{
  const latest=archived(store,2,'升级实验便签',report(8))
  enqueue(store,latest);drain(store)
  assert.equal(assess(store,archived(store,3,'继续',report(3))).reason,'unconfirmed-downgrade')
  const rollback=archived(store,4,'请回退实验便签','实验便签 2.3.2 已回滚并启动。')
  assert.equal(assess(store,rollback).status,'candidate')
}))

test('read-only host reconciliation selects only completed root finals and enqueues them exactly once',()=>fixture((store,home)=>{
  const state=new DatabaseSync(join(home,'state_5.sqlite'))
  state.exec("CREATE TABLE threads(id,cwd,source,memory_mode,agent_path,agent_role,attached_thread_parent_id); CREATE TABLE thread_spawn_edges(child_thread_id); INSERT INTO threads VALUES ('chat','','vscode','enabled',NULL,NULL,NULL),('child','','vscode','enabled',NULL,NULL,NULL); INSERT INTO thread_spawn_edges VALUES ('child')")
  state.close()
  const h=new DatabaseSync(join(home,'thread_history_1.sqlite'))
  h.exec("CREATE TABLE thread_turns(thread_id,turn_id,root_turn_id,status,first_user_item_id,final_agent_item_id,completed_at,rollout_ordinal); CREATE TABLE thread_items(thread_id,turn_id,item_id,item_type,item_json,created_at_ms,completed_at_ms); INSERT INTO thread_turns VALUES('chat','t','t','completed','u','f',100,1),('chat','stopped','stopped','interrupted','a',NULL,100,2)")
  const add=h.prepare("INSERT INTO thread_items VALUES ('chat','t',?,?,?,90000,100000)")
  add.run('u','userMessage',JSON.stringify({content:[{type:'text',text:'升级实验便签'}]}))
  add.run('c','agentMessage',JSON.stringify({phase:'commentary',text:'正在安装。'}))
  add.run('f','agentMessage',JSON.stringify({phase:'final_answer',text:report(8)}))
  h.close()
  assert.throws(()=>recoverThread(store,'child',{home}),/root chat/)
  assert.equal(recoverThread(store,'chat',{home}).missing,1)
  assert.equal(store.status().evidence,0)
  assert.equal(recoverThread(store,'chat',{apply:true,home}).recovered,1)
  assert.equal(recoverThread(store,'chat',{apply:true,home}).present,1)
  assert.equal(store.status().evidence,2)
  assert.equal(drain(store)[0].status,'saved')
  assert.equal(store.get('store').memories[0].at,new Date(100000).toISOString())
}))

test('projectless release series: late replay preserves final state, original date, as-of history and receipt idempotence',()=>fixture(store=>{
  archived(store,1,'继续开发实验便签','好的。')
  const versions=[2,3,4,5,6,7,8].map(n=>archived(store,n,'继续调整右侧标签',report(n)))
  for (const id of versions.toReversed()) { enqueue(store,id); assert.equal(drain(store)[0].status,'saved') }
  const chain=store.get('store').memories
  assert.equal(chain.length,7)
  assert.ok(chain.every(m=>m.projectId==='notes' && m.evidenceStatus==='assistant_reported'))
  assert.deepEqual(chain.filter(m=>!m.supersededBy).map(m=>m.text),[report(8)])
  assert.equal(store.search('实验便签 右侧标签',{projectId:'notes',asOf:'2026-11-19T04:04:30Z'})[0].text,report(4))
  const before=JSON.stringify(chain)
  replay(store,{thread:'chat',apply:true}); replay(store,{thread:'chat',apply:true})
  assert.equal(JSON.stringify(store.get('store').memories),before)
}))

test('an unrelated hand-written feature citing a release does not suppress version extraction; a curated release retains its key',()=>fixture(store=>{
  const old=archived(store,2,'升级实验便签',report(2))
  const latest=archived(store,8,'继续',report(8))
  const manual={scope:'project',projectId:'notes',subject:'shared',kind:'state',evidenceStatus:'assistant_reported'}
  store.saveMany([{...manual,factKey:'notes.label',text:'2.3.2 的标签已更新。',evidenceIds:[old]},
    {...manual,factKey:'notes.version',text:'实验便签已安装至 2.3.8。',evidenceIds:[latest]}],{importMode:true})
  const run=replay(store,{thread:'chat',apply:true})
  assert.deepEqual(run.counts,{saved:1,linked:1})
  const current=store.get('store').memories.filter(m=>m.factKey==='notes.version' && !m.supersededBy)
  assert.deepEqual(current.map(m=>m.text),['实验便签已安装至 2.3.8。'])
}))

test('ambiguous projects, topic switches, plans, foreign dependency versions, and unconfirmed sources do not become results',()=>fixture(store=>{
  const named=archived(store,1,'修改实验便签','实验便签已完成同步校验。')
  assert.equal(assess(store,named).fact.kind,'event')
  for (const id of [
    archived(store,2,'比较实验便签与画板工程',report(2)),
    archived(store,3,'改画板工程',report(3)),
    archived(store,4,'继续',report(4)),
    archived(store,5,'升级实验便签','实验便签 2.3.5 预计已安装。'),
    archived(store,6,'升级实验便签','外部工具 1.0.2 已安装。'),
    archived(store,7,'换个话题','同步设置已经更新。')
  ]) assert.equal(assess(store,id).status,'review',id)
  const u=store.addEvidence({thread_id:'fork',message_id:'usr',role:'user',timestamp:'2026-11-19',text:'实验便签'})
  const f=store.addEvidence({thread_id:'fork',message_id:'final-'+'a'.repeat(24),turn_id:u,role:'assistant_final',timestamp:'2026-11-19',text:report(9),confirmed_root:false})
  assert.equal(assess(store,f).reason,'unconfirmed-source')
}))

test('unscoped concrete result stays searchable in a holding cabinet and moves after project registration',()=>fixture(store=>{
  const id=archived(store,1,'继续完成上面的工作','星云插件的导出功能已实现，跨设备结果校验已通过。')
  const decision=assess(store,id)
  assert.equal(decision.status,'candidate')
  assert.equal(decision.projectId,'unassigned')
  assert.deepEqual(replay(store,{id}).counts,{candidate:1})
  enqueue(store,id)
  assert.equal(drain(store)[0].status,'saved')
  const held=store.get('store').memories[0]
  assert.equal(held.projectId,'unassigned')
  assert.ok(store.get('projects').some(p=>p.id==='unassigned' && p.name==='待归类'))
  assert.equal(store.search('星云插件导出功能跨设备',{projectId:'notes'})[0]?.id,held.id)
  store.registerProject({id:'nebula',name:'星云插件',roots:[],aliases:['星云插件']})
  assert.equal(drain(store)[0].status,'reclassified')
  assert.equal(store.get('store').memories.length,1)
  assert.equal(store.get('store').memories[0].id,held.id)
  assert.equal(store.get('store').memories[0].projectId,'nebula')
  assert.equal(store.search('星云插件导出功能',{projectId:'unassigned'}).some(m=>m.id===held.id),false)
}))

test('manual reclassification requires project evidence and keeps the same memory',()=>fixture(store=>{
  const id=archived(store,1,'继续开发','星云插件的导出功能已实现，跨设备结果校验已通过。')
  enqueue(store,id);drain(store)
  const memory=store.get('store').memories[0]
  store.registerProject({id:'nebula',name:'星云插件',roots:[],aliases:['星云插件']})
  const unrelated=store.addEvidence({thread_id:'chat',message_id:'other',role:'user',timestamp:'2026-11-20',text:'继续' })
  assert.throws(()=>store.moveUnassignedMemory(memory.id,'nebula',{evidenceIds:[unrelated]}),/原话证据/)
  const named=store.addEvidence({thread_id:'chat',message_id:'named',role:'user',timestamp:'2026-11-20',text:'这个项目叫星云插件。'})
  assert.deepEqual(store.moveUnassignedMemory(memory.id,'nebula',{evidenceIds:[named]}),{ok:true,id:memory.id,projectId:'nebula'})
  assert.equal(store.get('store').memories[0].id,memory.id)
  assert.equal(store.get('store').memories[0].projectId,'nebula')
  assert.equal(store.get('store').memories[0].at,memory.at)
}))

test('failed receipt rolls back the fact, retries after backoff and keeps forgotten evidence suppressed',()=>fixture(store=>{
  const id=archived(store,2,'升级实验便签',report(2))
  enqueue(store,id)
  store.db.exec("CREATE TRIGGER fail_receipt BEFORE UPDATE OF status ON extraction_jobs WHEN NEW.status='saved' BEGIN SELECT RAISE(ABORT,'simulated write failure'); END")
  assert.equal(drain(store,1,1000)[0].status,'error')
  assert.equal(store.get('store').memories.length,0)
  assert.deepEqual(drain(store,1,1500),[])
  store.db.exec('DROP TRIGGER fail_receipt')
  assert.equal(drain(store,1,2100)[0].status,'saved')
  store.forget(store.get('store').memories[0].id)
  assert.equal(assess(store,id).status,'suppressed')
  const next=archived(store,3,'继续',report(3))
  assert.equal(assess(store,next).status,'suppressed')
}))

test('actual hook subprocess pairs a delayed Stop with its turn, suppresses repeats and closes without another model reply',()=>fixture((store,dir)=>{
  const hook=(event,args)=>{
    const result=spawnSync(process.execPath,[resolve('plugins/global-memory/runtime/hook.mjs')],{
      input:JSON.stringify({hook_event_name:event,session_id:'hooks',cwd:dir,...args}),
      encoding:'utf8',env:{...process.env,GLOBAL_MEMORY_HOME:dir}
    })
    assert.equal(result.status,0); assert.doesNotMatch(result.stderr,/global-memory hook:/)
    return JSON.parse(result.stdout)
  }
  hook('UserPromptSubmit',{turn_id:'one',prompt:'升级实验便签'})
  hook('UserPromptSubmit',{turn_id:'two',prompt:'再改标签'})
  assert.deepEqual(hook('Stop',{turn_id:'two',last_assistant_message:report(8)}),{})
  assert.deepEqual(hook('Stop',{turn_id:'one',last_assistant_message:report(2)}),{})
  hook('Stop',{turn_id:'two',last_assistant_message:report(8)})
  hook('Stop',{turn_id:'missing',last_assistant_message:report(4)})
  assert.equal(store.db.prepare('SELECT count(*) n FROM extraction_jobs').get().n,2)
  assert.equal(store.db.prepare("SELECT count(*) n FROM extraction_jobs WHERE reason='late-stop'").get().n,1)
  assert.deepEqual(store.get('store').memories.map(m=>m.text),[report(8)])
}))

import {currentReviewHint,previousReviewHint,reviewGaps} from '../plugins/global-memory/runtime/review.mjs'
test('review exposes eligible previous results and separates unqueued evidence from user cues',()=>fixture(store=>{
  const f=archived(store,1,'以后默认同时修改两边','平板画面正常，真实设备尚未验证。')
  assert.ok(currentReviewHint('以后默认同时修改两边'))
  assert.equal(currentReviewHint('> 以后默认同时修改两边'),'')
  assert.equal(currentReviewHint('继续'),'')
  const since='2026-11-01T00:00:00Z'
  assert.equal(reviewGaps(store,since).counts['no-receipt'],1)
  assert.equal(reviewGaps(store,since).counts['user-cue'],1)
  enqueue(store,f);drain(store)
  const prompt='chat:u1'
  assert.ok(previousReviewHint(store,'chat',prompt,null).includes(f))
  assert.equal(previousReviewHint(store,'unrelated',prompt,null),'')
  store.db.prepare("UPDATE evidence SET project_id='board' WHERE id=?").run(f)
  assert.equal(previousReviewHint(store,'chat',prompt,'notes'),'')
  store.db.prepare("UPDATE extraction_jobs SET status='linked' WHERE evidence_id=?").run(f)
  assert.match(previousReviewHint(store,'chat',prompt,'board'),/验证边界/)
}))
