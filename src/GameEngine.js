const WordBank = require('./WordBank');
const RoomManager = require('./RoomManager');
const { TIMING, LIMITS, MIN_PLAYERS } = require('./constants');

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

function clearGameTimer(gameState) {
  if (gameState && gameState.timer) {
    clearTimeout(gameState.timer);
    gameState.timer = null;
  }
}

function sanitizeMessage(msg) {
  if (typeof msg !== 'string') return '';
  return msg.replace(/<[^>]*>/g, '').replace(/[<>]/g, '').trim().slice(0, 200);
}

function emitSystemMessage(io, roomCode, message) {
  io.to(roomCode).emit('chat-message', {
    system: true,
    message,
    timestamp: Date.now(),
  });
}

function playerName(room, playerId) {
  const p = room.players.get(playerId);
  return (p && p.name) || playerId;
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
      turnStrokes: [],
      candidates: [],
      votes: {},
      scores,
      timer: null,
    };

    GameEngine.startRound(io, room);

    io.to(room.code).emit('game-started');
  },

  startRound(io, room) {
    const gs = room.gameState;
    clearGameTimer(gs);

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

    io.to(room.code).emit('round-started', {
      round: gs.round,
      totalRounds: gs.totalRounds,
      phase: 'role-reveal',
    });

    emitSystemMessage(io, room.code, 'Round ' + gs.round + ' of ' + gs.totalRounds + ' begins!');

    gs.timer = setTimeout(() => {
      if (gs.phase !== 'role-reveal') return;
      GameEngine.startDrawingPhase(io, room);
    }, TIMING.ROLE_REVEAL_DURATION);
  },

  startDrawingPhase(io, room) {
    const gs = room.gameState;
    clearGameTimer(gs);

    gs.phase = 'drawing';

    const drawingVisibility = getVisibility(room);
    const persistDrawings = !!(room.settings && room.settings.persistDrawings);

    io.to(room.code).emit('phase-changed', {
      phase: 'drawing',
      drawingVisibility,
      persistDrawings,
    });

    if (persistDrawings && gs.canvasStrokes.length > 0) {
      io.to(room.code).emit('canvas-strokes', gs.canvasStrokes);
    }

    GameEngine.startTurn(io, room);
  },

  startTurn(io, room) {
    const gs = room.gameState;
    clearGameTimer(gs);

    const currentPlayer = gs.turnOrder[gs.currentTurnIndex];

    if (!isPlaying(room.players.get(currentPlayer))) {
      GameEngine.advanceTurn(io, room);
      return;
    }

    gs.turnNumber++;

    const drawTime = (room.settings && room.settings.drawTime) || 15;

    io.to(room.code).emit('turn-started', {
      playerId: currentPlayer,
      turnIndex: gs.currentTurnIndex,
      pass: gs.currentPass,
      drawTime,
    });

    gs.timer = setTimeout(() => {
      if (gs.phase !== 'drawing') return;
      GameEngine.endTurn(io, room);
    }, drawTime * 1000);
  },

  handleDraw(io, room, playerId, strokeData) {
    const gs = room.gameState;
    if (!gs) return;

    const isCurrentTurn = isDrawer(gs, playerId);
    if (!isCurrentTurn && !isInGrace(gs, playerId)) return;

    if (!strokeData || typeof strokeData !== 'object') return;
    const VALID_TOOLS = new Set(['pen', 'eraser']);
    if (!VALID_TOOLS.has(strokeData.tool)) return;
    if (!Array.isArray(strokeData.points) || strokeData.points.length === 0 || strokeData.points.length > LIMITS.STROKE_POINTS_MAX) return;
    if (typeof strokeData.color !== 'string' || !/^#[0-9a-fA-F]{6}$/.test(strokeData.color)) return;
    if (typeof strokeData.size !== 'number' || strokeData.size < 1 || strokeData.size > 100) return;
    for (const pt of strokeData.points) {
      if (!pt || typeof pt.x !== 'number' || typeof pt.y !== 'number') return;
      if (pt.x < 0 || pt.x > 1 || pt.y < 0 || pt.y > 1) return;
    }

    const stroke = {
      id: strokeData.id,
      playerId,
      turn: isCurrentTurn ? gs.turnNumber : gs.drawGrace.turn,
      tool: strokeData.tool,
      color: strokeData.color,
      size: strokeData.size,
      points: strokeData.points,
    };

    if (isCurrentTurn && getVisibility(room) === 'reveal') {
      if (gs.turnStrokes.length < LIMITS.TURN_STROKES_MAX) gs.turnStrokes.push(stroke);
      return;
    }

    if (gs.canvasStrokes.length >= LIMITS.CANVAS_STROKES_MAX) return;
    gs.canvasStrokes.push(stroke);

    // The turn is already over, so everyone else has a cut-off version of this
    // stroke, or none at all.
    if (!isCurrentTurn) io.to(room.code).emit('turn-strokes', [stroke]);
  },

  handleDrawStart(io, room, playerId, data) {
    const gs = room.gameState;
    if (!gs) return;

    if (!isDrawer(gs, playerId)) return;

    if (!data || typeof data !== 'object') return;
    if (!data.id || typeof data.id !== 'string') return;
    if (!data.point || typeof data.point.x !== 'number' || typeof data.point.y !== 'number') return;
    if (data.point.x < 0 || data.point.x > 1 || data.point.y < 0 || data.point.y > 1) return;
    const VALID_TOOLS = new Set(['pen', 'eraser']);
    if (!VALID_TOOLS.has(data.tool)) return;
    if (typeof data.color !== 'string' || !/^#[0-9a-fA-F]{6}$/.test(data.color)) return;
    if (typeof data.size !== 'number' || data.size < 1 || data.size > 100) return;

    io.to(room.code).emit('draw-start', data);
  },

  handleDrawPoints(io, room, playerId, data) {
    const gs = room.gameState;
    if (!gs) return;

    if (!isDrawer(gs, playerId) && !isInGrace(gs, playerId)) return;

    if (!data || typeof data !== 'object') return;
    if (!data.id || typeof data.id !== 'string') return;
    if (!Array.isArray(data.points) || data.points.length === 0 || data.points.length > LIMITS.DRAW_POINTS_MAX) return;
    for (const pt of data.points) {
      if (!pt || typeof pt.x !== 'number' || typeof pt.y !== 'number') return;
      if (pt.x < 0 || pt.x > 1 || pt.y < 0 || pt.y > 1) return;
    }

    io.to(room.code).emit('draw-points', data);
  },

  handleDrawEnd(io, room, playerId, data) {
    const gs = room.gameState;
    if (!gs) return;

    if (!isDrawer(gs, playerId) && !isInGrace(gs, playerId)) return;

    if (!data || typeof data !== 'object') return;
    if (!data.id || typeof data.id !== 'string') return;

    io.to(room.code).emit('draw-end', data);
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
    clearGameTimer(gs);

    if (getVisibility(room) === 'reveal' && gs.turnStrokes.length > 0) {
      io.to(room.code).emit('turn-strokes', gs.turnStrokes);
      for (let i = 0; i < gs.turnStrokes.length; i++) {
        gs.canvasStrokes.push(gs.turnStrokes[i]);
      }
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
    clearGameTimer(gs);

    const discussionTime =
      (room.settings && room.settings.discussionTime) || 60;

    if (discussionTime <= 0) {
      GameEngine.startVotingPhase(io, room);
      return;
    }

    gs.phase = 'discussion';

    io.to(room.code).emit('phase-changed', {
      phase: 'discussion',
      duration: discussionTime,
    });

    gs.timer = setTimeout(() => {
      if (gs.phase !== 'discussion') return;
      GameEngine.startVotingPhase(io, room);
    }, discussionTime * 1000);
  },

  handleChat(io, room, playerId, message) {
    const gs = room.gameState;
    if (gs && (gs.phase === 'role-reveal' || gs.phase === 'results' || gs.phase === 'game-over' || gs.phase === 'word-guess')) return;

    const sanitized = sanitizeMessage(message);
    if (!sanitized) return;

    const player = room.players.get(playerId);
    if (!isPlaying(player)) return;

    io.to(room.code).emit('chat-message', {
      playerId,
      playerName: player.name || playerId,
      message: sanitized,
      timestamp: Date.now(),
    });
  },

  startVotingPhase(io, room) {
    const gs = room.gameState;
    clearGameTimer(gs);

    gs.phase = 'voting';
    gs.votes = {};

    const votingTime = (room.settings && room.settings.votingTime) || 30;
    gs.candidates = getActivePlayers(room);

    io.to(room.code).emit('phase-changed', {
      phase: 'voting',
      duration: votingTime,
      players: gs.candidates.map((id) => {
        const p = room.players.get(id);
        return { id, name: (p && p.name) || id };
      }),
    });

    gs.timer = setTimeout(() => {
      if (gs.phase !== 'voting') return;
      GameEngine.resolveVote(io, room);
    }, votingTime * 1000);
  },

  handleVote(io, room, playerId, targetId) {
    const gs = room.gameState;
    if (!gs || gs.phase !== 'voting') return;
    if (!isPlaying(room.players.get(playerId))) return;
    if (gs.votes[playerId] !== undefined) return;
    if (playerId === targetId) return;

    if (targetId === 'skip' || targetId === null || targetId === undefined) {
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
    clearGameTimer(gs);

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
        emitSystemMessage(io, room.code, accusedName + ' was the imposter! They have been caught.');
      } else {
        emitSystemMessage(io, room.code, accusedName + ' was voted out — they were an artist!');
      }
    } else {
      emitSystemMessage(io, room.code, 'No one was voted out this round.');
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
        io.to(p.socketId).emit('ejected', {
          reason: 'You were voted out by the other players.',
        });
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
    clearGameTimer(gs);

    gs.phase = 'word-guess';
    gs.caughtImposterId = imposterId;

    const imposter = room.players.get(imposterId);

    io.to(room.code).emit('phase-changed', {
      phase: 'word-guess',
      imposterId,
      imposterName: (imposter && imposter.name) || imposterId,
      duration: TIMING.WORD_GUESS_DURATION / 1000,
    });

    gs.timer = setTimeout(() => {
      if (gs.phase !== 'word-guess') return;
      GameEngine.endRound(io, room, {
        result: 'caught',
        caughtImposters: [imposterId],
      });
    }, TIMING.WORD_GUESS_DURATION);
  },

  handleWordGuess(io, room, playerId, guess) {
    const gs = room.gameState;
    if (!gs || gs.phase !== 'word-guess') return;
    if (playerId !== gs.caughtImposterId) return;

    clearGameTimer(gs);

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
      clearGameTimer(gs);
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
    clearGameTimer(gs);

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
    emitSystemMessage(io, room.code, resultLabel);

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

    io.to(room.code).emit('round-results', summary);

    if (gameOver) {
      gs.timer = setTimeout(() => {
        if (gs.phase !== 'results') return;
        GameEngine.endGame(io, room);
      }, TIMING.ROUND_TRANSITION);
    } else {
      gs.timer = setTimeout(() => {
        if (gs.phase !== 'results') return;
        GameEngine.startRound(io, room);
      }, TIMING.ROUND_TRANSITION);
    }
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
    clearGameTimer(gs);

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
      playAgain: new Set(),
      playAgainTimer: null,
      playAgainDeadline: null,
    };

    // They stayed listed until now so that the scores could name them.
    Array.from(room.players.entries()).forEach(([id, p]) => {
      if (p.hasLeft) RoomManager.leaveRoom(room.code, id);
      p.isEjected = false;
    });

    io.to(room.code).emit('game-over', { finalScores, leaderboard });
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

    io.to(room.code).emit('play-again-updated', {
      playAgainPlayers: Array.from(gs.playAgain),
      timeLeftMs: gs.playAgainDeadline ? Math.max(0, gs.playAgainDeadline - Date.now()) : null,
    });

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
};

module.exports = GameEngine;
