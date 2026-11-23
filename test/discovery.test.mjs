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
