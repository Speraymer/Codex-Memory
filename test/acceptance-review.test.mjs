import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { spawnSync } from 'node:child_process'
import { MemoryStore } from '../plugins/global-memory/runtime/store.mjs'

const scratch=resolve('test-results');mkdirSync(scratch,{recursive:true})
function fixture(fn){ const s=new MemoryStore(mkdtempSync(join(scratch,'acceptance-')));try{return fn(s)}finally{s.close()} }
function e(s,text,id,at='2026-10-01T00:00:00Z',extra={}){return s.addEvidence({thread_id:'review-user',message_id:id,timestamp:at,role:'user',source_kind:'user',text,...extra})}
function m(text,id,extra={}) {return {text,kind:'preference',subject:'user',scope:'global',factKey:'user.documentFormat',evidenceIds:[id],...extra}}
function runHook(dir,input){const p=spawnSync(process.execPath,[resolve('plugins/global-memory/runtime/hook.mjs')],{env:{...process.env,GLOBAL_MEMORY_HOME:dir},input:JSON.stringify(input),encoding:'utf8'});assert.equal(p.status,0,p.stderr);return JSON.parse(p.stdout)}

test('acceptance: reversed history import must retain the newest correction',()=>fixture(s=>{
 const newer=e(s,'作业现在只要Word。','new','2026-10-01T00:00:00Z'),older=e(s,'作业只要PDF。','old','2026-08-01T00:00:00Z')
 s.saveMany([m('作业现在只要Word。',newer)],{importMode:true})
 s.saveMany([m('作业只要PDF。',older)],{importMode:true})
 assert.match(s.search('作业格式')[0].text,/Word/)
}))

test('acceptance: later repetition must not erase first-observed historical truth',()=>fixture(s=>{
 const old=e(s,'用户姓名是甲。','old','2026-08-01T00:00:00Z'),again=e(s,'用户姓名是甲。','again','2026-10-01T00:00:00Z')
 s.saveMany([m('用户姓名是甲。',old,{kind:'fact',factKey:'user.name'})],{importMode:true})
 s.saveMany([m('用户姓名是甲。',again,{kind:'fact',factKey:'user.name'})],{importMode:true})
 assert.equal(s.search('用户姓名',{asOf:'2026-09-01T00:00:00Z'})[0]?.text,'用户姓名是甲。')
}))

test('acceptance: clearly labelled SMTP auth code cannot persist in evidence',()=>fixture(s=>{
 const secret='syntheticAuthCode12345678',id=e(s,'SMTP授权码：'+secret,'smtp')
 assert.ok(!JSON.stringify(s.evidence([id])).includes(secret),'credential survived evidence ingestion')
}))

test('acceptance: credential validation must cover metadata as well as body',()=>fixture(s=>{
 const id=e(s,'用户项目在测试中。','meta'),secret='sk-'+'Z'.repeat(30)
 assert.throws(()=>s.saveMany([m('用户项目在测试中。',id,{factKey:'user.'+secret})]),/凭据|事实键|无效/)
 assert.ok(!JSON.stringify(s.get('store')).includes(secret))
}))

test('acceptance: a project fact cannot cite only a different project source',()=>fixture(s=>{
 s.put('projects',[{id:'a',roots:[]},{id:'b',roots:[]}])
 const id=e(s,'A项目已通过邮件实测。','a-source',undefined,{project_id:'a'})
 assert.throws(()=>s.saveMany([m('邮件实测已通过。',id,{scope:'project',projectId:'b',kind:'state',subject:'world',factKey:'email.result'})]),/项目|作用域|source/)
}))

test('acceptance: projectless automatic hook must not inject another project evidence',()=>fixture(s=>{
 s.put('projects',[{id:'a',roots:[]}]);e(s,'Alpha专用数据库口令已更新。','project-msg',undefined,{project_id:'a'})
 const out=runHook(resolve(s.path,'..'),{hook_event_name:'UserPromptSubmit',session_id:'other-chat',prompt:'Alpha数据库状态',cwd:scratch})
 assert.ok(!out.hookSpecificOutput.additionalContext.includes('Alpha专用数据库'))
}))

test('acceptance: memory remembered with unknown kind must fail schema validation over MCP',()=>fixture(s=>{
 const id=e(s,'用户只想让本次作业用表格。','schema')
 const req={jsonrpc:'2.0',id:1,method:'tools/call',params:{name:'memory_remember',arguments:{memories:[m('用户喜欢表格。',id,{kind:'bogus'})]}}}
 const p=spawnSync(process.execPath,[resolve('plugins/global-memory/runtime/server.mjs')],{env:{...process.env,GLOBAL_MEMORY_HOME:resolve(s.path,'..')},input:JSON.stringify(req)+'\n',encoding:'utf8'})
 assert.equal(p.status,0,p.stderr);const out=JSON.parse(p.stdout)
 assert.ok(out.error || out.result?.isError,'invalid enum accepted')
}))

test('acceptance: Stop silently archives final evidence after a pre-final checkpoint',()=>fixture(s=>{
 const dir=resolve(s.path,'..');runHook(dir,{hook_event_name:'UserPromptSubmit',session_id:'final-result',prompt:'请完成项目检查',cwd:scratch})
 const turn=s.db.prepare('SELECT * FROM turns WHERE session_id=?').get('final-result');s.checkpoint('final-result',turn.prompt_id,'执行结果尚未产生')
 const out=runHook(dir,{hook_event_name:'Stop',session_id:'final-result',last_assistant_message:'已完成板卡实测，串口输出正确。'})
 assert.deepEqual(out,{})
 const evidence=s.searchEvidence('',{threadId:'final-result'}).find(x=>x.role==='assistant_final')
 assert.equal(evidence.text,'已完成板卡实测，串口输出正确。')
 assert.ok(Number.isFinite(Date.parse(evidence.timestamp)))
 assert.equal(s.evidence([evidence.id])[0].turn_id,turn.prompt_id)
}))

test('acceptance: a failed mixed batch leaves both memories and audit unchanged',()=>fixture(s=>{
 const id=e(s,'喜欢简洁报告。','atomic');const before=s.status(),audits=s.db.prepare('SELECT count(*) n FROM audit').get().n
 assert.throws(()=>s.saveMany([m('喜欢简洁报告。',id),m('另一事实。','missing')]))
 assert.deepEqual(s.status(),before);assert.equal(s.db.prepare('SELECT count(*) n FROM audit').get().n,audits)
}))

test('acceptance: Stop never blocks or duplicates evidence without checkpoints',()=>fixture(s=>{
 const dir=resolve(s.path,'..');runHook(dir,{hook_event_name:'UserPromptSubmit',session_id:'stop-limit',prompt:'无新事实',cwd:scratch})
 const input={hook_event_name:'Stop',session_id:'stop-limit',last_assistant_message:'已完成。'}
 assert.deepEqual(runHook(dir,input),{});assert.deepEqual(runHook(dir,input),{})
 assert.equal(s.searchEvidence('',{threadId:'stop-limit'}).filter(x=>x.role==='assistant_final').length,1)
 runHook(dir,{hook_event_name:'UserPromptSubmit',session_id:'stop-limit',prompt:'继续检查',cwd:scratch})
 assert.deepEqual(runHook(dir,{...input,last_assistant_message:''}),{})
 assert.deepEqual(runHook(dir,{...input,last_assistant_message:'第二项已完成。'}),{})
 const finals=s.searchEvidence('',{threadId:'stop-limit'}).filter(x=>x.role==='assistant_final')
 assert.equal(finals.length,2)
 assert.equal(new Set(s.evidence(finals.map(x=>x.id)).map(x=>x.turn_id)).size,2)
 assert.equal(s.db.prepare('SELECT count(*) n FROM checkpoints').get().n,0)
}))

test('acceptance: fixed profile loads at session start, later prompts include relevant archived outcomes',()=>fixture(s=>{
 const id=e(s,'板卡检查尚未完成，串口检查尚未完成。','pending')
 s.saveMany([m('板卡检查尚未完成。',id,{factKey:'board.status',pinned:true}),m('串口检查尚未完成。',id,{factKey:'serial.status'})])
 const dir=resolve(s.path,'..'),input={hook_event_name:'UserPromptSubmit',session_id:'archive',prompt:'板卡串口检查',cwd:scratch}
 const start=runHook(dir,{...input,hook_event_name:'SessionStart'})
 assert.match(start.hookSpecificOutput.additionalContext,/明确的全局偏好与档案/)
 assert.match(start.hookSpecificOutput.additionalContext,/首批查询.*已明确的项目名、任务或交付物/)
 runHook(dir,input)
 runHook(dir,{hook_event_name:'Stop',session_id:'archive',last_assistant_message:'板卡串口检查通过，输出正确。'})
 const result=runHook(dir,{...input,session_id:'fresh-chat'})
 const context=result.hookSpecificOutput.additionalContext
 assert.ok(!context.includes('明确的全局偏好与档案'))
 assert.ok(!context.includes('首批查询'))
 assert.ok(!context.includes('memory_checkpoint'))
 assert.match(context,/板卡串口检查通过/)
 assert.match(context,/assistant_final/)
 assert.match(context,/timestamp/)
 assert.equal(s.get('store').memories.length,2,'archiving must not silently promote assistant reports to facts')
}))
