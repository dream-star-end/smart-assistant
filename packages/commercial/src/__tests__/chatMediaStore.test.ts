import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import {
  link,
  lstat,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  rm,
  symlink,
  utimes,
  writeFile,
} from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, join } from 'node:path'
import test, { type TestContext } from 'node:test'
import { MAX_USER_UPLOAD_QUOTA_BYTES as quota } from '@openclaude/protocol'
import {
  LinkOnly,
  UnrecognizedMedia,
  UploadSpaceFull,
  createMediaStore,
  mediaBudget,
  mediaLimit,
} from '../chatApps/mediaStore.js'
import { type InboundMedia, MediaTooLarge } from '../chatApps/protocol.js'

const stop = new AbortController().signal
const pdf = Buffer.from('%PDF-1.7\n%%EOF\n')
const png = Buffer.from('89504e470d0a1a0a', 'hex')
const report = '研究报告 终稿.pdf'
const since = Date.UTC(2025, 1, 1)
const generated = (filename = report) => ({
  filename,
  path: `/home/agent/.openclaude/generated/${filename}`,
})
const item = (filename = report, kind: InboundMedia['kind'] = 'file'): InboundMedia => ({
  filename,
  kind,
  download: async () => assert.fail('must not download again'),
})

async function fixture(t: TestContext) {
  const root = await mkdtemp(join(tmpdir(), 'oc-chat-media-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const loc = {
    kind: 'ok' as const,
    uid: 42,
    uploads: join(root, 'uploads'),
    generated: join(root, 'generated'),
  }
  const remote = {
    ...loc,
    kind: 'fail' as const,
    reason: 'remote-host' as const,
    hostUuid: 'fixture',
    logCtx: {},
  }
  const resolve = async (id: string) => {
    assert.equal(id, 'c:42')
    return loc
  }
  return { root, loc, remote, store: createMediaStore({ resolve }) }
}

test('delayed downloads require the original task completion window even for link-only files', async (t) => {
  const { loc, store } = await fixture(t)
  await mkdir(loc.generated)
  const path = join(loc.generated, report)
  await writeFile(path, pdf)
  const st = await lstat(path)
  const done = Math.ceil(Math.max(st.mtimeMs, st.ctimeMs))
  assert.deepEqual((await store.open('42', generated(), since, false, done)).content, pdf)
  await utimes(path, new Date(done + 60000), new Date(done + 60000))
  for (const linkOnly of [false, true]) {
    await assert.rejects(
      store.open('42', generated(), since, linkOnly, done),
      /changed after completion/,
    )
  }
})

test('Chinese filenames are display metadata only; Office ZIPs, legacy Office and PDF retain their types', async (t) => {
  const { loc, store } = await fixture(t)
  const zip = Buffer.from('504b0304', 'hex')
  const ole = Buffer.from('d0cf11e0a1b11ae1', 'hex')
  for (const [filename, bytes, mime] of [
    ['笔记.docx', zip, 'application/vnd.openxmlformats-officedocument.wordprocessingml.document'],
    ['预算.xlsx', zip, 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'],
    ['演示.pptx', zip, 'application/vnd.openxmlformats-officedocument.presentationml.presentation'],
    ['旧文件.doc', ole, 'application/msword'],
    ['旧表格.xls', ole, 'application/vnd.ms-excel'],
    ['会议.ppt', ole, 'application/vnd.ms-powerpoint'],
    [report, pdf, 'application/pdf'],
  ] as const) {
    const ref = await store.save('42', item(`../归档\\.\u202e${filename}\n`), bytes, stop)
    const name = `${createHash('sha256').update(bytes).digest('hex')}.${filename.split('.').pop()}`
    assert.deepEqual(ref, { filename, kind: 'file', mimeType: mime, url: `/api/media/${name}` })
    assert.deepEqual(await readFile(join(loc.uploads, name)), bytes)
  }
  const long = await store.save('42', item(`${'报告'.repeat(120)}.xlsx`), zip, stop)
  assert.match(long.filename!, /^报[报告]*\.xlsx$/u)
  assert.ok(Array.from(long.filename!).length < 200)
  assert.match(long.url!, /\.xlsx$/)
  assert.equal((await readdir(loc.uploads)).length, 7)
})

test('Content beats filenames; mislabeled images and unrecognized/empty content never reach storage', async (t) => {
  const { root, loc, store } = await fixture(t)
  await assert.rejects(store.save('42', item('照片.png', 'image'), pdf, stop), UnrecognizedMedia)
  await assert.rejects(
    store.save('42', item('骗图.png'), Buffer.from('not a picture'), stop),
    UnrecognizedMedia,
  )
  await assert.rejects(store.save('42', item(), Buffer.alloc(0), stop), UnrecognizedMedia)
  assert.deepEqual(await readdir(root), [])
  const image = await store.save('42', item('原图.pdf'), png, stop)
  const stored = await lstat(join(loc.uploads, basename(image.url!)))
  assert.equal(stored.mode & 0o777, 0o600)
  if (process.getuid?.() === 0) {
    assert.equal(stored.uid, 1000)
    assert.equal((await lstat(loc.uploads)).uid, 1000)
  }
  assert.equal(image.kind, 'image')
  assert.equal(image.filename, '原图.png')
  assert.equal(image.mimeType, 'image/png')
  const audio = await store.save('42', item('留言.opus', 'voice'), Buffer.from('OggS'), stop)
  assert.equal(audio.kind, 'audio')
  assert.equal(audio.mimeType, 'audio/ogg')
})

test('Enforce actual byte limits even if a sender declares an image or audio to be a generic file', async () => {
  const MiB = 1024 * 1024
  assert.deepEqual(
    [
      mediaLimit('image'),
      mediaLimit('voice'),
      mediaLimit('video'),
      mediaLimit('file'),
      mediaBudget,
    ],
    [10, 20, 50, 50, 50].map((x) => x * MiB),
  )
  let calls = 0
  const store = createMediaStore({
    resolve: async () => {
      calls++
      assert.fail()
    },
  })
  for (const [header, size] of [
    [png, 10],
    [Buffer.from('ID3'), 20],
    [pdf, 50],
  ] as const) {
    const data = Buffer.alloc(size * MiB + 1)
    header.copy(data)
    await assert.rejects(store.save('42', item(), data, stop), MediaTooLarge)
  }
  assert.equal(calls, 0)
})

test('Reject malformed user IDs before provisioning and do not trust a mismatched resolved owner', async (t) => {
  const { root, loc, remote } = await fixture(t)
  const ready: bigint[] = []
  const store = createMediaStore({
    resolve: async () => loc,
    ready: async (uid) => {
      ready.push(uid)
    },
  })
  for (const bad of ['0', '-1', '+42', '042', ' 42 ', 'c:42', '42.0', '9007199254740992', '']) {
    await assert.rejects(store.save(bad, item(), pdf, stop))
    await assert.rejects(store.open(bad, generated(), since))
  }
  assert.deepEqual(ready, [])
  for (const wrong of [loc, remote]) {
    const other = createMediaStore({ resolve: async () => wrong })
    await assert.rejects(other.save('43', item(), pdf, stop), /location/)
    await assert.rejects(other.open('43', generated(), since), /location/)
  }
  assert.deepEqual(await readdir(root), [])
  await store.save('42', item(), pdf, stop)
  assert.deepEqual(ready, [42n])
})

test('Uploads refuse a directory symlink and never follow a symlink at the destination filename', async (t) => {
  const { root, loc, store } = await fixture(t)
  const other = join(root, 'other')
  await mkdir(other)
  await symlink(other, loc.uploads)
  await assert.rejects(store.save('42', item(), pdf, stop))
  assert.deepEqual(await readdir(other), [])
  await rm(loc.uploads)
  await mkdir(loc.uploads)
  const sentinel = join(other, 'sentinel')
  await writeFile(sentinel, 'unchanged')
  const dest = join(loc.uploads, `${createHash('sha256').update(pdf).digest('hex')}.pdf`)
  await symlink(sentinel, dest)
  await store.save('42', item(), pdf, stop)
  assert.equal((await lstat(dest)).isFile(), true)
  assert.deepEqual(await readFile(dest), pdf)
  assert.equal(await readFile(sentinel, 'utf8'), 'unchanged')
  assert.deepEqual(await readdir(loc.uploads), [basename(dest)])
})

test('Owner generated files (including prior turns and safe subdirs) may be read; never uploads, hidden paths or traversal', async (t) => {
  const { loc, store } = await fixture(t)
  for (const dir of [loc.generated, loc.uploads]) {
    await mkdir(dir)
    await writeFile(join(dir, report), pdf)
  }
  const output = join(loc.generated, report)
  const old = new Date(since - 60_000)
  await utimes(output, old, old)
  assert.deepEqual(await store.open('42', generated(), since), {
    filename: report,
    kind: 'file',
    mimeType: 'application/pdf',
    content: pdf,
  })
  await mkdir(join(loc.generated, 'studio'), { recursive: true })
  await writeFile(join(loc.generated, 'studio', 'clip.pdf'), pdf)
  assert.deepEqual(
    await store.open(
      '42',
      { filename: 'clip.pdf', path: '/home/agent/.openclaude/generated/studio/clip.pdf' },
      since,
    ),
    {
      filename: 'clip.pdf',
      kind: 'file',
      mimeType: 'application/pdf',
      content: pdf,
    },
  )
  const file = generated()
  await writeFile(join(loc.generated, '.hidden.pdf'), pdf)
  for (const invalid of [
    generated('.hidden.pdf'),
    { filename: 'a.pdf', path: '/home/agent/.openclaude/generated/.hidden/a.pdf' },
    { ...file, path: file.path.replace('/generated/', '/uploads/') },
    { ...file, filename: 'other.pdf' },
    generated(`../uploads/${report}`),
  ])
    await assert.rejects(store.open('42', invalid, since))
  await assert.rejects(store.open('42', file, Number.NaN))
})

test('Large or non-native files permit owner retrieval including prior generated files while guarding post-completion tampering', async (t) => {
  const { loc, store } = await fixture(t)
  await mkdir(loc.generated)
  const file = generated('原稿.psd')
  const path = join(loc.generated, file.filename)
  await writeFile(path, 'test')
  const st = await lstat(path)
  const done = Math.ceil(Math.max(st.mtimeMs, st.ctimeMs))
  await assert.rejects(store.open('42', file, since), LinkOnly)
  const old = new Date(since - 60000)
  await utimes(path, old, old)
  await assert.rejects(store.open('42', file, since), LinkOnly)
  await utimes(path, new Date(done + 60_000), new Date(done + 60_000))
  await assert.rejects(store.open('42', file, since, false, done), (e) => !(e instanceof LinkOnly))
})

test('Only genuine generated raster images may be sent as images', async (t) => {
  const { loc, store } = await fixture(t)
  await mkdir(loc.generated)
  const photo = generated('截图.png')
  const dest = join(loc.generated, photo.filename)
  await writeFile(dest, pdf)
  await assert.rejects(store.open('42', photo, since))
  await writeFile(dest, png)
  const media = await store.open('42', photo, since)
  assert.equal(media.kind, 'image')
  assert.equal(media.mimeType, 'image/png')
  assert.deepEqual(media.content, png)
})

test('Generated directory and file symlinks are rejected while same-volume hardlinks are allowed', async (t) => {
  const { loc, store } = await fixture(t)
  await mkdir(loc.uploads)
  const original = join(loc.uploads, report)
  await writeFile(original, pdf)
  await symlink(loc.uploads, loc.generated)
  await assert.rejects(store.open('42', generated(), since))
  await rm(loc.generated)
  await mkdir(loc.generated)
  await symlink(original, join(loc.generated, report))
  await assert.rejects(store.open('42', generated(), since))
  await link(original, join(loc.generated, 'linked.pdf'))
  const linked = await store.open('42', generated('linked.pdf'), since)
  assert.deepEqual(linked.content, pdf)
})

test('Common code, config, audio and archive uploads are accepted while NUL binaries are rejected', async (t) => {
  const { store } = await fixture(t)
  for (const [filename, bytes, kind] of [
    ['script.py', Buffer.from('print("hello")\n'), 'file'],
    ['index.ts', Buffer.from('export const ok = true\n'), 'file'],
    ['config.yaml', Buffer.from('port: 8080\n'), 'file'],
    ['analysis.ipynb', Buffer.from('{"cells":[],"metadata":{},"nbformat":4}\n'), 'file'],
    ['events.jsonl', Buffer.from('{"ok":true}\n'), 'file'],
    ['App.vue', Buffer.from('<template><div/></template>\n'), 'file'],
    ['Page.ets', Buffer.from('@Component struct Page {}\n'), 'file'],
    ['schema.proto', Buffer.from('syntax = "proto3";\n'), 'file'],
    ['Dockerfile', Buffer.from('FROM node:22-slim\n'), 'file'],
    ['meeting.ics', Buffer.from('BEGIN:VCALENDAR\nEND:VCALENDAR\n'), 'file'],
    ['table.parquet', Buffer.from('PAR1\x00\x00\x00\x00PAR1', 'latin1'), 'file'],
    ['archive.rar', Buffer.from([0x52, 0x61, 0x72, 0x21, 0x1a, 0x07, 0x01, 0x00]), 'file'],
    ['track.flac', Buffer.from('fLaC\x00\x00\x00\x22'), 'audio'],
    ['pack.7z', Buffer.from([0x37, 0x7a, 0xbc, 0xaf, 0x27, 0x1c, 0x00, 0x04]), 'file'],
  ] as const) {
    const ref = await store.save('42', item(filename), bytes, stop)
    assert.equal(ref.kind, kind, filename)
  }
  await assert.rejects(
    store.save('42', item('fake.py'), Buffer.from([0x7f, 0x45, 0x4c, 0x46, 0x00, 0x01]), stop),
    UnrecognizedMedia,
  )
  await assert.rejects(
    store.save('42', item('Dockerfile'), Buffer.from([0x7f, 0x45, 0x4c, 0x46, 0x00, 0x01]), stop),
    UnrecognizedMedia,
  )
})

test('Remote accounting fails closed on partial/invalid usage and counts duplicate uploads only once', async (t) => {
  const { root, remote } = await fixture(t)
  const pushed: string[] = []
  const files: { name: string; size: number; mtimeMs: number }[] = []
  let usedBytes = quota - pdf.length
  let truncated = true
  const store = createMediaStore({
    resolve: async () => remote,
    usage: async (args) => {
      assert.deepEqual(args, { hostUuid: remote.hostUuid, remoteDir: remote.uploads })
      return { usedBytes, truncated, files }
    },
    push: async ({ remotePath, hostUuid, content }) => {
      assert.equal(hostUuid, remote.hostUuid)
      assert.deepEqual(content, pdf)
      pushed.push(remotePath)
    },
  })
  await assert.rejects(store.save('42', item(), pdf, stop), UploadSpaceFull)
  truncated = false
  for (usedBytes of [quota, -1, Number.NaN]) {
    await assert.rejects(store.save('42', item(), pdf, stop), UploadSpaceFull)
  }
  assert.equal(pushed.length, 0)
  usedBytes = quota - pdf.length
  const ref = await store.save('42', item(), pdf, stop)
  const name = basename(ref.url!)
  assert.deepEqual(pushed, [join(remote.uploads, name)])
  usedBytes = quota
  files.push({ name, size: pdf.length, mtimeMs: since })
  assert.equal((await store.save('42', item('重发.pdf'), pdf, stop)).url, ref.url)
  assert.deepEqual(await readdir(root), [])
})

test('Remote generated files must be listed and verified before any pull; prior files allowed unless modified after completion', async (t) => {
  const { root, remote } = await fixture(t)
  const files: { name: string; size: number; mtimeMs: number }[] = []
  const pulls: string[] = []
  const store = createMediaStore({
    resolve: async () => remote,
    usage: async ({ remoteDir }) => {
      assert.equal(remoteDir, remote.generated)
      return { usedBytes: pdf.length, truncated: false, files }
    },
    pull: async ({ hostUuid, remotePath }) => {
      assert.equal(hostUuid, remote.hostUuid)
      pulls.push(remotePath)
      return pdf
    },
  })
  await assert.rejects(store.open('42', generated(), since))
  const entry = { name: report, size: pdf.length, mtimeMs: since - 60_000 }
  files.push(entry)
  assert.deepEqual((await store.open('42', generated(), since)).content, pdf)
  assert.deepEqual(pulls, [join(remote.generated, report)])
  entry.mtimeMs = since + 120_000
  await assert.rejects(store.open('42', generated(), since, false, since + 10_000))
  entry.mtimeMs = since + 1000
  entry.size = mediaBudget + 1
  await assert.rejects(store.open('42', generated(), since))
  assert.equal(pulls.length, 1)
  entry.size = pdf.length
  assert.deepEqual((await store.open('42', generated(), since)).content, pdf)
  assert.equal(pulls.length, 2)
  entry.size++
  await assert.rejects(store.open('42', generated(), since), /changed/)
  assert.deepEqual(await readdir(root), [])
})

test('Revocation during remote quota lookup prevents publication without poisoning the next write', async (t) => {
  const { remote } = await fixture(t)
  const ctl = new AbortController()
  let pushes = 0
  const store = createMediaStore({
    resolve: async () => remote,
    usage: async () => {
      ctl.abort()
      return { usedBytes: 0, truncated: false, files: [] }
    },
    push: async () => {
      pushes++
    },
  })
  const first = store.save('42', item(), pdf, ctl.signal)
  const second = store.save('42', item(), pdf, stop)
  await assert.rejects(first, { name: 'AbortError' })
  await second
  assert.equal(pushes, 1)
})
