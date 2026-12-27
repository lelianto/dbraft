#!/usr/bin/env node
import { spawn } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { constants } from 'node:os';
import { dirname, join } from 'node:path';

const require = createRequire(import.meta.url);
const manifest = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
const name = `@dbraft/cli-${process.platform}-${process.arch}`;
const installation = 'https://github.com/lelianto/dbraft/blob/main/docs/installation.md';

function resolveBinary() {
  if (!Object.hasOwn(manifest.optionalDependencies ?? {}, name)) {
    throw new Error(`DBRaft has no npm binary for ${process.platform}/${process.arch}. See ${installation}`);
  }
  let packagePath;
  try {
    packagePath = require.resolve(`${name}/package.json`);
  } catch (error) {
    if (error.code !== 'MODULE_NOT_FOUND') throw error;
    throw new Error(`Install ${name}@${manifest.version} with optional dependencies enabled. See ${installation}`);
  }
  const platformPackage = JSON.parse(readFileSync(packagePath, 'utf8'));
  if (platformPackage.name !== name || platformPackage.version !== manifest.version) {
    throw new Error(`Expected ${name}@${manifest.version}. Reinstall the matching platform package. See ${installation}`);
  }
  return join(dirname(packagePath), 'bin', 'dbraft');
}

try {
  const child = spawn(resolveBinary(), process.argv.slice(2), { stdio: 'inherit' });
  const forward = (signal) => () => child.kill(signal);
  const interrupt = forward('SIGINT');
  const terminate = forward('SIGTERM');
  process.on('SIGINT', interrupt);
  process.on('SIGTERM', terminate);
  child.once('error', (error) => {
    console.error(`dbraft: ${error.message}`);
    process.exitCode = 1;
  });
  child.once('close', (code, signal) => {
    process.off('SIGINT', interrupt);
    process.off('SIGTERM', terminate);
    process.exitCode = code ?? (signal ? 128 + (constants.signals[signal] ?? 0) : 1);
  });
} catch (error) {
  console.error(`dbraft: ${error.message}`);
  process.exitCode = 1;
}
