#!/usr/bin/env node
/**
 * TutorHub MCP server, over stdio.
 *
 *   TUTORHUB_API_URL=http://localhost:4000 TUTORHUB_TOKEN=<jwt> node dist/index.js
 *
 * `serveStdio` serves both protocol eras from one factory: 2025-era clients
 * (initialize) and 2026-07-28 clients (server/discover). stdout carries the
 * MCP protocol itself, so anything human-readable goes to stderr. The token is
 * never logged. See docs/mcp.md.
 */
import { serveStdio } from '@modelcontextprotocol/server/stdio';
import { TutorHubApi } from './api-client.js';
import { readConfig } from './config.js';
import { createTutorHubServer } from './server.js';

try {
  const config = readConfig(process.env);
  const api = new TutorHubApi(config);
  serveStdio(() => createTutorHubServer(api), {
    onerror: (err) => {
      console.error(`TutorHub MCP server error: ${err.message}`);
    },
  });
  console.error(`TutorHub MCP server running on stdio (API: ${config.apiUrl}).`);
} catch (err) {
  console.error(
    `TutorHub MCP server failed to start: ${err instanceof Error ? err.message : String(err)}`,
  );
  process.exit(1);
}
