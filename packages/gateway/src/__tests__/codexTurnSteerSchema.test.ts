/**
 * Codex app-server 0.149.0 turn/steer + requestUserInput compatibility evidence.
 *
 * The JSON fixture payloads are direct outputs from:
 *   codex app-server generate-json-schema --experimental --out <dir>
 * The repository adds its conventional final LF; the manifest pins both the
 * generator bytes and repository bytes so any other drift fails loudly.
 * No runner code consumes these files; they freeze the P0 mapping assumptions
 * before native steering is implemented in RFC P5.
 */
import * as assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { describe, it } from 'node:test'

import {
  InboundPromptQueueInterject,
  PromptQueueAttachmentRef,
  PromptQueueItemId,
  promptQueueItemIdFromClientMessageId,
} from '@openclaude/protocol/frames'
import { Value } from '@sinclair/typebox/value'

type JsonObject = Record<string, unknown>

const fixtureRoot = new URL('./fixtures/codex-app-server-0.149.0/', import.meta.url)

function readFixture(name: string): { raw: Buffer; json: JsonObject } {
  const raw = readFileSync(new URL(name, fixtureRoot))
  return { raw, json: JSON.parse(raw.toString('utf8')) as JsonObject }
}

function object(value: unknown, label: string): JsonObject {
  assert.ok(
    value && typeof value === 'object' && !Array.isArray(value),
    `${label} must be an object`,
  )
  return value as JsonObject
}

function array(value: unknown, label: string): unknown[] {
  assert.ok(Array.isArray(value), `${label} must be an array`)
  return value
}

function sha256(raw: Buffer): string {
  return createHash('sha256').update(raw).digest('hex')
}

const manifestFixture = readFixture('manifest.json')
const paramsFixture = readFixture('TurnSteerParams.json')
const responseFixture = readFixture('TurnSteerResponse.json')
const userInputParamsFixture = readFixture('ToolRequestUserInputParams.json')
const userInputResponseFixture = readFixture('ToolRequestUserInputResponse.json')

describe('Codex 0.149.0 generated schema fixture', () => {
  it('pins the binary coordinate, generation command and byte snapshots', () => {
    const manifest = manifestFixture.json
    assert.equal(manifest.codexVersion, '0.149.0')
    assert.equal(
      manifest.binaryPath,
      '/opt/openclaude/tmp/codex-0149/node_modules/@openai/codex-linux-x64/vendor/x86_64-unknown-linux-musl/bin/codex',
    )
    assert.equal(
      manifest.binarySha256,
      'bbc3341e44c9ead340ed9570c17be936e37870f570751a941699ffd04d672827',
    )
    assert.deepEqual(manifest.methods, ['turn/steer', 'item/tool/requestUserInput'])
    assert.equal(
      manifest.command,
      '<binaryPath> app-server generate-json-schema --experimental --out <outputDir>',
    )

    const generatedFiles = object(manifest.generatedFiles, 'manifest.generatedFiles')
    const repositoryFiles = object(manifest.repositoryFiles, 'manifest.repositoryFiles')
    for (const [name, fixture] of [
      ['TurnSteerParams.json', paramsFixture],
      ['TurnSteerResponse.json', responseFixture],
      ['ToolRequestUserInputParams.json', userInputParamsFixture],
      ['ToolRequestUserInputResponse.json', userInputResponseFixture],
    ] as const) {
      assert.equal(repositoryFiles[name], sha256(fixture.raw))
      assert.equal(fixture.raw.at(-1), 0x0a, `${name} repository fixture must end in LF`)
      assert.equal(generatedFiles[name], sha256(fixture.raw.subarray(0, -1)))
    }
  })

  it('makes isBlocking authoritative while retaining deprecated autoResolutionMs for compatibility', () => {
    const schema = userInputParamsFixture.json
    assert.equal(schema.title, 'ToolRequestUserInputParams')
    assert.deepEqual(schema.required, [
      'isBlocking',
      'itemId',
      'questions',
      'threadId',
      'turnId',
    ])
    const properties = object(schema.properties, 'requestUserInput.properties')
    assert.deepEqual(object(properties.isBlocking, 'isBlocking'), { type: 'boolean' })
    const legacyDuration = object(properties.autoResolutionMs, 'autoResolutionMs')
    assert.deepEqual(legacyDuration.type, ['integer', 'null'])
    assert.match(String(legacyDuration.description), /deprecated.*isBlocking/i)
    assert.deepEqual(userInputResponseFixture.json.required, ['answers'])
  })

  it('requires thread/input/native expected turn and keeps client id optional nullable', () => {
    const schema = paramsFixture.json
    assert.equal(schema.title, 'TurnSteerParams')
    assert.equal(schema.type, 'object')
    assert.deepEqual(schema.required, ['expectedTurnId', 'input', 'threadId'])

    const properties = object(schema.properties, 'params.properties')
    assert.deepEqual(object(properties.threadId, 'threadId'), { type: 'string' })
    assert.equal(object(properties.expectedTurnId, 'expectedTurnId').type, 'string')
    assert.deepEqual(object(properties.clientUserMessageId, 'clientUserMessageId').type, [
      'string',
      'null',
    ])
    assert.equal(array(schema.required, 'params.required').includes('clientUserMessageId'), false)
    assert.deepEqual(object(properties.input, 'input'), {
      type: 'array',
      items: { $ref: '#/definitions/UserInput' },
    })
    assert.deepEqual(object(properties.additionalContext, 'additionalContext').type, [
      'object',
      'null',
    ])
    assert.deepEqual(
      object(properties.additionalContext, 'additionalContext').additionalProperties,
      { $ref: '#/definitions/AdditionalContextEntry' },
    )
    assert.deepEqual(
      object(properties.responsesapiClientMetadata, 'responsesapiClientMetadata').type,
      ['object', 'null'],
    )
    assert.deepEqual(
      object(properties.responsesapiClientMetadata, 'responsesapiClientMetadata')
        .additionalProperties,
      { type: 'string' },
    )
  })

  it('pins all 0.149 user-input variants while preserving the mapped text/image subset', () => {
    const definitions = object(paramsFixture.json.definitions, 'params.definitions')
    const userInput = object(definitions.UserInput, 'definitions.UserInput')
    const variants = array(userInput.oneOf, 'UserInput.oneOf').map((entry, index) =>
      object(entry, `UserInput.oneOf[${index}]`),
    )
    const byType = new Map(
      variants.map((variant) => {
        const properties = object(variant.properties, `${String(variant.title)}.properties`)
        const typeSchema = object(properties.type, `${String(variant.title)}.properties.type`)
        return [array(typeSchema.enum, `${String(variant.title)}.type.enum`)[0], variant]
      }),
    )

    assert.deepEqual([...byType.keys()], [
      'text',
      'image',
      'localImage',
      'audio',
      'localAudio',
      'skill',
      'mention',
    ])
    assert.deepEqual(byType.get('text')?.required, ['text', 'type'])
    assert.deepEqual(byType.get('image')?.required, ['type', 'url'])
    assert.deepEqual(byType.get('localImage')?.required, ['path', 'type'])
    assert.deepEqual(byType.get('audio')?.required, ['type', 'url'])
    assert.deepEqual(byType.get('localAudio')?.required, ['path', 'type'])
  })

  it('returns the active native turn id as the only response field', () => {
    assert.deepEqual(responseFixture.json, {
      $schema: 'http://json-schema.org/draft-07/schema#',
      title: 'TurnSteerResponse',
      type: 'object',
      required: ['turnId'],
      properties: { turnId: { type: 'string' } },
    })
  })
})

describe('queue protocol → Codex turn/steer mapping assumptions', () => {
  it('uses one stable queue item id as clientUserMessageId', () => {
    const stableId = promptQueueItemIdFromClientMessageId('queue_item-0149')
    assert.equal(Value.Check(PromptQueueItemId, stableId), true)

    const properties = object(paramsFixture.json.properties, 'params.properties')
    const clientIdTypes = array(
      object(properties.clientUserMessageId, 'clientUserMessageId').type,
      'clientUserMessageId.type',
    )
    assert.equal(clientIdTypes.includes(typeof stableId), true)
  })

  it('keeps the browser platform turn id separate from Codex expectedTurnId', () => {
    const platformTurnId = 'ab'.repeat(32)
    assert.equal(
      Value.Check(InboundPromptQueueInterject, {
        type: 'inbound.prompt_queue.interject',
        peer: { id: 'web-session-1', kind: 'dm' },
        agentId: 'main',
        itemId: 'queue_item-0149',
        mode: 'insert_current',
        expectedVersion: '7',
        expectedTurnId: platformTurnId,
        idempotencyKey: 'interject-0149',
      }),
      true,
    )

    const properties = object(paramsFixture.json.properties, 'params.properties')
    const nativeExpectedTurn = object(properties.expectedTurnId, 'expectedTurnId')
    assert.equal(nativeExpectedTurn.type, 'string')
    assert.equal(
      'pattern' in nativeExpectedTurn,
      false,
      'native UUID shape stays private to the runner',
    )
  })

  it('maps durable media refs only to generated image/localImage input variants', () => {
    const mediaUrl = `/api/media/${'cd'.repeat(32)}.png`
    assert.equal(
      Value.Check(PromptQueueAttachmentRef, { ordinal: 0, kind: 'image', url: mediaUrl }),
      true,
    )

    const definitions = object(paramsFixture.json.definitions, 'params.definitions')
    const variants = array(object(definitions.UserInput, 'UserInput').oneOf, 'UserInput.oneOf')
    const inputTypes = variants.map((variant, index) => {
      const properties = object(
        object(variant, `variant[${index}]`).properties,
        'variant.properties',
      )
      return array(object(properties.type, 'variant.type').enum, 'variant.type.enum')[0]
    })
    assert.equal(inputTypes.includes('image'), true)
    assert.equal(inputTypes.includes('localImage'), true)
  })
})

describe('Codex 0.153.3 generated schema fixture (runtime image pin 2026-09-05)', () => {
  const root153 = new URL('./fixtures/codex-app-server-0.153.3/', import.meta.url)
  const read153 = (name: string): Buffer => readFileSync(new URL(name, root153))
  const manifest153 = JSON.parse(read153('manifest.json').toString('utf8')) as JsonObject

  it('pins the 0.153.3 binary and proves the four schemas are byte-identical to 0.149.0', () => {
    assert.equal(manifest153.codexVersion, '0.153.3')
    assert.equal(
      manifest153.binarySha256,
      'f9d4eab23d0e0726340e084ed22d668885c1dcabeb29ec508b8962e5e29b8dc6',
    )
    assert.equal(manifest153.identicalTo, 'codex-app-server-0.149.0')
    assert.deepEqual(manifest153.methods, ['turn/steer', 'item/tool/requestUserInput'])
    const generated153 = object(manifest153.generatedFiles, 'manifest153.generatedFiles')
    const repository153 = object(manifest153.repositoryFiles, 'manifest153.repositoryFiles')
    const generated149 = object(manifestFixture.json.generatedFiles, 'manifest149.generatedFiles')
    for (const name of [
      'TurnSteerParams.json',
      'TurnSteerResponse.json',
      'ToolRequestUserInputParams.json',
      'ToolRequestUserInputResponse.json',
    ] as const) {
      const raw = read153(name)
      assert.equal(repository153[name], sha256(raw), `${name} repository bytes`)
      assert.equal(generated153[name], sha256(raw.subarray(0, -1)), `${name} generator bytes`)
      assert.equal(generated153[name], generated149[name], `${name} must not drift from 0.149.0`)
    }
  })
})

describe('Codex 0.155.1 generated schema fixture (runtime image pin 2026-09-23)', () => {
  const root155 = new URL('./fixtures/codex-app-server-0.155.1/', import.meta.url)
  const read155 = (name: string): Buffer => readFileSync(new URL(name, root155))
  const manifest155 = JSON.parse(read155('manifest.json').toString('utf8')) as JsonObject

  it('pins the 0.155.1 binary and proves the four schemas are byte-identical to 0.153.3', () => {
    assert.equal(manifest155.codexVersion, '0.155.1')
    assert.equal(
      manifest155.binarySha256,
      '0753dfe1d8b87a52436deb13eb1c549661ef4c84fee2c5aa688385eebeccb761',
    )
    assert.equal(manifest155.identicalTo, 'codex-app-server-0.153.3')
    assert.deepEqual(manifest155.methods, ['turn/steer', 'item/tool/requestUserInput'])
    const generated155 = object(manifest155.generatedFiles, 'manifest155.generatedFiles')
    const repository155 = object(manifest155.repositoryFiles, 'manifest155.repositoryFiles')
    const manifest153 = JSON.parse(
      readFileSync(new URL('./fixtures/codex-app-server-0.153.3/manifest.json', import.meta.url)).toString('utf8'),
    ) as JsonObject
    const generated153 = object(manifest153.generatedFiles, 'manifest153.generatedFiles')
    for (const name of [
      'TurnSteerParams.json',
      'TurnSteerResponse.json',
      'ToolRequestUserInputParams.json',
      'ToolRequestUserInputResponse.json',
    ] as const) {
      const raw = read155(name)
      assert.equal(repository155[name], sha256(raw), `${name} repository bytes`)
      assert.equal(generated155[name], sha256(raw.subarray(0, -1)), `${name} generator bytes`)
      assert.equal(generated155[name], generated153[name], `${name} must not drift from 0.153.3`)
    }
  })
})

describe('Codex 0.159.2 generated schema fixture (runtime image pin 2026-10-01)', () => {
  const root159 = new URL('./fixtures/codex-app-server-0.159.2/', import.meta.url)
  const read159 = (name: string): Buffer => readFileSync(new URL(name, root159))
  const manifest159 = JSON.parse(read159('manifest.json').toString('utf8')) as JsonObject

  it('pins 0.159.2 and keeps requestUserInput identical while TurnSteerParams only widens UserInput', () => {
    assert.equal(manifest159.codexVersion, '0.159.2')
    assert.equal(
      manifest159.binarySha256,
      '1748767b230ebfc3d4ab7e4e254920d0c0ad9691fd8c11f190e7d44511a4a92e',
    )
    assert.deepEqual(manifest159.methods, ['turn/steer', 'item/tool/requestUserInput'])
    const generated159 = object(manifest159.generatedFiles, 'manifest159.generatedFiles')
    const repository159 = object(manifest159.repositoryFiles, 'manifest159.repositoryFiles')
    const manifest155 = JSON.parse(
      readFileSync(new URL('./fixtures/codex-app-server-0.155.1/manifest.json', import.meta.url)).toString('utf8'),
    ) as JsonObject
    const generated155 = object(manifest155.generatedFiles, 'manifest155.generatedFiles')
    for (const name of [
      'TurnSteerResponse.json',
      'ToolRequestUserInputParams.json',
      'ToolRequestUserInputResponse.json',
    ] as const) {
      const raw = read159(name)
      assert.equal(repository159[name], sha256(raw), `${name} repository bytes`)
      assert.equal(generated159[name], sha256(raw.subarray(0, -1)), `${name} generator bytes`)
      assert.equal(generated159[name], generated155[name], `${name} must not drift from 0.155.1`)
    }
    const steer = read159('TurnSteerParams.json')
    assert.equal(repository159['TurnSteerParams.json'], sha256(steer))
    assert.equal(generated159['TurnSteerParams.json'], sha256(steer.subarray(0, -1)))
    assert.notEqual(generated159['TurnSteerParams.json'], generated155['TurnSteerParams.json'])
    const schema = JSON.parse(steer.toString('utf8')) as JsonObject
    assert.deepEqual(schema.required, ['expectedTurnId', 'input', 'threadId'])
    const defs = object(schema.definitions, 'TurnSteerParams.definitions')
    const userInput = object(defs.UserInput, 'UserInput')
    const branches = array(userInput.oneOf, 'UserInput.oneOf')
    const image = object(branches[1], 'UserInput image branch')
    assert.deepEqual(image.required, ['type'])
    const choices = array(image.anyOf, 'UserInput.anyOf')
    const keys = choices.map((choice) => Object.keys(object(object(choice, 'choice').properties, 'props')))
    assert.deepEqual(keys, [['url'], ['fileId']])
  })
})

describe('Codex 0.163.0 generated schema fixture (runtime image pin 2026-10-17, OCV5-470)', () => {
  const root163 = new URL('./fixtures/codex-app-server-0.163.0/', import.meta.url)
  const read163 = (name: string): Buffer => readFileSync(new URL(name, root163))
  const manifest163 = JSON.parse(read163('manifest.json').toString('utf8')) as JsonObject

  it('pins 0.163.0 and keeps turn/steer and requestUserInput byte-identical to 0.159.2', () => {
    assert.equal(manifest163.codexVersion, '0.163.0')
    assert.equal(
      manifest163.binarySha256,
      '399ff69c431c066e40de318fba45c2b07f45a76b19939d247ee4828fc70c4215',
    )
    assert.deepEqual(manifest163.methods, ['turn/steer', 'item/tool/requestUserInput'])
    const generated163 = object(manifest163.generatedFiles, 'manifest163.generatedFiles')
    const repository163 = object(manifest163.repositoryFiles, 'manifest163.repositoryFiles')
    const manifest159 = JSON.parse(
      readFileSync(new URL('./fixtures/codex-app-server-0.159.2/manifest.json', import.meta.url)).toString('utf8'),
    ) as JsonObject
    const generated159 = object(manifest159.generatedFiles, 'manifest159.generatedFiles')
    for (const name of [
      'TurnSteerParams.json',
      'TurnSteerResponse.json',
      'ToolRequestUserInputParams.json',
      'ToolRequestUserInputResponse.json',
    ] as const) {
      const raw = read163(name)
      assert.equal(repository163[name], sha256(raw), `${name} repository bytes`)
      assert.equal(generated163[name], sha256(raw.subarray(0, -1)), `${name} generator bytes`)
      assert.equal(generated163[name], generated159[name], `${name} must not drift from 0.159.2`)
    }
  })
})

describe('Codex 0.171.0 generated schema fixture (runtime image pin 2026-11-23, OCV5-860)', () => {
  const root171 = new URL('./fixtures/codex-app-server-0.171.0/', import.meta.url)
  const read171 = (name: string): Buffer => readFileSync(new URL(name, root171))
  const manifest171 = JSON.parse(read171('manifest.json').toString('utf8')) as JsonObject

  it('pins 0.171.0 and keeps response/requestUserInput identical while TurnSteerParams only adds backwards-compatible optional fields', () => {
    assert.equal(manifest171.codexVersion, '0.171.0')
    assert.equal(
      manifest171.binarySha256,
      'b76a027d6b210f9a8da7aaf321dd235c700f0ef7a794d4a5314b9af6c134f0f0',
    )
    assert.deepEqual(manifest171.methods, ['turn/steer', 'item/tool/requestUserInput'])
    const generated171 = object(manifest171.generatedFiles, 'manifest171.generatedFiles')
    const repository171 = object(manifest171.repositoryFiles, 'manifest171.repositoryFiles')
    const manifest163 = JSON.parse(
      readFileSync(new URL('./fixtures/codex-app-server-0.163.0/manifest.json', import.meta.url)).toString('utf8'),
    ) as JsonObject
    const generated163 = object(manifest163.generatedFiles, 'manifest163.generatedFiles')
    for (const name of [
      'TurnSteerResponse.json',
      'ToolRequestUserInputParams.json',
      'ToolRequestUserInputResponse.json',
    ] as const) {
      const raw = read171(name)
      assert.equal(repository171[name], sha256(raw), `${name} repository bytes`)
      assert.equal(raw.at(-1), 0x0a, `${name} repository fixture must end in LF`)
      assert.equal(generated171[name], sha256(raw.subarray(0, -1)), `${name} generator bytes`)
      assert.equal(generated171[name], generated163[name], `${name} must not drift from 0.163.0`)
    }
    const steer = read171('TurnSteerParams.json')
    assert.equal(repository171['TurnSteerParams.json'], sha256(steer))
    assert.equal(steer.at(-1), 0x0a, 'TurnSteerParams.json repository fixture must end in LF')
    assert.equal(generated171['TurnSteerParams.json'], sha256(steer.subarray(0, -1)))
    assert.notEqual(generated171['TurnSteerParams.json'], generated163['TurnSteerParams.json'])

    const schema = JSON.parse(steer.toString('utf8')) as JsonObject
    assert.deepEqual(schema.required, ['expectedTurnId', 'input', 'threadId'])
    const properties = object(schema.properties, 'TurnSteerParams.properties')
    assert.deepEqual(
      object(properties.responsesapiClientMetadataPatch, 'responsesapiClientMetadataPatch').type,
      ['object', 'null'],
    )
    const defs = object(schema.definitions, 'TurnSteerParams.definitions')
    const ctxEntry = object(defs.AdditionalContextEntry, 'AdditionalContextEntry')
    const ctxProps = object(ctxEntry.properties, 'AdditionalContextEntry.properties')
    assert.deepEqual(object(ctxProps.name, 'AdditionalContextEntry.name').type, ['string', 'null'])
    const userInput = object(defs.UserInput, 'UserInput')
    const branches = array(userInput.oneOf, 'UserInput.oneOf')
    const audio = object(branches[3], 'UserInput audio branch')
    assert.deepEqual(audio.required, ['type'])
    const audioChoices = array(audio.anyOf, 'AudioUserInput.anyOf')
    const audioKeys = audioChoices.map((choice) => Object.keys(object(object(choice, 'choice').properties, 'props')))
    assert.deepEqual(audioKeys, [['url'], ['fileId']])
  })
})

describe('Codex 0.172.0 generated schema fixture (runtime image pin 2026-11-26, OCV5-899)', () => {
  const root172 = new URL('./fixtures/codex-app-server-0.172.0/', import.meta.url)
  const read172 = (name: string): Buffer => readFileSync(new URL(name, root172))
  const manifest172 = JSON.parse(read172('manifest.json').toString('utf8')) as JsonObject

  it('pins 0.172.0 and proves turn/steer and requestUserInput are byte-identical to 0.171.0', () => {
    assert.equal(manifest172.codexVersion, '0.172.0')
    assert.equal(
      manifest172.binarySha256,
      'ad83b94c093f0cdd8176a6bc8005a461bdf23a759863e157d40f562b8a9d664d',
    )
    assert.equal(manifest172.identicalTo, 'codex-app-server-0.171.0')
    assert.deepEqual(manifest172.methods, ['turn/steer', 'item/tool/requestUserInput'])
    const generated172 = object(manifest172.generatedFiles, 'manifest172.generatedFiles')
    const repository172 = object(manifest172.repositoryFiles, 'manifest172.repositoryFiles')
    const manifest171 = JSON.parse(
      readFileSync(new URL('./fixtures/codex-app-server-0.171.0/manifest.json', import.meta.url)).toString('utf8'),
    ) as JsonObject
    const generated171 = object(manifest171.generatedFiles, 'manifest171.generatedFiles')
    for (const name of [
      'TurnSteerParams.json',
      'TurnSteerResponse.json',
      'ToolRequestUserInputParams.json',
      'ToolRequestUserInputResponse.json',
    ] as const) {
      const raw = read172(name)
      assert.equal(repository172[name], sha256(raw), `${name} repository bytes`)
      assert.equal(raw.at(-1), 0x0a, `${name} repository fixture must end in LF`)
      assert.equal(generated172[name], sha256(raw.subarray(0, -1)), `${name} generator bytes`)
      assert.equal(generated172[name], generated171[name], `${name} must not drift from 0.171.0`)
    }
  })
})

describe('Codex 0.174.0 generated schema fixture (runtime image pin 2026-12-07, OCV5-1126)', () => {
  const root174 = new URL('./fixtures/codex-app-server-0.174.0/', import.meta.url)
  const read174 = (name: string): Buffer => readFileSync(new URL(name, root174))
  const manifest174 = JSON.parse(read174('manifest.json').toString('utf8')) as JsonObject

  it('pins 0.174.0 and keeps response/requestUserInput byte-identical while TurnSteerParams remains structurally compatible', () => {
    assert.equal(manifest174.codexVersion, '0.174.0')
    assert.equal(
      manifest174.binarySha256,
      '3ad531ae35b6619a9a6545d8d337aefb6efe9a63c7595da813a2c1e837944c1f',
    )
    assert.deepEqual(manifest174.methods, ['turn/steer', 'item/tool/requestUserInput'])
    const generated174 = object(manifest174.generatedFiles, 'manifest174.generatedFiles')
    const repository174 = object(manifest174.repositoryFiles, 'manifest174.repositoryFiles')
    const manifest172 = JSON.parse(
      readFileSync(new URL('./fixtures/codex-app-server-0.172.0/manifest.json', import.meta.url)).toString('utf8'),
    ) as JsonObject
    const generated172 = object(manifest172.generatedFiles, 'manifest172.generatedFiles')
    for (const name of [
      'TurnSteerResponse.json',
      'ToolRequestUserInputParams.json',
      'ToolRequestUserInputResponse.json',
    ] as const) {
      const raw = read174(name)
      assert.equal(repository174[name], sha256(raw), `${name} repository bytes`)
      assert.equal(raw.at(-1), 0x0a, `${name} repository fixture must end in LF`)
      assert.equal(generated174[name], sha256(raw.subarray(0, -1)), `${name} generator bytes`)
      assert.equal(generated174[name], generated172[name], `${name} must not drift from 0.172.0`)
    }

    const steer = read174('TurnSteerParams.json')
    assert.equal(repository174['TurnSteerParams.json'], sha256(steer))
    assert.equal(steer.at(-1), 0x0a, 'TurnSteerParams.json repository fixture must end in LF')
    assert.equal(generated174['TurnSteerParams.json'], sha256(steer.subarray(0, -1)))
    assert.notEqual(generated174['TurnSteerParams.json'], generated172['TurnSteerParams.json'])

    const schema174 = JSON.parse(steer.toString('utf8')) as JsonObject
    const schema172 = JSON.parse(
      readFileSync(new URL('./fixtures/codex-app-server-0.172.0/TurnSteerParams.json', import.meta.url)).toString('utf8'),
    ) as JsonObject
    assert.deepEqual(schema174.required, ['expectedTurnId', 'input', 'threadId'])
    const props174 = object(schema174.properties, 'TurnSteerParams174.properties')
    assert.deepEqual(object(props174.threadId, 'threadId'), { type: 'string' })
    assert.equal(object(props174.expectedTurnId, 'expectedTurnId').type, 'string')
    assert.deepEqual(object(props174.clientUserMessageId, 'clientUserMessageId').type, ['string', 'null'])
    assert.deepEqual(object(props174.input, 'input'), {
      type: 'array',
      items: { $ref: '#/definitions/UserInput' },
    })
    assert.deepEqual(schema174.definitions, schema172.definitions)
    // Only additionalContext.description changed between 0.172.0 and 0.174.0 (--experimental).
    const props172 = object(schema172.properties, 'TurnSteerParams172.properties')
    assert.deepEqual(Object.keys(props174).sort(), Object.keys(props172).sort())
    assert.deepEqual(
      { ...object(props174.additionalContext, 'additionalContext174'), description: undefined },
      { ...object(props172.additionalContext, 'additionalContext172'), description: undefined },
    )
    assert.deepEqual(props174.responsesapiClientMetadata, props172.responsesapiClientMetadata)
    assert.deepEqual(props174.responsesapiClientMetadataPatch, props172.responsesapiClientMetadataPatch)
  })
})

describe('Codex 0.175.0 generated schema fixture (runtime image pin 2026-12-11, OCV5-1196)', () => {
  const root175 = new URL('./fixtures/codex-app-server-0.175.0/', import.meta.url)
  const read175 = (name: string): Buffer => readFileSync(new URL(name, root175))
  const manifest175 = JSON.parse(read175('manifest.json').toString('utf8')) as JsonObject

  it('pins 0.175.0 and keeps all four schemas byte-identical to 0.174.0', () => {
    assert.equal(manifest175.codexVersion, '0.175.0')
    assert.deepEqual(manifest175.methods, ['turn/steer', 'item/tool/requestUserInput'])
    const generated175 = object(manifest175.generatedFiles, 'manifest175.generatedFiles')
    const repository175 = object(manifest175.repositoryFiles, 'manifest175.repositoryFiles')
    const manifest174 = JSON.parse(
      readFileSync(new URL('./fixtures/codex-app-server-0.174.0/manifest.json', import.meta.url)).toString('utf8'),
    ) as JsonObject
    const generated174 = object(manifest174.generatedFiles, 'manifest174.generatedFiles')
    for (const name of [
      'TurnSteerParams.json',
      'TurnSteerResponse.json',
      'ToolRequestUserInputParams.json',
      'ToolRequestUserInputResponse.json',
    ] as const) {
      const raw = read175(name)
      assert.equal(repository175[name], sha256(raw), `${name} repository bytes`)
      assert.equal(raw.at(-1), 0x0a, `${name} repository fixture must end in LF`)
      assert.equal(generated175[name], sha256(raw.subarray(0, -1)), `${name} generator bytes`)
      assert.equal(generated175[name], generated174[name], `${name} must not drift from 0.174.0`)
    }
  })
})

describe('Codex 0.177.3 generated schema fixture (runtime image pin 2026-12-12)', () => {
  const root177 = new URL('./fixtures/codex-app-server-0.177.3/', import.meta.url)
  const read177 = (name: string): Buffer => readFileSync(new URL(name, root177))
  const manifest177 = JSON.parse(read177('manifest.json').toString('utf8')) as JsonObject

  it('pins 0.177.3 and keeps all four schemas byte-identical to 0.175.0', () => {
    assert.equal(manifest177.codexVersion, '0.177.3')
    assert.deepEqual(manifest177.methods, ['turn/steer', 'item/tool/requestUserInput'])
    const generated177 = object(manifest177.generatedFiles, 'manifest177.generatedFiles')
    const repository177 = object(manifest177.repositoryFiles, 'manifest177.repositoryFiles')
    const manifest175 = JSON.parse(
      readFileSync(new URL('./fixtures/codex-app-server-0.175.0/manifest.json', import.meta.url)).toString('utf8'),
    ) as JsonObject
    const generated175 = object(manifest175.generatedFiles, 'manifest175.generatedFiles')
    for (const name of [
      'TurnSteerParams.json',
      'TurnSteerResponse.json',
      'ToolRequestUserInputParams.json',
      'ToolRequestUserInputResponse.json',
    ] as const) {
      const raw = read177(name)
      assert.equal(repository177[name], sha256(raw), `${name} repository bytes`)
      assert.equal(raw.at(-1), 0x0a, `${name} repository fixture must end in LF`)
      assert.equal(generated177[name], sha256(raw.subarray(0, -1)), `${name} generator bytes`)
      assert.equal(generated177[name], generated175[name], `${name} must not drift from 0.175.0`)
    }
  })
})

describe('Codex 0.180.0 generated schema fixture (runtime image pin 2026-12-24, OCV5-1584)', () => {
  const root180 = new URL('./fixtures/codex-app-server-0.180.0/', import.meta.url)
  const read180 = (name: string): Buffer => readFileSync(new URL(name, root180))
  const manifest180 = JSON.parse(read180('manifest.json').toString('utf8')) as JsonObject

  it('pins 0.180.0 and keeps all four schemas byte-identical to 0.177.3', () => {
    assert.equal(manifest180.codexVersion, '0.180.0')
    assert.deepEqual(manifest180.methods, ['turn/steer', 'item/tool/requestUserInput'])
    const generated180 = object(manifest180.generatedFiles, 'manifest180.generatedFiles')
    const repository180 = object(manifest180.repositoryFiles, 'manifest180.repositoryFiles')
    const manifest177 = JSON.parse(
      readFileSync(new URL('./fixtures/codex-app-server-0.177.3/manifest.json', import.meta.url)).toString('utf8'),
    ) as JsonObject
    const generated177 = object(manifest177.generatedFiles, 'manifest177.generatedFiles')
    for (const name of [
      'TurnSteerParams.json',
      'TurnSteerResponse.json',
      'ToolRequestUserInputParams.json',
      'ToolRequestUserInputResponse.json',
    ] as const) {
      const raw = read180(name)
      assert.equal(repository180[name], sha256(raw), `${name} repository bytes`)
      assert.equal(raw.at(-1), 0x0a, `${name} repository fixture must end in LF`)
      assert.equal(generated180[name], sha256(raw.subarray(0, -1)), `${name} generator bytes`)
      assert.equal(generated180[name], generated177[name], `${name} must not drift from 0.177.3`)
    }
  })
})
