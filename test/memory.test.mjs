import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, readFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { spawnSync } from 'node:child_process'
import { MemoryStore, redact } from '../plugins/global-memory/runtime/store.mjs'

const scratch=resolve('test-results')
mkdirSync(scratch,{recursive:true})
const create=()=>new MemoryStore(mkdtempSync(join(scratch,'case-')))
function source(store, text, {date='2026-09-01T12:00:00+08:00',role='user',id='m1',thread='real-user-thread'}={}) {
  return store.addEvidence({thread_id:thread,message_id:id,timestamp:date,role,text})
}
function fact(text,id,extra={}) {return {text,kind:'preference',subject:'user',scope:'global',factKey:'user.reportFormat',evidenceIds:[id],...extra}}

test('明确纠错覆盖旧事实，长期偏好不衰减，按历史时点能查旧版本',()=>{
  const s=create()
  try {
    const old=source(s,'作业提交需要PDF。',{id:'old',date:'2025-01-01T00:00:00Z'})
    const newer=source(s,'作业提交不要PDF，只要Word。',{id:'new',date:'2026-10-01T00:00:00Z'})
    s.saveMany([fact('作业提交需要PDF。',old)],{importMode:true})
    s.saveMany([fact('作业提交不要PDF，只要Word。',newer)],{importMode:true})
    assert.equal(s.status().active,1)
    assert.equal(s.status().superseded,1)
    assert.match(s.search('作业格式')[0].text,/不要PDF/)
    assert.equal(s.search('作业格式',{asOf:'2025-06-01T00:00:00Z'})[0].text,'作业提交需要PDF。')
  } finally{s.close()}
})

test('同名项目事实隔离，目录匹配不误吞同前缀兄弟目录',()=>{
  const s=create()
  try {
    const rootA=join(scratch,'project-a'),rootB=join(scratch,'project-ab')
    mkdirSync(rootA,{recursive:true});mkdirSync(rootB,{recursive:true})
    s.put('projects',[{id:'a',roots:[resolve(rootA)]},{id:'b',roots:[resolve(rootB)]}])
    const a=source(s,'A项目的邮箱验证尚未实测。',{id:'a'}),b=source(s,'B项目的邮箱验证已经实测成功。',{id:'b'})
    s.saveMany([fact('邮箱验证尚未实测。',a,{kind:'state',subject:'world',scope:'project',projectId:'a',factKey:'email.validation'}),fact('邮箱验证已经实测成功。',b,{kind:'state',subject:'world',scope:'project',projectId:'b',factKey:'email.validation'})])
    assert.equal(s.projectFor(resolve(rootB)),'b')
    assert.equal(s.search('邮箱验证',{projectId:'a'}).length,1)
    assert.match(s.search('邮箱验证',{projectId:'a'})[0].text,/尚未/)
    assert.equal(s.search('邮箱验证').length,0)
  } finally{s.close()}
})

test('证据必须真实存在且引用匹配；助手结论不能升级为全局身份',()=>{
  const s=create()
  try {
    assert.throws(()=>s.saveMany([fact('姓名是小王','invented')]),/真实消息/)
    const id=source(s,'据我猜测用户叫小王',{role:'assistant_final'})
    assert.throws(()=>s.saveMany([fact('用户姓名是小王',id,{kind:'fact'})]),/用户来源/)
    const uid=source(s,'我叫林小明',{id:'user'})
    assert.throws(()=>s.saveMany([fact('我叫林小明',uid,{quotes:['用户叫小王']})]),/引用原话/)
    assert.equal(s.saveMany([fact('用户姓名是林小明',uid,{kind:'fact',factKey:'user.name',quotes:['我叫林小明']})])[0].ok,true)
    assert.throws(()=>source(s,'system notice',{role:'reasoning'}),/只接受/)
  } finally{s.close()}
})

test('凭据在证据入口脱敏；事实入口拒绝；批量失败回滚整批',()=>{
  const s=create()
  try {
    const secret='sk-'+'A'.repeat(30)
    const id=source(s,'API key: '+secret)
    assert.ok(!s.evidence([id])[0].text.includes(secret))
    assert.throws(()=>s.saveMany([fact('喜欢简洁作业',id),fact('密钥 '+secret,id)]),/凭据/)
    assert.equal(s.status().active,0)
    assert.ok(!redact('密码\nAbcd12345678').includes('Abcd12345678'))
    assert.ok(!redact('https://alice:secret-password@example.test').includes('secret-password'))
  } finally{s.close()}
})

test('软删除能恢复，旧证据不能自动复活被忘记的事实',()=>{
  const s=create()
  try {
    const e=source(s,'喜欢纯黑表格',{id:'pref'})
    const {id}=s.saveMany([fact('用户喜欢纯黑表格',e)])[0]
    s.forget(id)
    assert.equal(s.search('表格').length,0)
    assert.throws(()=>s.saveMany([fact('用户喜欢纯黑表格',e)]),/忘记|删除/)
    assert.equal(s.restore(id).ok,true)
    assert.match(s.search('表格')[0].text,/纯黑/)
  } finally{s.close()}
})

test('工程事件按发生时间保存，不把导入时间当事件时间',()=>{
  const s=create()
  try {
    s.put('projects',[{id:'lab',roots:[]}])
    const e=source(s,'2026年8月10日完成串口验证。',{date:'2026-09-01T12:00:00+08:00',id:'dated',role:'assistant_final'})
    s.saveMany([fact('2026-08-10 完成串口验证，来源是当时的助手报告。',e,{scope:'project',projectId:'lab',kind:'event',subject:'shared',factKey:'lab.serialEvent',eventAt:'2026-08-10T00:00:00+08:00',evidenceStatus:'assistant_reported'})],{importMode:true})
    const row=s.search('历史串口验证',{projectId:'lab'})[0]
    assert.equal(row.eventAt,'2026-08-09T16:00:00.000Z')
    assert.equal(row.evidenceStatus,'assistant_reported')
  } finally{s.close()}
})

test('用户钩子→按需记忆→静默Stop以及跨进程MCP检索',()=>{
  const s=create(), dataDir=resolve(scratch,s.path.split(/[\\/]/).at(-2));s.close()
  const env={...process.env,GLOBAL_MEMORY_HOME:dataDir}
  const hook=resolve('plugins/global-memory/runtime/hook.mjs')
  const run=input=>{
    const p=spawnSync(process.execPath,[hook],{input:JSON.stringify(input),encoding:'utf8',env})
    assert.equal(p.status,0,p.stderr)
    return JSON.parse(p.stdout.trim())
  }
  const out=run({hook_event_name:'UserPromptSubmit',session_id:'cold-session',prompt:'我叫林小明，请记住我的名字。',cwd:scratch})
  assert.ok(out.hookSpecificOutput.additionalContext.includes('promptId'))
  const db=new MemoryStore(dataDir)
  try {
    const t=db.db.prepare('SELECT * FROM turns').get()
    const e=db.evidence([t.prompt_id])[0]
    assert.equal(e.role,'user')
    db.saveMany([fact('用户姓名是林小明',e.id,{kind:'fact',factKey:'user.name',pinned:true})])
    const stopped=run({hook_event_name:'Stop',session_id:'cold-session',last_assistant_message:'好的。'})
    assert.deepEqual(stopped,{})
    db.checkpoint('cold-session',t.prompt_id,'已保存明确姓名')
    assert.deepEqual(run({hook_event_name:'Stop',session_id:'cold-session',last_assistant_message:'好的。'}),{})
    assert.throws(()=>db.checkpoint('cold-session','wrong-turn'),/当前用户轮次/)
    const requests=[{jsonrpc:'2.0',id:1,method:'initialize',params:{}},{jsonrpc:'2.0',id:2,method:'tools/list'},{jsonrpc:'2.0',id:3,method:'tools/call',params:{name:'memory_search',arguments:{query:'用户姓名'}}}]
    const p=spawnSync(process.execPath,[resolve('plugins/global-memory/runtime/server.mjs')],{input:requests.map(x=>JSON.stringify(x)).join('\n')+'\n',encoding:'utf8',env})
    assert.equal(p.status,0,p.stderr)
    const replies=p.stdout.trim().split('\n').map(x=>JSON.parse(x))
    assert.equal(replies[1].result.tools.length,8)
    assert.match(replies[2].result.content[0].text,/林小明/)
  } finally{db.close()}
})

test('没有依据的问题返回空结果',()=>{
  const s=create()
  try {
    const e=source(s,'我是计算机专业学生')
    s.saveMany([fact('用户是计算机专业学生',e,{kind:'fact',factKey:'user.major'})])
    assert.deepEqual(s.search('我的血型是什么'),[])
  } finally{s.close()}
})
