/* PingChat v2 — bootstrap, hash router, auth guard, presence, theme.
 * Single-page app: ONE index.html shell, views switched by hash route.
 * Routes: #/login #/register #/reset (signed out)
 *         #/chats #/chat/<id> #/calls #/people #/profile #/settings (signed in)
 * Root URL (#/ or empty) shows login when signed out, chats when signed in.
 * There is deliberately NO landing page.
 */
import { sb, PC, toast, avatarHtml, icon, onPresenceChange, emitPresenceChange, setRealtimeAuth } from './config.js';
import { initAuth, ensureProfile, isRecoveryUrl, checkMfaStepUp, showMfaView } from './auth.js';
import { initChats, openConversation, closeChat, refreshConversations } from './chats.js';
import { initCalls, endCallIfActive, renderCallFriends } from './calls.js';
import { initPeople, loadPeople } from './people.js';
import { initProfile, loadProfile } from './profile.js';
import { initSettings, loadSettings } from './settings.js';
import { initPush, setPushUser, getPushState, promptPush } from './push.js';

const AUTH_VIEWS = ['login', 'register', 'reset'];
const APP_VIEWS = ['chats', 'chat', 'calls', 'people', 'profile', 'settings'];

let session = null;
let presenceChannel = null;
let booted = false;
/* MFA gate: 'idle' | 'checking' (assurance level being determined —
 * routing waits, so the app never flashes before the code screen) |
 * 'mfa' (code screen shown, app not set up yet) | 'done'. */
let gateState = 'idle';
let gateUserId = null;
let gateWorkStarted = false;
let setupPromise = null;
let setupUserId = null;

function parseHash() {
  const raw = location.hash.replace(/^#\/?/, '');
  const parts = raw.split('/').filter(Boolean);
  // Ignore Supabase auth tokens in the hash (e.g. access_token=…&type=recovery).
  if (parts.length && parts[0].includes('access_token')) return { name: '', param: null };
  return { name: parts[0] || '', param: parts[1] || null };
}

function $(id) { return document.getElementById(id); }

/* ---------- theme ---------- */
function applyTheme(theme) {
  document.documentElement.setAttribute('data-theme', theme);
  try { localStorage.setItem('pingchat-theme', theme); } catch (e) {}
  const btn = $('themeBtnMobile');
  if (btn) btn.innerHTML = icon(theme === 'dark' ? 'sun' : 'moon', 20);
  const rowIcon = $('settingsThemeIcon');
  if (rowIcon) rowIcon.innerHTML = icon(theme === 'dark' ? 'sun' : 'moon', 20);
}
export function toggleTheme() {
  const next = document.documentElement.getAttribute('data-theme') === 'dark' ? 'light' : 'dark';
  applyTheme(next);
}
export function initTheme() {
  let saved = 'light';
  try { saved = localStorage.getItem('pingchat-theme') || 'light'; } catch (e) {}
  applyTheme(saved === 'dark' ? 'dark' : 'light');
  $('themeBtnMobile').addEventListener('click', toggleTheme);
}

/* ---------- view switching ---------- */
function showAuthView(name) {
  $('authRoot').hidden = false;
  $('appLayout').hidden = true;
  document.body.classList.remove('in-chat');
  AUTH_VIEWS.forEach((v) => { $('view-' + v).hidden = v !== name; });
  $('view-mfa').hidden = true;
  if (name === 'reset' && isRecoveryUrl()) {
    $('forgotWrap').hidden = true;
    $('newPassWrap').hidden = false;
  } else if (name === 'reset') {
    $('forgotWrap').hidden = false;
    $('newPassWrap').hidden = true;
  }
}

function showAppView(name, param) {
  $('authRoot').hidden = true;
  $('appLayout').hidden = false;
  APP_VIEWS.forEach((v) => { $('view-' + v).hidden = v !== name; });
  document.body.classList.toggle('in-chat', name === 'chat');
  // Tabs (sidebar + mobile tab bar).
  document.querySelectorAll('[data-nav]').forEach((el) => {
    const tab = el.dataset.nav;
    el.classList.toggle('active', tab === name || (name === 'chat' && tab === 'chats'));
  });
  if (name === 'calls') { refreshCallHistory(); renderCallFriends(); }
  if (name === 'people') loadPeople();
  if (name === 'profile') loadProfile();
  if (name === 'settings') loadSettings();
  if (name === 'chat' && param) openConversation(param);
  if (name !== 'chat') closeChat();
}

function route() {
  if (isRecoveryUrl()) { showAuthView('reset'); return; }
  // MFA step-up pending: the code screen stays up whatever the hash
  // says, and the app behind it is not set up yet.
  if (gateState === 'mfa') { showMfaView(); return; }
  // Assurance level still being checked after login: keep the current
  // auth screen instead of flashing the app.
  if (gateState === 'checking') return;
  const { name, param } = parseHash();
  if (!session) {
    showAuthView(AUTH_VIEWS.includes(name) ? name : 'login');
    if (!AUTH_VIEWS.includes(name) && name !== '') location.hash = '#/login';
    return;
  }
  if (AUTH_VIEWS.includes(name) || name === '') { location.hash = '#/chats'; return; }
  if (!APP_VIEWS.includes(name)) { location.hash = '#/chats'; return; }
  showAppView(name, param);
}

/* ---------- presence (who is online) ---------- */
/* Private channel on the shared `presence-global` topic: signed-in
 * users only (realtime.messages policies). The SQL policies must be
 * applied before/with this deploy — see the sequencing note at the
 * top of js/calls.js. Presence key/payload are unchanged. */
async function initPresence(user) {
  if (presenceChannel) { try { await presenceChannel.unsubscribe(); } catch (e) {} }
  presenceChannel = sb.channel('presence-global', { config: { private: true, presence: { key: user.id } } });
  presenceChannel.on('presence', { event: 'sync' }, () => {
    const state = presenceChannel.presenceState();
    PC.state.online = new Set(Object.keys(state));
    emitPresenceChange();
  });
  presenceChannel.subscribe(async (status) => {
    if (status === 'SUBSCRIBED') {
      try { await presenceChannel.track({ user_id: user.id, name: PC.state.profile?.full_name || '' }); } catch (e) {}
    }
  });
}

/* ---------- sidebar "me" card ---------- */
function renderMeCard() {
  const p = PC.state.profile;
  const u = PC.state.me;
  if (!p || !u) return;
  $('meAvatar').innerHTML = avatarHtml(p, 'sm');
  $('meName').textContent = p.full_name || p.username || 'Me';
  $('meSub').textContent = '@' + p.username;
  $('topAvatar').innerHTML = avatarHtml(p, 'sm');
}

/* Ask once, on the first login after this ships, whether the user wants
 * push notifications. The flag is set before asking, whether they allow
 * or dismiss, so it never nags. Runs in the background; never blocks
 * setupUser or the rest of boot. */
async function maybePromptPushOnce() {
  try {
    if (localStorage.getItem('pingchat-push-prompted')) return;
    const st = await getPushState();
    if (!st || !st.supported) return;
    if (st.permission !== 'default' || st.optedIn) return;
    try { localStorage.setItem('pingchat-push-prompted', '1'); } catch (e) {}
    await promptPush();
  } catch (e) {
    console.warn('push prompt once failed', e);
  }
}

/* ---------- service worker (PWA: offline shell + installable app) ---------- */
function registerServiceWorker() {
  // A failure here must never break the app — log and carry on.
  try {
    if ('serviceWorker' in navigator) {
      navigator.serviceWorker.register('sw.js').catch((e) => {
        console.warn('Service worker registration failed', e);
      });
    }
  } catch (e) {
    console.warn('Service worker not available', e);
  }
}

/* ---------- boot ---------- */
async function setupUser(user) {
  PC.state.me = user;
  PC.state.profile = await ensureProfile(user);
  // Link this device's push subscription to the signed-in user (OneSignal).
  setPushUser(user.id, PC.state.profile && PC.state.profile.username);
  // Ask once about push notifications; never nags (see maybePromptPushOnce).
  maybePromptPushOnce();
  renderMeCard();
  initPresence(user);
  initCalls(user);
  initChats(user);
  initPeople(user); // also inits the friend system (js/friends.js)
  initProfile(user);
  initSettings(user);
  refreshConversations();
}

/* Run setupUser at most once per signed-in user (boot session restore
 * and the SIGNED_IN event can both fire for the same login). A failed
 * setup clears the cache so a later SIGNED_IN can retry. */
function setupUserOnce(user) {
  if (setupPromise && setupUserId === user.id) return setupPromise;
  setupUserId = user.id;
  setupPromise = setupUser(user).catch((e) => {
    setupPromise = null;
    setupUserId = null;
    throw e;
  });
  return setupPromise;
}

function markGateChecking(userId) {
  if (gateUserId !== userId) {
    gateUserId = userId;
    gateState = 'checking';
    gateWorkStarted = false;
  }
}

/* Single entry point for a signed-in session (boot restore + login):
 * realtime auth first, then the MFA step-up gate, then setupUser.
 * Password-recovery links skip the gate so an MFA user who forgot
 * their password is not locked out of resetting it. */
async function handleSession(sess) {
  session = sess;
  markGateChecking(sess.user.id);
  if (gateWorkStarted) return;
  gateWorkStarted = true;
  try {
    // Private Realtime channels authorize against this token; it must
    // be set before setupUser subscribes to any of them.
    await setRealtimeAuth(sess.access_token);
    if (!isRecoveryUrl()) {
      const pending = await checkMfaStepUp(async () => {
        gateState = 'done';
        // Verifying minted a fresh aal2 session: point Realtime at
        // its token before subscribing to the private channels.
        try {
          const r = await sb.auth.getSession();
          if (r.data && r.data.session) {
            session = r.data.session;
            await setRealtimeAuth(session.access_token);
          }
        } catch (e) { console.warn('getSession after MFA failed', e); }
        try { await setupUserOnce(sess.user); } catch (e) { console.warn('setupUser failed', e); }
        if (parseHash().name === '' || AUTH_VIEWS.includes(parseHash().name)) location.hash = '#/chats';
        route();
      });
      if (pending) { gateState = 'mfa'; return; }
    }
    gateState = 'done';
    await setupUserOnce(sess.user);
  } catch (e) {
    gateState = 'idle';
    gateUserId = null;
    gateWorkStarted = false;
    throw e;
  }
}

async function boot() {
  if (booted) return;
  booted = true;
  initTheme();
  registerServiceWorker();
  initPush(); // OneSignal web push (best-effort; never blocks boot)

  // Static icons in the shell.
  $('searchIcon').innerHTML = icon('search', 18);
  $('peopleSearchIcon').innerHTML = icon('search', 18);
  $('backBtn').innerHTML = icon('back', 22);
  $('audioCallBtn').innerHTML = icon('phone', 20);
  $('videoCallBtn').innerHTML = icon('video', 20);
  $('sendBtn').innerHTML = icon('send', 20);
  $('micBtn').innerHTML = icon('mic', 20);
  document.querySelectorAll('[data-tab-icon]').forEach((el) => {
    const map = { chats: 'chat', calls: 'phone', people: 'users', profile: 'user' };
    el.innerHTML = icon(map[el.dataset.tabIcon] || 'chat', 22);
  });

  // Navigation (sidebar tabs, mobile tab bar, me card).
  document.querySelectorAll('[data-nav]').forEach((el) => {
    el.addEventListener('click', () => { location.hash = '#/' + el.dataset.nav; });
  });
  $('meCard').addEventListener('click', () => { location.hash = '#/profile'; });
  $('topAvatar').addEventListener('click', () => { location.hash = '#/profile'; });
  $('backBtn').addEventListener('click', () => { location.hash = '#/chats'; });

  initAuth();

  // Re-render conversation list + people when presence changes.
  onPresenceChange(() => { refreshConversations(); });

  let s = null;
  try {
    const res = await sb.auth.getSession();
    s = res.data && res.data.session ? res.data.session : null;
  } catch (e) {
    console.warn('getSession failed', e);
    toast('Could not reach the server. Check your connection.', 'error');
  }
  if (s) {
    try { await handleSession(s); } catch (e) { console.warn('handleSession failed', e); }
  }

  sb.auth.onAuthStateChange((event, sess) => {
    if ((event === 'TOKEN_REFRESHED' || event === 'MFA_CHALLENGE_VERIFIED' || event === 'USER_UPDATED') && sess) {
      // Keep private-channel authorization on the fresh token, or
      // joins start failing when the old one expires.
      session = sess;
      setRealtimeAuth(sess.access_token);
    }
    if (event === 'SIGNED_IN' && sess) {
      session = sess;
      // Mark the gate synchronously so route() cannot flash the app,
      // then do the work after this callback returns: calling Supabase
      // auth APIs (the MFA check) from inside onAuthStateChange can
      // deadlock on the auth lock.
      markGateChecking(sess.user.id);
      setTimeout(async () => {
        try { await handleSession(sess); } catch (e) { console.warn('handleSession failed', e); }
        if (gateState === 'mfa') { showMfaView(); return; }
        if (parseHash().name === '' || AUTH_VIEWS.includes(parseHash().name)) location.hash = '#/chats';
        route();
      }, 0);
    }
    if (event === 'SIGNED_OUT') {
      const wasSignedIn = !!PC.state.me;
      session = null;
      gateState = 'idle';
      gateUserId = null;
      gateWorkStarted = false;
      PC.state.me = null;
      PC.state.profile = null;
      endCallIfActive();
      location.hash = '#/login';
      // Same reason as logout(): drop every channel/cache bound to the
      // old user instead of letting the next login inherit them. Only
      // when this tab actually had a user, so a signed-out boot cannot
      // reload-loop.
      if (wasSignedIn) { location.reload(); return; }
      route();
    }
  });

  window.addEventListener('hashchange', route);
  route();
}

// Calls history is rendered by calls.js; app.js calls it lazily to avoid a
// circular import (calls.js imports nothing from app.js).
let refreshCallHistory = () => {};
export function setCallHistoryRefresher(fn) { refreshCallHistory = fn; }

boot().catch((e) => {
  console.error(e);
  // Never leave a blank page: fall back to the login view with an error.
  try {
    document.getElementById('authRoot').hidden = false;
    document.getElementById('view-login').hidden = false;
    toast('Something went wrong while starting PingChat. Please reload.', 'error');
  } catch (e2) { /* ignore */ }
});
