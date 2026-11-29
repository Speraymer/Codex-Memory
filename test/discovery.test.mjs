import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync } from 'node:fs'
import { resolve,join } from 'node:path'
import { spawnSync } from 'node:child_process'
import { MemoryStore } from '../plugins/global-memory/runtime/store.mjs'
import { identifyProject } from '../plugins/global-memory/runtime/discovery.mjs'

test('识别自然开发请求、具体名称，拒绝示例、泛称、依赖名和多项目',()=>{
  assert.equal(identifyProject('我想做一个校园器材借还网站，能记录归还时间。'),'校园器材借还网站')
  assert.equal(identifyProject('帮我开发一个小程序，名字叫「松果日历」。'),'松果日历')
  assert.equal(identifyProject('继续开发「松果日历」'),'松果日历')
  for(const prompt of ['比如做一个校园器材借还网站','帮我做一个小工具','帮我创建React项目','帮我给「导出」加个按钮','帮我做一个器材借还网站，再做一个评分网站','比较两个项目','不要创建「松果日历」']) assert.equal(identifyProject(prompt),null,prompt)
})

test('真实钩子自动登记、保存首轮与追问成果、跨聊天复用、切换话题后清除归属',()=>{
  mkdirSync('test-results',{recursive:true})
  const dir=mkdtempSync(resolve('test-results','project-discovery-'))
  const s=new MemoryStore(dir)
  const runtime=process.env.DISCOVERY_TEST_RUNTIME || resolve('plugins/global-memory/runtime')
  function hook(session,event,turn,fields){
    const r=spawnSync(process.execPath,[join(runtime,'hook.mjs')],{encoding:'utf8',env:{...process.env,GLOBAL_MEMORY_HOME:dir},input:JSON.stringify({session_id:session,hook_event_name:event,turn_id:turn,cwd:dir,...fields})})
    assert.equal(r.status,0); assert.doesNotMatch(r.stderr,/global-memory hook:/)
    return JSON.parse(r.stdout)
  }
  try {
    const first='我想做一个校园器材借还网站，支持借出和归还。'
    hook('chat','UserPromptSubmit','one',{prompt:first})
    hook('chat','UserPromptSubmit','one',{prompt:first})
    const [project]=s.get('projects')
    assert.equal(project.name,'校园器材借还网站');assert.deepEqual(project.roots,[])
    assert.equal(s.evidence([project.discoveryEvidenceId])[0].text,first)
    hook('chat','Stop','one',{last_assistant_message:'借出登记和归还登记已实现。'})
    hook('chat','UserPromptSubmit','two',{prompt:'把归还登记改成扫码。'})
    hook('chat','Stop','two',{last_assistant_message:'归还登记已改为扫码。'})
    assert.deepEqual(s.get('store').memories.map(m=>m.projectId),[project.id,project.id])
    hook('other','UserPromptSubmit','three',{prompt:first})
    assert.equal(s.get('projects').length,1)
    hook('chat','UserPromptSubmit','four',{prompt:'帮我解释一下热力学定律。'})
    hook('chat','UserPromptSubmit','five',{prompt:'继续'})
    assert.equal(s.db.prepare("SELECT project_id FROM turns WHERE session_id='chat'").get().project_id,null)
  } finally{s.close()}
})

test('已登记项目的连续追问沿用归属，对照提及别的项目不会抢走归属',()=>{
  mkdirSync('test-results',{recursive:true})
  const dir=mkdtempSync(resolve('test-results','project-followup-'))
  const s=new MemoryStore(dir)
  s.put('projects',[{id:'memory',name:'全局记忆插件',roots:[],aliases:['全局记忆插件']},{id:'notes',name:'桌面便签',roots:[],aliases:['桌面便签']}])
  const hook=(turn,prompt)=>{
    const r=spawnSync(process.execPath,[resolve('plugins/global-memory/runtime/hook.mjs')],{encoding:'utf8',env:{...process.env,GLOBAL_MEMORY_HOME:dir},input:JSON.stringify({session_id:'chat',hook_event_name:'UserPromptSubmit',turn_id:turn,cwd:dir,prompt})})
    assert.equal(r.status,0,r.stderr)
    return s.db.prepare("SELECT project_id FROM evidence WHERE thread_id='chat' AND message_id=?").get(turn).project_id
  }
  try {
    assert.equal(hook('one','改一下我的全局记忆插件，项目内优先检索。'),'memory')
    assert.equal(hook('two','那两条串项目的具体原因是什么？'),'memory')
    assert.equal(hook('three','再看看剩下的四条。'),'memory')
    assert.equal(hook('four','不只是桌面便签，整个插件逻辑都修了吗？'),'memory')
    assert.equal(hook('five','帮我解释热力学定律。'),null)
    assert.equal(hook('six','继续'),null)
    assert.equal(hook('seven','不只是桌面便签，以后别的项目呢？'),null)
  } finally {s.close()}
})
