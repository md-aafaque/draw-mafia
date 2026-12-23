const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const RoomManager = require('../src/RoomManager');
const { LIMITS, TIMING } = require('../src/constants');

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
    it('hands the host role on, and says when the room is empty', () => {
      const { code, room, host, guests } = createRoom(1);
      assert.deepEqual(RoomManager.leaveRoom(code, host.id), {
        newHost: guests[0].id,
        isEmpty: false,
      });
      assert.equal(room.players.get(guests[0].id).isHost, true);
      assert.equal(RoomManager.leaveRoom(code, guests[0].id).isEmpty, true);
    });

    it('prefers a new host who is connected', () => {
      const { code, room, host, guests } = createRoom(2);
      room.players.get(guests[0].id).isConnected = false;
      assert.equal(RoomManager.leaveRoom(code, host.id).newHost, guests[1].id);
      const hosts = [...room.players.values()].filter((p) => p.isHost);
      assert.deepEqual(hosts.map((p) => p.id), [guests[1].id]);
    });

    it('keeps a player listed if they leave a running game', () => {
      const { code, room, host, guests } = createRoom(2);
      room.state = 'playing';
      assert.equal(RoomManager.leaveRoom(code, host.id).newHost, guests[0].id);
      assert.equal(room.players.get(host.id).hasLeft, true);
      assert.equal(room.players.size, 3);

      RoomManager.leaveRoom(code, guests[0].id);
      assert.equal(RoomManager.leaveRoom(code, guests[1].id).isEmpty, true);
    });

    it('forgets the players of a deleted room', () => {
      const { code, host, guests } = createRoom(1);
      RoomManager.deleteRoom(code);
      assert.equal(RoomManager.getRoomBySocketId(host.socket), null);
      assert.ok(RoomManager.reconnectPlayer(socketId(), guests[0].token).error);
    });
  });

  describe('coming back', () => {
    it('keeps the seat, and the host role, when a connection drops', () => {
      const { room, host } = createRoom(1);
      const seat = RoomManager.disconnectSocket(host.socket);
      assert.equal(seat.playerId, host.id);
      assert.equal(room.players.get(host.id).isConnected, false);
      assert.equal(room.host, host.id);
      assert.equal(RoomManager.disconnectSocket(host.socket), null);
    });

    it('gives the seat back to whoever holds the token', () => {
      const { code, room, guests } = createRoom(3);
      const [guest] = guests;
      room.state = 'playing';
      RoomManager.disconnectSocket(guest.socket);
      RoomManager.leaveRoom(code, guest.id); // they took too long, but the game is still on

      const newSocket = socketId();
      const result = RoomManager.reconnectPlayer(newSocket, guest.token);
      assert.equal(result.playerId, guest.id);
      assert.equal(room.players.get(guest.id).isConnected, true);
      assert.equal(room.players.get(guest.id).hasLeft, false);
      assert.equal(RoomManager.getRoomBySocketId(newSocket).roomCode, code);
      assert.equal(RoomManager.getRoomBySocketId(guest.socket), null);
    });

    it('can leave a seat alone while someone is using it', () => {
      const { guests } = createRoom(1);
      const [guest] = guests;
      assert.equal(RoomManager.reconnectPlayer(socketId(), guest.token, true).inUse, true);
      assert.ok(RoomManager.getRoomBySocketId(guest.socket));

      RoomManager.disconnectSocket(guest.socket);
      assert.equal(RoomManager.reconnectPlayer(socketId(), guest.token, true).playerId, guest.id);
    });

    it('does not put a voted-out player back in the game', () => {
      const { room, guests } = createRoom(3);
      room.state = 'playing';
      room.players.get(guests[0].id).isEjected = true;
      RoomManager.disconnectSocket(guests[0].socket);
      RoomManager.reconnectPlayer(socketId(), guests[0].token);
      assert.equal(room.players.get(guests[0].id).isEjected, true);
    });

    it('rejects an unknown token, and one from a seat that was given up', () => {
      const { code, guests } = createRoom(1);
      RoomManager.leaveRoom(code, guests[0].id);
      assert.ok(RoomManager.reconnectPlayer(socketId(), guests[0].token).error);
      assert.ok(RoomManager.reconnectPlayer(socketId(), 'nope').error);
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

  it('finds lobbies that nobody has used for a while', () => {
    const idle = createRoom();
    const playing = createRoom();
    const active = createRoom();
    const longAgo = Date.now() - TIMING.ROOM_IDLE_MAX - 1;
    idle.room.lastActive = longAgo;
    playing.room.lastActive = longAgo;
    playing.room.state = 'playing';

    const codes = RoomManager.getIdleRooms().map((r) => r.code);
    assert.deepEqual(codes, [idle.code]);
    assert.ok(!codes.includes(active.code));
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
