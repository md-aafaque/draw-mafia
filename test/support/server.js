const { once } = require('node:events');
const { io: connect } = require('socket.io-client');
const { TIMING } = require('../../src/constants');
const RoomManager = require('../../src/RoomManager');

// Real sockets, but short waits. Drawing, voting and guessing end early once
// every player has acted, so only these phases have to run out.
const SHORT = { ROLE_REVEAL_DURATION: 50, ROUND_TRANSITION: 50 };
const SHORT_DISCUSSION = 0.05;

async function startServer(timing = {}) {
  Object.assign(TIMING, SHORT, timing);
  const { server, io } = require('../../server'); // only now, as it reads TIMING
  server.listen(0);
  await once(server, 'listening');
  const url = 'http://localhost:' + server.address().port;
  const clients = [];

  return {
    url,

    async client(name, auth = {}) {
      const socket = connect(url, { transports: ['websocket'], forceNew: true, auth });
      const player = createPlayer(socket, name);
      clients.push(player);
      await player.next('connect');
      return player;
    },

    // What our client does when its page loads again.
    async refresh(player) {
      player.socket.close();
      return this.returnTo(player);
    },

    async returnTo(player) {
      const back = await this.client(player.name, { token: player.token });
      back.send('sync');
      back.join(await back.next('reconnected'));
      return back;
    },

    // A lobby of connected players, everyone ready, with quick settings.
    async table(count, settings = {}) {
      const players = [];
      for (let i = 1; i <= count; i++) players.push(await this.client('Player ' + i));
      const [host, ...guests] = players;

      host.send('create-room', { playerName: host.name });
      host.join(await host.next('room-created'));
      const room = RoomManager.getRoom(host.roomCode);
      Object.assign(room.settings, { drawingPasses: 1, discussionTime: SHORT_DISCUSSION }, settings);

      for (const guest of guests) {
        guest.send('join-room', { roomCode: host.roomCode, playerName: guest.name });
        guest.join(await guest.next('room-joined'));
      }

      for (const guest of guests) {
        guest.send('toggle-ready');
        await guest.next('room-updated', (d) => d.room.players.find((p) => p.id === guest.id).ready);
      }
      return { players, host, guests, room };
    },

    async stop() {
      clients.forEach((c) => c.socket.close());
      await io.close();
    },
  };
}

// Wraps a client socket: keeps a log of what arrived, and waits for events
// whether they already happened or not.
function createPlayer(socket, name) {
  const log = [];
  const waiting = new Set();
  const record = (event, data) => {
    log.push({ event, data });
    waiting.forEach((check) => check());
  };
  socket.onAny(record);
  socket.on('connect', () => record('connect'));

  return {
    socket,
    name,
    log,
    send: (event, data) => socket.emit(event, data),
    all: (event) => log.filter((m) => m.event === event).map((m) => m.data),
    join(data) {
      this.id = data.playerId;
      this.roomCode = data.roomCode;
      this.token = data.reconnectToken;
    },
    next(event, matches = () => true, timeout = 5000) {
      return new Promise((resolve, reject) => {
        const check = () => {
          const hit = log.find((m) => m.event === event && matches(m.data));
          if (!hit) return;
          clearTimeout(timer);
          waiting.delete(check);
          resolve(hit.data);
        };
        const timer = setTimeout(() => {
          waiting.delete(check);
          reject(new Error(name + ' never received ' + event));
        }, timeout);
        waiting.add(check);
        check();
      });
    },
  };
}

module.exports = { startServer };
