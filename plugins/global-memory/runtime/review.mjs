import { hasSecrets, isSystemText } from './source.mjs'

export function reviewGaps(store,since) {
  if(!Number.isFinite(Date.parse(since)))throw new Error('需要明确的起始日期')
  const data=store.get('store')
  const hidden=store.suppressedEvidence()
  const linked=new Set(data.memories.flatMap(m=>m.evidenceIds||[]))
  const results=[]
  for(const row of store.db.prepare(`SELECT e.id,e.role,e.text,j.reason,j.status
    FROM evidence e LEFT JOIN extraction_jobs j ON j.evidence_id=e.id
    WHERE at>=? AND e.role IN ('user','assistant_final') ORDER BY at,id`).iterate(new Date(since).toISOString())){
    if(hidden.has(row.id)||isSystemText(row.text))continue
    const reason=row.role==='user' ? (!linked.has(row.id)&&currentReviewHint(row.text)?'user-cue':null)
      : !row.status ? 'no-receipt' : ['failed','pending','review'].includes(row.status) ? row.reason||row.status : null
    if(reason)results.push({id:row.id,reason,linked:linked.has(row.id)})
  }
  return {counts:results.reduce((c,r)=>({...c,[r.reason]:(c[r.reason]||0)+1}),{}),results}
}

// These hints ask the current agent to interpret the original evidence. They
// neither assign a project nor promote a quoted instruction into a preference.
export function currentReviewHint(text) {
  if (isSystemText(text) || hasSecrets(text) || /已隐藏凭据|REDACTED|app-generated request/i.test(text)) return ''
  const request = text.split('## My request:').at(-1).trim()
  if (/^(?:# AGENTS\.md|<)|```|^\s*>/m.test(request)) return ''
  if (!/以后|今后|一律|默认|每次|长期|我负责|我.{0,4}决定|记住|统一使用|都要/.test(request)) return ''
  return '当前用户原话含偏好、职责或决定的线索。结合整句判断适用范围，核对已有记忆；仅对明确且值得复用的遗漏按原话保存。'
}

export function previousReviewHint(store,sessionId,previousPrompt,currentProject) {
  if (!previousPrompt) return ''
  const row=store.db.prepare(`SELECT f.id, f.text, f.project_id, j.status,j.reason, p.project_id AS prompt_project
    FROM evidence f JOIN extraction_jobs j ON j.evidence_id=f.id
    JOIN evidence p ON p.id=? AND p.thread_id=f.thread_id AND p.role='user'
    WHERE f.thread_id=? AND f.role='assistant_final' AND json_extract(f.data,'$.turn_id')=p.id
    AND json_extract(f.data,'$.confirmed_root')=1 AND
    ((j.status='review' AND j.reason IN ('no-clear-outcome','project-unresolved')) OR j.status IN ('saved','linked')) LIMIT 1`).get(previousPrompt,sessionId)
  if (!row || [row.project_id,row.prompt_project].some(p=>p && currentProject && p!==currentProject)) return ''
  const hidden=store.suppressedEvidence()
  if (hidden.has(row.id) || hidden.has(previousPrompt) || isSystemText(row.text) || hasSecrets(row.text)) return ''
  if (!/已(?:经|完成|修复|上线|提交|验证|通过|核对|安装)|实测|未验证|待验证|尚未|留出|回执|逐字节|对照测试/.test(row.text)) return ''
  let reason=row.reason
  if(row.status!=='review'){
    const limits=row.text.split(/[。！？\n]/).map(s=>s.trim()).filter(s=>s.length>=5 && /未验证|尚未|未实测|仅验证|未确认/.test(s))
    if(!limits.length)return ''
    const linked=store.get('store').memories.filter(m=>m.evidenceIds?.includes(row.id))
    if(!limits.some(line=>!linked.some(m=>m.text.includes(line))))return ''
    reason='已有关联，验证边界待核对'
  }
  return `上轮正式回复有待核对的内容（${reason}）。需要承接该工作时，用 memory_evidence 核对 ${previousPrompt} 和 ${row.id}，逐项检查结果、决定和验证边界是否已有对应记忆。项目归属以原轮为准。无需为审阅另发消息。`
}
