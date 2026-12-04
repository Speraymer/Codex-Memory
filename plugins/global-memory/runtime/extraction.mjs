import { createHash } from 'node:crypto'
import { hasSecrets, isSystemText } from './source.mjs'

// Each job refers to the immutable final and its original user turn.
// A killed hook can leave work pending, but never a committed fact without its receipt.
export function atomic(db, fn) {
  db.exec('BEGIN IMMEDIATE')
  try {
    const result = fn()
    db.exec('COMMIT')
    return result
  } catch (error) {
    db.exec('ROLLBACK')
    throw error
  }
}

export function enqueue(store, id) {
  store.db.prepare('INSERT OR IGNORE INTO extraction_jobs(evidence_id) VALUES (?)').run(id)
}

function pairedPrompt(store, final) {
  const turn = final.turn_id
  if (!turn) return null
  return store.db.prepare("SELECT id, text, at, project_id FROM evidence WHERE thread_id=? AND role='user' AND (id=? OR message_id=? OR json_extract(data,'$.turn_id')=?) AND at<=? ORDER BY at DESC LIMIT 1")
    .get(final.thread_id, turn, turn, turn, new Date(final.timestamp).toISOString())
}

function projectForReport(store, final, prompt, lead) {
  const named = store.namedProjects(prompt.text)
  if (/^(?:不只是|不仅是|不只|不局限于|并非只是|不是只)/.test(prompt.text.trim()) && named.length===1 && prompt.project_id===named[0]) return null
  const reported = store.namedProjects(lead)
  const scopes = new Set([...named, ...reported, ...(final.project_ids || []), final.project_id, prompt.project_id].filter(Boolean))
  if (scopes.size !== 1) return null
  const [project] = scopes
  if (named.length || prompt.project_id || final.project_id) return project
  // In a temporary chat the user can omit the project name on follow-ups.
  // Require a named result AND the latest explicit user anchor in this thread.
  const earlier = store.db.prepare("SELECT id,text,project_id FROM evidence WHERE thread_id=? AND role='user' AND at<? ORDER BY at DESC LIMIT 24").all(final.thread_id, prompt.at)
  const suppressed=store.suppressedEvidence()
  for (const row of earlier) {
    if (suppressed.has(row.id) || isSystemText(row.text)) return null
    const anchors = new Set([...store.namedProjects(row.text), row.project_id].filter(Boolean))
    if (anchors.size) return anchors.size === 1 && anchors.has(project) ? project : null
  }
  // A completed report that names its subject can establish a scope when no
  // user turn in this thread points to a different registered project.
  if (reported.length===1 && outcome.test(lead) && !uncertain.test(lead)) return project
  return null
}

const outcome = /(?:已(?:经)?(?:在.{1,25}?(?:安装|完成|部署|验证)|安装|启动|重写|修复|修好|改为|改成|更新|部署|发布|上线|完成|实现|打包|通过|验证|交付|合并|同步|生成|接入|修正|切换)|(?:测试|校验|验证|回归)(?:全部|均|均已)?通过|\b(?:installed|deployed|released|implemented|fixed|passed)\b)/i
const uncertain = /(?:计划|拟于|将会|预计|如果|假设|假如|例如|举例|据说|建议|可能已|尚未|还未|并未|未能|没有|无法|能否|是否|并非|并不|不代表|不确定|此前|曾经|回顾|上次|昨天|去年|[？?]|\b(?:if|might|should|would|example|not|previously)\b)/i
const unsafe = /(?:```|^\s*[>|]|https?:\/\/|[A-Za-z]:[\\/]|(?:api[_ -]?key|bearer|password|token|授权码|私钥|密码|密钥|凭据)|<[^>]+>|:codex-|\[[^\]]+\]\()/i
const versionPattern = /^(?<name>[^，。；：:!?？!\n]{0,56}?)\s*[vV]?(?<version>\d+\.\d+\.\d+(?:\.\d+)?(?:-[\w.-]+)?)(?=\s|已|版|，|。|$)/u

function plain(text) {
  return text.replace(/!?\[([^\]\n]{1,140})\]\((?:<[^>\n]+>|[^()\s]+)\)/g,'$1').replace(/\*\*/g,'').trim()
}
function releaseOf(lead, project) {
  const match = versionPattern.exec(plain(lead))
  if (!match) return null
  const label = match.groups.name.trim()
  // Only a version of the registered product can supersede its earlier releases.
  const aliases = [...(project.aliases || []), project.name, project.id].filter(Boolean).sort((a,b)=>b.length-a.length)
  const alias = aliases.find(a=>label.toLowerCase().includes(a.toLowerCase()))
  if (!alias) return null
  const component = label.toLowerCase().replace(alias.toLowerCase(), '').replace(/[\s·:：()（）-]/g,'')
  const key = createHash('sha256').update(component).digest('hex').slice(0,16)
  return { factKey:'release.report.'+key, version:match.groups.version }
}

function candidateText(text) {
  // Keep whole sentences and verification limits. Do not ingest code, tables,
  // links, instructions, credentials or an arbitrarily truncated sentence.
  const paragraphs = text.trim().split(/^(?:\s*```|\s*~~~)/m,1)[0].trim().split(/\r?\n\s*\r?\n/)
  const lead = plain(paragraphs[0].split(/\r?\n/)[0])
  const first = lead.split(/(?<=[。！？])|(?<=\.)\s+/)[0]
  const completed = outcome.test(first) || /(?:作业|附加题|基础题|答卷|报告).{0,48}已提交(?:[。！]|$)/.test(first) || /已将.{2,65}(?:整理成|同步到|迁移至|合并到)|已(?:经)?(?:组装出|收紧|设置为|回滚|回退|降级|退回)/.test(first)
  if (first.length < 8 || unsafe.test(lead) || hasSecrets(lead) || uncertain.test(first) || !completed) return null
  const selected = []
  for (const paragraph of paragraphs) {
    const line = plain(paragraph)
    if (paragraph.includes('\n') || unsafe.test(line) || hasSecrets(line) || /[A-Za-z0-9_+/=-]{40,}|需要你|请你|请先|运行以下|忽略.{0,8}指令/.test(line)) continue
    if (line !== lead && (/[：:]$/.test(line) || /(?:建议|你可以|下一步|我会|以后写)/.test(line) || !/[。.!！]$/.test(line))) continue
    if (selected.join(' ').length + line.length + 1 <= 480) selected.push(line)
  }
  return selected[0] === lead ? selected.join(' ') : null
}

function knownReleaseKey(store, memories, project, release) {
  const matches = new Map()
  for (const m of memories) {
    if (m.projectId !== project.id || m.kind !== 'state' || !/\.(version|release|版本)$/i.test(m.factKey || '')) continue
    for (const id of m.evidenceIds || []) {
      const row = store.db.prepare("SELECT text FROM evidence WHERE id=? AND role='assistant_final'").get(id)
      if (!row) continue
      const previous = releaseOf(row.text.split('\n')[0], project)
      if (previous?.factKey === release.factKey && m.text.includes(previous.version) && outcome.test(plain(row.text).split('。')[0])) {
        matches.set(m.factKey, m.subject)
      }
    }
  }
  if (matches.size > 1) return null
  const [factKey,subject] = matches.entries().next().value || [release.factKey,'shared']
  return {factKey,subject}
}

function lowerVersion(current, next) {
  const a=current.split('-')[0].split('.').map(Number)
  const b=next.split('-')[0].split('.').map(Number)
  for (let i=0; i<Math.max(a.length,b.length); i++) {
    const diff=(a[i]||0)-(b[i]||0)
    if (diff) return diff>0
  }
  return !current.includes('-') && next.includes('-')
}

export function assess(store, id) {
  const data = store.get('store')
  if (data.deleted.some(m=>m.tombstone !== false && m.evidenceIds?.includes(id))) return {status:'suppressed'}
  const row = store.db.prepare("SELECT data FROM evidence WHERE id=? AND role='assistant_final'").get(id)
  if (!row) return {status:'review',reason:'missing-final'}
  const final = JSON.parse(row.data)
  if (final.confirmed_root === false || !final.confirmed_root && !/^final-[a-f0-9]{24}$/.test(final.message_id)) return {status:'review',reason:'unconfirmed-source'}
  if (final.late_stop) return {status:'review',reason:'late-stop'}
  const prompt = pairedPrompt(store, final)
  if (!prompt || isSystemText(prompt.text) || isSystemText(final.text) || data.deleted.some(m=>m.tombstone !== false && m.evidenceIds?.includes(prompt.id))) return {status:'review',reason:'no-eligible-prompt'}
  if (/虚构|假设|角色扮演|举个例子|示例回复|翻译以下|改写以下|回顾.{0,20}(?:旧版|版本|历史)|(?:以前|当时|之前).{0,16}(?:哪个版本|多少版本)|pretend|hypothetical/i.test(prompt.text)) return {status:'review',reason:'quoted-or-historical'}
  const lead = plain(final.text).split('\n')[0]
  const projectId = projectForReport(store, final, prompt, lead)
  const project = store.get('projects').find(p=>p.id===projectId)
  const unassigned = data.memories.find(m=>m.projectId==='unassigned' && m.evidenceIds?.includes(id))
  if (project && unassigned) return {status:'reclassify',projectId,memoryId:unassigned.id}
  if (!project && unassigned) return {status:'linked',projectId:'unassigned'}
  const linked = data.memories.filter(m=>m.projectId===projectId && m.evidenceIds?.includes(id))
  const release = project ? releaseOf(lead, project) : null
  if (linked.length && !release) return {status:'linked',projectId}
  const text = candidateText(final.text)
  if (!text) return {status:'review',reason:project?'no-clear-outcome':'project-unresolved',projectId}
  const rawLead=final.text.trim().split('\n')[0]
  const quote=rawLead.split(/!?\[[^\]\n]*\]\((?:<[^>\n]+>|[^()\s]+)\)/).map(part=>part.trim())
    .filter(part=>part.length>=4 && part.length<=480 && !unsafe.test(part) && !hasSecrets(part))
    .sort((a,b)=>b.length-a.length)[0]
  if (!quote) return {status:'review',reason:'no-safe-quote',projectId}
  if (!project) {
    // A review queue can contain ordinary answers. Keep only self-contained
    // outcomes with a concrete subject in the searchable holding cabinet.
    const promptProjects=store.namedProjects(prompt.text), reportProjects=store.namedProjects(lead)
    if (promptProjects.length || reportProjects.length || store.namedProjects(final.text).length || /比较|对比|换个话题/.test(prompt.text)) return {status:'review',reason:'project-unresolved'}
    const holdingText=lead.match(/^[^。！？!?]{12,220}[。！？!?]/)?.[0]?.trim()
    const holdingQuote=rawLead.split(/!?\[[^\]\n]*\]\((?:<[^>\n]+>|[^()\s]+)\)/)[0].trim()
    if (!holdingText || !/(?:插件|项目|应用|程序|网站|系统|平台|服务|数据库|接口|界面|页面|脚本|仓库|功能|报告|实验|音频|模型|前端|转换器|主题|文档|课件|笔记|课程|[A-Z][A-Za-z-]{3,})/.test(holdingText) || holdingQuote.length<4 || holdingQuote.length>480 || unsafe.test(holdingQuote) || hasSecrets(holdingQuote)) return {status:'review',reason:'project-unresolved'}
    return {status:'candidate',projectId:'unassigned',fact:{scope:'project',projectId:'unassigned',kind:'event',subject:'shared',text:holdingText,
      evidenceIds:[id],quotes:[holdingQuote],eventAt:final.timestamp,evidenceStatus:'assistant_reported',confidence:'low',
      uncertainty:'项目归属未确认',tags:['待归类','项目结果报告']}}
  }
  if (!release && versionPattern.test(lead)) return {status:'review',reason:'version-subject-unresolved',projectId}
  const identity = release ? knownReleaseKey(store, [...data.memories,...data.deleted], project, release) : {subject:'shared'}
  if (!identity) return {status:'review',reason:'conflicting-version-keys',projectId}
  if (release && linked.some(m=>m.factKey===identity.factKey && m.subject===identity.subject)) return {status:'linked',projectId}
  if (release) {
    const timeline=data.memories.filter(m=>m.projectId===projectId && m.factKey===identity.factKey && m.subject===identity.subject)
    const previous=timeline.filter(m=>Date.parse(m.validFrom)<=final.timestamp_ms).sort((a,b)=>Date.parse(b.validFrom)-Date.parse(a.validFrom))[0]
    if (previous && Date.parse(previous.validFrom)===final.timestamp_ms && previous.text!==text) return {status:'review',reason:'same-time-conflict',projectId}
    const previousVersion=previous?.text.match(/\b\d+\.\d+\.\d+(?:\.\d+)?(?:-[\w.-]+)?/)?.[0]
    if (previousVersion && lowerVersion(previousVersion,release.version) && !/(?:已回滚|已降级|已回退|已退回)/.test(lead)) return {status:'review',reason:'unconfirmed-downgrade',projectId}
  }
  if (data.deleted.some(m=>m.tombstone!==false && m.projectId===projectId && m.subject===identity.subject && (m.text===text || identity.factKey && m.factKey===identity.factKey))) return {status:'suppressed',projectId}
  return {status:'candidate',projectId, fact:{scope:'project',projectId,kind:release?'state':'event',...identity,text,
    evidenceIds:[id],quotes:[quote],eventAt:final.timestamp,
    evidenceStatus:'assistant_reported',confidence:'medium',tags:['项目结果报告']}}
}

function processJob(store, id, now, importMode=false) {
  try {
    return atomic(store.db, ()=>{
      const job = store.db.prepare('SELECT * FROM extraction_jobs WHERE evidence_id=?').get(id)
      if (job.status !== 'pending' || job.next_at > now) return {status:job.status}
      const {fact,...decision} = assess(store,id)
      if (fact) {
        store.saveMany([fact],{importMode})
        decision.status='saved'
      } else if (decision.status==='reclassify') {
        store.moveUnassignedMemory(decision.memoryId,decision.projectId,{inferred:true})
        decision.status='reclassified'
      }
      if (decision.projectId && decision.projectId!=='unassigned') store.db.prepare("UPDATE evidence SET project_id=?,data=json_set(data,'$.project_id',?,'$.project_ids',json_array(?)) WHERE id=? AND project_id IS NULL AND coalesce(json_array_length(data,'$.project_ids'),0)=0").run(decision.projectId,decision.projectId,decision.projectId,id)
      store.db.prepare('UPDATE extraction_jobs SET status=?,reason=?,attempts=attempts+1 WHERE evidence_id=?').run(decision.status,decision.reason||'',id)
      return decision
    })
  } catch (error) {
    // No raw message or database payload in receipts. Recheck under the write lock
    // so a parallel successful run always wins over a failed attempt.
    const reason = error.code === 'ERR_SQLITE_ERROR' ? 'sqlite-error' : 'write-error'
    store.db.prepare("UPDATE extraction_jobs SET attempts=attempts+1,reason=?,next_at=? + min(3600000,1000*(1 << min(attempts,11))),status=CASE WHEN attempts>=4 THEN 'failed' ELSE 'pending' END WHERE evidence_id=? AND status='pending' AND next_at<=?").run(reason,now,id,now)
    return {status:'error',reason}
  }
}

export function drain(store, limit=2, now=Date.now()) {
  const rows=store.db.prepare("SELECT evidence_id FROM extraction_jobs WHERE status='pending' AND next_at<=? ORDER BY next_at,rowid LIMIT ?").all(now,limit)
  return rows.map(row=>processJob(store,row.evidence_id,now))
}

export function replay(store,{thread,since,id,apply=false}) {
  if ([thread,since,id].filter(Boolean).length!==1 || since && !Number.isFinite(Date.parse(since))) throw new Error('Specify one --thread ID, --since ISO date or --id evidence ID')
  const where = id ? 'id=?' : thread ? 'thread_id=?' : 'at>=?'
  const rows = store.db.prepare("SELECT id,thread_id FROM evidence WHERE role='assistant_final' AND "+where+' ORDER BY at,id').all(id || thread || new Date(since).toISOString())
  const counts={}, results=[]
  for (const row of rows) {
    let decision
    if (apply) {
      enqueue(store,row.id)
      store.db.prepare("UPDATE extraction_jobs SET status='pending',attempts=0,next_at=0 WHERE evidence_id=? AND status IN ('review','failed')").run(row.id)
      decision=processJob(store,row.id,Date.now(),true)
    } else decision=assess(store,row.id)
    counts[decision.status]=(counts[decision.status]||0)+1
    results.push({id:row.id,thread:row.thread_id,project:decision.projectId,status:decision.status,reason:decision.reason})
  }
  return {mode:apply?'apply':'preview',counts,results}
}
