import assert from 'node:assert/strict'
import { describe, test } from 'node:test'

import {
  HYPERFRAMES_ENGINE_META,
  MOTION_TEMPLATE_KINDS,
  MotionSpecError,
  buildHyperframesCliArgs,
  buildHyperframesComposition,
  checkHyperframesEnvironment,
  validateMotionOverlaySpec,
} from '../motion/hyperframes.js'

describe('Apache-2.0 HyperFrames motion graphics module (OCV5-1606)', () => {
  test('exposes Apache-2.0 engine metadata with zero AGPL runtime coupling', () => {
    assert.deepEqual(HYPERFRAMES_ENGINE_META, {
      name: 'hyperframes',
      license: 'Apache-2.0',
      cliPackage: 'hyperframes',
    })
  })

  test('renders all 4 motion overlay templates with HyperFrames stage attributes, CJK font stack & GSAP timeline', () => {
    for (const template of MOTION_TEMPLATE_KINDS) {
      const built = buildHyperframesComposition({
        template,
        title: `从简 Clarvy · ${template}`,
        subtitle: '高精度音画同步与包装合成',
        accentText: 'NEW · 2026',
        metrics:
          template === 'data_card'
            ? [
                { label: '吞吐提升', value: '3.4x' },
                { label: '内存峰值', value: '-62%' },
              ]
            : undefined,
        durationSec: 4.5,
        width: 1920,
        height: 1080,
        fps: 30,
        theme: template === 'title_card' ? 'cinema' : template === 'callout_card' ? 'light' : 'dark',
        safeAreaPct: 8,
      })

      assert.equal(built.compositionId, `hf-${template.replace(/_/g, '-')}`)
      assert.match(built.html, new RegExp(`data-composition-id="${built.compositionId}"`))
      assert.match(built.html, /data-width="1920"/)
      assert.match(built.html, /data-height="1080"/)
      assert.match(built.html, /data-duration="4\.5"/)
      assert.match(built.html, /data-fps="30"/)
      assert.match(built.html, /Noto Sans CJK SC, PingFang SC, sans-serif/)
      assert.match(built.html, /window\.__timelines/)
      assert.match(built.html, /gsap\.min\.js/)

      if (template === 'data_card') {
        assert.match(built.html, /3\.4x/)
        assert.match(built.html, /-62%/)
        assert.match(built.html, /吞吐提升/)
      }

      const manifest = JSON.parse(built.manifestJson) as {
        $schema: string
        engine: typeof HYPERFRAMES_ENGINE_META
        entryFile: string
        composition: { id: string; template: string; width: number; height: number; fps: number }
      }
      assert.equal(manifest.engine.license, 'Apache-2.0')
      assert.equal(manifest.entryFile, 'index.html')
      assert.equal(manifest.composition.id, built.compositionId)
      assert.equal(manifest.composition.template, template)
      assert.equal(manifest.composition.width, 1920)
      assert.equal(manifest.composition.height, 1080)
      assert.equal(manifest.composition.fps, 30)
    }
  })

  test('strictly escapes HTML and script injection vectors across title, subtitle, accentText & metrics', () => {
    const xssPayload = `</script><img src=x onerror="alert('xss')">\`\${globalThis.pwn}\` & 'quote'`
    const built = buildHyperframesComposition({
      template: 'data_card',
      title: xssPayload,
      subtitle: '<svg onload=alert(1)>',
      accentText: '"><script>evil()</script>',
      metrics: [{ label: '<b>metric</b>', value: '100% </script>' }],
      durationSec: 3,
      width: 1080,
      height: 1920,
      fps: 25,
    })

    assert.equal(built.html.includes('<img src=x'), false)
    assert.equal(built.html.includes('<svg onload'), false)
    assert.equal(built.html.includes('<script>evil()'), false)
    assert.equal(built.html.includes('<b>metric</b>'), false)
    // Only the single closing </script> for CDN GSAP and the single closing </script> for the timeline block exist.
    const closingScripts = built.html.match(/<\/script>/gi) ?? []
    assert.equal(closingScripts.length, 2)
    assert.match(built.html, /&lt;\/script&gt;&lt;img src=x onerror=&quot;alert\(&#39;xss&#39;\)&quot;&gt;/)
  })

  test('motion templates and renderer accept the same 50/60 fps canvases as compose', () => {
    for (const fps of [50, 60] as const) {
      for (const [width, height] of [[2160, 3840], [1080, 1350], [900, 1200], [800, 600], [2520, 1080]] as const) {
        const valid = validateMotionOverlaySpec({ template: 'title_card', title: 'Test', durationSec: 4, width, height, fps })
        assert.equal(valid.fps, fps)
      }
      assert.ok(buildHyperframesCliArgs('render', { fps }).includes(String(fps)))
    }
  })

  test('validateMotionOverlaySpec rejects out-of-range duration, fps, resolution, safeAreaPct, and empty titles', () => {
    const base = {
      template: 'title_card' as const,
      title: 'Valid Title',
      durationSec: 4,
      width: 1920,
      height: 1080,
      fps: 30,
    }
    const valid = validateMotionOverlaySpec({ ...base, width: 1080, height: 1080, fps: 24 })
    assert.equal(valid.theme, 'dark')
    assert.equal(valid.safeAreaPct, 8)

    assert.throws(() => validateMotionOverlaySpec({ ...base, title: '   ' }), MotionSpecError)
    assert.throws(() => validateMotionOverlaySpec({ ...base, durationSec: 0.2 }), MotionSpecError)
    assert.throws(() => validateMotionOverlaySpec({ ...base, durationSec: 35 }), MotionSpecError)
    assert.throws(() => validateMotionOverlaySpec({ ...base, fps: 48 }), MotionSpecError)
    assert.doesNotThrow(() => validateMotionOverlaySpec({ ...base, width: 64, height: 64 }))
    for (const [width, height] of [[2, 2], [32, 18]] as const) {
      assert.throws(() => validateMotionOverlaySpec({ ...base, width, height }), MotionSpecError)
    }
    assert.throws(() => validateMotionOverlaySpec({ ...base, width: 801, height: 600 }), MotionSpecError)
    assert.throws(() => validateMotionOverlaySpec({ ...base, safeAreaPct: 30 }), MotionSpecError)
    assert.throws(
      () => validateMotionOverlaySpec({ ...base, template: 'unknown' as 'title_card' }),
      MotionSpecError,
    )
    assert.throws(
      () => validateMotionOverlaySpec({ ...base, metrics: [{ label: '', value: '10' }] }),
      MotionSpecError,
    )
  })

  test('buildHyperframesCliArgs constructs pure argv arrays and blocks path traversal & flag injection', () => {
    assert.deepEqual(
      buildHyperframesCliArgs('render', {
        projectDir: 'motion/card-1',
        entryFile: 'compositions/intro.html',
        quality: 'delivery',
        output: 'renders/out.mp4',
        fps: 30,
      }),
      [
        'hyperframes',
        'render',
        'motion/card-1',
        '--composition',
        'compositions/intro.html',
        '--quality',
        'delivery',
        '--fps',
        '30',
        '--output',
        'renders/out.mp4',
      ],
    )

    assert.deepEqual(
      buildHyperframesCliArgs('check', {
        projectDir: 'motion/card-1',
        snapshots: true,
        strict: true,
        json: true,
        useNpx: true,
      }),
      ['npx', '--yes', 'hyperframes', 'check', 'motion/card-1', '--snapshots', '--strict', '--json'],
    )

    assert.deepEqual(buildHyperframesCliArgs('lint', { projectDir: 'motion/card-1' }), [
      'hyperframes',
      'lint',
      'motion/card-1',
    ])
    assert.deepEqual(buildHyperframesCliArgs('init', { projectDir: 'new-card' }), [
      'hyperframes',
      'init',
      'new-card',
    ])

    // Path traversal & option injection guards
    assert.throws(
      () => buildHyperframesCliArgs('render', { projectDir: '../escape' }),
      MotionSpecError,
    )
    assert.throws(
      () => buildHyperframesCliArgs('render', { output: 'renders/../../etc/passwd' }),
      MotionSpecError,
    )
    assert.throws(
      () => buildHyperframesCliArgs('render', { entryFile: '..\\secret.html' }),
      MotionSpecError,
    )
    assert.throws(
      () => buildHyperframesCliArgs('render', { output: '--malicious-flag' }),
      MotionSpecError,
    )
    assert.throws(
      () => buildHyperframesCliArgs('render', { output: 'bad\nline.mp4' }),
      MotionSpecError,
    )
  })

  test('checkHyperframesEnvironment never throws and reports structured readiness & missing dependencies', async () => {
    // 1. Simulated missing environment
    const missingEnv = await checkHyperframesEnvironment({
      nodeVersion: async () => 'v22.10.0',
      isExecutable: async () => false,
      whichCommand: async () => null,
    })
    assert.equal(missingEnv.ready, false)
    assert.equal(missingEnv.nodeVersion, 'v22.10.0')
    assert.equal(missingEnv.chromePath, null)
    assert.equal(missingEnv.ffmpegPath, null)
    assert.deepEqual(missingEnv.missing, ['chrome', 'ffmpeg', 'hyperframes'])
    assert.match(missingEnv.guidance, /chrome/i)

    // 2. Simulated ready environment
    const readyEnv = await checkHyperframesEnvironment({
      nodeVersion: async () => 'v22.10.0',
      isExecutable: async (p) => p === '/usr/bin/chromium' || p === '/usr/bin/ffmpeg' || p === '/usr/bin/npx',
      whichCommand: async () => null,
    })
    assert.equal(readyEnv.ready, true)
    assert.deepEqual(readyEnv.missing, [])
    assert.equal(readyEnv.chromePath, '/usr/bin/chromium')
    assert.equal(readyEnv.ffmpegPath, '/usr/bin/ffmpeg')
    assert.ok(readyEnv.guidance.length > 0)

    // 3. Live host probe structure verification (non-throwing)
    const live = await checkHyperframesEnvironment()
    assert.equal(typeof live.ready, 'boolean')
    assert.ok(Array.isArray(live.missing))
    assert.equal(typeof live.guidance, 'string')
    assert.ok(live.nodeVersion === null || typeof live.nodeVersion === 'string')
    assert.ok(live.chromePath === null || typeof live.chromePath === 'string')
    assert.ok(live.ffmpegPath === null || typeof live.ffmpegPath === 'string')
  })
})
