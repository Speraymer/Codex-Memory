import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import { homedir } from 'node:os'
import { approvedTools, archiveCurrent, canonical, cli, configureNative, copy, fingerprint, inside, marketplace, options, pluginId, saveJson, stamp } from './setup-common.mjs'

let manifestPath, manifest
try {
  const args = options(process.argv.slice(2), ['--codex', '--home', '--check-only'])
  if (Number(process.versions.node.split('.')[0]) < 24) throw new Error('需要 Node.js 24 或更高版本')
  const root = canonical(join(dirname(fileURLToPath(import.meta.url)), '..'))
  let home = resolve(args['--home'] || process.env.CODEX_HOME || join(homedir(), '.codex'))
  const codex = args['--codex'] || 'codex'
  const plugin = join(root, 'plugins', 'global-memory')
  const server = canonical(join(plugin, 'runtime', 'server.mjs'))
  const configPath = join(plugin, '.mcp.json')
  const manifestData = JSON.parse(readFileSync(join(plugin, '.codex-plugin', 'plugin.json'), 'utf8'))
  const version = cli(codex, ['--version'])
  if (!args['--check-only']) mkdirSync(home, { recursive: true })
  if (existsSync(home)) home = canonical(home)
  const cache = join(home, 'plugins', 'cache', marketplace, 'global-memory')
  const targets = [join(home, 'config.toml'), join(home, 'AGENTS.md'), cache, join(home, '.hook-trust'), join(home, 'plugins', 'installed_plugins.json'), join(home, 'plugins', 'known_marketplaces.json'), configPath]
  for (const target of targets) if (existsSync(target)) fingerprint(target)
  if (args['--check-only']) {
    console.log(JSON.stringify({ ok: true, checkOnly: true, root, home, codexVersion: version, node: process.execPath, server, pluginVersion: manifestData.version, backupTargets: targets, approvedTools }, null, 2))
    process.exit(0)
  }
  inside(home, cache)
  if (root === cache || root.startsWith(cache + sep)) throw new Error('请从发布包目录运行，不能从安装缓存运行')
  const archive = join(home, 'archive', 'global-memory-install-' + stamp())
  mkdirSync(archive, { recursive: true })
  manifestPath = join(archive, 'manifest.json')
  manifest = { version: 1, pluginId, root, home: canonical(home), createdAt: new Date().toISOString(), status: 'prepared', files: [] }
  for (let index = 0; index < targets.length; index++) {
    const target = targets[index], hash = fingerprint(target), backup = join(archive, 'before', String(index))
    if (hash !== null) copy(target, backup)
    manifest.files.push({ target, backup: 'before/' + index, beforeHash: hash })
  }
  saveJson(manifestPath, manifest)
  const originalMcp = readFileSync(configPath, 'utf8')
  const mcp = JSON.parse(originalMcp)
  mcp.mcpServers.global_memory.command = process.execPath
  mcp.mcpServers.global_memory.args = [server]
  try {
    saveJson(configPath, mcp)
    // 本地同版本包也必须重建缓存，随后按宿主读到的当前内容重新签信任。
    archiveCurrent(cache, archive, 'replaced-cache')
    const env = { ...process.env, CODEX_HOME: home }
    const sources = JSON.parse(cli(codex, ['plugin', 'marketplace', 'list', '--json'], { env, cwd: root })).marketplaces || []
    const existing = sources.find(source => source.name === marketplace)
    if (existing && canonical(existing.root) !== root) {
      // Codex rejects adding an existing marketplace name from a new source.
      // The pre-install backup includes config.toml, which records the old source.
      cli(codex, ['plugin', 'marketplace', 'remove', marketplace, '--json'], { env, cwd: root })
    }
    cli(codex, ['plugin', 'marketplace', 'add', root, '--json'], { env, cwd: root })
    cli(codex, ['plugin', 'add', pluginId, '--json'], { env, cwd: root })
    const installedRoot = [join(cache, manifestData.version), join(cache, 'local')].find(dir => existsSync(join(dir, 'runtime', 'server.mjs')))
    if (!installedRoot) throw new Error('原生安装没有产生预期的插件缓存')
    mcp.mcpServers.global_memory.args = [canonical(join(installedRoot, 'runtime', 'server.mjs'))]
    saveJson(join(installedRoot, '.mcp.json'), mcp)
    saveJson(configPath, mcp)
    manifest.verification = await configureNative(codex, home, root)
  } finally {
    // Keep the checkout portable and clean for git pull, including failed installs.
    writeFileSync(configPath, originalMcp, 'utf8')
  }
  manifest.status = 'installed'
  for (const file of manifest.files) file.afterHash = fingerprint(file.target)
  saveJson(manifestPath, manifest)
  console.log(JSON.stringify({ ok: true, pluginId, version: manifestData.version, backup: manifestPath, verification: manifest.verification, next: '重启 Codex 后在新对话使用；插件目录请保留原位。' }, null, 2))
} catch (error) {
  if (manifestPath && manifest) {
    manifest.status = 'failed'
    for (const file of manifest.files) { try { file.afterHash = fingerprint(file.target) } catch {} }
    saveJson(manifestPath, manifest)
  }
  console.error('安装未完成：' + error.message)
  if (manifestPath) console.error('原文件备份：' + manifestPath + '\n可运行 node scripts/rollback.mjs --manifest "' + manifestPath + '"')
  process.exitCode = 1
}
