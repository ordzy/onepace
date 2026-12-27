/*
 * One Pace adaptation of Ambient light for YouTube (ambientlight.js,
 * projector-webgl.js, projector-shadow.js and projector-2d.js).
 * https://github.com/WesselKroos/youtube-ambilight/tree/361741a1842a4fcb9253b036a2f07c1e3391c019/src/scripts/libs
 * SDR, all directions enabled, no crop or temporal blending.
 *
 * MIT License
 *
 * Copyright (c) 2017 Wessel Kroos
 *
 * Permission is hereby granted, free of charge, to any person obtaining a copy
 * of this software and associated documentation files (the "Software"), to deal
 * in the Software without restriction, including without limitation the rights
 * to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
 * copies of the Software, and to permit persons to whom the Software is
 * furnished to do so, subject to the following conditions:
 *
 * The above copyright notice and this permission notice shall be included in all
 * copies or substantial portions of the Software.
 *
 * THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
 * IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
 * FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
 * AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
 * LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
 * OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
 * SOFTWARE.
 */
class AmbientProjector {
  // resizeCanvasses with the extension's 100% resolution and 12% edge size.
  static geometry(width, height, blur, spread, fitX, fitY) {
    const edge = 12;
    const innerStrength = 2;
    const outerSteps = Math.round(spread / edge);
    const levels = outerSteps + innerStrength + 1;
    let pMinSize = blur >= 20 ? 128 : blur >= 10 ? 192 : 256;
    if (spread > 200) pMinSize /= 2;
    const pScale = Math.min(0.5, Math.max(pMinSize / width, pMinSize / height),
      1024 / width, 1024 / height);
    const w = Math.ceil(width * pScale);
    const h = Math.ceil(height * pScale);
    // On tall or ultrawide screens, place the end of the fade a quarter
    // of a margin beyond the viewport. Keep zero spread as blur only.
    const minStep = fit => outerSteps ? (fit - 1) * 1.25 / outerSteps : 0;
    const stepX = Math.max(edge / 100 * Math.max(1, h / w), minStep(fitX));
    const stepY = Math.max(edge / 100 * Math.max(1, w / h), minStep(fitY));
    const scales = [];
    for (let i = 0; i < levels; i++) {
      const pos = i - innerStrength;
      const x = 1 + stepX * pos;
      const y = 1 + stepY * pos;
      if (x > 1 / w && y > 1 / h) scales.push({ x, y });
    }
    const { x, y } = scales[scales.length - 1];
    const blurScale = blur > 1 ? 2 : 1;
    const blurPx = blur * (h / 512) * 1.275;
    const bound = Math.max(1, Math.ceil(blurPx * 2.64));
    return { w, h, scales, x, y, stepX, stepY, blurScale, blurPx, bound };
  }

  // ProjectorShadow's two 256-step gradients, with the symmetric stops paired.
  static shadow({ x, y }) {
    const mask = document.createElement('canvas');
    mask.width = mask.height = 512;
    const ctx = mask.getContext('2d');
    const easing = 16 / (35 * 0.64);
    const round = n => Math.round(n * 10000) / 10000;
    for (const horizontal of [false, true]) {
      const scale = horizontal ? x : y;
      const edge = (scale - 1) / 2 / scale;
      const fade = edge * (1 - 0.15);
      const gradient = ctx.createLinearGradient(0, 0, horizontal ? 512 : 0, horizontal ? 0 : 512);
      for (let i = 0; i <= 256; i++) {
        const p = i / 256;
        const offset = fade * (1 - round(p));
        const color = 'rgba(0,0,0,' + round(Math.pow(p, easing)) + ')';
        gradient.addColorStop(round(offset), color);
        gradient.addColorStop(round(1 - offset), color);
      }
      ctx.fillStyle = gradient;
      ctx.fillRect(0, 0, 512, 512);
    }
    return mask;
  }

  constructor(canvas) {
    this.canvas = canvas;
  }

  initialize() {
    // A canvas cannot switch context types. Only allocate the 2D surfaces
    // if WebGL isn't available or the video can't be sampled by a shader.
    let gl;
    try {
      gl = this.canvas.getContext('webgl2', { antialias: false, depth: false, stencil: false });
      if (gl) this.gpu = this.createProjector(gl);
    } catch (error) {
      console.warn('Ambient WebGL unavailable', error);
    }
    if (!this.gpu) this.useCanvas(Boolean(gl));
  }

  createProjector(gl) {
    const program = fragment => {
      const result = gl.createProgram();
      const attach = (type, source) => {
        const shader = gl.createShader(type);
        gl.shaderSource(shader, source);
        gl.compileShader(shader);
        gl.attachShader(result, shader);
        gl.deleteShader(shader);
      };
      attach(gl.VERTEX_SHADER, `#version 300 es
        layout(location=0) in vec2 position;
        out vec2 uv;
        void main() {
          uv = position * .5 + .5;
          gl_Position = vec4(position, 0., 1.);
        }`);
      attach(gl.FRAGMENT_SHADER, `#version 300 es
        precision highp float;
        in vec2 uv;
        uniform sampler2D image;
        out vec4 color;
        ` + fragment);
      gl.linkProgram(result);
      if (!gl.getProgramParameter(result, gl.LINK_STATUS)) throw Error(gl.getProgramInfoLog(result));
      return result;
    };

    // Work in units of the fitted video. Only the visible part of the
    // projection and a small border for the blur need a backing texture.
    const projection = program(`
      uniform vec2 extent, fScale, fScaleStep, footprint;
      void main() {
        vec2 p = (uv - .5) * extent * vec2(1., -1.);
        vec2 edge = fScale - 2. * abs(p);
        if (min(edge.x, edge.y) < 0.) { color = vec4(0.); return; }
        vec2 layer = edge / fScaleStep;
        vec2 scale = max(vec2(.001), fScale - floor(min(layer.x, layer.y)) * fScaleStep);
        vec2 center = .5 + p / scale;
        // Filter a footprint of the original frame without generating a
        // full-resolution mip chain for the small number of visible pixels.
        vec2 d = footprint / scale;
        vec3 rgb = (texture(image, center + d).rgb + texture(image, center - d).rgb
                  + texture(image, center + vec2(d.x, -d.y)).rgb
                  + texture(image, center + vec2(-d.x, d.y)).rgb) * .25;
        // Same horizontal and vertical falloff as the canvas shadow mask.
        vec2 fade = max(.85 * (fScale - 1.), vec2(.0001));
        vec2 opacity = 1. - pow(clamp(1. - edge / fade, 0., 1.), vec2(16. / (35. * .64)));
        // At zero spread the original shadow stops coincide at each end.
        if (fScale.x == 1.) opacity = p + .5;
        float alpha = opacity.x * opacity.y;
        color = vec4(rgb * alpha, alpha);
      }`);
    const blur = program(`
      uniform vec2 direction;
      uniform vec2 taps[6];
      void main() {
        vec4 sum = texture(image, uv) * taps[0].y;
        for (int i = 1; i < 6; ++i) {
          if (taps[i].y == 0.) break;
          vec2 d = direction * taps[i].x;
          sum += (texture(image, uv + d) + texture(image, uv - d)) * taps[i].y;
        }
        color = sum;
      }`);
    const location = name => gl.getUniformLocation(projection, name);
    const direction = gl.getUniformLocation(blur, 'direction');
    const taps = gl.getUniformLocation(blur, 'taps[0]');
    const target = gl.TEXTURE_2D;
    const texture = () => {
      const tex = gl.createTexture();
      gl.bindTexture(target, tex);
      gl.texParameteri(target, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
      gl.texParameteri(target, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
      gl.texParameteri(target, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
      gl.texParameteri(target, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
      return tex;
    };
    const source = texture();
    const surfaces = [0, 1].map(() => ({ texture: texture(), fbo: gl.createFramebuffer() }));
    gl.bindBuffer(gl.ARRAY_BUFFER, gl.createBuffer());
    gl.vertexAttribPointer(0, 2, gl.FLOAT, false, 0, 0);
    gl.enableVertexAttribArray(0);
    let width, height, sigma;
    const pass = (framebuffer, input) => {
      gl.bindFramebuffer(gl.FRAMEBUFFER, framebuffer);
      gl.bindTexture(target, input);
      gl.clear(gl.COLOR_BUFFER_BIT);
      gl.drawArrays(gl.TRIANGLE_STRIP, 0, 10);
    };
    return {
      resize: (layout, pictureWidth, pictureHeight, clientWidth, clientHeight) => {
        const { w, h, x, y, stepX, stepY, blurPx, blurScale, bound } = layout;
        // A broader blur can use a smaller surface with the same screen radius.
        const down = Math.max(blurScale, blurPx / 3.5);
        sigma = blurPx / down;
        const pad = Math.ceil(bound / down);
        width = Math.ceil(Math.min(w * x, w * clientWidth / pictureWidth) / down) + 2 * pad;
        height = Math.ceil(Math.min(h * y, h * clientHeight / pictureHeight) / down) + 2 * pad;
        const extentX = width * down / w, extentY = height * down / h;
        this.canvas.width = width;
        this.canvas.height = height;
        this.canvas.style.width = pictureWidth * extentX + 'px';
        this.canvas.style.height = pictureHeight * extentY + 'px';
        gl.viewport(0, 0, width, height);
        gl.useProgram(projection);
        gl.uniform2f(location('extent'), extentX, extentY);
        gl.uniform2f(location('fScale'), x, y);
        gl.uniform2f(location('fScaleStep'), stepX, stepY);
        gl.uniform2f(location('footprint'), .25 * down / w, .25 * down / h);
        // Draw a ring. The center behind the opaque video stays empty.
        const innerX = Math.max(0, (w / down - 2 * pad) / width);
        const innerY = Math.max(0, (h / down - 2 * pad) / height);
        const vertices = [];
        for (const [a, b] of [[-1,-1], [1,-1], [1,1], [-1,1], [-1,-1]]) {
          vertices.push(a, b, a * innerX, b * innerY);
        }
        gl.bufferData(gl.ARRAY_BUFFER, new Float32Array(vertices), gl.STATIC_DRAW);
        if (!sigma) return;
        gl.useProgram(blur);
        gl.uniform2fv(taps, AmbientProjector.kernel(sigma));
        for (const surface of surfaces) {
          gl.bindTexture(target, surface.texture);
          gl.texImage2D(target, 0, gl.RGBA, width, height, 0, gl.RGBA, gl.UNSIGNED_BYTE, null);
          gl.bindFramebuffer(gl.FRAMEBUFFER, surface.fbo);
          gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, target, surface.texture, 0);
          if (gl.checkFramebufferStatus(gl.FRAMEBUFFER) !== gl.FRAMEBUFFER_COMPLETE) {
            throw Error('Incomplete ambient framebuffer');
          }
        }
      },
      release: () => {
        if (gl.isContextLost()) return;
        for (const tex of [source, surfaces[0].texture, surfaces[1].texture]) {
          gl.bindTexture(target, tex);
          gl.texImage2D(target, 0, gl.RGBA, 1, 1, 0, gl.RGBA, gl.UNSIGNED_BYTE, null);
        }
      },
      draw: video => {
        if (gl.isContextLost()) return false;
        gl.bindTexture(target, source);
        gl.texImage2D(target, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, video);
        gl.useProgram(projection);
        pass(sigma ? surfaces[0].fbo : null, source);
        if (sigma) {
          gl.useProgram(blur);
          gl.uniform2f(direction, 1 / width, 0);
          pass(surfaces[1].fbo, surfaces[0].texture);
          gl.uniform2f(direction, 0, 1 / height);
          pass(null, surfaces[1].texture);
        }
        return true;
      }
    };
  }

  // Combine adjacent Gaussian weights into one bilinear sample per pair.
  static kernel(sigma) {
    const taps = new Float32Array(12);
    const weight = i => Math.exp(-.5 * (i / sigma) ** 2);
    taps[1] = 1;
    let total = 1;
    for (let i = 1; i <= Math.ceil(2.64 * sigma); i += 2) {
      const a = weight(i), b = weight(i + 1);
      if (a + b < 1e-6) break;
      taps[i + 1] = i + b / (a + b);
      taps[i + 2] = a + b;
      total += 2 * (a + b);
    }
    for (let i = 1; i < taps.length; i += 2) taps[i] /= total;
    return taps;
  }

  useCanvas(replace) {
    if (replace) {
      const replacement = this.canvas.cloneNode(false);
      this.canvas.replaceWith(replacement);
      this.canvas = replacement;
    }
    this.output = this.canvas.getContext('2d');
    this.buffer = document.createElement('canvas');
    this.source = this.buffer.getContext('2d', { alpha: false });
    // Composite Projector2d's stack from largest to smallest in one surface.
    this.gpu = null;
    this.surface = document.createElement('canvas');
    this.stack = this.surface.getContext('2d');
    this.layout = null;
  }

  resizeCanvas(layout, pictureWidth, pictureHeight) {
    const { w, h, x, y, blurScale, blurPx, bound } = layout;
    this.buffer.width = w * 2;
    this.buffer.height = h * 2;
    this.surface.width = Math.floor(w * x);
    this.surface.height = Math.floor(h * y);
    this.mask = AmbientProjector.shadow(layout);
    this.canvas.width = Math.floor((this.surface.width + bound * 2) / blurScale);
    this.canvas.height = Math.floor((this.surface.height + bound * 2) / blurScale);
    this.output.globalCompositeOperation = 'copy';
    if ('filter' in this.output) this.output.filter = 'blur(' + blurPx / blurScale + 'px)';
    const style = this.canvas.style;
    style.width = pictureWidth * (x + 2 * bound / w) + 'px';
    style.height = pictureHeight * (y + 2 * bound / h) + 'px';
    if (!('filter' in this.output)) style.filter = 'blur(' + blurPx * pictureHeight / h + 'px)';
  }

  release() {
    if (!this.layout) return;
    this.layout = null;
    this.gpu?.release();
    if (this.buffer) this.buffer.width = this.surface.width = 1;
    this.canvas.width = 1;
  }

  draw(video, blur, spread) {
    const { videoWidth: width, videoHeight: height, clientWidth, clientHeight } = video;
    if (!width || !height || !clientWidth || !clientHeight) return false;
    const fit = Math.min(clientWidth / width, clientHeight / height);
    const pictureWidth = width * fit;
    const pictureHeight = height * fit;
    if (clientWidth - pictureWidth < 1 && clientHeight - pictureHeight < 1) return false;

    const last = this.layout;
    try {
      if (!last || width !== last.width || height !== last.height || blur !== last.blur ||
          spread !== last.spread || clientWidth !== last.clientWidth || clientHeight !== last.clientHeight) {
        const layout = AmbientProjector.geometry(width, height, blur, spread,
          clientWidth / pictureWidth, clientHeight / pictureHeight);
        if (layout.x === 1 && layout.y === 1 && !blur) return false;
        if (!this.gpu && !this.output) this.initialize();
        if (this.gpu) this.gpu.resize(layout, pictureWidth, pictureHeight, clientWidth, clientHeight);
        else this.resizeCanvas(layout, pictureWidth, pictureHeight);
        this.layout = { ...layout, width, height, blur, spread, clientWidth, clientHeight };
      }
      if (!this.gpu) return this.drawCanvas(video);
      if (this.gpu.draw(video)) return true;
    } catch (error) {
      if (!this.gpu) throw error;
    }
    // Recover from context loss and from video retries that lack CORS.
    this.useCanvas(true);
    return this.draw(video, blur, spread);
  }

  drawCanvas(video) {
    const { scales, x, y, bound, blurScale } = this.layout;
    this.source.drawImage(video, 0, 0, this.buffer.width, this.buffer.height);
    const { width: sw, height: sh } = this.surface;
    this.stack.globalCompositeOperation = 'source-over';
    for (let i = scales.length - 1; i >= 0; i--) {
      const dw = sw * scales[i].x / x;
      const dh = sh * scales[i].y / y;
      this.stack.drawImage(this.buffer, (sw - dw) / 2, (sh - dh) / 2, dw, dh);
    }
    this.stack.globalCompositeOperation = 'destination-out';
    this.stack.drawImage(this.mask, 0, 0, sw, sh);
    const pad = Math.floor(bound / blurScale);
    this.output.drawImage(this.surface, pad, pad, this.canvas.width - 2 * pad, this.canvas.height - 2 * pad);
    return true;
  }
}
