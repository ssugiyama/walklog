# 閲覧専用 MCP サーバー Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Hono アプリに `/mcp`(Streamable HTTP・ステートレス・認証なし)を追加し、散歩の検索・詳細・ユーザー一覧を閲覧専用 MCP ツールとして公開する。

**Architecture:** `server/routes/mcp.ts` がリクエストごとに `McpServer` と `@hono/mcp` の `StreamableHTTPTransport` を生成し、`server/mcp/tools.ts` の `registerWalkTools` でツールを登録する。ツールは `server/services/walks.ts` の既存関数を uid `null` で呼ぶだけ。`createApp` で `/api` の隣にマウントする。

**Tech Stack:** Hono 4, `@modelcontextprotocol/sdk` ^1.32, `@hono/mcp` ^0.4, zod 4, vitest(`vp test`)

**Spec:** `docs/superpowers/specs/2026-12-21-mcp-readonly-design.md`

## Global Constraints

- 閲覧専用。Cookie / セッションを読まない。サービス関数に渡す uid は常に `null`。
- ステートレス: `sessionIdGenerator: undefined`、`McpServer` とトランスポートはリクエストごとに生成(モジュールスコープで共有しない)。
- Node / Workers 両方で動くこと(Node 専用 API を使わない)。
- `search_walks` の `filter` は `''` / `neighborhood` / `start` / `end` のみ。
- `list_users` は `uid` と `displayName` のみ返す。
- `get_walk` は `include_path` 既定 false で `path` を除く。存在しない / 他人の下書きは同じエラー文言 `Walk not found`。
- AGENTS.md の null/undefined 規約に従う(MCP SDK・既存サービスの `null` は例外として扱ってよい)。
- テストはサービス関数をモックする(`server/routes/api.test.ts` と同じ方針。サービス自体は `walks.test.ts` で pglite テスト済み)。※spec の「pglite」からの変更は実装側の判断。

## Review Focus

1. 他人の下書き id を `get_walk` に渡す → 存在しない id と同じエラーで、内容が漏れない(Task 3 でテスト)。
2. Cookie 付きリクエストでも uid は `null` のまま → ログインユーザーの下書きが MCP に出ない(Task 2 でテスト)。
3. `filter: 'crossing'` など非対応 filter → zod 入力検証でエラー(Task 2 でテスト)。
4. 不正値(`year: 'abc'`)→ サービスの `error` が `isError: true` のツール結果として返り、HTTP 500 にならない(Task 2 でテスト)。
5. `filter: 'neighborhood'` なのに `center` / `radius` がない → サービスが `props.center.split` で TypeError を投げるため、ツール側で検証して `isError` を返す(Task 2 でテスト)。

(GET `/mcp` がハングせず 4xx/405 を返すことも Task 1 でテストする。)

---

### Task 1: `/mcp` エンドポイントと `list_users`

**Files:**
- Modify: `package.json`(`vp add @modelcontextprotocol/sdk @hono/mcp`)
- Create: `server/mcp/tools.ts`
- Create: `server/routes/mcp.ts`
- Modify: `server/app.ts`(`/api` の直後、`/` より前に `.route('/mcp', createMcpRoutes(platform))`)
- Test: `server/routes/mcp.test.ts`

**Interfaces:**
- Produces:
  - `registerWalkTools(server: McpServer, cache: AppCache): void`(`server/mcp/tools.ts`)
  - `createMcpRoutes(platform: Platform): Hono`(`server/routes/mcp.ts`、パス `/` で `all` を受ける)
  - テストヘルパー `rpc(method: string, params?: object): Promise<Response>` と `callTool(name: string, args?: object): Promise<{ isError?: boolean; structuredContent?: unknown; content: { type: 'text'; text: string }[] }>`(`mcp.test.ts` 内)。POST `/mcp`、ヘッダ `Content-Type: application/json` と `Accept: application/json, text/event-stream`。

- [ ] **Step 1: 依存追加** — `vp add @modelcontextprotocol/sdk @hono/mcp`。成功すれば `package.json` に両方が入る。

- [ ] **Step 2: 失敗するテストを書く**(`mcp.test.ts`。`@/server/services/walks` を `vi.mock` し `getUsers`, `search`, `getItem` を `vi.fn()` に、`../../lib/drizzle/db` は `getDb: async () => ({})`。`app = createApp({ getTemplate: async () => '', cache: () => memoryCache() })`)

```ts
it('lists the three tools', async () => {
  const res = await rpc('tools/list')
  expect(res.status).toBe(200)
  const names = (await parse(res)).result.tools.map((t) => t.name).sort()
  expect(names).toEqual(['get_walk', 'list_users', 'search_walks'])
})

it('list_users returns only uid and displayName', async () => {
  vi.mocked(getUsers).mockResolvedValue([
    { uid: 'u1', displayName: 'Alice', photoURL: 'http://x/p.png', active: true },
  ])
  const r = await callTool('list_users')
  expect(r.structuredContent).toEqual({ users: [{ uid: 'u1', displayName: 'Alice' }] })
  expect(JSON.stringify(r)).not.toContain('p.png')
})

it('rejects GET without hanging', async () => {
  const res = await app.request('/mcp', { headers: { Accept: 'text/event-stream' } })
  expect(res.status).toBeGreaterThanOrEqual(400)
})
```

`parse(res)` は JSON か SSE(`data: ` 行)のどちらでも JSON-RPC 応答を取り出す小ヘルパー。`search_walks` / `get_walk` は Task 1 では登録だけ(ハンドラは Task 2/3 で中身を書く。この段階では `isError` を返す仮実装でよい)。

- [ ] **Step 3: 失敗を確認** — `vp test run server/routes/mcp.test.ts` → FAIL(`createApp` が `/mcp` を持たない)。

- [ ] **Step 4: 実装** — `createMcpRoutes`: `new McpServer({ name: 'walklog', version: '1.0.0' })` → `registerWalkTools(server, platform.cache(c))` → `new StreamableHTTPTransport({ sessionIdGenerator: undefined, enableJsonResponse: true })` → `server.connect(transport)` → `return transport.handleRequest(c)`。`list_users` は `outputSchema: { users: z.array(z.object({ uid: z.string(), displayName: z.string() })) }` で `structuredContent` と同内容の JSON テキストを返す。`@hono/mcp` が Workers ビルドで問題を起こす場合は SDK の `WebStandardStreamableHTTPServerTransport` に置き換えてよい。

- [ ] **Step 5: 通過確認** — `vp test run server/routes/mcp.test.ts` → PASS。`vp run build` も成功すること。

- [ ] **Step 6: Commit**

```bash
git add package.json pnpm-lock.yaml server/mcp/tools.ts server/routes/mcp.ts server/routes/mcp.test.ts server/app.ts
git commit -m "feat(mcp): add read-only /mcp endpoint with list_users"
```

### Task 2: `search_walks`

**Files:**
- Modify: `server/mcp/tools.ts`
- Test: `server/routes/mcp.test.ts`

**Interfaces:**
- Consumes: `registerWalkTools`, `callTool`(Task 1)、`search(props: SearchProps, uid: string | null, cache: AppCache)`、`SEARCH_ORDERS`, `MAX_SEARCH_LIMIT`, `MAX_SEARCH_OFFSET`(`lib/utils/search-params-schema.ts`)
- Produces: ツール `search_walks`。入力 `{ date?, user?, year?, month?, filter?: '' | 'neighborhood' | 'start' | 'end', center?: string /* "lat,lng" */, radius?: number /* m */, order?: Exclude<SearchOrder, 'nearest_first'>, limit?: number, offset?: number }`。出力 `{ count: number, offset?: number, rows: { id, date, title, comment?, length?, uid }[] }`。

- [ ] **Step 1: 失敗するテストを書く**

```ts
it('search_walks passes uid null and maps rows', async () => {
  vi.mocked(search).mockResolvedValue({
    count: 1, offset: 0,
    rows: [{ id: 1, uid: 'u1', date: '2026-01-01', title: 'w', length: 2.5, draft: false, image: 'i.jpg' }],
  })
  const r = await callTool('search_walks', { year: '2026', filter: 'neighborhood', center: '35.6,139.7', radius: 500 })
  expect(search).toHaveBeenCalledWith(
    expect.objectContaining({ year: '2026', filter: 'neighborhood', center: '35.6,139.7', radius: '500' }),
    null, expect.anything(),
  )
  expect(r.structuredContent).toEqual({
    count: 1, offset: 0,
    rows: [{ id: 1, uid: 'u1', date: '2026-01-01', title: 'w', length: 2.5 }],
  })
})

it('search_walks ignores session cookies', async () => {
  vi.mocked(search).mockResolvedValue({ count: 0, rows: [] })
  await callTool('search_walks', {}, { Cookie: 'better-auth.session_token=x' })
  expect(vi.mocked(search).mock.calls[0][1]).toBeNull()
})

it('search_walks rejects unsupported filters', async () => {
  const r = await callTool('search_walks', { filter: 'crossing' })
  expect(r.isError).toBe(true)
  expect(search).not.toHaveBeenCalled()
})

it('search_walks requires center and radius with a location filter', async () => {
  const r = await callTool('search_walks', { filter: 'start', center: '35.6,139.7' })
  expect(r.isError).toBe(true)
  expect(search).not.toHaveBeenCalled()
})

it('search_walks surfaces service errors as tool errors', async () => {
  vi.mocked(search).mockResolvedValue({ count: 0, rows: [], error: 'Invalid year' })
  const r = await callTool('search_walks', { year: 'abc' })
  expect(r.isError).toBe(true)
  expect(r.content[0].text).toContain('Invalid year')
})
```

(`callTool` に任意の第 3 引数 `headers` を足す。)

- [ ] **Step 2: 失敗を確認** — `vp test run server/routes/mcp.test.ts` → 上記 5 件 FAIL。

- [ ] **Step 3: 実装** — `radius` は `String()` で `SearchProps` に渡す。`rows` は id, date, title, comment, length, uid だけを取り出す(`draft`, `image`, `distance`, `path` は除く)。`error` があれば `{ isError: true, content: [{ type: 'text', text: error }] }`。`filter` が neighborhood/start/end のとき `center` と `radius` が両方なければ `isError`(`center and radius are required for this filter`)で、`search` は呼ばない。`order` の enum から `nearest_first` を除く(distance は hausdorff/frechet でしか計算されないため)。ツール説明文に filter の意味(neighborhood=経路が center から radius m 以内を通る、start/end=始点/終点が範囲内)を書く。

- [ ] **Step 4: 通過確認** — `vp test run server/routes/mcp.test.ts` → PASS。

- [ ] **Step 5: Commit** — `git commit -am "feat(mcp): add search_walks tool"`

### Task 3: `get_walk`

**Files:**
- Modify: `server/mcp/tools.ts`
- Test: `server/routes/mcp.test.ts`

**Interfaces:**
- Consumes: `callTool`(Task 1)、`getItem(id: number, uid: string | null): Promise<WalkT | null | undefined>`
- Produces: ツール `get_walk`。入力 `{ id: number /* int >= 1 */, include_path?: boolean /* default false */ }`。出力は `WalkT` から `draft`, `stale`, `distance` を除いたもの(`include_path` false なら `path` も除く)。

- [ ] **Step 1: 失敗するテストを書く**

```ts
const walk = { id: 1, uid: 'u1', date: '2026-01-01', title: 'w', length: 2.5, draft: false, path: [[139.7, 35.6], [139.8, 35.7]] }

it('get_walk omits path by default and calls with uid null', async () => {
  vi.mocked(getItem).mockResolvedValue(walk)
  const r = await callTool('get_walk', { id: 1 })
  expect(getItem).toHaveBeenCalledWith(1, null)
  expect(r.structuredContent).toEqual({ id: 1, uid: 'u1', date: '2026-01-01', title: 'w', length: 2.5 })
})

it('get_walk includes path on request', async () => {
  vi.mocked(getItem).mockResolvedValue(walk)
  const r = await callTool('get_walk', { id: 1, include_path: true })
  expect(r.structuredContent).toMatchObject({ path: walk.path })
})

it.each([undefined, null])('get_walk hides missing and draft walks alike (%s)', async (v) => {
  vi.mocked(getItem).mockResolvedValue(v)
  const r = await callTool('get_walk', { id: 1 })
  expect(r.isError).toBe(true)
  expect(r.content[0].text).toBe('Walk not found')
})
```

- [ ] **Step 2: 失敗を確認** — `vp test run server/routes/mcp.test.ts` → FAIL。

- [ ] **Step 3: 実装** — 上記 Interfaces どおり。

- [ ] **Step 4: 全体検証** — `vp check` と `vp test` → いずれもエラーなし。`vp dev` 起動後 `curl -s -X POST localhost:3000/mcp -H 'Content-Type: application/json' -H 'Accept: application/json, text/event-stream' -d '{"jsonrpc":"2.0","id":1,"method":"tools/list"}'` で 3 ツールが返る。

- [ ] **Step 5: Commit** — `git commit -am "feat(mcp): add get_walk tool"`
