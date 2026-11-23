import { DatabaseSync } from 'node:sqlite'
import { readdirSync } from 'node:fs'
import { join } from 'node:path'
import { homedir } from 'node:os'
import { atomic, enqueue } from './extraction.mjs'
import { isSystemText } from './source.mjs'

function openIndex(home, stem) {
  const files=readdirSync(home).filter(name=>new RegExp('^'+stem+'_[0-9]+\\.sqlite$').test(name))
  files.sort((a,b)=>a.localeCompare(b,'en',{numeric:true}))
  if (!files.length) throw new Error('Native history index unavailable: '+stem)
  return new DatabaseSync(join(home,files.at(-1)),{readOnly:true})
}

// The host databases are read-only. Import only the designated final and its
// user turn from an eligible root chat, never tools, commentary or system data.
export function recoverThread(store,thread,{apply=false,home=process.env.CODEX_HOME || join(homedir(),'.codex')}={}) {
  const state=openIndex(home,'state')
  let owner
  try {
    owner=state.prepare("SELECT cwd FROM threads WHERE id=? AND source IN ('vscode','cli','exec') AND memory_mode='enabled' AND agent_path IS NULL AND agent_role IS NULL AND attached_thread_parent_id IS NULL AND NOT EXISTS(SELECT 1 FROM thread_spawn_edges WHERE child_thread_id=threads.id)").get(thread)
  } finally { state.close() }
  if (!owner) throw new Error('Thread is unavailable or not an eligible root chat')

  const history=openIndex(home,'thread_history')
  let turns
  try {
    turns=history.prepare("SELECT t.turn_id,t.completed_at,u.item_id AS uid,u.created_at_ms AS user_at,u.item_json AS prompt,f.item_id AS fid,f.completed_at_ms,f.created_at_ms,f.item_json AS final FROM thread_turns t JOIN thread_items u ON (u.thread_id,u.turn_id,u.item_id)=(t.thread_id,t.turn_id,t.first_user_item_id) JOIN thread_items f ON (f.thread_id,f.turn_id,f.item_id)=(t.thread_id,t.turn_id,t.final_agent_item_id) WHERE t.thread_id=? AND t.status='completed' AND (t.root_turn_id IS NULL OR t.root_turn_id=t.turn_id) AND u.item_type='userMessage' AND f.item_type='agentMessage' ORDER BY t.rollout_ordinal").all(thread)
  } finally { history.close() }

  const counts={present:0,missing:0,recovered:0,ineligible:0}
  for (const turn of turns) {
    const user=JSON.parse(turn.prompt), final=JSON.parse(turn.final)
    const prompt=(user.content||[]).filter(part=>part.type==='text').map(part=>part.text).join('\n').trim()
    if (final.phase!=='final_answer' || !final.text?.trim() || !prompt || isSystemText(prompt) || isSystemText(final.text)) {counts.ineligible++;continue}
    const reconcile=()=>{
      const userRow=store.db.prepare("SELECT id,project_id FROM evidence WHERE thread_id=? AND role='user' AND (message_id IN (?,?) OR json_extract(data,'$.turn_id')=?) ORDER BY at DESC LIMIT 1").get(thread,turn.uid,turn.turn_id,turn.turn_id)
      const present=store.db.prepare("SELECT 1 FROM evidence WHERE thread_id=? AND role='assistant_final' AND (message_id=? OR json_extract(data,'$.turn_id') IN (?,?,?))").get(thread,turn.fid,turn.turn_id,turn.uid,userRow?.id||'')
      if (present) {counts.present++;return}
      if (!apply) {counts.missing++;return}

      const projectId=userRow?.project_id || store.projectForQuery(prompt,owner.cwd)
      const promptId=userRow?.id || store.addEvidence({thread_id:thread,message_id:turn.uid,turn_id:turn.turn_id,timestamp:new Date(turn.user_at).toISOString(),role:'user',text:prompt,source_kind:'user',project_id:projectId,confirmed_root:true})
      const at=turn.completed_at_ms || turn.completed_at*1000 || turn.created_at_ms
      const id=store.addEvidence({thread_id:thread,message_id:turn.fid,turn_id:promptId,timestamp:new Date(at).toISOString(),role:'assistant_final',source_kind:'assistant',project_id:projectId,text:final.text,confirmed_root:true})
      enqueue(store,id)
      counts.recovered++
    }
    if (apply) atomic(store.db,reconcile)
    else reconcile()
  }
  return {thread,mode:apply?'apply':'preview',...counts}
}
