import { createConnection, createServer } from 'node:net'

export const BROKER_SOCKET = '/run/oc-browser-broker/tls.sock'
export const MAX_INPUT = 512 * 1024
export const MAX_OUTPUT = 1024 * 1024
export const MAX_STATE_JSON = 256 * 1024

export interface WorkerDomRect {
  left: number
  top: number
  right: number
  bottom: number
  width: number
  height: number
}

export interface WorkerDomStyle {
  display: string
  visibility: string
}

export interface WorkerDomClassList {
  contains(token: string): boolean
}

export interface WorkerDomCollection<T> extends ArrayLike<T>, Iterable<T> {}

export interface WorkerDomElement {
  tagName: string
  id: string
  className: string
  classList: WorkerDomClassList
  textContent: string | null
  innerText?: string | undefined
  href?: string | undefined
  src?: string | undefined
  alt?: string | undefined
  complete?: boolean | undefined
  naturalWidth?: number | undefined
  naturalHeight?: number | undefined
  width?: number | undefined
  height?: number | undefined
  scrollHeight?: number | undefined
  isConnected?: boolean | undefined
  files?: { length: number } | null | undefined
  parentElement: WorkerDomElement | null
  children: WorkerDomCollection<WorkerDomElement>
  getBoundingClientRect(): WorkerDomRect
  getAttribute(name: string): string | null
  querySelector(selector: string): WorkerDomElement | null
  querySelectorAll(selector: string): WorkerDomCollection<WorkerDomElement>
  closest(selector: string): WorkerDomElement | null
  click(): void
}

export interface WorkerDomDocument {
  body: WorkerDomElement
  documentElement: WorkerDomElement & { scrollHeight: number }
  title: string
  cookie: string
  querySelector(selector: string): WorkerDomElement | null
  querySelectorAll(selector: string): WorkerDomCollection<WorkerDomElement>
}

export interface WorkerDomLocation {
  href: string
  pathname: string
  assign(url: string): void
}

export interface WorkerDomWindow {
  innerWidth: number
  scrollTo(x: number, y: number): void
}

export interface WorkerUploadFile {
  name: string
  mimeType: string
  buffer: Buffer
}

export interface WorkerCookie {
  name: string
  value: string
  domain: string
  path: string
  expires?: number | undefined
  httpOnly?: boolean | undefined
  secure?: boolean | undefined
  sameSite?: string | undefined
}

export interface WorkerOriginState {
  origin: string
  localStorage: Array<{ name: string; value: string }>
}

export interface WorkerStorageState {
  cookies: WorkerCookie[]
  origins: WorkerOriginState[]
}

export interface WorkerMediaManifestItem {
  inputId: string
  filename: string
  mimeType: string
}

export interface WorkerQueryRoot {
  locator(selector: string): WorkerLocator
  getByRole(
    role: string,
    options?: { name?: string | RegExp | undefined; exact?: boolean | undefined },
  ): WorkerLocator
  getByText(text: string | RegExp, options?: { exact?: boolean | undefined }): WorkerLocator
  getByPlaceholder(text: string | RegExp): WorkerLocator
}

export interface WorkerFileChooser {
  setFiles(files: WorkerUploadFile[]): Promise<void>
  element(): WorkerLocator
}

export interface WorkerLocator extends WorkerQueryRoot {
  first(): WorkerLocator
  nth(index: number): WorkerLocator
  count(): Promise<number>
  filter(options: {
    has?: WorkerLocator | undefined
    hasText?: string | RegExp | undefined
  }): WorkerLocator
  isVisible(): Promise<boolean>
  innerText(): Promise<string>
  inputValue(): Promise<string>
  getAttribute(name: string): Promise<string | null>
  fill(value: string): Promise<void>
  click(options?: {
    timeout?: number | undefined
    trial?: boolean | undefined
    force?: boolean | undefined
    noWaitAfter?: boolean | undefined
  }): Promise<void>
  hover(options?: { timeout?: number | undefined }): Promise<void>
  setInputFiles(files: WorkerUploadFile[]): Promise<void>
  waitFor(options?: {
    state?: 'attached' | 'detached' | 'visible' | 'hidden' | undefined
    timeout?: number | undefined
  }): Promise<void>
  screenshot(options?: {
    type?: 'png' | 'jpeg' | undefined
    animations?: 'disabled' | 'allow' | undefined
  }): Promise<Buffer>
  evaluate<R>(pageFunction: (element: WorkerDomElement) => R | Promise<R>): Promise<R>
  evaluate<R, A>(
    pageFunction: (element: WorkerDomElement, arg: A) => R | Promise<R>,
    arg: A,
  ): Promise<R>
  evaluateAll<R>(pageFunction: (elements: WorkerDomElement[]) => R | Promise<R>): Promise<R>
  evaluateAll<R, A>(
    pageFunction: (elements: WorkerDomElement[], arg: A) => R | Promise<R>,
    arg: A,
  ): Promise<R>
}

export interface WorkerResponse {
  status(): number
}

export interface WorkerRequest {
  url(): string
  method(): string
  resourceType(): string
}

export interface WorkerRoute {
  request(): WorkerRequest
  abort(): Promise<void>
  continue(): Promise<void>
}

export interface WorkerKeyboard {
  type(text: string): Promise<void>
  press(key: string): Promise<void>
  insertText(text: string): Promise<void>
}

export interface WorkerMouse {
  wheel(deltaX: number, deltaY: number): Promise<void>
}

export interface WorkerPage extends WorkerQueryRoot {
  goto(
    url: string,
    options?: {
      waitUntil?: 'load' | 'domcontentloaded' | 'networkidle' | 'commit' | undefined
      timeout?: number | undefined
    },
  ): Promise<WorkerResponse | null>
  reload(options?: {
    waitUntil?: 'load' | 'domcontentloaded' | 'networkidle' | 'commit' | undefined
    timeout?: number | undefined
  }): Promise<WorkerResponse | null>
  url(): string
  close(): Promise<void>
  isClosed(): boolean
  context(): WorkerBrowserContext
  waitForTimeout(timeout: number): Promise<void>
  waitForLoadState(
    state?: 'load' | 'domcontentloaded' | 'networkidle',
    options?: { timeout?: number | undefined },
  ): Promise<void>
  waitForSelector(
    selector: string,
    options?: {
      timeout?: number | undefined
      state?: 'attached' | 'detached' | 'visible' | 'hidden' | undefined
    },
  ): Promise<unknown>
  waitForNavigation(options?: {
    waitUntil?: 'load' | 'domcontentloaded' | 'networkidle' | 'commit' | undefined
    timeout?: number | undefined
  }): Promise<WorkerResponse | null>
  waitForURL(url: string | RegExp, options?: { timeout?: number | undefined }): Promise<void>
  waitForFunction(
    pageFunction: () => unknown,
    arg?: unknown,
    options?: { timeout?: number | undefined },
  ): Promise<unknown>
  waitForEvent(
    event: 'filechooser',
    options?: { timeout?: number | undefined },
  ): Promise<WorkerFileChooser>
  evaluate<R>(pageFunction: () => R | Promise<R>): Promise<R>
  evaluate<R, A>(pageFunction: (arg: A) => R | Promise<R>, arg: A): Promise<R>
  keyboard: WorkerKeyboard
  mouse: WorkerMouse
}

export interface WorkerBrowserContext {
  newPage(): Promise<WorkerPage>
  cookies(): Promise<WorkerCookie[]>
  storageState(): Promise<WorkerStorageState>
  route(url: string, handler: (route: WorkerRoute) => Promise<void> | void): Promise<void>
  waitForEvent(event: 'page', options?: { timeout?: number | undefined }): Promise<WorkerPage>
}

export interface WorkerBrowser {
  newContext(options?: Record<string, unknown>): Promise<WorkerBrowserContext>
  version(): string
  close(): Promise<void>
}

export interface WorkerChromium {
  launch(options?: {
    headless?: boolean | undefined
    channel?: string | undefined
    proxy?: { server: string } | undefined
    args?: string[] | undefined
  }): Promise<WorkerBrowser>
}

export interface BrokerProxyHandle {
  proxy: string
  close(): Promise<void>
}

export interface WorkerInputFrame {
  mode?: string | undefined
  token?: string | undefined
  deadlineMs?: number | undefined
  cookieDomains?: string[] | undefined
  stateOrigins?: string[] | undefined
  allowedOrigins?: string[] | undefined
  actionId?: string | undefined
  params?: Record<string, unknown> | undefined
  storageState?: WorkerStorageState | undefined
  event?: string | undefined
}

let ipcTerminalExited = false

export function isWorkerTerminal(): boolean {
  return ipcTerminalExited
}

export function encodeFrame(value: unknown): Buffer {
  const body = Buffer.from(JSON.stringify(value))
  if (body.length > MAX_OUTPUT) throw new Error('output')
  const header = Buffer.alloc(4)
  header.writeUInt32BE(body.length)
  return Buffer.concat([header, body])
}

export function decodeFrame(frame: Buffer, maxBytes: number = MAX_OUTPUT): Record<string, unknown> {
  if (!Buffer.isBuffer(frame) || frame.length < 6) throw new Error('frame')
  const expected = frame.readUInt32BE(0)
  if (expected < 2 || expected > maxBytes || frame.length !== expected + 4) {
    throw new Error('frame')
  }
  let value: unknown
  try {
    value = JSON.parse(frame.subarray(4).toString('utf8'))
  } catch {
    throw new Error('frame')
  }
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error('frame')
  }
  return value as Record<string, unknown>
}

export function writeFrame(value: unknown): void {
  process.stdout.write(encodeFrame(value))
}

export async function writeTerminalAndExit(value: unknown): Promise<never> {
  ipcTerminalExited = true
  const output = encodeFrame(value)
  await new Promise<void>((resolve, reject) => {
    process.stdout.write(output, (error) => {
      if (error) reject(error)
      else resolve()
    })
  })
  return process.exit(0)
}

export async function readFrame(): Promise<WorkerInputFrame> {
  return new Promise<WorkerInputFrame>((resolve, reject) => {
    let data = Buffer.alloc(0)
    let expected: number | null = null
    const cleanup = (): void => {
      process.stdin.off('data', onData)
      process.stdin.off('error', onError)
      process.stdin.pause()
    }
    const onError = (): void => {
      cleanup()
      reject(new Error('input'))
    }
    const onData = (rawChunk: Buffer | string): void => {
      const chunk = Buffer.isBuffer(rawChunk) ? rawChunk : Buffer.from(String(rawChunk))
      data = Buffer.concat([data, chunk])
      if (data.length > MAX_INPUT + 4) {
        cleanup()
        reject(new Error('input'))
        return
      }
      if (expected === null && data.length >= 4) {
        expected = data.readUInt32BE(0)
        if (expected < 2 || expected > MAX_INPUT) {
          cleanup()
          reject(new Error('frame'))
          return
        }
      }
      if (expected === null || data.length < expected + 4) return
      if (data.length !== expected + 4) {
        cleanup()
        reject(new Error('frame'))
        return
      }
      cleanup()
      try {
        resolve(decodeFrame(data, MAX_INPUT) as WorkerInputFrame)
      } catch {
        reject(new Error('frame'))
      }
    }
    process.stdin.on('data', onData)
    process.stdin.once('error', onError)
    process.stdin.resume()
  })
}

export function brokerFrame(token: string, host: string, port: number): Buffer {
  const body = Buffer.from(JSON.stringify({ token, host, port }))
  const header = Buffer.alloc(4)
  header.writeUInt32BE(body.length)
  return Buffer.concat([header, body])
}

export async function openBrokerProxy(
  token: string,
  allowedHosts: ReadonlySet<string>,
): Promise<BrokerProxyHandle> {
  const server = createServer((client) => {
    client.setTimeout(15_000, () => {
      client.destroy()
    })
    let pending = Buffer.alloc(0)
    const readConnect = (chunk: Buffer): void => {
      pending = Buffer.concat([pending, chunk])
      if (pending.length > 8192) {
        client.destroy()
        return
      }
      const end = pending.indexOf('\r\n\r\n')
      if (end < 0) return
      client.off('data', readConnect)
      const first = pending.subarray(0, end).toString('ascii').split('\r\n')[0] || ''
      const match = /^CONNECT ([a-z0-9.-]+):(443) HTTP\/1\.[01]$/.exec(first)
      const host = match ? match[1] : ''
      if (!host || !allowedHosts.has(host)) {
        client.destroy()
        return
      }
      const tunnel = createConnection(BROKER_SOCKET)
      let acknowledged = false
      tunnel.once('connect', () => {
        tunnel.write(brokerFrame(token, host, 443))
      })
      tunnel.once('data', (ack: Buffer) => {
        if (ack.length < 1 || ack[0] !== 0) {
          client.destroy()
          return
        }
        acknowledged = true
        client.write('HTTP/1.1 200 Connection Established\r\n\r\n')
        const remainder = pending.subarray(end + 4)
        if (remainder.length) tunnel.write(remainder)
        if (ack.length > 1) client.write(ack.subarray(1))
        client.pipe(tunnel).pipe(client)
      })
      const close = (): void => {
        client.destroy()
        tunnel.destroy()
      }
      tunnel.once('error', close)
      tunnel.once('close', () => {
        if (acknowledged) client.end()
        else close()
      })
      client.once('error', close)
      client.once('close', () => {
        tunnel.destroy()
      })
    }
    client.on('data', readConnect)
  })
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => resolve())
  })
  const address = server.address()
  if (!address || typeof address !== 'object') throw new Error('relay')
  return {
    proxy: `http://127.0.0.1:${address.port}`,
    close: () =>
      new Promise<void>((resolve) => {
        server.close(() => resolve())
      }),
  }
}
