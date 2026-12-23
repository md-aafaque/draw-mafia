const RoomManager = require('./RoomManager');
const GameEngine = require('./GameEngine');
const validate = require('./validate');
const { createLimiter } = require('./rateLimiter');
const { LIMITS, RATE_LIMITS, TIMING } = require('./constants');

// What to tell someone who hits a limit. The other limits are only ever hit by
// something that isn't our client, so they stay silent.
const LIMIT_MESSAGES = {
  chat: 'You are sending messages too fast',
  room: 'Too many tries. Wait a few seconds.',
};

function sendError(socket, code, message) {
  socket.emit('error', { code, message });
}

function sendRoom(io, room) {
  io.to(room.code).emit('room-updated', { room: RoomManager.getSanitizedRoom(room.code) });
}

// ─── Seats ──────────────────────────────────────────────────
// A refresh looks just like closing the tab, so when a connection drops, the
// player's seat is held for a while. Their token gets them back into it.

function holdSeat(io, room, playerId) {
  const player = room.players.get(playerId);
  const wait = room.state === 'playing' ? TIMING.SEAT_HOLD_GAME : TIMING.SEAT_HOLD_LOBBY;

  player.holdTimer = setTimeout(() => removePlayer(io, room, playerId), wait);
  player.holdTimer.unref();

  io.to(room.code).emit('player-disconnected', { playerId });
  sendRoom(io, room);
}

function takeSeat(io, socket, token, onlyIfFree) {
  const result = RoomManager.reconnectPlayer(socket.id, token, onlyIfFree);
  if (result.inUse) return;
  if (result.error) {
    socket.emit('seat-lost', { token });
    return;
  }

  const { roomCode, room, playerId, oldSocketId } = result;
  const oldSocket = io.sockets.sockets.get(oldSocketId);
  if (oldSocket) {
    oldSocket.leave(roomCode);
    oldSocket.emit('seat-moved');
  }

  socket.join(roomCode);
  socket.to(roomCode).emit('player-reconnected', { playerId });
  sendRoom(io, room);
}

// They left on purpose, or didn't come back in time.
function removePlayer(io, room, playerId) {
  const { newHost, isEmpty } = RoomManager.leaveRoom(room.code, playerId);
  if (isEmpty) {
    GameEngine.abandonGame(room);
    return;
  }

  io.to(room.code).emit('player-left', { playerId, newHost });
  sendRoom(io, room);
  GameEngine.handlePlayerLeft(io, room, playerId);
}

// Lobbies that everyone forgot about. A running game ends by itself.
function closeIdleRooms(io) {
  RoomManager.getIdleRooms().forEach((room) => {
    io.to(room.code).emit('removed-from-room', {
      reason: 'This room was closed because nobody was using it',
    });
    io.in(room.code).socketsLeave(room.code);
    RoomManager.deleteRoom(room.code);
  });
}

// ─── Events ─────────────────────────────────────────────────

/**
 * Attach all Socket.IO event handlers to the given server instance.
 * @param {import('socket.io').Server} io
 */
function setupSocket(io) {
  setInterval(() => closeIdleRooms(io), TIMING.ROOM_SWEEP_INTERVAL).unref();

  io.on('connection', (socket) => {
    const limiters = {};
    Object.entries(RATE_LIMITS).forEach(([name, rate]) => {
      limiters[name] = createLimiter(rate);
    });

    // One broken event must not take the server down with every room in it.
    function guard(event, handler) {
      try {
        handler();
      } catch (err) {
        console.error('[' + event + ']', err);
        sendError(socket, 'INTERNAL', 'Something went wrong');
      }
    }

    // Every event comes in here. `limit` names one of the RATE_LIMITS.
    function on(event, limit, handler) {
      socket.on(event, (payload) => {
        guard(event, () => {
          if (!limiters[limit]()) {
            if (LIMIT_MESSAGES[limit]) sendError(socket, 'RATE_LIMIT', LIMIT_MESSAGES[limit]);
            return;
          }
          handler(validate.isObject(payload) ? payload : {});
        });
      });
    }

    // Events from someone who is in a room. Ignored from anyone else.
    function onSeated(event, limit, handler) {
      on(event, limit, (data) => {
        const seat = RoomManager.getRoomBySocketId(socket.id);
        if (!seat) return;
        seat.room.lastActive = Date.now();
        handler(seat, data);
      });
    }

    // Moves in the game: `clean` checks the payload, `play` is an engine method.
    function onMove(event, limit, clean, play) {
      onSeated(event, limit, ({ room, playerId }, data) => {
        const move = clean(data);
        if (move !== null) play(io, room, playerId, move);
      });
    }

    function leaveCurrentRoom() {
      const seat = RoomManager.getRoomBySocketId(socket.id);
      if (!seat) return;
      socket.leave(seat.roomCode);
      removePlayer(io, seat.room, seat.playerId);
    }

    // ---- Connecting ----

    guard('connection', () => {
      const { token, onlyIfFree } = socket.handshake.auth || {};
      if (validate.id(token)) takeSeat(io, socket, token, onlyIfFree === true);
    });

    // The client asks for this on every connect. It comes in after whatever the
    // client had queued up while offline, so the answer already includes that.
    onSeated('sync', 'room', ({ room, playerId }) => {
      socket.emit('reconnected', {
        playerId,
        roomCode: room.code,
        reconnectToken: room.players.get(playerId).reconnectToken,
        room: RoomManager.getSanitizedRoom(room.code),
        chat: room.chat,
        inGame: !!room.gameState,
      });
      GameEngine.resume(io, room, playerId);
    });

    socket.on('disconnect', () => {
      guard('disconnect', () => {
        const seat = RoomManager.disconnectSocket(socket.id);
        if (seat) holdSeat(io, seat.room, seat.playerId);
      });
    });

    // ---- Rooms ----

    on('create-room', 'room', (data) => {
      const playerName = validate.text(data.playerName, LIMITS.PLAYER_NAME_MAX);
      if (!playerName) {
        sendError(socket, 'VALIDATION', 'Player name is required');
        return;
      }

      leaveCurrentRoom();
      const { roomCode, playerId, reconnectToken } = RoomManager.createRoom(socket.id, playerName);

      socket.join(roomCode);
      socket.emit('room-created', {
        roomCode,
        playerId,
        reconnectToken,
        room: RoomManager.getSanitizedRoom(roomCode),
      });
    });

    on('join-room', 'room', (data) => {
      const playerName = validate.text(data.playerName, LIMITS.PLAYER_NAME_MAX);
      const roomCode = validate.roomCode(data.roomCode);
      if (!playerName) {
        sendError(socket, 'VALIDATION', 'Player name is required');
        return;
      }
      if (!roomCode) {
        sendError(socket, 'VALIDATION', 'Room code must be 6 digits');
        return;
      }

      leaveCurrentRoom();
      const result = RoomManager.joinRoom(roomCode, socket.id, playerName);
      if (result.error) {
        sendError(socket, 'ROOM', result.error);
        return;
      }

      const { playerId, reconnectToken } = result;
      const room = RoomManager.getRoom(roomCode);
      const sanitizedRoom = RoomManager.getSanitizedRoom(roomCode);

      socket.join(roomCode);
      socket.emit('room-joined', { roomCode, playerId, reconnectToken, room: sanitizedRoom });
      socket.to(roomCode).emit('player-joined', { playerId, room: sanitizedRoom });

      GameEngine.handleGameOverJoin(io, room, playerId);
    });

    on('leave-room', 'action', leaveCurrentRoom);

    onSeated('update-settings', 'action', ({ roomCode, room, playerId }, data) => {
      const settings = validate.settings(data.settings);
      const result = RoomManager.updateSettings(roomCode, playerId, settings);
      if (result.error) {
        sendError(socket, 'ROOM', result.error);
        return;
      }
      io.to(roomCode).emit('settings-updated', { settings: room.settings });
    });

    onSeated('kick-player', 'action', ({ roomCode, room, playerId }, data) => {
      const targetId = validate.id(data.targetId);
      const result = RoomManager.kickPlayer(roomCode, playerId, targetId);
      if (result.error) {
        sendError(socket, 'ROOM', result.error);
        return;
      }

      const target = io.sockets.sockets.get(result.targetSocketId);
      if (target) {
        target.leave(roomCode);
        target.emit('player-kicked', { reason: 'Kicked by host' });
      }

      io.to(roomCode).emit('player-left', { playerId: targetId });
      sendRoom(io, room);
      GameEngine.handleGameOverLeave(io, room, targetId);
    });

    onSeated('toggle-ready', 'action', ({ roomCode, room, playerId }) => {
      if (RoomManager.toggleReady(roomCode, playerId)) sendRoom(io, room);
    });

    onSeated('start-game', 'action', ({ room, playerId }) => {
      if (!room.players.get(playerId).isHost) {
        sendError(socket, 'AUTH', 'Only the host can start the game');
        return;
      }
      const result = GameEngine.startGame(io, room);
      if (result && result.error) sendError(socket, 'ROOM', result.error);
    });

    onSeated('chat-message', 'chat', ({ room, playerId }, data) => {
      const message = validate.text(data.message, LIMITS.CHAT_MESSAGE_MAX);
      if (message) GameEngine.handleChat(io, room, playerId, message);
    });

    // ---- The game ----

    const nothing = () => undefined; // for moves without a payload

    onMove('draw-start', 'stream', validate.strokeStart, GameEngine.handleDrawStart);
    onMove('draw-points', 'stream', validate.strokePoints, GameEngine.handleDrawPoints);
    onMove('draw-end', 'stream', validate.strokeEnd, GameEngine.handleDrawEnd);
    onMove('draw', 'stroke', validate.stroke, GameEngine.handleDraw);
    onMove('undo-stroke', 'stroke', nothing, GameEngine.handleUndoStroke);
    onMove('done-drawing', 'action', nothing, GameEngine.handleDoneDrawing);
    onMove('cast-vote', 'action', validate.vote, GameEngine.handleVote);
    onMove('snipe', 'action', validate.guess, GameEngine.handleSnipe);
    onMove('guess-word', 'action', validate.guess, GameEngine.handleWordGuess);
    onMove('play-again', 'action', nothing, GameEngine.handlePlayAgain);
  });
}

module.exports = { setupSocket };
