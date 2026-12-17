import { closeSync, constants, fstatSync, lstatSync, openSync, readFileSync } from 'node:fs'
import { dirname } from 'node:path'
import {
  sameRemoteExecutionBackend,
  type AuthorityKeyring, type RemoteDriverExecutionBackend,
} from '@openclaude/protocol'
import type { EngineCreateOpts } from '../engine/registry.js'
import type { RemoteContainerLaneOptions } from './remoteToolHostLifecycle.js'
import {
  readRemotePoolAuthorityKeyring, readRemotePoolBinding, refreshRemotePoolBinding,
  registerDefaultSupervisorRootJsonReader, remotePoolLanePaths,
} from './remoteLeaseManager.js'
import {
  RemotePoolRelayClient, buildRemoteRelayHttpTarget, createRemotePoolHttpRelayClient,
  fetchRemotePoolBindingAndKeyringHttp, remotePoolControlRequest,
  remotePoolStreamRequest, resolveRemoteRelayHttpConfig, type RemotePoolHttpTarget,
} from './remotePoolTransport.js'
import { remotePoolBackendOf, remotePoolNeed, type RemotePoolBinding } from './types.js'

function readSupervisorRootJson(path: string, maxSize: number, errCode: string): unknown {
  const dir = lstatSync(dirname(path))
  remotePoolNeed(dir.isDirectory() && dir.uid === 0 && (dir.mode & 0o027) === 0, errCode)
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
  try {
    const meta = fstatSync(fd)
    const link = lstatSync(path)
    remotePoolNeed(
      meta.isFile() && !link.isSymbolicLink() && meta.ino === link.ino && meta.dev === link.dev &&
        meta.uid === 0 && meta.nlink === 1 && (meta.mode & 0o027) === 0 && meta.size > 0 && meta.size <= maxSize,
      errCode,
    )
    return JSON.parse(readFileSync(fd, 'utf8'))
  } finally {
    closeSync(fd)
  }
}

registerDefaultSupervisorRootJsonReader(readSupervisorRootJson)

// Binding, keyring and transport always belong to the same verified lane scope.
export class RemoteLaneConnection {
  private _binding?: Readonly<RemotePoolBinding>
  private _keyring?: AuthorityKeyring
  private readonly socketPath?: string
  private readonly httpRelayTarget?: RemotePoolHttpTarget
  private _client?: RemotePoolRelayClient
  private bindingInitPromise?: Promise<Readonly<RemotePoolBinding>>

  constructor(
    private readonly opts: Pick<EngineCreateOpts, 'sessionKey'>,
    private readonly backend: RemoteDriverExecutionBackend,
    private readonly laneOptions: RemoteContainerLaneOptions,
    env: NodeJS.ProcessEnv,
  ) {
    const httpCfg =
      !laneOptions.socketPath && !laneOptions.call ? resolveRemoteRelayHttpConfig(env) : null
    this.httpRelayTarget =
      laneOptions.httpRelayTarget ??
      (httpCfg ? buildRemoteRelayHttpTarget(httpCfg, backend.operationId) : undefined)
    if (this.httpRelayTarget) {
      if (laneOptions.binding && laneOptions.keyring) {
        this.attachVerifiedBinding(laneOptions.binding, laneOptions.keyring)
      }
    } else {
      const binding =
        laneOptions.binding ?? readRemotePoolBinding(remotePoolLanePaths(backend.operationId).binding)
      const keyring = laneOptions.keyring ?? readRemotePoolAuthorityKeyring()
      this.socketPath =
        laneOptions.socketPath ??
        (laneOptions.call ? undefined : remotePoolLanePaths(binding.operationId).socket)
      this.attachVerifiedBinding(binding, keyring)
    }
  }

  get attachedClient(): RemotePoolRelayClient | undefined { return this._client }
  get driverId(): string { return this._binding?.driverId ?? this.backend.driverId }

  private attachVerifiedBinding(binding: Readonly<RemotePoolBinding>, keyring: AuthorityKeyring): void {
    remotePoolNeed(
      binding.sessionKey === this.opts.sessionKey &&
        binding.sessionKey === this.backend.sessionKey &&
        sameRemoteExecutionBackend(remotePoolBackendOf(binding), this.backend),
      'REMOTE_BINDING_SCOPE_MISMATCH',
    )
    this._binding = binding
    this._keyring = keyring
    this._client = this.httpRelayTarget
      ? createRemotePoolHttpRelayClient(binding, this.httpRelayTarget, this.laneOptions)
      : new RemotePoolRelayClient(
          binding,
          this.laneOptions.call ?? ((path, body) => remotePoolControlRequest(path, body, this.socketPath!)),
          this.socketPath && !this.laneOptions.binding
            ? () => refreshRemotePoolBinding(this.binding, this.socketPath!)
            : () => this.binding,
          this.laneOptions.openStream ??
            (this.socketPath ? (path, body, streamOpts) => remotePoolStreamRequest(path, body, this.socketPath!, streamOpts) : undefined),
        )
  }

  get isBindingLoaded(): boolean { return this._binding !== undefined && this._keyring !== undefined && this._client !== undefined }
  get binding(): Readonly<RemotePoolBinding> { remotePoolNeed(this._binding !== undefined, 'REMOTE_BINDING_NOT_LOADED'); return this._binding }
  get keyring(): AuthorityKeyring { remotePoolNeed(this._keyring !== undefined, 'REMOTE_BINDING_NOT_LOADED'); return this._keyring }
  get client(): RemotePoolRelayClient { remotePoolNeed(this._client !== undefined, 'REMOTE_BINDING_NOT_LOADED'); return this._client }

  async ensureBindingLoaded(): Promise<Readonly<RemotePoolBinding>> {
    if (this._binding && this._keyring && this._client) return this._binding
    remotePoolNeed(this.httpRelayTarget !== undefined, 'REMOTE_BINDING_NOT_LOADED')
    return (this.bindingInitPromise ??= (async () => {
      const { binding, keyring } = await fetchRemotePoolBindingAndKeyringHttp(this.httpRelayTarget!)
      this.attachVerifiedBinding(binding, keyring)
      return binding
    })().catch((err) => {
      this.bindingInitPromise = undefined
      throw err
    }))
  }

}
