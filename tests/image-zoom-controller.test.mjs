import assert from "node:assert/strict";
import test from "node:test";
import { createImageZoomController } from "../public/src/lib/imageZoomController.js";

// A 400×300 stage whose top-left corner is at (100, 50): its centre is at (300, 200).
const stage = { getBoundingClientRect: () => ({ left: 100, top: 50, width: 400, height: 300 }), clientHeight: 300 };
const event = (clientX, clientY, extra = {}) => ({
  clientX, clientY, currentTarget: stage, pointerId: 1, pointerType: "mouse", button: 0,
  preventDefault() {}, target: null, ...extra,
});

function setup(options = {}) {
  const frames = [];
  let view = null;
  const controller = createImageZoomController({
    onTransform(next) { view = next; },
    requestFrame: (callback) => { frames.push(callback); return frames.length; },
    cancelFrame() {},
    ...options,
  });
  const settle = () => { while (frames.length) frames.shift()(); return view; };
  return { controller, settle };
}

/** Where a point of the fitted picture (measured from the stage centre) is drawn. */
const drawn = (view, point) => ({ x: view.x + point.x * view.scale, y: view.y + point.y * view.scale });

test("a click zooms to the picture's own size about the point clicked, and a second click fits it again", () => {
  const { controller, settle } = setup({ getOriginalScale: () => 4 });
  // Bottom-right of the stage: 150px right of and 100px below its centre.
  controller.pointerDown(event(450, 300));
  controller.pointerUp(event(450, 300));
  const view = settle();
  assert.equal(view.scale, 4);
  // The picture point that was under the cursor is still under it, not the top-left corner.
  assert.deepEqual(drawn(view, { x: 150, y: 100 }), { x: 150, y: 100 });
  assert.deepEqual([view.x, view.y], [-450, -300]);

  controller.pointerDown(event(320, 210));
  controller.pointerUp(event(320, 210));
  assert.deepEqual(settle(), { scale: 1, x: 0, y: 0 });
});

test("a picture that already fits at its own size is still enlarged by a click", () => {
  const { controller, settle } = setup({ getOriginalScale: () => 0.4 });
  controller.pointerDown(event(300, 200));
  controller.pointerUp(event(300, 200));
  assert.deepEqual(settle(), { scale: 2, x: 0, y: 0 });
});

test("the wheel zooms about the cursor and returns the picture to its fitted place", () => {
  const { controller, settle } = setup();
  controller.wheel(event(200, 100, { deltaY: -400, deltaMode: 0 }));
  const zoomed = settle();
  assert.ok(Math.abs(zoomed.scale - Math.E) < 1e-9);
  const cursor = { x: -100, y: -100 };
  const held = drawn(zoomed, cursor);
  assert.ok(Math.abs(held.x - cursor.x) < 1e-9 && Math.abs(held.y - cursor.y) < 1e-9);

  // Zooming out past the fitted size stops there, centred again.
  controller.wheel(event(420, 310, { deltaY: 4000, deltaMode: 0 }));
  assert.deepEqual(settle(), { scale: 1, x: 0, y: 0 });
});

test("a drag pans a zoomed picture without toggling its zoom, and cannot move a fitted one", () => {
  const { controller, settle } = setup({ getOriginalScale: () => 3 });
  controller.toggle();
  assert.deepEqual(settle(), { scale: 3, x: 0, y: 0 });
  controller.pointerDown(event(300, 200));
  controller.pointerMove(event(340, 170));
  controller.pointerUp(event(340, 170));
  assert.deepEqual(settle(), { scale: 3, x: 40, y: -30 });

  controller.reset();
  settle();
  controller.pointerDown(event(300, 200));
  controller.pointerMove(event(360, 260));
  controller.pointerUp(event(360, 260));
  assert.deepEqual(settle(), { scale: 1, x: 0, y: 0 });
});

test("the toolbar zooms about the middle and never past its limits", () => {
  const { controller, settle } = setup({ maximumScale: 2 });
  controller.zoomIn();
  assert.deepEqual(settle(), { scale: 1.5, x: 0, y: 0 });
  controller.zoomIn();
  assert.equal(settle().scale, 2);
  controller.zoomOut();
  controller.zoomOut();
  controller.zoomOut();
  assert.deepEqual(settle(), { scale: 1, x: 0, y: 0 });
  // A secondary mouse button is not a click on the picture.
  controller.pointerDown(event(300, 200, { button: 2 }));
  controller.pointerUp(event(300, 200, { button: 2 }));
  assert.deepEqual(settle(), { scale: 1, x: 0, y: 0 });
});
