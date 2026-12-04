#!/usr/bin/env node
// PreToolUse hook: block reading or editing .env files (secrets).
//
// Blocks `.env` and `.env.*` in any folder (e.g. services/api/.env, apps/marketplace/.env.local,
// .env.ecs-taskdef.json). Allows `.env.example`, which is committed documentation without values.
// Exit code 2 blocks the tool call and shows the message to Claude.
//
// Limitation: this only sees Claude Code's file tools (Read, Edit, Write, ...). A shell command
// such as `cat .env` is not covered here.

import { readFileSync } from 'node:fs';
import { basename } from 'node:path';

let input = {};
try {
  input = JSON.parse(readFileSync(0, 'utf8') || '{}');
} catch {
  process.exit(0); // unreadable input: don't get in the way
}

const path = input.tool_input?.file_path ?? input.tool_input?.notebook_path ?? '';
const name = basename(String(path));

const isEnvFile = name === '.env' || name.startsWith('.env.');
const isExample = name === '.env.example';

if (isEnvFile && !isExample) {
  process.stderr.write(
    `Blocked: ${name} holds secrets, so Claude may not read or edit it (${input.tool_name}). ` +
      'Document new variables in .env.example instead, and ask the user to set the real value.\n',
  );
  process.exit(2);
}
process.exit(0);
