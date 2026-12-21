import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js'
import { z } from 'zod'
import {
  MAX_SEARCH_LIMIT,
  MAX_SEARCH_OFFSET,
  SEARCH_ORDERS,
  searchPropsSchema,
} from '@/lib/utils/search-params-schema'
import type { AppCache } from '@/server/cache/types'
import { getItem, getUsers, search } from '@/server/services/walks'
import type { WalkT } from '@/types'

// Read-only tools over the public view of walklog: every service call runs as
// an anonymous visitor (uid null), so drafts and walks of inactive users are
// never returned (the services enforce both).

const ok = <T extends Record<string, unknown>>(data: T): CallToolResult => ({
  content: [{ type: 'text', text: JSON.stringify(data) }],
  structuredContent: data,
})

export const toolError = (message: string): CallToolResult => ({
  isError: true,
  content: [{ type: 'text', text: message }],
})

// Unexpected failures (DB errors) are logged and answered generically, like
// the /api routes, so query text never reaches the client.
const guarded =
  <A extends unknown[]>(
    name: string,
    handler: (...args: A) => Promise<CallToolResult>,
  ) =>
  async (...args: A): Promise<CallToolResult> => {
    try {
      return await handler(...args)
    } catch (error) {
      console.error(`mcp ${name} error`, error)
      return toolError('Internal error')
    }
  }

// walks.id is an int4 serial.
const MAX_WALK_ID = 2147483647

const userSchema = z.object({ uid: z.string(), displayName: z.string() })

// Route-input filters (crossing / hausdorff / frechet) need an encoded path an
// AI cannot reasonably produce, and `cities` needs jcodes with no name lookup.
const LOCATION_FILTERS = ['neighborhood', 'start', 'end'] as const

// `distance` is only computed for hausdorff/frechet, so nearest_first would
// sort by a constant here.
const MCP_SEARCH_ORDERS = SEARCH_ORDERS.filter(
  (order) => order !== 'nearest_first',
) as [Exclude<(typeof SEARCH_ORDERS)[number], 'nearest_first'>, ...string[]]

const walkSummarySchema = z.object({
  id: z.number(),
  uid: z.string().optional(),
  date: z.string(),
  title: z.string(),
  comment: z.string().optional(),
  length: z.number().optional(),
})

// walks.uid / length / comment are nullable columns that asWalkT passes
// through as-is; the output schema only allows them to be absent.
const toSummary = ({ id, uid, date, title, comment, length }: WalkT) => ({
  id,
  uid: uid ?? undefined,
  date,
  title,
  comment: comment ?? undefined,
  length: length ?? undefined,
})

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
    guarded('list_users', async () => {
      const users = await getUsers(cache)
      return ok({
        users: users.map(({ uid, displayName }) => ({ uid, displayName })),
      })
    }),
  )

  server.registerTool(
    'search_walks',
    {
      title: 'Search walks',
      description:
        'Search published walks. All filters are optional and combine with AND. ' +
        'Location filters need both `center` and `radius`: `neighborhood` ' +
        'matches walks whose route passes within `radius` meters of `center`; ' +
        '`start` / `end` match walks that start / end there. ' +
        'Lengths are in kilometers.',
      inputSchema: {
        date: z.iso.date().optional().describe('Exact date, YYYY-MM-DD'),
        user: z.string().optional().describe('uid from list_users'),
        year: z.string().optional().describe('e.g. "2024"'),
        month: z.string().optional().describe('1-12'),
        filter: z.enum(['', ...LOCATION_FILTERS]).optional(),
        center: z
          .string()
          .optional()
          .describe('"latitude,longitude", e.g. "35.681,139.767"'),
        radius: z.number().positive().optional().describe('Meters'),
        order: z
          .enum(MCP_SEARCH_ORDERS)
          .optional()
          .describe('Default newest_first'),
        limit: z.number().int().min(1).max(MAX_SEARCH_LIMIT).optional(),
        offset: z.number().int().min(0).max(MAX_SEARCH_OFFSET).optional(),
      },
      outputSchema: {
        count: z.number().describe('Total matches'),
        offset: z
          .number()
          .optional()
          .describe('Offset of the next page; absent when there are no more'),
        rows: z.array(walkSummarySchema),
      },
      annotations: { readOnlyHint: true },
    },
    guarded('search_walks', async ({ radius, ...props }) => {
      if (props.filter && (!props.center || radius === undefined)) {
        return toolError('center and radius are required for this filter')
      }
      const searchProps = {
        ...props,
        radius: radius === undefined ? undefined : String(radius),
      }
      // Validate here so that only validation messages reach the client: the
      // service also reports DB failures (query text included) as `error`.
      const parsed = searchPropsSchema.safeParse(searchProps)
      if (!parsed.success) {
        return toolError(parsed.error.issues[0].message)
      }
      const result = await search(searchProps, null, cache)
      if (result.error) {
        console.error('mcp search_walks error', result.error)
        return toolError('Internal error')
      }
      return ok({
        count: result.count ?? 0,
        // The service reports 0 when there is no next page.
        offset: result.offset || undefined,
        rows: result.rows.map(toSummary),
      })
    }),
  )

  server.registerTool(
    'get_walk',
    {
      title: 'Get a walk',
      description:
        'Get one published walk by id. The route (`path`, a list of ' +
        '[longitude, latitude] points) can be long, so it is only returned ' +
        'when include_path is true.',
      inputSchema: {
        id: z.number().int().min(1).max(MAX_WALK_ID),
        include_path: z.boolean().optional().describe('Default false'),
      },
      outputSchema: {
        ...walkSummarySchema.shape,
        image: z.string().optional().describe('Photo URL'),
        path: z.array(z.array(z.number())).optional(),
      },
      annotations: { readOnlyHint: true },
    },
    guarded('get_walk', async ({ id, include_path }) => {
      const walk = await getItem(id, null)
      // null is someone else's draft: same answer as a missing id.
      if (!walk) {
        return toolError('Walk not found')
      }
      return ok({
        ...toSummary(walk),
        image: walk.image,
        path: include_path ? walk.path : undefined,
      })
    }),
  )
}
