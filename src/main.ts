import { Components, FragmentsManager, SimpleCamera, SimpleRenderer, SimpleScene, Worlds, type SimpleWorld } from '@thatopen/components';
import { IfcImporter, type FragmentsModel } from '@thatopen/fragments';
import { Box2, Box3, Color, MathUtils, PerspectiveCamera, Vector2, Vector3 } from 'three';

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
// The fin count covers the whole row: some fins of the row sit at the line distance in every frame of the cycle.
type Cycle = { frames: number; fin: number; finMax: number; bar: number };
const newCycle = (): Cycle => ({ frames: 0, fin: 0, finMax: 0, bar: 0 });
const differs = (a: Uint8Array, b: Uint8Array, k: number) => Math.abs(a[k] - b[k]) + Math.abs(a[k + 1] - b[k + 1]) + Math.abs(a[k + 2] - b[k + 2]) > 24;
const orange = (p: Uint8Array, k: number) => p[k] > 120 && p[k] - p[k + 2] > 70 && p[k] - p[k + 1] > 30;
const blue = (p: Uint8Array, k: number) => p[k + 2] - p[k] > 60 && p[k + 2] > 100;

const perFrame = (sum: number, frames: number) => (frames ? sum / frames : 0);
const pad = (value: number, width = 7) => value.toFixed(0).padStart(width);

// Shared by both viewers: the animation clock
let time = 0;
let paused = false;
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
  // Per frame of the running cycle: where the stock worker's lines start on the middle storey (metres along the row)
  // and the fin flips, for scripted measurements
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
    this.frameLog.push([lines.start, fin]);
    current.fin += fin;
    current.bar += bar;
    current.finMax = Math.max(current.finMax, fin);
  }

  // The magnifier: the stretch of the façade the plate/line boundary sweeps over in a cycle, copied right after each
  // render and scaled up without smoothing, so single pixels and the 2 px line stand-ins stay visible. At least ×2; a
  // stretch too large for that shows its middle.
  private readonly corner = new Vector3();
  private readonly onScreen = new Box2();
  private magnify(source: HTMLCanvasElement) {
    const { canvas, context, label } = this.lens;
    const { min, max } = sweepBox();
    const onScreen = this.onScreen.makeEmpty();
    for (let i = 0; i < 8; i++) {
      this.corner.set(i & 1 ? max.x : min.x, i & 2 ? max.y : min.y, i & 4 ? max.z : min.z).project(this.camera);
      onScreen.expandByPoint(new Vector2(((this.corner.x + 1) / 2) * source.width, ((1 - this.corner.y) / 2) * source.height));
    }
    onScreen.expandByScalar(4);
    const size = onScreen.getSize(new Vector2());
    const centre = onScreen.getCenter(new Vector2());
    // Room: right of the That Open logo and below the stretch, both of which stay in view
    const below = this.pane.clientHeight - (onScreen.max.y / source.height) * this.pane.clientHeight;
    const room = new Vector2(Math.min(900, this.pane.clientWidth - 130), MathUtils.clamp(below - 50, 60, 300));
    const scale = Math.max(2, Math.floor(Math.min(room.x / size.x, room.y / size.y)));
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
          `  #${String(cycles.length - Math.min(6, cycles.length) + i + 1).padEnd(3)}${pad(perFrame(cycle.fin, cycle.frames), 6)}${pad(cycle.finMax)}${pad(perFrame(cycle.bar, cycle.frames))}`
      );
    const gl = this.world.renderer!.three.getContext();
    this.stats.textContent = [
      `canvas ${gl.drawingBufferWidth}×${gl.drawingBufferHeight}   render + count ${this.updateMs.toFixed(1)} ms`,
      `flipped pixels this frame: fins ${this.last.fin}, bars ${this.last.bar}, other ${this.last.other}`,
      `flipped pixels per frame, each full cycle:`,
      `  cycle  fins    max   bars`,
      ...(rows.length ? rows : ['  (first cycle running)']),
      cycles.length
        ? `  mean ${pad(mean(cycle => perFrame(cycle.fin, cycle.frames)), 6)}${pad(mean(cycle => cycle.finMax))}${pad(mean(cycle => perFrame(cycle.bar, cycle.frames)))}`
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

// The fins' boxes as the model reports them, and the box around all of them. The fins stand in front of the wall on
// the +z side, the row runs along x.
const fins = await model.getBoxes((await model.getItemsOfCategories([/IFCPLATE/])).IFCPLATE);
const row = fins.reduce((box, fin) => box.union(fin), new Box3());
const ROW_LENGTH = row.max.x - row.min.x;
const storeyHeight = (row.max.y - row.min.y) / 3;
const middleStorey = fins.map(fin => Math.floor((fin.getCenter(new Vector3()).y - row.min.y) / storeyHeight) === 1);
const FIN_DEPTH = 0.4;

// Where the stock worker's LOD turns a fin into a line: when its middle box dimension (the 0.4 m depth) is under
// max(4, 4 × quality) "view pixels", quality = 2 − 1.5 × graphicsQuality (2 by default). View pixels scale
// max(innerWidth, innerHeight) to the half-height of the view at the fin's distance; the window size, not the canvas.
// The distance is the one from the camera to the fin's box, so each fin switches on its own.
const lineDistance = () => {
  const limit = Math.max(4, 4 * (2 - 1.5 * model.graphicsQuality));
  return (FIN_DEPTH * Math.max(innerWidth, innerHeight)) / (limit * Math.tan(MathUtils.degToRad(camera.fov / 2)));
};

// The stock rule applied to every fin for a camera position: how many fins are lines, and where the lines start on
// the middle storey, in metres along the row (the row's length when all its fins are plates)
const linesFrom = (position: Vector3) => {
  const limit = lineDistance();
  let count = 0;
  let start = ROW_LENGTH;
  fins.forEach((fin, i) => {
    if (fin.distanceToPoint(position) <= limit) return;
    count++;
    if (middleStorey[i]) start = Math.min(start, (fin.min.x + fin.max.x) / 2 - row.min.x);
  });
  return { count, start };
};

// The camera animation: an oblique view along the façade, the eye at 6 m, looking at a point on the fins' front in the
// middle of the row at 21° to 29° to the wall. Near fins are plates and far ones lines (stock). One cycle dollies the
// camera from 0.77 to 1.22 times the line distance from that point and back while the angle swings, so the boundary
// between plates and lines travels along the row, about 55 m from the far half to the near half, and back.
const PERIOD = 16;
const target = new Vector3((row.min.x + row.max.x) / 2, (row.min.y + row.max.y) / 2, row.max.z);
const EYE_HEIGHT = 6;
const ANGLE = MathUtils.degToRad(25);
const SWING = MathUtils.degToRad(4);
const cameraAt = (t: number) => {
  const phase = (2 * Math.PI * t) / PERIOD;
  const d = lineDistance() * Math.exp(MathUtils.lerp(Math.log(0.77), Math.log(1.22), (1 - Math.cos(phase)) / 2));
  const angle = ANGLE + SWING * Math.sin(phase);
  return new Vector3(target.x - d * Math.cos(angle), model.box.min.y + EYE_HEIGHT, target.z + d * Math.sin(angle));
};
// The fins, wall and railing the boundary sweeps over in a cycle, a few metres beyond either end; the magnifier shows them
let sweep = { limit: 0, box: new Box3() };
const sweepBox = () => {
  const limit = lineDistance();
  if (sweep.limit !== limit) {
    const starts = Array.from({ length: 64 }, (_, k) => linesFrom(cameraAt((k / 64) * PERIOD)).start);
    const box = model.box.clone();
    box.min.x = row.min.x + Math.max(0, Math.min(...starts) - 4);
    box.max.x = row.min.x + Math.min(ROW_LENGTH, Math.max(...starts) + 4);
    sweep = { limit, box };
  }
  return sweep.box;
};

// Shared by both viewers: the stock rule's result for the current frame
let lines = { count: 0, start: 0 };
const placeCameras = () => {
  const position = cameraAt(time);
  lines = linesFrom(position);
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
  seekInput.value = String(time % PERIOD);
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
  // The first frame's timestamp can lie before the performance.now() taken at start-up; a negative step would end a cycle
  const dt = MathUtils.clamp((now - previous) / 1000, 0, 0.1);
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
  if (paused) lines = linesFrom(camera.position);

  readout.textContent = `FPS ${fps.toFixed(0)}   DPR ${devicePixelRatio}   stock: fins beyond ${lineDistance().toFixed(0)} m are lines, ${lines.count} of ${fins.length}, from ${lines.start.toFixed(0)} m along the ${ROW_LENGTH.toFixed(0)} m row   cycle ${viewers[0].cycles.length + 1}: ${(((time % PERIOD) / PERIOD) * 100).toFixed(0)} %`;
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
