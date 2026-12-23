const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { startServer } = require('../support/server');

const inPhase = (phase) => (data) => data.phase === phase;

// Every string anywhere inside a value.
function strings(value) {
  if (typeof value === 'string') return [value];
  return value && typeof value === 'object' ? Object.values(value).flatMap(strings) : [];
}

describe('a full round over real sockets', () => {
  let server;
  before(async () => { server = await startServer(); });
  after(() => server.stop());

  it('four players join, draw, talk, vote, and the imposter guesses wrong', async () => {
    const { players, host } = await server.table(4);

    // Start: everyone learns their role, and only one of them lacks the word.
    host.send('start-game');
    const roles = await Promise.all(players.map((p) => p.next('role-assigned')));
    const imposter = players[roles.findIndex((r) => r.role === 'imposter')];
    const artists = players.filter((p) => p !== imposter);
    const { word } = roles.find((r) => r.role === 'artist');
    assert.equal(roles.filter((r) => r.word === word).length, 3);

    // Draw: each player gets one turn, and the others see the stroke live.
    for (let turn = 0; turn < 4; turn++) {
      const { playerId } = await host.next('turn-started', (d) => d.turnIndex === turn);
      const drawer = players.find((p) => p.id === playerId);
      const watcher = players.find((p) => p !== drawer);
      const id = 'stroke-' + turn;
      const style = { tool: 'pen', color: '#00cfff', size: 8 };
      const points = [{ x: 0.1, y: 0.1 * turn }, { x: 0.9, y: 0.1 * turn }];

      drawer.send('draw-start', { id, ...style, point: points[0] });
      drawer.send('draw-points', { id, points: points.slice(1) });
      drawer.send('draw-end', { id });
      drawer.send('draw', { id, ...style, points });
      await watcher.next('draw-end', (d) => d.id === id);
      assert.deepEqual(watcher.all('draw-points').at(-1).points, points.slice(1));
      drawer.send('done-drawing');
    }

    // Talk: chat reaches everyone.
    await Promise.all(players.map((p) => p.next('phase-changed', inPhase('discussion'))));
    artists[0].send('chat-message', { message: 'I have a theory' });
    const chat = await imposter.next('chat-message', (d) => d.message === 'I have a theory');
    assert.equal(chat.playerName, artists[0].name);

    // Vote: the artists agree.
    await Promise.all(players.map((p) => p.next('phase-changed', inPhase('voting'))));
    artists.forEach((p) => p.send('cast-vote', { targetId: imposter.id }));
    imposter.send('cast-vote', { targetId: 'skip' });
    assert.equal((await host.next('vote-results')).accusedId, imposter.id);

    // Guess: the imposter gets one try.
    const guessing = await imposter.next('phase-changed', inPhase('word-guess'));
    assert.equal(guessing.imposterId, imposter.id);
    imposter.send('guess-word', { guess: 'not the word' });

    // Reveal: everyone sees the same result, then the final scores.
    const results = await Promise.all(players.map((p) => p.next('round-results')));
    results.forEach((r) => assert.deepEqual(r, results[0]));
    assert.equal(results[0].winner, 'artists');
    assert.equal(results[0].word, word);
    assert.deepEqual(results[0].imposters, [imposter.id]);

    const { finalScores } = await host.next('game-over');
    assert.deepEqual(finalScores.map((s) => s.score), [100, 100, 100, 0]);

    // Until the reveal, nothing the imposter received contained the word.
    const reveal = imposter.log.findIndex((m) => m.event === 'round-results');
    assert.ok(!strings(imposter.log.slice(0, reveal)).includes(word), 'the word leaked');
    players.forEach((p) => assert.deepEqual(p.all('error'), []));
  });
});
