import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js'
import { z } from 'zod'
import type { AppCache } from '@/server/cache/types'
import { getUsers } from '@/server/services/walks'

// Read-only tools over the public view of walklog: every service call runs as
// an anonymous visitor (uid null), so drafts and inactive users never leak.

const ok = <T extends Record<string, unknown>>(data: T): CallToolResult => ({
  content: [{ type: 'text', text: JSON.stringify(data) }],
  structuredContent: data,
})

export const toolError = (message: string): CallToolResult => ({
  isError: true,
  content: [{ type: 'text', text: message }],
})

const userSchema = z.object({ uid: z.string(), displayName: z.string() })

export const registerWalkTools = (server: McpServer, cache: AppCache): void => {
  server.registerTool(
    'list_users',
    {
      title: 'List users',
      description:
        'List the users who post walks. Use a uid as the `user` filter of search_walks.',
      outputSchema: { users: z.array(userSchema) },
      annotations: { readOnlyHint: true },
    },
    async () => {
      const users = await getUsers(cache)
      return ok({
        users: users.map(({ uid, displayName }) => ({ uid, displayName })),
      })
    },
  )

  server.registerTool(
    'search_walks',
    {
      title: 'Search walks',
      description: 'Search walks.',
      inputSchema: {},
      annotations: { readOnlyHint: true },
    },
    () => toolError('Not implemented'),
  )

  server.registerTool(
    'get_walk',
    {
      title: 'Get a walk',
      description: 'Get one walk by id.',
      inputSchema: {},
      annotations: { readOnlyHint: true },
    },
    () => toolError('Not implemented'),
  )
}
