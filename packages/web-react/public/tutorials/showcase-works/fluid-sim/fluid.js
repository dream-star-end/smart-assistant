/*
MIT License

Copyright (c) 2017 Pavel Dobryakov

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.

Upstream: https://github.com/PavelDoGreat/WebGL-Fluid-Simulation
Locked Commit: a2d292931f19d9b3b9f564e23e6c32729d2121c3
Customized for Clarvy (从简) Homepage Showcase: zero-dependency Chinese glass HUD,
curated luminous palettes, choreographed opening burst, opaque-sandbox & WebGL fallback safety.
*/

'use strict';

(function () {
  const canvas = document.getElementById('fluid-canvas');
  const fallbackEl = document.getElementById('webgl-fallback');

  const PALETTES = {
    cyber: {
      id: 'cyber',
      name: '赛博霓虹',
      accent: '#00f0ff',
      accentSoft: 'rgba(0, 240, 255, 0.28)',
      stops: [
        [0.02, 0.94, 1.00], // electric cyan
        [1.00, 0.12, 0.65], // neon magenta
        [0.54, 0.20, 1.00], // ultraviolet
        [0.00, 1.00, 0.68], // laser mint
        [1.00, 0.30, 0.44], // hot coral
        [0.14, 0.56, 1.00], // cobalt glow
      ],
    },
    aurora: {
      id: 'aurora',
      name: '极光翠蓝',
      accent: '#00ffa3',
      accentSoft: 'rgba(0, 255, 163, 0.28)',
      stops: [
        [0.00, 1.00, 0.64], // aurora emerald
        [0.00, 0.84, 1.00], // glacial cyan
        [0.16, 0.42, 1.00], // deep sapphire
        [0.42, 1.00, 0.72], // mint shimmer
        [0.05, 0.92, 0.88], // arctic teal
        [0.34, 0.26, 0.98], // polar indigo
      ],
    },
    magma: {
      id: 'magma',
      name: '熔岩琥珀',
      accent: '#ff9e1b',
      accentSoft: 'rgba(255, 158, 27, 0.28)',
      stops: [
        [1.00, 0.74, 0.05], // molten gold
        [1.00, 0.46, 0.02], // blazing amber
        [1.00, 0.16, 0.24], // volcanic crimson
        [1.00, 0.62, 0.26], // incandescent peach
        [0.88, 0.04, 0.34], // deep ruby
        [1.00, 0.86, 0.24], // solar flare
      ],
    },
    glacier: {
      id: 'glacier',
      name: '冰川紫雾',
      accent: '#a855f7',
      accentSoft: 'rgba(168, 85, 247, 0.28)',
      stops: [
        [0.66, 0.33, 0.97], // amethyst violet
        [0.39, 0.40, 0.95], // iris indigo
        [0.22, 0.74, 0.97], // ice-blue glow
        [0.91, 0.47, 0.98], // orchid lavender
        [0.50, 0.56, 0.98], // periwinkle
        [0.18, 0.88, 0.94], // frost cyan
      ],
    },
  };

  const DEFAULT_TUNING = {
    CURL: 36,
    BLOOM_INTENSITY: 0.78,
    SUNRAYS_WEIGHT: 0.90,
    DENSITY_DISSIPATION: 0.85,
  };

  const isCompactViewport = () => window.innerWidth <= 680 || /Mobi|Android/i.test(navigator.userAgent);

  const config = {
    SIM_RESOLUTION: 128,
    DYE_RESOLUTION: isCompactViewport() ? 512 : 1024,
    CAPTURE_RESOLUTION: 1080,
    DENSITY_DISSIPATION: DEFAULT_TUNING.DENSITY_DISSIPATION,
    VELOCITY_DISSIPATION: 0.22,
    PRESSURE: 0.8,
    PRESSURE_ITERATIONS: 20,
    CURL: DEFAULT_TUNING.CURL,
    SPLAT_RADIUS: 0.24,
    SPLAT_FORCE: 6200,
    SHADING: true,
    COLORFUL: true,
    COLOR_UPDATE_SPEED: 8,
    PAUSED: false,
    BACK_COLOR: { r: 2, g: 4, b: 10 },
    TRANSPARENT: false,
    BLOOM: true,
    BLOOM_ITERATIONS: 8,
    BLOOM_RESOLUTION: 256,
    BLOOM_INTENSITY: DEFAULT_TUNING.BLOOM_INTENSITY,
    BLOOM_THRESHOLD: 0.58,
    BLOOM_SOFT_KNEE: 0.68,
    SUNRAYS: true,
    SUNRAYS_RESOLUTION: 196,
    SUNRAYS_WEIGHT: DEFAULT_TUNING.SUNRAYS_WEIGHT,
  };

  let activePaletteId = 'cyber';
  let paletteColorCursor = 0;
  let renderedFrames = 0;

  function PointerState() {
    this.id = -1;
    this.texcoordX = 0;
    this.texcoordY = 0;
    this.prevTexcoordX = 0;
    this.prevTexcoordY = 0;
    this.deltaX = 0;
    this.deltaY = 0;
    this.down = false;
    this.hover = false;
    this.moved = false;
    this.color = pickPaletteColor(0.24);
  }

  const pointers = [new PointerState()];
  const splatStack = [];

  function scaleByPixelRatio(input) {
    const pixelRatio = Math.min(window.devicePixelRatio || 1, 2);
    return Math.max(1, Math.floor(input * pixelRatio));
  }

  function resizeCanvas() {
    const width = scaleByPixelRatio(canvas.clientWidth || window.innerWidth || 1024);
    const height = scaleByPixelRatio(canvas.clientHeight || window.innerHeight || 768);
    if (canvas.width !== width || canvas.height !== height) {
      canvas.width = width;
      canvas.height = height;
      return true;
    }
    return false;
  }

  resizeCanvas();

  function supportRenderTextureFormat(gl, internalFormat, format, type) {
    const texture = gl.createTexture();
    gl.bindTexture(gl.TEXTURE_2D, texture);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    try {
      gl.texImage2D(gl.TEXTURE_2D, 0, internalFormat, 4, 4, 0, format, type, null);
    } catch (_e) {
      gl.deleteTexture(texture);
      return false;
    }

    const fbo = gl.createFramebuffer();
    gl.bindFramebuffer(gl.FRAMEBUFFER, fbo);
    gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, texture, 0);

    const status = gl.checkFramebufferStatus(gl.FRAMEBUFFER);
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    gl.deleteFramebuffer(fbo);
    gl.deleteTexture(texture);
    return status === gl.FRAMEBUFFER_COMPLETE;
  }

  function getSupportedFormat(gl, internalFormat, format, type, isWebGL2) {
    if (!supportRenderTextureFormat(gl, internalFormat, format, type)) {
      if (isWebGL2) {
        switch (internalFormat) {
          case gl.R16F:
            return getSupportedFormat(gl, gl.RG16F, gl.RG, type, true);
          case gl.RG16F:
            return getSupportedFormat(gl, gl.RGBA16F, gl.RGBA, type, true);
          case gl.R32F:
            return getSupportedFormat(gl, gl.RG32F, gl.RG, type, true);
          case gl.RG32F:
            return getSupportedFormat(gl, gl.RGBA32F, gl.RGBA, type, true);
          default:
            return null;
        }
      }
      return null;
    }
    return { internalFormat, format };
  }

  function getWebGLContext(targetCanvas) {
    const params = {
      alpha: true,
      depth: false,
      stencil: false,
      antialias: false,
      preserveDrawingBuffer: true,
    };

    let gl = null;
    let isWebGL2 = false;
    try {
      gl = targetCanvas.getContext('webgl2', params);
      isWebGL2 = !!gl;
      if (!isWebGL2) {
        gl = targetCanvas.getContext('webgl', params) || targetCanvas.getContext('experimental-webgl', params);
      }
    } catch (_e) {
      gl = null;
    }

    if (!gl) {
      return { gl: null, ext: null, version: 0 };
    }

    let halfFloat = null;
    let supportLinearFiltering = false;
    let texType = gl.UNSIGNED_BYTE;
    let formatRGBA = null;
    let formatRG = null;
    let formatR = null;

    if (isWebGL2) {
      gl.getExtension('EXT_color_buffer_float');
      gl.getExtension('EXT_color_buffer_half_float');
      supportLinearFiltering = !!(
        gl.getExtension('OES_texture_float_linear') ||
        gl.getExtension('OES_texture_half_float_linear')
      );
      texType = gl.HALF_FLOAT;
      formatRGBA = getSupportedFormat(gl, gl.RGBA16F, gl.RGBA, texType, true);
      formatRG = getSupportedFormat(gl, gl.RG16F, gl.RG, texType, true);
      formatR = getSupportedFormat(gl, gl.R16F, gl.RED, texType, true);

      if (!formatRGBA) {
        texType = gl.FLOAT;
        formatRGBA = getSupportedFormat(gl, gl.RGBA32F, gl.RGBA, texType, true);
        formatRG = getSupportedFormat(gl, gl.RG32F, gl.RG, texType, true);
        formatR = getSupportedFormat(gl, gl.R32F, gl.RED, texType, true);
      }
    } else {
      halfFloat = gl.getExtension('OES_texture_half_float');
      supportLinearFiltering = !!gl.getExtension('OES_texture_half_float_linear');
      if (halfFloat) {
        texType = halfFloat.HALF_FLOAT_OES;
        formatRGBA = getSupportedFormat(gl, gl.RGBA, gl.RGBA, texType, false);
        formatRG = formatRGBA;
        formatR = formatRGBA;
      }
    }

    // Universal fallback to UNSIGNED_BYTE if float/half-float FBOs are unsupported
    if (!formatRGBA) {
      texType = gl.UNSIGNED_BYTE;
      formatRGBA = { internalFormat: gl.RGBA, format: gl.RGBA };
      formatRG = formatRGBA;
      formatR = formatRGBA;
      supportLinearFiltering = true;
    }

    gl.clearColor(0.0, 0.0, 0.0, 1.0);

    return {
      gl,
      version: isWebGL2 ? 2 : 1,
      ext: {
        formatRGBA,
        formatRG: formatRG || formatRGBA,
        formatR: formatR || formatRGBA,
        halfFloatTexType: texType,
        supportLinearFiltering,
      },
    };
  }

  function applyAccentVars(palette) {
    const root = document.documentElement;
    root.style.setProperty('--accent', palette.accent);
    root.style.setProperty('--accent-soft', palette.accentSoft);
  }

  function pickPaletteColor(scale, explicitIndex) {
    const palette = PALETTES[activePaletteId] || PALETTES.cyber;
    const stops = palette.stops;
    const idx = typeof explicitIndex === 'number'
      ? Math.abs(explicitIndex) % stops.length
      : (paletteColorCursor++) % stops.length;
    const base = stops[idx];
    // Subtle organic variation so plumes look rich and painterly
    const jitter = () => (Math.random() - 0.5) * 0.08;
    const r = Math.min(1, Math.max(0.01, base[0] + jitter())) * scale;
    const g = Math.min(1, Math.max(0.01, base[1] + jitter())) * scale;
    const b = Math.min(1, Math.max(0.01, base[2] + jitter())) * scale;
    return { r, g, b };
  }

  function generateColor() {
    return pickPaletteColor(0.24);
  }

  function normalizeColor(input) {
    return {
      r: input.r / 255,
      g: input.g / 255,
      b: input.b / 255,
    };
  }

  function wrap(value, min, max) {
    const range = max - min;
    if (range === 0) return min;
    return ((value - min) % range) + min;
  }

  function hashCode(s) {
    if (s.length === 0) return 0;
    let hash = 0;
    for (let i = 0; i < s.length; i++) {
      hash = (hash << 5) - hash + s.charCodeAt(i);
      hash |= 0;
    }
    return hash;
  }

  const ctxResult = getWebGLContext(canvas);
  const gl = ctxResult.gl;
  const ext = ctxResult.ext;
  const webglVersion = ctxResult.version;

  applyAccentVars(PALETTES[activePaletteId]);

  if (!gl || !ext) {
    if (fallbackEl) fallbackEl.classList.add('visible');
    window.__fluidShowcase = {
      getState: () => ({
        palette: activePaletteId,
        paletteName: PALETTES[activePaletteId].name,
        paused: config.PAUSED,
        renderedFrames: 0,
        width: canvas.width,
        height: canvas.height,
        webglVersion: 0,
        linearFiltering: false,
        config: {
          CURL: config.CURL,
          BLOOM: config.BLOOM,
          BLOOM_INTENSITY: config.BLOOM_INTENSITY,
          SUNRAYS: config.SUNRAYS,
          SUNRAYS_WEIGHT: config.SUNRAYS_WEIGHT,
          DENSITY_DISSIPATION: config.DENSITY_DISSIPATION,
        },
      }),
      splat: () => false,
      setPalette: (id) => (PALETTES[id] ? (activePaletteId = id) : activePaletteId),
      togglePause: () => config.PAUSED,
      get renderedFrames() {
        return 0;
      },
    };
    return;
  }

  if (!ext.supportLinearFiltering) {
    config.DYE_RESOLUTION = 512;
  }

  function addKeywords(source, keywords) {
    if (!keywords || keywords.length === 0) return source;
    let keywordsString = '';
    for (let i = 0; i < keywords.length; i++) {
      keywordsString += '#define ' + keywords[i] + '\n';
    }
    return keywordsString + source;
  }

  function compileShader(type, source, keywords) {
    const fullSource = addKeywords(source, keywords);
    const shader = gl.createShader(type);
    gl.shaderSource(shader, fullSource);
    gl.compileShader(shader);
    if (!gl.getShaderParameter(shader, gl.COMPILE_STATUS)) {
      console.error('Shader compile error:', gl.getShaderInfoLog(shader));
    }
    return shader;
  }

  function createProgram(vertexShader, fragmentShader) {
    const program = gl.createProgram();
    gl.attachShader(program, vertexShader);
    gl.attachShader(program, fragmentShader);
    gl.linkProgram(program);
    if (!gl.getProgramParameter(program, gl.LINK_STATUS)) {
      console.error('Program link error:', gl.getProgramInfoLog(program));
    }
    return program;
  }

  function getUniforms(program) {
    const uniforms = {};
    const uniformCount = gl.getProgramParameter(program, gl.ACTIVE_UNIFORMS);
    for (let i = 0; i < uniformCount; i++) {
      const uniformName = gl.getActiveUniform(program, i).name;
      uniforms[uniformName] = gl.getUniformLocation(program, uniformName);
    }
    return uniforms;
  }

  class Material {
    constructor(vertexShader, fragmentShaderSource) {
      this.vertexShader = vertexShader;
      this.fragmentShaderSource = fragmentShaderSource;
      this.programs = {};
      this.activeProgram = null;
      this.uniforms = {};
    }

    setKeywords(keywords) {
      let hash = 0;
      for (let i = 0; i < keywords.length; i++) {
        hash += hashCode(keywords[i]);
      }

      let program = this.programs[hash];
      if (program == null) {
        const fragmentShader = compileShader(gl.FRAGMENT_SHADER, this.fragmentShaderSource, keywords);
        program = createProgram(this.vertexShader, fragmentShader);
        this.programs[hash] = program;
      }

      if (program === this.activeProgram) return;

      this.uniforms = getUniforms(program);
      this.activeProgram = program;
    }

    bind() {
      gl.useProgram(this.activeProgram);
    }
  }

  class Program {
    constructor(vertexShader, fragmentShader) {
      this.program = createProgram(vertexShader, fragmentShader);
      this.uniforms = getUniforms(this.program);
    }

    bind() {
      gl.useProgram(this.program);
    }
  }

  // ==================== Shaders (PavelDoGreat Navier-Stokes GPU Solver) ====================

  const baseVertexShader = compileShader(gl.VERTEX_SHADER, `
    precision highp float;

    attribute vec2 aPosition;
    varying vec2 vUv;
    varying vec2 vL;
    varying vec2 vR;
    varying vec2 vT;
    varying vec2 vB;
    uniform vec2 texelSize;

    void main () {
      vUv = aPosition * 0.5 + 0.5;
      vL = vUv - vec2(texelSize.x, 0.0);
      vR = vUv + vec2(texelSize.x, 0.0);
      vT = vUv + vec2(0.0, texelSize.y);
      vB = vUv - vec2(0.0, texelSize.y);
      gl_Position = vec4(aPosition, 0.0, 1.0);
    }
  `);

  const blurVertexShader = compileShader(gl.VERTEX_SHADER, `
    precision highp float;

    attribute vec2 aPosition;
    varying vec2 vUv;
    varying vec2 vL;
    varying vec2 vR;
    uniform vec2 texelSize;

    void main () {
      vUv = aPosition * 0.5 + 0.5;
      float offset = 1.33333333;
      vL = vUv - texelSize * offset;
      vR = vUv + texelSize * offset;
      gl_Position = vec4(aPosition, 0.0, 1.0);
    }
  `);

  const blurShader = compileShader(gl.FRAGMENT_SHADER, `
    precision mediump float;
    precision mediump sampler2D;

    varying vec2 vUv;
    varying vec2 vL;
    varying vec2 vR;
    uniform sampler2D uTexture;

    void main () {
      vec4 sum = texture2D(uTexture, vUv) * 0.29411764;
      sum += texture2D(uTexture, vL) * 0.35294117;
      sum += texture2D(uTexture, vR) * 0.35294117;
      gl_FragColor = sum;
    }
  `);

  const copyShader = compileShader(gl.FRAGMENT_SHADER, `
    precision mediump float;
    precision mediump sampler2D;

    varying highp vec2 vUv;
    uniform sampler2D uTexture;

    void main () {
      gl_FragColor = texture2D(uTexture, vUv);
    }
  `);

  const clearShader = compileShader(gl.FRAGMENT_SHADER, `
    precision mediump float;
    precision mediump sampler2D;

    varying highp vec2 vUv;
    uniform sampler2D uTexture;
    uniform float value;

    void main () {
      gl_FragColor = value * texture2D(uTexture, vUv);
    }
  `);

  const colorShader = compileShader(gl.FRAGMENT_SHADER, `
    precision mediump float;

    uniform vec4 color;

    void main () {
      gl_FragColor = color;
    }
  `);

  const displayShaderSource = `
    precision highp float;
    precision highp sampler2D;

    varying vec2 vUv;
    varying vec2 vL;
    varying vec2 vR;
    varying vec2 vT;
    varying vec2 vB;
    uniform sampler2D uTexture;
    uniform sampler2D uBloom;
    uniform sampler2D uSunrays;
    uniform sampler2D uDithering;
    uniform vec2 ditherScale;
    uniform vec2 texelSize;

    vec3 linearToGamma (vec3 color) {
      color = max(color, vec3(0.0));
      return max(1.055 * pow(color, vec3(0.416666667)) - 0.055, vec3(0.0));
    }

    void main () {
      vec3 c = texture2D(uTexture, vUv).rgb;

    #ifdef SHADING
      vec3 lc = texture2D(uTexture, vL).rgb;
      vec3 rc = texture2D(uTexture, vR).rgb;
      vec3 tc = texture2D(uTexture, vT).rgb;
      vec3 bc = texture2D(uTexture, vB).rgb;

      float dx = length(rc) - length(lc);
      float dy = length(tc) - length(bc);

      vec3 n = normalize(vec3(dx, dy, length(texelSize)));
      vec3 l = vec3(0.0, 0.0, 1.0);

      float diffuse = clamp(dot(n, l) + 0.7, 0.7, 1.0);
      c *= diffuse;
    #endif

    #ifdef BLOOM
      vec3 bloom = texture2D(uBloom, vUv).rgb;
    #endif

    #ifdef SUNRAYS
      float sunrays = texture2D(uSunrays, vUv).r;
      c *= sunrays;
    #ifdef BLOOM
      bloom *= sunrays;
    #endif
    #endif

    #ifdef BLOOM
      float noise = texture2D(uDithering, vUv * ditherScale).r;
      noise = noise * 2.0 - 1.0;
      bloom += noise / 255.0;
      bloom = linearToGamma(bloom);
      c += bloom;
    #endif

      float a = max(c.r, max(c.g, c.b));
      gl_FragColor = vec4(c, a);
    }
  `;

  const bloomPrefilterShader = compileShader(gl.FRAGMENT_SHADER, `
    precision mediump float;
    precision mediump sampler2D;

    varying vec2 vUv;
    uniform sampler2D uTexture;
    uniform vec3 curve;
    uniform float threshold;

    void main () {
      vec3 c = texture2D(uTexture, vUv).rgb;
      float br = max(c.r, max(c.g, c.b));
      float rq = clamp(br - curve.x, 0.0, curve.y);
      rq = curve.z * rq * rq;
      c *= max(rq, br - threshold) / max(br, 0.0001);
      gl_FragColor = vec4(c, 0.0);
    }
  `);

  const bloomBlurShader = compileShader(gl.FRAGMENT_SHADER, `
    precision mediump float;
    precision mediump sampler2D;

    varying vec2 vL;
    varying vec2 vR;
    varying vec2 vT;
    varying vec2 vB;
    uniform sampler2D uTexture;

    void main () {
      vec4 sum = vec4(0.0);
      sum += texture2D(uTexture, vL);
      sum += texture2D(uTexture, vR);
      sum += texture2D(uTexture, vT);
      sum += texture2D(uTexture, vB);
      sum *= 0.25;
      gl_FragColor = sum;
    }
  `);

  const bloomFinalShader = compileShader(gl.FRAGMENT_SHADER, `
    precision mediump float;
    precision mediump sampler2D;

    varying vec2 vL;
    varying vec2 vR;
    varying vec2 vT;
    varying vec2 vB;
    uniform sampler2D uTexture;
    uniform float intensity;

    void main () {
      vec4 sum = vec4(0.0);
      sum += texture2D(uTexture, vL);
      sum += texture2D(uTexture, vR);
      sum += texture2D(uTexture, vT);
      sum += texture2D(uTexture, vB);
      sum *= 0.25;
      gl_FragColor = sum * intensity;
    }
  `);

  const sunraysMaskShader = compileShader(gl.FRAGMENT_SHADER, `
    precision highp float;
    precision highp sampler2D;

    varying vec2 vUv;
    uniform sampler2D uTexture;

    void main () {
      vec4 c = texture2D(uTexture, vUv);
      float br = max(c.r, max(c.g, c.b));
      c.a = 1.0 - min(max(br * 20.0, 0.0), 0.8);
      gl_FragColor = c;
    }
  `);

  const sunraysShader = compileShader(gl.FRAGMENT_SHADER, `
    precision highp float;
    precision highp sampler2D;

    varying vec2 vUv;
    uniform sampler2D uTexture;
    uniform float weight;

    #define ITERATIONS 16

    void main () {
      float Density = 0.3;
      float Decay = 0.95;
      float Exposure = 0.7;

      vec2 coord = vUv;
      vec2 dir = vUv - 0.5;

      dir *= 1.0 / float(ITERATIONS) * Density;
      float illuminationDecay = 1.0;

      float color = texture2D(uTexture, vUv).a;

      for (int i = 0; i < ITERATIONS; i++) {
        coord -= dir;
        float col = texture2D(uTexture, coord).a;
        color += col * illuminationDecay * weight;
        illuminationDecay *= Decay;
      }

      gl_FragColor = vec4(color * Exposure, 0.0, 0.0, 1.0);
    }
  `);

  const splatShader = compileShader(gl.FRAGMENT_SHADER, `
    precision highp float;
    precision highp sampler2D;

    varying vec2 vUv;
    uniform sampler2D uTarget;
    uniform float aspectRatio;
    uniform vec3 color;
    uniform vec2 point;
    uniform float radius;

    void main () {
      vec2 p = vUv - point.xy;
      p.x *= aspectRatio;
      vec3 splat = exp(-dot(p, p) / radius) * color;
      vec3 base = texture2D(uTarget, vUv).xyz;
      gl_FragColor = vec4(base + splat, 1.0);
    }
  `);

  const advectionShader = compileShader(gl.FRAGMENT_SHADER, `
    precision highp float;
    precision highp sampler2D;

    varying vec2 vUv;
    uniform sampler2D uVelocity;
    uniform sampler2D uSource;
    uniform vec2 texelSize;
    uniform vec2 dyeTexelSize;
    uniform float dt;
    uniform float dissipation;

    vec4 bilerp (sampler2D sam, vec2 uv, vec2 tsize) {
      vec2 st = uv / tsize - 0.5;

      vec2 iuv = floor(st);
      vec2 fuv = fract(st);

      vec4 a = texture2D(sam, (iuv + vec2(0.5, 0.5)) * tsize);
      vec4 b = texture2D(sam, (iuv + vec2(1.5, 0.5)) * tsize);
      vec4 c = texture2D(sam, (iuv + vec2(0.5, 1.5)) * tsize);
      vec4 d = texture2D(sam, (iuv + vec2(1.5, 1.5)) * tsize);

      return mix(mix(a, b, fuv.x), mix(c, d, fuv.x), fuv.y);
    }

    void main () {
    #ifdef MANUAL_FILTERING
      vec2 coord = vUv - dt * bilerp(uVelocity, vUv, texelSize).xy * texelSize;
      vec4 result = bilerp(uSource, coord, dyeTexelSize);
    #else
      vec2 coord = vUv - dt * texture2D(uVelocity, vUv).xy * texelSize;
      vec4 result = texture2D(uSource, coord);
    #endif
      float decay = 1.0 + dissipation * dt;
      gl_FragColor = result / decay;
    }
  `, ext.supportLinearFiltering ? null : ['MANUAL_FILTERING']);

  const divergenceShader = compileShader(gl.FRAGMENT_SHADER, `
    precision mediump float;
    precision mediump sampler2D;

    varying highp vec2 vUv;
    varying highp vec2 vL;
    varying highp vec2 vR;
    varying highp vec2 vT;
    varying highp vec2 vB;
    uniform sampler2D uVelocity;

    void main () {
      float L = texture2D(uVelocity, vL).x;
      float R = texture2D(uVelocity, vR).x;
      float T = texture2D(uVelocity, vT).y;
      float B = texture2D(uVelocity, vB).y;

      vec2 C = texture2D(uVelocity, vUv).xy;
      if (vL.x < 0.0) { L = -C.x; }
      if (vR.x > 1.0) { R = -C.x; }
      if (vT.y > 1.0) { T = -C.y; }
      if (vB.y < 0.0) { B = -C.y; }

      float div = 0.5 * (R - L + T - B);
      gl_FragColor = vec4(div, 0.0, 0.0, 1.0);
    }
  `);

  const curlShader = compileShader(gl.FRAGMENT_SHADER, `
    precision mediump float;
    precision mediump sampler2D;

    varying highp vec2 vUv;
    varying highp vec2 vL;
    varying highp vec2 vR;
    varying highp vec2 vT;
    varying highp vec2 vB;
    uniform sampler2D uVelocity;

    void main () {
      float L = texture2D(uVelocity, vL).y;
      float R = texture2D(uVelocity, vR).y;
      float T = texture2D(uVelocity, vT).x;
      float B = texture2D(uVelocity, vB).x;
      float vorticity = R - L - T + B;
      gl_FragColor = vec4(0.5 * vorticity, 0.0, 0.0, 1.0);
    }
  `);

  const vorticityShader = compileShader(gl.FRAGMENT_SHADER, `
    precision highp float;
    precision highp sampler2D;

    varying vec2 vUv;
    varying vec2 vL;
    varying vec2 vR;
    varying vec2 vT;
    varying vec2 vB;
    uniform sampler2D uVelocity;
    uniform sampler2D uCurl;
    uniform float curl;
    uniform float dt;

    void main () {
      float L = texture2D(uCurl, vL).x;
      float R = texture2D(uCurl, vR).x;
      float T = texture2D(uCurl, vT).x;
      float B = texture2D(uCurl, vB).x;
      float C = texture2D(uCurl, vUv).x;

      vec2 force = 0.5 * vec2(abs(T) - abs(B), abs(R) - abs(L));
      force /= length(force) + 0.0001;
      force *= curl * C;
      force.y *= -1.0;

      vec2 velocity = texture2D(uVelocity, vUv).xy;
      velocity += force * dt;
      velocity = min(max(velocity, -1000.0), 1000.0);
      gl_FragColor = vec4(velocity, 0.0, 1.0);
    }
  `);

  const pressureShader = compileShader(gl.FRAGMENT_SHADER, `
    precision mediump float;
    precision mediump sampler2D;

    varying highp vec2 vUv;
    varying highp vec2 vL;
    varying highp vec2 vR;
    varying highp vec2 vT;
    varying highp vec2 vB;
    uniform sampler2D uPressure;
    uniform sampler2D uDivergence;

    void main () {
      float L = texture2D(uPressure, vL).x;
      float R = texture2D(uPressure, vR).x;
      float T = texture2D(uPressure, vT).x;
      float B = texture2D(uPressure, vB).x;
      float divergence = texture2D(uDivergence, vUv).x;
      float pressure = (L + R + B + T - divergence) * 0.25;
      gl_FragColor = vec4(pressure, 0.0, 0.0, 1.0);
    }
  `);

  const gradientSubtractShader = compileShader(gl.FRAGMENT_SHADER, `
    precision mediump float;
    precision mediump sampler2D;

    varying highp vec2 vUv;
    varying highp vec2 vL;
    varying highp vec2 vR;
    varying highp vec2 vT;
    varying highp vec2 vB;
    uniform sampler2D uPressure;
    uniform sampler2D uVelocity;

    void main () {
      float L = texture2D(uPressure, vL).x;
      float R = texture2D(uPressure, vR).x;
      float T = texture2D(uPressure, vT).x;
      float B = texture2D(uPressure, vB).x;
      vec2 velocity = texture2D(uVelocity, vUv).xy;
      velocity.xy -= vec2(R - L, T - B);
      gl_FragColor = vec4(velocity, 0.0, 1.0);
    }
  `);

  // ==================== Fullscreen Quad & Programs ====================

  const blit = (() => {
    gl.bindBuffer(gl.ARRAY_BUFFER, gl.createBuffer());
    gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, -1, 1, 1, 1, 1, -1]), gl.STATIC_DRAW);
    gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, gl.createBuffer());
    gl.bufferData(gl.ELEMENT_ARRAY_BUFFER, new Uint16Array([0, 1, 2, 0, 2, 3]), gl.STATIC_DRAW);
    gl.vertexAttribPointer(0, 2, gl.FLOAT, false, 0, 0);
    gl.enableVertexAttribArray(0);

    return (target, clear = false) => {
      if (target == null) {
        gl.viewport(0, 0, gl.drawingBufferWidth, gl.drawingBufferHeight);
        gl.bindFramebuffer(gl.FRAMEBUFFER, null);
      } else {
        gl.viewport(0, 0, target.width, target.height);
        gl.bindFramebuffer(gl.FRAMEBUFFER, target.fbo);
      }
      if (clear) {
        gl.clearColor(0.0, 0.0, 0.0, 1.0);
        gl.clear(gl.COLOR_BUFFER_BIT);
      }
      gl.drawElements(gl.TRIANGLES, 6, gl.UNSIGNED_SHORT, 0);
    };
  })();

  const blurProgram = new Program(blurVertexShader, blurShader);
  const copyProgram = new Program(baseVertexShader, copyShader);
  const clearProgram = new Program(baseVertexShader, clearShader);
  const colorProgram = new Program(baseVertexShader, colorShader);
  const bloomPrefilterProgram = new Program(baseVertexShader, bloomPrefilterShader);
  const bloomBlurProgram = new Program(baseVertexShader, bloomBlurShader);
  const bloomFinalProgram = new Program(baseVertexShader, bloomFinalShader);
  const sunraysMaskProgram = new Program(baseVertexShader, sunraysMaskShader);
  const sunraysProgram = new Program(baseVertexShader, sunraysShader);
  const splatProgram = new Program(baseVertexShader, splatShader);
  const advectionProgram = new Program(baseVertexShader, advectionShader);
  const divergenceProgram = new Program(baseVertexShader, divergenceShader);
  const curlProgram = new Program(baseVertexShader, curlShader);
  const vorticityProgram = new Program(baseVertexShader, vorticityShader);
  const pressureProgram = new Program(baseVertexShader, pressureShader);
  const gradientSubtractProgram = new Program(baseVertexShader, gradientSubtractShader);
  const displayMaterial = new Material(baseVertexShader, displayShaderSource);

  // ==================== Dithering Texture (sandbox opaque-origin safe) ====================

  function createDitheringTexture(url) {
    const size = 64;
    const data = new Uint8Array(size * size * 3);
    // Deterministic interleaved gradient noise fallback so bloom dithering is immediately active
    // even under opaque sandbox origins where cross-origin image uploads would taint WebGL.
    for (let y = 0; y < size; y++) {
      for (let x = 0; x < size; x++) {
        const ign = (52.9829189 * ((0.06711056 * x + 0.00583715 * y) % 1)) % 1;
        const v = Math.floor(Math.max(0, Math.min(255, ign * 255)));
        const idx = (y * size + x) * 3;
        data[idx] = v;
        data[idx + 1] = v;
        data[idx + 2] = v;
      }
    }

    const texture = gl.createTexture();
    gl.bindTexture(gl.TEXTURE_2D, texture);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.REPEAT);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.REPEAT);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGB, size, size, 0, gl.RGB, gl.UNSIGNED_BYTE, data);

    const obj = {
      texture,
      width: size,
      height: size,
      attach(id) {
        gl.activeTexture(gl.TEXTURE0 + id);
        gl.bindTexture(gl.TEXTURE_2D, texture);
        return id;
      },
    };

    // Upgrade to upstream LDR_LLL1_0.png blue-noise texture when running on a non-opaque origin
    let canLoadLocalImage = false;
    try {
      canLoadLocalImage = typeof window.origin === 'string' && window.origin !== 'null';
    } catch (_e) {
      canLoadLocalImage = false;
    }

    if (canLoadLocalImage) {
      const image = new Image();
      image.onload = () => {
        try {
          gl.bindTexture(gl.TEXTURE_2D, texture);
          gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGB, gl.RGB, gl.UNSIGNED_BYTE, image);
          obj.width = image.width || size;
          obj.height = image.height || size;
        } catch (_err) {
          // Keep procedural dithering fallback cleanly if texImage2D is blocked by sandbox policy
        }
      };
      image.onerror = () => {};
      image.src = url;
    }

    return obj;
  }

  const ditheringTexture = createDitheringTexture('./LDR_LLL1_0.png');

  // ==================== Framebuffers ====================

  let dye;
  let velocity;
  let divergence;
  let curl;
  let pressure;
  let bloom;
  const bloomFramebuffers = [];
  let sunrays;
  let sunraysTemp;

  function getResolution(resolution) {
    let aspectRatio = gl.drawingBufferWidth / Math.max(1, gl.drawingBufferHeight);
    if (aspectRatio < 1) aspectRatio = 1.0 / aspectRatio;

    const min = Math.round(resolution);
    const max = Math.round(resolution * aspectRatio);

    if (gl.drawingBufferWidth > gl.drawingBufferHeight) {
      return { width: max, height: min };
    }
    return { width: min, height: max };
  }

  function getTextureScale(texture, width, height) {
    return {
      x: width / Math.max(1, texture.width),
      y: height / Math.max(1, texture.height),
    };
  }

  function createFBO(w, h, internalFormat, format, type, param) {
    gl.activeTexture(gl.TEXTURE0);
    const texture = gl.createTexture();
    gl.bindTexture(gl.TEXTURE_2D, texture);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, param);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, param);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    gl.texImage2D(gl.TEXTURE_2D, 0, internalFormat, w, h, 0, format, type, null);

    const fbo = gl.createFramebuffer();
    gl.bindFramebuffer(gl.FRAMEBUFFER, fbo);
    gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, texture, 0);
    gl.viewport(0, 0, w, h);
    gl.clear(gl.COLOR_BUFFER_BIT);

    return {
      texture,
      fbo,
      width: w,
      height: h,
      texelSizeX: 1.0 / w,
      texelSizeY: 1.0 / h,
      attach(id) {
        gl.activeTexture(gl.TEXTURE0 + id);
        gl.bindTexture(gl.TEXTURE_2D, texture);
        return id;
      },
    };
  }

  function createDoubleFBO(w, h, internalFormat, format, type, param) {
    let fbo1 = createFBO(w, h, internalFormat, format, type, param);
    let fbo2 = createFBO(w, h, internalFormat, format, type, param);

    return {
      width: w,
      height: h,
      texelSizeX: fbo1.texelSizeX,
      texelSizeY: fbo1.texelSizeY,
      get read() { return fbo1; },
      set read(v) { fbo1 = v; },
      get write() { return fbo2; },
      set write(v) { fbo2 = v; },
      swap() {
        const temp = fbo1;
        fbo1 = fbo2;
        fbo2 = temp;
      },
    };
  }

  function resizeFBO(target, w, h, internalFormat, format, type, param) {
    const newFBO = createFBO(w, h, internalFormat, format, type, param);
    copyProgram.bind();
    gl.uniform1i(copyProgram.uniforms.uTexture, target.attach(0));
    blit(newFBO);
    return newFBO;
  }

  function resizeDoubleFBO(target, w, h, internalFormat, format, type, param) {
    if (target.width === w && target.height === h) return target;
    target.read = resizeFBO(target.read, w, h, internalFormat, format, type, param);
    target.write = createFBO(w, h, internalFormat, format, type, param);
    target.width = w;
    target.height = h;
    target.texelSizeX = 1.0 / w;
    target.texelSizeY = 1.0 / h;
    return target;
  }

  function initBloomFramebuffers() {
    const res = getResolution(config.BLOOM_RESOLUTION);
    const texType = ext.halfFloatTexType;
    const rgba = ext.formatRGBA;
    const filtering = ext.supportLinearFiltering ? gl.LINEAR : gl.NEAREST;

    bloom = createFBO(res.width, res.height, rgba.internalFormat, rgba.format, texType, filtering);

    bloomFramebuffers.length = 0;
    for (let i = 0; i < config.BLOOM_ITERATIONS; i++) {
      const width = res.width >> (i + 1);
      const height = res.height >> (i + 1);
      if (width < 2 || height < 2) break;
      bloomFramebuffers.push(createFBO(width, height, rgba.internalFormat, rgba.format, texType, filtering));
    }
  }

  function initSunraysFramebuffers() {
    const res = getResolution(config.SUNRAYS_RESOLUTION);
    const texType = ext.halfFloatTexType;
    const r = ext.formatR;
    const filtering = ext.supportLinearFiltering ? gl.LINEAR : gl.NEAREST;

    sunrays = createFBO(res.width, res.height, r.internalFormat, r.format, texType, filtering);
    sunraysTemp = createFBO(res.width, res.height, r.internalFormat, r.format, texType, filtering);
  }

  function initFramebuffers() {
    const simRes = getResolution(config.SIM_RESOLUTION);
    const dyeRes = getResolution(config.DYE_RESOLUTION);

    const texType = ext.halfFloatTexType;
    const rgba = ext.formatRGBA;
    const rg = ext.formatRG;
    const r = ext.formatR;
    const filtering = ext.supportLinearFiltering ? gl.LINEAR : gl.NEAREST;

    gl.disable(gl.BLEND);

    if (dye == null) {
      dye = createDoubleFBO(dyeRes.width, dyeRes.height, rgba.internalFormat, rgba.format, texType, filtering);
    } else {
      dye = resizeDoubleFBO(dye, dyeRes.width, dyeRes.height, rgba.internalFormat, rgba.format, texType, filtering);
    }

    if (velocity == null) {
      velocity = createDoubleFBO(simRes.width, simRes.height, rg.internalFormat, rg.format, texType, filtering);
    } else {
      velocity = resizeDoubleFBO(velocity, simRes.width, simRes.height, rg.internalFormat, rg.format, texType, filtering);
    }

    divergence = createFBO(simRes.width, simRes.height, r.internalFormat, r.format, texType, gl.NEAREST);
    curl = createFBO(simRes.width, simRes.height, r.internalFormat, r.format, texType, gl.NEAREST);
    pressure = createDoubleFBO(simRes.width, simRes.height, r.internalFormat, r.format, texType, gl.NEAREST);

    initBloomFramebuffers();
    initSunraysFramebuffers();
  }

  function updateKeywords() {
    const displayKeywords = [];
    if (config.SHADING) displayKeywords.push('SHADING');
    if (config.BLOOM && config.BLOOM_INTENSITY > 0.001) displayKeywords.push('BLOOM');
    if (config.SUNRAYS && config.SUNRAYS_WEIGHT > 0.001) displayKeywords.push('SUNRAYS');
    displayMaterial.setKeywords(displayKeywords);
  }

  // ==================== Simulation & Render Passes ====================

  function step(dt) {
    gl.disable(gl.BLEND);

    curlProgram.bind();
    gl.uniform2f(curlProgram.uniforms.texelSize, velocity.texelSizeX, velocity.texelSizeY);
    gl.uniform1i(curlProgram.uniforms.uVelocity, velocity.read.attach(0));
    blit(curl);

    vorticityProgram.bind();
    gl.uniform2f(vorticityProgram.uniforms.texelSize, velocity.texelSizeX, velocity.texelSizeY);
    gl.uniform1i(vorticityProgram.uniforms.uVelocity, velocity.read.attach(0));
    gl.uniform1i(vorticityProgram.uniforms.uCurl, curl.attach(1));
    gl.uniform1f(vorticityProgram.uniforms.curl, config.CURL);
    gl.uniform1f(vorticityProgram.uniforms.dt, dt);
    blit(velocity.write);
    velocity.swap();

    divergenceProgram.bind();
    gl.uniform2f(divergenceProgram.uniforms.texelSize, velocity.texelSizeX, velocity.texelSizeY);
    gl.uniform1i(divergenceProgram.uniforms.uVelocity, velocity.read.attach(0));
    blit(divergence);

    clearProgram.bind();
    gl.uniform1i(clearProgram.uniforms.uTexture, pressure.read.attach(0));
    gl.uniform1f(clearProgram.uniforms.value, config.PRESSURE);
    blit(pressure.write);
    pressure.swap();

    pressureProgram.bind();
    gl.uniform2f(pressureProgram.uniforms.texelSize, velocity.texelSizeX, velocity.texelSizeY);
    gl.uniform1i(pressureProgram.uniforms.uDivergence, divergence.attach(0));
    for (let i = 0; i < config.PRESSURE_ITERATIONS; i++) {
      gl.uniform1i(pressureProgram.uniforms.uPressure, pressure.read.attach(1));
      blit(pressure.write);
      pressure.swap();
    }

    gradientSubtractProgram.bind();
    gl.uniform2f(gradientSubtractProgram.uniforms.texelSize, velocity.texelSizeX, velocity.texelSizeY);
    gl.uniform1i(gradientSubtractProgram.uniforms.uPressure, pressure.read.attach(0));
    gl.uniform1i(gradientSubtractProgram.uniforms.uVelocity, velocity.read.attach(1));
    blit(velocity.write);
    velocity.swap();

    advectionProgram.bind();
    gl.uniform2f(advectionProgram.uniforms.texelSize, velocity.texelSizeX, velocity.texelSizeY);
    if (!ext.supportLinearFiltering) {
      gl.uniform2f(advectionProgram.uniforms.dyeTexelSize, velocity.texelSizeX, velocity.texelSizeY);
    }
    const velocityId = velocity.read.attach(0);
    gl.uniform1i(advectionProgram.uniforms.uVelocity, velocityId);
    gl.uniform1i(advectionProgram.uniforms.uSource, velocityId);
    gl.uniform1f(advectionProgram.uniforms.dt, dt);
    gl.uniform1f(advectionProgram.uniforms.dissipation, config.VELOCITY_DISSIPATION);
    blit(velocity.write);
    velocity.swap();

    if (!ext.supportLinearFiltering) {
      gl.uniform2f(advectionProgram.uniforms.dyeTexelSize, dye.texelSizeX, dye.texelSizeY);
    }
    gl.uniform1i(advectionProgram.uniforms.uVelocity, velocity.read.attach(0));
    gl.uniform1i(advectionProgram.uniforms.uSource, dye.read.attach(1));
    gl.uniform1f(advectionProgram.uniforms.dissipation, config.DENSITY_DISSIPATION);
    blit(dye.write);
    dye.swap();
  }

  function applyBloom(source, destination) {
    if (bloomFramebuffers.length < 2) return;

    let last = destination;

    gl.disable(gl.BLEND);
    bloomPrefilterProgram.bind();
    const knee = config.BLOOM_THRESHOLD * config.BLOOM_SOFT_KNEE + 0.0001;
    const curve0 = config.BLOOM_THRESHOLD - knee;
    const curve1 = knee * 2;
    const curve2 = 0.25 / knee;
    gl.uniform3f(bloomPrefilterProgram.uniforms.curve, curve0, curve1, curve2);
    gl.uniform1f(bloomPrefilterProgram.uniforms.threshold, config.BLOOM_THRESHOLD);
    gl.uniform1i(bloomPrefilterProgram.uniforms.uTexture, source.attach(0));
    blit(last);

    bloomBlurProgram.bind();
    for (let i = 0; i < bloomFramebuffers.length; i++) {
      const dest = bloomFramebuffers[i];
      gl.uniform2f(bloomBlurProgram.uniforms.texelSize, last.texelSizeX, last.texelSizeY);
      gl.uniform1i(bloomBlurProgram.uniforms.uTexture, last.attach(0));
      blit(dest);
      last = dest;
    }

    gl.blendFunc(gl.ONE, gl.ONE);
    gl.enable(gl.BLEND);

    for (let i = bloomFramebuffers.length - 2; i >= 0; i--) {
      const baseTex = bloomFramebuffers[i];
      gl.uniform2f(bloomBlurProgram.uniforms.texelSize, last.texelSizeX, last.texelSizeY);
      gl.uniform1i(bloomBlurProgram.uniforms.uTexture, last.attach(0));
      gl.viewport(0, 0, baseTex.width, baseTex.height);
      blit(baseTex);
      last = baseTex;
    }

    gl.disable(gl.BLEND);
    bloomFinalProgram.bind();
    gl.uniform2f(bloomFinalProgram.uniforms.texelSize, last.texelSizeX, last.texelSizeY);
    gl.uniform1i(bloomFinalProgram.uniforms.uTexture, last.attach(0));
    gl.uniform1f(bloomFinalProgram.uniforms.intensity, config.BLOOM_INTENSITY);
    blit(destination);
  }

  function applySunrays(source, mask, destination) {
    gl.disable(gl.BLEND);
    sunraysMaskProgram.bind();
    gl.uniform1i(sunraysMaskProgram.uniforms.uTexture, source.attach(0));
    blit(mask);

    sunraysProgram.bind();
    gl.uniform1f(sunraysProgram.uniforms.weight, config.SUNRAYS_WEIGHT);
    gl.uniform1i(sunraysProgram.uniforms.uTexture, mask.attach(0));
    blit(destination);
  }

  function blur(target, temp, iterations) {
    blurProgram.bind();
    for (let i = 0; i < iterations; i++) {
      gl.uniform2f(blurProgram.uniforms.texelSize, target.texelSizeX, 0.0);
      gl.uniform1i(blurProgram.uniforms.uTexture, target.attach(0));
      blit(temp);

      gl.uniform2f(blurProgram.uniforms.texelSize, 0.0, target.texelSizeY);
      gl.uniform1i(blurProgram.uniforms.uTexture, temp.attach(0));
      blit(target);
    }
  }

  function drawColor(target, color) {
    colorProgram.bind();
    gl.uniform4f(colorProgram.uniforms.color, color.r, color.g, color.b, 1.0);
    blit(target);
  }

  function drawDisplay(target) {
    const width = target == null ? gl.drawingBufferWidth : target.width;
    const height = target == null ? gl.drawingBufferHeight : target.height;
    const useBloom = config.BLOOM && config.BLOOM_INTENSITY > 0.001;
    const useSunrays = config.SUNRAYS && config.SUNRAYS_WEIGHT > 0.001;

    displayMaterial.bind();
    if (config.SHADING) {
      gl.uniform2f(displayMaterial.uniforms.texelSize, 1.0 / width, 1.0 / height);
    }
    gl.uniform1i(displayMaterial.uniforms.uTexture, dye.read.attach(0));
    if (useBloom) {
      gl.uniform1i(displayMaterial.uniforms.uBloom, bloom.attach(1));
      gl.uniform1i(displayMaterial.uniforms.uDithering, ditheringTexture.attach(2));
      const scale = getTextureScale(ditheringTexture, width, height);
      gl.uniform2f(displayMaterial.uniforms.ditherScale, scale.x, scale.y);
    }
    if (useSunrays) {
      gl.uniform1i(displayMaterial.uniforms.uSunrays, sunrays.attach(3));
    }
    blit(target);
  }

  function render(target) {
    const useBloom = config.BLOOM && config.BLOOM_INTENSITY > 0.001;
    const useSunrays = config.SUNRAYS && config.SUNRAYS_WEIGHT > 0.001;

    if (useBloom) {
      applyBloom(dye.read, bloom);
    }
    if (useSunrays) {
      applySunrays(dye.read, dye.write, sunrays);
      blur(sunrays, sunraysTemp, 1);
    }

    gl.blendFunc(gl.ONE, gl.ONE_MINUS_SRC_ALPHA);
    gl.enable(gl.BLEND);

    drawColor(target, normalizeColor(config.BACK_COLOR));
    drawDisplay(target);
  }

  // ==================== Splats & Choreographed Visual Impact ====================

  function correctRadius(radius) {
    const aspectRatio = canvas.width / Math.max(1, canvas.height);
    if (aspectRatio > 1) return radius * aspectRatio;
    return radius;
  }

  function splat(x, y, dx, dy, color, radiusScale = 1.0) {
    gl.disable(gl.BLEND);
    splatProgram.bind();
    gl.uniform1i(splatProgram.uniforms.uTarget, velocity.read.attach(0));
    gl.uniform1f(splatProgram.uniforms.aspectRatio, canvas.width / Math.max(1, canvas.height));
    gl.uniform2f(splatProgram.uniforms.point, x, y);
    gl.uniform3f(splatProgram.uniforms.color, dx, dy, 0.0);
    gl.uniform1f(splatProgram.uniforms.radius, correctRadius((config.SPLAT_RADIUS * radiusScale) / 100.0));
    blit(velocity.write);
    velocity.swap();

    gl.uniform1i(splatProgram.uniforms.uTarget, dye.read.attach(0));
    gl.uniform3f(splatProgram.uniforms.color, color.r, color.g, color.b);
    blit(dye.write);
    dye.swap();
  }

  function splatPointer(pointer) {
    const forceMul = pointer.down ? 1.12 : 0.58;
    const dx = pointer.deltaX * config.SPLAT_FORCE * forceMul;
    const dy = pointer.deltaY * config.SPLAT_FORCE * forceMul;
    const colorScale = pointer.down ? 1.15 : 0.78;
    splat(
      pointer.texcoordX,
      pointer.texcoordY,
      dx,
      dy,
      {
        r: pointer.color.r * colorScale,
        g: pointer.color.g * colorScale,
        b: pointer.color.b * colorScale,
      },
      pointer.down ? 1.0 : 0.72
    );
  }

  function choreographedBurst(count = 7) {
    // Sculpted, well-spaced sweeping jets that curl into luminous silk ribbons over deep obsidian space
    const presets = [
      { x: 0.20, y: 0.58, dx: 1180, dy: 420 },
      { x: 0.34, y: 0.32, dx: 920,  dy: 780 },
      { x: 0.50, y: 0.66, dx: -860, dy: -640 },
      { x: 0.66, y: 0.34, dx: -1020, dy: 560 },
      { x: 0.80, y: 0.56, dx: -1160, dy: -380 },
      { x: 0.42, y: 0.48, dx: 760,  dy: -940 },
      { x: 0.58, y: 0.52, dx: -740, dy: 960 },
    ];
    const n = Math.max(3, Math.min(16, count));
    const jitterAngle = (Math.random() - 0.5) * 0.22;
    const cosA = Math.cos(jitterAngle);
    const sinA = Math.sin(jitterAngle);

    for (let i = 0; i < n; i++) {
      let x, y, dx, dy;
      if (i < presets.length) {
        const p = presets[i];
        x = p.x + (Math.random() - 0.5) * 0.04;
        y = p.y + (Math.random() - 0.5) * 0.04;
        dx = p.dx * cosA - p.dy * sinA;
        dy = p.dx * sinA + p.dy * cosA;
      } else {
        const angle = (i / n) * Math.PI * 2;
        x = 0.5 + Math.cos(angle) * 0.28;
        y = 0.52 + Math.sin(angle) * 0.24;
        const speed = 820 + Math.random() * 440;
        dx = Math.cos(angle + 1.8) * speed;
        dy = Math.sin(angle + 1.8) * speed;
      }
      const color = pickPaletteColor(1.28, i);
      splat(x, y, dx, dy, color, 0.96);
    }
  }

  function multipleSplats(amount = 7) {
    const count = Math.max(1, Math.min(24, amount));
    for (let i = 0; i < count; i++) {
      const color = pickPaletteColor(1.22);
      const x = 0.14 + Math.random() * 0.72;
      const y = 0.18 + Math.random() * 0.66;
      const angle = Math.random() * Math.PI * 2;
      const speed = 720 + Math.random() * 680;
      const dx = Math.cos(angle) * speed;
      const dy = Math.sin(angle) * speed;
      splat(x, y, dx, dy, color, 0.94);
    }
  }

  // ==================== Wallpaper Export (Universal RGBA8 Readback) ====================

  function captureScreenshot() {
    const res = getResolution(Math.min(config.CAPTURE_RESOLUTION, Math.max(canvas.width, canvas.height, 960)));
    const target = createFBO(res.width, res.height, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, gl.NEAREST);
    render(target);

    gl.bindFramebuffer(gl.FRAMEBUFFER, target.fbo);
    const raw = new Uint8Array(target.width * target.height * 4);
    gl.readPixels(0, 0, target.width, target.height, gl.RGBA, gl.UNSIGNED_BYTE, raw);
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);

    // Flip Y for 2D canvas
    const flipped = new Uint8ClampedArray(raw.length);
    const rowBytes = target.width * 4;
    for (let y = 0; y < target.height; y++) {
      const srcOffset = (target.height - 1 - y) * rowBytes;
      const dstOffset = y * rowBytes;
      flipped.set(raw.subarray(srcOffset, srcOffset + rowBytes), dstOffset);
    }

    gl.deleteFramebuffer(target.fbo);
    gl.deleteTexture(target.texture);

    const captureCanvas = document.createElement('canvas');
    captureCanvas.width = target.width;
    captureCanvas.height = target.height;
    const ctx2d = captureCanvas.getContext('2d');
    const imageData = ctx2d.createImageData(target.width, target.height);
    imageData.data.set(flipped);
    ctx2d.putImageData(imageData, 0, 0);

    const dataUri = captureCanvas.toDataURL('image/png');
    const link = document.createElement('a');
    link.download = 'clarvy-fluid-' + activePaletteId + '.png';
    link.href = dataUri;
    document.body.appendChild(link);
    link.click();
    document.body.removeChild(link);
  }

  // ==================== Pointer & Touch Events ====================

  function correctDeltaX(delta) {
    const aspectRatio = canvas.width / Math.max(1, canvas.height);
    if (aspectRatio < 1) return delta * aspectRatio;
    return delta;
  }

  function correctDeltaY(delta) {
    const aspectRatio = canvas.width / Math.max(1, canvas.height);
    if (aspectRatio > 1) return delta / aspectRatio;
    return delta;
  }

  function clientToCanvasPos(clientX, clientY) {
    const rect = canvas.getBoundingClientRect();
    return {
      x: scaleByPixelRatio(clientX - rect.left),
      y: scaleByPixelRatio(clientY - rect.top),
    };
  }

  function updatePointerDownData(pointer, id, posX, posY) {
    pointer.id = id;
    pointer.down = true;
    pointer.hover = true;
    pointer.moved = false;
    pointer.texcoordX = posX / Math.max(1, canvas.width);
    pointer.texcoordY = 1.0 - posY / Math.max(1, canvas.height);
    pointer.prevTexcoordX = pointer.texcoordX;
    pointer.prevTexcoordY = pointer.texcoordY;
    pointer.deltaX = 0;
    pointer.deltaY = 0;
    pointer.color = generateColor();
  }

  function updatePointerMoveData(pointer, posX, posY) {
    const nextX = posX / Math.max(1, canvas.width);
    const nextY = 1.0 - posY / Math.max(1, canvas.height);
    if (!pointer.hover) {
      pointer.hover = true;
      pointer.texcoordX = nextX;
      pointer.texcoordY = nextY;
      pointer.prevTexcoordX = nextX;
      pointer.prevTexcoordY = nextY;
      pointer.deltaX = 0;
      pointer.deltaY = 0;
      pointer.moved = false;
      pointer.color = generateColor();
      return;
    }
    pointer.prevTexcoordX = pointer.texcoordX;
    pointer.prevTexcoordY = pointer.texcoordY;
    pointer.texcoordX = nextX;
    pointer.texcoordY = nextY;
    pointer.deltaX = correctDeltaX(pointer.texcoordX - pointer.prevTexcoordX);
    pointer.deltaY = correctDeltaY(pointer.texcoordY - pointer.prevTexcoordY);
    pointer.moved = Math.abs(pointer.deltaX) > 0.0001 || Math.abs(pointer.deltaY) > 0.0001;
  }

  function updatePointerUpData(pointer) {
    pointer.down = false;
  }

  canvas.addEventListener('mousedown', (e) => {
    const pos = clientToCanvasPos(e.clientX, e.clientY);
    let pointer = pointers.find((p) => p.id === -1);
    if (!pointer) {
      pointer = new PointerState();
      pointers.push(pointer);
    }
    updatePointerDownData(pointer, -1, pos.x, pos.y);
    // Gentle radial impulse on click so even a single click paints a vivid bloom
    const angle = Math.random() * Math.PI * 2;
    splat(
      pointer.texcoordX,
      pointer.texcoordY,
      Math.cos(angle) * 320,
      Math.sin(angle) * 320,
      pickPaletteColor(1.0),
      0.85
    );
  });

  canvas.addEventListener('mousemove', (e) => {
    const pointer = pointers[0];
    const pos = clientToCanvasPos(e.clientX, e.clientY);
    updatePointerMoveData(pointer, pos.x, pos.y);
  });

  canvas.addEventListener('mouseleave', () => {
    pointers[0].hover = false;
    pointers[0].moved = false;
  });

  window.addEventListener('mouseup', () => {
    updatePointerUpData(pointers[0]);
  });

  canvas.addEventListener('touchstart', (e) => {
    e.preventDefault();
    const touches = e.targetTouches;
    while (touches.length >= pointers.length) {
      pointers.push(new PointerState());
    }
    for (let i = 0; i < touches.length; i++) {
      const pos = clientToCanvasPos(touches[i].clientX, touches[i].clientY);
      updatePointerDownData(pointers[i + 1], touches[i].identifier, pos.x, pos.y);
    }
  }, { passive: false });

  canvas.addEventListener('touchmove', (e) => {
    e.preventDefault();
    const touches = e.targetTouches;
    for (let i = 0; i < touches.length; i++) {
      const pointer = pointers[i + 1];
      if (!pointer || !pointer.down) continue;
      const pos = clientToCanvasPos(touches[i].clientX, touches[i].clientY);
      updatePointerMoveData(pointer, pos.x, pos.y);
    }
  }, { passive: false });

  function handleTouchEnd(e) {
    const touches = e.changedTouches;
    for (let i = 0; i < touches.length; i++) {
      const pointer = pointers.find((p) => p.id === touches[i].identifier);
      if (!pointer) continue;
      updatePointerUpData(pointer);
      pointer.hover = false;
    }
  }

  window.addEventListener('touchend', handleTouchEnd);
  window.addEventListener('touchcancel', handleTouchEnd);

  // ==================== HUD Wiring ====================

  const btnSplat = document.getElementById('btn-splat');
  const btnPause = document.getElementById('btn-pause');
  const iconPause = document.getElementById('icon-pause');
  const labelPause = document.getElementById('label-pause');
  const btnSave = document.getElementById('btn-save');
  const btnParams = document.getElementById('btn-params');
  const btnReset = document.getElementById('btn-reset');
  const paramDrawer = document.getElementById('param-drawer');
  const paletteButtons = Array.prototype.slice.call(document.querySelectorAll('.palette-btn'));

  const sliderCurl = document.getElementById('slider-curl');
  const sliderBloom = document.getElementById('slider-bloom');
  const sliderSunrays = document.getElementById('slider-sunrays');
  const sliderDissipation = document.getElementById('slider-dissipation');

  const valCurl = document.getElementById('val-curl');
  const valBloom = document.getElementById('val-bloom');
  const valSunrays = document.getElementById('val-sunrays');
  const valDissipation = document.getElementById('val-dissipation');

  function syncPauseUI() {
    if (!btnPause) return;
    if (config.PAUSED) {
      btnPause.classList.add('active');
      if (labelPause) labelPause.textContent = '继续';
      if (iconPause) {
        iconPause.innerHTML = '<polygon points="6 4 20 12 6 20 6 4" fill="currentColor"/>';
      }
    } else {
      btnPause.classList.remove('active');
      if (labelPause) labelPause.textContent = '暂停';
      if (iconPause) {
        iconPause.innerHTML = '<rect x="6" y="4" width="4" height="16" rx="1"/><rect x="14" y="4" width="4" height="16" rx="1"/>';
      }
    }
  }

  function syncSlidersUI() {
    if (sliderCurl) sliderCurl.value = String(config.CURL);
    if (valCurl) valCurl.textContent = String(Math.round(config.CURL));

    if (sliderBloom) sliderBloom.value = String(config.BLOOM_INTENSITY);
    if (valBloom) valBloom.textContent = Number(config.BLOOM_INTENSITY).toFixed(2);

    if (sliderSunrays) sliderSunrays.value = String(config.SUNRAYS_WEIGHT);
    if (valSunrays) valSunrays.textContent = Number(config.SUNRAYS_WEIGHT).toFixed(2);

    if (sliderDissipation) sliderDissipation.value = String(config.DENSITY_DISSIPATION);
    if (valDissipation) valDissipation.textContent = Number(config.DENSITY_DISSIPATION).toFixed(2);
  }

  function setPalette(id, triggerBurst = true) {
    if (!PALETTES[id]) return activePaletteId;
    activePaletteId = id;
    paletteColorCursor = 0;
    applyAccentVars(PALETTES[id]);

    paletteButtons.forEach((btn) => {
      btn.classList.toggle('active', btn.dataset.palette === id);
    });
    pointers.forEach((p) => {
      p.color = generateColor();
    });

    if (triggerBurst) {
      choreographedBurst(6);
      if (config.PAUSED) {
        step(0.016);
        render(null);
      }
    }
    return activePaletteId;
  }

  function togglePause(force) {
    config.PAUSED = typeof force === 'boolean' ? force : !config.PAUSED;
    syncPauseUI();
    return config.PAUSED;
  }

  function triggerSplatBurst(count = 7) {
    multipleSplats(count);
    // Guarantee visible state update immediately even if simulation is paused
    if (config.PAUSED) {
      step(0.016);
      render(null);
      renderedFrames++;
    }
  }

  if (btnSplat) {
    btnSplat.addEventListener('click', () => {
      triggerSplatBurst(7);
    });
  }

  if (btnPause) {
    btnPause.addEventListener('click', () => {
      togglePause();
    });
  }

  if (btnSave) {
    btnSave.addEventListener('click', () => {
      captureScreenshot();
    });
  }

  if (btnParams && paramDrawer) {
    btnParams.addEventListener('click', () => {
      const nextOpen = !paramDrawer.classList.contains('open');
      paramDrawer.classList.toggle('open', nextOpen);
      paramDrawer.setAttribute('aria-hidden', String(!nextOpen));
      btnParams.classList.toggle('active', nextOpen);
      btnParams.setAttribute('aria-expanded', String(nextOpen));
    });
  }

  if (btnReset) {
    btnReset.addEventListener('click', () => {
      config.CURL = DEFAULT_TUNING.CURL;
      config.BLOOM = true;
      config.BLOOM_INTENSITY = DEFAULT_TUNING.BLOOM_INTENSITY;
      config.SUNRAYS = true;
      config.SUNRAYS_WEIGHT = DEFAULT_TUNING.SUNRAYS_WEIGHT;
      config.DENSITY_DISSIPATION = DEFAULT_TUNING.DENSITY_DISSIPATION;
      updateKeywords();
      syncSlidersUI();
    });
  }

  paletteButtons.forEach((btn) => {
    btn.addEventListener('click', () => {
      setPalette(btn.dataset.palette, true);
    });
  });

  if (sliderCurl) {
    sliderCurl.addEventListener('input', (e) => {
      config.CURL = parseFloat(e.target.value);
      if (valCurl) valCurl.textContent = String(Math.round(config.CURL));
    });
  }

  if (sliderBloom) {
    sliderBloom.addEventListener('input', (e) => {
      const v = parseFloat(e.target.value);
      config.BLOOM_INTENSITY = v;
      config.BLOOM = v > 0.001;
      updateKeywords();
      if (valBloom) valBloom.textContent = v.toFixed(2);
    });
  }

  if (sliderSunrays) {
    sliderSunrays.addEventListener('input', (e) => {
      const v = parseFloat(e.target.value);
      config.SUNRAYS_WEIGHT = v;
      config.SUNRAYS = v > 0.001;
      updateKeywords();
      if (valSunrays) valSunrays.textContent = v.toFixed(2);
    });
  }

  if (sliderDissipation) {
    sliderDissipation.addEventListener('input', (e) => {
      const v = parseFloat(e.target.value);
      config.DENSITY_DISSIPATION = v;
      if (valDissipation) valDissipation.textContent = v.toFixed(2);
    });
  }

  window.addEventListener('keydown', (e) => {
    if (e.target && (e.target.tagName === 'INPUT' || e.target.tagName === 'TEXTAREA')) return;
    if (e.code === 'KeyP') {
      togglePause();
    } else if (e.code === 'Space') {
      e.preventDefault();
      triggerSplatBurst(7);
    }
  });

  // ==================== Boot & Main Loop ====================

  updateKeywords();
  initFramebuffers();
  syncPauseUI();
  syncSlidersUI();

  // Choreographed opening burst: 7 sweeping jets + 6 warm-up physics steps so Frame 1 already
  // displays sculpted curled silk ribbons & volumetric sunrays against deep obsidian space.
  choreographedBurst(7);
  for (let i = 0; i < 6; i++) {
    step(0.016);
  }
  render(null);
  renderedFrames++;

  let lastUpdateTime = performance.now();
  let colorUpdateTimer = 0.0;

  function calcDeltaTime() {
    const now = performance.now();
    let dt = (now - lastUpdateTime) / 1000;
    dt = Math.min(Math.max(dt, 0.001), 0.016666);
    lastUpdateTime = now;
    return dt;
  }

  function updateColors(dt) {
    if (!config.COLORFUL) return;
    colorUpdateTimer += dt * config.COLOR_UPDATE_SPEED;
    if (colorUpdateTimer >= 1) {
      colorUpdateTimer = wrap(colorUpdateTimer, 0, 1);
      for (let i = 0; i < pointers.length; i++) {
        pointers[i].color = generateColor();
      }
    }
  }

  function applyInputs() {
    if (splatStack.length > 0) {
      multipleSplats(splatStack.pop());
    }
    for (let i = 0; i < pointers.length; i++) {
      const p = pointers[i];
      if (p.moved) {
        p.moved = false;
        splatPointer(p);
      }
    }
  }

  function update() {
    const dt = calcDeltaTime();
    if (resizeCanvas()) {
      initFramebuffers();
    }
    updateColors(dt);
    applyInputs();
    if (!config.PAUSED) {
      step(dt);
    }
    render(null);
    renderedFrames++;
    requestAnimationFrame(update);
  }

  requestAnimationFrame(update);

  // ==================== Automation & Verification Bridge ====================

  window.__fluidShowcase = {
    getState() {
      return {
        palette: activePaletteId,
        paletteName: PALETTES[activePaletteId].name,
        paused: config.PAUSED,
        renderedFrames,
        width: canvas.width,
        height: canvas.height,
        webglVersion,
        linearFiltering: !!ext.supportLinearFiltering,
        config: {
          CURL: config.CURL,
          BLOOM: config.BLOOM,
          BLOOM_INTENSITY: config.BLOOM_INTENSITY,
          SUNRAYS: config.SUNRAYS,
          SUNRAYS_WEIGHT: config.SUNRAYS_WEIGHT,
          DENSITY_DISSIPATION: config.DENSITY_DISSIPATION,
        },
      };
    },
    splat(count = 7) {
      triggerSplatBurst(count);
      return renderedFrames;
    },
    setPalette(id) {
      return setPalette(id, true);
    },
    togglePause(force) {
      return togglePause(force);
    },
    get renderedFrames() {
      return renderedFrames;
    },
  };
})();
