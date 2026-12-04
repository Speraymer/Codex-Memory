import { readFileSync, readdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { createHash } from 'node:crypto'
import { MemoryStore } from './store.mjs'
import { reviewGaps } from './review.mjs'
import { replay } from './extraction.mjs'
import { recoverThread } from './history.mjs'

const [command,...args]=process.argv.slice(2)
const store=new MemoryStore(undefined,{readOnly:command==='review-gaps' || ['replay','recover-thread'].includes(command) && !args.includes('--apply')})
try {
  let result
  if(command==='status') result=store.status()
  else if(command==='review-gaps') {
    if(args.length!==2 || args[0]!=='--since')throw new Error('review-gaps --since ISO')
    result=reviewGaps(store,args[1])
  }
  else if(command==='extraction-status') result=store.db.prepare('SELECT status,reason,count(*) AS count FROM extraction_jobs GROUP BY status,reason').all()
  else if(command==='recover-thread') {
    if(!args[0] || args.length>2 || args[1] && args[1]!=='--apply') throw new Error('recover-thread ID [--apply]')
    result=recoverThread(store,args[0],{apply:args[1]==='--apply'})
  }
  else if(command==='replay') {
    const [flag,value,mode]=args
    if(!['--thread','--since','--id'].includes(flag)||!value||mode&&mode!=='--apply'||args.length>3) throw new Error('replay (--thread ID | --since ISO | --id evidence ID) [--apply]')
    result=replay(store,{[flag.slice(2)]:value,apply:mode==='--apply'})
  }
  else if(command==='search') result=store.search(args[0]||'',{projectId:args[1]})
  else if(command==='evidence') result=store.searchEvidence(args[0]||'',{threadId:args[1],limit:20})
  else if(command==='configure-projects') {
    const projects=JSON.parse(readFileSync(args[0],'utf8'))
    if(!Array.isArray(projects)||projects.some(p=>!p.id||!Array.isArray(p.roots))) throw new Error('项目列表格式无效')
    store.put('projects',projects);result={ok:true,projects:projects.length}
  } else if(command==='import-evidence') {
    let count=0,threads=0
    const files=readdirSync(args[0]).filter(f=>f.endsWith('.json'))
    store.db.exec('BEGIN IMMEDIATE')
    try {
      for(const name of files) {
        const thread=JSON.parse(readFileSync(join(args[0],name),'utf8'))
        if(!['root_conversation','history_only_unknown_root_or_fork'].includes(thread.kind)) continue
        const projectId=store.projectFor(thread.cwd)
        for(const message of thread.messages||[]) {
          if(message.duplicate_source) continue
          store.addEvidence({...message,confirmed_root:thread.kind==='root_conversation',source_kind:message.role==='user'?'user':'assistant',project_id:projectId});count++
        }
        threads++
      }
      store.db.exec('COMMIT')
    } catch(error) {store.db.exec('ROLLBACK');throw error}
    result={ok:true,threads,messages:count}
  } else if(command==='import-reviewed') {
    const batch=JSON.parse(readFileSync(args[0],'utf8'))
    const hash=createHash('sha256').update(readFileSync(args[0])).digest('hex')
    result=store.saveMany(batch.memories,{importMode:true,reviewedThreads:batch.reviewed_threads||[],reviewHash:hash})
  } else if(command==='export') {
    const data={version:1,exportedAt:new Date().toISOString(),store:store.get('store'),projects:store.get('projects'),status:store.status()}
    writeFileSync(args[0],JSON.stringify(data,null,2));result={ok:true,path:args[0]}
  } else throw new Error('Commands: status, search, evidence, extraction-status, recover-thread, replay, configure-projects, import-evidence, import-reviewed, export')
  console.log(JSON.stringify(result,null,2))
} finally {store.close()}
