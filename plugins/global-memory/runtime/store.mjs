import { DatabaseSync } from 'node:sqlite'
import { mkdirSync, readFileSync, realpathSync, statSync } from 'node:fs'
import { dirname, join, resolve, sep, isAbsolute, parse } from 'node:path'
import { homedir } from 'node:os'
import { createHash, randomUUID } from 'node:crypto'
import { redactSecrets } from './source.mjs'
import { blankStore, createTokenizer, remember, recall, forget, restore, STABLE_KINDS, searchTokens } from './core.mjs'

const root = new URL('.', import.meta.url)
const pluginVersion=JSON.parse(readFileSync(new URL('../.codex-plugin/plugin.json',root),'utf8')).version
export const tokenizer = createTokenizer(readFileSync(new URL('词典.txt', root), 'utf8'), readFileSync(new URL('词频.txt', root), 'utf8'))
export const defaultDataDir = () => process.env.GLOBAL_MEMORY_HOME || join(process.env.CODEX_HOME || join(homedir(), '.codex'), 'global-memory')
const digest = value => createHash('sha256').update(String(value)).digest('hex')
const normalized = value => String(value || '').replace(/\s+/g, ' ').trim()

export function redact(text) { return redactSecrets(text) }

export function canonicalPath(value) {
  if (!value) return ''
  let path = String(value).replace(/^\\\\\?\\/, '')
  try { path = realpathSync.native(path) } catch { path = resolve(path) }
  return path.replace(/[\\/]+$/, '').toLowerCase()
}

export class MemoryStore {
  constructor(dataDir = defaultDataDir(), {readOnly=false} = {}) {
    if (!readOnly) mkdirSync(dataDir, { recursive: true })
    this.path = join(dataDir, 'memory.sqlite')
    this.db = new DatabaseSync(this.path,{readOnly})
    if (readOnly) return
    this.db.exec(`PRAGMA busy_timeout=10000; PRAGMA journal_mode=WAL;
      CREATE TABLE IF NOT EXISTS kv (key TEXT PRIMARY KEY, value TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS evidence (id TEXT PRIMARY KEY, thread_id TEXT, message_id TEXT, role TEXT, at TEXT, project_id TEXT, text TEXT NOT NULL, data TEXT NOT NULL);
      CREATE INDEX IF NOT EXISTS evidence_thread ON evidence(thread_id,at);
      CREATE TABLE IF NOT EXISTS audit (id TEXT PRIMARY KEY, at TEXT NOT NULL, action TEXT NOT NULL, before_json TEXT, after_json TEXT);
      CREATE TABLE IF NOT EXISTS reviews (thread_id TEXT PRIMARY KEY, snapshot_hash TEXT, reviewed_at TEXT, detail TEXT);
      CREATE TABLE IF NOT EXISTS checkpoints (session_id TEXT PRIMARY KEY, prompt_id TEXT, reviewed_at TEXT, detail TEXT);
      CREATE TABLE IF NOT EXISTS turns (session_id TEXT PRIMARY KEY, prompt_id TEXT, prompt_hash TEXT, project_id TEXT, at TEXT, block_count INTEGER DEFAULT 0);
      CREATE TABLE IF NOT EXISTS extraction_jobs (evidence_id TEXT PRIMARY KEY, status TEXT NOT NULL DEFAULT 'pending', attempts INTEGER NOT NULL DEFAULT 0, next_at INTEGER NOT NULL DEFAULT 0, reason TEXT NOT NULL DEFAULT '');
      CREATE INDEX IF NOT EXISTS extraction_ready ON extraction_jobs(status,next_at);`)
    if (!this.get('store')) this.put('store', blankStore())
    if (!this.get('projects')) this.put('projects', [])
  }
  close() { this.db.close() }
  get(key) { const row = this.db.prepare('SELECT value FROM kv WHERE key=?').get(key); return row ? JSON.parse(row.value) : null }
  put(key, value) { this.db.prepare('INSERT INTO kv VALUES (?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value').run(key, JSON.stringify(value)) }
  registerProject(project,{evidenceId}={}) {
    if(!project || !/^[a-z0-9][a-z0-9._-]{1,79}$/.test(project.id||''))throw new Error('项目ID应为2至80位小写字母、数字、点、横线或下划线')
    if(project.id==='unassigned')throw new Error('待归类是系统收纳区，不能登记为项目')
    if(JSON.stringify(project)!==redact(JSON.stringify(project)))throw new Error('项目配置不能包含凭据')
    if(!Array.isArray(project.roots)||!Array.isArray(project.aliases)||project.roots.length>12||project.aliases.length>16)throw new Error('项目需提供roots和aliases列表')
    if(project.aliases.some(a=>typeof a!=='string'||a.length<2||a.length>80))throw new Error('别名应为明确项目名，2至80字')
    if(project.aliases.some(a=>['项目','软件','学校','同学','工作区','代码','任务'].includes(a.trim())))throw new Error('不能用泛称作为项目别名')
    for(const root of project.roots)if(typeof root!=='string'||!isAbsolute(root)||canonicalPath(root)===canonicalPath(parse(root).root)||!statSync(root).isDirectory())throw new Error('项目根目录必须是存在的明确目录，不能是整个磁盘')
    const row={id:project.id,name:String(project.name||project.id).slice(0,100),roots:[...new Set(project.roots.map(canonicalPath))],aliases:[...new Set(project.aliases)]}
    const nested=this.db.isTransaction
    this.db.exec(nested?'SAVEPOINT project_registration':'BEGIN IMMEDIATE')
    try {
      const before=this.get('projects'),after=before.filter(p=>p.id!==row.id).concat(row)
      const source=evidenceId || before.find(p=>p.id===row.id)?.discoveryEvidenceId
      if(source) row.discoveryEvidenceId=source
      this.put('projects',after);this.db.prepare('INSERT INTO audit VALUES (?,?,?,?,?)').run(randomUUID(),new Date().toISOString(),'project-register',JSON.stringify(before),JSON.stringify(after))
      // A newly named project may resolve facts previously held without a scope.
      const held=this.get('store').memories.filter(m=>m.projectId==='unassigned').flatMap(m=>m.evidenceIds||[])
      for(const id of new Set(held)) {
        this.db.prepare('INSERT OR IGNORE INTO extraction_jobs(evidence_id) VALUES (?)').run(id)
        this.db.prepare("UPDATE extraction_jobs SET status='pending',next_at=0 WHERE evidence_id=? AND status IN ('saved','linked','review')").run(id)
      }
      this.db.exec(nested?'RELEASE project_registration':'COMMIT')
      return row
    }catch(error){this.db.exec(nested?'ROLLBACK TO project_registration; RELEASE project_registration':'ROLLBACK');throw error}
  }
  ensureUnassignedProject() {
    const projects=this.get('projects')
    if(projects.some(p=>p.id==='unassigned')) return
    this.put('projects',[...projects,{id:'unassigned',name:'待归类',roots:[],aliases:[],system:true}])
  }
  moveUnassignedMemory(id,projectId,{evidenceIds=[],inferred=false}={}) {
    const target=this.get('projects').find(p=>p.id===projectId && !p.system)
    if(!target) throw new Error('目标必须是已登记的真实项目')
    const support=this.evidence(evidenceIds)
    if(!inferred && (!support.length || !support.some(e=>this.namedProjects(e.text).includes(projectId) || e.project_id===projectId))) throw new Error('需要能指向目标项目的原话证据')
    return this.transaction('memory-reclassify',data=>{
      const memory=data.memories.find(m=>m.id===id && m.projectId==='unassigned' && !m.supersededBy)
      if(!memory) throw new Error('未找到待归类的现行记忆')
      if(data.memories.some(m=>m.id!==id && !m.supersededBy && m.projectId===projectId && (m.text===memory.text || memory.factKey && m.factKey===memory.factKey && m.subject===memory.subject))) throw new Error('目标项目已有同一事实，先核对重复记录')
      memory.projectId=projectId
      memory.reclassifiedAt=new Date().toISOString()
      memory.classificationEvidenceIds=[...new Set([...(memory.classificationEvidenceIds||[]),...evidenceIds])]
      if(memory.uncertainty==='项目归属未确认') delete memory.uncertainty
      return {ok:true,id,projectId}
    })
  }
  transaction(action, fn) {
    const nested = this.db.isTransaction
    this.db.exec(nested ? 'SAVEPOINT memory_change' : 'BEGIN IMMEDIATE')
    try {
      const before = this.get('store'), store = structuredClone(before)
      const result = fn(store)
      if (JSON.stringify(before) !== JSON.stringify(store)) {
        this.put('store', store)
        this.db.prepare('INSERT INTO audit VALUES (?,?,?,?,?)').run(randomUUID(), new Date().toISOString(), action, JSON.stringify(before), JSON.stringify(store))
      }
      this.db.exec(nested ? 'RELEASE memory_change' : 'COMMIT'); return result
    } catch (error) { this.db.exec(nested ? 'ROLLBACK TO memory_change; RELEASE memory_change' : 'ROLLBACK'); throw error }
  }
  projectFor(cwd = '') {
    const path = canonicalPath(cwd)
    return (this.get('projects') || []).flatMap(p => (p.roots || []).map(r => ({ id:p.id, root:canonicalPath(r) })))
      .filter(p => p.root && (path === p.root || path.startsWith(p.root + sep) || path.startsWith(p.root + '/')))
      .sort((a,b) => b.root.length-a.root.length)[0]?.id || null
  }
  namedProjects(query = '') {
    const text=String(query).toLowerCase()
    const matches=(this.get('projects')||[]).filter(p=>(p.aliases||[]).some(alias=>{
      const key=String(alias).toLowerCase();if(key.length<2)return false
      if (/^[a-z0-9_-]+$/.test(key)) return new RegExp(`(^|[^a-z0-9_])${key.replace(/[.*+?^${}()|[\]\\]/g,'\\$&')}($|[^a-z0-9_])`,'i').test(text)
      return text.includes(key)
    }))
    return matches.map(p=>p.id)
  }
  projectForQuery(query = '', cwd = '') {
    const names=this.namedProjects(query)
    return names.length===1?names[0]:names.length>1?null:this.projectFor(cwd)
  }
  addEvidence(input) {
    if (!['user','assistant_final','user_instruction'].includes(input.role)) throw new Error('证据只接受用户原话、用户规则或正式最终回复')
    if (input.source_kind && !['user','assistant','user_instruction'].includes(input.source_kind)) throw new Error('系统与子代理内容不能作为用户证据')
    if (!input.thread_id || !input.message_id || !input.timestamp) throw new Error('证据必须包含会话、消息和时间戳')
    if (!Number.isFinite(Date.parse(input.timestamp))) throw new Error('证据时间戳无效')
    const id = input.id || `${input.thread_id}:${input.message_id}`
    const text = redact(input.text)
    const data = { id,thread_id:input.thread_id,message_id:input.message_id,turn_id:input.turn_id||null,timestamp:input.timestamp,timestamp_ms:Date.parse(input.timestamp),role:input.role,source_kind:input.source_kind||input.role,project_id:input.project_id||null,project_ids:[...new Set(input.project_ids||[input.project_id].filter(Boolean))],text,raw_text_sha256:input.raw_text_sha256||digest(input.text) }
    if (typeof input.confirmed_root==='boolean') data.confirmed_root=input.confirmed_root
    if (input.late_stop) data.late_stop=true
    this.db.prepare('INSERT OR IGNORE INTO evidence VALUES (?,?,?,?,?,?,?,?)').run(id,input.thread_id,input.message_id,input.role,new Date(input.timestamp).toISOString(),input.project_id || null,text,JSON.stringify(data))
    return id
  }
  evidence(ids) {
    if (!Array.isArray(ids) || ids.length>20) throw new Error('一次最多读取20条证据')
    if (ids.some(id=>this.suppressedEvidence().has(id))) throw new Error('关联记忆已被忘记，须明确恢复后才能读取证据')
    return ids.map(id => this.db.prepare('SELECT data FROM evidence WHERE id=?').get(id)).filter(Boolean).map(x=>JSON.parse(x.data))
  }
  searchEvidence(query, { threadId, projectId, limit=10 } = {}) {
    projectId ||= this.projectForQuery(query)
    const terms = searchTokens(query,tokenizer).filter(x => x.length > 1)
    if (!terms.length && !threadId) return []
    const rows = threadId ? this.db.prepare('SELECT data FROM evidence WHERE thread_id=? ORDER BY at').all(threadId) : this.db.prepare('SELECT data FROM evidence').all()
    const suppressed=this.suppressedEvidence()
    return rows.map(x=>JSON.parse(x.data)).filter(x => {const scopes=x.project_ids||[x.project_id].filter(Boolean);return !suppressed.has(x.id) && (threadId || !scopes.length || scopes.includes(projectId))})
      .map(x=>({ ...x, score:terms.reduce((sum,t)=>sum+(x.text.toLowerCase().includes(t.toLowerCase())?1:0),0) }))
      .filter(x => threadId || x.score>=Math.min(2,terms.length) && x.score/terms.length>=0.5).sort((a,b)=>b.score-a.score || b.timestamp_ms-a.timestamp_ms).slice(0,Math.min(30,limit))
      .map(x=>({id:x.id,thread_id:x.thread_id,message_id:x.message_id,timestamp:x.timestamp,role:x.role,project_id:x.project_id,text:x.text.slice(0,2400)}))
  }
  suppressedEvidence() { return new Set(this.get('store').deleted.filter(m=>m.tombstone!==false).flatMap(m=>m.evidenceIds||[])) }
  saveMany(inputs, { sessionId='', importMode=false, reviewedThreads, reviewHash } = {}) {
    if (!Array.isArray(inputs) || inputs.length>100) throw new Error('一次最多保存100条记忆')
    if (reviewedThreads && (!Array.isArray(reviewedThreads) || reviewedThreads.some(t=>!(typeof t==='string'?t:t?.thread_id)))) throw new Error('审阅记录必须包含有效thread_id')
    return this.transaction(importMode?'history-import':'remember', store => {
      if(inputs.some(input=>input.scope==='project' && input.projectId==='unassigned')) this.ensureUnassignedProject()
      const results=inputs.map(input => {
      if (!['fact','preference','relationship','commitment','state','event'].includes(input.kind)) throw new Error('无效记忆类型')
      if (!['user','self','relationship','shared','world'].includes(input.subject)) throw new Error('无效记忆主体')
      if (!['global','project'].includes(input.scope)) throw new Error('必须明确global或project作用域')
      if(input.confidence && !['high','medium','low'].includes(input.confidence))throw new Error('无效置信度')
      if(input.evidenceStatus && !['user_stated','user_confirmed','assistant_reported','verified'].includes(input.evidenceStatus))throw new Error('无效证据等级')
      if (!input.text || input.text.length>500) throw new Error('每条记忆应为不超过500字的独立事实')
      if (JSON.stringify(input)!==redact(JSON.stringify(input))) throw new Error('记忆正文或元数据含凭据，已拒绝保存')
      const evidenceIds = [...new Set(input.evidenceIds || [])]
      const evidence = this.evidence(evidenceIds)
      if (!evidenceIds.length || evidence.length!==evidenceIds.length) throw new Error('必须引用已保存的真实消息证据')
      if (input.scope==='project' && !(this.get('projects') || []).some(p=>p.id===input.projectId)) throw new Error('未知项目；必须使用已注册的项目ID')
      if (input.scope==='project' && evidence.every(e=>{const scopes=e.project_ids||[e.project_id].filter(Boolean);return scopes.length&&!scopes.includes(input.projectId)})) throw new Error(`${input.factKey||'未命名事实'}: 证据全部属于其他项目，不能写为本项目现状`)
      if (input.scope==='global' && ['fact','preference','relationship','commitment'].includes(input.kind) && !evidence.some(e=>e.role==='user'||e.role==='user_instruction')) throw new Error('全局稳定用户事实需要用户来源，不能只引用助手结论')
      if (input.evidenceStatus==='verified') throw new Error('用户陈述和助手报告不等于外部实测；请保留原始证据等级')
      if (input.evidenceStatus==='user_confirmed' && !evidence.some(e=>e.role==='user'||e.role==='user_instruction')) throw new Error('用户确认状态需要用户原文')
      const quotes = input.quotes || []
      if (quotes.some(q=>!evidence.some(e=>normalized(e.text).includes(normalized(q))))) throw new Error('引用原话与证据不匹配')
      const userEvidence=evidence.filter(e=>e.role==='user'||e.role==='user_instruction')
      const usefulUserQuote=userEvidence.some(e=>(quotes.length?quotes:[e.text]).some(q=>normalized(q).length>=3 && !/^(?:继续|好的|好|嗯|可以|没问题|ok|行|来吧|执行|确认|对)[。！!，,\s]*$/i.test(normalized(q)) && normalized(e.text).includes(normalized(q))))
      if ((input.scope==='global'&&STABLE_KINDS.has(input.kind) || input.pinned || input.evidenceStatus==='user_confirmed') && !usefulUserQuote) throw new Error('需要对应事实的具体用户原话，不能用无关确认或助手猜测置顶/确认为用户事实')
      const observedAt = evidence.map(e=>e.timestamp).sort((a,b)=>Date.parse(a)-Date.parse(b)).at(-1)
      const at = input.eventAt || input.at || (!STABLE_KINDS.has(input.kind)?observedAt:null)
      if (at && !Number.isFinite(Date.parse(at))) throw new Error('事件时间无效')
      const sources = evidence.map(e=>({kind:e.role==='assistant_final'?'assistant':'user',sessionId:e.thread_id,messageId:e.message_id,turnId:e.turn_id || '',at:e.timestamp,quote:quotes.find(q=>normalized(e.text).includes(normalized(q))) || '',evidenceId:e.id}))
      const policy = { dailyQuota:importMode?100000:50 }
      const result = remember(store, {...input,at,sources}, {sessionId,now:importMode?Date.parse(observedAt):Date.now(),tokenize:tokenizer,policy:{dailyQuota:policy.dailyQuota},projectId:input.projectId,source:sources[0]})
      if (!result.ok) throw new Error(`${input.factKey||'未命名事实'}: ${result.message || result.code || '记忆写入失败'}`)
      const m=result.memory
      const first = m.firstObservedAt || m.validFrom || (result.reinforced ? m.createdAt : observedAt)
      m.firstObservedAt = new Date(Math.min(Date.parse(first),Date.parse(observedAt))).toISOString()
      m.validFrom = m.firstObservedAt
      m.lastConfirmedAt = new Date(Math.max(Date.parse(m.lastConfirmedAt||observedAt),Date.parse(observedAt))).toISOString()
      m.sources = [...new Map([...(m.sources||[]),...sources].map(s=>[`${s.sessionId}:${s.messageId}`,s])).values()]
      m.evidenceIds = [...new Set([...(m.evidenceIds||[]),...evidenceIds])]
      m.observedAt = m.lastConfirmedAt; m.recordedAt = new Date().toISOString()
      m.evidenceStatus = input.evidenceStatus || (evidence.some(e=>e.role==='user'||e.role==='user_instruction')?'user_stated':'assistant_reported')
      m.confidence = input.confidence || 'medium'
      m.related = [...new Set([...(m.related||[]),...(input.related||input.aliases||[])].map(x=>redact(String(x)).slice(0,40)))].slice(0,12)
      m.pinned = Boolean(input.pinned && input.scope==='global' && ['preference','fact'].includes(input.kind) && evidence.some(e=>e.role==='user'||e.role==='user_instruction'))
      if (input.uncertainty) m.uncertainty = redact(input.uncertainty).slice(0,300)
      if (m.factKey) {
        const versions=store.memories.filter(x=>x.factKey===m.factKey&&x.subject===m.subject&&(x.scope||'global')===m.scope&&(x.projectId||null)===(m.projectId||null))
          .sort((a,b)=>Date.parse(a.validFrom||a.createdAt)-Date.parse(b.validFrom||b.createdAt))
        for(let i=0;i<versions.length;i++) {
          const row=versions[i],next=versions[i+1]
          row.supersedes=i?[versions[i-1].id]:[]
          if(next) {row.supersededBy=next.id;row.supersededAt=next.validFrom||next.createdAt}
          else {delete row.supersededBy;delete row.supersededAt}
        }
      }
      return {ok:true,id:m.id,reinforced:result.reinforced,text:m.text}
      })
      for(const thread of reviewedThreads||[]) {
        const id=typeof thread==='string'?thread:thread.thread_id
        this.db.prepare('INSERT INTO reviews VALUES (?,?,?,?) ON CONFLICT(thread_id) DO UPDATE SET snapshot_hash=excluded.snapshot_hash,reviewed_at=excluded.reviewed_at,detail=excluded.detail').run(id,reviewHash||'',new Date().toISOString(),JSON.stringify(thread))
      }
      return results
    })
  }
  search(query, {projectId,cwd,limit=8,asOf}={}) {
    const named=this.namedProjects(query)
    const primary=projectId || (named.length===1?named[0]:named.length?null:this.projectFor(cwd))
    if (asOf && !Number.isFinite(Date.parse(asOf))) throw new Error('查询时间无效')
    let store=this.get('store')
    if (asOf) {
      const when=Date.parse(asOf)
      store={...store,memories:store.memories.filter(m=>Date.parse(m.validFrom||m.createdAt)<=when).map(m=>m.supersededAt&&Date.parse(m.supersededAt)>when?{...m,supersededBy:null}:m)}
    }
    const config={policy:{maxItems:Math.min(20,limit),maxChars:5000,stableMax:Math.min(20,limit)}}
    const now=asOf?Date.parse(asOf):Date.now()
    const scoped=recall(store,query,now,config,tokenizer,undefined,{projectId:primary})
    let selected=scoped.selected
    const across=named.length>1 || /跨项目|各(?:个)?项目|哪些项目|其他项目|别的项目|多个项目|之前那个项目/.test(query)
    const strongLocal=selected.some(row=>row.grounded && row.C>=0.55 && (!primary || row.m.projectId===primary))
    if (!projectId && (across || !primary || !strongLocal)) {
      const wide=recall(store,query,now,config,tokenizer,undefined,{projectId:primary,expand:true,named,across})
      if (wide.selected.some(row=>row.m.projectId && row.m.projectId!==primary)) selected=wide.selected
    }
    return selected.map(({m,P})=>({id:m.id,text:m.text,kind:m.kind,scope:m.scope||'global',projectId:m.projectId||null,...(m.projectId && m.projectId!==primary?{crossProject:true}:{}),eventAt:m.at,observedAt:m.observedAt||m.createdAt,evidenceStatus:m.evidenceStatus||'legacy_unverified',uncertainty:m.uncertainty||null,evidenceIds:m.evidenceIds||[],score:P}))
  }
  forget(id) {
    return this.transaction('forget', store=>{
      if (!store.memories.some(m=>m.id===id)) throw new Error('请按明确ID忘记；不模糊删除')
      return forget(store,id,tokenizer)
    })
  }
  restore(id) { return this.transaction('restore',store=>restore(store,id)) }
  checkpoint(sessionId,promptId,detail='') {
    if (!sessionId || !promptId) throw new Error('缺少当前会话或promptId')
    const turn=this.db.prepare('SELECT * FROM turns WHERE session_id=?').get(sessionId)
    if (!turn || turn.prompt_id!==promptId) throw new Error('检查点不属于当前用户轮次')
    this.db.prepare('INSERT INTO checkpoints VALUES (?,?,?,?) ON CONFLICT(session_id) DO UPDATE SET prompt_id=excluded.prompt_id,reviewed_at=excluded.reviewed_at,detail=excluded.detail').run(sessionId,promptId,new Date().toISOString(),redact(detail).slice(0,500))
    return {ok:true}
  }
  status() {
    const store=this.get('store')
    return {version:pluginVersion,active:store.memories.filter(x=>!x.supersededBy).length,superseded:store.memories.filter(x=>x.supersededBy).length,deleted:store.deleted.length,evidence:this.db.prepare('SELECT count(*) AS n FROM evidence').get().n,reviewedThreads:this.db.prepare('SELECT count(*) AS n FROM reviews').get().n,projects:this.get('projects')}
  }
}
