// A token bucket. Each call takes one token; `perSecond` tokens come back every
// second, up to `burst`. Returns a function that says whether a call is allowed.
function createLimiter({ burst, perSecond }) {
  let tokens = burst;
  let last = Date.now();

  return function isAllowed() {
    const now = Date.now();
    tokens = Math.min(burst, tokens + ((now - last) / 1000) * perSecond);
    last = now;
    if (tokens < 1) return false;
    tokens -= 1;
    return true;
  };
}

module.exports = { createLimiter };
