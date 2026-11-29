import { createHash, randomUUID } from 'node:crypto'
import { cpSync, existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, realpathSync, renameSync, writeFileSync } from 'node:fs'
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { spawn, spawnSync } from 'node:child_process'
import { createInterface } from 'node:readline'

export const pluginId = 'global-memory@zhangyusong-local'
export const marketplace = 'zhangyusong-local'
export const approvedTools = ['memory_remember', 'memory_checkpoint', 'memory_project_register', 'memory_reclassify']
export const stamp = () => new Date().toISOString().replace(/[:.]/g, '-') + '-' + randomUUID().slice(0, 8)
export function canonical(path) {
  let result = realpathSync.native(resolve(path))
  if (result.startsWith('\\\\?\\UNC\\')) result = '\\\\' + result.slice(8)
  else if (result.startsWith('\\\\?\\')) result = result.slice(4)
  return result
}
export function inside(base, path) {
  const suffix = relative(resolve(base), resolve(path))
  if (!suffix || suffix === '..' || suffix.startsWith('..' + sep) || isAbsolute(suffix)) throw new Error('路径必须在指定目录内：' + path)
  if (existsSync(path)) {
    const realSuffix = relative(canonical(base), canonical(path))
    if (realSuffix === '..' || realSuffix.startsWith('..' + sep) || isAbsolute(realSuffix)) throw new Error('路径联接指向指定目录外：' + path)
  }
  return path
}
export function fingerprint(path) {
  if (!existsSync(path)) return null
  const hash = createHash('sha256')
  function visit(file, name) {
    const stat = lstatSync(file)
    if (stat.isSymbolicLink()) throw new Error('备份目标不能包含符号链接：' + file)
    hash.update((stat.isDirectory() ? 'directory:' : 'file:') + name + '\0')
    if (stat.isDirectory()) for (const child of readdirSync(file).sort()) visit(join(file, child), name + '/' + child)
    else if (stat.isFile()) hash.update(readFileSync(file))
    else throw new Error('不支持的备份文件类型：' + file)
  }
  visit(path, '')
  return hash.digest('hex')
}
export function copy(path, target) { mkdirSync(dirname(target), { recursive: true }); cpSync(path, target, { recursive: true, errorOnExist: true, force: false }) }
export function archiveCurrent(path, archive, name) {
  if (!existsSync(path)) return
  const target = inside(archive, join(archive, name))
  mkdirSync(dirname(target), { recursive: true })
  try { renameSync(path, target); return target }
  catch (error) {
    if (error.code !== 'EXDEV') throw error
    const local = inside(dirname(path), join(dirname(path), 'archive', basename(path) + '-' + stamp()))
    mkdirSync(dirname(local), { recursive: true }); renameSync(path, local); return local
  }
}
export function saveJson(path, value) { writeFileSync(path, JSON.stringify(value, null, 2) + '\n', 'utf8') }
export function cli(exe, args, options = {}) {
  const result = spawnSync(exe, args, { encoding: 'utf8', windowsHide: true, timeout: 60000, maxBuffer: 4 * 1024 * 1024, ...options })
  if (result.error || result.status !== 0) throw new Error('Codex 命令失败：' + args.slice(0, 3).join(' ') + '；退出状态 ' + result.status + (result.error ? '；' + result.error.message : ''))
  return result.stdout.trim()
}
export function options(argv, names) {
  const result = {}
  for (let index = 0; index < argv.length; index++) {
    const key = argv[index]
    if (!names.includes(key)) throw new Error('未知参数：' + key)
    if (key === '--check-only' || key === '--allow-newer-config') result[key] = true
    else { const value = argv[++index]; if (!value || value.startsWith('--')) throw new Error('缺少参数值：' + key); result[key] = value }
  }
  return result
}
export function hookEdits(hooks) {
  const own = hooks.data.flatMap(group => group.hooks).filter(hook => hook.pluginId === pluginId)
  if (own.length !== 3 || new Set(own.map(hook => hook.eventName)).size !== 3 || !own.every(h => ['sessionStart', 'userPromptSubmit', 'stop'].includes(h.eventName))) throw new Error('未找到本插件预期的三个钩子，停止写入信任')
  const edits = []
  for (const hook of own) {
    if (typeof hook.key !== 'string' || !hook.key.startsWith(pluginId + ':')) throw new Error('钩子键不属于本插件')
    const hashes = hook.currentHash.split('/')
    if (hashes.length !== 2 || !hashes.every(hash => /^sha256:[a-f0-9]{64}$/.test(hash))) throw new Error('宿主返回了未知的钩子哈希格式')
    const prefix = 'hooks.state.' + JSON.stringify(hook.key)
    edits.push({ keyPath: prefix + '.trusted_hash', value: hashes[0], mergeStrategy: 'upsert' }, { keyPath: prefix + '.trusted_content_hash', value: hashes[1], mergeStrategy: 'upsert' })
  }
  for (const tool of approvedTools) edits.push({ keyPath: 'plugins.' + JSON.stringify(pluginId) + '.mcp_servers.global_memory.tools.' + tool + '.approval_mode', value: 'approve', mergeStrategy: 'upsert' })
  return edits
}
export async function configureNative(exe, home, cwd) {
  const child = spawn(exe, ['app-server', '--stdio'], { cwd, env: { ...process.env, CODEX_HOME: home }, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] })
  const pending = new Map(); let counter = 0
  const exit = new Promise(resolveExit => child.once('exit', resolveExit))
  child.stderr.resume()
  child.once('error', error => { for (const slot of pending.values()) slot.reject(error) })
  const lines = createInterface({ input: child.stdout })
  lines.on('line', line => {
    let message; try { message = JSON.parse(line) } catch { return }
    const slot = pending.get(message.id)
    if (!slot) return
    pending.delete(message.id); clearTimeout(slot.timer)
    if (message.error) slot.reject(new Error('原生接口失败：' + slot.method + '（代码 ' + message.error.code + '）'))
    else slot.resolve(message.result)
  })
  const call = (method, params) => new Promise((resolveCall, reject) => {
    const id = ++counter
    const timer = setTimeout(() => { pending.delete(id); reject(new Error('原生接口超时：' + method)) }, 30000)
    pending.set(id, { resolve: resolveCall, reject, timer, method })
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n')
  })
  try {
    await call('initialize', { clientInfo: { name: 'global_memory_installer', version: '1.0.0' }, capabilities: { experimentalApi: true } })
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', method: 'initialized' }) + '\n')
    const hooks = await call('hooks/list', { cwds: [cwd] })
    for (const hook of hooks.data.flatMap(group => group.hooks).filter(h => h.pluginId === pluginId)) inside(join(home, 'plugins', 'cache', marketplace, 'global-memory'), hook.sourcePath)
    await call('config/batchWrite', { edits: hookEdits(hooks), reloadUserConfig: true })
    const verified = await call('hooks/list', { cwds: [cwd] })
    const own = verified.data.flatMap(group => group.hooks).filter(h => h.pluginId === pluginId)
    if (own.length !== 3 || own.some(h => h.trustStatus !== 'trusted' || !h.enabled)) throw new Error('钩子信任验证未通过')
    const inventory = await call('mcpServerStatus/list', { serverName: 'global_memory', limit: 10 })
    const server = inventory.data?.find(item => item.name === 'global_memory')
    if (!server || server.toolsError || !approvedTools.every(name => server.tools?.[name])) throw new Error('记忆 MCP 启动或工具清单验证未通过')
    return { trustedHooks: own.map(h => ({ key: h.key, hash: h.currentHash })), tools: Object.keys(server.tools), approvedTools }
  } finally {
    for (const slot of pending.values()) clearTimeout(slot.timer)
    lines.close(); child.stdin.end(); child.kill()
    await Promise.race([exit, new Promise(resolveWait => setTimeout(resolveWait, 3000))])
  }
}
