const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const RoomManager = require('../src/RoomManager');
const { LIMITS } = require('../src/constants');

let nextSocket = 1;
const socketId = () => 'room-test-socket-' + nextSocket++;

function createRoom(guests = 0) {
  const hostSocket = socketId();
  const { roomCode, playerId, reconnectToken, room } = RoomManager.createRoom(hostSocket, 'Host');
  const players = [{ id: playerId, socket: hostSocket, token: reconnectToken }];
  for (let i = 1; i <= guests; i++) {
    const socket = socketId();
    const joined = RoomManager.joinRoom(roomCode, socket, 'Guest ' + i);
    players.push({ id: joined.playerId, socket, token: joined.reconnectToken });
  }
  return { code: roomCode, room, players, host: players[0], guests: players.slice(1) };
}

describe('RoomManager', () => {
  describe('creating and joining', () => {
    it('gives the room a six-digit code and makes the creator host', () => {
      const { code, room, host } = createRoom();
      assert.match(code, /^\d{6}$/);
      assert.equal(room.host, host.id);
      assert.equal(room.players.get(host.id).isHost, true);
      assert.equal(room.state, 'lobby');
    });

    it('finds a player by their socket', () => {
      const { code, guests } = createRoom(1);
      const found = RoomManager.getRoomBySocketId(guests[0].socket);
      assert.equal(found.roomCode, code);
      assert.equal(found.playerId, guests[0].id);
      assert.equal(RoomManager.getRoomBySocketId('unknown'), null);
    });

    it('turns people away with a reason', () => {
      const { code, room } = createRoom(1);
      const join = (roomCode, name) => RoomManager.joinRoom(roomCode, socketId(), name).error;

      assert.equal(join('000000', 'Ann'), 'Room not found');
      assert.equal(join(code, 'gUEST 1'), 'Name already taken');

      room.settings.maxPlayers = 2;
      assert.equal(join(code, 'Ann'), 'Room is full');

      room.settings.maxPlayers = 8;
      room.state = 'playing';
      assert.equal(join(code, 'Ann'), 'Game already in progress');
    });
  });

  describe('leaving', () => {
    it('hands the host role on, and closes the room after the last player', () => {
      const { code, room, host, guests } = createRoom(1);
      assert.deepEqual(RoomManager.leaveRoom(code, host.id), {
        roomDeleted: false,
        newHost: guests[0].id,
      });
      assert.equal(room.players.get(guests[0].id).isHost, true);

      assert.deepEqual(RoomManager.leaveRoom(code, guests[0].id), { roomDeleted: true });
      assert.equal(RoomManager.getRoom(code), null);
    });

    it('prefers a new host who is connected', () => {
      const { code, room, host, guests } = createRoom(2);
      room.players.get(guests[0].id).isConnected = false;
      assert.equal(RoomManager.leaveRoom(code, host.id).newHost, guests[1].id);
      const hosts = [...room.players.values()].filter((p) => p.isHost);
      assert.deepEqual(hosts.map((p) => p.id), [guests[1].id]);
    });

    it('keeps a player listed if they drop out of a running game', () => {
      const { room, host, guests } = createRoom(3);
      room.state = 'playing';
      const result = RoomManager.disconnectSocket(host.socket);

      assert.equal(result.playerId, host.id);
      assert.equal(result.newHost, guests[0].id);
      assert.equal(room.players.get(host.id).hasLeft, true);
      assert.equal(room.players.size, 4);
    });

    it('forgets the players of a deleted room', () => {
      const { code, host, guests } = createRoom(1);
      RoomManager.deleteRoom(code);
      assert.equal(RoomManager.getRoomBySocketId(host.socket), null);
      assert.ok(RoomManager.reconnectPlayer(socketId(), guests[0].token).error);
    });
  });

  describe('coming back', () => {
    it('gives the seat back to whoever holds the token', () => {
      const { code, room, guests } = createRoom(3);
      const [guest] = guests;
      room.state = 'playing';
      RoomManager.disconnectSocket(guest.socket);

      const newSocket = socketId();
      const result = RoomManager.reconnectPlayer(newSocket, guest.token);
      assert.equal(result.playerId, guest.id);
      assert.equal(room.players.get(guest.id).isConnected, true);
      assert.equal(room.players.get(guest.id).hasLeft, false);
      assert.equal(RoomManager.getRoomBySocketId(newSocket).roomCode, code);
      assert.equal(RoomManager.getRoomBySocketId(guest.socket), null);
    });

    it('does not put a voted-out player back in the game', () => {
      const { room, guests } = createRoom(3);
      room.state = 'playing';
      room.players.get(guests[0].id).isEjected = true;
      RoomManager.disconnectSocket(guests[0].socket);
      RoomManager.reconnectPlayer(socketId(), guests[0].token);
      assert.equal(room.players.get(guests[0].id).isEjected, true);
    });

    it('rejects an unknown token', () => {
      assert.equal(RoomManager.reconnectPlayer(socketId(), 'nope').error, 'Invalid reconnect token');
    });
  });

  describe('settings', () => {
    const update = (r, settings, by = r.host.id) => RoomManager.updateSettings(r.code, by, settings);

    it('can only be changed by the host, in the lobby', () => {
      const r = createRoom(1);
      assert.match(update(r, { drawTime: 20 }, r.guests[0].id).error, /Only host/);
      r.room.state = 'playing';
      assert.equal(update(r, { drawTime: 20 }).error, 'Game already in progress');
      assert.equal(r.room.settings.drawTime, 15);
    });

    it('clamps numbers, reads numeric strings, and rounds', () => {
      const r = createRoom();
      update(r, { drawTime: 999, votingTime: 1, totalRounds: '5', drawingPasses: 1.6 });
      const { drawTime, votingTime, totalRounds, drawingPasses } = r.room.settings;
      assert.deepEqual([drawTime, votingTime, totalRounds, drawingPasses], [30, 15, 5, 2]);
    });

    it('ignores unknown keys and invalid choices', () => {
      const r = createRoom();
      const before = { ...r.room.settings };
      update(r, { mode: 'chaos', wordCategory: 'cars', drawingVisibility: 1, cheat: true });
      assert.deepEqual(r.room.settings, before);
    });

    it('allows two imposters from six players up', () => {
      const five = createRoom(4);
      update(five, { imposterCount: 2 });
      assert.equal(five.room.settings.imposterCount, 1);

      const six = createRoom(5);
      update(six, { imposterCount: 2 });
      assert.equal(six.room.settings.imposterCount, 2);
    });
  });

  describe('lobby actions', () => {
    it('lets the host kick others, but not themselves, and not mid-game', () => {
      const { code, room, host, guests } = createRoom(2);
      const kick = (by, target) => RoomManager.kickPlayer(code, by, target);

      assert.match(kick(guests[0].id, guests[1].id).error, /Only host/);
      assert.match(kick(host.id, host.id).error, /yourself/);
      assert.equal(kick(host.id, guests[0].id).targetSocketId, guests[0].socket);
      assert.ok(!room.players.has(guests[0].id));

      room.state = 'playing';
      assert.equal(kick(host.id, guests[1].id).error, 'Game already in progress');
      assert.ok(room.players.has(guests[1].id));
    });

    it('toggles ready for guests; the host is always ready', () => {
      const { code, room, host, guests } = createRoom(1);
      assert.equal(RoomManager.toggleReady(code, guests[0].id), true);
      assert.ok(room.ready.has(guests[0].id));
      RoomManager.toggleReady(code, guests[0].id);
      assert.ok(!room.ready.has(guests[0].id));
      assert.equal(RoomManager.toggleReady(code, host.id), false);
    });

    it('never sends tokens or socket ids to other players', () => {
      const { code, host, guests } = createRoom(1);
      const json = JSON.stringify(RoomManager.getSanitizedRoom(code));
      for (const { token, socket } of [host, ...guests]) {
        assert.ok(!json.includes(token));
        assert.ok(!json.includes(socket));
      }
    });
  });

  describe('scores', () => {
    it('remembers a score by name, whatever the case, and shows the name as typed', () => {
      RoomManager.setPersistentScore('ZoeTester', 123456);
      assert.equal(RoomManager.getPersistentScore('zoetester'), 123456);
      assert.deepEqual(RoomManager.getLeaderboard(1), [{ name: 'ZoeTester', score: 123456 }]);
    });

    it('sorts the leaderboard and stays within its limits', () => {
      for (let i = 0; i < LIMITS.PERSISTENT_SCORES_MAX + 50; i++) {
        RoomManager.setPersistentScore('filler ' + i, i);
      }
      const top = RoomManager.getLeaderboard(3).map((e) => e.score);
      assert.equal(top.length, 3);
      assert.deepEqual(top, [...top].sort((a, b) => b - a));
      assert.equal(RoomManager.getLeaderboard(1e6).length, LIMITS.PERSISTENT_SCORES_MAX);
    });
  });
});
