import type { ApplyPorts } from '@openclaude/storage'

type AssetInput = Parameters<ApplyPorts['createAsset']>[0]

/** Only the project-asset wire fields cross this boundary. Do not forward
 * migration-only metadata. The host port selects the collection endpoint. */
export async function postProjectAsset(endpoint: string, token: string, input: AssetInput, digest: string) {
  const res = await fetch(endpoint, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      authorization: `Bearer ${token}`,
    },
    body: JSON.stringify({
      projectId: input.projectId,
      source: input.source,
      sessionId: input.sessionId,
      name: input.name,
      containerPath: input.containerPath,
      digest,
    }),
  })
  if (!res.ok) throw new Error(`asset_api_${res.status}`)
  const body = (await res.json()) as {
    asset?: { id?: string }
    created?: boolean
    reused?: boolean
  }
  if (!body.asset?.id) throw new Error('asset_api_no_id')
  const created = body.created === true || (body.reused !== true && body.created !== false)
  return { id: body.asset.id, created, reused: !created }
}

export async function removeProjectAsset(endpoint: string, token: string, id: string): Promise<void> {
  const res = await fetch(`${endpoint}/${encodeURIComponent(id)}`, {
    method: 'DELETE',
    headers: { authorization: `Bearer ${token}` },
  })
  if (!res.ok && res.status !== 404) throw new Error(`asset_delete_${res.status}`)
}
