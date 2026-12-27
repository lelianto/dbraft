import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

test('npm tarballs install offline and expose the scoped context MCP', (t) => {
  const temp = mkdtempSync(join(tmpdir(), 'dbraft-npm-'));
  t.after(() => rmSync(temp, { recursive: true, force: true }));
  const version = '0.0.0-npm-test';
  const stage = join(temp, 'stage');
  const npm = (args, cwd = temp) => execFileSync('npm', args, { cwd, encoding: 'utf8' });
  execFileSync(process.execPath, ['npm/build-packages.mjs', '--version', version, '--out', stage, '--host-only']);
  const platform = `${process.platform}-${process.arch}`;
  const pack = (folder) => join(temp, JSON.parse(npm(['pack', folder, '--json', '--ignore-scripts']))[0].filename);
  const main = pack(join(stage, 'cli'));
  const binary = pack(join(stage, platform));
  const consumer = join(temp, 'consumer');
  mkdirSync(consumer);
  writeFileSync(join(consumer, 'package.json'), '{"private":true}\n');
  npm(['install', '--offline', '--ignore-scripts', '--no-audit', '--no-fund', main, binary], consumer);
  const installed = join(consumer, 'node_modules', '@dbraft', 'cli');
  assert.match(readFileSync(join(installed, 'llms.txt'), 'utf8'), /^# DBRaft/);
  assert.match(readFileSync(join(consumer, 'node_modules', '@dbraft', `cli-${platform}`, 'THIRD-PARTY-NOTICES.txt'), 'utf8'), /robfig\/cron\/v3/);
  const registry = JSON.parse(readFileSync(join(installed, 'server.json'), 'utf8'));
  assert.equal(registry.packages[0].identifier, '@dbraft/cli');
  assert.equal(registry.packages[0].version, version);
  const launcher = join(consumer, 'node_modules', '.bin', 'dbraft');
  const env = { ...process.env, DBRAFT_CONTEXT_DIR: join(temp, 'context-state') };
  const cli = (args, input, cwd = consumer) => execFileSync(launcher, args, { cwd, env, input, encoding: 'utf8' });
  const git = (args, cwd = consumer) => execFileSync('git', args, { cwd, stdio: 'ignore' });
  assert.equal(cli(['--version']).trim(), `DBRaft ${version}`);
  assert.equal(spawnSync(launcher, ['unknown-subcommand'], { cwd: consumer, env }).status, 1);

  git(['init']);
  git(['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '--allow-empty', '-m', 'fixture']);
  const { project_id: project } = JSON.parse(cli(['context', 'init']));
  const session = join(temp, 'session.jsonl');
  writeFileSync(session, JSON.stringify({ type: 'user', sessionId: 'synthetic', cwd: consumer, message: { content: 'synthetic handoff evidence' } }) + '\n');
  const checkpoint = (task) => JSON.parse(cli(['context', 'checkpoint', '-project', project, '-task', task, '-source', 'claude-code', '-session', session]));
  const { checkpoint_id: id } = checkpoint('A');
  writeFileSync(session, JSON.stringify({ type: 'user', sessionId: 'synthetic-other', cwd: consumer, message: { content: 'synthetic private scope' } }) + '\n');
  const { checkpoint_id: other } = checkpoint('B');
  const local = JSON.parse(cli(['context', 'run', '-project', project, '-task', 'A', '--', 'git', 'rev-parse', '--verify', 'HEAD']));
  assert.equal(local.run.exit_code, 0);
  const rpc = (id, method, params) => ({ jsonrpc: '2.0', id, method, params });
  const messages = [
    rpc(1, 'initialize', { protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 'fixture', version } }),
    rpc(undefined, 'notifications/initialized'),
    rpc(2, 'tools/list'),
    rpc(3, 'tools/call', { name: 'context_timeline', arguments: {} }),
    rpc(4, 'tools/call', { name: 'context_search', arguments: { query: 'handoff' } }),
    rpc(5, 'tools/call', { name: 'context_show', arguments: { checkpoint_id: other, event_id: '0'.repeat(32) } }),
    rpc(6, 'tools/call', { name: 'context_timeline', arguments: { project: '0'.repeat(32) } }),
    rpc(7, 'tools/call', { name: 'backup' }),
    rpc(8, 'tools/call', { name: 'context_handoff', arguments: { checkpoint_id: local.checkpoint_id, target: 'codex' } }),
    rpc(9, 'tools/call', { name: 'context_handoff', arguments: { checkpoint_id: other, target: 'codex' } }),
  ].map((message) => JSON.stringify(message)).join('\n');
  const responses = cli(['mcp', '-project', project, '-task', 'A'], `${messages}\n`).trim().split('\n').map(JSON.parse);
  assert.deepEqual(responses.map(({ id }) => id), [1, 2, 3, 4, 5, 6, 7, 8, 9]);
  assert.equal(responses[0].result.protocolVersion, '2025-11-25');
  assert.deepEqual(responses[1].result.tools.map(({ name }) => name), ['context_timeline', 'context_search', 'context_show', 'context_handoff']);
  assert.deepEqual(responses[2].result.structuredContent.checkpoints.map(({ checkpoint_id }) => checkpoint_id), [local.checkpoint_id, id]);
  assert.deepEqual(responses[2].result.structuredContent.checkpoints[0].run, { exit_code: 0, workspace: 'stable' });
  const [hit] = responses[3].result.structuredContent.hits;
  assert.equal(hit.checkpoint_id, id);
  assert.equal(responses[4].result.isError, true);
  assert.equal(responses[5].error.code, -32602);
  assert.equal(responses[6].error.code, -32602);
  assert.match(responses[7].result.structuredContent.markdown, /synthetic handoff evidence/);
  assert.match(responses[7].result.structuredContent.markdown, /exit 0.*current files not checked/);
  assert.equal(responses[8].result.isError, true);
  assert.ok(!JSON.stringify(responses).includes('synthetic private scope'));
  const legacyMessages = [rpc('a', 'initialize', { protocolVersion: '2024-11-05' }), rpc(undefined, 'notifications/initialized'),
    rpc('b', 'tools/call', { name: 'context_show', arguments: { checkpoint_id: id, event_id: hit.event_id } })];
  const legacy = cli(['mcp', '-project', project], `${legacyMessages.map(JSON.stringify).join('\n')}\n`).trim().split('\n').map(JSON.parse);
  assert.equal(legacy[0].result.protocolVersion, '2024-11-05');
  assert.equal(legacy[1].result.structuredContent, undefined);
  assert.equal(JSON.parse(legacy[1].result.content[0].text).event.text, 'synthetic handoff evidence');
});
