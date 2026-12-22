// Moving between screens. Entering or leaving a game closes the screen like a flower and blooms it open again;
// the smaller steps between menus let the new screen sprout while a few petals blow past.
const Stage = (() => {
  const CLOSE = 620, HOLD = 260, OPEN = 760;
  const PETALS = 8;
  const FRONT = { edge: '#f58fb0', fill: '#ffc0d3', light: '#ffdce7' };
  const BACK = { edge: '#ee7ba1', fill: '#fba6c0', light: '#ffc6d8' };
  const calm = matchMedia('(prefers-reduced-motion: reduce)');
  const later = (ms) => new Promise((r) => setTimeout(r, ms));

  let at = null;       // the screen that's up
  let wanted = null;   // the screen asked for last; it can change while the petals are closing
  let closing = false;
  let settled = Promise.resolve();

  function swap() {
    at = wanted;
    for (const s of document.querySelectorAll('.screen')) {
      s.hidden = s.id !== at;
      s.classList.remove('sprout');
    }
    // VoiceOver goes on from the new screen's title, unless the game already put the focus somewhere in it.
    const here = document.getElementById(at);
    const title = here?.querySelector('h1, h2');
    if (title && !here.contains(document.activeElement)) {
      if (!title.hasAttribute('tabindex')) title.setAttribute('tabindex', '-1');
      title.focus({ preventScroll: true });
    }
  }

  function ring(pal, layer, turn) {
    return Array.from({ length: PETALS }, (_, i) =>
      `<div class="curtain-petal ${layer}" style="--a:${(i * 360) / PETALS + turn}deg;--i:${i % 4}">${Art.curtainPetal(pal)}</div>`).join('');
  }

  async function bloom() {
    closing = true;
    const box = document.createElement('div');
    box.id = 'curtain';
    box.setAttribute('aria-hidden', 'true');
    // Petals reach from the middle to past the corners, whatever the shape of the screen.
    box.style.setProperty('--reach', `${Math.hypot(innerWidth, innerHeight) * 0.6}px`);
    box.innerHTML = ring(BACK, 'back', 22.5) + ring(FRONT, 'front', 0) + `<div class="curtain-heart"></div><div class="curtain-buddy">${Art.hero()}</div>`;
    document.body.append(box);
    await later(CLOSE);
    swap();
    closing = false;
    const el = document.getElementById(at);
    el.classList.add('blooming'); // the chips wait for the petals to open
    await later(HOLD);
    box.classList.add('open');
    await later(OPEN);
    box.remove();
    el.classList.remove('blooming');
  }

  function gust() {
    const box = document.createElement('div');
    box.className = 'gust';
    box.setAttribute('aria-hidden', 'true');
    box.innerHTML = Array.from({ length: 9 }, (_, i) =>
      `<span style="--top:${(i * 37) % 95}%;--w:${14 + (i % 4) * 5}px;--d:${(i * 41) % 260}ms;--r:${(i * 83) % 360}deg">${Art.curtainPetal(i % 3 ? FRONT : BACK)}</span>`).join('');
    document.body.append(box);
    setTimeout(() => box.remove(), 1300);
  }

  // Resolves when the new screen is fully in view.
  function show(id) {
    wanted = id;
    if (closing || id === at) return settled;
    if (at && !calm.matches && (id === 'game' || at === 'game')) {
      settled = bloom();
      return settled;
    }
    const first = !at;
    swap();
    if (!first && !calm.matches) {
      document.getElementById(at).classList.add('sprout');
      gust();
    }
    return settled;
  }

  return { show };
})();
