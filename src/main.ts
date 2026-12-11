import { Components, FragmentsManager, SimpleCamera, SimpleRenderer, SimpleScene, Worlds, type SimpleWorld } from '@thatopen/components';
import { IfcImporter, type FragmentsModel } from '@thatopen/fragments';
import { Box2, Color, MathUtils, PerspectiveCamera, Vector2, Vector3 } from 'three';

// Two viewers side by side, each with its own Components instance and Fragments worker: the stock worker from
// node_modules on the left, the patched copy on the right. ?only=stock or ?only=patched shows one of them.
type Side = 'stock' | 'patched';
const only = new URLSearchParams(location.search).get('only');
const sides: Side[] = only === 'stock' || only === 'patched' ? [only] : ['stock', 'patched'];
// The folder the page is served from: files in public/ sit there, in dev and in the static build
const base = new URL(import.meta.env.BASE_URL, location.href);

const element = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;
const panes = element('panes');
const paneTemplate = element<HTMLTemplateElement>('pane');
const pauseButton = element<HTMLButtonElement>('pause');
const seekInput = element<HTMLInputElement>('seek');
const resetButton = element<HTMLButtonElement>('reset');
const readout = element('readout');

// The flip counter: a pixel flips when it changes from frame A to B and back from B to C (A ≈ C). Each flip is counted
// for the fins if the pixel is fin orange in any of the three frames, for the bars if it is bar blue, else as other.
// The frames with the camera at 0.95 to 1.3 times the line distance, where the fins cross the threshold, also count apart.
const NEAR_LINE = [0.95, 1.3];
type Cycle = { frames: number; fin: number; finMax: number; bar: number; nearFrames: number; nearFin: number };
const newCycle = (): Cycle => ({ frames: 0, fin: 0, finMax: 0, bar: 0, nearFrames: 0, nearFin: 0 });
const differs = (a: Uint8Array, b: Uint8Array, k: number) => Math.abs(a[k] - b[k]) + Math.abs(a[k + 1] - b[k + 1]) + Math.abs(a[k + 2] - b[k + 2]) > 24;
const orange = (p: Uint8Array, k: number) => p[k] > 120 && p[k] - p[k + 2] > 70 && p[k] - p[k + 1] > 30;
const blue = (p: Uint8Array, k: number) => p[k + 2] - p[k] > 60 && p[k + 2] > 100;

const perFrame = (sum: number, frames: number) => (frames ? sum / frames : 0);
const pad = (value: number, width = 7) => value.toFixed(0).padStart(width);

// Shared by both viewers: the animation clock and the camera distance of the current frame
let time = 0;
let paused = false;
let distance = 0;
// The viewer the user last moved. Only its camera changes are copied to the other viewer, so a copy never comes back.
let driver: Viewer | undefined;

class Viewer {
  readonly components = new Components();
  readonly world: SimpleWorld<SimpleScene, SimpleCamera, SimpleRenderer>;
  readonly fragments: FragmentsManager;
  readonly camera: PerspectiveCamera;
  model!: FragmentsModel;
  cycles: Cycle[] = [];
  current = newCycle();
  last = { fin: 0, bar: 0, other: 0 };
  // Per frame of the running cycle: camera distance and fin flips, for scripted measurements
  frameLog: [number, number][] = [];
  lastLog: [number, number][] = [];
  // Time spent on this viewer per frame: render, pixel readback, flip count and magnifier, smoothed
  updateMs = 0;
  private readonly pane: HTMLElement;
  private readonly stats: HTMLElement;
  private readonly lens: { canvas: HTMLCanvasElement; context: CanvasRenderingContext2D; label: HTMLElement };

  constructor(readonly side: Side) {
    this.pane = paneTemplate.content.firstElementChild!.cloneNode(true) as HTMLElement;
    this.pane.classList.add(side);
    panes.append(this.pane);
    this.pane.querySelector('.label')!.textContent = side === 'stock' ? 'STOCK worker' : 'PATCHED worker';
    this.stats = this.pane.querySelector('.stats')!;
    const lens = this.pane.querySelector<HTMLCanvasElement>('.lens')!;
    this.lens = { canvas: lens, context: lens.getContext('2d')!, label: this.pane.querySelector('.lens-label')! };

    // The That Open world: white background, the device pixel ratio the browser reports
    const components = this.components;
    this.world = components.get(Worlds).create<SimpleScene, SimpleCamera, SimpleRenderer>();
    this.world.scene = new SimpleScene(components);
    this.world.scene.setup({ backgroundColor: new Color(0xffffff) });
    this.world.renderer = new SimpleRenderer(components, this.pane.querySelector('.viewer')!);
    this.world.renderer.three.setPixelRatio(window.devicePixelRatio);
    this.world.camera = new SimpleCamera(components);
    components.init();
    // init() runs one tick and starts the instance's own animation loop; disabled, that loop ends on its next frame.
    // The page loop below updates both viewers in one frame, in an order it picks.
    components.enabled = false;

    this.fragments = components.get(FragmentsManager);
    this.fragments.init(new URL(`worker/${side}.mjs`, base).href);
    this.camera = this.world.camera.three as PerspectiveCamera;
    this.fragments.list.onItemSet.add(({ value: model }) => {
      model.useCamera(this.camera);
      this.world.scene.three.add(model.object);
      this.fragments.core.update(true);
    });

    const controls = this.world.camera.controls;
    const position = new Vector3();
    const target = new Vector3();
    controls.addEventListener('update', () => {
      this.fragments.core.update();
      if (driver !== this) return;
      controls.getPosition(position, false);
      controls.getTarget(target, false);
      for (const other of viewers) {
        if (other !== this) void other.world.camera.controls.setLookAt(position.x, position.y, position.z, target.x, target.y, target.z, false);
      }
    });
    // Mouse and touch input: the user takes over the camera from the zoom cycle. The wheel sends only 'control'.
    const takeOver = () => {
      driver = this;
      setPaused(true);
    };
    controls.addEventListener('controlstart', takeOver);
    controls.addEventListener('control', takeOver);
  }

  // Loads the converted model. Fragments may hand the buffer to its worker, so each viewer gets a copy.
  async load(bytes: Uint8Array) {
    this.model = await this.fragments.core.load(bytes.slice(), { modelId: 'facade-fins' });
    const renderer = this.world.renderer!;
    renderer.onAfterUpdate.add(() => this.countFlips(renderer.three.getContext()));
    renderer.onAfterUpdate.add(() => this.magnify(renderer.three.domElement));
    this.lens.canvas.parentElement!.hidden = false;
  }

  // Runs what the instance's own loop runs each frame: the world updates its camera controls, then renders
  update(delta: number) {
    const start = performance.now();
    for (const component of this.components.list.values()) {
      if (component.enabled && component.isUpdateable()) component.update(delta);
    }
    const ms = performance.now() - start;
    this.updateMs = this.updateMs ? this.updateMs * 0.95 + ms * 0.05 : ms;
  }

  endCycle() {
    this.cycles.push(this.current);
    this.current = newCycle();
    this.lastLog = this.frameLog;
    this.frameLog = [];
  }

  // Drops the running cycle's counts; with all, the completed cycles too
  reset(all: boolean) {
    if (all) this.cycles = [];
    this.current = newCycle();
    this.frameLog = [];
  }

  private frames: Uint8Array[] = [];
  private countFlips(gl: WebGLRenderingContext | WebGL2RenderingContext) {
    const w = gl.drawingBufferWidth;
    const h = gl.drawingBufferHeight;
    if (this.frames[0]?.length !== w * h * 4) this.frames = [0, 1, 2].map(() => new Uint8Array(w * h * 4));
    const [a, b, c] = this.frames;
    gl.readPixels(0, 0, w, h, gl.RGBA, gl.UNSIGNED_BYTE, c);
    let fin = 0;
    let bar = 0;
    let other = 0;
    for (let k = 0; k < c.length; k += 4) {
      if (!differs(b, c, k) || !differs(a, b, k) || differs(a, c, k)) continue;
      if (orange(a, k) || orange(b, k) || orange(c, k)) fin++;
      else if (blue(a, k) || blue(b, k) || blue(c, k)) bar++;
      else other++;
    }
    this.frames = [b, c, a];
    this.last = { fin, bar, other };
    if (paused) return;
    const current = this.current;
    current.frames++;
    this.frameLog.push([distance, fin]);
    current.fin += fin;
    current.bar += bar;
    current.finMax = Math.max(current.finMax, fin);
    const ratio = distance / lineDistance();
    if (ratio >= NEAR_LINE[0] && ratio < NEAR_LINE[1]) {
      current.nearFrames++;
      current.nearFin += fin;
    }
  }

  // The magnifier: the model's part of the frame, copied right after each render and scaled up without smoothing, so
  // single pixels and the 2 px line stand-ins stay visible. At least ×3; a model too large for that shows its middle.
  private readonly corner = new Vector3();
  private readonly onScreen = new Box2();
  private magnify(source: HTMLCanvasElement) {
    const { canvas, context, label } = this.lens;
    const { min, max } = this.model.box;
    const onScreen = this.onScreen.makeEmpty();
    for (let i = 0; i < 8; i++) {
      this.corner.set(i & 1 ? max.x : min.x, i & 2 ? max.y : min.y, i & 4 ? max.z : min.z).project(this.camera);
      onScreen.expandByPoint(new Vector2(((this.corner.x + 1) / 2) * source.width, ((1 - this.corner.y) / 2) * source.height));
    }
    onScreen.expandByScalar(4);
    const size = onScreen.getSize(new Vector2());
    const centre = onScreen.getCenter(new Vector2());
    // Room: right of the That Open logo and below the model, both of which stay in view
    const below = this.pane.clientHeight - (onScreen.max.y / source.height) * this.pane.clientHeight;
    const room = new Vector2(Math.min(900, this.pane.clientWidth - 130), MathUtils.clamp(below - 50, 60, 300));
    const scale = Math.max(3, Math.floor(Math.min(room.x / size.x, room.y / size.y)));
    const width = Math.min(Math.floor(room.x / scale), Math.ceil(size.x));
    const height = Math.min(Math.floor(room.y / scale), Math.ceil(size.y));
    canvas.width = width * scale;
    canvas.height = height * scale;
    context.imageSmoothingEnabled = false;
    context.drawImage(source, Math.round(centre.x - width / 2), Math.round(centre.y - height / 2), width, height, 0, 0, canvas.width, canvas.height);
    label.textContent = `magnified ×${scale} (canvas pixels)`;
  }

  showStats() {
    const cycles = this.cycles;
    const mean = (pick: (cycle: Cycle) => number) => cycles.reduce((s, cycle) => s + pick(cycle), 0) / cycles.length;
    const rows = cycles
      .slice(-6)
      .map(
        (cycle, i) =>
          `  #${String(cycles.length - Math.min(6, cycles.length) + i + 1).padEnd(3)}${pad(perFrame(cycle.fin, cycle.frames), 6)}${pad(cycle.finMax)}${pad(perFrame(cycle.nearFin, cycle.nearFrames), 8)}${pad(perFrame(cycle.bar, cycle.frames))}`
      );
    const gl = this.world.renderer!.three.getContext();
    this.stats.textContent = [
      `canvas ${gl.drawingBufferWidth}×${gl.drawingBufferHeight}   render + count ${this.updateMs.toFixed(1)} ms`,
      `flipped pixels this frame: fins ${this.last.fin}, bars ${this.last.bar}, other ${this.last.other}`,
      `flipped pixels per frame, each full cycle:`,
      `  cycle  fins    max  fins at  bars`,
      `                      line dist.`,
      ...(rows.length ? rows : ['  (first cycle running)']),
      cycles.length
        ? `  mean ${pad(mean(cycle => perFrame(cycle.fin, cycle.frames)), 6)}${pad(mean(cycle => cycle.finMax))}${pad(mean(cycle => perFrame(cycle.nearFin, cycle.nearFrames)), 8)}${pad(mean(cycle => perFrame(cycle.bar, cycle.frames)))}`
        : '',
    ].join('\n');
  }
}

const viewers = sides.map(side => new Viewer(side));

// IFC → Fragments in the browser, as in That Open's IfcImporter tutorial; converted once, loaded into both viewers
const importer = new IfcImporter();
importer.wasm = { path: new URL('web-ifc/', base).href, absolute: true };
const ifc = new Uint8Array(await (await fetch(new URL('facade-fins.ifc', base))).arrayBuffer());
const converted = await importer.process({ bytes: ifc });
await Promise.all(viewers.map(viewer => viewer.load(converted)));
const { model, camera } = viewers[0];
const target = model.box.getCenter(new Vector3());

// Where the stock worker's LOD turns a fin into a line: when its middle box dimension (the 0.4 m depth) is under
// max(4, 4 × quality) "view pixels", quality = 2 − 1.5 × graphicsQuality (2 by default). View pixels scale
// max(innerWidth, innerHeight) to the half-height of the view at the fin's distance; the window size, not the canvas.
const FIN_DEPTH = 0.4;
const lineDistance = () => {
  const limit = Math.max(4, 4 * (2 - 1.5 * model.graphicsQuality));
  return (FIN_DEPTH * Math.max(innerWidth, innerHeight)) / (limit * Math.tan(MathUtils.degToRad(camera.fov / 2)));
};

// The camera animation: one cycle zooms from 0.7 times the line distance out to 1.6 times it and back, with a slight orbit,
// so the row of fins crosses the line threshold twice per cycle. The camera looks at the façade from the fins' side.
const PERIOD = 16;
const AZIMUTH = MathUtils.degToRad(20);
const ORBIT = MathUtils.degToRad(5);
const ELEVATION = MathUtils.degToRad(12);
const cameraAt = (t: number) => {
  const phase = (2 * Math.PI * t) / PERIOD;
  const d = lineDistance() * Math.exp(MathUtils.lerp(Math.log(0.7), Math.log(1.6), (1 - Math.cos(phase)) / 2));
  const azimuth = AZIMUTH + ORBIT * Math.sin(phase);
  const offset = new Vector3(Math.sin(azimuth) * Math.cos(ELEVATION), Math.sin(ELEVATION), Math.cos(azimuth) * Math.cos(ELEVATION));
  return { d, position: offset.multiplyScalar(d).add(target) };
};
const placeCameras = () => {
  const { d, position } = cameraAt(time);
  distance = d;
  for (const viewer of viewers) {
    void viewer.world.camera.controls.setLookAt(position.x, position.y, position.z, target.x, target.y, target.z, false);
  }
};

function setPaused(value: boolean) {
  paused = value;
  pauseButton.textContent = paused ? 'Play' : 'Pause';
}
pauseButton.onclick = () => setPaused(!paused);
// A jump in the cycle drops the running cycle's counts; the completed cycles stay
const seek = (seconds: number) => {
  time = Math.floor(time / PERIOD) * PERIOD + MathUtils.clamp(seconds, 0, PERIOD - 1e-3);
  for (const viewer of viewers) viewer.reset(false);
  placeCameras();
};
seekInput.max = String(PERIOD);
seekInput.oninput = () => seek(Number(seekInput.value));
const reset = () => {
  time = 0;
  for (const viewer of viewers) viewer.reset(true);
};
resetButton.onclick = reset;

let previous = performance.now();
let fps = 0;
const animate = (now: number) => {
  const dt = Math.min(0.1, (now - previous) / 1000);
  previous = now;
  fps = fps ? fps * 0.95 + (0.05 * 1) / Math.max(dt, 1e-3) : 1 / Math.max(dt, 1e-3);
  if (!paused) {
    const cycleBefore = Math.floor(time / PERIOD);
    time += dt;
    if (Math.floor(time / PERIOD) !== cycleBefore) for (const viewer of viewers) viewer.endCycle();
    placeCameras();
    seekInput.value = String(time % PERIOD);
  }
  // The viewer the user moves updates first: its camera change reaches the other viewer before that one renders
  const order = driver ? [driver, ...viewers.filter(viewer => viewer !== driver)] : viewers;
  for (const viewer of order) viewer.update(dt);
  if (paused) distance = camera.position.distanceTo(target);

  readout.textContent = `FPS ${fps.toFixed(0)}   DPR ${devicePixelRatio}   camera ${distance.toFixed(0)} m from the façade centre   fins turn into lines beyond ≈ ${lineDistance().toFixed(0)} m (stock)   cycle ${viewers[0].cycles.length + 1}: ${(((time % PERIOD) / PERIOD) * 100).toFixed(0)} %`;
  for (const viewer of viewers) viewer.showStats();
  requestAnimationFrame(animate);
};
requestAnimationFrame(animate);

// For scripted measurements: per side the completed cycles and the last cycle's per-frame log; shared clock controls
const debugSide = (viewer: Viewer) => ({
  get cycles() {
    return viewer.cycles;
  },
  get log() {
    return viewer.lastLog;
  },
  model: viewer.model,
  camera: viewer.camera,
});
Object.assign(window, {
  repro: {
    ...Object.fromEntries(viewers.map(viewer => [viewer.side, debugSide(viewer)])),
    lineDistance,
    reset,
    seek,
    pause: (value = true) => setPaused(value),
  },
});
