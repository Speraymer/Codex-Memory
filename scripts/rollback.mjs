import { existsSync, mkdirSync, readFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { archiveCurrent, canonical, copy, fingerprint, inside, options, pluginId, saveJson, stamp } from './setup-common.mjs'

try {
  const args = options(process.argv.slice(2), ['--manifest', '--allow-newer-config'])
  if (!args['--manifest']) throw new Error('用法：node scripts/rollback.mjs --manifest <安装备份的manifest.json>')
  const manifestPath = canonical(args['--manifest']), archive = dirname(manifestPath)
  const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'))
  if (manifest.version !== 1 || manifest.pluginId !== pluginId || !Array.isArray(manifest.files)) throw new Error('备份清单格式无效')
  const allowed = new Set(['config.toml', 'AGENTS.md', 'plugins/cache/zhangyusong-local/global-memory', '.hook-trust', 'plugins/installed_plugins.json', 'plugins/known_marketplaces.json'].map(p => resolve(manifest.home, p)))
  allowed.add(resolve(manifest.root, 'plugins/global-memory/.mcp.json'))
  for (const file of manifest.files) {
    if (!allowed.has(resolve(file.target))) throw new Error('备份清单包含范围外目标')
    inside(file.target === resolve(manifest.root, 'plugins/global-memory/.mcp.json') ? manifest.root : manifest.home, file.target)
    const backup = inside(archive, resolve(archive, file.backup))
    if (fingerprint(backup) !== file.beforeHash) throw new Error('备份校验失败：' + file.target)
    if (!args['--allow-newer-config'] && file.afterHash !== undefined && fingerprint(file.target) !== file.afterHash) throw new Error('安装后目标发生变化，停止覆盖：' + file.target + '；先检查差异，确需恢复整份快照可传 --allow-newer-config，当前版本仍会归档')
  }
  const current = join(archive, 'before-rollback-' + stamp())
  mkdirSync(current)
  const archivedTargets = []
  for (let index = 0; index < manifest.files.length; index++) {
    const file = manifest.files[index]
    if (existsSync(file.target)) archivedTargets.push({ target: file.target, archived: archiveCurrent(file.target, current, String(index)) })
    if (file.beforeHash !== null) copy(resolve(archive, file.backup), file.target)
  }
  saveJson(join(current, 'rollback.json'), { manifest: manifestPath, restoredAt: new Date().toISOString(), preservedCurrent: true, archivedTargets })
  console.log(JSON.stringify({ ok: true, restored: manifestPath, preservedCurrent: current, memoryDatabase: '未移动或删除；重启 Codex 后生效' }, null, 2))
} catch (error) { console.error('回滚未完成：' + error.message); process.exitCode = 1 }
