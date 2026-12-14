/**
 * Starts the GPU driver off the main thread. The first WebGL context of a visit makes the browser's GPU process set
 * up its graphics backend (on a cold shader cache that is half a second or more), and the page's main thread waits
 * for it inside `getContext`. A throwaway context in a worker pays that cost on the worker's thread while the engine
 * chunk downloads; the desk's own context then starts quickly. Never fails: without OffscreenCanvas, or on any
 * error or after `timeoutMs`, it just resolves.
 */

const SOURCE = `
const c = new OffscreenCanvas(4, 4);
const gl = c.getContext("webgl2", { antialias: true, alpha: false });
if (gl) {
  const sh = (type, src) => { const s = gl.createShader(type); gl.shaderSource(s, src); gl.compileShader(s); return s; };
  const p = gl.createProgram();
  gl.attachShader(p, sh(gl.VERTEX_SHADER, "#version 300 es\\nvoid main(){gl_PointSize=4.0;gl_Position=vec4(0.0,0.0,0.0,1.0);}"));
  gl.attachShader(p, sh(gl.FRAGMENT_SHADER, "#version 300 es\\nprecision highp float;out vec4 o;void main(){o=vec4(1.0);}"));
  gl.linkProgram(p);
  gl.useProgram(p);
  gl.clearColor(0, 0, 0, 1);
  gl.clear(gl.COLOR_BUFFER_BIT | gl.DEPTH_BUFFER_BIT);
  gl.drawArrays(gl.POINTS, 0, 1);
  gl.readPixels(0, 0, 1, 1, gl.RGBA, gl.UNSIGNED_BYTE, new Uint8Array(4));
}
postMessage(0);
`;

export function warmGpu(timeoutMs = 5000): Promise<void> {
  if (typeof Worker === "undefined" || typeof OffscreenCanvas === "undefined") return Promise.resolve();
  return new Promise((done) => {
    let worker: Worker | null = null;
    let url = "";
    const finish = () => {
      worker?.terminate();
      worker = null;
      if (url) URL.revokeObjectURL(url);
      url = "";
      done();
    };
    try {
      url = URL.createObjectURL(new Blob([SOURCE], { type: "text/javascript" }));
      worker = new Worker(url);
      worker.onmessage = finish;
      worker.onerror = finish;
    } catch {
      finish();
      return;
    }
    setTimeout(finish, timeoutMs);
  });
}
