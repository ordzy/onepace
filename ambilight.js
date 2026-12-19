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
  static geometry(width, height, blur, spread) {
    const edge = 12;
    const innerStrength = 2;
    const levels = Math.round(spread / edge) + innerStrength + 1;
    let pMinSize = blur >= 20 ? 128 : blur >= 10 ? 192 : 256;
    if (spread > 200) pMinSize /= 2;
    const pScale = Math.min(0.5, Math.max(pMinSize / width, pMinSize / height),
      1024 / width, 1024 / height);
    const w = Math.ceil(width * pScale);
    const h = Math.ceil(height * pScale);
    const stepX = edge / 100 * Math.max(1, h / w);
    const stepY = edge / 100 * Math.max(1, w / h);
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
    this.output = canvas.getContext('2d');
    this.buffer = document.createElement('canvas');
    this.source = this.buffer.getContext('2d', { alpha: false });
    this.surface = document.createElement('canvas');
    try {
      const gl = this.surface.getContext('webgl2', { antialias: false, depth: false });
      if (gl) this.gpu = this.createProjector(gl);
    } catch {
      // A rejected shader or unavailable context must never block playback.
    }
    if (!this.gpu) this.useCanvas();
  }

  createProjector(gl) {
    const program = gl.createProgram();
    const attach = (type, source) => {
      const shader = gl.createShader(type);
      gl.shaderSource(shader, source);
      gl.compileShader(shader);
      gl.attachShader(program, shader);
      gl.deleteShader(shader);
    };
    attach(gl.VERTEX_SHADER, `
      attribute vec2 vPosition;
      varying vec2 fUV;
      void main() {
        fUV = (vPosition * vec2(1., -1.) + 1.) / 2.;
        gl_Position = vec4(vPosition, 0., 1.);
      }`);
    // multiTexture for one opaque frame. The outermost containing edge
    // determines the visible projector at each pixel in a single pass.
    attach(gl.FRAGMENT_SHADER, `
      precision highp float;
      varying vec2 fUV;
      uniform sampler2D textureSampler;
      uniform sampler2D shadowSampler;
      uniform vec2 fScale;
      uniform vec2 fScaleStep;
      void main() {
        vec2 direction = ceil(fUV * 2.) - 1.;
        vec2 iUV = ((direction - fUV) * fScale) / ((direction - .5) * fScaleStep);
        float i = floor(min(iUV.x, iUV.y));
        vec2 scaledUV = (fUV - .5) * (fScale / (fScale - fScaleStep * i));
        vec3 ambientlight = texture2D(textureSampler, .5 + scaledUV, 1.).rgb;
        float shadowAlpha = texture2D(shadowSampler, fUV).a;
        float alpha = 1.0 - shadowAlpha;
        gl_FragColor = vec4(ambientlight * alpha, alpha);
      }`);
    gl.linkProgram(program);
    if (!gl.getProgramParameter(program, gl.LINK_STATUS)) throw Error(gl.getProgramInfoLog(program));
    gl.useProgram(program);
    const position = gl.getAttribLocation(program, 'vPosition');
    gl.bindBuffer(gl.ARRAY_BUFFER, gl.createBuffer());
    gl.vertexAttribPointer(position, 2, gl.FLOAT, false, 0, 0);
    gl.enableVertexAttribArray(position);

    const uniform = name => gl.getUniformLocation(program, name);
    const scale = uniform('fScale');
    const step = uniform('fScaleStep');
    const target = gl.TEXTURE_2D;
    for (const unit of [0, 1]) {
      gl.activeTexture(gl.TEXTURE0 + unit);
      gl.bindTexture(target, gl.createTexture());
      gl.texParameteri(target, gl.TEXTURE_MIN_FILTER, unit ? gl.LINEAR_MIPMAP_LINEAR : gl.LINEAR);
      gl.texParameteri(target, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
      gl.texParameteri(target, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
      gl.texParameteri(target, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
      gl.uniform1i(uniform(unit ? 'textureSampler' : 'shadowSampler'), unit);
    }
    const anisotropy = gl.getExtension('EXT_texture_filter_anisotropic');
    if (anisotropy) {
      gl.texParameterf(target, anisotropy.TEXTURE_MAX_ANISOTROPY_EXT,
        Math.min(16, gl.getParameter(anisotropy.MAX_TEXTURE_MAX_ANISOTROPY_EXT)));
    }
    const upload = image => gl.texImage2D(target, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, image);
    return {
      resize: ({ x, y, stepX, stepY }, mask) => {
        gl.viewport(0, 0, gl.drawingBufferWidth, gl.drawingBufferHeight);
        gl.uniform2f(scale, x, y);
        gl.uniform2f(step, stepX, stepY);
        gl.activeTexture(gl.TEXTURE0);
        upload(mask);
        gl.activeTexture(gl.TEXTURE1);
      },
      // updateCrop for a centered player. Only shade the visible margins
      // and enough pixels on either side for the blur kernel.
      crop: (outerX, outerY, innerX, innerY) => {
        const vertices = [];
        for (const [x, y] of [[-1,-1], [1,-1], [1,1], [-1,1], [-1,-1]]) {
          vertices.push(x * outerX, y * outerY, x * innerX, y * innerY);
        }
        gl.clear(gl.COLOR_BUFFER_BIT);
        gl.bufferData(gl.ARRAY_BUFFER, new Float32Array(vertices), gl.STATIC_DRAW);
      },
      draw: () => {
        if (gl.isContextLost()) return false;
        upload(this.buffer);
        gl.generateMipmap(target);
        gl.drawArrays(gl.TRIANGLE_STRIP, 0, 10);
        return true;
      }
    };
  }

  useCanvas() {
    // Composite Projector2d's stack from largest to smallest in one surface.
    this.gpu = null;
    this.surface = document.createElement('canvas');
    this.stack = this.surface.getContext('2d');
    this.layout = null;
  }

  resize(width, height, blur, spread) {
    const layout = AmbientProjector.geometry(width, height, blur, spread);
    const { w, h, x, y, blurScale, blurPx, bound } = layout;
    this.buffer.width = w * 2;
    this.buffer.height = h * 2;
    this.surface.width = Math.floor(w * x);
    this.surface.height = Math.floor(h * y);
    this.mask = AmbientProjector.shadow(layout);
    this.gpu?.resize(layout, this.mask);
    this.canvas.width = Math.floor((this.surface.width + bound * 2) / blurScale);
    this.canvas.height = Math.floor((this.surface.height + bound * 2) / blurScale);
    this.output.globalCompositeOperation = 'copy';
    if ('filter' in this.output) this.output.filter = 'blur(' + blurPx / blurScale + 'px)';
    this.layout = { ...layout, width, height, blur, spread };
  }

  draw(video, blur, spread) {
    const { videoWidth: width, videoHeight: height, clientWidth, clientHeight } = video;
    if (!width || !height || !clientWidth || !clientHeight) return false;
    const fit = Math.min(clientWidth / width, clientHeight / height);
    const pictureWidth = width * fit;
    const pictureHeight = height * fit;
    if (clientWidth - pictureWidth < 1 && clientHeight - pictureHeight < 1) return false;

    const last = this.layout;
    if (!last || width !== last.width || height !== last.height || blur !== last.blur || spread !== last.spread) {
      this.resize(width, height, blur, spread);
    }
    const { x, y, w, h, scales, bound, blurScale, blurPx } = this.layout;
    if (x === 1 && y === 1 && !blur) return false;
    if (this.layout.clientWidth !== clientWidth || this.layout.clientHeight !== clientHeight) {
      const projectedWidth = pictureWidth * (x + 2 * bound / w);
      const projectedHeight = pictureHeight * (y + 2 * bound / h);
      const style = this.canvas.style;
      style.width = projectedWidth + 'px';
      style.height = projectedHeight + 'px';
      if (!('filter' in this.output)) style.filter = 'blur(' + blurPx * pictureHeight / h + 'px)';
      const margin = bound * projectedHeight / this.canvas.height;
      this.gpu?.crop(
        Math.min(1, (clientWidth + 2 * margin) / projectedWidth),
        Math.min(1, (clientHeight + 2 * margin) / projectedHeight),
        Math.max(0, (pictureWidth - 2 * margin) / projectedWidth),
        Math.max(0, (pictureHeight - 2 * margin) / projectedHeight)
      );
      this.layout.clientWidth = clientWidth;
      this.layout.clientHeight = clientHeight;
    }

    this.source.drawImage(video, 0, 0, this.buffer.width, this.buffer.height);
    if (this.gpu) {
      try {
        if (!this.gpu.draw()) this.useCanvas();
      } catch {
        // Cross-origin playback retries may only be drawn into a 2D canvas.
        this.useCanvas();
      }
      if (!this.gpu) return this.draw(video, blur, spread);
    } else {
      const { width: sw, height: sh } = this.surface;
      this.stack.globalCompositeOperation = 'source-over';
      for (let i = scales.length - 1; i >= 0; i--) {
        const dw = sw * scales[i].x / x;
        const dh = sh * scales[i].y / y;
        this.stack.drawImage(this.buffer, (sw - dw) / 2, (sh - dh) / 2, dw, dh);
      }
      this.stack.globalCompositeOperation = 'destination-out';
      this.stack.drawImage(this.mask, 0, 0, sw, sh);
    }
    const pad = Math.floor(bound / blurScale);
    this.output.drawImage(this.surface, pad, pad, this.canvas.width - 2 * pad, this.canvas.height - 2 * pad);
    return true;
  }
}
