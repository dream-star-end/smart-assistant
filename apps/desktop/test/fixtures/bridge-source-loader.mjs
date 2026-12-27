// Native Node fixture only. Keep all other imports on Node's normal path.
let bridgeSources

export function initialize(urls) {
  bridgeSources = new Set(urls)
}

export function resolve(specifier, context, nextResolve) {
  if (bridgeSources.has(context.parentURL) && specifier === './settings/containerRuntime.js') {
    return nextResolve('./settings/containerRuntime.ts', context)
  }
  return nextResolve(specifier, context)
}
