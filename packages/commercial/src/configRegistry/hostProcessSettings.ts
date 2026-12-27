/** The preview tunnel must never inherit host cookies, proxies, tokens or the original home. */
export function previewTunnelEnvironment(isolatedHome: string, source: NodeJS.ProcessEnv = process.env) {
  return {
    PATH: source.PATH ?? '/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin',
    HOME: isolatedHome,
    XDG_CONFIG_HOME: isolatedHome,
    SSL_CERT_FILE: source.SSL_CERT_FILE,
    SSL_CERT_DIR: source.SSL_CERT_DIR,
  }
}

export function hostExecutablePath(delimiter: string, env: NodeJS.ProcessEnv = process.env): string[] {
  return (env.PATH ?? '').split(delimiter).filter(Boolean)
}

export function grokCliPathOverride(env: NodeJS.ProcessEnv = process.env): string | undefined {
  return env.OC_GROK_CLI_BIN?.trim()
}

/** The device-flow child gets only the host's executable path, locale and terminal type. */
export function grokCliEnvironment(base: NodeJS.ProcessEnv = process.env) {
  return {
    PATH: base.PATH ?? '/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin',
    LANG: base.LANG ?? 'C.UTF-8',
    TERM: base.TERM ?? 'xterm-256color',
  }
}
