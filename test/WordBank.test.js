const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const WordBank = require('../src/WordBank');
const words = require('../src/words.json');
const { VALID_CATEGORIES } = require('../src/constants');

describe('WordBank', () => {
  it('has words and pairs for every category in the settings', () => {
    const categories = VALID_CATEGORIES.filter((c) => c !== 'all').sort();
    assert.deepEqual(Object.keys(words.classic).sort(), categories);
    assert.deepEqual(Object.keys(words.blind_pairs).sort(), categories);

    const all = Object.values(words.classic).flat();
    assert.equal(new Set(all).size, all.length, 'duplicate words');
    Object.values(words.blind_pairs).flat().forEach(([a, b]) => assert.notEqual(a, b));
  });

  it('does not repeat a word until the category runs out', () => {
    const session = WordBank.createSession();
    const food = words.classic.food;
    const drawn = food.map(() => session.getRandomWord('food'));
    assert.deepEqual([...drawn].sort(), [...food].sort());
    assert.ok(food.includes(session.getRandomWord('food')));
  });

  it('picks from every category for "all"', () => {
    const session = WordBank.createSession();
    const all = Object.values(words.classic).flat();
    const drawn = all.map(() => session.getRandomWord('all'));
    assert.equal(new Set(drawn).size, all.length);
  });

  it('gives artists and imposter the two words of one pair', () => {
    const session = WordBank.createSession();
    const pairs = words.blind_pairs.places.map((p) => [...p].sort().join('|'));
    const drawn = pairs.map(() => {
      const { artistWord, imposterWord } = session.getWordPair('places');
      return [artistWord, imposterWord].sort().join('|');
    });
    assert.deepEqual([...drawn].sort(), [...pairs].sort());
  });
});
