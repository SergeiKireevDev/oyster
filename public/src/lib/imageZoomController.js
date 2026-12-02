import { createDiagramGestureController } from "./diagramGestureController.js";

const TAP_MOVE_TOLERANCE_PX = 6;
const WHEEL_ZOOM_RATE = 0.0025;
const BUTTON_ZOOM_FACTOR = 1.5;
// Below this the picture is back at its fitted size, where it sits centred.
const FITTED_SCALE = 1.001;

/** Where an event is on its stage, measured from the stage's centre like the picture's transform. */
function pointFromCentre(event) {
  const bounds = event.currentTarget.getBoundingClientRect();
  return { x: event.clientX - bounds.left - bounds.width / 2, y: event.clientY - bounds.top - bounds.height / 2 };
}

/**
 * Zoom and pan for a picture fitted inside a stage. Scale 1 is the fitted
 * size; the picture is drawn with `translate(x, y) scale(scale)` around the
 * stage's centre.
 *
 * Zooming keeps the point under the pointer in place: the wheel zooms about
 * the cursor, a click or tap zooms to the picture's own size about the point
 * pressed (and back to fitted when already zoomed), two fingers pinch, and a
 * drag pans. `getOriginalScale` returns the scale at which one picture pixel
 * is one screen pixel.
 */
export function createImageZoomController({ onTransform, getOriginalScale = () => 2, maximumScale = 16, ...gestureOptions } = {}) {
  const gestures = createDiagramGestureController({ onTransform, minimumScale: 1, maximumScale, ...gestureOptions });
  // The press in progress: where it began, and whether it turned into a drag or a pinch.
  let press = null;

  const scale = () => gestures.getTransform().scale;
  const zoomed = () => scale() > FITTED_SCALE;

  /** A picture back at its fitted size has nowhere to be panned to. */
  function settle() {
    if (!zoomed()) gestures.reset();
  }

  function zoomAbout(nextScale, point) {
    gestures.zoomTo(nextScale, point);
    settle();
  }

  /** The picture's own size, or a plain enlargement when it already fits at that size. */
  function originalScale() {
    const original = Number(getOriginalScale());
    return Number.isFinite(original) && original > 1.05 ? Math.min(original, maximumScale) : 2;
  }

  function toggleAt(point = { x: 0, y: 0 }) {
    if (zoomed()) gestures.reset();
    else gestures.zoomTo(originalScale(), point);
  }

  return {
    pointerDown(event) {
      press = press ? { ...press, moved: true } : { x: event.clientX, y: event.clientY, moved: false };
      gestures.pointerDown(event);
    },
    pointerMove(event) {
      if (press && Math.hypot(event.clientX - press.x, event.clientY - press.y) > TAP_MOVE_TOLERANCE_PX) press.moved = true;
      gestures.pointerMove(event);
    },
    pointerUp(event) {
      const tapped = press && !press.moved && !(event.pointerType === "mouse" && event.button !== 0);
      press = null;
      gestures.pointerUp(event);
      if (tapped) toggleAt(pointFromCentre(event));
      else settle();
    },
    pointerCancel(event) {
      press = null;
      gestures.pointerCancel(event);
      settle();
    },
    wheel(event) {
      event.preventDefault();
      const unit = event.deltaMode === 1 ? 16 : event.deltaMode === 2 ? event.currentTarget.clientHeight : 1;
      zoomAbout(scale() * Math.exp(-event.deltaY * unit * WHEEL_ZOOM_RATE), pointFromCentre(event));
    },
    /** The toolbar's buttons zoom about the middle of the stage. */
    zoomIn: () => zoomAbout(scale() * BUTTON_ZOOM_FACTOR, { x: 0, y: 0 }),
    zoomOut: () => zoomAbout(scale() / BUTTON_ZOOM_FACTOR, { x: 0, y: 0 }),
    toggle: () => toggleAt(),
    reset: () => gestures.reset(),
    destroy: () => gestures.destroy(),
    getTransform: () => gestures.getTransform(),
  };
}
