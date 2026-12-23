const {
  LIMITS,
  SETTINGS_RANGES,
  VALID_MODES,
  VALID_VISIBILITY,
  VALID_CATEGORIES,
} = require('./constants');

// Everything a client sends goes through one of these. Each returns a clean copy
// with only the fields we know, or null if the data is not usable.

const VALID_TOOLS = ['pen', 'eraser'];

// A stroke may run over the edge of the canvas and come back.
const POINT_MIN = -0.5;
const POINT_MAX = 1.5;

function isObject(value) {
  return value !== null && typeof value === 'object';
}

// Leaves < and & alone: the client escapes text when it shows it.
function text(value, maxLength) {
  if (typeof value !== 'string') return null;
  const clean = value
    .replace(/\s+/g, ' ')
    // Control characters, and invisible ones that can reorder the text around them.
    .replace(/[\p{Cc}\u200b\u202a-\u202e\u2060\u2066-\u2069]/gu, '')
    .trim();
  return Array.from(clean).slice(0, maxLength).join('') || null;
}

function id(value) {
  return typeof value === 'string' && /^[\w-]{1,40}$/.test(value) ? value : null;
}

function roomCode(value) {
  const code = typeof value === 'string' ? value.trim() : '';
  return /^\d{6}$/.test(code) ? code : null;
}

function isCoordinate(n) {
  return Number.isFinite(n) && n >= POINT_MIN && n <= POINT_MAX;
}

function points(value, maxCount) {
  if (!Array.isArray(value) || value.length === 0 || value.length > maxCount) return null;
  const valid = value.every((p) => isObject(p) && isCoordinate(p.x) && isCoordinate(p.y));
  return valid ? value.map(({ x, y }) => ({ x, y })) : null;
}

function brush(data) {
  const { tool, color, size } = data;
  if (!id(data.id) || !VALID_TOOLS.includes(tool)) return null;
  if (typeof color !== 'string' || !/^#[0-9a-f]{6}$/i.test(color)) return null;
  if (!Number.isFinite(size) || size < 1 || size > 100) return null;
  return { id: data.id, tool, color, size };
}

function stroke(data) {
  const base = brush(data);
  const all = points(data.points, LIMITS.STROKE_POINTS_MAX);
  return base && all && { ...base, points: all };
}

function strokeStart(data) {
  const base = brush(data);
  const first = points([data.point], 1);
  return base && first && { ...base, point: first[0] };
}

function strokePoints(data) {
  const next = points(data.points, LIMITS.DRAW_POINTS_MAX);
  return id(data.id) && next && { id: data.id, points: next };
}

function strokeEnd(data) {
  return id(data.id) && { id: data.id };
}

// 'skip' or a player id
function vote(data) {
  return id(data.targetId);
}

function guess(data) {
  return text(data.guess, LIMITS.GUESS_MAX);
}

// Leaves out anything unknown or invalid, and moves numbers into their range.
function settings(data) {
  if (!isObject(data)) return {};
  const clean = {};

  const choices = {
    mode: VALID_MODES,
    drawingVisibility: VALID_VISIBILITY,
    wordCategory: VALID_CATEGORIES,
    persistDrawings: [true, false],
  };
  Object.entries(choices).forEach(([key, valid]) => {
    if (valid.includes(data[key])) clean[key] = data[key];
  });

  Object.entries(SETTINGS_RANGES).forEach(([key, { min, max }]) => {
    const value = typeof data[key] === 'string' ? parseFloat(data[key]) : data[key];
    if (Number.isFinite(value)) clean[key] = Math.min(max, Math.max(min, Math.round(value)));
  });

  return clean;
}

module.exports = {
  isObject,
  text,
  id,
  roomCode,
  stroke,
  strokeStart,
  strokePoints,
  strokeEnd,
  vote,
  guess,
  settings,
};
