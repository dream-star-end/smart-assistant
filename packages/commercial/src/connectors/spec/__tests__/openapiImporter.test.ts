import assert from 'node:assert/strict'
import { describe, test } from 'node:test'
import { hasTrustedConnectorReview } from '../../../plugins/contracts/verification.js'
import { compilePluginBlueprint } from '../../../marketplace/pluginBlueprint.js'
import { prepareConnectorPublish } from '../../../marketplace/publishConnectorPipeline.js'
import type { DnsResolver } from '../../outboundPolicy.js'
import {
  OpenApiImportError,
  fetchOpenApiSpecFromUrl,
  importOpenApiToBlueprint,
} from '../openapiImporter.js'

const SAMPLE_OPENAPI_3_JSON = JSON.stringify({
  openapi: '3.0.3',
  info: {
    title: 'Acme Project Tracker',
    version: '2.1',
    description: 'Track issues and projects in Acme.',
  },
  servers: [{ url: 'https://api.acme-tracker.example.com/v2' }],
  components: {
    securitySchemes: {
      bearerAuth: {
        type: 'http',
        scheme: 'bearer',
      },
    },
    schemas: {
      Issue: {
        type: 'object',
        properties: {
          id: { type: 'string' },
          title: { type: 'string' },
          status: { type: 'string', enum: ['open', 'closed'] },
        },
        required: ['id', 'title'],
      },
    },
  },
  paths: {
    '/me': {
      get: {
        operationId: 'getCurrentUser',
        summary: 'Get authenticated profile',
        responses: {
          '200': {
            description: 'OK',
            content: {
              'application/json': {
                schema: {
                  type: 'object',
                  properties: {
                    id: { type: 'string' },
                    email: { type: 'string' },
                  },
                },
              },
            },
          },
        },
      },
    },
    '/projects/{projectId}/issues': {
      get: {
        operationId: 'listIssues',
        summary: 'List project issues',
        parameters: [
          { name: 'projectId', in: 'path', required: true, schema: { type: 'string' } },
          { name: 'state', in: 'query', schema: { type: 'string', enum: ['open', 'closed'] } },
        ],
        responses: {
          '200': {
            description: 'OK',
            content: {
              'application/json': {
                schema: {
                  type: 'array',
                  items: { $ref: '#/components/schemas/Issue' },
                },
              },
            },
          },
        },
      },
      post: {
        operationId: 'createIssue',
        summary: 'Create a new issue',
        parameters: [{ name: 'projectId', in: 'path', required: true, schema: { type: 'string' } }],
        requestBody: {
          required: true,
          content: {
            'application/json': {
              schema: {
                type: 'object',
                required: ['title'],
                properties: {
                  title: { type: 'string', minLength: 1, maxLength: 200 },
                  priority: { type: 'integer', minimum: 1, maximum: 5 },
                },
              },
            },
          },
        },
        responses: {
          '201': {
            description: 'Created',
            content: {
              'application/json': {
                schema: { $ref: '#/components/schemas/Issue' },
              },
            },
          },
        },
      },
    },
    '/issues/{issueId}': {
      delete: {
        operationId: 'deleteIssue',
        summary: 'Delete an issue permanently',
        parameters: [{ name: 'issueId', in: 'path', required: true, schema: { type: 'string' } }],
        responses: { '204': { description: 'Deleted' } },
      },
    },
  },
})

const SAMPLE_OPENAPI_YAML = `
openapi: "3.1.0"
info:
  title: Weather Data YAML
  version: "1.0.0"
servers:
  - url: https://api.weather-demo.example.com
components:
  securitySchemes:
    apiKeyHeader:
      type: apiKey
      in: header
      name: X-Weather-Key
paths:
  /v1/whoami:
    get:
      operationId: whoami
      summary: Verify API key owner
      responses:
        "200":
          description: ok
          content:
            application/json:
              schema:
                type: object
                properties:
                  user_id:
                    type: ["string", "null"]
                  plan:
                    type: string
  /v1/forecast:
    get:
      operationId: getForecast
      summary: Fetch city weather forecast
      parameters:
        - name: city
          in: query
          required: true
          schema:
            type: string
      responses:
        "200":
          description: ok
          content:
            application/json:
              schema:
                type: object
                properties:
                  temp_c:
                    type: number
`

describe('openapiImporter', () => {
  test('review contract accepts only approved, verified and unrevoked artifacts', () => {
    for (const verification of ['verified', 'declarative_verified']) {
      assert.equal(hasTrustedConnectorReview('security_approved', verification, null), true)
      assert.equal(hasTrustedConnectorReview('pending', verification, null), false)
      assert.equal(hasTrustedConnectorReview('security_approved', verification, new Date()), false)
      assert.equal(hasTrustedConnectorReview('security_approved', verification, undefined), false)
    }
    assert.equal(hasTrustedConnectorReview('security_approved', null, null), false)
    assert.equal(hasTrustedConnectorReview('security_approved', 'pending', null), false)
  })

  test('imports OpenAPI 3.0 JSON into a publish-valid plugin-blueprint-v1 with $ref, params, body, and risk warnings', () => {
    const res = importOpenApiToBlueprint({ specText: SAMPLE_OPENAPI_3_JSON })

    assert.equal(res.summary.validForPublish, true, res.validationErrors.join('; '))
    assert.deepEqual(res.validationErrors, [])
    assert.equal(res.summary.apiOrigin, 'https://api.acme-tracker.example.com')
    assert.equal(res.summary.basePath, '/v2')
    assert.equal(res.summary.detectedAuth, 'bearer')
    assert.equal(res.summary.importedActions, 4)
    assert.equal(res.summary.readActions, 2)
    assert.equal(res.summary.writeActions, 2)
    assert.equal(res.summary.highRiskActions, 1)

    // Verify authoritative compiler + prepareConnectorPublish both pass
    const compiled = compilePluginBlueprint(res.blueprint)
    const prepared = prepareConnectorPublish(compiled)
    assert.equal(prepared.ok, true, prepared.ok ? undefined : prepared.message)

    assert.deepEqual(res.compiledPublishBody, compiled)
    assert.deepEqual(prepareConnectorPublish(res.compiledPublishBody!), prepared)
    const changed = prepareConnectorPublish({ ...compiled, version: 'invalid' })
    assert.equal(changed.ok, false, 'prior preview must not authorize a changed draft')

    // Identity probe selected `/me`
    const identity = res.blueprint.identity as { actionId: string; accountKeyPointer: string }
    assert.equal(identity.actionId, 'get_current_user')
    assert.equal(identity.accountKeyPointer, '/id')

    // Check POST body template & path prefixing
    const actions = res.blueprint.actions as Array<Record<string, unknown>>
    const createOp = actions.find((a) => a.id === 'create_issue')!
    assert.equal(createOp.path, '/v2/projects/{projectId}/issues')
    assert.deepEqual(createOp.body, { title: '$title', priority: '$priority' })

    // Warnings highlight write/delete risk confirmation
    assert.ok(res.warnings.some((w) => w.includes('delete_issue')))
  })

  test('imports OpenAPI 3.1 YAML with apiKey header and nullable type arrays', () => {
    const res = importOpenApiToBlueprint({
      specText: SAMPLE_OPENAPI_YAML,
      overrides: { slug: 'weather-pro', name: 'Weather Pro' },
    })

    assert.equal(res.summary.validForPublish, true, res.validationErrors.join('; '))
    assert.equal(res.blueprint.slug, 'weather-pro')
    assert.equal(res.blueprint.name, 'Weather Pro')
    assert.equal(res.summary.detectedAuth, 'api-key')
    assert.deepEqual(res.blueprint.auth, {
      mode: 'static-token',
      placement: { type: 'header', name: 'X-Weather-Key' },
    })
  })

  test('maps OAuth2 authorizationCode securityScheme and respects maxActions override', () => {
    const spec = {
      openapi: '3.0.0',
      info: { title: 'OAuth SaaS', version: '1.0.0' },
      servers: [{ url: 'https://api.saas.example.com' }],
      components: {
        securitySchemes: {
          oauth: {
            type: 'oauth2',
            flows: {
              authorizationCode: {
                authorizationUrl: 'https://auth.saas.example.com/oauth/authorize',
                tokenUrl: 'https://auth.saas.example.com/oauth/token',
                scopes: { 'read:user': 'Read profile', 'write:items': 'Write items' },
              },
            },
          },
        },
      },
      paths: {
        '/user': {
          get: {
            operationId: 'getUser',
            responses: {
              '200': {
                description: 'ok',
                content: {
                  'application/json': {
                    schema: { type: 'object', properties: { id: { type: 'string' } } },
                  },
                },
              },
            },
          },
        },
        '/items': {
          get: { operationId: 'listItems', responses: { '200': { description: 'ok' } } },
          post: { operationId: 'createItem', responses: { '201': { description: 'created' } } },
        },
      },
    }

    const res = importOpenApiToBlueprint({ specObject: spec, overrides: { maxActions: 2 } })
    assert.equal(res.summary.validForPublish, true, res.validationErrors.join('; '))
    assert.equal(res.summary.detectedAuth, 'oauth2-auth-code')
    assert.equal(res.summary.importedActions, 2)
    assert.equal(res.summary.skippedOperations, 1)
    assert.ok(res.warnings.some((w) => w.includes('跳过')))
  })

  test('handles Swagger 2.0 and no-auth specs cleanly with actionable warnings', () => {
    const swagger2 = {
      swagger: '2.0',
      info: { title: 'Legacy Petstore', version: '1.0' },
      host: 'petstore.example.com',
      basePath: '/api',
      schemes: ['https'],
      paths: {
        '/pets': {
          get: {
            operationId: 'listPets',
            responses: {
              '200': {
                description: 'ok',
                schema: { type: 'object', properties: { id: { type: 'string' } } },
              },
            },
          },
        },
      },
    }

    const res = importOpenApiToBlueprint({ specObject: swagger2 })
    assert.equal(res.summary.validForPublish, true, res.validationErrors.join('; '))
    assert.equal(res.summary.detectedAuth, 'none')
    assert.equal(res.summary.apiOrigin, 'https://petstore.example.com')
    assert.ok(res.warnings.some((w) => w.includes('Swagger 2.0')))
    assert.ok(res.warnings.some((w) => w.includes('Remote MCP')))
  })

  test('fetchOpenApiSpecFromUrl enforces HTTPS and blocks private/IP SSRF targets', async () => {
    await assert.rejects(
      () => fetchOpenApiSpecFromUrl('http://api.example.com/openapi.json'),
      (e: unknown) => e instanceof OpenApiImportError && e.code === 'SSRF_BLOCKED',
    )
    await assert.rejects(
      () => fetchOpenApiSpecFromUrl('https://127.0.0.1/openapi.json'),
      (e: unknown) => e instanceof OpenApiImportError && e.code === 'SSRF_BLOCKED',
    )
    const privateDns: DnsResolver = {
      resolve4: async () => ['10.0.0.8'],
      resolve6: async () => [],
    }
    await assert.rejects(
      () => fetchOpenApiSpecFromUrl('https://internal.example.com/openapi.json', { resolver: privateDns }),
      (e: unknown) => e instanceof OpenApiImportError && e.code === 'SSRF_BLOCKED',
    )
  })
})
