// The contact address lives in config.js, so it is written down in one place only.
if (Config.support) {
  for (const a of document.querySelectorAll('[data-support]')) { a.textContent = Config.support; a.href = `mailto:${Config.support}`; }
  for (const p of document.querySelectorAll('[data-support-only]')) p.hidden = false;
}
