const { describe, it, beforeEach, afterEach, mock } = require('node:test');
const assert = require('node:assert/strict');
const GameEngine = require('../src/GameEngine');
const RoomManager = require('../src/RoomManager');
const { TIMING, LIMITS } = require('../src/constants');
const { createLobby, startGame, useFakeTimers, stroke, SECOND } = require('./support/harness');

describe('GameEngine', () => {
  beforeEach(useFakeTimers);
  afterEach(() => mock.timers.reset());

  describe('starting a game', () => {
    it('needs three players', () => {
      const { io, room } = createLobby(2);
      assert.deepEqual(GameEngine.startGame(io, room), { error: 'Not enough players' });
      assert.equal(room.state, 'lobby');
    });

    it('needs six players for two imposters', () => {
      const five = createLobby(5, { imposterCount: 2 });
      assert.match(GameEngine.startGame(five.io, five.room).error, /at least 6 players/);

      const six = startGame(6, { imposterCount: 2 });
      assert.equal(six.gs.imposters.length, 2);
      six.toDrawing();
      assert.equal(six.phase, 'drawing');
    });

    it('waits until everyone but the host is ready', () => {
      const { io, room, ids } = createLobby(3);
      room.ready.delete(ids[2]);
      assert.deepEqual(GameEngine.startGame(io, room), { error: 'Not all players are ready' });
    });

    it('cannot start twice', () => {
      const { io, room } = startGame(3);
      assert.deepEqual(GameEngine.startGame(io, room), { error: 'Game already in progress' });
    });
  });

  describe('roles', () => {
    const roles = (game) => new Map(game.ids.map((id) => {
      const { socketId } = game.room.players.get(id);
      return [id, game.io.sent.find((m) => m.event === 'role-assigned' && m.to === socketId).data];
    }));

    it('classic: tells the imposter only how long the word is', () => {
      const game = startGame(4);
      const byId = roles(game);
      const { word } = game.gs;

      assert.deepEqual(byId.get(game.imposter), {
        role: 'imposter', word: null, wordLength: word.length, category: 'all',
      });
      game.artists.forEach((id) => assert.equal(byId.get(id).word, word));
    });

    it('blind: gives the imposter a different word and no hint that they are the imposter', () => {
      const game = startGame(4, { mode: 'blind' });
      const byId = roles(game);
      const imposter = byId.get(game.imposter);
      const artist = byId.get(game.artists[0]);

      assert.equal(imposter.role, 'artist');
      assert.notEqual(imposter.word, artist.word);
      assert.deepEqual(Object.keys(imposter), Object.keys(artist));
    });

    it('sends each role to that player alone', () => {
      const game = startGame(5);
      const targets = game.io.sent.filter((m) => m.event === 'role-assigned').map((m) => m.to);
      assert.equal(new Set(targets).size, 5);
      assert.ok(!targets.includes(game.room.code));
    });
  });

  describe('phases', () => {
    it('runs role reveal, drawing, discussion, voting and results on timers alone', () => {
      const game = startGame(3, { drawTime: 10, discussionTime: 60, votingTime: 30 });
      assert.equal(game.phase, 'role-reveal');

      mock.timers.tick(TIMING.ROLE_REVEAL_DURATION - 1);
      assert.equal(game.phase, 'role-reveal');
      mock.timers.tick(1);
      assert.equal(game.phase, 'drawing');

      for (let turn = 1; turn <= 3; turn++) {
        assert.equal(game.phase, 'drawing', 'turn ' + turn);
        mock.timers.tick(10 * SECOND);
      }
      assert.equal(game.phase, 'discussion');

      mock.timers.tick(60 * SECOND);
      assert.equal(game.phase, 'voting');

      mock.timers.tick(30 * SECOND);
      assert.equal(game.phase, 'results');
      assert.equal(game.io.last('round-results').result, 'survived');
    });

    it('starts the next round after the results, with the same word and imposter', () => {
      const game = startGame(4);
      const { word, imposters } = game.gs;
      game.toVoting();
      game.everyoneSkips();

      game.nextRound();
      assert.equal(game.phase, 'role-reveal');
      assert.equal(game.gs.round, 2);
      assert.equal(game.gs.word, word);
      assert.deepEqual(game.gs.imposters, imposters);
    });
  });

  describe('turn order', () => {
    it('gives every player one turn per pass, in the same order each pass', () => {
      const game = startGame(4, { drawingPasses: 2 });
      game.toDiscussion();

      const turns = game.io.all('turn-started');
      const order = turns.map((t) => t.playerId);
      assert.equal(turns.length, 8);
      assert.deepEqual(order.slice(0, 4), order.slice(4));
      assert.deepEqual([...order.slice(0, 4)].sort(), [...game.ids].sort());
      assert.deepEqual(turns.map((t) => t.pass), [1, 1, 1, 1, 2, 2, 2, 2]);
    });

    it('lets only the drawer end the turn early', () => {
      const game = startGame(3);
      game.toDrawing();
      const [first, second] = game.gs.turnOrder;

      GameEngine.handleDoneDrawing(game.io, game.room, second);
      assert.equal(game.drawer, first);
      GameEngine.handleDoneDrawing(game.io, game.room, first);
      assert.equal(game.drawer, second);
    });
  });

  describe('drawing', () => {
    const draw = (game, id, data) => GameEngine.handleDraw(game.io, game.room, id, data);
    const undo = (game, id) => GameEngine.handleUndoStroke(game.io, game.room, id);
    const done = (game) => GameEngine.handleDoneDrawing(game.io, game.room, game.drawer);
    const onCanvas = (game) => game.gs.canvasStrokes.map((s) => s.id);

    it('accepts strokes from the drawer only', () => {
      const game = startGame(3);
      game.toDrawing();
      const [drawer, other] = game.gs.turnOrder;

      draw(game, other, stroke('not-my-turn'));
      draw(game, drawer, stroke('my-turn'));
      assert.deepEqual(onCanvas(game), ['my-turn']);
    });

    it('rejects malformed strokes', () => {
      const game = startGame(3);
      game.toDrawing();
      const point = { x: 0.5, y: 0.5 };
      const bad = [
        null,
        'stroke',
        stroke('tool', { tool: 'spray' }),
        stroke('color', { color: 'red' }),
        stroke('size', { size: 0 }),
        stroke('size', { size: 101 }),
        stroke('empty', { points: [] }),
        stroke('outside', { points: [point, { x: 1.2, y: 0.5 }] }),
        stroke('not-numbers', { points: [{ x: '0.5', y: 0.5 }] }),
        stroke('too-long', { points: Array(LIMITS.STROKE_POINTS_MAX + 1).fill(point) }),
      ];

      bad.forEach((data) => draw(game, game.drawer, data));
      assert.deepEqual(onCanvas(game), []);
    });

    it('keeps a stroke that was under way when the turn ended', () => {
      const game = startGame(3);
      game.toDrawing();
      const [first] = game.gs.turnOrder;
      done(game);

      mock.timers.tick(TIMING.DRAW_GRACE_PERIOD - 1);
      draw(game, first, stroke('late'));
      assert.deepEqual(onCanvas(game), ['late']);
      assert.deepEqual(game.io.last('turn-strokes').map((s) => s.id), ['late']);

      mock.timers.tick(1);
      draw(game, first, stroke('too-late'));
      assert.deepEqual(onCanvas(game), ['late']);
    });

    it('reveal mode: hides strokes until the turn is over', () => {
      const game = startGame(3, { drawingVisibility: 'reveal' });
      game.toDrawing();
      draw(game, game.drawer, stroke('hidden'));
      assert.deepEqual(onCanvas(game), []);
      assert.equal(game.io.last('turn-strokes'), undefined);

      done(game);
      assert.deepEqual(onCanvas(game), ['hidden']);
      assert.deepEqual(game.io.last('turn-strokes').map((s) => s.id), ['hidden']);
    });

    for (const drawingVisibility of ['live', 'reveal']) {
      it(drawingVisibility + ' mode: undo only reaches your own strokes from this turn', () => {
        const game = startGame(3, { drawingVisibility });
        game.toDrawing();
        draw(game, game.drawer, stroke('theirs'));
        done(game);

        const drawer = game.drawer;
        undo(game, drawer);
        assert.deepEqual(onCanvas(game), ['theirs']);

        draw(game, drawer, stroke('mine-1'));
        draw(game, drawer, stroke('mine-2'));
        undo(game, drawer);
        assert.deepEqual(game.io.last('stroke-undone'), { strokeId: 'mine-2' });

        done(game);
        assert.deepEqual(onCanvas(game), ['theirs', 'mine-1']);
      });
    }

    it('clears the canvas between rounds unless drawings persist', () => {
      for (const persistDrawings of [false, true]) {
        const game = startGame(4, { persistDrawings });
        game.toDrawing();
        draw(game, game.drawer, stroke('round-1'));
        while (game.phase === 'drawing') done(game);
        mock.timers.tick(game.room.settings.discussionTime * SECOND);
        game.everyoneSkips();
        game.nextRound();
        assert.deepEqual(onCanvas(game), persistDrawings ? ['round-1'] : []);
      }
    });
  });

  describe('voting', () => {
    it('accuses the player with the most votes', () => {
      const game = startGame(4);
      game.toVoting();
      game.voteOut(game.imposter);
      const result = game.io.last('vote-results');
      assert.equal(result.accusedId, game.imposter);
      assert.equal(result.wasImposter, true);
    });

    it('throws nobody out on a tie', () => {
      const game = startGame(4);
      game.toVoting();
      const [a, b, c, d] = game.ids;
      game.vote(a, b);
      game.vote(b, a);
      game.vote(c, b);
      game.vote(d, a);

      assert.equal(game.io.last('vote-results').accusedId, null);
      assert.equal(game.io.last('round-results').result, 'survived');
    });

    it('needs more votes than skips', () => {
      const game = startGame(4);
      game.toVoting();
      const [a, b, c, d] = game.ids;
      game.vote(a, b);
      game.vote(b, 'skip');
      game.vote(c, b);
      game.vote(d, 'skip');
      assert.equal(game.io.last('vote-results').accusedId, null);
    });

    it('ends as soon as everyone has voted, or when time runs out', () => {
      const early = startGame(3);
      early.toVoting();
      early.everyoneSkips();
      assert.equal(early.phase, 'results');

      const late = startGame(4, { votingTime: 20 });
      late.toVoting();
      late.vote(late.artists[0], late.imposter);
      mock.timers.tick(20 * SECOND);
      assert.equal(late.io.last('vote-results').accusedId, late.imposter);
    });

    it('ignores votes for yourself, for strangers, and second votes', () => {
      const game = startGame(4);
      game.toVoting();
      const [a, b, c] = game.ids;
      game.vote(a, a);
      game.vote(a, 'p_nobody');
      assert.deepEqual(game.gs.votes, {});

      game.vote(a, b);
      game.vote(a, c);
      assert.deepEqual(game.gs.votes, { [a]: b });
    });

    it('announces who has voted, not what they voted', () => {
      const game = startGame(3);
      game.toVoting();
      game.vote(game.ids[0], game.ids[1]);
      assert.deepEqual(game.io.last('vote-cast'), { playerId: game.ids[0] });
    });
  });

  describe('voting out an artist', () => {
    const voteOutArtist = (playerCount) => {
      const game = startGame(playerCount);
      const victim = game.artists[0];
      game.toVoting();
      game.voteOut(victim);
      return { game, victim };
    };

    it('goes on without them while enough players are left', () => {
      const { game, victim } = voteOutArtist(4);
      assert.equal(game.io.last('round-results').gameOver, false);
      game.nextRound();
      assert.equal(game.gs.round, 2);
      assert.ok(!game.gs.turnOrder.includes(victim));
    });

    it('ends the game when only the imposter and one artist are left', () => {
      const { game } = voteOutArtist(3);
      const results = game.io.last('round-results');
      assert.equal(results.gameOver, true);
      assert.equal(results.winner, 'imposter');
    });

    it('stops them from voting, being voted for, and chatting', () => {
      const { game, victim } = voteOutArtist(5);
      game.nextRound();
      game.toVoting();

      game.vote(victim, game.imposter);
      game.vote(game.imposter, victim);
      assert.deepEqual(game.gs.votes, {});

      game.io.clear();
      GameEngine.handleChat(game.io, game.room, victim, 'it was Player 2!');
      assert.equal(game.io.sent.length, 0);
    });
  });

  describe("the imposter's guess", () => {
    const caught = () => {
      const game = startGame(4);
      game.toVoting();
      game.voteOut(game.imposter);
      assert.equal(game.phase, 'word-guess');
      return game;
    };
    const guess = (game, id, word) => GameEngine.handleWordGuess(game.io, game.room, id, word);

    it('wins with the right word, whatever the case or spacing', () => {
      const game = caught();
      guess(game, game.imposter, '  ' + game.gs.word.toUpperCase() + ' ');
      const results = game.io.last('round-results');
      assert.equal(results.result, 'word-guessed');
      assert.equal(results.winner, 'imposter');
      assert.equal(results.roundScores[game.imposter], 250);
    });

    it('loses with the wrong word', () => {
      const game = caught();
      guess(game, game.imposter, 'definitely not it');
      const results = game.io.last('round-results');
      assert.equal(results.result, 'caught');
      assert.equal(results.winner, 'artists');
      game.artists.forEach((id) => assert.equal(results.roundScores[id], 100));
    });

    it('loses when time runs out', () => {
      const game = caught();
      mock.timers.tick(TIMING.WORD_GUESS_DURATION);
      assert.equal(game.io.last('round-results').result, 'caught');
    });

    it('is not open to anyone else', () => {
      const game = caught();
      guess(game, game.artists[0], game.gs.word);
      assert.equal(game.phase, 'word-guess');
    });

    it('is skipped in blind mode, where the imposter never knew', () => {
      const game = startGame(4, { mode: 'blind' });
      game.toVoting();
      game.voteOut(game.imposter);
      const results = game.io.last('round-results');
      assert.equal(results.result, 'caught');
      assert.equal(results.winner, 'artists');
      game.artists.forEach((id) => assert.equal(results.roundScores[id], 120));
    });
  });

  describe('sniping during the vote', () => {
    const snipe = (game, id, word) => GameEngine.handleSnipe(game.io, game.room, id, word);

    it('wins at once with the right word', () => {
      const game = startGame(4);
      game.toVoting();
      snipe(game, game.imposter, game.gs.word);
      const results = game.io.last('round-results');
      assert.equal(results.winner, 'imposter');
      assert.equal(results.viaSnipe, true);
    });

    it('allows one attempt per round, and does not say who tried', () => {
      const game = startGame(4);
      game.toVoting();
      snipe(game, game.imposter, 'wrong');
      assert.deepEqual(game.io.last('snipe-result'), { correct: false });
      snipe(game, game.imposter, game.gs.word);
      assert.equal(game.phase, 'voting');
    });

    it('is for classic-mode imposters only', () => {
      const classic = startGame(4);
      classic.toVoting();
      snipe(classic, classic.artists[0], classic.gs.word);
      assert.equal(classic.phase, 'voting');

      const blind = startGame(4, { mode: 'blind' });
      blind.toVoting();
      snipe(blind, blind.imposter, blind.gs.word);
      assert.equal(blind.phase, 'voting');
    });
  });

  describe('winning and scoring', () => {
    it('gives the imposter the game if they survive every round', () => {
      const game = startGame(4, { totalRounds: 2 });
      game.toVoting();
      game.everyoneSkips();
      assert.equal(game.io.last('round-results').gameOver, false);

      game.nextRound();
      game.toVoting();
      game.everyoneSkips();
      const results = game.io.last('round-results');
      assert.equal(results.gameOver, true);
      assert.equal(results.winner, 'imposter');
      assert.equal(results.scores[game.imposter], 300);
    });

    it('pays a surviving blind imposter 180', () => {
      const game = startGame(4, { mode: 'blind', totalRounds: 1 });
      game.toVoting();
      game.everyoneSkips();
      assert.equal(game.io.last('round-results').roundScores[game.imposter], 180);
    });

    it('takes 50 from everyone who voted for an artist', () => {
      const game = startGame(4, { totalRounds: 1 });
      game.toVoting();
      const [a, b, c] = game.artists;
      game.vote(a, b);
      game.vote(b, a);
      game.vote(c, 'skip');
      game.vote(game.imposter, 'skip');
      const { roundScores } = game.io.last('round-results');
      assert.deepEqual(roundScores, { [a]: -50, [b]: -50, [c]: 0, [game.imposter]: 150 });
    });

    it('keeps the word, the imposter and the scores secret until the game is over', () => {
      const game = startGame(4, { totalRounds: 2 });
      const secrets = ['word', 'imposterWord', 'imposters', 'scores', 'roundScores'];
      game.toVoting();
      game.everyoneSkips();
      const early = game.io.last('round-results');
      secrets.forEach((key) => assert.ok(!(key in early), key + ' leaked'));

      game.nextRound();
      game.toVoting();
      game.everyoneSkips();
      const final = game.io.last('round-results');
      secrets.forEach((key) => assert.ok(key in final, key + ' missing'));
    });
  });

  describe('leaving mid-game', () => {
    const phases = {
      'role reveal': () => {},
      drawing: (game) => game.toDrawing(),
      discussion: (game) => game.toDiscussion(),
      voting: (game) => game.toVoting(),
      'the word guess': (game) => { game.toVoting(); game.voteOut(game.imposter); },
    };

    for (const [name, advance] of Object.entries(phases)) {
      it('artists win if the imposter leaves during ' + name, () => {
        const game = startGame(5);
        advance(game);
        game.leave(game.imposter);
        const results = game.io.last('round-results');
        assert.equal(results.result, 'imposter-disconnected');
        assert.equal(results.winner, 'artists');
        assert.equal(results.gameOver, true);
      });
    }

    it('artists win if the imposter leaves while results are showing', () => {
      const game = startGame(5);
      game.toVoting();
      game.everyoneSkips();
      game.leave(game.imposter);
      game.nextRound();

      const results = game.io.last('round-results');
      assert.equal(results.result, 'imposter-disconnected');
      assert.equal(results.winner, 'artists');
      assert.equal(game.io.all('round-started').length, 1);
    });

    it('goes on with two imposters if only one of them leaves', () => {
      const game = startGame(7, { imposterCount: 2 });
      game.toDrawing();
      game.leave(game.imposter);
      assert.equal(game.phase, 'drawing');
    });

    it('the imposter wins once only one artist is left', () => {
      const game = startGame(4);
      game.toDiscussion();
      const [a, b] = game.artists;
      game.leave(a);
      assert.equal(game.phase, 'discussion');
      game.leave(b);
      const results = game.io.last('round-results');
      assert.equal(results.result, 'artists-left');
      assert.equal(results.winner, 'imposter');
    });

    it('passes the turn on if the drawer leaves, and skips them afterwards', () => {
      const game = startGame(5, { drawingPasses: 2 });
      game.toDrawing();
      const artistIndex = game.gs.turnOrder.findIndex((id) => id !== game.imposter);
      while (game.gs.currentTurnIndex < artistIndex) {
        GameEngine.handleDoneDrawing(game.io, game.room, game.drawer);
      }
      const leaver = game.drawer;
      game.leave(leaver);
      assert.notEqual(game.drawer, leaver);

      while (game.phase === 'drawing') GameEngine.handleDoneDrawing(game.io, game.room, game.drawer);
      const turns = game.io.all('turn-started').filter((t) => t.playerId === leaver);
      assert.equal(turns.length, 1);
    });

    it('closes the vote if the last undecided player leaves', () => {
      const game = startGame(5);
      game.toVoting();
      const undecided = game.artists[0];
      game.ids.filter((id) => id !== undecided).forEach((id) => game.vote(id, 'skip'));
      assert.equal(game.phase, 'voting');
      game.leave(undecided);
      assert.equal(game.phase, 'results');
    });

    it('does not rescue a caught imposter when an artist leaves', () => {
      const game = startGame(3);
      game.toVoting();
      game.voteOut(game.imposter);
      game.leave(game.artists[0]);
      assert.equal(game.phase, 'word-guess');
      mock.timers.tick(TIMING.WORD_GUESS_DURATION);
      assert.equal(game.io.last('round-results').winner, 'artists');
    });
  });

  describe('after the game', () => {
    const finish = (game) => {
      game.toVoting();
      game.voteOut(game.imposter);
      GameEngine.handleWordGuess(game.io, game.room, game.imposter, 'nope');
      game.nextRound();
      assert.equal(game.phase, 'game-over');
      return game;
    };
    const again = (game, id) => GameEngine.handlePlayAgain(game.io, game.room, id);

    it('goes back to the lobby, sorts the scores, and drops players who left', () => {
      const game = startGame(5);
      const leaver = game.artists[0];
      game.leave(leaver);
      finish(game);

      assert.equal(game.room.state, 'lobby');
      assert.ok(!game.room.players.has(leaver));
      const { finalScores } = game.io.last('game-over');
      assert.equal(finalScores.length, 5);
      const scores = finalScores.map((s) => s.score);
      assert.deepEqual(scores, [...scores].sort((a, b) => b - a));
    });

    it('returns to the lobby once everyone wants another game', () => {
      const game = finish(startGame(3));
      game.ids.forEach((id) => again(game, id));
      assert.equal(game.room.gameState, null);
      assert.equal(game.io.last('returned-to-lobby').room.players.length, 3);
    });

    it('removes players who have not answered in time', () => {
      const game = finish(startGame(3));
      again(game, game.ids[1]);
      assert.equal(game.io.last('play-again-updated').timeLeftMs, TIMING.PLAY_AGAIN_WAIT);
      mock.timers.tick(TIMING.PLAY_AGAIN_WAIT);
      assert.deepEqual([...game.room.players.keys()], [game.ids[1]]);
      assert.equal(game.room.host, game.ids[1]);
    });

    it('stops waiting for a player who leaves', () => {
      const game = finish(startGame(3));
      const [a, b, c] = game.ids;
      again(game, a);
      again(game, b);
      RoomManager.leaveRoom(game.room.code, c);
      GameEngine.handleGameOverLeave(game.io, game.room, c);
      assert.equal(game.room.gameState, null);
    });

    it('does not remove anyone if the only player who answered leaves', () => {
      const game = finish(startGame(3));
      const [a] = game.ids;
      again(game, a);
      RoomManager.leaveRoom(game.room.code, a);
      GameEngine.handleGameOverLeave(game.io, game.room, a);
      mock.timers.tick(TIMING.PLAY_AGAIN_WAIT * 2);
      assert.equal(game.room.players.size, 2);
    });

    it('counts in someone who joins while the scores are showing', () => {
      const game = finish(startGame(3));
      const { playerId } = RoomManager.joinRoom(game.room.code, 'late-socket', 'Latecomer');
      GameEngine.handleGameOverJoin(game.io, game.room, playerId);
      game.ids.forEach((id) => again(game, id));
      assert.ok(game.room.players.has(playerId));
      assert.equal(game.room.gameState, null);
    });

    it('does not repeat a word in the next game', () => {
      const game = startGame(3, { wordCategory: 'animals' });
      const words = new Set([game.gs.word]);
      for (let i = 0; i < 10; i++) {
        finish(game);
        game.ids.forEach((id) => again(game, id));
        game.ids.slice(1).forEach((id) => RoomManager.toggleReady(game.room.code, id));
        GameEngine.startGame(game.io, game.room);
        words.add(game.gs.word);
      }
      assert.equal(words.size, 11);
    });
  });
});
