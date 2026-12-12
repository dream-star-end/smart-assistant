/**
 * Read bounded JSONL copies on stdin. No SQL, network, global store or production path.
 * Emit aggregate counts only, including on malformed input. See docs/ops/turn-diagnostics.md.
 */
import { randomInt } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createInterface } from 'node:readline'
import {
  type ColdCandidateRecordRow,
  prepareAndVerifyRecordOffload,
} from '../packages/commercial/src/db/sessions/tapeColdArchiver.js'
import {
  createLocalCasTapeColdBlobStore,
  decodeTapeRecordFieldsAsync,
  type TapeColdBlobStore,
} from '../packages/commercial/src/db/tapePayloadCodec.js'

type Input = Omit<ColdCandidateRecordRow, 'payload' | 'visible_payload'> &
  { payload: string; visible_payload: string | null }
const bytes = (hex: string) => {
  if (!/^(?:[0-9a-f]{2})*$/.test(hex)) throw new Error('invalid hex')
  return Buffer.from(hex, 'hex')
}

async function drill() {
  const root = mkdtempSync(join(tmpdir(), 'oc-copy-drill-'))
  const stats = { tapes: 0, records: 0, randomReads: 0, restored: 0, faultFallbacks: 0, payloadBytes: 0 }
  try {
    const store = createLocalCasTapeColdBlobStore(root)
    for await (const line of createInterface({ input: process.stdin })) {
      if (line.length > 2_000_000 || ++stats.tapes > 5) throw new Error('batch cap')
      const { records, expected } = JSON.parse(line) as { records: Input[]; expected: number }
      if (expected !== records.length || !expected || expected > 32) throw new Error('bad count')
      const copies: { hot: ColdCandidateRecordRow; cold: { payload: Buffer; payload_encoding: string; visible_payload_encoding: string; cold_blob_ref: string } }[] = []
      for (const [i, row] of records.entries()) {
        if (row.ordinal !== i || ![row.payload_encoding, row.visible_payload_encoding ?? 'raw']
          .every((encoding) => ['raw', 'gzip'].includes(encoding))) throw new Error('not hot')
        const hot = { ...row, payload: bytes(row.payload),
          visible_payload: row.visible_payload == null ? null : bytes(row.visible_payload) }
        const verified = await prepareAndVerifyRecordOffload(hot, store)
        const cold = { payload: Buffer.alloc(0), payload_encoding: 'cold_cas',
          visible_payload_encoding: 'cold_cas', cold_blob_ref: verified.coldBlobRef }
        copies.push({ hot, cold })
        stats.records++
        stats.payloadBytes += verified.rawPayloadBytes
      }
      // Reopen by persistent address. Never use the writer's in-process return buffer.
      const reader = createLocalCasTapeColdBlobStore(root)
      async function recover(index: number, source: TapeColdBlobStore, fault = false) {
        const { hot, cold } = copies[index]!
        let restored
        try {
          restored = await decodeTapeRecordFieldsAsync(cold, source)
        } catch (error) {
          if (!fault) throw error
          restored = await decodeTapeRecordFieldsAsync(hot)
          stats.faultFallbacks++
        }
        const original = await decodeTapeRecordFieldsAsync(hot)
        if (!restored.payload.equals(original.payload) ||
            (original.visiblePayload === null ? restored.visiblePayload !== null :
              !restored.visiblePayload?.equals(original.visiblePayload))) throw new Error('mismatch')
        JSON.parse(restored.payload.toString('utf8'))
        if (restored.visiblePayload) JSON.parse(restored.visiblePayload.toString('utf8'))
      }
      for (let r = 0; r < 3; r++) {
        await recover(randomInt(expected), reader)
        stats.randomReads++
      }
      for (const damaged of [null, Buffer.from('corrupt')]) {
        await recover(randomInt(expected), { ...reader, readPhysicalObject: async () => damaged }, true)
      }
      if (stats.faultFallbacks !== stats.tapes * 2) throw new Error('fault not detected')
      for (let i = 0; i < expected; i++) {
        await recover(i, reader)
        stats.restored++
      }
    }
    if (!stats.tapes) throw new Error('empty')
    return stats
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
}
drill().then(stats => console.log(JSON.stringify(stats)), () => {
  console.error('Cold copy verification failed; stop. Hot data unchanged.')
  process.exitCode = 1
})
