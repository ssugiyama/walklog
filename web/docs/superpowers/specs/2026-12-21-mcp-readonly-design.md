# 閲覧専用 MCP サーバー 設計

## 目的

AI クライアント(Claude Code / Claude.ai など)から URL を登録するだけで walklog の散歩データを閲覧できるようにする。閲覧専用・認証なしで、未ログインの閲覧者が Web で見られるのと同じ公開データだけを返す。

## ゴール / 非ゴール

- ゴール: 散歩の検索・詳細取得・ユーザー一覧を MCP ツールとして提供する。Node / Cloudflare Workers の両ターゲットで動く。
- 非ゴール: 書き込み(保存・削除)、認証(OAuth)、経路入力型の検索(crossing / hausdorff / frechet)、市区町村検索(名前→jcode の解決手段が現状ない。将来追加候補)。
- アンチゴール: 下書きや非アクティブユーザーなど、未ログイン閲覧者に見えないデータが漏れること。

## アプローチ

| 案 | 内容 | 判断 |
|----|------|------|
| A. Hono 内に `/mcp` | `@modelcontextprotocol/sdk` + `@hono/mcp` の Streamable HTTP。既存サービス関数を直接呼ぶ | **採用**(ユーザー選択)。URL でどこからでも使え、サービス層を再利用できる |
| B. stdio ローカル CLI | `bin/` に本番 `/api/*` を叩くスクリプト | 不採用。リモート(Claude.ai)から使えず、クライアントごとに Node 設定が必要 |
| Cloudflare `McpAgent` | Durable Objects 前提 | 不採用。Node ターゲットが壊れる |
| JSON-RPC 自前実装 | 依存なし | 不採用。プロトコル追従コスト |

## 設計

- **マウント**: `server/app.ts` の `createApp` に `/api` と並べて `/mcp` を追加。`/api` の `sameOriginOnly` は適用しない。Cookie を一切読まず uid は常に `null` なので CSRF の意味がない。
- **ステートレス**: リクエストごとに `McpServer` とトランスポートを生成(Workers はリクエスト間で共有できないため)。セッション ID は使わない。
- **キャッシュ**: 既存 API と同じく `platform.cache(c)` を使う。
- **ツール**:
  - `search_walks` — 入力: `date`, `user`, `year`, `month`, `filter`(`neighborhood` / `start` / `end` のみ)+ `center`(`lat,lng`)・`radius`(m)、`order`(既存の値から `nearest_first` を除く。distance は hausdorff/frechet でしか計算されないため)、`limit`, `offset`。`search(props, null, cache)` を呼ぶ。出力: `count`, `offset`, `rows`(id, date, title, comment, length, uid)。エラー時は `isError` のツール結果で `error` メッセージを返す。
  - `get_walk` — 入力: `id`, `include_path`(既定 false)。`getItem(id, null)` を呼び、`undefined` / `null`(他人の下書き)はどちらも同じ「見つからない」エラー。`include_path` が false なら `path` を除く。
  - `list_users` — `getUsers(cache)` の結果から `uid`, `displayName` のみ返す。
- **非アクティブユーザーの散歩**(2026-12-21 追加決定): API・MCP どちらでも非公開。公開条件は「公開済み(draft でない)かつ所有者が active」、または閲覧者本人の散歩。`search` / `getItem` のサービス層で適用する。
- **入力・エラー**: `date` は `YYYY-MM-DD` の実在日付のみ。`search_walks` は検証エラーのメッセージだけを返し、DB エラーはログに残して `Internal error` を返す。リクエストボディは 16KB まで。
- **テスト**: vitest + pglite で各ツールの正常系・下書き非公開・エラー系を確認。`vp check` / `vp test` を通す。

## 実装者に任せる点

- 入力スキーマの細部(説明文、`center` の分割入力にするかなど)。
- ツール結果の text / structuredContent の形式。
- `@hono/mcp` が Workers ビルドで問題を起こす場合は SDK の `WebStandardStreamableHTTPServerTransport` を直接使ってよい。
