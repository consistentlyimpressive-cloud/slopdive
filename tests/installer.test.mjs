import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join, dirname, resolve } from 'node:path'
import { tmpdir } from 'node:os'
import { editConfig } from '../installer/config.mjs'

const server = { command: 'node', args: ['D:\\Test Profile\\mcp.mjs'] }
test('Codex preserves nested tables, settings and other servers across install and uninstall', () => {
  const original = [
    '# custom profile', '[mcp_servers."slop"] # local', "command = 'custom'", 'args = [',
    '  "test]path", # ]', ']', 'startup_timeout_sec = 15', '[mcp_servers.slop.env]',
    'MODE = "test"', '[mcp_servers.other]', 'command = "other"', ''
  ].join('\r\n')
  const result = editConfig('codex', original, server)
  assert.ok(result.includes('args = ' + JSON.stringify(server.args)))
  assert.ok(result.endsWith(original.slice(original.indexOf('startup_timeout_sec'))))
  assert.equal(editConfig('codex', result, server), result)
  assert.equal(editConfig('codex', result, server, original), original)
  assert.throws(() => editConfig('codex', '[mcp_servers]\nslop = { command = "custom" }', server))
})

test('Codex ignores tables in instructions and handles an empty table at EOF', () => {
  const instructions = 'instructions = """\n[mcp_servers.slop]\ncommand = "example"\n"""\n'
  const installed = editConfig('codex', instructions + '[mcp_servers.slop]', server)
  assert.ok(installed.startsWith(instructions + '[mcp_servers.slop]\ncommand = "node"\n'))
  assert.equal(editConfig('codex', installed, server, instructions), instructions)
  assert.throws(() => editConfig('codex', installed.replace('"node"', '"custom"'), server, instructions))
})

test('JSON preserves other servers and changes made after installation', () => {
  const prior = { theme: 'night', mcpServers: { other: { command: 'test' }, slop: { command: 'old', env: { mode: '1' } } } }
  const original = JSON.stringify(prior)
  const installed = JSON.parse(editConfig('claude', original, server))
  assert.deepEqual(installed.mcpServers.slop, { ...server, env: { mode: '1' } })
  installed.theme = 'day'
  const restored = JSON.parse(editConfig('claude', JSON.stringify(installed), server, original))
  assert.deepEqual(restored, { ...prior, theme: 'day' })
  assert.throws(() => editConfig('claude', '{', server))
  assert.throws(() => editConfig('cursor', '{"mcpServers":[]}', server))
  assert.throws(() => editConfig('cursor', '{"mcpServers":{"slop":{"url":"https://example.org"}}}', server))
})

const root = resolve(import.meta.dirname, '..')
function sandbox(t) {
  const home = mkdtempSync(join(tmpdir(), 'SlopDive test '))
  t.after(() => rmSync(home, { recursive: true, force: true }))
  const env = { ...process.env, USERPROFILE: home, HOME: home, LOCALAPPDATA: home, APPDATA: home }
  const exec = (args, extra) => spawnSync(process.execPath, args, { cwd: root, encoding: 'utf8', env, ...extra })
  // Never let an integration test fall back to the actual user profile.
  assert.equal(exec(['-p', 'require("node:os").homedir()']).stdout.trim(), home)
  function run(...args) {
    const result = exec(['install.mjs', ...args])
    assert.equal(result.status, 0, result.stderr)
    return result.stdout
  }
  const file = name => join(home, name)
  const read = name => readFileSync(file(name), 'utf8')
  function write(name, value) {
    mkdirSync(dirname(file(name)), { recursive: true })
    writeFileSync(file(name), value)
  }
  return { home, file, read, write, exec, run }
}

test('dry run and invalid client selection leave an empty profile untouched', t => {
  const { home, exec, run } = sandbox(t)
  assert.match(run('--dry-run'), /No supported clients/)
  assert.match(run('--clients', 'all', '--dry-run'), /Would install cursor/)
  assert.notEqual(exec(['install.mjs', '--clients', 'unknown']).status, 0)
  assert.deepEqual(readdirSync(home), [])
})

test('install, run MCP handshake, reinstall, partially and fully uninstall', {
  skip: process.platform !== 'win32' || process.arch !== 'x64'
}, t => {
  const { home, file, read, write, exec, run } = sandbox(t)
  const codex = '.codex/config.toml'
  const skill = '.claude/skills/slop/SKILL.md'
  const runtime = '.slopdive/runtime'
  const old = '[mcp_servers.slop]\ncommand = "old"\nargs = ["old"]\n[unrelated]\nkey = 1\n'
  write(skill, 'original skill')
  write(codex, old)
  write('.claude.json', '{"theme":"dark"}')
  write('.cursor/mcp.json', 'invalid')
  assert.notEqual(exec(['install.mjs', '--clients', 'all']).status, 0)
  assert.equal(read(codex), old)
  assert.equal(read(skill), 'original skill')
  assert.equal(read('.cursor/mcp.json'), 'invalid')
  assert.ok(!existsSync(file(runtime)))
  write('.cursor/mcp.json', '{}')
  const result = run('--clients', 'all')
  const command = JSON.parse(result.trim().split('\n').slice(-5).join('\n')).mcpServers.slop
  assert.equal(command.args[0], file(runtime + '/scripts/mcp.mjs'))
  for (const config of ['.claude.json', '.cursor/mcp.json', '.gemini/antigravity/mcp_config.json']) {
    assert.deepEqual(JSON.parse(read(config)).mcpServers.slop, command)
  }
  assert.ok(readdirSync(home).some(name => name.startsWith('.claude.json.slopdive-') && name.endsWith('.bak')))
  assert.match(read(skill), /SlopDive v6\.3\.0/)
  assert.ok(read(codex).includes(JSON.stringify(command.args)))
  for (const exe of ['Slop.exe', 'SlopVision.exe']) assert.ok(existsSync(file(runtime + '/scripts/' + exe)))
  const hello = exec(command.args, { input: '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{}}\n', timeout: 10000 })
  assert.equal(hello.status, 0, hello.stderr)
  assert.equal(JSON.parse(hello.stdout).result.serverInfo.version, '6.3.0')
  run()
  assert.equal(read(codex).split('[mcp_servers.slop]').length, 2)
  write(codex, read(codex) + '# later change\n')
  assert.match(run('--dry-run', '--uninstall'), /Would remove codex/)
  assert.ok(read(codex).includes(JSON.stringify(command.args)))
  run('--clients', 'codex', '--uninstall')
  assert.equal(read(codex), old + '# later change\n')
  assert.ok(existsSync(file(runtime)))
  run('--uninstall')
  assert.equal(read(skill), 'original skill')
  assert.deepEqual(JSON.parse(read('.claude.json')), { theme: 'dark' })
  assert.deepEqual(JSON.parse(read('.cursor/mcp.json')), {})
  assert.equal(existsSync(file(runtime)), false)
  assert.match(run('--uninstall'), /No managed/)
})
