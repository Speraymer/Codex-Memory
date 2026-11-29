import { createHash } from 'node:crypto'
import { hasSecrets, isSystemText } from './source.mjs'

// Only use the user's own affirmative task, not names inside examples or copied material.
const ambiguous = /(?:如果|假设|比如|例如|举例|参考|对比|比较|仿照|还是|分别|不要|别做|不想|不做|考虑要不要|能不能|能否|是否|怎么样|如何|怎么|教程|翻译|引用|[？?]|```|^\s*>)/m
const generic = /^(?:(?:一个|这个|那个|我的|新的?|小|测试|示例|演示|临时|简单的?|桌面|手机|网页|web|个人|本地|软件|校园|好用的?)\s*)*(?:项目|应用|程序|网站|工具|插件|系统|平台|软件|app|demo|页面|功能|模块|接口)$/i
const artifact = '(?:小程序|应用|网站|工具|插件|系统|平台|软件|项目|App)'
const action = '(?:新建|创建|开发|制作|搭建|做|写)'
const start = '^(?:请|麻烦)?(?:你)?(?:帮我|给我)?(?:(?:我|我们)(?:最近|现在)?(?:想|要|在|正在|准备|打算)?)?'
const prefix = start+action+'(?:一?[个款套]|一下)?\\s*'
const quoted = '[「“《"]([^」”》"\\n]{2,48})[」”》"]'
const patterns = [
  /^(?:我|我们)(?:自己|最近|之前)?(?:开发|维护|写|做)的\s*[「“《"]([^」”》"\n]{2,48})[」”》"]/,
  /^(?:我|我们)(?:自己|最近|之前)?(?:开发|维护|写|做)的\s*([\p{L}\p{N}_-]{2,32}(?:应用|工具|网站|平台|系统|插件|小程序))(?=[，。,:：\s]|$)/u,
  new RegExp(prefix+'[^，。；\\n]{1,35}[，,]\\s*(?:名字叫|名称是|叫做|叫作|名为|叫)\\s*'+quoted,'i'),
  new RegExp(prefix+'[^，。；\\n]{1,35}[，,]\\s*(?:名字叫|叫做|名为|叫)\\s*([\\p{L}\\p{N}_-]{2,48})(?=[，。,:：\\s]|$)','iu'),
  new RegExp(prefix+'(?:一?[个款套])?(?:名叫|名为|叫作|叫做|叫)?\\s*'+quoted,'i'),
  new RegExp(prefix+'(?:名叫|名为|叫作|叫做|叫)\\s*([\\p{L}\\p{N}_-]{2,48}?)(?=\\s|的'+artifact+'|[，。,:：]|$)','iu'),
  new RegExp(start+'(?:给|为)\\s*'+quoted+'(?:这个|这款)?'+artifact+'(?:加|做|修|新增|实现|开发|优化|[，。]|$)','i'),
  new RegExp(start+'(?:继续开发|继续完善|维护|重构)\\s*'+quoted+'(?:这个项目|应用|项目|[，。]|$)','i'),
  new RegExp(prefix+'([\\p{L}\\p{N}_-]{2,32}?'+artifact+')(?=[，。,:：\\s]|$)','iu'),
  new RegExp(prefix+'([a-z][a-z0-9_-]{1,47})(?=\\s*(?:这个项目|这个应用|项目|[，。,:：]|$))','i'),
  /^(?:这个|我的|新)?(?:项目|应用|网站|插件|工具)(?:名为|名称是|名字叫|叫做|叫作|叫)\s*[「“《"]?([\p{L}\p{N}_-]{2,48})(?=[」”》"\s，。,:：]|$)/u,
]

export function identifyProject(prompt) {
  if (isSystemText(prompt) || ambiguous.test(prompt) || hasSecrets(prompt) || /已隐藏|凭据|密钥|密码|授权码/.test(prompt)) return null
  const line=prompt.trim().split(/\r?\n/)[0]
  if (/[，,。；;].*(?:再|也|同时|另外)(?:做|开发|新建|创建)/.test(line)) return null
  if (/(?:以及|同时|顺便|另外|和|还有).{0,24}(?:项目|网站|工具|系统|[」”》"])/.test(line)) return null
  for (const pattern of patterns) {
    const name=pattern.exec(line)?.[1]?.trim().normalize('NFKC')
    if (name && /^[\p{L}\p{N}][\p{L}\p{N} _-]{1,47}$/u.test(name) && !generic.test(name) && !/^(react|vue|python|node|java|html|windows|android|ios)(?:项目|应用|程序)?$/i.test(name) && !/(?:可以|能够|支持|用来|用于|带有|帮我|一个|一款|叫做|名为|[的和与或])/u.test(name)) return name
  }
  return null
}

// Called inside the prompt capture transaction; retries reuse the existing evidence.
export function scopePrompt(store,{prompt,cwd,sessionId,evidenceId}) {
  const existing=store.db.prepare('SELECT project_id FROM evidence WHERE id=?').get(evidenceId)
  if (existing) return existing.project_id
  const named=store.namedProjects(prompt)
  const known=store.projectForQuery(prompt,cwd)
  const previous=store.db.prepare('SELECT project_id,prompt_id FROM turns WHERE session_id=?').get(sessionId)
  const previousProject=store.get('projects').find(p=>p.id===previous?.project_id && !p.system)
  // A project used as a contrast is not the subject of the current task.
  const contrasted=/^(?:不只是|不仅是|不只|不局限于|并非只是|不是只)/.test(prompt.trim())
  if (contrasted && named.length===1) return previousProject?.id && previousProject.id!==named[0] ? previousProject.id : null
  const name=identifyProject(prompt)
  if (name && named.length<=1) {
    const projects=store.get('projects')
    const key=name.toLowerCase()
    const exact=projects.filter(p=>[p.name,p.id,...(p.aliases||[])].some(a=>a?.toLowerCase()===key))
    if (exact.length===1) return exact[0].id
    if (!known && !named.length && !exact.length) {
      const id='project-'+createHash('sha256').update(key).digest('hex').slice(0,20)
      if (projects.some(p=>p.id===id)) return null
      return store.registerProject({id,name,aliases:[name],roots:[]},{evidenceId}).id
    }
  }
  if (known || named.length || isSystemText(prompt)) return known
  if (/[「“《"]|换个|另一个|别的项目|换个话题/.test(prompt)) return null
  const project=previousProject
  if (!project) return null
  const followup=/^(?:(?:请|帮我)?(?:继续|接着)(?:[，。！\s]|把|改|优化|完善|加|修|$)|(?:再|顺便)?(?:把|给)(?:它|这个项目|这个网站|这个工具)|(?:这个项目|这个网站|这个工具|它)(?:的|还|要|需要)|(?:那|这)(?:两|几|些|个|次|条|个项目)|再看看)/.test(prompt.trim())
  if (followup) return project.id
  if (ambiguous.test(prompt)) return null
  const feature=/^(?:请|帮我)?(?:再)?把([^，。,\s]{2,16}?)(?:改成|改为|换成|放到|移到|调成)/.exec(prompt.trim())?.[1]
  if (!feature) return null
  const last=store.db.prepare("SELECT id,text FROM evidence WHERE thread_id=? AND project_id=? AND (id=? OR json_extract(data,'$.turn_id')=?)").all(sessionId,project.id,previous.prompt_id,previous.prompt_id)
  const hidden=store.suppressedEvidence()
  return last.some(row=>!hidden.has(row.id) && row.text.includes(feature)) ? project.id : null
}
