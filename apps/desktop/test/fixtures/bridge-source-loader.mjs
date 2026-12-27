// Native Node fixture only. Keep all other imports on Node's normal path.
let bridgeSources
const bridgeModules = new Set([
  './settings/containerRuntime.js',
  './transportIntegrity.js',
  './transport/gatewayListener.js',
])

export function initialize(urls) {
  bridgeSources = new Set(urls)
}

export function resolve(specifier, context, nextResolve) {
  if (bridgeSources.has(context.parentURL) && bridgeModules.has(specifier)) {
    return nextResolve(specifier.replace(/\.js$/, '.ts'), context)
  }
  return nextResolve(specifier, context)
}
