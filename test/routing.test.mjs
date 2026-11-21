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

test('自动补查保留项目归属，强本地命中与显式项目筛选保持范围',()=>{
  const s=new MemoryStore(mkdtempSync(resolve('test-results/routing-')))
  try {
    const cwd=resolve('test-results')
    s.put('projects',[{id:'alpha',roots:[cwd],aliases:['青鸟工程']},{id:'beta',roots:[],aliases:['远航工程']},{id:'gamma',roots:[],aliases:['风铃工程']}])
    const rows=[
      ['alpha','光谱扫描使用棱镜。'],['beta','光谱扫描使用光栅。'],
      ['beta','潮汐浮标采用卫星定位。'],['gamma','光谱扫描使用探头。']
    ]
    for (const [i,[projectId,text]] of rows.entries()) {
      const id=s.addEvidence({thread_id:'routing',message_id:String(i),role:'user',timestamp:'2026-10-01T00:00:00Z',project_id:projectId,text})
      s.saveMany([{scope:'project',projectId,text,kind:'fact',subject:'world',evidenceIds:[id]}])
    }
    assert.deepEqual(s.search('光谱扫描棱镜',{cwd}).map(r=>r.projectId),['alpha'])
    const result=s.search('潮汐浮标卫星定位',{cwd,limit:1})
    assert.equal(result[0].projectId,'beta')
    assert.equal(result[0].crossProject,true)
    assert.deepEqual(s.search('潮汐浮标卫星定位',{projectId:'alpha'}),[])
    assert.deepEqual(s.search('目前情况怎么样',{cwd}),[])
    const named=s.search('比较青鸟工程和远航工程的光谱扫描',{cwd,limit:2})
    assert.deepEqual(new Set(named.map(r=>r.projectId)),new Set(['alpha','beta']))
    assert.ok(named.every(r=>r.crossProject))
    assert.deepEqual(s.search('潮汐浮标卫星定位',{asOf:'2026-09-01'}),[])
    s.forget(result[0].id)
    assert.deepEqual(s.search('潮汐浮标卫星定位',{cwd}),[])
  } finally {s.close()}
})

test('跨项目竞争优先支持连续主题词，明确比较时保留各来源',()=>{
  const s=new MemoryStore(mkdtempSync(resolve('test-results/routing-')))
  try {
    for (const [projectId,text] of [
      ['alpha','阵列扫描校准使用光谱标定。'],
      ['beta','温控装置负责扫描，阵列单元负责输出，界面提供校准。'],
      ['gamma','白色陶瓷用于隔热。']
    ]) {
      s.registerProject({id:projectId,roots:[],aliases:[projectId]})
      const id=s.addEvidence({thread_id:projectId,message_id:'1',role:'user',timestamp:'2026-11-01T00:00:00Z',project_id:projectId,text})
      s.saveMany([{scope:'project',projectId,text,kind:'fact',subject:'world',evidenceIds:[id]}])
    }
    assert.deepEqual(s.search('阵列扫描校准，光谱，装置').map(r=>r.projectId),['alpha'])
    const explicit=s.search('跨项目比较 alpha 和 beta 的阵列扫描校准')
    assert.deepEqual(new Set(explicit.map(r=>r.projectId)),new Set(['alpha','beta']))
  } finally {s.close()}
})

test('跨项目补查同时核对数量单位和独立线索',()=>{
  const s=new MemoryStore(mkdtempSync(resolve('test-results/routing-')))
  try {
    for (const [projectId,text] of [['cargo','冷藏货物为24箱，批号 RAD。'],['other','RAD 用于索引文件。']]) {
      s.registerProject({id:projectId,roots:[],aliases:[projectId]})
      const id=s.addEvidence({thread_id:projectId,message_id:'1',role:'user',timestamp:'2026-10-01T00:00:00Z',project_id:projectId,text})
      s.saveMany([{scope:'project',projectId,text,kind:'fact',subject:'world',evidenceIds:[id]}])
    }
    assert.deepEqual(s.search('24 箱 RAD').map(r=>r.projectId),['cargo'])
    assert.deepEqual(s.search('24 升 RAD'),[])
    assert.deepEqual(s.search('24 箱 RAD',{projectId:'other'}).filter(r=>r.projectId==='cargo'),[])
  } finally {s.close()}
})
