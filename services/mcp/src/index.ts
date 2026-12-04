#!/usr/bin/env node
/**
 * TutorHub MCP server (read-only, Version 1), over stdio.
 *
 *   TUTORHUB_API_URL=http://localhost:4000 TUTORHUB_TOKEN=<jwt> node dist/index.js
 *
 * stdout carries the MCP protocol itself, so anything human-readable goes to
 * stderr. The token is never logged. See docs/mcp.md.
 */
import { StdioServerTransport } from '@modelcontextprotocol/server/stdio';
import { TutorHubApi } from './api-client.js';
import { readConfig } from './config.js';
import { createTutorHubServer } from './server.js';

async function main(): Promise<void> {
  const config = readConfig(process.env);
  const server = createTutorHubServer(new TutorHubApi(config));
  await server.connect(new StdioServerTransport());
  console.error(`TutorHub MCP server running on stdio (API: ${config.apiUrl}).`);
}

main().catch((err: unknown) => {
  console.error(
    `TutorHub MCP server failed to start: ${err instanceof Error ? err.message : String(err)}`,
  );
  process.exit(1);
});
