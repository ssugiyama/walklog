import { StreamableHTTPTransport } from '@hono/mcp'
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { Hono } from 'hono'
import { registerWalkTools } from '@/server/mcp/tools'
import type { Platform } from '@/server/platform'

// Read-only, unauthenticated MCP endpoint (Streamable HTTP). Stateless: a
// fresh server and transport per request, since Workers cannot share them
// across requests. No cookies are read, so the /api same-origin check (CSRF)
// does not apply here.
//
// Only POST: without sessions there is nothing to push on a standalone GET
// SSE stream (it would just stay open) and nothing for DELETE to end.
export const createMcpRoutes = (platform: Platform) =>
  new Hono()
    .post('/', async (c) => {
      const server = new McpServer({ name: 'walklog', version: '1.0.0' })
      registerWalkTools(server, platform.cache(c))
      const transport = new StreamableHTTPTransport({
        sessionIdGenerator: undefined,
        enableJsonResponse: true,
      })
      await server.connect(transport)
      const res = await transport.handleRequest(c)
      return res ?? c.body(null, 202)
    })
    .all('/', (c) =>
      c.json(
        {
          jsonrpc: '2.0',
          error: { code: -32000, message: 'Method not allowed.' },
          id: null,
        },
        405,
        { Allow: 'POST' },
      ),
    )
