/* Apply the saved theme before first paint (avoids a flash of the
 * wrong theme). Kept in its own file, not inline in index.html, so the
 * Content-Security-Policy can forbid inline scripts. */
try {
  var t = localStorage.getItem('pingchat-theme');
  if (t === 'dark' || t === 'light') document.documentElement.setAttribute('data-theme', t);
} catch (e) { /* default light theme */ }
