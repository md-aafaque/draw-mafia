const WordBank = require('./WordBank');
const RoomManager = require('./RoomManager');
const { TIMING, LIMITS, MIN_PLAYERS } = require('./constants');

const EJECTED_REASON = 'You were voted out by the other players.';

// ─── Helpers ────────────────────────────────────────────────────────────────

function shuffleArray(arr) {
  const a = arr.slice();
  for (let i = a.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [a[i], a[j]] = [a[j], a[i]];
  }
  return a;
}

// A player takes part in the game until they are voted out or leave. This is
// separate from isConnected, which only says whether their socket is up.
function isPlaying(player) {
  return !!player && !player.isEjected && !player.hasLeft;
}

function getActivePlayers(room) {
  const result = [];
  room.players.forEach((p, id) => {
    if (isPlaying(p)) result.push(id);
  });
  return result;
}

function getImposterCount(room) {
  return (room.settings && room.settings.imposterCount) || 1;
}

function getVisibility(room) {
  return (room.settings && room.settings.drawingVisibility) || 'live';
}

// What one player may know about their own role. A blind-mode imposter must not
// be able to tell, so they look like any other artist.
function roleFor(gs, playerId) {
  const isImposter = gs.imposters.includes(playerId);
  if (isImposter && gs.mode !== 'blind') {
    return {
      role: 'imposter',
      word: null,
      wordLength: gs.word ? gs.word.length : 0,
      category: gs.category,
    };
  }
  const word = isImposter ? gs.imposterWord : gs.word;
  return {
    role: 'artist',
    word,
    wordLength: word ? word.length : 0,
    category: gs.category,
  };
}

function isDrawer(gs, playerId) {
  return gs.phase === 'drawing' && gs.turnOrder[gs.currentTurnIndex] === playerId;
}

// True for a moment after a turn ends, so that a stroke already under way when
// the timer ran out still counts.
function isInGrace(gs, playerId) {
  const grace = gs.drawGrace;
  return !!grace && grace.playerId === playerId && Date.now() < grace.until;
}

function isCorrectGuess(gs, guess) {
  const normalize = (s) => (s || '').trim().toLowerCase();
  return normalize(guess) === normalize(gs.word);
}

// A game has one timer: the end of the current turn or phase.
function startTimer(gs, ms, onEnd) {
  clearTimeout(gs.timer);
  gs.endsAt = Date.now() + ms;
  gs.timer = setTimeout(onEnd, ms);
}

function postChat(io, room, message) {
  const entry = { ...message, timestamp: Date.now() };
  room.chat.push(entry);
  if (room.chat.length > LIMITS.CHAT_HISTORY_MAX) room.chat.shift();
  io.to(room.code).emit('chat-message', entry);
}

function emitSystemMessage(io, room, message) {
  postChat(io, room, { system: true, message });
}

function toOthers(io, room, playerId) {
  return io.to(room.code).except(room.players.get(playerId).socketId);
}

function playerName(room, playerId) {
  const p = room.players.get(playerId);
  return (p && p.name) || playerId;
}

// ─── Messages about the current phase ───────────────────────────────────────
// Sent to everyone when a phase starts, and again to a player who reconnects.

function roundInfo(gs) {
  return { round: gs.round, totalRounds: gs.totalRounds, phase: 'role-reveal' };
}

function turnInfo(room) {
  const gs = room.gameState;
  return {
    playerId: gs.turnOrder[gs.currentTurnIndex],
    turnIndex: gs.currentTurnIndex,
    pass: gs.currentPass,
    drawTime: (room.settings && room.settings.drawTime) || 15,
  };
}

function phaseInfo(room) {
  const gs = room.gameState;
  const settings = room.settings || {};
  const info = { phase: gs.phase, round: gs.round, totalRounds: gs.totalRounds };

  switch (gs.phase) {
    case 'drawing':
      info.drawingVisibility = getVisibility(room);
      info.persistDrawings = !!settings.persistDrawings;
      break;
    case 'discussion':
      info.duration = settings.discussionTime || 60;
      break;
    case 'voting':
      info.duration = settings.votingTime || 30;
      info.players = gs.candidates.map((id) => ({ id, name: playerName(room, id) }));
      info.voted = Object.keys(gs.votes);
      info.snipeUsed = gs.snipeUsed;
      break;
    case 'word-guess':
      info.duration = TIMING.WORD_GUESS_DURATION / 1000;
      info.imposterId = gs.caughtImposterId;
      info.imposterName = playerName(room, gs.caughtImposterId);
      break;
  }
  return info;
}

function playAgainInfo(gs) {
  return {
    playAgainPlayers: Array.from(gs.playAgain),
    timeLeftMs: gs.playAgainDeadline ? Math.max(0, gs.playAgainDeadline - Date.now()) : null,
  };
}

// ─── Strokes ────────────────────────────────────────────────────────────────

// Returns false if the canvas is full, or the id is taken by another stroke. The
// same stroke may come in twice: cut off when the turn ended, then in full.
function saveStroke(gs, strokes, stroke) {
  const all = gs.canvasStrokes.concat(gs.turnStrokes);

  const existing = all.find((s) => s.id === stroke.id);
  if (existing) {
    if (existing.playerId !== stroke.playerId || existing.turn !== stroke.turn) return false;
    existing.points = stroke.points;
    return true;
  }

  const pointCount = all.reduce((sum, s) => sum + s.points.length, stroke.points.length);
  if (all.length >= LIMITS.CANVAS_STROKES_MAX || pointCount > LIMITS.CANVAS_POINTS_MAX) return false;

  strokes.push(stroke);
  return true;
}

// The other players have already seen this stroke, but its finished version never
// came. Keep what they saw.
function keepLiveStroke(gs) {
  if (gs.liveStroke) saveStroke(gs, gs.canvasStrokes, gs.liveStroke);
  gs.liveStroke = null;
}

// ─── Score calculation ──────────────────────────────────────────────────────

function calculateScores(room, result) {
  const gs = room.gameState;
  const roundScores = {};

  getActivePlayers(room).forEach((id) => {
    roundScores[id] = 0;
  });

  const isBlind = gs.mode === 'blind';
  const impostersSet = new Set(gs.imposters);

  const wrongVoters = Object.keys(gs.votes).filter(
    (voterId) => gs.votes[voterId] !== '__skip__' && !impostersSet.has(gs.votes[voterId])
  );

  switch (result.result) {
    case 'caught':
    case 'imposter-disconnected': {
      gs.artists.forEach((id) => {
        if (roundScores[id] !== undefined) {
          roundScores[id] += isBlind ? 120 : 100;
        }
      });
      wrongVoters.forEach((id) => {
        if (roundScores[id] !== undefined) {
          roundScores[id] -= 50;
        }
      });
      break;
    }

    case 'word-guessed': {
      gs.imposters.forEach((id) => {
        if (roundScores[id] !== undefined) {
          roundScores[id] += 250;
        }
      });
      wrongVoters.forEach((id) => {
        if (roundScores[id] !== undefined) {
          roundScores[id] -= 50;
        }
      });
      break;
    }

    case 'survived':
    case 'artists-left':
    case 'wrong-vote': {
      gs.imposters.forEach((id) => {
        if (roundScores[id] !== undefined) {
          roundScores[id] += isBlind ? 180 : 150;
        }
      });
      wrongVoters.forEach((id) => {
        if (roundScores[id] !== undefined) {
          roundScores[id] -= 50;
        }
      });
      break;
    }

    default:
      break;
  }

  Object.keys(roundScores).forEach((id) => {
    if (gs.scores[id] === undefined) gs.scores[id] = 0;
    gs.scores[id] += roundScores[id];
  });

  return roundScores;
}

// ─── Game Engine ────────────────────────────────────────────────────────────

const GameEngine = {
  startGame(io, room) {
    if (room.state !== 'lobby') return { error: 'Game already in progress' };

    const playerIds = Array.from(room.players.keys());
    const imposterCount = getImposterCount(room);
    const minPlayers = MIN_PLAYERS[imposterCount];

    if (playerIds.length < minPlayers) {
      return {
        error: imposterCount > 1
          ? imposterCount + ' imposters need at least ' + minPlayers + ' players'
          : 'Not enough players',
      };
    }

    if (playerIds.some((id) => !room.players.get(id).isConnected)) {
      return { error: 'Someone is still reconnecting. Wait for them, or kick them.' };
    }

    const allReady = playerIds.every((id) => room.players.get(id).isHost || room.ready.has(id));
    if (!allReady) return { error: 'Not all players are ready' };

    room.state = 'playing';
    room.players.forEach((p) => {
      p.isEjected = false;
      p.hasLeft = false;
    });

    // Kept on the room, so back-to-back games don't repeat a word.
    if (!room.wordBankSession) room.wordBankSession = WordBank.createSession();
    const wordBankSession = room.wordBankSession;

    const category = (room.settings && room.settings.wordCategory) || 'all';
    let word = null;
    let imposterWord = null;
    const mode = (room.settings && room.settings.mode) || 'classic';
    if (mode === 'blind') {
      const pair = wordBankSession.getWordPair(category);
      word = pair.artistWord;
      imposterWord = pair.imposterWord;
    } else {
      word = wordBankSession.getRandomWord(category);
    }

    const scores = {};
    playerIds.forEach((id) => {
      scores[id] = RoomManager.getPersistentScore(room.players.get(id).name);
    });

    const shuffled = shuffleArray(playerIds);
    const imposters = shuffled.slice(0, imposterCount);
    const artists = shuffled.slice(imposterCount);

    room.gameState = {
      mode,
      round: 0,
      totalRounds: (room.settings && room.settings.totalRounds) || 3,
      phase: null,
      category,
      word,
      imposterWord,
      imposters,
      artists,
      turnOrder: [],
      turnNumber: 0,
      currentTurnIndex: 0,
      currentPass: 1,
      canvasStrokes: [],
      turnStrokes: [], // hidden until the turn ends, in reveal mode
      liveStroke: null, // being drawn right now, in live mode
      candidates: [],
      votes: {},
      scores,
      timer: null,
      endsAt: 0,
    };

    GameEngine.startRound(io, room);

    io.to(room.code).emit('game-started');
  },

  startRound(io, room) {
    const gs = room.gameState;

    gs.votes = {};
    gs.phase = 'role-reveal';

    // Someone may have left while the last round's results were showing.
    if (GameEngine.endIfUnplayable(io, room)) return;

    const active = getActivePlayers(room);

    gs.round++;
    room.currentRound = gs.round;

    const impostersSet = new Set(gs.imposters);
    gs.artists = active.filter((id) => !impostersSet.has(id));

    gs.turnOrder = shuffleArray(active);
    gs.turnStrokes = [];
    gs.liveStroke = null;
    if (!(room.settings && room.settings.persistDrawings)) {
      gs.canvasStrokes = [];
    }
    gs.currentTurnIndex = 0;
    gs.currentPass = 1;
    gs.snipeUsed = false;
    gs.snipeMissed = false;

    active.forEach((playerId) => {
      const player = room.players.get(playerId);
      if (player.socketId) io.to(player.socketId).emit('role-assigned', roleFor(gs, playerId));
    });

    io.to(room.code).emit('round-started', roundInfo(gs));

    emitSystemMessage(io, room, 'Round ' + gs.round + ' of ' + gs.totalRounds + ' begins!');

    startTimer(gs, TIMING.ROLE_REVEAL_DURATION, () => GameEngine.startDrawingPhase(io, room));
  },

  startDrawingPhase(io, room) {
    const gs = room.gameState;

    gs.phase = 'drawing';
    const info = phaseInfo(room);
    io.to(room.code).emit('phase-changed', info);

    if (info.persistDrawings && gs.canvasStrokes.length > 0) {
      io.to(room.code).emit('canvas-strokes', gs.canvasStrokes);
    }

    GameEngine.startTurn(io, room);
  },

  startTurn(io, room) {
    const gs = room.gameState;
    const turn = turnInfo(room);

    if (!isPlaying(room.players.get(turn.playerId))) {
      GameEngine.advanceTurn(io, room);
      return;
    }

    gs.turnNumber++;
    io.to(room.code).emit('turn-started', turn);

    startTimer(gs, turn.drawTime * 1000, () => GameEngine.endTurn(io, room));
  },

  // The handlers below get payloads that have been through validate.js.

  // In live mode the others follow a stroke as it is drawn.
  handleDrawStart(io, room, playerId, start) {
    const gs = room.gameState;
    if (!gs || !isDrawer(gs, playerId) || getVisibility(room) === 'reveal') return;

    keepLiveStroke(gs);
    if (gs.canvasStrokes.some((s) => s.id === start.id)) return;

    const { point, ...brush } = start;
    gs.liveStroke = { ...brush, playerId, turn: gs.turnNumber, points: [point] };
    toOthers(io, room, playerId).emit('draw-start', start);
  },

  handleDrawPoints(io, room, playerId, { id, points }) {
    const gs = room.gameState;
    if (!gs || !isDrawer(gs, playerId)) return;

    const live = gs.liveStroke;
    if (!live || live.id !== id) return;
    if (live.points.length + points.length > LIMITS.STROKE_POINTS_MAX) return;

    live.points.push(...points);
    toOthers(io, room, playerId).emit('draw-points', { id, points });
  },

  handleDrawEnd(io, room, playerId, { id }) {
    const gs = room.gameState;
    if (!gs || !isDrawer(gs, playerId)) return;
    if (!gs.liveStroke || gs.liveStroke.id !== id) return;

    toOthers(io, room, playerId).emit('draw-end', { id });
  },

  // The finished stroke. This is the version the server keeps.
  handleDraw(io, room, playerId, data) {
    const gs = room.gameState;
    if (!gs) return;

    const isCurrentTurn = isDrawer(gs, playerId);
    if (!isCurrentTurn && !isInGrace(gs, playerId)) return;

    const turn = isCurrentTurn ? gs.turnNumber : gs.drawGrace.turn;
    const stroke = { ...data, playerId, turn };

    if (isCurrentTurn) {
      gs.liveStroke = null;
      const isHidden = getVisibility(room) === 'reveal';
      saveStroke(gs, isHidden ? gs.turnStrokes : gs.canvasStrokes, stroke);
    } else if (saveStroke(gs, gs.canvasStrokes, stroke)) {
      // The turn is already over, so everyone else has a cut-off version of this
      // stroke, or none at all.
      io.to(room.code).emit('turn-strokes', [stroke]);
    }
  },

  handleUndoStroke(io, room, playerId) {
    const gs = room.gameState;
    if (!gs || !isDrawer(gs, playerId)) return;

    // Only strokes from this turn, so nobody can erase what others drew.
    const strokes = getVisibility(room) === 'reveal' ? gs.turnStrokes : gs.canvasStrokes;
    const index = strokes.findLastIndex(
      (s) => s.playerId === playerId && s.turn === gs.turnNumber
    );
    if (index === -1) return;

    const [removed] = strokes.splice(index, 1);
    io.to(room.code).emit('stroke-undone', { strokeId: removed.id });
  },

  handleDoneDrawing(io, room, playerId) {
    const gs = room.gameState;
    if (!gs || !isDrawer(gs, playerId)) return;

    GameEngine.endTurn(io, room);
  },

  endTurn(io, room) {
    const gs = room.gameState;

    keepLiveStroke(gs);
    if (gs.turnStrokes.length > 0) {
      io.to(room.code).emit('turn-strokes', gs.turnStrokes);
      gs.canvasStrokes.push(...gs.turnStrokes);
      gs.turnStrokes = [];
    }

    const currentPlayer = gs.turnOrder[gs.currentTurnIndex];

    gs.drawGrace = {
      playerId: currentPlayer,
      turn: gs.turnNumber,
      until: Date.now() + TIMING.DRAW_GRACE_PERIOD,
    };

    io.to(room.code).emit('turn-ended', { playerId: currentPlayer });

    GameEngine.advanceTurn(io, room);
  },

  advanceTurn(io, room) {
    const gs = room.gameState;

    gs.currentTurnIndex++;

    if (gs.currentTurnIndex >= gs.turnOrder.length) {
      gs.currentPass++;
      gs.currentTurnIndex = 0;
    }

    const drawingPasses = (room.settings && room.settings.drawingPasses) || 2;

    if (gs.currentPass > drawingPasses) {
      GameEngine.startDiscussionPhase(io, room);
    } else {
      GameEngine.startTurn(io, room);
    }
  },

  startDiscussionPhase(io, room) {
    const gs = room.gameState;

    gs.phase = 'discussion';
    const info = phaseInfo(room);
    io.to(room.code).emit('phase-changed', info);

    startTimer(gs, info.duration * 1000, () => GameEngine.startVotingPhase(io, room));
  },

  handleChat(io, room, playerId, message) {
    const player = room.players.get(playerId);

    if (room.state === 'playing') {
      const isOpen = ['drawing', 'discussion', 'voting'].includes(room.gameState.phase);
      if (!isOpen || !isPlaying(player)) return;
    }

    postChat(io, room, { playerId, playerName: player.name, message });
  },

  startVotingPhase(io, room) {
    const gs = room.gameState;

    gs.phase = 'voting';
    gs.votes = {};
    gs.candidates = getActivePlayers(room);
    const info = phaseInfo(room);
    io.to(room.code).emit('phase-changed', info);

    startTimer(gs, info.duration * 1000, () => GameEngine.resolveVote(io, room));
  },

  handleVote(io, room, playerId, targetId) {
    const gs = room.gameState;
    if (!gs || gs.phase !== 'voting') return;
    if (!isPlaying(room.players.get(playerId))) return;
    if (gs.votes[playerId] !== undefined) return;
    if (playerId === targetId) return;

    if (targetId === 'skip') {
      gs.votes[playerId] = '__skip__';
    } else {
      if (!gs.candidates.includes(targetId)) return;
      gs.votes[playerId] = targetId;
    }

    io.to(room.code).emit('vote-cast', { playerId });

    GameEngine.resolveIfAllVoted(io, room);
  },

  resolveIfAllVoted(io, room) {
    const gs = room.gameState;
    const allVoted = getActivePlayers(room).every((id) => gs.votes[id] !== undefined);
    if (allVoted) GameEngine.resolveVote(io, room);
  },

  resolveVote(io, room) {
    const gs = room.gameState;
    if (!gs || gs.phase === 'results') return;

    const tally = {};
    Object.values(gs.votes).forEach((targetId) => {
      if (targetId === '__skip__') return;
      tally[targetId] = (tally[targetId] || 0) + 1;
    });

    const targets = Object.keys(tally);
    let maxVotes = 0;
    targets.forEach((id) => {
      if (tally[id] > maxVotes) maxVotes = tally[id];
    });

    const topTargets = targets.filter((id) => tally[id] === maxVotes);

    const impostersSet = new Set(gs.imposters);
    let accusedId = null;
    let wasImposter = false;

    const skipCount = Object.values(gs.votes).filter((v) => v === '__skip__').length;

    if (topTargets.length === 1 && maxVotes > 0 && maxVotes > skipCount) {
      accusedId = topTargets[0];
      wasImposter = impostersSet.has(accusedId);
    }

    io.to(room.code).emit('vote-results', {
      votes: gs.votes,
      accusedId,
      wasImposter,
    });

    if (accusedId) {
      const accusedName = playerName(room, accusedId);
      if (wasImposter) {
        emitSystemMessage(io, room, accusedName + ' was the imposter! They have been caught.');
      } else {
        emitSystemMessage(io, room, accusedName + ' was voted out — they were an artist!');
      }
    } else {
      emitSystemMessage(io, room, 'No one was voted out this round.');
    }

    if (accusedId && wasImposter) {
      if (gs.mode === 'classic') {
        GameEngine.startWordGuess(io, room, accusedId);
      } else {
        GameEngine.endRound(io, room, {
          result: 'caught',
          caughtImposters: [accusedId],
        });
      }
    } else if (accusedId && !wasImposter) {
      const p = room.players.get(accusedId);
      if (p) {
        p.isEjected = true;
        io.to(p.socketId).emit('ejected', { reason: EJECTED_REASON });
        io.to(room.code).emit('room-updated', {
          room: RoomManager.getSanitizedRoom(room.code),
        });
      }

      GameEngine.endRound(io, room, {
        result: 'wrong-vote',
        ejectedId: accusedId,
        gameOver: getActivePlayers(room).length <= getImposterCount(room) * 2,
      });
    } else {
      // Tie or all skipped — round counts, continue to next
      GameEngine.endRound(io, room, { result: 'survived' });
    }
  },

  startWordGuess(io, room, imposterId) {
    const gs = room.gameState;

    gs.phase = 'word-guess';
    gs.caughtImposterId = imposterId;
    io.to(room.code).emit('phase-changed', phaseInfo(room));

    startTimer(gs, TIMING.WORD_GUESS_DURATION, () => {
      GameEngine.endRound(io, room, {
        result: 'caught',
        caughtImposters: [imposterId],
      });
    });
  },

  handleWordGuess(io, room, playerId, guess) {
    const gs = room.gameState;
    if (!gs || gs.phase !== 'word-guess') return;
    if (playerId !== gs.caughtImposterId) return;

    if (isCorrectGuess(gs, guess)) {
      GameEngine.endRound(io, room, {
        result: 'word-guessed',
        caughtImposters: [playerId],
      });
    } else {
      GameEngine.endRound(io, room, {
        result: 'caught',
        caughtImposters: [playerId],
      });
    }
  },

  handleSnipe(io, room, playerId, guess) {
    const gs = room.gameState;
    if (!gs || gs.phase !== 'voting') return;
    if (gs.mode === 'blind') return;
    if (!gs.imposters.includes(playerId)) return;
    if (gs.snipeUsed) return;

    gs.snipeUsed = true;

    if (isCorrectGuess(gs, guess)) {
      io.to(room.code).emit('snipe-result', {
        correct: true,
      });
      GameEngine.endRound(io, room, {
        result: 'word-guessed',
        caughtImposters: [playerId],
        viaSnipe: true,
      });
    } else {
      gs.snipeMissed = true;
      io.to(room.code).emit('snipe-result', {
        correct: false,
      });
    }
  },

  // The game can't go on once the imposters are gone, or once so few players are
  // left that a vote could no longer go against them. Pass the player who just
  // left, if there is one. Returns true if this ended the game.
  endIfUnplayable(io, room, leaverId) {
    const gs = room.gameState;
    const active = getActivePlayers(room);
    const noImposters = !gs.imposters.some((id) => active.includes(id));
    const tooFew = active.length <= getImposterCount(room) * 2;

    if (!noImposters && !tooFew) return false;

    if (noImposters || gs.imposters.includes(leaverId)) {
      GameEngine.endRound(io, room, {
        result: 'imposter-disconnected',
        caughtImposters: gs.imposters,
      });
    } else {
      GameEngine.endRound(io, room, { result: 'artists-left', gameOver: true });
    }
    return true;
  },

  endRound(io, room, result) {
    const gs = room.gameState;
    if (!gs || gs.phase === 'results') return;

    gs.phase = 'results';

    const roundScores = calculateScores(room, result);

    const gameOver =
      result.gameOver ||
      result.result === 'caught' ||
      result.result === 'word-guessed' ||
      result.result === 'imposter-disconnected' ||
      gs.round >= gs.totalRounds;

    let winner = null;
    if (gameOver) {
      if (result.result === 'caught' || result.result === 'imposter-disconnected') {
        winner = 'artists';
      } else {
        winner = 'imposter';
      }
    }

    const resultLabel = {
      'caught': 'Artists caught the imposter!',
      'word-guessed': 'The imposter guessed the word!',
      'survived': 'The imposter survived the vote!',
      'wrong-vote': 'An artist was wrongly voted out!',
      'artists-left': 'Too many artists left the game!',
      'imposter-disconnected': 'The imposter disconnected!',
    }[result.result] || 'Round over!';
    emitSystemMessage(io, room, resultLabel);

    const summary = {
      result: result.result,
      votes: { ...gs.votes },
      round: gs.round,
      totalRounds: gs.totalRounds,
      ejectedId: result.ejectedId || null,
      gameOver,
      winner,
      viaSnipe: result.viaSnipe === true,
      snipeMissed: gs.snipeMissed === true,
      transitionDelay: TIMING.ROUND_TRANSITION / 1000,
    };

    // The same imposters and word carry over to the next round, so they stay on
    // the server until the game is over. The scores would give them away too.
    if (gameOver) {
      Object.assign(summary, {
        word: gs.word,
        imposterWord: gs.imposterWord,
        imposters: gs.imposters,
        scores: { ...gs.scores },
        roundScores,
      });
    }

    gs.summary = summary;
    io.to(room.code).emit('round-results', summary);

    startTimer(gs, TIMING.ROUND_TRANSITION, () => {
      if (gameOver) GameEngine.endGame(io, room);
      else GameEngine.startRound(io, room);
    });
  },

  saveScores(room) {
    const gs = room.gameState;
    room.players.forEach((p, id) => {
      if (gs.scores[id] !== undefined) RoomManager.setPersistentScore(p.name, gs.scores[id]);
      p.score = RoomManager.getPersistentScore(p.name);
    });
  },

  // Everyone has gone. Keep what they scored and let the room go.
  abandonGame(room) {
    if (room.state === 'playing') GameEngine.saveScores(room);
    RoomManager.deleteRoom(room.code);
  },

  endGame(io, room) {
    const gs = room.gameState;

    room.state = 'lobby';
    room.currentRound = 0;
    room.ready.clear();

    GameEngine.saveScores(room);

    const finalScores = [];
    room.players.forEach((p, id) => {
      finalScores.push({
        playerId: id,
        playerName: p.name || id,
        score: (gs.scores[id] || 0),
      });
    });
    finalScores.sort((a, b) => b.score - a.score);

    const leaderboard = RoomManager.getLeaderboard(10);

    room.gameState = {
      phase: 'game-over',
      summary: { finalScores, leaderboard },
      playAgain: new Set(),
      playAgainTimer: null,
      playAgainDeadline: null,
    };

    // They stayed listed until now so that the scores could name them.
    Array.from(room.players.entries()).forEach(([id, p]) => {
      if (p.hasLeft) RoomManager.leaveRoom(room.code, id);
      p.isEjected = false;
    });

    io.to(room.code).emit('game-over', room.gameState.summary);
    io.to(room.code).emit('room-updated', { room: RoomManager.getSanitizedRoom(room.code) });
  },

  handlePlayAgain(io, room, playerId) {
    const gs = room.gameState;
    if (!gs || gs.phase !== 'game-over') return;
    if (gs.playAgain.has(playerId)) return;

    gs.playAgain.add(playerId);

    clearTimeout(gs.playAgainTimer);
    gs.playAgainDeadline = Date.now() + TIMING.PLAY_AGAIN_WAIT;
    gs.playAgainTimer = setTimeout(() => {
      GameEngine.finishPlayAgain(io, room);
    }, TIMING.PLAY_AGAIN_WAIT);

    GameEngine.updatePlayAgain(io, room);
  },

  // Tell everyone who is in, and go back to the lobby once nobody is undecided.
  updatePlayAgain(io, room) {
    const gs = room.gameState;

    io.to(room.code).emit('play-again-updated', playAgainInfo(gs));

    const allIn = Array.from(room.players.keys()).every((id) => gs.playAgain.has(id));
    if (allIn) GameEngine.finishPlayAgain(io, room);
  },

  // Someone used the room code while the scores were showing. They are already
  // on the lobby screen, so count them in.
  handleGameOverJoin(io, room, playerId) {
    const gs = room.gameState;
    if (!gs || gs.phase !== 'game-over') return;

    gs.playAgain.add(playerId);
    GameEngine.updatePlayAgain(io, room);
  },

  handleGameOverLeave(io, room, playerId) {
    const gs = room.gameState;
    if (!gs || gs.phase !== 'game-over') return;

    gs.playAgain.delete(playerId);
    if (gs.playAgain.size === 0) {
      // Nobody is waiting any more, so don't remove the rest for not clicking.
      clearTimeout(gs.playAgainTimer);
      gs.playAgainTimer = null;
      gs.playAgainDeadline = null;
    }
    GameEngine.updatePlayAgain(io, room);
  },

  finishPlayAgain(io, room) {
    const gs = room.gameState;
    if (!gs || gs.phase !== 'game-over') return;

    clearTimeout(gs.playAgainTimer);

    const toRemove = [];
    room.players.forEach((p, id) => {
      if (!gs.playAgain.has(id)) {
        toRemove.push(id);
      }
    });

    room.gameState = null;
    room.ready.clear();

    toRemove.forEach((id) => {
      const p = room.players.get(id);
      if (p) {
        const socket = io.sockets.sockets.get(p.socketId);
        if (socket) {
          socket.leave(room.code);
          socket.emit('removed-from-room', { reason: 'Did not click Play Again' });
        }
        RoomManager.leaveRoom(room.code, id);
      }
    });

    if (room.players.size === 0) {
      RoomManager.deleteRoom(room.code);
      return;
    }

    io.to(room.code).emit('returned-to-lobby', {
      room: RoomManager.getSanitizedRoom(room.code),
    });
  },

  // A player has left the game. The caller has already set player.hasLeft.
  handlePlayerLeft(io, room, playerId) {
    const gs = room.gameState;
    if (!gs) return;

    switch (gs.phase) {
      case 'game-over':
        GameEngine.handleGameOverLeave(io, room, playerId);
        return;

      case 'results':
        // The next round checks whether the game can still go on.
        return;

      case 'word-guess':
        // The vote is settled, so only the caught imposter leaving matters.
        if (playerId === gs.caughtImposterId) {
          GameEngine.endRound(io, room, {
            result: 'imposter-disconnected',
            caughtImposters: gs.imposters,
          });
        }
        return;

      default:
        if (GameEngine.endIfUnplayable(io, room, playerId)) return;
        if (isDrawer(gs, playerId)) GameEngine.endTurn(io, room);
        else if (gs.phase === 'voting') GameEngine.resolveIfAllVoted(io, room);
    }
  },

  // Bring one player up to date after a refresh or a dropped connection, with the
  // same messages they would have had for the current phase.
  resume(io, room, playerId) {
    const gs = room.gameState;
    if (!gs) return;

    const player = room.players.get(playerId);
    const send = (event, data) => io.to(player.socketId).emit(event, data);

    if (gs.phase === 'game-over') {
      send('game-over', gs.summary);
      send('play-again-updated', playAgainInfo(gs));
      return;
    }

    const timeLeft = Math.max(0, gs.endsAt - Date.now()) / 1000;

    send('role-assigned', roleFor(gs, playerId));
    if (player.isEjected) send('ejected', { reason: EJECTED_REASON });

    if (gs.phase === 'role-reveal') {
      send('round-started', roundInfo(gs));
      return;
    }
    if (gs.phase === 'results') {
      send('round-results', { ...gs.summary, transitionDelay: timeLeft });
      return;
    }

    send('phase-changed', { ...phaseInfo(room), timeLeft });
    // In reveal mode only the drawer may see this turn's strokes.
    const hidden = isDrawer(gs, playerId) ? gs.turnStrokes : [];
    send('canvas-strokes', gs.canvasStrokes.concat(hidden));

    if (gs.phase === 'drawing') {
      send('turn-started', { ...turnInfo(room), timeLeft });
      if (gs.liveStroke && !isDrawer(gs, playerId)) {
        const { id, tool, color, size, points } = gs.liveStroke;
        send('draw-start', { id, tool, color, size, point: points[0] });
        if (points.length > 1) send('draw-points', { id, points: points.slice(1) });
      }
    }
  },
};

module.exports = GameEngine;
