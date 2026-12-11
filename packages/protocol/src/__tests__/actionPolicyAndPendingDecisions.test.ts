import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import {
  CANONICAL_SESSION_ID_RE,
  DEFAULT_ACTION_POLICY,
  classifyActionCategories,
  classifyActionCategory,
  encodePendingDecisionId,
  evaluateActionPolicyDocumentSync,
  extractCommandTarget,
  isCanonicalSessionId,
  isSafeBuildCleanRmSegment,
  parsePendingDecisionId,
  splitShellCommandSegments,
  validateActionPolicyDocument,
} from '../index.js'

describe('actionPolicy protocol schema (B2 compound commands & strict validation)', () => {
  it('validates DEFAULT_ACTION_POLICY cleanly and covers all Stage-4 categories', () => {
    const res = validateActionPolicyDocument(DEFAULT_ACTION_POLICY)
    assert.equal(res.ok, true)
    if (res.ok) {
      const ids = new Set(res.policy.rules.map((r) => r.id))
      assert.ok(ids.has('default-destructive-shell-catastrophic'))
      assert.ok(ids.has('default-destructive-shell-approval'))
      assert.ok(ids.has('default-connector-plugin-write'))
      assert.ok(ids.has('default-site-delete'))
      assert.ok(ids.has('default-site-publish-custom-domain'))
      assert.ok(ids.has('default-site-publish'))
      assert.ok(ids.has('default-browser-login-handoff'))
      assert.ok(ids.has('default-browser-form-submit'))
    }
  })

  it('splits compound commands & subshells, extracts targets, and evaluates strictest tier', () => {
    const segs = splitShellCommandSegments(
      'echo "a && b" && oc-site publish docs; oc-connect feishu send --msg "$(rm -rf /)"',
    )
    assert.ok(segs.length >= 4)
    assert.ok(segs.some((s) => s.includes('rm -rf /')))

    assert.equal(extractCommandTarget('oc-connect feishu send --msg hi'), 'feishu')
    // Real oc-site CLI: positional arg to `publish` is local path, slug comes ONLY from `--slug`!
    assert.equal(extractCommandTarget('oc-site publish ./dist'), undefined)
    assert.equal(extractCommandTarget('oc-site publish ./dist --slug prod-docs'), 'prod-docs')
    assert.equal(extractCommandTarget('oc-site publish ./dist --slug=prod-docs'), 'prod-docs')
    assert.equal(extractCommandTarget('oc-site delete prod-docs'), 'prod-docs')
    assert.equal(
      extractCommandTarget('oc-browser login https://bank.example/signin'),
      'https://bank.example/signin',
    )

    // Compound command combining ai_review (site_publish) + human_approval (connector_write) -> human_approval!
    const compoundCats = classifyActionCategories({
      toolName: 'Bash',
      command: 'oc-site publish my-blog && oc-connect feishu send --msg hello',
    })
    assert.deepEqual(compoundCats, ['connector_write', 'site_publish'])
    assert.equal(
      classifyActionCategory({
        toolName: 'Bash',
        command: 'oc-site publish my-blog && oc-connect feishu send --msg hello',
      }),
      'connector_write',
    )

    const evalCompound = evaluateActionPolicyDocumentSync(
      {
        toolName: 'Bash',
        command: 'oc-site publish my-blog && oc-connect feishu send --msg hello',
      },
      DEFAULT_ACTION_POLICY,
    )
    assert.equal(evalCompound.evaluation.tier, 'human_approval')

    // Compound command hiding catastrophic rm -rf / inside subshell -> deny!
    const evalSubshellDeny = evaluateActionPolicyDocumentSync(
      {
        toolName: 'Bash',
        command: 'oc-site publish my-blog && echo $(rm -rf /)',
      },
      DEFAULT_ACTION_POLICY,
    )
    assert.equal(evalSubshellDeny.evaluation.tier, 'deny')

    // Routine sandbox site publish is auto-allowed; custom production domain requires human_approval
    assert.equal(
      evaluateActionPolicyDocumentSync(
        { toolName: 'Bash', command: 'oc-site publish ./dist --slug demo-site' },
        DEFAULT_ACTION_POLICY,
      ).evaluation.tier,
      'allow',
    )
    assert.equal(
      evaluateActionPolicyDocumentSync(
        { toolName: 'Bash', command: 'oc-site publish ./dist --domain app.example.com' },
        DEFAULT_ACTION_POLICY,
      ).evaluation.tier,
      'human_approval',
    )
    assert.equal(
      evaluateActionPolicyDocumentSync(
        { toolName: 'Bash', command: 'oc-site publish ./dist --custom-domain=app.example.com' },
        DEFAULT_ACTION_POLICY,
      ).evaluation.tier,
      'human_approval',
    )

    // Equivalent flag form on non-build target `rm -r -f ./src` -> destructive_shell (human_approval)
    assert.equal(
      classifyActionCategory({ toolName: 'Bash', command: 'rm -r -f ./src' }),
      'destructive_shell',
    )
    assert.equal(
      evaluateActionPolicyDocumentSync({ toolName: 'Bash', command: 'rm -r -f ./src' }, DEFAULT_ACTION_POLICY)
        .evaluation.tier,
      'human_approval',
    )

    // Workspace-relative build artifact cleanups are exempt from destructive_shell human_approval
    for (const safeCmd of [
      'rm -rf dist',
      'rm -r -f ./build',
      'rm -rf out .next .vite .turbo coverage tmp',
      'rm -rf node_modules/.cache',
      'rm -rf packages/gateway/dist packages/web-react/dist/',
    ]) {
      assert.equal(isSafeBuildCleanRmSegment(safeCmd), true, `expected safe: ${safeCmd}`)
      assert.equal(
        classifyActionCategory({ toolName: 'Bash', command: safeCmd }),
        null,
        `expected non-destructive: ${safeCmd}`,
      )
      assert.equal(
        evaluateActionPolicyDocumentSync({ toolName: 'Bash', command: safeCmd }, DEFAULT_ACTION_POLICY)
          .evaluation.tier,
        'allow',
        `expected allow: ${safeCmd}`,
      )
    }

    // Safety baselines MUST still be caught (hard deny on root/home/device; human_approval on traversal/abs/mixed/sudo)
    assert.equal(
      evaluateActionPolicyDocumentSync({ toolName: 'Bash', command: 'rm -rf /' }, DEFAULT_ACTION_POLICY)
        .evaluation.tier,
      'deny',
    )
    assert.equal(
      evaluateActionPolicyDocumentSync({ toolName: 'Bash', command: 'rm -rf ~' }, DEFAULT_ACTION_POLICY)
        .evaluation.tier,
      'deny',
    )
    assert.equal(
      evaluateActionPolicyDocumentSync({ toolName: 'Bash', command: 'rm -rf $HOME' }, DEFAULT_ACTION_POLICY)
        .evaluation.tier,
      'deny',
    )
    for (const unsafeCmd of [
      'rm -rf ../dist',
      'rm -rf /dist',
      'rm -rf ~/dist',
      'rm -rf $HOME/dist',
      'sudo rm -rf dist',
      'rm -rf dist src',
      'rm -rf dist/*',
    ]) {
      assert.equal(isSafeBuildCleanRmSegment(unsafeCmd), false, `expected unsafe: ${unsafeCmd}`)
      assert.equal(
        classifyActionCategory({ toolName: 'Bash', command: unsafeCmd }),
        'destructive_shell',
        `expected destructive_shell: ${unsafeCmd}`,
      )
      assert.equal(
        evaluateActionPolicyDocumentSync({ toolName: 'Bash', command: unsafeCmd }, DEFAULT_ACTION_POLICY)
          .evaluation.tier,
        'human_approval',
        `expected human_approval: ${unsafeCmd}`,
      )
    }
  })

  it('exports CANONICAL_SESSION_ID_RE and isCanonicalSessionId rejecting traversal dot segments', () => {
    assert.equal(CANONICAL_SESSION_ID_RE.source, '^[A-Za-z0-9._:-]{1,128}$')
    assert.equal(isCanonicalSessionId('web_123'), true)
    assert.equal(isCanonicalSessionId('agent:main:webchat:dm:sess.123-abc_456'), true)
    assert.equal(isCanonicalSessionId('a'.repeat(128)), true)
    assert.equal(isCanonicalSessionId('a'.repeat(129)), false)
    assert.equal(isCanonicalSessionId(''), false)
    assert.equal(isCanonicalSessionId('.'), false)
    assert.equal(isCanonicalSessionId('..'), false)
    assert.equal(isCanonicalSessionId('foo..bar'), false)
    assert.equal(isCanonicalSessionId('../etc'), false)
    assert.equal(isCanonicalSessionId('a/b'), false)
    assert.equal(isCanonicalSessionId(123), false)
  })

  it('strictly rejects unknown keys, missing/null rules, bad tiers, and bad regexes', () => {
    assert.equal(
      validateActionPolicyDocument({
        version: 1,
        unknownTopKey: true,
        rules: [],
      }).ok,
      false,
    )
    assert.equal(validateActionPolicyDocument({ version: 1 }).ok, false)
    assert.equal(validateActionPolicyDocument({ version: 1, rules: null }).ok, false)
    assert.equal(
      validateActionPolicyDocument({
        version: 1,
        rules: [
          {
            id: 'r-unknown-match',
            tier: 'allow',
            match: { tool: 'Bash', unknownRestriction: 'foo' },
          },
        ],
      }).ok,
      false,
    )
    assert.equal(
      validateActionPolicyDocument({
        version: 1,
        rules: [{ id: 'r1', tier: 'yolo', match: { tool: 'Bash' } }],
      }).ok,
      false,
    )
    assert.equal(
      validateActionPolicyDocument({
        version: 1,
        rules: [{ id: 'r2', tier: 'deny', match: { commandPattern: '[unclosed(' } }],
      }).ok,
      false,
    )
  })
})

describe('pendingDecisions protocol id helpers', () => {
  it('round-trips composite ids including sourceIds containing colons', () => {
    const encoded = encodePendingDecisionId('turn_permission', 'ask-user:abc-123')
    assert.equal(encoded, 'turn_permission:ask-user:abc-123')
    assert.deepEqual(parsePendingDecisionId(encoded), {
      source: 'turn_permission',
      sourceId: 'ask-user:abc-123',
    })
  })

  it('rejects unknown sources and control chars', () => {
    assert.equal(parsePendingDecisionId('unknown:123'), null)
    assert.equal(parsePendingDecisionId('taskboard:'), null)
    assert.equal(parsePendingDecisionId('no-colon'), null)
    assert.throws(() => encodePendingDecisionId('taskboard', 'bad\nid'))
  })
})
