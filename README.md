# Fragments LOD turns thin plates into lines

A small reproduction for `@thatopen/fragments` 3.6.1 (with `@thatopen/components` 3.6.1, three 0.186.1, web-ifc 0.0.79).

- Live demo: https://caillou.github.io/thatopen-lod-plates-repro/
- On StackBlitz: https://stackblitz.com/github/caillou/thatopen-lod-plates-repro

## The issue

The Fragments worker draws a sample as a 2 px line stand-in once the middle dimension of its bounding box is thin on
screen (`fetchLodLevel` in `dist/Worker/worker.mjs`; `virtual-tiles-controller.ts` in the source). That suits bars:
posts, rails, mullions. Flat plates hit the same rule: a façade fin 2 cm × 40 cm × 3 m has a middle dimension of 40 cm,
so from some distance on it becomes a line. While the camera zooms, the fins near that distance switch between plate
and line, and a row of them flickers as a band of lines.

The model (`public/facade-fins.ifc`, written by `tools/make_ifc.py`):

- a grey wall, 50 m long, three storeys high;
- orange fins (`IfcPlate`), 2 cm thick, 40 cm deep, 3 m high, 50 cm apart, 100 per storey on three storeys;
- for contrast, a blue railing (`IfcMember`) of 3 cm round posts and a 4 cm square handrail. Bars that thin are what the
  line stand-in is for; they become lines with either worker.

## Run it

```sh
pnpm i
pnpm dev
```

The page converts the IFC once in the browser (`IfcImporter`) and loads it into two viewers side by side: **STOCK** on
the left runs the stock Fragments worker, **PATCHED** on the right a copy with the patch below. Each viewer has its own
`Components` instance and `FragmentsManager`. The two cameras move together: orbit, pan or zoom in either viewer and the
other one shows the same view in the same frame.

The camera zooms back and forth across the distance where the fins turn into lines, with a slight orbit. The bar at the
top has Pause/Play, a slider for the position in the 16 s zoom cycle, FPS, the camera distance and the distance beyond
which the stock worker draws the fins as lines. Moving the camera by hand pauses the cycle; Play resumes it.

Each viewer shows its flipped pixels per frame: pixels that change from frame A to B and back in C. Flips on orange
pixels count for the fins, on blue ones for the bars. Each completed zoom cycle adds a row: mean per frame, the cycle's
worst frame, and the mean over the frames with the camera at 0.95 to 1.3 times the line distance, where the fins cross
it. The magnifier at the bottom right of each viewer shows its canvas pixels scaled up.

`?only=stock` or `?only=patched` shows one viewer, full width.

`window.repro` has, per side (`repro.stock`, `repro.patched`), the completed cycles, a per-frame log of the last cycle,
the model and the camera, and for both `pause()`, `seek(seconds)` and `reset()`.

## What to look at

78 m: the fins are plates in both viewers.

![STOCK and PATCHED side by side, 78 m](docs/side-by-side-78m.jpg)

133 m: the stock worker draws the fins as lines.

![STOCK and PATCHED side by side, 133 m](docs/side-by-side-133m.jpg)

At 133 m the stock worker draws every fin as a 2 px line: the row turns into a solid orange band and the gaps between
the storeys close. The patched worker keeps the plates. The blue railing is a band of lines in both.

I measured on a Mac in Chrome, window 1280 × 717, device pixel ratio 1, 120 FPS, mean of four cycles. Both viewers run
at once, each on a 640 × 683 canvas, so the numbers are lower than with one viewer on the whole window. Flipped pixels
per frame:

| worker | fins, mean | fins, worst frame | fins near the line distance | bars |
| --- | --- | --- | --- | --- |
| stock | 184 | 750 | 408 | 8 |
| patched | 141 | 369 | 230 | 8 |

Under 0.95 times the line distance both workers draw the same plates and flip the same number of pixels; the
difference is all in the frames where the fins cross the threshold. What remains with the patched worker is ordinary
aliasing of thin plates in motion.

## The patch

`scripts/prepare.mjs` (run by `dev` and `build`) copies the stock worker to `public/worker/stock.mjs` and applies
`patches/worker-lod-plates.patch` to a copy at `public/worker/patched.mjs`. Each viewer passes its URL to
`fragments.init(url)`.

A sample whose smallest box dimension is under a tenth of its middle one is a plate and never becomes a line; bars keep
the stock behaviour.

```diff
--- a/dist/Worker/worker.mjs
+++ b/dist/Worker/worker.mjs
@@ -32218,6 +32218,12 @@ const _VirtualTilesController = class _VirtualTilesController {
       this.initSampleLod(i);
       TransformHelper.getBox(this._temp.representation, this._temp.box);
       this._sampleLodSize[i] = BoxUtils.getWidth(this._temp.box);
+      // Patch: a plate (smallest box dimension under a tenth of the middle one) keeps its geometry. Only a bar-like
+      // sample becomes a line when its middle dimension is thin on screen; Infinity never is.
+      const size = this._temp.box.getSize(this._temp.vector);
+      if (Math.min(size.x, size.y, size.z) < 0.1 * this._sampleLodSize[i]) {
+        this._sampleLodSize[i] = Infinity;
+      }
     }
   }
   setupTileVisibilityAndHighlight() {
```

## Static build

```sh
pnpm build     # dist/ with a relative base, the wasm, both workers and the IFC
pnpm preview
```

`dist/` runs from any folder. `.github/workflows/pages.yml` builds it on every push to `main` and publishes it to
GitHub Pages.

## Regenerate the IFC

```sh
python3 -m venv tools/.venv
tools/.venv/bin/pip install -r tools/requirements.txt
tools/.venv/bin/python tools/make_ifc.py
```

## License

MIT, see `LICENSE`.

Built with the help of Claude Code.
