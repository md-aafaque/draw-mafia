const { describe, it, before, after, afterEach, mock } = require('node:test');
const assert = require('node:assert/strict');
const { startServer } = require('../support/server');
const { stroke } = require('../support/harness');
const RoomManager = require('../../src/RoomManager');
const { LIMITS, RATE_LIMITS, TIMING } = require('../../src/constants');

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const inPhase = (phase) => (data) => data.phase === phase;

describe('connections', () => {
  let server;
  before(async () => {
    server = await startServer({ SEAT_HOLD_LOBBY: 500, SEAT_HOLD_GAME: 500, ROOM_SWEEP_INTERVAL: 50 });
  });
  after(() => server.stop());
  afterEach(() => mock.restoreAll());

  // A started game, with everyone's role and who is drawing first.
  async function startGame(count, settings = {}) {
    const table = await server.table(count, { drawTime: 30, ...settings });
    table.host.send('start-game');
    for (const p of table.players) p.role = await p.next('role-assigned');
    const turn = await table.host.next('turn-started');
    const drawer = table.players.find((p) => p.id === turn.playerId);
    const others = table.players.filter((p) => p !== drawer);
    return { ...table, turn, drawer, others };
  }

  describe('refreshing', () => {
    it('keeps your seat, your role and the drawing during a game', async () => {
      const { drawer, others, room, turn } = await startGame(3);
      const [watcher, witness] = others;
      drawer.send('draw', stroke('so-far'));

      const back = await server.refresh(watcher);
      assert.equal(back.id, watcher.id);
      assert.deepEqual(await back.next('role-assigned'), watcher.role);
      assert.deepEqual((await back.next('canvas-strokes')).map((s) => s.id), ['so-far']);
      const resumed = await back.next('turn-started');
      assert.equal(resumed.playerId, turn.playerId);
      assert.ok(resumed.timeLeft > 0 && resumed.timeLeft <= 30);
      await witness.next('player-disconnected', (d) => d.playerId === watcher.id);
      await witness.next('player-reconnected', (d) => d.playerId === watcher.id);

      // Still in after the hold has run out, and the game never stopped.
      await sleep(TIMING.SEAT_HOLD_GAME + 50);
      assert.equal(room.players.get(back.id).hasLeft, false);
      assert.equal(room.gameState.phase, 'drawing');
    });

    it('lets the drawer finish their turn', async () => {
      const { drawer, others } = await startGame(3);
      const back = await server.refresh(drawer);
      back.send('draw', stroke('after-refresh'));
      back.send('done-drawing');
      const next = await others[0].next('turn-started', (d) => d.turnIndex === 1);
      assert.notEqual(next.playerId, drawer.id);
      const seen = await server.refresh(others[0]);
      assert.deepEqual((await seen.next('canvas-strokes')).map((s) => s.id), ['after-refresh']);
    });

    it('keeps the host role and the chat in the lobby', async () => {
      const { host, guests, room } = await server.table(3);
      guests[0].send('chat-message', { message: 'brb <3' });
      await host.next('chat-message');

      const back = await server.refresh(host);
      const { room: restored, chat } = back.all('reconnected')[0];
      assert.equal(restored.host, host.id);
      assert.deepEqual(chat.map((m) => m.message), ['brb <3']);
      back.send('start-game');
      await guests[0].next('game-started');
      assert.equal(room.state, 'playing');
    });
  });

  describe('not coming back', () => {
    it('gives up a lobby seat after a while, and passes the host role on', async () => {
      const { host, guests, room } = await server.table(3);
      host.socket.close();
      await guests[0].next('player-disconnected');
      guests[0].send('start-game');
      assert.equal(room.players.size, 3);

      const left = await guests[0].next('player-left');
      assert.deepEqual(left, { playerId: host.id, newHost: guests[0].id });
      assert.equal(room.players.size, 2);

      const late = await server.client(host.name, { token: host.token });
      assert.deepEqual(await late.next('seat-lost'), { token: host.token });
    });

    it('ends the game if the imposter stays away', async () => {
      const { players } = await startGame(4);
      const imposter = players.find((p) => p.role.role === 'imposter');
      const artist = players.find((p) => p !== imposter);
      imposter.socket.close();
      const results = await artist.next('round-results');
      assert.equal(results.result, 'imposter-disconnected');
    });

    it('removes a room once everyone is gone, in the lobby and in a game', async () => {
      const lobby = await server.table(2);
      const game = await startGame(3);
      lobby.players.concat(game.players).forEach((p) => p.socket.close());
      await sleep(TIMING.SEAT_HOLD_GAME + 150);
      assert.equal(RoomManager.getRoom(lobby.room.code), null);
      assert.equal(RoomManager.getRoom(game.room.code), null);
    });

    it('closes a lobby nobody has touched for half an hour', async () => {
      const { host, room } = await server.table(2);
      room.lastActive = Date.now() - TIMING.ROOM_IDLE_MAX - 1;
      const { reason } = await host.next('removed-from-room');
      assert.match(reason, /nobody was using it/);
      assert.equal(RoomManager.getRoom(room.code), null);
    });
  });

  describe('one seat, two tabs', () => {
    it('moves the seat to a tab that has its own copy of the token', async () => {
      const { guests, host, room } = await server.table(2);
      const newTab = await server.returnTo(guests[0]);
      await guests[0].next('seat-moved');
      assert.equal(room.players.size, 2);

      // The old tab is out: it can neither act nor listen.
      guests[0].send('chat-message', { message: 'from the old tab' });
      newTab.send('chat-message', { message: 'from the new tab' });
      await host.next('chat-message', (d) => d.message === 'from the new tab');
      assert.equal(host.all('chat-message').length, 1);
      assert.equal(guests[0].all('chat-message').length, 0);

      // Closing it doesn't affect the seat either.
      guests[0].socket.close();
      await sleep(TIMING.SEAT_HOLD_LOBBY + 50);
      assert.equal(room.players.get(guests[0].id).isConnected, true);
    });

    it('does not let another tab take a seat that is in use', async () => {
      const { guests } = await server.table(2);
      const visitor = await server.client('Visitor', { token: guests[0].token, onlyIfFree: true });
      visitor.send('sync');
      await sleep(50);
      assert.deepEqual(visitor.log.map((m) => m.event), ['connect']);
      assert.equal(guests[0].all('seat-moved').length, 0);
    });

    it('leaves the old room when the same tab opens another one', async () => {
      const { host, guests, room } = await server.table(3);
      host.send('create-room', { playerName: host.name });
      const second = await host.next('room-created', (d) => d.roomCode !== room.code);
      assert.deepEqual(await guests[0].next('player-left'), {
        playerId: host.id,
        newHost: guests[0].id,
      });
      assert.equal(room.players.size, 2);
      assert.equal(RoomManager.getRoom(second.roomCode).players.size, 1);
    });
  });

  describe('bad input', () => {
    it('survives junk in every event, and the game goes on', async () => {
      const errors = mock.method(console, 'error', () => {});
      const { players, drawer, others, room } = await startGame(4);
      const before = { ...room.settings };
      const events = ['create-room', 'join-room', 'update-settings', 'kick-player', 'draw-start',
        'draw-points', 'draw-end', 'draw', 'chat-message', 'cast-vote', 'snipe', 'guess-word'];
      const junk = [undefined, null, 0, 'text', [], [null], {}, { id: {}, points: [{}] },
        { settings: { drawTime: { evil: 1 } } }, { targetId: ['x'] }, { playerName: 7, roomCode: {} },
        { id: 'x', tool: 'pen', color: '#000000', size: 8, points: Array(100).fill({ x: 'a' }) }];

      events.forEach((event) => {
        junk.forEach((payload, i) => players[i % players.length].send(event, payload));
      });
      drawer.send('done-drawing');
      await others[0].next('turn-started', (d) => d.turnIndex === 1);

      assert.equal(errors.mock.callCount(), 0);
      assert.deepEqual(room.settings, before);
      assert.deepEqual(room.gameState.canvasStrokes, []);
      assert.equal(room.players.size, 4);
    });

    it('drops a connection that sends too much at once, but keeps the seat', async () => {
      const { drawer, others, room } = await startGame(3);
      drawer.send('draw', stroke('huge', { junk: 'x'.repeat(LIMITS.PAYLOAD_BYTES_MAX) }));
      await others[0].next('player-disconnected');
      const back = await server.returnTo(drawer);
      assert.equal(back.id, drawer.id);
      assert.deepEqual(room.gameState.canvasStrokes, []);
    });

    it('takes a full-length stroke with long coordinates', async () => {
      const { drawer, room } = await startGame(3);
      const points = Array.from({ length: LIMITS.STROKE_POINTS_MAX }, () => (
        { x: Math.random(), y: Math.random() }
      ));
      drawer.send('draw', stroke('long', { points }));
      drawer.send('done-drawing');
      await drawer.next('turn-ended');
      assert.equal(room.gameState.canvasStrokes[0].points.length, LIMITS.STROKE_POINTS_MAX);
    });

    it('limits how fast one player can chat and draw', async () => {
      const { drawer, others, room } = await startGame(3);
      for (let i = 0; i < 100; i++) {
        others[0].send('chat-message', { message: 'spam ' + i });
        drawer.send('draw', stroke('s' + i));
      }
      await others[0].next('error', (d) => d.code === 'RATE_LIMIT');
      others[1].send('chat-message', { message: 'still works' });
      await drawer.next('chat-message', (d) => d.message === 'still works');

      const spam = drawer.all('chat-message').filter((m) => /^spam/.test(m.message));
      assert.equal(spam.length, RATE_LIMITS.chat.burst);
      const stored = room.gameState.canvasStrokes.length;
      assert.ok(stored >= RATE_LIMITS.stroke.burst && stored < 80, stored + ' strokes stored');
    });
  });

  it('plays a full game with twelve players and two imposters', async () => {
    const { players, host, room } = await server.table(12, { maxPlayers: 12, imposterCount: 2 });
    host.send('start-game');
    const roles = await Promise.all(players.map((p) => p.next('role-assigned')));
    const imposters = players.filter((p, i) => roles[i].role === 'imposter');
    assert.equal(imposters.length, 2);

    for (let turn = 0; turn < 12; turn++) {
      const { playerId } = await host.next('turn-started', (d) => d.turnIndex === turn);
      const drawer = players.find((p) => p.id === playerId);
      drawer.send('draw', stroke('stroke-' + turn));
      drawer.send('done-drawing');
    }
    await Promise.all(players.map((p) => p.next('phase-changed', inPhase('voting'))));
    assert.equal(room.gameState.canvasStrokes.length, 12);

    players.forEach((p) => {
      p.send('cast-vote', { targetId: p === imposters[0] ? 'skip' : imposters[0].id });
    });
    await imposters[0].next('phase-changed', inPhase('word-guess'));
    imposters[0].send('guess-word', { guess: 'no idea' });

    const { finalScores } = await host.next('game-over');
    assert.equal(finalScores.length, 12);
  });
});
