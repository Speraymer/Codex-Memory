import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { archiveCurrent, copy, fingerprint, hookEdits, inside } from './setup-common.mjs'

const base = resolve(process.argv[2] || 'work/install-script-check')
mkdirSync(base, { recursive: true })
const root = mkdtempSync(join(base, 'case-')), original = join(root, 'original'), archive = join(root, 'archive')
mkdirSync(original); mkdirSync(archive)
writeFileSync(join(original, '中文.txt'), '原始配置，不得丢失')
const before = fingerprint(original)
copy(original, join(archive, 'backup'))
archiveCurrent(original, archive, 'current')
copy(join(archive, 'backup'), original)
assert.equal(fingerprint(original), before)
assert.equal(readFileSync(join(archive, 'current', '中文.txt'), 'utf8'), '原始配置，不得丢失')
assert.throws(() => inside(root, resolve(root, '..', 'outside')))
const hashes = 'sha256:' + 'a'.repeat(64) + '/sha256:' + 'b'.repeat(64)
const hooks = { data: [{ hooks: ['sessionStart', 'userPromptSubmit', 'stop'].map((eventName, i) => ({ pluginId: 'global-memory@zhangyusong-local', key: 'global-memory@zhangyusong-local:hook.' + i, eventName, currentHash: hashes })) }] }
hooks.data[0].hooks.push({ pluginId: 'unrelated@vendor', eventName: 'stop', key: 'do-not-trust', currentHash: hashes })
const edits = hookEdits(hooks)
assert.equal(edits.length, 9)
assert(!JSON.stringify(edits).includes('do-not-trust'))
assert.deepEqual(edits.filter(e => e.value === 'approve').map(e => e.keyPath.split('.').slice(-2).join('.')), ['memory_remember.approval_mode', 'memory_checkpoint.approval_mode', 'memory_project_register.approval_mode'])
hooks.data[0].hooks[0].currentHash = 'changed-format'
assert.throws(() => hookEdits(hooks))
console.log(JSON.stringify({ ok: true, checks: 6, preservedFixture: root }))
