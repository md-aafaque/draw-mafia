const { mock } = require('node:test');
const RoomManager = require('../../src/RoomManager');
const GameEngine = require('../../src/GameEngine');
const { TIMING } = require('../../src/constants');

const SECOND = 1000;
let nextSocket = 1;

// Stands in for the Socket.IO server and records what the engine sends.
function createIo() {
  const sent = [];
  const to = (target, except) => ({
    emit: (event, data) => sent.push({ to: target, except, event, data }),
    except: (socketId) => to(target, socketId),
  });

  return {
    sent,
    to: (target) => to(target),
    sockets: { sockets: new Map() },
    all: (event) => sent.filter((m) => m.event === event).map((m) => m.data),
    last: (event) => sent.filter((m) => m.event === event).map((m) => m.data).pop(),
    clear: () => { sent.length = 0; },
  };
}

// A lobby with real players, everyone ready.
function createLobby(playerCount, settings = {}) {
  const io = createIo();
  const { roomCode, playerId, room } = RoomManager.createRoom('socket-' + nextSocket++, 'Player 1');
  const ids = [playerId];
  for (let i = 2; i <= playerCount; i++) {
    ids.push(RoomManager.joinRoom(roomCode, 'socket-' + nextSocket++, 'Player ' + i).playerId);
  }
  Object.assign(room.settings, settings);
  ids.slice(1).forEach((id) => RoomManager.toggleReady(roomCode, id));
  return { io, room, ids };
}

// A started game, plus shortcuts for moving it along. Uses a fake clock, so
// call useFakeTimers() first.
function startGame(playerCount, settings = {}) {
  const { io, room, ids } = createLobby(playerCount, { drawingPasses: 1, ...settings });
  const result = GameEngine.startGame(io, room);
  if (result && result.error) throw new Error(result.error);

  const game = {
    io,
    room,
    ids,
    get gs() { return room.gameState; },
    get phase() { return room.gameState.phase; },
    get imposter() { return room.gameState.imposters[0]; },
    get artists() { return room.gameState.artists; },
    get drawer() { return room.gameState.turnOrder[room.gameState.currentTurnIndex]; },

    toDrawing() { mock.timers.tick(TIMING.ROLE_REVEAL_DURATION); },
    toDiscussion() {
      game.toDrawing();
      while (game.phase === 'drawing') GameEngine.handleDoneDrawing(io, room, game.drawer);
    },
    toVoting() {
      game.toDiscussion();
      mock.timers.tick(room.settings.discussionTime * SECOND);
    },
    nextRound() { mock.timers.tick(TIMING.ROUND_TRANSITION); },

    vote(voter, target) { GameEngine.handleVote(io, room, voter, target); },
    // Everyone still playing votes for one player, who skips.
    voteOut(target) {
      game.gs.candidates.forEach((id) => game.vote(id, id === target ? 'skip' : target));
    },
    everyoneSkips() { game.gs.candidates.forEach((id) => game.vote(id, 'skip')); },

    // What the socket layer does when a player is gone for good.
    leave(id) {
      RoomManager.leaveRoom(room.code, id);
      GameEngine.handlePlayerLeft(io, room, id);
    },

    // What one player is sent when they come back.
    resume(id) {
      io.clear();
      GameEngine.resume(io, room, id);
      const { socketId } = room.players.get(id);
      return Object.fromEntries(io.sent.map((m) => {
        if (m.to !== socketId) throw new Error(m.event + ' was sent to ' + m.to);
        return [m.event, m.data];
      }));
    },
  };
  return game;
}

function useFakeTimers() {
  mock.timers.enable({ apis: ['setTimeout', 'Date'] });
}

function stroke(id, extra = {}) {
  return {
    id,
    tool: 'pen',
    color: '#ff4060',
    size: 8,
    points: [{ x: 0.1, y: 0.1 }, { x: 0.5, y: 0.5 }],
    ...extra,
  };
}

module.exports = { createIo, createLobby, startGame, useFakeTimers, stroke, SECOND };
