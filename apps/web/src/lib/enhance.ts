/**
 * Settings › Reader › Enhance low-resolution pages: a 2× upscale with contrast-adaptive
 * sharpening (the approach of AMD FidelityFX CAS, which supports upscaling), run on the GPU
 * through WebGL2. No model file and nothing leaves the device. Line art comes out crisper
 * than the browser's own scaling without the halos of a plain unsharp mask.
 *
 * Only pages smaller than they're shown are enhanced, and anything that can't run (no
 * WebGL2, a page whose pixels can't be read) shows the original.
 */

export const READER_ENHANCE = 'readerEnhance';

/** The enhanced side never goes past this, so a large scan can't exhaust GPU memory. */
const MAX_SIDE = 4096;
const CACHE_LIMIT = 40;

/**
 * Whether a page is worth enhancing: it is shown larger than its own pixels. `shownWidth` is
 * in CSS pixels and `dpr` the screen's device-pixel ratio.
 */
export function shouldEnhance(
  naturalWidth: number,
  naturalHeight: number,
  shownWidth: number,
  dpr = 1,
): boolean {
  if (naturalWidth <= 0 || naturalHeight <= 0 || shownWidth <= 0) return false;
  if (naturalWidth * 2 > MAX_SIDE || naturalHeight * 2 > MAX_SIDE) return false;
  return naturalWidth < shownWidth * dpr * 0.95;
}

const VERTEX = `#version 300 es
in vec2 position;
out vec2 uv;
void main() {
  uv = position * 0.5 + 0.5;
  uv.y = 1.0 - uv.y;
  gl_Position = vec4(position, 0.0, 1.0);
}`;

// Contrast-adaptive sharpening over a bilinear 2x upscale. Sampling the source at output
// pixel offsets gives the 3x3 neighbourhood; the sharpening weight shrinks where the local
// contrast is already high, which is what keeps it from ringing around ink lines.
const FRAGMENT = `#version 300 es
precision highp float;
uniform sampler2D image;
uniform vec2 step;
uniform float sharpness;
in vec2 uv;
out vec4 color;
void main() {
  vec3 a = texture(image, uv + vec2(-step.x, -step.y)).rgb;
  vec3 b = texture(image, uv + vec2(0.0, -step.y)).rgb;
  vec3 c = texture(image, uv + vec2(step.x, -step.y)).rgb;
  vec3 d = texture(image, uv + vec2(-step.x, 0.0)).rgb;
  vec3 e = texture(image, uv).rgb;
  vec3 f = texture(image, uv + vec2(step.x, 0.0)).rgb;
  vec3 g = texture(image, uv + vec2(-step.x, step.y)).rgb;
  vec3 h = texture(image, uv + vec2(0.0, step.y)).rgb;
  vec3 i = texture(image, uv + vec2(step.x, step.y)).rgb;
  vec3 mn = min(min(min(d, e), min(f, b)), h);
  vec3 mx = max(max(max(d, e), max(f, b)), h);
  mn += min(min(min(a, c), min(g, i)), mn);
  mx += max(max(max(a, c), max(g, i)), mx);
  vec3 amp = sqrt(clamp(min(mn, 2.0 - mx) / max(mx, vec3(1e-4)), 0.0, 1.0));
  vec3 w = amp * (-1.0 / mix(8.0, 5.0, sharpness));
  vec3 sharpened = ((b + d + f + h) * w + e) / (1.0 + 4.0 * w);
  color = vec4(clamp(sharpened, 0.0, 1.0), 1.0);
}`;

function compile(gl: WebGL2RenderingContext, type: number, source: string) {
  const shader = gl.createShader(type);
  if (!shader) throw new Error('shader');
  gl.shaderSource(shader, source);
  gl.compileShader(shader);
  if (!gl.getShaderParameter(shader, gl.COMPILE_STATUS)) throw new Error('shader');
  return shader;
}

interface SharedWebGLPipeline {
  canvas: HTMLCanvasElement;
  gl: WebGL2RenderingContext;
  program: WebGLProgram;
  texture: WebGLTexture;
  imageLoc: WebGLUniformLocation | null;
  stepLoc: WebGLUniformLocation | null;
  sharpnessLoc: WebGLUniformLocation | null;
}

let sharedPipeline: SharedWebGLPipeline | null = null;
let renderQueue: Promise<void> = Promise.resolve();

function getSharedPipeline(): SharedWebGLPipeline | null {
  if (sharedPipeline && !sharedPipeline.gl.isContextLost()) {
    return sharedPipeline;
  }
  sharedPipeline = null;
  if (typeof document === 'undefined') return null;

  const canvas = document.createElement('canvas');
  canvas.addEventListener(
    'webglcontextlost',
    (event) => {
      event.preventDefault();
      if (sharedPipeline?.canvas === canvas) sharedPipeline = null;
    },
    false,
  );
  const gl = canvas.getContext('webgl2', {
    preserveDrawingBuffer: true,
    premultipliedAlpha: false,
  });
  if (!gl) return null;

  try {
    const program = gl.createProgram();
    if (!program) return null;
    const vs = compile(gl, gl.VERTEX_SHADER, VERTEX);
    const fs = compile(gl, gl.FRAGMENT_SHADER, FRAGMENT);
    gl.attachShader(program, vs);
    gl.attachShader(program, fs);
    gl.linkProgram(program);
    gl.deleteShader(vs);
    gl.deleteShader(fs);
    if (!gl.getProgramParameter(program, gl.LINK_STATUS)) return null;
    gl.useProgram(program);

    const buffer = gl.createBuffer();
    gl.bindBuffer(gl.ARRAY_BUFFER, buffer);
    gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 1, -1, -1, 1, 1, 1]), gl.STATIC_DRAW);
    const position = gl.getAttribLocation(program, 'position');
    gl.enableVertexAttribArray(position);
    gl.vertexAttribPointer(position, 2, gl.FLOAT, false, 0, 0);

    const texture = gl.createTexture();
    if (!texture) return null;
    gl.bindTexture(gl.TEXTURE_2D, texture);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);

    sharedPipeline = {
      canvas,
      gl,
      program,
      texture,
      imageLoc: gl.getUniformLocation(program, 'image'),
      stepLoc: gl.getUniformLocation(program, 'step'),
      sharpnessLoc: gl.getUniformLocation(program, 'sharpness'),
    };
    return sharedPipeline;
  } catch {
    sharedPipeline = null;
    return null;
  }
}

/** Renders the enhanced page to a blob using a shared serialized WebGL2 context, or null when unavailable. */
function render(img: HTMLImageElement): Promise<Blob | null> {
  const width = img.naturalWidth * 2;
  const height = img.naturalHeight * 2;
  const run = async (): Promise<Blob | null> => {
    const pipeline = getSharedPipeline();
    if (!pipeline) return null;
    const { canvas, gl, program, texture, imageLoc, stepLoc, sharpnessLoc } = pipeline;
    canvas.width = width;
    canvas.height = height;
    gl.useProgram(program);
    gl.bindTexture(gl.TEXTURE_2D, texture);
    // Throws for a cross-origin image the server didn't allow: the page stays as it is.
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, img);
    gl.uniform1i(imageLoc, 0);
    // One output pixel, in the source's texture coordinates.
    gl.uniform2f(stepLoc, 1 / width, 1 / height);
    gl.uniform1f(sharpnessLoc, 0.6);
    gl.viewport(0, 0, width, height);
    gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
    if (gl.getError() !== gl.NO_ERROR || gl.isContextLost()) {
      if (gl.isContextLost()) sharedPipeline = null;
      return null;
    }
    return await new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, 'image/webp', 0.95));
  };

  const result = renderQueue.then(run, run);
  renderQueue = result.then(
    () => undefined,
    () => undefined,
  );
  return result;
}

const cache = new Map<string, Promise<string | null>>();
const activeLeases = new Map<string, number>();
const pendingRevoke = new Set<string>();

function revokeIfUnused(url: string): void {
  if ((activeLeases.get(url) ?? 0) > 0) {
    pendingRevoke.add(url);
    return;
  }
  pendingRevoke.delete(url);
  URL.revokeObjectURL(url);
}

/** Marks an enhanced blob URL as actively displayed by a mounted component so eviction won't revoke it. */
export function retainEnhancedPageUrl(url: string): void {
  activeLeases.set(url, (activeLeases.get(url) ?? 0) + 1);
}

/** Releases a display lease on an enhanced blob URL, revoking it if it was already evicted from cache. */
export function releaseEnhancedPageUrl(url: string): void {
  const next = (activeLeases.get(url) ?? 0) - 1;
  if (next > 0) {
    activeLeases.set(url, next);
    return;
  }
  activeLeases.delete(url);
  if (pendingRevoke.has(url)) {
    pendingRevoke.delete(url);
    URL.revokeObjectURL(url);
  }
}

/**
 * An object URL of the enhanced page, cached by the page's URL, or null to keep showing
 * the original. The oldest cached pages are released as new ones come in (deferring
 * revocation while still leased by a mounted page). Failures are not cached.
 */
export function enhancedPageUrl(img: HTMLImageElement): Promise<string | null> {
  const key = img.currentSrc || img.src;
  const cached = cache.get(key);
  if (cached) return cached;
  const job = render(img)
    .then((blob) => (blob ? URL.createObjectURL(blob) : null))
    .catch(() => null)
    .then((url) => {
      if (!url && cache.get(key) === job) {
        cache.delete(key);
      }
      return url;
    });
  cache.set(key, job);
  if (cache.size > CACHE_LIMIT) {
    const [oldestKey, oldest] = cache.entries().next().value!;
    cache.delete(oldestKey);
    void oldest.then((url) => {
      if (url) revokeIfUnused(url);
    });
  }
  return job;
}
