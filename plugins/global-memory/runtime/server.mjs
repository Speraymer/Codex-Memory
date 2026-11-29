import { createInterface } from 'node:readline'
import { MemoryStore } from './store.mjs'

const object = properties=>({type:'object',properties,additionalProperties:false})
const string = {type:'string'}
const tools = [
  {name:'memory_project_list',description:'列出已注册项目ID、固定根目录和明确别名，供项目记忆选择作用域。',inputSchema:object({}),annotations:{readOnlyHint:true}},
  {name:'memory_project_register',description:'注册或更新项目记忆作用域。仅填写用户实际项目的固定目录与明确项目名，不能把普通聊天临时目录、整个工作区或磁盘注册为单一项目；没有固定目录可传空roots并按明确项目名检索。',inputSchema:{...object({id:string,name:string,roots:{type:'array',items:string,maxItems:12},aliases:{type:'array',items:string,maxItems:16}}),required:['id','roots','aliases']},annotations:{readOnlyHint:false,destructiveHint:false,idempotentHint:true}},
  {name:'memory_search',description:'优先检索当前项目及全局记忆，必要时按内容跨项目补查。cwd 提供当前工作目录，显式 projectId 将结果限定在指定项目及全局。跨项目结果保留来源项目，工程状态需核对时间和证据等级。',inputSchema:object({query:string,projectId:string,cwd:string,limit:{type:'integer',minimum:1,maximum:20},asOf:string}),annotations:{readOnlyHint:true}},
  {name:'memory_evidence',description:'读取记忆原始证据；可按ids读取，或query/threadId查历史。只含用户消息与助手正式最终回复，均已脱敏。',inputSchema:object({ids:{type:'array',items:string},query:string,threadId:string,projectId:string,limit:{type:'integer'}}),annotations:{readOnlyHint:true}},
  {name:'memory_remember',description:'保存或更新有原始消息证据的独立事实。稳定用户事实不按时间衰减；项目事件必须带事件时间。先读证据，不能把助手推测写成用户事实。',inputSchema:{...object({sessionId:string,memories:{type:'array',maxItems:100,items:{type:'object',required:['text','kind','subject','scope','evidenceIds'],properties:{text:string,kind:{enum:['fact','preference','relationship','commitment','state','event']},subject:{enum:['user','self','relationship','shared','world']},scope:{enum:['global','project']},projectId:string,factKey:string,eventAt:string,evidenceIds:{type:'array',items:string,minItems:1},quotes:{type:'array',items:string},tags:{type:'array',items:string},related:{type:'array',items:string,maxItems:12},importance:{type:'number',minimum:0,maximum:1},confidence:{enum:['high','medium','low']},evidenceStatus:{enum:['user_stated','assistant_reported','user_confirmed']},uncertainty:string,pinned:{type:'boolean'}},additionalProperties:false}}}),required:['memories']},annotations:{readOnlyHint:false,destructiveHint:false,idempotentHint:true}},
  {name:'memory_reclassify',description:'把待归类柜中一条现行记忆移入已登记的项目；需提供能明确指向该项目的原话证据ID。保留原记忆ID和事实时间。',inputSchema:{...object({id:string,projectId:string,evidenceIds:{type:'array',items:string,minItems:1,maxItems:20}}),required:['id','projectId','evidenceIds']},annotations:{readOnlyHint:false,destructiveHint:false,idempotentHint:true}},
  {name:'memory_forget',description:'按明确ID软删除记忆，并留下防止自动重新写入的标记；可以恢复。',inputSchema:{...object({id:string}),required:['id']},annotations:{readOnlyHint:false,destructiveHint:false,idempotentHint:true}},
  {name:'memory_restore',description:'恢复明确ID的软删除记忆；不会覆盖另一条现行事实。',inputSchema:{...object({id:string}),required:['id']},annotations:{readOnlyHint:false,destructiveHint:false}},
  {name:'memory_checkpoint',description:'可选的记忆审阅检查点，用于显式审计。普通对话无需逐轮调用；Stop静默归档，不等待检查点。',inputSchema:{...object({sessionId:string,promptId:string,detail:string}),required:['sessionId','promptId']},annotations:{readOnlyHint:false,destructiveHint:false,idempotentHint:true}}
]
const store=new MemoryStore()
const respond = value=>process.stdout.write(JSON.stringify(value)+'\n')
async function request(m) {
  if (m.id===undefined) return
  try {
    let result
    if (m.method==='initialize') result={protocolVersion:'2024-11-05',capabilities:{tools:{}},serverInfo:{name:'global_memory',version:'1.0.2'}}
    else if (m.method==='ping') result={}
    else if (m.method==='tools/list') result={tools}
    else if (m.method==='tools/call') {
      const args=m.params?.arguments||{},name=m.params?.name
      let value
      if(name==='memory_project_list') value=store.get('projects')
      else if(name==='memory_project_register') value=store.registerProject(args)
      else if(name==='memory_search') value=store.search(args.query||'',args)
      else if(name==='memory_evidence') value=args.ids?store.evidence(args.ids):store.searchEvidence(args.query||'',args)
      else if(name==='memory_remember') value=store.saveMany(args.memories,{sessionId:args.sessionId})
      else if(name==='memory_reclassify') value=store.moveUnassignedMemory(args.id,args.projectId,{evidenceIds:args.evidenceIds})
      else if(name==='memory_forget') value=store.forget(args.id)
      else if(name==='memory_restore') value=store.restore(args.id)
      else if(name==='memory_checkpoint') value=store.checkpoint(args.sessionId,args.promptId,args.detail)
      else throw new Error('未知工具')
      result={content:[{type:'text',text:JSON.stringify(value)}]}
    } else { respond({jsonrpc:'2.0',id:m.id,error:{code:-32601,message:'Unknown method'}});return }
    respond({jsonrpc:'2.0',id:m.id,result})
  } catch(error) {
    respond({jsonrpc:'2.0',id:m.id,result:{isError:true,content:[{type:'text',text:error.message}]}})
  }
}
const lines=createInterface({input:process.stdin,crlfDelay:Infinity})
for await(const line of lines) {
  if(line.length>1024*1024) continue
  try { await request(JSON.parse(line)) } catch { respond({jsonrpc:'2.0',id:null,error:{code:-32700,message:'Invalid JSON'}}) }
}
store.close()
