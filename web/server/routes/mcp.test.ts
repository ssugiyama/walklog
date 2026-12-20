import { memoryCache } from '@/server/cache/memory'
import { createApp } from '@/server/app'

vi.mock('@/lib/auth', () => ({
  getAuth: vi.fn(async () => ({
    api: { getSession: async () => null },
    handler: async () => new Response('auth-ok'),
  })),
}))

vi.mock('../../lib/drizzle/db', () => ({ getDb: async () => ({}) }))

vi.mock('@/server/services/walks', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('@/server/services/walks')>()
  return {
    ...actual,
    getUsers: vi.fn(),
    search: vi.fn(),
    getItem: vi.fn(),
  }
})

import { getItem, getUsers, search } from '@/server/services/walks'

const app = createApp({
  getTemplate: async () => '',
  cache: () => memoryCache(),
})

type RpcResponse = {
  result?: Record<string, unknown>
  error?: { message: string }
}

type ToolResult = {
  isError?: boolean
  structuredContent?: unknown
  content: { type: 'text'; text: string }[]
}

let nextId = 1

const rpc = (
  method: string,
  params?: object,
  headers: Record<string, string> = {},
): Response | Promise<Response> =>
  app.request('/mcp', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Accept: 'application/json, text/event-stream',
      ...headers,
    },
    body: JSON.stringify({ jsonrpc: '2.0', id: nextId++, method, params }),
  })

// The transport answers with JSON (enableJsonResponse) but tolerate SSE too.
const parse = async (res: Response): Promise<RpcResponse> => {
  const text = await res.text()
  const data = text.startsWith('{')
    ? text
    : text
        .split('\n')
        .filter((line) => line.startsWith('data: '))
        .map((line) => line.slice('data: '.length))
        .join('')
  return JSON.parse(data) as RpcResponse
}

const callTool = async (
  name: string,
  args: object = {},
  headers: Record<string, string> = {},
): Promise<ToolResult> => {
  const res = await rpc('tools/call', { name, arguments: args }, headers)
  const body = await parse(res)
  if (body.error) {
    // Input validation failures surface as protocol errors in some SDK
    // versions; normalize them into a tool error for the assertions below.
    return {
      isError: true,
      content: [{ type: 'text', text: body.error.message }],
    }
  }
  return body.result as unknown as ToolResult
}

beforeEach(() => {
  vi.mocked(getUsers).mockReset()
  vi.mocked(search).mockReset()
  vi.mocked(getItem).mockReset()
})

describe('/mcp', () => {
  it('lists the three tools', async () => {
    const res = await rpc('tools/list')
    expect(res.status).toBe(200)
    const tools = (await parse(res)).result?.tools as { name: string }[]
    expect(tools.map((t) => t.name).sort()).toEqual([
      'get_walk',
      'list_users',
      'search_walks',
    ])
  })

  it('rejects GET without hanging', async () => {
    const res = await app.request('/mcp', {
      headers: { Accept: 'text/event-stream' },
    })
    expect(res.status).toBeGreaterThanOrEqual(400)
  })
})

describe('list_users', () => {
  it('returns only uid and displayName', async () => {
    vi.mocked(getUsers).mockResolvedValue([
      {
        uid: 'u1',
        displayName: 'Alice',
        photoURL: 'http://x/p.png',
        active: true,
      },
    ])
    const r = await callTool('list_users')
    expect(r.isError).toBeFalsy()
    expect(r.structuredContent).toEqual({
      users: [{ uid: 'u1', displayName: 'Alice' }],
    })
    expect(JSON.stringify(r)).not.toContain('p.png')
  })
})
