const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const validate = require('../src/validate');
const { createLimiter } = require('../src/rateLimiter');
const { LIMITS } = require('../src/constants');
const { stroke } = require('./support/harness');

describe('validate', () => {
  describe('text', () => {
    it('tidies up whitespace and cuts to length', () => {
      assert.equal(validate.text('  Ann \n\t Lee ', 20), 'Ann Lee');
      assert.equal(validate.text('x'.repeat(50), 20).length, 20);
    });

    it('leaves symbols and emoji alone', () => {
      ['I <3 cats & dogs', '<b>Bob</b>', '👩‍🎨 Zoë', 'محمد'].forEach((s) => {
        assert.equal(validate.text(s, 50), s);
      });
      assert.equal(validate.text('🎨🎨🎨', 2), '🎨🎨');
    });

    it('removes characters that are invisible or reorder text', () => {
      assert.equal(validate.text('a\u0000b\u202ec\u200bd', 20), 'abcd');
    });

    it('returns null for nothing at all', () => {
      ['', '   ', '\u200b', null, undefined, 5, {}, ['a']].forEach((value) => {
        assert.equal(validate.text(value, 20), null);
      });
    });
  });

  it('accepts six-digit room codes', () => {
    assert.equal(validate.roomCode(' 123456 '), '123456');
    ['12345', '1234567', 'abcdef', 123456, null].forEach((code) => {
      assert.equal(validate.roomCode(code), null);
    });
  });

  describe('strokes', () => {
    it('keeps only the fields it knows', () => {
      const clean = stroke('s1');
      const messy = stroke('s1', {
        junk: 'x'.repeat(1000),
        playerId: 'p_someone_else',
        points: clean.points.map((p) => ({ ...p, junk: true })),
      });
      assert.deepEqual(validate.stroke(messy), clean);
    });

    it('lets a line run over the edge, but not far away', () => {
      const at = (x) => validate.stroke(stroke('s1', { points: [{ x, y: 0.5 }] }));
      assert.ok(at(1.4));
      assert.ok(at(-0.4));
      assert.equal(at(1.6), null);
      assert.equal(at(-1), null);
    });

    it('rejects anything malformed', () => {
      const point = { x: 0.5, y: 0.5 };
      const bad = {
        'an id that is not text': { id: { a: 1 } },
        'a long id': { id: 'x'.repeat(41) },
        'an unknown tool': { tool: 'spray' },
        'a named color': { color: 'red' },
        'a script as color': { color: '#ff4060"><script>' },
        'no size': { size: 0 },
        'a huge size': { size: 101 },
        'a size that is not a number': { size: '8' },
        'no points': { points: [] },
        'points that are not a list': { points: 'abc' },
        'an empty point': { points: [point, null] },
        'text coordinates': { points: [{ x: '0.5', y: 0.5 }] },
        'infinite coordinates': { points: [{ x: Infinity, y: 0.5 }] },
        'too many points': { points: Array(LIMITS.STROKE_POINTS_MAX + 1).fill(point) },
      };
      Object.entries(bad).forEach(([name, change]) => {
        assert.equal(validate.stroke(stroke('s1', change)), null, name);
      });
      assert.equal(validate.stroke({}), null);
    });

    it('checks streamed pieces the same way', () => {
      const { points, ...brush } = stroke('s1');
      const start = { ...brush, point: points[0] };
      assert.deepEqual(validate.strokeStart({ ...start, junk: 1 }), start);
      assert.equal(validate.strokeStart(brush), null);

      assert.deepEqual(validate.strokePoints({ id: 's1', points, junk: 1 }), { id: 's1', points });
      const tooMany = Array(LIMITS.DRAW_POINTS_MAX + 1).fill(points[0]);
      assert.equal(validate.strokePoints({ id: 's1', points: tooMany }), null);
      assert.equal(validate.strokePoints({ points }), null);

      assert.deepEqual(validate.strokeEnd({ id: 's1', junk: 1 }), { id: 's1' });
      assert.equal(validate.strokeEnd({}), null);
    });
  });

  it('does not take a broken vote or guess for a real one', () => {
    assert.equal(validate.vote({ targetId: 'skip' }), 'skip');
    assert.equal(validate.vote({ targetId: 'p_abc123' }), 'p_abc123');
    [{}, { targetId: null }, { targetId: {} }, { targetId: 7 }].forEach((data) => {
      assert.equal(validate.vote(data), null);
    });
    assert.equal(validate.guess({ guess: ' castle ' }), 'castle');
    assert.equal(validate.guess({ guess: '   ' }), null);
  });

  describe('settings', () => {
    it('clamps numbers, reads numeric strings, and rounds', () => {
      assert.deepEqual(
        validate.settings({ drawTime: 999, votingTime: 1, totalRounds: '5', drawingPasses: 1.6 }),
        { drawTime: 30, votingTime: 15, totalRounds: 5, drawingPasses: 2 }
      );
    });

    it('leaves out unknown keys and invalid values', () => {
      const bad = {
        mode: 'chaos',
        wordCategory: 'cars',
        drawingVisibility: 1,
        persistDrawings: 'yes',
        drawTime: { evil: 1 },
        votingTime: 'abc',
        discussionTime: NaN,
        totalRounds: null,
        cheat: true,
      };
      assert.deepEqual(validate.settings(bad), {});
      [null, undefined, 'x', 5].forEach((data) => assert.deepEqual(validate.settings(data), {}));
    });

    it('passes valid choices on', () => {
      const good = { mode: 'blind', wordCategory: 'food', drawingVisibility: 'reveal', persistDrawings: true };
      assert.deepEqual(validate.settings(good), good);
    });
  });
});

describe('rate limiter', () => {
  it('allows a burst, then a steady rate', (t) => {
    t.mock.timers.enable({ apis: ['Date'] });
    const isAllowed = createLimiter({ burst: 5, perSecond: 2 });
    const countAllowed = (tries) => Array.from({ length: tries }, isAllowed).filter(Boolean).length;

    assert.equal(countAllowed(20), 5);
    t.mock.timers.tick(1000);
    assert.equal(countAllowed(20), 2);
    t.mock.timers.tick(60000);
    assert.equal(countAllowed(20), 5);
  });
});
