export const GOOGLE_PROVIDER_ID = 'google'

/**
 * Resolve the effective provider ID for a running session by inspecting the
 * session itself, walking up `parentID` if the child has no explicit model,
 * and finally falling back to the server's default model.
 */
export async function resolveSessionProvider(client, sessionID, options = {}) {
  const { signal, sessionCache = new Map(), defaultProviderCache = new Map() } = options
  const visited = new Set()
  let currentId = sessionID
  let rootInfo

  while (currentId && !visited.has(currentId)) {
    visited.add(currentId)
    let info = sessionCache.get(currentId)
    if (!info) {
      info = await client.session.get({ sessionID: currentId }, { signal })
      if (info) sessionCache.set(currentId, info)
    }
    if (!rootInfo) rootInfo = info
    if (info?.model?.providerID) {
      return { providerID: info.model.providerID, info: rootInfo }
    }
    currentId = info?.parentID
  }

  const locationKey = rootInfo?.location ? JSON.stringify(rootInfo.location) : '__default__'
  let defaultProviderPromise = defaultProviderCache.get(locationKey)
  if (!defaultProviderPromise) {
    defaultProviderPromise = client.model.default(
      rootInfo?.location ? { location: rootInfo.location } : undefined,
      { signal },
    ).then((result) => result?.data?.providerID ?? null).catch(() => null)
    defaultProviderCache.set(locationKey, defaultProviderPromise)
  }

  const providerID = await defaultProviderPromise
  return { providerID, info: rootInfo }
}

/**
 * Interrupt every active OpenCode session running on the `google` provider across
 * the supplied servers. Errors on individual servers or sessions are isolated.
 */
export async function stopGoogleSessions(servers, options = {}) {
  const { signal } = options
  const uniqueServers = []
  const seenServerIds = new Set()

  for (const server of servers ?? []) {
    if (!server?.client || !server?.id || seenServerIds.has(server.id)) continue
    seenServerIds.add(server.id)
    uniqueServers.push(server)
  }

  const attempted = []
  const stopped = []

  for (const server of uniqueServers) {
    if (signal?.aborted) break
    try {
      const active = await server.client.session.active({ signal })
      const runningIds = Object.entries(active ?? {})
        .filter(([, status]) => status?.type === 'running')
        .map(([sessionID]) => sessionID)

      if (runningIds.length === 0) continue

      const sessionCache = new Map()
      const defaultProviderCache = new Map()

      for (const sessionID of runningIds) {
        if (signal?.aborted) break
        try {
          const { providerID, info } = await resolveSessionProvider(server.client, sessionID, {
            signal,
            sessionCache,
            defaultProviderCache,
          })
          if (providerID !== GOOGLE_PROVIDER_ID) continue

          attempted.push({
            serverId: server.id,
            sessionID,
            title: info?.title,
            modelID: info?.model?.id,
          })

          const result = await server.client.session.interrupt({ sessionID }, { signal })
          if (result?.interrupted === true) {
            stopped.push({
              serverId: server.id,
              sessionID,
              title: info?.title,
              modelID: info?.model?.id,
            })
          }
        } catch {
          // Keep checking other running sessions even if one lookup/interrupt fails.
        }
      }
    } catch {
      // Keep checking other servers even if one server is unreachable.
    }
  }

  return { attempted, stopped }
}
