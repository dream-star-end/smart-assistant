/**
 * Organization, connectors, remote MCP & plugins wildcard sub-dispatcher route table.
 */
import { dispatchConnectorsRoute } from '../../../connectors/handlers.js'
import { dispatchRemoteMcpRoute } from '../../../mcp/http.js'
import { dispatchOrgRoute } from '../../org/routes.js'
import { dispatchPluginsRoute } from '../../plugins.js'
import { ANY_METHOD, type Route } from '../shared.js'

export function buildConnectorsRoutes(): Route[] {
  return [
    // Enterprise org member management (method authority lives in dispatchOrgRoute)
    { method: ANY_METHOD, path: '/api/org', handler: dispatchOrgRoute },
    { method: ANY_METHOD, pathPrefix: '/api/org/', handler: dispatchOrgRoute },
    // v5 connectors (method authority lives in dispatchConnectorsRoute)
    { method: ANY_METHOD, path: '/api/connectors', handler: dispatchConnectorsRoute },
    { method: ANY_METHOD, pathPrefix: '/api/connectors/', handler: dispatchConnectorsRoute },
    // Remote MCP (Streamable HTTP / SSE) user server management (OCV5-1008)
    { method: ANY_METHOD, path: '/api/mcp/servers', handler: dispatchRemoteMcpRoute },
    { method: ANY_METHOD, pathPrefix: '/api/mcp/servers/', handler: dispatchRemoteMcpRoute },
    // Plugin management + official managed login
    { method: ANY_METHOD, path: '/api/plugins', handler: dispatchPluginsRoute },
    { method: ANY_METHOD, pathPrefix: '/api/plugins/', handler: dispatchPluginsRoute },
  ]
}
