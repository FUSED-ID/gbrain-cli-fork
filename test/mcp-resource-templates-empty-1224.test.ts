/**
 * resources/templates/list answers with an empty list on both MCP transports.
 *
 * Protects: clients that probe templates on connect get a result, not "method not found",
 * and the HTTP bearer check still runs before that answer.
 * Fails when: either transport drops its handler, or the HTTP one answers before auth.
 * Seams: SDK Client and Server over InMemoryTransport; the legacy HTTP transport over a
 * real socket with engine SQL mocked. No database.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { installCapabilitiesResource } from '../src/mcp/capabilities.ts';
import { startHttpTransport } from '../src/mcp/http-transport.ts';
import { RateLimiter } from '../src/mcp/rate-limit.ts';

describe('resources/templates/list on the SDK server', () => {
  test('a client gets an empty template list', async () => {
    const server = new Server({ name: 'gbrain', version: 'test' }, { capabilities: { tools: {}, resources: {} } });
    installCapabilitiesResource(server, () => ({}));
    const [serverSide, clientSide] = InMemoryTransport.createLinkedPair();
    await server.connect(serverSide);
    const client = new Client({ name: 't', version: '1' }, { capabilities: {} });
    await client.connect(clientSide);
    try {
      expect(await client.listResourceTemplates()).toEqual({ resourceTemplates: [] });
    } finally {
      await client.close();
      await server.close();
    }
  });
});

describe('resources/templates/list on the HTTP transport', () => {
  const TOKEN = 'fixture-valid-token';
  let http: { port: number; stop: (force?: boolean) => unknown };

  beforeAll(async () => {
    const tokenHash = createHash('sha256').update(TOKEN).digest('hex');
    const executeRaw = async (sql: string, params: unknown[] = []) =>
      /^\s*select \* from access_tokens/i.test(sql) && params[0] === tokenHash
        ? [{ id: 'tok-1', name: 'test', permissions: { takes_holders: ['world'] } }]
        : [];
    http = await startHttpTransport({
      port: 0,
      engine: { kind: 'postgres', executeRaw } as any,
      limiters: {
        ip: new RateLimiter({ limit: 1000, windowMs: 60_000, lruCap: 100 }),
        token: new RateLimiter({ limit: 1000, windowMs: 60_000, lruCap: 100 }),
      },
    }) as unknown as typeof http;
  });

  afterAll(() => { http?.stop(true); });

  const probe = (headers: Record<string, string>) => fetch(`http://localhost:${http.port}/mcp`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...headers },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'resources/templates/list' }),
  });

  test('an authenticated call gets an empty template list', async () => {
    const response = await probe({ Authorization: `Bearer ${TOKEN}` });
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ jsonrpc: '2.0', id: 1, result: { resourceTemplates: [] } });
  });

  test('an unauthenticated call is still refused', async () => {
    const response = await probe({});
    expect(response.status).toBe(401);
    expect(await response.text()).not.toContain('resourceTemplates');
  });
});
