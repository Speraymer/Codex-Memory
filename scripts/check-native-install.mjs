import assert from 'node:assert/strict'
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { spawnSync } from 'node:child_process'
import { fingerprint } from './setup-common.mjs'

// Explicit opt-in: exercise the real CLI using isolated configuration and data.
const codex = process.argv[2] || 'codex'
const base = resolve('work'); mkdirSync(base, { recursive: true })
const home = mkdtempSync(join(base, 'native-install-'))
const env = { ...process.env, CODEX_HOME: home, GLOBAL_MEMORY_HOME: join(home, 'global-memory') }
const config = join(home, 'config.toml'), agents = join(home, 'AGENTS.md')
writeFileSync(config, 'hide_agent_reasoning = true\n')
writeFileSync(agents, '# Fixture\nPreserve this file.\n')
const initialConfig = fingerprint(config), initialAgents = fingerprint(agents)
const source = resolve('plugins/global-memory/.mcp.json'), initialSource = fingerprint(source)
function run(script, args = []) {
  const result = spawnSync(process.execPath, [resolve('scripts', script), ...args], { env, encoding: 'utf8', windowsHide: true, timeout: 120000 })
  assert.equal(result.status, 0, result.stderr || result.error?.message)
  return JSON.parse(result.stdout)
}
const args = ['--home', home, '--codex', codex]
assert.equal(run('install.mjs', [...args, '--check-only']).checkOnly, true)
const first = run('install.mjs', args)
assert.equal(first.verification.trustedHooks.length, 3)
assert.equal(first.verification.tools.length, 8)
assert.equal(fingerprint(source), initialSource)
assert.equal(fingerprint(agents), initialAgents)
const database = join(env.GLOBAL_MEMORY_HOME, 'memory.sqlite')
assert(existsSync(database))
const initialDatabase = fingerprint(database)
const second = run('install.mjs', args)
assert.equal(second.verification.trustedHooks.length, 3)
assert.equal(fingerprint(source), initialSource)
assert.equal(run('rollback.mjs', ['--manifest', second.backup]).ok, true)
assert.equal(run('rollback.mjs', ['--manifest', first.backup]).ok, true)
assert.equal(fingerprint(source), initialSource)
assert.equal(fingerprint(config), initialConfig)
assert.equal(fingerprint(agents), initialAgents)
assert.equal(fingerprint(database), initialDatabase)
// A malformed hook package must fail without leaving machine paths in source.
const broken = join(home, 'broken-package'); mkdirSync(broken)
for (const name of ['.claude-plugin', 'plugins', 'scripts']) cpSync(resolve(name), join(broken, name), { recursive: true })
writeFileSync(join(broken, 'plugins/global-memory/hooks/hooks.json'), '{"hooks":{}}\n')
const brokenSource = join(broken, 'plugins/global-memory/.mcp.json')
const beforeFailure = fingerprint(brokenSource)
const failedHome = join(home, 'failed-home')
const failed = spawnSync(process.execPath, [join(broken, 'scripts/install.mjs'), '--home', failedHome, '--codex', codex], {
  env: { ...env, CODEX_HOME: failedHome, GLOBAL_MEMORY_HOME: join(failedHome, 'global-memory') }, encoding: 'utf8', windowsHide: true, timeout: 120000
})
assert.equal(failed.status, 1, failed.stderr)
assert.match(failed.stderr, /三个钩子/)
assert.equal(fingerprint(brokenSource), beforeFailure)
console.log(JSON.stringify({ ok: true, checked: ['preflight', 'install', 'three trusted hooks', 'eight tools', 'clean source', 'reinstall', 'two rollbacks', 'config and AGENTS preservation', 'database preservation', 'source restoration after failed install'], preservedFixture: home }, null, 2))
