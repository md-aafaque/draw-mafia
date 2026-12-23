/* ═══════════════════════════════════════════════════════════
   CANVAS DRAWING ENGINE — Live streaming (skribbl.io style)
   ═══════════════════════════════════════════════════════════ */

const DrawCanvas = (() => {
  let canvas, ctx;
  let discCanvas, discCtx;
  let drawingEnabled = false;
  let isDrawing = false;
  let currentColor = '#000000';
  let currentSize = 8;
  let currentTool = 'pen';
  let myStrokes = [];
  let allStrokes = [];
  const MAX_STROKES = 2000;
  let currentStroke = null;
  let devicePixelRatio = 1;
  const LOGICAL_W = 800;
  const LOGICAL_H = 500;
  const MIN_POINT_DIST = 2;
  const MAX_STROKE_POINTS = 400; // the server takes up to 500 per stroke
  const MAX_BATCH_POINTS = 100; // and 100 per message

  let liveStreaming = true;
  let activeRemoteStroke = null;
  let pointBuffer = [];
  let pointBufferTimer = null;
  const POINT_BUFFER_INTERVAL = 30;

  let onDrawStartCallback = null;
  let onDrawPointsCallback = null;
  let onDrawEndCallback = null;
  let onStrokeCallback = null;

  const COLORS = [
    '#000000', '#ffffff', '#ff4060', '#ff8c00', '#ffcc00', '#00e87b',
    '#00cfff', '#7c5cff', '#ff69b4', '#40e0d0', '#8b4513',
    '#808080',
  ];

  function init(canvasEl) {
    canvas = canvasEl;
    ctx = canvas.getContext('2d');
    discCanvas = null;
    discCtx = null;
    devicePixelRatio = window.devicePixelRatio || 1;
    resize();
    window.addEventListener('resize', resize);
    buildPalette();
    setupPointerEvents();
    updateCursor();
  }

  function resize() {
    fitCanvas(canvas, ctx);
    if (discCanvas && discCtx) fitCanvas(discCanvas, discCtx);
    redraw();
  }

  function resizeDiscCanvas() {
  }

  function fitCanvas(c, cCtx) {
    if (!c) return;
    const parent = c.parentElement;
    if (!parent) return;
    const w = parent.clientWidth;
    const h = parent.clientHeight;
    if (w <= 0 || h <= 0) {
      c.style.width = LOGICAL_W + 'px';
      c.style.height = LOGICAL_H + 'px';
      c.width = LOGICAL_W * devicePixelRatio;
      c.height = LOGICAL_H * devicePixelRatio;
      cCtx.setTransform(devicePixelRatio, 0, 0, devicePixelRatio, 0, 0);
      return;
    }
    const aspect = LOGICAL_W / LOGICAL_H;
    let cw, ch;
    if (w / h > aspect) {
      ch = Math.min(h, LOGICAL_H);
      cw = ch * aspect;
    } else {
      cw = Math.min(w, LOGICAL_W);
      ch = cw / aspect;
    }
    c.style.width = cw + 'px';
    c.style.height = ch + 'px';
    c.width = LOGICAL_W * devicePixelRatio;
    c.height = LOGICAL_H * devicePixelRatio;
    cCtx.setTransform(devicePixelRatio, 0, 0, devicePixelRatio, 0, 0);
  }

  function setupPointerEvents() {
    canvas.addEventListener('pointerdown', onPointerDown, { passive: false });
    canvas.addEventListener('pointermove', onPointerMove, { passive: false });
    canvas.addEventListener('pointerup', onPointerUp, { passive: false });
    canvas.addEventListener('pointerleave', onPointerUp);
    canvas.addEventListener('pointercancel', onPointerUp);

    canvas.addEventListener('touchstart', (e) => e.preventDefault(), { passive: false });
    canvas.addEventListener('touchmove', (e) => e.preventDefault(), { passive: false });
  }

  function getCanvasCoords(e) {
    const rect = canvas.getBoundingClientRect();
    if (rect.width === 0 || rect.height === 0) return { x: 0, y: 0 };
    return {
      x: cleanCoord((e.clientX - rect.left) / rect.width),
      y: cleanCoord((e.clientY - rect.top) / rect.height),
    };
  }

  // A line may run over the edge of the canvas, but not endlessly. Four decimals
  // are finer than a pixel, and halve what we have to send.
  function cleanCoord(value) {
    const limited = Math.min(1.5, Math.max(-0.5, value));
    return Math.round(limited * 10000) / 10000;
  }

  function pointDist(a, b) {
    const dx = (b.x - a.x) * LOGICAL_W;
    const dy = (b.y - a.y) * LOGICAL_H;
    return Math.sqrt(dx * dx + dy * dy);
  }

  // ── Pointer handlers ──────────────────────────────────────

  function onPointerDown(e) {
    if (!drawingEnabled) return;
    e.preventDefault();
    canvas.setPointerCapture(e.pointerId);
    isDrawing = true;
    startStroke(getCanvasCoords(e));
  }

  function startStroke(pt) {
    currentStroke = {
      id: Date.now() + '-' + Math.random().toString(36).slice(2, 6),
      points: [pt],
      color: currentTool === 'eraser' ? '#ffffff' : currentColor,
      size: currentTool === 'eraser' ? currentSize * 3 : currentSize,
      tool: currentTool,
    };
    ctx.beginPath();
    ctx.arc(pt.x * LOGICAL_W, pt.y * LOGICAL_H, currentStroke.size / 2, 0, Math.PI * 2);
    ctx.fillStyle = currentStroke.color;
    ctx.fill();

    if (liveStreaming && onDrawStartCallback) {
      onDrawStartCallback({
        id: currentStroke.id,
        color: currentStroke.color,
        size: currentStroke.size,
        tool: currentStroke.tool,
        point: pt,
      });
    }
    pointBuffer = [];
    if (pointBufferTimer) clearInterval(pointBufferTimer);
    pointBufferTimer = setInterval(flushPointBuffer, POINT_BUFFER_INTERVAL);
  }

  function onPointerMove(e) {
    if (!isDrawing || !currentStroke) return;
    e.preventDefault();
    const pt = getCanvasCoords(e);
    const lastPt = currentStroke.points[currentStroke.points.length - 1];
    if (lastPt && pointDist(lastPt, pt) < MIN_POINT_DIST) return;
    currentStroke.points.push(pt);
    if (liveStreaming) {
      pointBuffer.push(pt);
    }
    if (currentStroke.points.length >= MAX_STROKE_POINTS) {
      // Carry on in a new stroke, before this one gets too long to send.
      finishStroke();
      startStroke(pt);
    }
    redrawCanvas();
  }

  function onPointerUp(e) {
    flushCurrentStroke();
  }

  // ── Point buffering ───────────────────────────────────────

  function flushPointBuffer() {
    while (pointBuffer.length > 0) {
      const points = pointBuffer.splice(0, MAX_BATCH_POINTS);
      onDrawPointsCallback({ id: currentStroke.id, points });
    }
  }

  // ── Stroke finalization ───────────────────────────────────

  function flushCurrentStroke() {
    if (!isDrawing || !currentStroke) return;
    isDrawing = false;
    finishStroke();
  }

  function finishStroke() {
    if (pointBufferTimer) {
      clearInterval(pointBufferTimer);
      pointBufferTimer = null;
    }

    if (liveStreaming) {
      flushPointBuffer();
      if (onDrawEndCallback) onDrawEndCallback({ id: currentStroke.id });
    }

    myStrokes.push(currentStroke);
    upsertStroke(currentStroke);
    if (onStrokeCallback) onStrokeCallback(currentStroke);
    currentStroke = null;
  }

  // Replace the stroke with this id if we have it, otherwise add it.
  function upsertStroke(stroke) {
    const index = allStrokes.findIndex((s) => s.id === stroke.id);
    if (index !== -1) allStrokes[index] = stroke;
    else if (allStrokes.length < MAX_STROKES) allStrokes.push(stroke);
  }

  function disableDrawing() {
    flushCurrentStroke();
    drawingEnabled = false;
    canvas.style.cursor = 'default';
  }

  // ── Redraw ────────────────────────────────────────────────

  function redrawCanvas() {
    drawAllStrokes(ctx, allStrokes);
    if (currentStroke) drawStroke(ctx, currentStroke);
    if (activeRemoteStroke && activeRemoteStroke.points.length >= 1) {
      drawStroke(ctx, activeRemoteStroke);
    }
  }

  function drawStroke(cCtx, stroke) {
    if (!stroke || stroke.points.length < 1) return;
    cCtx.save();
    cCtx.lineCap = 'round';
    cCtx.lineJoin = 'round';
    cCtx.strokeStyle = stroke.color;
    cCtx.lineWidth = stroke.size;
    cCtx.globalCompositeOperation = stroke.tool === 'eraser' ? 'destination-out' : 'source-over';
    cCtx.beginPath();

    const pts = stroke.points;
    const toX = (i) => pts[i].x * LOGICAL_W;
    const toY = (i) => pts[i].y * LOGICAL_H;

    if (pts.length === 1) {
      cCtx.arc(toX(0), toY(0), stroke.size / 2, 0, Math.PI * 2);
      cCtx.fillStyle = stroke.color;
      cCtx.fill();
    } else if (pts.length === 2) {
      cCtx.moveTo(toX(0), toY(0));
      cCtx.lineTo(toX(1), toY(1));
      cCtx.stroke();
    } else {
      cCtx.moveTo(toX(0), toY(0));
      for (let i = 1; i < pts.length - 1; i++) {
        const midX = (toX(i) + toX(i + 1)) / 2;
        const midY = (toY(i) + toY(i + 1)) / 2;
        cCtx.quadraticCurveTo(toX(i), toY(i), midX, midY);
      }
      cCtx.lineTo(toX(pts.length - 1), toY(pts.length - 1));
      cCtx.stroke();
    }

    cCtx.restore();
  }

  function drawAllStrokes(cCtx, strokes) {
    if (!cCtx) return;
    cCtx.clearRect(0, 0, LOGICAL_W, LOGICAL_H);
    strokes.forEach((s) => drawStroke(cCtx, s));
  }

  function redraw() {
    drawAllStrokes(ctx, allStrokes);
    if (discCtx) drawAllStrokes(discCtx, allStrokes);
  }

  // ── Remote stroke handlers (live streaming) ───────────────

  function handleDrawStart(data) {
    if (!data || !data.id || !data.point) return;
    handleDrawEnd({}); // in case we missed the end of the last one
    activeRemoteStroke = {
      id: data.id,
      points: [data.point],
      color: data.color || '#000000',
      size: data.size || 8,
      tool: data.tool || 'pen',
    };
    redrawCanvas();
  }

  function handleDrawPoints(data) {
    if (!activeRemoteStroke || !data || !data.id || !data.points) return;
    if (activeRemoteStroke.id !== data.id) return;
    activeRemoteStroke.points.push(...data.points);
    redrawCanvas();
  }

  function handleDrawEnd(data) {
    if (!activeRemoteStroke) return;
    if (data && data.id && activeRemoteStroke.id !== data.id) return;
    upsertStroke(activeRemoteStroke);
    activeRemoteStroke = null;
    redrawCanvas();
  }

  function setLiveStreaming(enabled) {
    liveStreaming = enabled;
  }

  // ── Complete stroke handlers (reveal mode / server storage) ──

  function isStroke(s) {
    return !!s && Array.isArray(s.points) && s.points.length > 0;
  }

  function revealTurnStrokes(strokes) {
    strokes.filter(isStroke).forEach(upsertStroke);
    redrawCanvas();
  }

  // The server's copy of the whole canvas replaces ours.
  function setStrokes(strokes) {
    allStrokes = (Array.isArray(strokes) ? strokes : []).filter(isStroke).slice(0, MAX_STROKES);
    activeRemoteStroke = null;
    redrawCanvas();
  }

  // ── Palette & tools ───────────────────────────────────────

  function buildPalette() {
    const palette = document.getElementById('palette');
    if (!palette) return;
    palette.innerHTML = '';
    COLORS.forEach((c) => {
      const swatch = UI.el('div', 'color-swatch' + (c === currentColor ? ' active' : ''));
      swatch.style.background = c;
      if (c === '#000000') swatch.style.border = '2px solid #555';
      swatch.onclick = () => {
        setColor(c);
        palette.querySelectorAll('.color-swatch').forEach((s) => s.classList.remove('active'));
        swatch.classList.add('active');
      };
      palette.appendChild(swatch);
    });
  }

  function setColor(c) { currentColor = c; currentTool = 'pen'; updateToolUI(); updateCursor(); }
  function setSize(s) { currentSize = s; updateCursor(); }
  function setTool(t) { currentTool = t; updateToolUI(); updateCursor(); }

  function updateToolUI() {
    const eraserBtn = document.getElementById('btn-eraser');
    if (eraserBtn) eraserBtn.classList.toggle('active', currentTool === 'eraser');
  }

  function isTouchDevice() {
    return 'ontouchstart' in window || navigator.maxTouchPoints > 0;
  }

  function updateCursor() {
    if (!canvas) return;
    if (isTouchDevice()) return;
    const isEraser = currentTool === 'eraser';
    const size = isEraser ? currentSize * 3 : currentSize;
    const color = isEraser ? '#ffffff' : currentColor;
    const cursorSize = Math.max(size + 4, 16);
    const half = cursorSize / 2;

    const off = document.createElement('canvas');
    off.width = cursorSize;
    off.height = cursorSize;
    const octx = off.getContext('2d');

    if (isEraser) {
      octx.fillStyle = 'rgba(255,255,255,0.7)';
      octx.fillRect(1, 1, cursorSize - 2, cursorSize - 2);
      octx.strokeStyle = '#888';
      octx.lineWidth = 1.5;
      octx.strokeRect(1, 1, cursorSize - 2, cursorSize - 2);
    } else {
      octx.beginPath();
      octx.arc(half, half, size / 2, 0, Math.PI * 2);
      octx.fillStyle = color;
      octx.fill();
      octx.lineWidth = 2;
      octx.strokeStyle = color === '#000000' ? '#ffffff' : '#000000';
      octx.stroke();
    }

    canvas.style.cursor = 'url(' + off.toDataURL() + ') ' + half + ' ' + half + ', crosshair';
  }

  function enableDrawing() {
    drawingEnabled = true;
    myStrokes = []; // undo only reaches back to the start of this turn
    updateCursor();
  }

  // ── Other ─────────────────────────────────────────────────

  function undoLastStroke() {
    if (myStrokes.length === 0) return;
    const removed = myStrokes.pop();
    const idx = allStrokes.indexOf(removed);
    if (idx !== -1) allStrokes.splice(idx, 1);
    redrawCanvas();
  }

  function handleStrokeUndone(data) {
    if (!data || !data.strokeId) return;
    const idx = allStrokes.findIndex((s) => s && s.id === data.strokeId);
    if (idx !== -1) {
      allStrokes.splice(idx, 1);
      const myIdx = myStrokes.findIndex((s) => s && s.id === data.strokeId);
      if (myIdx !== -1) myStrokes.splice(myIdx, 1);
      redrawCanvas();
    }
  }

  function clearCanvas() {
    myStrokes = [];
    allStrokes = [];
    activeRemoteStroke = null;
    if (pointBufferTimer) {
      clearInterval(pointBufferTimer);
      pointBufferTimer = null;
    }
    pointBuffer = [];
    drawAllStrokes(ctx, allStrokes);
    if (discCtx) drawAllStrokes(discCtx, allStrokes);
  }

  function onStroke(cb) { onStrokeCallback = cb; }
  function onDrawStart(cb) { onDrawStartCallback = cb; }
  function onDrawPoints(cb) { onDrawPointsCallback = cb; }
  function onDrawEnd(cb) { onDrawEndCallback = cb; }
  function getStrokes() { return allStrokes; }

  return {
    init,
    resize,
    resizeDiscCanvas,
    enableDrawing,
    disableDrawing,
    flushCurrentStroke,
    setColor,
    setSize,
    setTool,
    setLiveStreaming,
    setStrokes,
    handleDrawStart,
    handleDrawPoints,
    handleDrawEnd,
    handleStrokeUndone,
    revealTurnStrokes,
    undoLastStroke,
    clearCanvas,
    onStroke,
    onDrawStart,
    onDrawPoints,
    onDrawEnd,
    getStrokes,
    COLORS,
  };
})();
