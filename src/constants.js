// ─── Timing ─────────────────────────────────────────────────
const TIMING = {
  ROLE_REVEAL_DURATION: 4000,
  ROUND_TRANSITION: 5000,
  WORD_GUESS_DURATION: 15000,
  PLAY_AGAIN_WAIT: 30000,
  DRAW_GRACE_PERIOD: 1000,
  // How long a player's seat is kept after their connection drops. A lobby waits
  // longer: phones cut the connection while you are sending friends the code.
  SEAT_HOLD_LOBBY: 120000,
  SEAT_HOLD_GAME: 30000,
  ROOM_IDLE_MAX: 30 * 60000,
  ROOM_SWEEP_INTERVAL: 60000,
};

// ─── Limits ─────────────────────────────────────────────────
const LIMITS = {
  PLAYER_NAME_MAX: 20,
  CHAT_MESSAGE_MAX: 200,
  GUESS_MAX: 50,
  DRAW_POINTS_MAX: 100,
  STROKE_POINTS_MAX: 500,
  CANVAS_STROKES_MAX: 2000,
  CANVAS_POINTS_MAX: 100000,
  CHAT_HISTORY_MAX: 200,
  PERSISTENT_SCORES_MAX: 5000,
  PAYLOAD_BYTES_MAX: 64 * 1024, // a full-length stroke is about 25 KB
};

// ─── Players needed to start, by number of imposters ────────
const MIN_PLAYERS = { 1: 3, 2: 6 };

// ─── Rate limits, per connection ────────────────────────────
// `burst` leaves room for what a client sends at once after a short dropout.
const RATE_LIMITS = {
  stream: { burst: 300, perSecond: 60 }, // a stroke being drawn: about 33 a second
  stroke: { burst: 60, perSecond: 20 }, // finished strokes and undo
  chat: { burst: 5, perSecond: 1 },
  room: { burst: 10, perSecond: 0.2 }, // creating, joining and coming back
  action: { burst: 20, perSecond: 5 }, // everything else
};

// ─── Ranges ─────────────────────────────────────────────────
const SETTINGS_RANGES = {
  maxPlayers: { min: 3, max: 12 },
  drawTime: { min: 5, max: 30 },
  drawingPasses: { min: 1, max: 3 },
  discussionTime: { min: 10, max: 180 },
  votingTime: { min: 15, max: 90 },
  totalRounds: { min: 1, max: 10 },
  imposterCount: { min: 1, max: 2 },
};

const VALID_MODES = ['classic', 'blind'];
const VALID_VISIBILITY = ['live', 'reveal'];
const VALID_CATEGORIES = ['all', 'animals', 'food', 'objects', 'places', 'actions'];
const PLAYER_COLORS = [
  '#ff4060', '#ff8c00', '#ffcc00', '#00e87b', '#00cfff',
  '#7c5cff', '#ff69b4', '#40e0d0', '#ff6347', '#9370db',
  '#3cb371', '#ffa07a',
];

module.exports = {
  TIMING,
  LIMITS,
  MIN_PLAYERS,
  RATE_LIMITS,
  SETTINGS_RANGES,
  VALID_MODES,
  VALID_VISIBILITY,
  VALID_CATEGORIES,
  PLAYER_COLORS,
};
