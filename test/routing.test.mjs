import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync,mkdtempSync } from 'node:fs'
import { join,resolve } from 'node:path'
import { MemoryStore } from '../plugins/global-memory/runtime/store.mjs'
test('明确项目名可跨普通聊天检索；泛问、多项目歧义和子串不得误路由',()=>{
  mkdirSync('test-results',{recursive:true});const s=new MemoryStore(mkdtempSync(resolve('test-results/routing-')))
  try {
    s.put('projects',[{id:'alphaboard',roots:[],aliases:['AlphaBoard','示例看板']},{id:'rovermap',roots:[],aliases:['RoverMap','示例地图']}])
    assert.equal(s.projectForQuery('AlphaBoard目前登录什么状态'),'alphaboard')
    assert.equal(s.projectForQuery('示例看板登录什么状态'),'alphaboard')
    assert.equal(s.projectForQuery('登录什么状态'),null)
    assert.equal(s.projectForQuery('AlphaBoard与RoverMap的项目'),null)
    assert.equal(s.projectForQuery('myalphaboardized'),null)
    assert.throws(()=>s.registerProject({id:'bad',roots:['H:/'],aliases:['bad']}),/磁盘/)
    assert.throws(()=>s.registerProject({id:'bad',roots:[],aliases:['项目']}),/泛称/)
    s.registerProject({id:'new-project',name:'新项目',roots:[],aliases:['新项目专用名']})
    assert.equal(s.projectForQuery('新项目专用名的当前状态'),'new-project')
    const e=s.addEvidence({thread_id:'root',message_id:'m',role:'assistant_final',timestamp:'2026-11-11T00:00:00Z',text:'示例看板只保留邮箱验证码登录。',project_id:'alphaboard'})
    s.saveMany([{text:'示例看板只保留邮箱验证码登录。',kind:'state',subject:'shared',scope:'project',projectId:'alphaboard',factKey:'auth.current',evidenceIds:[e]}])
    assert.equal(s.search('示例看板登录状态').length,1)
    assert.equal(s.search('登录状态').length,0)
    assert.equal(s.searchEvidence('示例看板登录状态').length,1)
    const mixed=s.addEvidence({thread_id:'root',message_id:'mixed',role:'user',timestamp:'2026-11-11T01:00:00Z',text:'示例看板和RoverMap的共享说明。',project_ids:['alphaboard','rovermap']})
    assert.equal(s.searchEvidence('共享说明').length,0)
    assert.equal(s.searchEvidence('共享说明',{projectId:'alphaboard'}).length,1)
    s.saveMany([{text:'RoverMap有共享说明。',kind:'fact',subject:'shared',scope:'project',projectId:'rovermap',evidenceIds:[mixed]}])
    s.addEvidence({thread_id:'root',message_id:'irrelevant-date',role:'user',timestamp:'2026-11-11T01:00:00Z',text:'报告要写日期。'})
    assert.equal(s.searchEvidence('出生日期').length,0)
    assert.equal(s.searchEvidence('报告日期').length,1)
  }finally{s.close()}
})
