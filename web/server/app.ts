import { Hono } from 'hono'
import type { Platform } from '@/server/platform'
import { createApiRoutes } from '@/server/routes/api'
import { createMcpRoutes } from '@/server/routes/mcp'
import { createPageRoutes } from '@/server/routes/pages'

export const createApp = (platform: Platform) =>
  new Hono()
    .route('/api', createApiRoutes(platform))
    .route('/mcp', createMcpRoutes(platform))
    .route('/', createPageRoutes(platform))

export type AppType = ReturnType<typeof createApp>
