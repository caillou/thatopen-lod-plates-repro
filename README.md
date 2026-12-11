# Fragments LOD turns thin plates into lines

A small reproduction for `@thatopen/fragments` 3.6.1 (with `@thatopen/components` 3.6.1, three 0.186.1, web-ifc 0.0.79).

- Live demo: https://caillou.github.io/thatopen-lod-plates-repro/
- On StackBlitz: https://stackblitz.com/github/caillou/thatopen-lod-plates-repro

## The issue

The Fragments worker draws a sample as a 2 px line stand-in once the middle dimension of its bounding box is thin on
screen (`fetchLodLevel` in `dist/Worker/worker.mjs`; `virtual-tiles-controller.ts` in the source). That suits bars:
posts, rails, mullions. Flat plates hit the same rule: a façade fin 2 cm × 40 cm × 3 m has a middle dimension of 40 cm,
so from some distance on it becomes a line. Each fin switches on its own distance from the camera. Seen at an angle,
the near fins of a row are plates and the far ones lines, and while the camera moves the boundary between them runs
along the row: fin after fin switches, one way when the camera comes closer and back when it moves away.

The model (`public/facade-fins.ifc`, written by `tools/make_ifc.py`):

- a grey wall, 120 m long, three storeys high;
- orange fins (`IfcPlate`), 2 cm thick, 40 cm deep, 3 m high, 50 cm apart, 240 per storey on three storeys;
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

The camera looks along the façade from 6 m above the ground, at 21° to 29° to the wall, towards the middle of the
row. The line distance is the distance beyond which the stock worker draws a fin as a line, 111 m in a window 1280 px
wide. In a 16 s cycle the camera backs away from 0.77 to 1.22 times the line distance from that point and comes back
while the angle swings, so the boundary between plates and lines travels about 55 m along the row and back. The bar at the top has Pause/Play, a slider for the position in the cycle,
FPS, the line distance, how many fins the stock rule draws as lines and where on the middle storey they start. Moving
the camera by hand pauses the cycle; Play resumes it.

Each viewer shows its flipped pixels per frame: pixels that change from frame A to B and back in C. Flips on orange
pixels count for the fins, on blue ones for the bars; the fin count covers the whole row. Each completed cycle adds a
row: mean per frame and the cycle's worst frame. The magnifier at the bottom right of each viewer shows the stretch of
the row the boundary crosses, its canvas pixels scaled up.

`?only=stock` or `?only=patched` shows one viewer, full width.

`window.repro` has, per side (`repro.stock`, `repro.patched`), the completed cycles, a per-frame log of the last cycle,
the model and the camera, and for both `pause()`, `seek(seconds)` and `reset()`.

## What to look at

13 % into the cycle: the stock worker draws the fins from 82 m along the row on as lines, the flat orange block at the
far end. The patched worker keeps them as plates.

![STOCK and PATCHED side by side, lines from 82 m along the row](docs/side-by-side-lines-from-82m.jpg)

41 % into the cycle, the camera further away: the lines start at 38 m.

![STOCK and PATCHED side by side, lines from 38 m along the row](docs/side-by-side-lines-from-38m.jpg)

Run the cycle and watch the left magnifier: the edge of the orange block moves along the row, fin by fin, out and
back. The right one stays plates. The blue railing is lines in both viewers.

I measured on a Mac in Chrome, window 1280 × 782, device pixel ratio 1, 60 FPS, four cycles. Both viewers run at once,
each on a 640 × 748 canvas. Flipped pixels per frame:

| worker | fins, mean | fins, worst frame | bars |
| --- | --- | --- | --- |
| stock | 248 | 932 | 79 |
| patched | 248 | 932 | 79 |

The flip count does not tell the two workers apart in this view. Frame by frame the two viewers differ by under 2
flipped pixels on average. A fin crosses the line distance once on the way in and once on the way out, so it changes
colour once each time and does not flip back within three frames. The flips that remain on both sides are ordinary
aliasing of thin plates and bars in motion. What the stock worker adds is the moving boundary itself, which the
screenshots and the magnifier show.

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
