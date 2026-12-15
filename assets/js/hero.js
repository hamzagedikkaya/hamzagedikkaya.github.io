/*!
 * The Rabbit Hole — landing-page hero.
 *
 * A faceted ruby floating above a particle vortex, drawn with raw WebGL 1
 * (no libraries). Particles stream along spiral arms and drop into the hole;
 * the cursor parts them; scrolling dives the camera — and the ruby — down the
 * hole. Falls back to a static CSS scene without WebGL, renders a single
 * still frame for prefers-reduced-motion, pauses off-screen, and lowers its
 * resolution on slow devices.
 *
 * Kept smooth on purpose: it starts after the page's first paint, compiles
 * shaders off the main thread where the browser allows, never forces a layout
 * while scrolling, caps its pixel count, allocates nothing per frame, and
 * moves the text overlays with transform / opacity only.
 */
(() => {
  'use strict';

  // Tells the inline <head> script that this file loaded, so it doesn't undo
  // the hero's tall dive layout on `load`.
  window.__heroBooted = true;

  const hero = document.querySelector('[data-hero]');
  const canvas = hero && hero.querySelector('[data-hero-canvas]');
  if (!canvas) return;

  // Back to the static scene. The hero shrinks from its dive height to one
  // screen, so keep the reader where they were: on the page's #anchor right
  // after load (`early`) if they haven't scrolled or pressed anything since
  // (the <head> script sets `__readerMoved`), otherwise on the same content.
  function fail(err, early = false) {
    const before = hero.offsetHeight;
    const y = window.scrollY;
    hero.classList.remove('is-ready', 'is-animated', 'is-settled', 'is-diving');
    hero.classList.add('is-fallback');
    if (err && window.console) console.warn('[hero] Falling back to the static scene.', err);
    const delta = before - hero.offsetHeight;
    if (delta <= 0) return;
    let anchor = null;
    if (early && !window.__readerMoved && window.location.hash) {
      try {
        anchor = document.getElementById(decodeURIComponent(window.location.hash.slice(1)));
      } catch (e) {
        anchor = null;
      }
    }
    // 'instant' also cancels a smooth scroll the browser began toward the old position.
    if (anchor) {
      anchor.scrollIntoView({ block: 'start', behavior: 'instant' });
      return;
    }
    // Browsers with scroll anchoring may already have compensated.
    const target = Math.max(0, y - delta);
    if (y > 0 && Math.abs(window.scrollY - target) > 1) window.scrollTo({ top: target, behavior: 'instant' });
  }

  // Let the page paint (and the CSS fallback scene show) before any GPU work.
  // Any error while setting up falls back to the static scene rather than
  // leaving the hero at its tall dive height with nothing drawn.
  const whenIdle = (fn) => requestAnimationFrame(() => setTimeout(fn, 0));
  whenIdle(() => {
    try {
      init();
    } catch (err) {
      fail(err, true);
    }
  });

  function init() {
  const STILL = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
  const FINE_POINTER = window.matchMedia('(hover: hover) and (pointer: fine)').matches;
  const SMALL = Math.min(window.innerWidth, window.innerHeight) < 700;
  const LOW_POWER = (navigator.hardwareConcurrency || 8) <= 4;

  let gl = null;
  try {
    gl = canvas.getContext('webgl', {
      alpha: false,
      antialias: true,
      depth: true,
      stencil: false,
      premultipliedAlpha: false,
      preserveDrawingBuffer: false,
    });
  } catch (err) {
    gl = null;
  }
  if (!gl) {
    fail(null, true);
    return;
  }
  // Extensions belong to a context: enable them again after a context restore.
  let PARALLEL = null;
  const enableExtensions = () => {
    PARALLEL = gl.getExtension('KHR_parallel_shader_compile');
    return !!gl.getExtension('OES_standard_derivatives');
  };
  let DERIVATIVES = enableExtensions();

  /* ------------------------------------------------------------------ math */
  const TAU = Math.PI * 2;
  const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));
  const lerp = (a, b, t) => a + (b - a) * t;
  const damp = (current, target, rate, dt) => lerp(current, target, 1 - Math.exp(-rate * dt));
  const easeInOut = (t) => (t < 0.5 ? 4 * t * t * t : 1 - Math.pow(-2 * t + 2, 3) / 2);
  const easeOutCubic = (t) => 1 - Math.pow(1 - t, 3);
  const easeOutBack = (t) => 1 + 2.70158 * Math.pow(t - 1, 3) + 1.70158 * Math.pow(t - 1, 2);
  const smoothstep = (a, b, x) => {
    const t = clamp((x - a) / (b - a), 0, 1);
    return t * t * (3 - 2 * t);
  };

  // Seeded PRNG so the scene looks the same on every visit.
  const random = ((seed) => () => {
    seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  })(20251120);

  const mat4 = {
    create: () => new Float32Array(16),
    identity(out) {
      out.fill(0);
      out[0] = out[5] = out[10] = out[15] = 1;
      return out;
    },
    perspective(out, fovy, aspect, near, far) {
      const f = 1 / Math.tan(fovy / 2);
      const nf = 1 / (near - far);
      out.fill(0);
      out[0] = f / aspect;
      out[5] = f;
      out[10] = (far + near) * nf;
      out[11] = -1;
      out[14] = 2 * far * near * nf;
      return out;
    },
    lookAt(out, eye, target, up) {
      let zx = eye[0] - target[0], zy = eye[1] - target[1], zz = eye[2] - target[2];
      let len = Math.hypot(zx, zy, zz) || 1;
      zx /= len; zy /= len; zz /= len;
      let xx = up[1] * zz - up[2] * zy, xy = up[2] * zx - up[0] * zz, xz = up[0] * zy - up[1] * zx;
      len = Math.hypot(xx, xy, xz) || 1;
      xx /= len; xy /= len; xz /= len;
      const yx = zy * xz - zz * xy, yy = zz * xx - zx * xz, yz = zx * xy - zy * xx;
      out[0] = xx; out[1] = yx; out[2] = zx; out[3] = 0;
      out[4] = xy; out[5] = yy; out[6] = zy; out[7] = 0;
      out[8] = xz; out[9] = yz; out[10] = zz; out[11] = 0;
      out[12] = -(xx * eye[0] + xy * eye[1] + xz * eye[2]);
      out[13] = -(yx * eye[0] + yy * eye[1] + yz * eye[2]);
      out[14] = -(zx * eye[0] + zy * eye[1] + zz * eye[2]);
      out[15] = 1;
      return out;
    },
    multiply(out, a, b) {
      for (let c = 0; c < 4; c += 1) {
        const b0 = b[c * 4], b1 = b[c * 4 + 1], b2 = b[c * 4 + 2], b3 = b[c * 4 + 3];
        for (let r = 0; r < 4; r += 1) {
          out[c * 4 + r] = a[r] * b0 + a[4 + r] * b1 + a[8 + r] * b2 + a[12 + r] * b3;
        }
      }
      return out;
    },
    rotateY(out, angle) {
      const c = Math.cos(angle), s = Math.sin(angle);
      mat4.identity(out);
      out[0] = c; out[2] = -s; out[8] = s; out[10] = c;
      return out;
    },
    rotateX(out, angle) {
      const c = Math.cos(angle), s = Math.sin(angle);
      mat4.identity(out);
      out[5] = c; out[6] = s; out[9] = -s; out[10] = c;
      return out;
    },
  };

  // Projects a world point to canvas pixels, into `out` (no allocation).
  const projectPx = (out, m, x, y, z, w, h) => {
    const cx = m[0] * x + m[4] * y + m[8] * z + m[12];
    const cy = m[1] * x + m[5] * y + m[9] * z + m[13];
    const cw = m[3] * x + m[7] * y + m[11] * z + m[15];
    out[0] = (cx / cw * 0.5 + 0.5) * w;
    out[1] = (cy / cw * 0.5 + 0.5) * h;
    return out;
  };

  /* --------------------------------------------------------------- shaders */
  const BACKGROUND_VS = `
attribute vec2 aPos;
void main() { gl_Position = vec4(aPos, 0.0, 1.0); }`;

  const BACKGROUND_FS = `
#ifdef GL_FRAGMENT_PRECISION_HIGH
precision highp float;
#else
precision mediump float;
#endif
uniform vec2 uRes;
uniform vec2 uGem;
uniform vec2 uHole;
uniform float uIntro;
uniform float uDive;
void main() {
  vec2 p = gl_FragCoord.xy;
  vec2 uv = p / uRes;
  float s = min(uRes.x, uRes.y);
  vec3 col = mix(vec3(0.026, 0.018, 0.05), vec3(0.012, 0.011, 0.026), uv.y);
  vec2 dh = (p - uHole) / s;
  float hole = dot(dh, dh);
  col += vec3(0.25, 0.09, 0.42) * exp(-hole * 2.4) * 0.5 * uIntro;
  col += vec3(0.75, 0.07, 0.26) * exp(-hole * 12.0) * (0.32 + 0.25 * uDive) * uIntro;
  vec2 dg = (p - uGem) / s;
  col += vec3(1.0, 0.13, 0.33) * exp(-dot(dg, dg) * 26.0) * 0.36 * uIntro * (1.0 - uDive);
  vec2 q = uv - 0.5;
  col *= 1.0 - dot(q, q) * 0.85;
  col += (fract(sin(dot(p, vec2(12.9898, 78.233))) * 43758.5453) - 0.5) / 255.0;
  gl_FragColor = vec4(col, 1.0);
}`;

  const STARS_VS = `
attribute vec4 aStar;
uniform mat4 uViewProj;
uniform float uTime;
uniform float uPixelRatio;
uniform float uIntro;
varying float vAlpha;
varying vec3 vColor;
void main() {
  gl_Position = uViewProj * vec4(aStar.xyz, 1.0);
  float twinkle = 0.55 + 0.45 * sin(uTime * (0.5 + aStar.w * 2.0) + aStar.w * 71.0);
  gl_PointSize = uPixelRatio * mix(0.9, 2.3, aStar.w * aStar.w);
  vAlpha = twinkle * mix(0.25, 0.9, aStar.w) * uIntro;
  vColor = mix(vec3(0.72, 0.78, 1.0), vec3(1.0, 0.8, 0.86), fract(aStar.w * 7.31));
}`;

  const POINT_FS = `
precision mediump float;
varying float vAlpha;
varying vec3 vColor;
void main() {
  vec2 c = gl_PointCoord * 2.0 - 1.0;
  float d = dot(c, c);
  if (d > 1.0) discard;
  float a = 1.0 - d;
  gl_FragColor = vec4(vColor * a * a * a * vAlpha, 1.0);
}`;

  const VORTEX_VS = `
precision highp float;
attribute vec4 aSeed;
uniform mat4 uViewProj;
uniform float uTime;
uniform float uIntro;
uniform float uSize;
uniform float uMaxSize;
uniform vec2 uMouse;
uniform float uMouseForce;
uniform float uAspect;
varying float vAlpha;
varying vec3 vColor;

const float TAU = 6.28318530718;
const float R_OUT = 7.6;
const float R_RING = 1.25;
const float R_IN = 0.22;
const float T1 = 0.86;
const float ARMS = 3.0;

float hash(float n) { return fract(sin(n) * 43758.5453123); }
float well(float r) { return -0.95 * (1.0 / max(r, 0.05) - 1.0 / R_OUT); }

vec3 palette(float k) {
  vec3 c = mix(vec3(0.18, 0.19, 0.62), vec3(0.50, 0.24, 0.92), smoothstep(0.0, 0.35, k));
  c = mix(c, vec3(0.98, 0.19, 0.42), smoothstep(0.32, 0.74, k));
  return mix(c, vec3(1.0, 0.64, 0.45), smoothstep(0.82, 1.0, k));
}

void main() {
  float speed = mix(0.011, 0.024, aSeed.z);
  float t = fract(aSeed.x + uTime * speed);

  float r; float swirl; float drop = 0.0; float fade; float k;
  if (t < T1) {
    float a = t / T1;
    float e = 1.0 - pow(1.0 - a, 1.7);
    r = mix(R_OUT, R_RING, e);
    swirl = 2.3 * log(R_OUT / r) + 4.2 * a * a * a * a;
    fade = smoothstep(0.0, 0.16, a);
    k = e;
  } else {
    float b = (t - T1) / (1.0 - T1);
    float e = b * b;
    r = mix(R_RING, R_IN, e);
    swirl = 2.3 * log(R_OUT / R_RING) + 4.2 + 2.73 * b + 5.0 * b * b;
    drop = e * 2.6;
    fade = 1.0 - smoothstep(0.3, 1.0, b);
    k = 1.0;
  }

  bool dust = aSeed.w < 0.3;
  float j = fract(aSeed.y * ARMS) - 0.5;
  float spread = mix(0.16, 0.78, smoothstep(R_RING, R_OUT, r));
  float theta0 = dust ? aSeed.y * TAU : floor(aSeed.y * ARMS) * TAU / ARMS + sign(j) * pow(abs(j) * 2.0, 2.4) * spread;
  float theta = theta0 + swirl + uTime * 0.07;

  float h = hash(aSeed.x * 97.31 + aSeed.y * 13.7);
  float outer = smoothstep(R_RING, R_OUT, r);
  float thickness = (h - 0.5) * mix(0.05, 0.5, outer) * (dust ? 1.7 : 1.0);
  float wobble = sin(uTime * 0.6 + aSeed.x * 40.0) * 0.035;

  float intro = 1.0 - pow(1.0 - uIntro, 3.0);
  float rr = r * mix(0.12, 1.0, intro);
  vec3 pos = vec3(cos(theta) * rr, (well(r) - drop) * mix(0.3, 1.0, intro) + thickness + wobble, sin(theta) * rr);

  vec4 clip = uViewProj * vec4(pos, 1.0);
  vec2 ndc = clip.xy / clip.w;
  vec2 d = ndc - uMouse;
  d.x *= uAspect;
  float d2 = dot(d, d);
  float push = uMouseForce * 0.085 * exp(-d2 * 15.0);
  vec2 dir = d / (sqrt(d2) + 1e-4);
  ndc += vec2(dir.x / uAspect, dir.y) * push;
  clip.xy = ndc * clip.w;
  gl_Position = clip;

  float sparkle = step(0.986, aSeed.w);
  float sizeVar = mix(0.7, 2.2, aSeed.z * aSeed.z * aSeed.z) * (1.0 + sparkle * 1.5);
  gl_PointSize = clamp(uSize * sizeVar / clip.w, 1.0, uMaxSize);

  vec3 col = palette(k);
  if (dust) col = mix(col, vec3(0.42, 0.34, 0.95), 0.35);
  vColor = mix(col, vec3(1.0, 0.92, 0.96), sparkle * 0.7);
  float alpha = (dust ? 0.3 : 0.62) * fade * intro * mix(0.6, 1.0, h);
  vAlpha = alpha * (1.0 + uMouseForce * 1.3 * exp(-d2 * 9.0));
}`;

  const GEM_VS = `
attribute vec3 aPos;
attribute vec3 aNormal;
attribute vec3 aBary;
attribute float aFacet;
uniform mat4 uViewProj;
uniform mat4 uModel;
varying vec3 vNormal;
varying vec3 vWorld;
varying vec3 vBary;
varying float vFacet;
void main() {
  vec4 world = uModel * vec4(aPos, 1.0);
  vWorld = world.xyz;
  vNormal = (uModel * vec4(aNormal, 0.0)).xyz;
  vBary = aBary;
  vFacet = aFacet;
  gl_Position = uViewProj * world;
}`;

  // Built per context: a restored context may lack the derivatives extension.
  const gemFS = (derivatives) => `${derivatives ?'#extension GL_OES_standard_derivatives : enable\n#define HAS_DERIVATIVES' : ''}
#ifdef GL_FRAGMENT_PRECISION_HIGH
precision highp float;
#else
precision mediump float;
#endif
uniform vec3 uCamPos;
uniform float uTime;
varying vec3 vNormal;
varying vec3 vWorld;
varying vec3 vBary;
varying float vFacet;

const vec3 KEY = vec3(-0.45, 0.78, 0.44);

vec3 env(vec3 d) {
  vec3 c = mix(vec3(0.015, 0.008, 0.02), vec3(0.11, 0.05, 0.13), smoothstep(-0.8, 0.9, d.y));
  c += vec3(1.0, 0.86, 0.92) * pow(max(dot(d, normalize(KEY)), 0.0), 18.0) * 2.4;
  c += vec3(0.62, 0.42, 1.0) * pow(max(dot(d, normalize(vec3(0.85, 0.25, -0.45))), 0.0), 7.0) * 0.9;
  c += vec3(1.0, 0.4, 0.32) * pow(max(-d.y, 0.0), 3.0) * 0.6;
  return c;
}

void main() {
  // Written this way on purpose. ANGLE's Metal backend (Chrome and Safari on
  // macOS / iOS) miscompiled the obvious version of this shader -- additive
  // facet lines after the lighting, plus pow(x, 90.0) -- and dropped the red
  // channel, turning the ruby into a sapphire. Lines are computed up front and
  // mixed in after tone mapping, and the big pow is spelled out as products.
  float m = min(min(vBary.x, vBary.y), vBary.z);
#ifdef HAS_DERIVATIVES
  float line = 1.0 - smoothstep(0.0, fwidth(m) * 1.5 + 1e-4, m);
#else
  float line = 1.0 - smoothstep(0.0, 0.035, m);
#endif

  vec3 N = normalize(vNormal);
  vec3 V = normalize(uCamPos - vWorld);
  float ndv = clamp(dot(N, V), 0.0, 1.0);
  vec3 R = reflect(-V, N);
  vec3 T = refract(-V, N, 0.565);

  float f = vFacet * 6.2831;
  vec3 scramble = normalize(vec3(sin(f * 1.7 + uTime * 0.21), cos(f * 2.3 - uTime * 0.13), sin(f * 3.1 + 1.0)));
  vec3 inner = env(reflect(T, scramble)) * 1.7;
  float lum = dot(inner, vec3(0.3, 0.5, 0.2));

  vec3 body = mix(vec3(0.36, 0.0, 0.06), vec3(1.0, 0.08, 0.26), smoothstep(0.03, 0.42, lum));
  body = mix(body, vec3(1.0, 0.5, 0.6), smoothstep(0.7, 2.0, lum));

  float rim = 1.0 - ndv;
  float rim2 = rim * rim;
  float fresnel = 0.05 + 0.95 * rim2 * rim2;
  float g = max(dot(R, normalize(KEY)), 0.0);
  float g2 = g * g; float g4 = g2 * g2; float g8 = g4 * g4; float g16 = g8 * g8; float g64 = g16 * g16 * g16 * g16;
  float glint = g64 * g16 * g8 * g2 * 2.4; // pow(g, 90.0), spelled out (see the note above)
  vec3 col = body
    + env(R) * (0.1 + fresnel * 0.75)
    + vec3(1.0, 0.93, 0.96) * glint
    + vec3(0.55, 0.02, 0.12) * (rim2 * 0.6);
  col = vec3(1.0) - exp(-col * 1.3);
  col = mix(col, vec3(1.0, 0.72, 0.8), line * (0.22 + 0.3 * fresnel));
  gl_FragColor = vec4(col, 1.0);
}`;

  const SPARK_VS = `
attribute vec4 aSpark;
uniform mat4 uViewProj;
uniform mat4 uModel;
uniform float uTime;
uniform float uPixelRatio;
uniform float uIntro;
varying float vAlpha;
varying vec3 vColor;
void main() {
  gl_Position = uViewProj * uModel * vec4(aSpark.xyz, 1.0);
  float s = sin(uTime * (0.8 + aSpark.w * 0.9) + aSpark.w * 31.0);
  vAlpha = pow(max(s, 0.0), 12.0) * uIntro;
  vColor = vec3(1.0, 0.92, 0.96);
  gl_PointSize = uPixelRatio * mix(12.0, 36.0, vAlpha) * clamp(10.0 / gl_Position.w, 0.4, 1.8);
}`;

  const SPARK_FS = `
precision mediump float;
varying float vAlpha;
varying vec3 vColor;
void main() {
  vec2 c = gl_PointCoord * 2.0 - 1.0;
  float h = exp(-abs(c.y) * 24.0) * max(0.0, 1.0 - abs(c.x));
  float v = exp(-abs(c.x) * 24.0) * max(0.0, 1.0 - abs(c.y));
  float core = exp(-dot(c, c) * 16.0);
  gl_FragColor = vec4(vColor * ((h + v) * 1.1 + core * 1.3) * vAlpha, 1.0);
}`;

  /* --------------------------------------------------------------- GL glue */
  function compile(type, source) {
    const shader = gl.createShader(type);
    gl.shaderSource(shader, source);
    gl.compileShader(shader);
    return shader;
  }

  // Starts compiling and linking without waiting for the result: with
  // KHR_parallel_shader_compile the driver does it on another thread, and
  // finishProgram() only asks for the outcome once it is ready.
  function createProgram(vs, fs) {
    const program = gl.createProgram();
    const shaders = [compile(gl.VERTEX_SHADER, vs), compile(gl.FRAGMENT_SHADER, fs)];
    shaders.forEach((shader) => gl.attachShader(program, shader));
    gl.linkProgram(program);
    return { program, shaders, uniforms: {}, attributes: {} };
  }

  const isCompiled = (prog) => !PARALLEL || gl.getProgramParameter(prog.program, PARALLEL.COMPLETION_STATUS_KHR) === true;

  function finishProgram(prog) {
    const { program, shaders } = prog;
    if (!gl.getProgramParameter(program, gl.LINK_STATUS)) {
      const log = shaders.map((shader) => gl.getShaderInfoLog(shader)).filter(Boolean).join('\n');
      throw new Error(`Shader program failed: ${log || gl.getProgramInfoLog(program)}`);
    }
    for (let i = 0; i < gl.getProgramParameter(program, gl.ACTIVE_UNIFORMS); i += 1) {
      const info = gl.getActiveUniform(program, i);
      prog.uniforms[info.name] = gl.getUniformLocation(program, info.name);
    }
    for (let i = 0; i < gl.getProgramParameter(program, gl.ACTIVE_ATTRIBUTES); i += 1) {
      const info = gl.getActiveAttrib(program, i);
      prog.attributes[info.name] = gl.getAttribLocation(program, info.name);
    }
    shaders.forEach((shader) => {
      gl.detachShader(program, shader);
      gl.deleteShader(shader);
    });
  }

  function createBuffer(data) {
    const buffer = gl.createBuffer();
    gl.bindBuffer(gl.ARRAY_BUFFER, buffer);
    gl.bufferData(gl.ARRAY_BUFFER, data, gl.STATIC_DRAW);
    return buffer;
  }

  // layout: [[attributeName, buffer, size, stride, offset], ...], built once.
  const enabled = [];
  function useProgram(prog, layout) {
    gl.useProgram(prog.program);
    for (let i = 0; i < enabled.length; i += 1) gl.disableVertexAttribArray(enabled[i]);
    enabled.length = 0;
    for (let i = 0; i < layout.length; i += 1) {
      const entry = layout[i];
      const loc = prog.attributes[entry[0]];
      if (loc === undefined || loc < 0) continue;
      gl.bindBuffer(gl.ARRAY_BUFFER, entry[1]);
      gl.enableVertexAttribArray(loc);
      gl.vertexAttribPointer(loc, entry[2], gl.FLOAT, false, entry[3] || 0, entry[4] || 0);
      enabled.push(loc);
    }
  }

  const set = {
    f: (prog, name, v) => prog.uniforms[name] && gl.uniform1f(prog.uniforms[name], v),
    v2: (prog, name, x, y) => prog.uniforms[name] && gl.uniform2f(prog.uniforms[name], x, y),
    v3: (prog, name, v) => prog.uniforms[name] && gl.uniform3f(prog.uniforms[name], v[0], v[1], v[2]),
    m4: (prog, name, m) => prog.uniforms[name] && gl.uniformMatrix4fv(prog.uniforms[name], false, m),
  };

  /* -------------------------------------------------------------- geometry */
  function buildGem() {
    const N = 8;
    const ring = (count, radius, y, offset) => Array.from({ length: count }, (_, i) => {
      const a = offset + (i * TAU) / count;
      return [Math.cos(a) * radius, y, Math.sin(a) * radius];
    });
    const table = ring(N, 0.54, 0.4, 0);
    const crown = ring(N, 0.82, 0.24, Math.PI / N);
    const girdleTop = ring(2 * N, 1, 0.05, 0);
    const girdleBottom = ring(2 * N, 1, -0.05, 0);
    const pavilion = ring(N, 0.5, -0.52, 0);
    const tableCenter = [0, 0.4, 0];
    const culet = [0, -1.02, 0];

    // Each triangle lists which edges are real facet edges (opposite a, b, c),
    // so diagonals that split a facet don't get drawn as lines.
    const tris = [];
    const tri = (a, b, c, edges = [1, 1, 1]) => tris.push({ v: [a, b, c], edges });
    for (let i = 0; i < N; i += 1) {
      const j = (i + 1) % N;
      const prev = (i + N - 1) % N;
      const g = 2 * i;
      const g1 = 2 * i + 1;
      const g2 = (2 * i + 2) % (2 * N);
      tri(tableCenter, table[i], table[j], [1, 0, 0]);
      tri(table[i], crown[i], table[j]);
      tri(table[i], crown[prev], girdleTop[g], [1, 0, 1]);
      tri(table[i], girdleTop[g], crown[i], [1, 1, 0]);
      tri(crown[i], girdleTop[g], girdleTop[g1]);
      tri(crown[i], girdleTop[g1], girdleTop[g2]);
      tri(girdleBottom[g], girdleBottom[g1], pavilion[i]);
      tri(girdleBottom[g1], pavilion[j], pavilion[i]);
      tri(girdleBottom[g1], girdleBottom[g2], pavilion[j]);
      tri(pavilion[i], pavilion[j], culet);
    }
    for (let k = 0; k < 2 * N; k += 1) {
      const l = (k + 1) % (2 * N);
      tri(girdleTop[k], girdleBottom[k], girdleBottom[l], [1, 0, 1]);
      tri(girdleTop[k], girdleBottom[l], girdleTop[l], [1, 1, 0]);
    }

    const sub = (a, b) => [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
    const cross = (a, b) => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
    const center = [0, -0.1, 0];
    const data = [];
    tris.forEach(({ v, edges }) => {
      let [a, b, c] = v;
      let e = edges.slice();
      let n = cross(sub(b, a), sub(c, a));
      const centroid = [(a[0] + b[0] + c[0]) / 3, (a[1] + b[1] + c[1]) / 3, (a[2] + b[2] + c[2]) / 3];
      const out = sub(centroid, center);
      if (n[0] * out[0] + n[1] * out[1] + n[2] * out[2] < 0) {
        [b, c] = [c, b];
        e = [e[0], e[2], e[1]];
        n = [-n[0], -n[1], -n[2]];
      }
      const len = Math.hypot(n[0], n[1], n[2]) || 1;
      n = [n[0] / len, n[1] / len, n[2] / len];
      const facet = random();
      [a, b, c].forEach((p, idx) => {
        // Barycentric channel per vertex; a disabled edge keeps its channel at 1.
        const bary = [0, 1, 2].map((ch) => (e[ch] ? (ch === idx ? 1 : 0) : 1));
        data.push(p[0], p[1], p[2], n[0], n[1], n[2], bary[0], bary[1], bary[2], facet);
      });
    });

    const sparks = [table[1], table[5], crown[3], girdleTop[9], girdleTop[14], crown[6], pavilion[2]]
      .map((p, i) => [p[0] * 1.07, p[1] * 1.07, p[2] * 1.07, i / 7 + random() * 0.1]);

    return { data: new Float32Array(data), count: data.length / 10, sparks: new Float32Array(sparks.flat()) };
  }

  /* ----------------------------------------------------------------- setup */
  const PARTICLES = SMALL ? 12000 : LOW_POWER ? 20000 : 30000;
  const STARS = SMALL ? 700 : 1400;

  // The geometry is built once (seeded); programs and buffers are created
  // again if the browser restores a lost context.
  let programs;
  let programList = [];
  let buffers;
  let layouts;
  let gem;
  let seeds;
  let stars;

  function createPrograms() {
    programs = {
      background: createProgram(BACKGROUND_VS, BACKGROUND_FS),
      stars: createProgram(STARS_VS, POINT_FS),
      vortex: createProgram(VORTEX_VS, POINT_FS),
      gem: createProgram(GEM_VS, gemFS(DERIVATIVES)),
      sparks: createProgram(SPARK_VS, SPARK_FS),
    };
    programList = Object.keys(programs).map((key) => programs[key]);
  }

  function createBuffers() {
    buffers = {
      quad: createBuffer(new Float32Array([-1, -1, 3, -1, -1, 3])),
      seeds: createBuffer(seeds),
      stars: createBuffer(stars),
      gem: createBuffer(gem.data),
      sparks: createBuffer(gem.sparks),
    };
    const stride = 40;
    layouts = {
      background: [['aPos', buffers.quad, 2]],
      stars: [['aStar', buffers.stars, 4]],
      vortex: [['aSeed', buffers.seeds, 4]],
      gem: [
        ['aPos', buffers.gem, 3, stride, 0],
        ['aNormal', buffers.gem, 3, stride, 12],
        ['aBary', buffers.gem, 3, stride, 24],
        ['aFacet', buffers.gem, 1, stride, 36],
      ],
      sparks: [['aSpark', buffers.sparks, 4]],
    };
    enabled.length = 0;
  }

  try {
    // Shaders compile in the background while the geometry is built below.
    createPrograms();

    seeds = new Float32Array(PARTICLES * 4);
    for (let i = 0; i < seeds.length; i += 1) seeds[i] = random();

    stars = new Float32Array(STARS * 4);
    for (let i = 0; i < STARS; i += 1) {
      const u = random() * 2 - 1;
      const a = random() * TAU;
      const s = Math.sqrt(1 - u * u);
      const r = 38 + random() * 40;
      stars[i * 4] = Math.cos(a) * s * r;
      stars[i * 4 + 1] = Math.abs(u) * r * 0.9 - 6;
      stars[i * 4 + 2] = Math.sin(a) * s * r;
      stars[i * 4 + 3] = random();
    }

    gem = buildGem();
    createBuffers();
  } catch (err) {
    fail(err, true);
    return;
  }

  /* ----------------------------------------------------------------- state */
  const stage = canvas.parentElement;
  const overlay = {
    content: hero.querySelector('.hero__content'),
    dive: hero.querySelector('.hero__dive'),
    cue: hero.querySelector('.hero__cue'),
    fade: hero.querySelector('.hero__fade'),
  };
  const view = { w: 1, h: 1, dpr: 1, quality: 1 };
  // Where the hero sits on the page, measured on resize only, so that reading
  // the scroll position each frame never forces a layout.
  const page = { top: 0, height: 1, stage: 1 };
  const MAX_DPR = FINE_POINTER ? 2 : 1.75;
  // Rendering more pixels than this buys little sharpness for a lot of GPU time.
  const PIXEL_BUDGET = SMALL ? 1.6e6 : 3.6e6;
  const state = {
    time: STILL ? 46 : 0,
    intro: STILL ? 1 : 0,
    introClock: STILL ? 10 : 0,
    spin: STILL ? 0.6 : 0,
    p: 0,
    targetP: 0,
    mx: 0, my: 0, targetMx: 0, targetMy: 0,
    mouseNdc: [9, 9],
    force: 0, targetForce: 0,
  };
  const pointer = { x: 0, y: 0, active: false };
  const M = {
    proj: mat4.create(), view: mat4.create(), viewProj: mat4.create(), model: mat4.create(),
    tmpA: mat4.create(), tmpB: mat4.create(), tmpC: mat4.create(),
  };
  const eye = [0, 0, 0];
  const target = [0, 0, 0];
  const UP = [0, 1, 0];
  const gemPx = [0, 0];
  const holePx = [0, 0];
  let drawCount = PARTICLES;

  function resize() {
    const rect = canvas.getBoundingClientRect();
    view.w = Math.max(1, rect.width);
    view.h = Math.max(1, rect.height);
    const native = Math.min(window.devicePixelRatio || 1, MAX_DPR);
    const budget = Math.sqrt(PIXEL_BUDGET / (view.w * view.h));
    view.dpr = Math.max(Math.min(native, budget), Math.min(native, 1)) * view.quality;
    const W = Math.max(1, Math.round(view.w * view.dpr));
    const H = Math.max(1, Math.round(view.h * view.dpr));
    if (canvas.width !== W || canvas.height !== H) {
      canvas.width = W;
      canvas.height = H;
    }
    gl.viewport(0, 0, W, H);

    const heroRect = hero.getBoundingClientRect();
    page.top = heroRect.top + window.scrollY;
    page.height = heroRect.height;
    page.stage = stage.clientHeight || view.h;
  }

  function readScroll() {
    if (STILL) return 0;
    const range = page.height - page.stage;
    return range > 1 ? clamp((window.scrollY - page.top) / range, 0, 1) : 0;
  }

  // Top of the sticky stage in the viewport, from cached measurements.
  function stageTop() {
    const top = page.top - window.scrollY;
    return Math.min(Math.max(top, 0), top + page.height - page.stage);
  }

  /* -------------------------------------------------------------- overlays */
  // The copy, dive headline, scroll cue and bottom fade follow the dive.
  // Only opacity and transform change (compositor work, no layout or paint),
  // and only when the rounded value actually moves.
  const shown = { c: -1, cy: NaN, d: -1, dy: NaN, cue: -1, f: -1, diving: false };
  const round = (v, k) => Math.round(v * k) / k;

  function placeOverlays(q) {
    const h = page.stage;
    const c = round(clamp(1 - q * 3, 0, 1), 1000);
    const d = round(clamp((q - 0.48) * 3.4, 0, 1), 1000);
    const cue = round(clamp(1 - q * 6, 0, 1), 1000);
    const f = round(clamp((q - 0.84) * 6.5, 0, 1), 1000);

    if (overlay.content) {
      if (c !== shown.c) overlay.content.style.opacity = String(shown.c = c);
      const cy = round(-q * 0.14 * h, 4);
      if (c > 0 && cy !== shown.cy) overlay.content.style.transform = `translate3d(0, ${shown.cy = cy}px, 0)`;
    }
    if (overlay.dive) {
      if (d !== shown.d) overlay.dive.style.opacity = String(shown.d = d);
      const dy = round((1 - q) * 0.05 * h, 4);
      if (d > 0 && dy !== shown.dy) overlay.dive.style.transform = `translate3d(0, ${shown.dy = dy}px, 0)`;
    }
    if (overlay.cue && cue !== shown.cue) {
      overlay.cue.style.opacity = String(shown.cue = cue);
      // Faded out, the cue link must not take clicks or focus either.
      overlay.cue.style.visibility = cue > 0 ? '' : 'hidden';
    }
    if (overlay.fade && f !== shown.f) overlay.fade.style.opacity = String(shown.f = f);

    const diving = q > 0.36;
    if (diving !== shown.diving) hero.classList.toggle('is-diving', shown.diving = diving);
  }

  function clearOverlays() {
    Object.keys(overlay).forEach((key) => {
      if (!overlay[key]) return;
      overlay[key].style.opacity = '';
      overlay[key].style.transform = '';
      overlay[key].style.visibility = '';
    });
    hero.classList.remove('is-diving');
    // So the next frame writes every value again.
    Object.assign(shown, { c: -1, cy: NaN, d: -1, dy: NaN, cue: -1, f: -1, diving: false });
  }

  /* ---------------------------------------------------------------- render */
  function render(dt) {
    // State ----------------------------------------------------------------
    if (!STILL) {
      if (pointer.active) {
        const top = stageTop();
        const x = (pointer.x / view.w) * 2 - 1;
        const y = -(((pointer.y - top) / view.h) * 2 - 1);
        state.targetMx = clamp(x, -1, 1);
        state.targetMy = clamp(y, -1, 1);
        state.mouseNdc[0] = x;
        state.mouseNdc[1] = y;
        state.targetForce = pointer.y >= top && pointer.y <= top + view.h ? 1 : 0;
      } else {
        state.targetMx = 0;
        state.targetMy = 0;
        state.targetForce = 0;
      }
      state.introClock += dt;
      state.intro = clamp(state.introClock / 2.6, 0, 1);
      state.targetP = readScroll();
      state.p = damp(state.p, state.targetP, 7, dt);
      state.mx = damp(state.mx, state.targetMx, 3, dt);
      state.my = damp(state.my, state.targetMy, 3, dt);
      state.force = damp(state.force, state.targetForce, 4, dt);
      const warp = 1 + 2.4 * state.p + 2.2 * (1 - easeOutCubic(state.intro));
      state.time += dt * warp;
      state.spin += dt * (0.3 + state.p * 2.8);
      placeOverlays(state.p);
    }
    const p = easeInOut(state.p);

    // Camera ---------------------------------------------------------------
    const aspect = view.w / view.h;
    const side = view.w >= 1024 && aspect >= 1.2;
    const baseDist = side ? 10.4 : 10.4 * Math.pow(Math.max(1.25 / aspect, 1), 0.5);
    const elev = lerp(0.27, 1.22, p) + state.my * 0.07;
    const azim = 0.5 + state.mx * 0.32;
    const dist = lerp(baseDist, baseDist * 0.5, p);
    const targetY = lerp(0.12, -2.4, p);
    eye[0] = Math.sin(azim) * Math.cos(elev) * dist;
    eye[1] = targetY + Math.sin(elev) * dist;
    eye[2] = Math.cos(azim) * Math.cos(elev) * dist;
    target[1] = targetY;
    mat4.perspective(M.proj, (side ? 42 : 48) * Math.PI / 180, aspect, 0.1, 200);
    // Lens shift: move the scene right of the copy on wide screens, up on tall ones.
    const shiftX = side ? lerp(clamp(0.22 + (aspect - 1.2) * 0.34, 0.24, 0.48), 0, p) : 0;
    // Portrait: lift the scene into the space above the copy.
    const shiftY = side ? 0 : lerp(aspect < 0.8 ? 0.46 : 0.34, 0, p);
    M.proj[8] = -shiftX;
    M.proj[9] = -shiftY;
    mat4.lookAt(M.view, eye, target, UP);
    mat4.multiply(M.viewProj, M.proj, M.view);

    // Ruby -----------------------------------------------------------------
    const pop = STILL ? 1 : easeOutBack(clamp((state.introClock - 0.35) / 1.3, 0, 1));
    // Falls down the hole and shrinks away before the dive headline arrives.
    const gemY = 0.62 + Math.sin(state.time * 0.8) * 0.07 - Math.pow(p, 2.1) * 8.6;
    const sink = 1 - smoothstep(0.34, 0.8, p);
    const gemScale = Math.max(0.001, (side ? 0.94 : 1.02) * pop * sink);
    const tilt = 0.3 + state.my * 0.12 + Math.sin(state.time * 0.45) * 0.05;
    mat4.rotateY(M.tmpA, state.spin);
    mat4.rotateX(M.tmpB, tilt);
    mat4.multiply(M.tmpC, M.tmpB, M.tmpA);
    mat4.rotateY(M.tmpA, azim);
    mat4.multiply(M.model, M.tmpA, M.tmpC);
    for (let i = 0; i < 11; i += 1) if (i % 4 !== 3) M.model[i] *= gemScale;
    M.model[12] = 0;
    M.model[13] = gemY;
    M.model[14] = 0;

    projectPx(gemPx, M.viewProj, 0, gemY, 0, canvas.width, canvas.height);
    projectPx(holePx, M.viewProj, 0, -0.9, 0, canvas.width, canvas.height);
    const intro = STILL ? 1 : easeOutCubic(state.intro);

    // Draw -----------------------------------------------------------------
    gl.depthMask(true);
    gl.clearColor(0.02, 0.015, 0.04, 1);
    gl.clear(gl.COLOR_BUFFER_BIT | gl.DEPTH_BUFFER_BIT);

    gl.disable(gl.DEPTH_TEST);
    gl.disable(gl.BLEND);
    gl.depthMask(false);
    const bg = programs.background;
    useProgram(bg, layouts.background);
    set.v2(bg, 'uRes', canvas.width, canvas.height);
    set.v2(bg, 'uGem', gemPx[0], gemPx[1]);
    set.v2(bg, 'uHole', holePx[0], holePx[1]);
    set.f(bg, 'uIntro', intro);
    set.f(bg, 'uDive', p);
    gl.drawArrays(gl.TRIANGLES, 0, 3);

    gl.enable(gl.BLEND);
    gl.blendFunc(gl.ONE, gl.ONE);
    const st = programs.stars;
    useProgram(st, layouts.stars);
    set.m4(st, 'uViewProj', M.viewProj);
    set.f(st, 'uTime', state.time);
    set.f(st, 'uPixelRatio', view.dpr);
    set.f(st, 'uIntro', intro);
    gl.drawArrays(gl.POINTS, 0, STARS);

    gl.disable(gl.BLEND);
    gl.enable(gl.DEPTH_TEST);
    gl.depthFunc(gl.LEQUAL);
    gl.depthMask(true);
    gl.enable(gl.CULL_FACE);
    gl.cullFace(gl.BACK);
    const gp = programs.gem;
    useProgram(gp, layouts.gem);
    set.m4(gp, 'uViewProj', M.viewProj);
    set.m4(gp, 'uModel', M.model);
    set.v3(gp, 'uCamPos', eye);
    set.f(gp, 'uTime', state.time);
    if (sink > 0.002) gl.drawArrays(gl.TRIANGLES, 0, gem.count);
    gl.disable(gl.CULL_FACE);

    gl.enable(gl.BLEND);
    gl.blendFunc(gl.ONE, gl.ONE);
    gl.depthMask(false);
    const vx = programs.vortex;
    useProgram(vx, layouts.vortex);
    set.m4(vx, 'uViewProj', M.viewProj);
    set.f(vx, 'uTime', state.time);
    set.f(vx, 'uIntro', STILL ? 1 : state.intro);
    // Particles near the lens get big as the camera dives; keep them small
    // enough that the dive never turns into a fill-rate spike.
    set.f(vx, 'uSize', view.h * 0.024 * view.dpr * lerp(1, 0.75, p));
    set.f(vx, 'uMaxSize', 18 * view.dpr);
    set.v2(vx, 'uMouse', state.mouseNdc[0], state.mouseNdc[1]);
    set.f(vx, 'uMouseForce', state.force);
    set.f(vx, 'uAspect', aspect);
    gl.drawArrays(gl.POINTS, 0, drawCount);

    const sp = programs.sparks;
    useProgram(sp, layouts.sparks);
    set.m4(sp, 'uViewProj', M.viewProj);
    set.m4(sp, 'uModel', M.model);
    set.f(sp, 'uTime', state.time);
    set.f(sp, 'uPixelRatio', view.dpr);
    set.f(sp, 'uIntro', pop * sink);
    if (sink > 0.002) gl.drawArrays(gl.POINTS, 0, gem.sparks.length / 4);
  }

  /* ------------------------------------------------------------------ loop */
  let running = false;
  let started = false;
  let rafId = 0;
  let last = 0;
  let inView = true;
  let samples = 0;
  let sampleTime = 0;

  function frame(now) {
    rafId = requestAnimationFrame(frame);
    const dt = clamp((now - last) / 1000, 0, 1 / 20);
    last = now;
    try {
      adapt(dt);
      render(dt);
    } catch (err) {
      crash(err);
    }
  }

  // Adaptive quality: below ~28 fps, drop resolution, then particles. (30 fps is
  // left alone: that is iOS Low Power Mode's cap, not a slow GPU.) Runs before
  // the frame is drawn, because resizing the canvas clears it.
  function adapt(dt) {
    if (state.intro < 1 || view.quality <= 0.55) return;
    samples += 1;
    sampleTime += dt;
    if (samples < 90) return;
    if (sampleTime / samples > 1 / 28) {
      view.quality -= 0.15;
      if (view.quality < 0.8) drawCount = Math.floor(PARTICLES * 0.6);
      resize();
    }
    samples = 0;
    sampleTime = 0;
  }

  function start() {
    if (running || STILL || !started) return;
    running = true;
    last = performance.now();
    rafId = requestAnimationFrame(frame);
  }

  function stop() {
    running = false;
    cancelAnimationFrame(rafId);
  }

  // A GL call threw (a driver quirk) or a lost context never came back: stop
  // for good and show the static scene, instead of failing on every frame.
  let dead = false;
  function crash(err, early = false) {
    dead = true;
    stop();
    started = false;
    clearOverlays();
    fail(err, early);
  }

  const sync = () => (inView && !document.hidden ? start() : stop());

  // An inline script in home.html already gave the hero its taller dive height
  // before the first paint; this only covers pages rendered without it.
  if (!STILL) hero.classList.add('is-animated');

  if ('IntersectionObserver' in window) {
    new IntersectionObserver((entries) => {
      inView = entries.some((e) => e.isIntersecting);
      sync();
    }).observe(hero);
  }
  document.addEventListener('visibilitychange', sync);

  // Until the first frame, begin() measures and sizes everything itself.
  const onResize = () => {
    if (!started || gl.isContextLost()) return;
    try {
      resize();
      // Resizing the canvas clears it: draw again before the browser shows it.
      render(0);
    } catch (err) {
      crash(err);
    }
  };
  if ('ResizeObserver' in window) {
    const observer = new ResizeObserver(onResize);
    observer.observe(canvas);
    observer.observe(hero);
  } else {
    window.addEventListener('resize', onResize);
  }

  if (FINE_POINTER && !STILL) {
    window.addEventListener('pointermove', (event) => {
      pointer.x = event.clientX;
      pointer.y = event.clientY;
      pointer.active = true;
    }, { passive: true });
    document.documentElement.addEventListener('mouseleave', () => {
      pointer.active = false;
    });
  }

  // A lost context (GPU reset, a mobile tab in the background) usually comes
  // back: preventDefault asks for that. Meanwhile keep the dive layout, show
  // the CSS scene, and rebuild on restore. Give up if it is still lost a few
  // seconds after the page is visible.
  let lostTimer = 0;
  const watchLost = () => {
    clearTimeout(lostTimer);
    if (dead || !gl.isContextLost() || document.hidden) return;
    lostTimer = setTimeout(() => {
      if (gl.isContextLost()) crash();
    }, 3000);
  };
  canvas.addEventListener('webglcontextlost', (event) => {
    event.preventDefault();
    stop();
    started = false;
    hero.classList.remove('is-ready', 'is-settled');
    clearOverlays();
    watchLost();
  });
  document.addEventListener('visibilitychange', watchLost);
  canvas.addEventListener('webglcontextrestored', () => {
    clearTimeout(lostTimer);
    if (dead) return;
    try {
      DERIVATIVES = enableExtensions();
      createPrograms();
      createBuffers();
    } catch (err) {
      crash(err);
      return;
    }
    generation += 1;
    begin();
  });

  // Wait for the shaders without blocking: poll once a frame (instant when the
  // browser lacks parallel compilation), then draw the first frame and go.
  // A restore starts a new generation, so a wait left over from before the
  // loss stops instead of running alongside.
  let generation = 0;
  function begin(gen = generation) {
    if (dead || gen !== generation || gl.isContextLost()) return;
    if (!programList.every(isCompiled)) {
      requestAnimationFrame(() => begin(gen));
      return;
    }
    try {
      programList.forEach(finishProgram);
      started = true;
      resize();
      // Reloaded mid-dive: start the scene where the page is, not at the top.
      state.p = state.targetP = readScroll();
      render(0);
    } catch (err) {
      crash(err, true);
      return;
    }
    hero.classList.add('is-ready');
    setTimeout(() => {
      if (started) hero.classList.add('is-settled');
    }, 1800);
    sync();
  }
  begin();
  }
})();
