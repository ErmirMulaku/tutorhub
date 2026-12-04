#!/usr/bin/env node
// PostToolUse hook: after Claude edits a .ts/.tsx file, lint that file and typecheck its project.
//
// The project is the nearest folder above the file with a package.json that has a `typecheck`
// script (e.g. services/api, apps/dashboard-ng, packages/ui). Its package name is also its Nx
// project name, so the typecheck runs through Nx (cached, and builds dependencies first).
// On failure, exit code 2 shows the errors to Claude so it fixes them before moving on.

import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join, relative, resolve, sep } from 'node:path';

let input = {};
try {
  input = JSON.parse(readFileSync(0, 'utf8') || '{}');
} catch {
  process.exit(0);
}

const root = resolve(process.env.CLAUDE_PROJECT_DIR ?? input.cwd ?? process.cwd());
const file = resolve(root, String(input.tool_input?.file_path ?? ''));

const skip =
  !/\.tsx?$/.test(file) ||
  !file.startsWith(root + sep) ||
  /[\\/](node_modules|dist|dist-[^\\/]+|\.nx|\.angular)[\\/]/.test(file) ||
  !existsSync(file);
if (skip) process.exit(0);

/** The nearest package.json with a typecheck script, below the repo root. */
function findProject(start) {
  for (let dir = dirname(start); dir.startsWith(root + sep); dir = dirname(dir)) {
    const manifest = join(dir, 'package.json');
    if (existsSync(manifest)) {
      const pkg = JSON.parse(readFileSync(manifest, 'utf8'));
      if (pkg.name && pkg.scripts?.typecheck) return pkg.name;
    }
  }
  return undefined;
}

// Use the same Node that runs this hook for npx (the repo needs Node 22).
const env = {
  ...process.env,
  PATH: `${dirname(process.execPath)}:${process.env.PATH ?? ''}`,
  FORCE_COLOR: '0',
};

function run(label, args) {
  const result = spawnSync('npx', args, { cwd: root, env, encoding: 'utf8' });
  if (result.status === 0) return undefined;
  // Keep the errors; drop npm's lifecycle noise and blank lines.
  const lines = `${result.stdout ?? ''}${result.stderr ?? ''}`
    .split('\n')
    .filter((line) => line.trim() !== '' && !line.startsWith('npm error'));
  return `${label} failed:\n${lines.slice(-60).join('\n')}`;
}

const failures = [];
const lint = run(`eslint ${relative(root, file)}`, ['eslint', '--no-warn-ignored', file]);
if (lint) failures.push(lint);

const project = findProject(file);
if (project) {
  const typecheck = run(`typecheck ${project}`, [
    'nx',
    'run',
    `${project}:typecheck`,
    '--outputStyle=static',
  ]);
  if (typecheck) failures.push(typecheck);
}

if (failures.length > 0) {
  process.stderr.write(`${failures.join('\n\n')}\n\nFix these before continuing.\n`);
  process.exit(2);
}
process.exit(0);
