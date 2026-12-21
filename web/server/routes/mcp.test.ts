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

  it('rejects oversized request bodies', async () => {
    const res = await app.request('/mcp', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Accept: 'application/json, text/event-stream',
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/call',
        params: {
          name: 'search_walks',
          arguments: { user: 'x'.repeat(100_000) },
        },
      }),
    })
    expect(res.status).toBe(413)
    expect(search).not.toHaveBeenCalled()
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

describe('search_walks', () => {
  it('passes uid null and maps rows', async () => {
    vi.mocked(search).mockResolvedValue({
      count: 1,
      offset: 0,
      rows: [
        {
          id: 1,
          uid: 'u1',
          date: '2026-01-01',
          title: 'w',
          length: 2.5,
          draft: false,
          image: 'i.jpg',
        },
      ],
    })
    const r = await callTool('search_walks', {
      year: '2026',
      filter: 'neighborhood',
      center: '35.6,139.7',
      radius: 500,
    })
    expect(search).toHaveBeenCalledWith(
      expect.objectContaining({
        year: '2026',
        filter: 'neighborhood',
        center: '35.6,139.7',
        radius: '500',
      }),
      null,
      expect.anything(),
    )
    // offset 0 from the service means no next page: omitted.
    expect(r.structuredContent).toEqual({
      count: 1,
      rows: [{ id: 1, uid: 'u1', date: '2026-01-01', title: 'w', length: 2.5 }],
    })
  })

  it('ignores session cookies', async () => {
    vi.mocked(search).mockResolvedValue({ count: 0, rows: [] })
    await callTool(
      'search_walks',
      {},
      {
        Cookie: 'better-auth.session_token=x',
      },
    )
    expect(vi.mocked(search).mock.calls[0][1]).toBeNull()
  })

  it('rejects unsupported filters', async () => {
    const r = await callTool('search_walks', { filter: 'crossing' })
    expect(r.isError).toBe(true)
    expect(search).not.toHaveBeenCalled()
  })

  it('requires center and radius with a location filter', async () => {
    const r = await callTool('search_walks', {
      filter: 'start',
      center: '35.6,139.7',
    })
    expect(r.isError).toBe(true)
    expect(search).not.toHaveBeenCalled()
  })

  it('surfaces service errors as tool errors', async () => {
    vi.mocked(search).mockResolvedValue({
      count: 0,
      rows: [],
      error: 'Invalid year',
    })
    const r = await callTool('search_walks', { year: 'abc' })
    expect(r.isError).toBe(true)
    expect(r.content[0].text).toContain('Invalid year')
    // Validation errors are answered before the service is reached.
    expect(search).not.toHaveBeenCalled()
  })

  it('rejects dates that are not YYYY-MM-DD', async () => {
    for (const date of ['2024/01/05', 'last Sunday', '2024-13-45']) {
      const r = await callTool('search_walks', { date })
      expect(r.isError).toBe(true)
    }
    expect(search).not.toHaveBeenCalled()
  })

  it('hides database errors behind a generic message', async () => {
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {})
    vi.mocked(search).mockResolvedValue({
      count: 0,
      rows: [],
      error: 'Failed query: select secret',
    })
    const r = await callTool('search_walks', { date: '2024-01-05' })
    expect(r.isError).toBe(true)
    expect(r.content[0].text).toBe('Internal error')
    expect(spy).toHaveBeenCalled()
    spy.mockRestore()
  })
})

describe('get_walk', () => {
  const walk = {
    id: 1,
    uid: 'u1',
    date: '2026-01-01',
    title: 'w',
    length: 2.5,
    draft: false,
    path: [
      [139.7, 35.6],
      [139.8, 35.7],
    ],
  }

  it('omits path by default and calls with uid null', async () => {
    vi.mocked(getItem).mockResolvedValue(walk)
    const r = await callTool('get_walk', { id: 1 })
    expect(getItem).toHaveBeenCalledWith(1, null)
    expect(r.structuredContent).toEqual({
      id: 1,
      uid: 'u1',
      date: '2026-01-01',
      title: 'w',
      length: 2.5,
    })
  })

  it('includes path on request', async () => {
    vi.mocked(getItem).mockResolvedValue(walk)
    const r = await callTool('get_walk', { id: 1, include_path: true })
    expect(r.structuredContent).toMatchObject({ path: walk.path })
  })

  it.each([undefined, null])(
    'hides missing and draft walks alike (%s)',
    async (v) => {
      vi.mocked(getItem).mockResolvedValue(v)
      const r = await callTool('get_walk', { id: 1 })
      expect(r.isError).toBe(true)
      expect(r.content[0].text).toBe('Walk not found')
    },
  )
})

describe('review fixes', () => {
  it('search_walks tolerates null length and uid from legacy rows', async () => {
    vi.mocked(search).mockResolvedValue({
      count: 1,
      offset: 0,
      rows: [
        {
          id: 1,
          uid: null as unknown as string,
          date: '2026-01-01',
          title: 'w',
          length: null as unknown as number,
        },
      ],
    })
    const r = await callTool('search_walks', {})
    expect(r.isError).toBeFalsy()
    expect(r.structuredContent).toEqual({
      count: 1,
      rows: [{ id: 1, date: '2026-01-01', title: 'w' }],
    })
  })

  it('get_walk tolerates null length and uid', async () => {
    vi.mocked(getItem).mockResolvedValue({
      id: 1,
      uid: null as unknown as string,
      date: '2026-01-01',
      title: 'w',
      length: null as unknown as number,
    })
    const r = await callTool('get_walk', { id: 1 })
    expect(r.isError).toBeFalsy()
    expect(r.structuredContent).toEqual({
      id: 1,
      date: '2026-01-01',
      title: 'w',
    })
  })

  it('search_walks omits offset on the last page and keeps the next one otherwise', async () => {
    vi.mocked(search).mockResolvedValue({ count: 0, offset: 0, rows: [] })
    expect((await callTool('search_walks', {})).structuredContent).toEqual({
      count: 0,
      rows: [],
    })
    vi.mocked(search).mockResolvedValue({ count: 50, offset: 20, rows: [] })
    expect((await callTool('search_walks', {})).structuredContent).toEqual({
      count: 50,
      offset: 20,
      rows: [],
    })
  })

  it('get_walk rejects ids beyond the int4 primary key', async () => {
    const r = await callTool('get_walk', { id: 3000000000 })
    expect(r.isError).toBe(true)
    expect(getItem).not.toHaveBeenCalled()
  })

  it.each([
    ['get_walk', { id: 1 }],
    ['list_users', {}],
  ])('%s hides internal error details and logs them', async (name, args) => {
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {})
    const failure = new Error('Failed query: select secret')
    vi.mocked(getItem).mockRejectedValue(failure)
    vi.mocked(getUsers).mockRejectedValue(failure)
    const r = await callTool(name, args)
    expect(r.isError).toBe(true)
    expect(r.content[0].text).toBe('Internal error')
    expect(spy).toHaveBeenCalledWith(expect.any(String), failure)
    spy.mockRestore()
  })
})
