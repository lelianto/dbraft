import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { chmodSync, copyFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { basename, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';

const root = fileURLToPath(new URL('../', import.meta.url));
const platforms = [
  { os: 'linux', cpu: 'x64', arch: 'amd64' },
  { os: 'linux', cpu: 'arm64', arch: 'arm64' },
  { os: 'darwin', cpu: 'x64', arch: 'amd64' },
  { os: 'darwin', cpu: 'arm64', arch: 'arm64' },
];

try {
  const { values } = parseArgs({ options: {
    version: { type: 'string' }, out: { type: 'string' }, 'host-only': { type: 'boolean' },
  } });
  const { version } = values;
  if (!version || !/^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-(?:0|[1-9]\d*|\d*[A-Za-z-][0-9A-Za-z-]*)(?:\.(?:0|[1-9]\d*|\d*[A-Za-z-][0-9A-Za-z-]*))*)?$/.test(version) || !values.out) {
    throw new Error('Usage: node npm/build-packages.mjs --version <semver> --out <new-directory> [--host-only]');
  }
  const selected = values['host-only'] ? platforms.filter(({ os, cpu }) => os === process.platform && cpu === process.arch) : platforms;
  if (!selected.length) throw new Error('This host has no supported npm platform package');
  const out = resolve(values.out);
  mkdirSync(out);
  const template = JSON.parse(readFileSync(join(root, 'npm/cli/package.json'), 'utf8'));
  const main = { ...template, version, optionalDependencies: {} };
  delete main.private;
  const writeManifest = (folder, manifest) => writeFileSync(join(folder, 'package.json'), `${JSON.stringify(manifest, null, 2)}\n`, { flag: 'wx' });
  let notices;

  for (const { os, cpu, arch } of selected) {
    const target = `${os}-${cpu}`;
    const name = `${template.name}-${target}`;
    const folder = join(out, target);
    mkdirSync(folder);
    mkdirSync(join(folder, 'bin'));
    const binary = join(folder, 'bin', 'dbraft');
    execFileSync('go', ['build', '-trimpath', '-buildvcs=false', '-ldflags', `-X github.com/lelianto/dbraft/internal/cli.version=${version}`, '-o', binary, './cmd/dbraft'], {
      cwd: root, env: { ...process.env, GOOS: os, GOARCH: arch, CGO_ENABLED: '0' }, stdio: 'inherit',
    });
    chmodSync(binary, 0o755);
    if (!notices) {
      const go = (args) => execFileSync('go', args, { cwd: root, encoding: 'utf8' }).trim();
      const goRoot = go(['env', 'GOROOT']);
      const cron = go(['list', '-m', '-f', '{{.Dir}}', 'github.com/robfig/cron/v3']);
      const distribution = basename(goRoot).replace(/^go-/, 'golang-');
      const goLicense = [join(goRoot, 'LICENSE'), `/usr/share/doc/${distribution}-go/copyright`, '/usr/share/doc/golang-go/copyright'].find(existsSync);
      if (!goLicense) throw new Error('Go license unavailable. Use an official Go toolchain or install the distribution copyright file.');
      notices = [
        `Go standard library\n\n${readFileSync(goLicense, 'utf8')}`,
        `github.com/robfig/cron/v3\n\n${readFileSync(join(cron, 'LICENSE'), 'utf8')}`,
      ].join('\n\n');
    }
    writeFileSync(join(folder, 'dbraft.sha256'), `${createHash('sha256').update(readFileSync(binary)).digest('hex')}  bin/dbraft\n`, { flag: 'wx' });
    writeFileSync(join(folder, 'THIRD-PARTY-NOTICES.txt'), notices, { flag: 'wx' });
    copyFileSync(join(root, 'LICENSE'), join(folder, 'LICENSE'));
    writeManifest(folder, { name, version, os: [os], cpu: [cpu], license: template.license, repository: template.repository, files: ['bin/dbraft', 'dbraft.sha256', 'THIRD-PARTY-NOTICES.txt'] });
    main.optionalDependencies[name] = version;
  }

  const mainFolder = join(out, 'cli');
  mkdirSync(mainFolder);
  mkdirSync(join(mainFolder, 'bin'));
  copyFileSync(join(root, 'npm/cli/bin/dbraft.mjs'), join(mainFolder, 'bin/dbraft.mjs'));
  chmodSync(join(mainFolder, 'bin/dbraft.mjs'), 0o755);
  copyFileSync(join(root, 'npm/cli/README.md'), join(mainFolder, 'README.md'));
  copyFileSync(join(root, 'web/public/llms.txt'), join(mainFolder, 'llms.txt'));
  copyFileSync(join(root, 'LICENSE'), join(mainFolder, 'LICENSE'));
  writeManifest(mainFolder, main);
  const discovery = JSON.parse(readFileSync(join(root, 'web/public/.well-known/mcp.json'), 'utf8'));
  writeFileSync(join(mainFolder, 'server.json'), `${JSON.stringify({ ...discovery, version, packages: [{
    registryType: 'npm', identifier: main.name, version, transport: { type: 'stdio' },
    packageArguments: [
      { type: 'positional', value: 'mcp' },
      { type: 'named', name: '-project', description: 'Authorized DBRaft context project ID', isRequired: true },
      { type: 'named', name: '-task', description: 'Restrict access to one task' },
      { type: 'named', name: '-worktree', description: 'Restrict access to one worktree ID' },
    ],
    environmentVariables: [{ name: 'DBRAFT_CONTEXT_DIR', description: 'Absolute path to the local DBRaft context store' }],
  }] }, null, 2)}\n`, { flag: 'wx' });
  console.log(`Prepared ${selected.length} platform packages and the launcher in ${out}`);
} catch (error) {
  console.error(`dbraft npm staging: ${error.message}`);
  process.exitCode = 1;
}
