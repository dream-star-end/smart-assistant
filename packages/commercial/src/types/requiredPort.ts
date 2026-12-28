// Composition roots can reinstall the identical binding; no caller can replace a live capability.
export function requiredPort<T extends object>(name: string) {
  let installed: Readonly<T> | undefined
  return Object.freeze({
    install(port: T): void {
      if (installed && installed !== port) throw new Error(`${name}_ALREADY_BOUND`)
      installed = Object.freeze(port)
    },
    get(): Readonly<T> {
      if (!installed) throw new Error(`${name}_UNCONFIGURED`)
      return installed
    },
  })
}
