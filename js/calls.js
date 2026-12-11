/* PingChat v2 — calls: WebRTC audio/video calls.
 * Signaling: Supabase Realtime Broadcast on the PRIVATE per-user topic
 * `user-<userId>` (config: { private: true }). Media: peer-to-peer
 * WebRTC, Google free STUN + free OpenRelay TURN (see
 * js/call-config.js). Without TURN, calls between two phones on mobile
 * data usually connect at the signaling level but carry no audio.
 * Call rows live in the `calls` table (status: ringing/accepted/declined/missed/ended).
 *
 * PRIVATE CHANNELS — deploy sequencing matters:
 * Call signaling (`user-<uid>`), typing (`conv-<conversationId>`,
 * js/chats.js) and presence (`presence-global`, js/app.js) all join
 * with { config: { private: true } }, so Realtime checks the RLS
 * policies on realtime.messages (SELECT = receive, INSERT = send)
 * before letting a client join. Therefore:
 *   1. The SQL policies for these exact topics must be applied
 *      BEFORE or together with deploying this client — without them
 *      every private join is refused and calls/typing/presence break.
 *      (Policies written for the old public topics `calls:<uid>`,
 *      `typing:<conversationId>` and `online` do NOT cover the new
 *      topics.)
 *   2. Deploy the updated web client and the updated Android client
 *      (both use the same topics and payloads).
 *   3. Only AFTER both updated clients are in users' hands, turn OFF
 *      "Allow public access" in the Supabase Dashboard Realtime
 *      settings. Turning it off earlier breaks old clients still on
 *      the public topics; leaving it on means the old public topics
 *      remain joinable by anyone with the publishable key.
 * js/app.js calls sb.realtime.setAuth(session token) before any of
 * these channels subscribe, and again on token refresh.
 * onOffer still verifies the calls-table row before ringing, so a
 * spoofed offer cannot ring the phone even if a policy is too loose.
 */
import { sb, PC, toast, avatarHtml, timeAgo, icon, ringtoneEnabled } from './config.js';
import { ICE_SERVERS, CALL_TIMEOUT_MS } from './call-config.js';
import { esc, formatDuration } from './ui.js';
import { getOrCreateConversation } from './chats.js';
import { setCallHistoryRefresher } from './app.js';
import { loadFriendProfiles, loadFriendships, checkBlockDirection, isBlockedEither } from './friends.js';

let me = null;
let myChannel = null;
let callsInitialized = false;
const peerChannels = new Map();
let current = null; // active or ringing call state
let callStarting = false; // double-tap guard while startCall is in flight
let ringCtx = null;
let ringOsc = null;
let ringGain = null;
let ringPulse = null;

const $ = (id) => document.getElementById(id);

export function initCalls(user) {
  me = user;
  if (callsInitialized) return;
  callsInitialized = true;
  setCallHistoryRefresher(renderCallHistory);
  // If the tab is closed while dialling, tell the other side the call
  // was cancelled instead of leaving them ringing forever.
  window.addEventListener('beforeunload', () => {
    if (current && current.status === 'calling') {
      sendSignal(current.peerId, 'call-cancel', { callId: current.callId });
      updateCall(current.callId, { status: 'missed' });
    }
  });
  if (myChannel) return;
  myChannel = sb.channel('user-' + user.id, { config: { private: true } })
    .on('broadcast', { event: 'call-offer' }, ({ payload }) => onOffer(payload))
    .on('broadcast', { event: 'call-answer' }, ({ payload }) => onAnswer(payload))
    .on('broadcast', { event: 'ice-candidate' }, ({ payload }) => onCandidate(payload))
    .on('broadcast', { event: 'call-decline' }, ({ payload }) => onDecline(payload))
    .on('broadcast', { event: 'call-end' }, ({ payload }) => onRemoteEnd(payload))
    .on('broadcast', { event: 'call-cancel' }, ({ payload }) => onCancel(payload))
    .subscribe();
}

/* ---------- signaling transport ----------
 * supabase-js v2: `await ch.subscribe()` does NOT wait for the SUBSCRIBED
 * state — it resolves immediately, so the first signals sent on a fresh
 * channel were silently lost and calls usually never connected. This waits
 * for SUBSCRIBED (with a timeout + error path) and only caches the channel
 * after a successful subscription; a failed channel is never cached. */
async function peerChannel(peerId) {
  if (peerChannels.has(peerId)) return peerChannels.get(peerId);
  const ch = sb.channel('user-' + peerId, { config: { private: true } });
  try {
    await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('Signaling channel timed out')), 10000);
      ch.subscribe((status) => {
        if (status === 'SUBSCRIBED') { clearTimeout(timer); resolve(); }
        else if (status === 'CHANNEL_ERROR' || status === 'TIMED_OUT' || status === 'CLOSED') {
          clearTimeout(timer);
          reject(new Error('Signaling channel failed: ' + status));
        }
      });
    });
  } catch (e) {
    peerChannels.delete(peerId);
    try { ch.unsubscribe(); } catch (err) {}
    throw e;
  }
  peerChannels.set(peerId, ch);
  return ch;
}
async function sendSignal(peerId, event, payload) {
  // One attempt on the (cached) channel; on failure drop the cached
  // channel and retry once on a fresh one — a mobile connection drop
  // can leave the cached channel dead, and every later candidate then
  // fails with a toast. Only toast if the retry also fails.
  const attempt = async () => {
    const ch = await peerChannel(peerId);
    const res = await ch.send({ type: 'broadcast', event, payload });
    if (res !== 'ok') throw new Error('Signal send returned ' + res);
  };
  try {
    await attempt();
  } catch (e) {
    console.warn('signal send failed, retrying on a fresh channel', event, e);
    const stale = peerChannels.get(peerId);
    peerChannels.delete(peerId);
    if (stale) { try { stale.unsubscribe(); } catch (err) {} }
    try {
      await attempt();
    } catch (e2) {
      console.warn('signal send failed', event, e2);
      toast('Could not reach the other side. Check your connection and try again.', 'error');
    }
  }
}

/* ---------- call row helpers ---------- */
async function updateCall(callId, patch) {
  try { await sb.from('calls').update(patch).eq('id', callId); } catch (e) { console.warn('updateCall failed', e); }
}

/* ---------- ringtone (WebAudio only, no audio file) ---------- */
function startRingtone() {
  if (!ringtoneEnabled()) return; // Settings > Sound > Ringtone off
  try {
    stopRingtone();
    const AC = window.AudioContext || window.webkitAudioContext;
    if (!AC) return;
    ringCtx = ringCtx || new AC();
    if (ringCtx.state === 'suspended') ringCtx.resume().catch(() => {});
    ringOsc = ringCtx.createOscillator();
    ringGain = ringCtx.createGain();
    ringOsc.type = 'sine';
    ringOsc.frequency.value = 880;
    ringGain.gain.value = 0.0001;
    ringOsc.connect(ringGain);
    ringGain.connect(ringCtx.destination);
    ringOsc.start();
    let on = false;
    ringPulse = setInterval(() => {
      if (!ringGain) return;
      on = !on;
      ringGain.gain.setTargetAtTime(on ? 0.05 : 0.0001, ringCtx.currentTime, 0.05);
    }, 450);
  } catch (e) { /* ringtone is best-effort */ }
}
function stopRingtone() {
  if (ringPulse) { clearInterval(ringPulse); ringPulse = null; }
  if (ringOsc) { try { ringOsc.stop(); } catch (e) {} ringOsc = null; }
  ringGain = null;
}

/* ---------- outgoing call ---------- */
export async function startCall(conversationId, peer, kind) {
  // `current` is only set after several awaits, so a fast double-tap
  // used to start two calls. This flag is set synchronously.
  if (callStarting) return;
  callStarting = true;
  try { await startCallInner(conversationId, peer, kind); }
  finally { callStarting = false; }
}

async function startCallInner(conversationId, peer, kind) {
  if (!me) return;
  if (current) { toast('You are already in a call.', 'error'); return; }
  if (!peer || !peer.id) { toast('Cannot call this person right now.', 'error'); return; }
  const blockDir = await checkBlockDirection(peer.id);
  if (blockDir === 'i_blocked') { toast('You blocked this user.', 'error'); return; }
  if (blockDir === 'blocked_me') { toast('You cannot call this user.', 'error'); return; }
  const callId = (crypto.randomUUID ? crypto.randomUUID() : 'call-' + Date.now() + '-' + Math.random().toString(36).slice(2));
  const { error } = await sb.from('calls').insert({
    id: callId, conversation_id: conversationId, caller_id: me.id, callee_id: peer.id, kind, status: 'ringing'
  });
  if (error) { toast('Could not start call: ' + error.message, 'error'); return; }

  let stream;
  try {
    stream = await navigator.mediaDevices.getUserMedia({ audio: true, video: kind === 'video' ? { width: { ideal: 1280 }, height: { ideal: 720 } } : false });
  } catch (e) {
    toast('Microphone/camera unavailable: ' + (e && (e.message || e.name) || 'permission denied'), 'error');
    await updateCall(callId, { status: 'ended', ended_at: new Date().toISOString() });
    return;
  }

  const pc = makePeerConnection(callId, peer.id);
  stream.getTracks().forEach((t) => pc.addTrack(t, stream));
  current = {
    callId, conversationId, peerId: peer.id, peer, kind, pc,
    localStream: stream, direction: 'outgoing', status: 'calling',
    startedAt: null, timerId: null, timeoutId: null, pendingCandidates: []
  };
  showCallOverlay('Calling…');
  $('localVideo').srcObject = stream;
  $('localVideo').hidden = kind !== 'video';

  let offer;
  try {
    offer = await pc.createOffer();
    await pc.setLocalDescription(offer);
  } catch (e) {
    toast('Could not start call: ' + (e.message || 'offer failed'), 'error');
    endCallLocal();
    return;
  }
  await sendSignal(peer.id, 'call-offer', {
    callId, conversationId, from: { id: me.id, name: PC.state.profile?.full_name || PC.state.profile?.username || 'Someone' }, kind, sdp: pc.localDescription
  });
  current.timeoutId = setTimeout(() => {
    if (current && current.callId === callId && current.status === 'calling') {
      updateCall(callId, { status: 'missed' });
      endCallLocal();
      toast('No answer — call marked as missed.', 'error');
      renderCallHistory();
    }
  }, CALL_TIMEOUT_MS);
}

/* ---------- incoming call ---------- */
async function onOffer(payload) {
  if (!payload || !payload.callId || !payload.from || !payload.from.id) return;
  if (current) {
    // Busy: auto-decline so the caller is not left ringing.
    await sendSignal(payload.from.id, 'call-decline', { callId: payload.callId });
    return;
  }
  // Claim the call slot synchronously, before any await, so two offers
  // arriving together cannot both ring (competing-offer race).
  current = {
    callId: payload.callId, conversationId: payload.conversationId,
    peerId: payload.from.id, peer: { id: payload.from.id, full_name: payload.from.name, username: '' },
    kind: payload.kind || 'audio', pc: null, localStream: null,
    direction: 'incoming', status: 'ringing', offer: payload.sdp,
    startedAt: null, timerId: null, timeoutId: null, pendingCandidates: []
  };
  const dropOffer = async (decline) => {
    if (current && current.callId === payload.callId) current = null;
    if (decline) await sendSignal(payload.from.id, 'call-decline', { callId: payload.callId });
  };
  // Even on the private channel, do not trust payload.from on its
  // own (a signed-in user may be allowed to INSERT to a friend's
  // topic): a real
  // caller first inserts a `calls` row (caller = them, callee = me,
  // status ringing). A spoofed offer has no such row and is dropped.
  try {
    const row = await sb.from('calls').select('id, caller_id, callee_id, status')
      .eq('id', payload.callId).maybeSingle();
    const c = row.data;
    if (row.error || !c || c.caller_id !== payload.from.id || c.callee_id !== me.id || c.status !== 'ringing') {
      await dropOffer(false);
      return;
    }
  } catch (e) { await dropOffer(false); return; }
  if (!current || current.callId !== payload.callId) return; // cancelled meanwhile
  // Blocked callers never get through: auto-decline silently.
  const blockDir = await checkBlockDirection(payload.from.id);
  if (blockDir !== 'none') {
    await updateCall(payload.callId, { status: 'declined' });
    await dropOffer(true);
    return;
  }
  if (!current || current.callId !== payload.callId) return;
  // Resolve the caller's profile for a proper avatar/name.
  try {
    const pr = await sb.from('profiles').select('id, username, full_name, avatar_url').eq('id', payload.from.id).maybeSingle();
    if (pr.data) current.peer = pr.data;
  } catch (e) {}
  $('incomingAvatar').innerHTML = avatarHtml(current.peer, 'lg');
  $('incomingName').textContent = current.peer.full_name || current.peer.username || 'Unknown caller';
  $('incomingKind').textContent = 'Incoming ' + (current.kind === 'video' ? 'video' : 'audio') + ' call';
  $('incomingModal').hidden = false;
  startRingtone();
  current.timeoutId = setTimeout(() => {
    if (current && current.callId === payload.callId && current.status === 'ringing') {
      stopRingtone();
      $('incomingModal').hidden = true;
      updateCall(payload.callId, { status: 'missed' });
      current = null;
      renderCallHistory();
    }
  }, CALL_TIMEOUT_MS);
}

export async function acceptCall() {
  const c = current;
  if (!c || c.status !== 'ringing') return;
  c.status = 'connecting'; // double-tap Accept must not answer twice
  clearTimeout(c.timeoutId);
  stopRingtone();
  $('incomingModal').hidden = true;

  let stream;
  try {
    stream = await navigator.mediaDevices.getUserMedia({ audio: true, video: c.kind === 'video' ? { width: { ideal: 1280 }, height: { ideal: 720 } } : false });
  } catch (e) {
    toast('Microphone/camera unavailable: ' + (e && (e.message || e.name) || 'permission denied'), 'error');
    await sendSignal(c.peerId, 'call-decline', { callId: c.callId });
    await updateCall(c.callId, { status: 'declined' });
    current = null;
    return;
  }

  if (current !== c) { // caller cancelled while permission was pending
    stream.getTracks().forEach((t) => t.stop());
    return;
  }
  const pc = makePeerConnection(c.callId, c.peerId);
  stream.getTracks().forEach((t) => pc.addTrack(t, stream));
  c.pc = pc;
  c.localStream = stream;
  try {
    await pc.setRemoteDescription(new RTCSessionDescription(c.offer));
    const answer = await pc.createAnswer();
    await pc.setLocalDescription(answer);
  } catch (e) {
    toast('Could not answer call: ' + (e.message || 'failed'), 'error');
    await sendSignal(c.peerId, 'call-decline', { callId: c.callId });
    await updateCall(c.callId, { status: 'declined' });
    endCallLocal();
    return;
  }
  c.status = 'active';
  c.startedAt = Date.now();
  await sendSignal(c.peerId, 'call-answer', { callId: c.callId, sdp: pc.localDescription });
  await updateCall(c.callId, { status: 'accepted', started_at: new Date().toISOString() });
  flushPendingCandidates(c);
  showCallOverlay('Connected');
  $('localVideo').srcObject = stream;
  $('localVideo').hidden = c.kind !== 'video';
  startTimer();
}

export async function declineCall() {
  const c = current;
  if (!c) return;
  clearTimeout(c.timeoutId);
  stopRingtone();
  $('incomingModal').hidden = true;
  await sendSignal(c.peerId, 'call-decline', { callId: c.callId });
  await updateCall(c.callId, { status: 'declined' });
  current = null;
  renderCallHistory();
}

/* ---------- signaling handlers ---------- */
async function onAnswer(payload) {
  const c = current;
  if (!c || c.callId !== payload.callId || c.status !== 'calling') return;
  clearTimeout(c.timeoutId);
  try {
    await c.pc.setRemoteDescription(new RTCSessionDescription(payload.sdp));
  } catch (e) {
    toast('Call failed: ' + (e.message || 'bad answer'), 'error');
    endCallLocal();
    return;
  }
  c.status = 'active';
  c.startedAt = Date.now();
  flushPendingCandidates(c);
  showCallOverlay('Connected');
  startTimer();
}

async function onCandidate(payload) {
  const c = current;
  if (!c || c.callId !== payload.callId || !payload.candidate) return;
  try {
    if (c.pc && c.pc.remoteDescription) {
      await c.pc.addIceCandidate(new RTCIceCandidate(payload.candidate));
    } else {
      c.pendingCandidates.push(payload.candidate);
    }
  } catch (e) { console.warn('addIceCandidate failed', e); }
}

function flushPendingCandidates(c) {
  if (!c.pc || !c.pendingCandidates.length) return;
  const queued = c.pendingCandidates.splice(0);
  queued.forEach((cand) => {
    c.pc.addIceCandidate(new RTCIceCandidate(cand)).catch((e) => console.warn('queued ICE failed', e));
  });
}

function onDecline(payload) {
  const c = current;
  if (!c || c.callId !== payload.callId) return;
  clearTimeout(c.timeoutId);
  // Record the decline so the call does not stay "ringing" in history
  // (the callee already updates the row on a manual decline; this covers
  // the busy auto-decline path too).
  updateCall(payload.callId, { status: 'declined' });
  endCallLocal();
  toast('Call declined.', 'error');
  renderCallHistory();
}

function onRemoteEnd(payload) {
  const c = current;
  if (!c || c.callId !== payload.callId) return;
  endCallLocal();
  toast('Call ended.');
  renderCallHistory();
}

function onCancel(payload) {
  const c = current;
  if (!c || c.callId !== payload.callId) return;
  clearTimeout(c.timeoutId);
  stopRingtone();
  $('incomingModal').hidden = true;
  current = null;
  toast('Call cancelled.');
}

/* ---------- peer connection ---------- */
function makePeerConnection(callId, peerId) {
  const pc = new RTCPeerConnection({ iceServers: ICE_SERVERS });
  pc.onicecandidate = (e) => {
    if (e.candidate) sendSignal(peerId, 'ice-candidate', { callId, candidate: e.candidate.toJSON() });
  };
  pc.ontrack = (e) => {
    const c = current;
    if (!c || c.callId !== callId) return; // call already ended
    // Collect incoming tracks into one persistent remote stream instead
    // of trusting e.streams[0]: tracks arrive in separate ontrack
    // events, and some browsers fire ontrack with no streams at all.
    // A stream built this way always carries every track that arrived.
    if (!c.remoteStream) c.remoteStream = new MediaStream();
    if (e.track && !c.remoteStream.getTracks().includes(e.track)) c.remoteStream.addTrack(e.track);
    const isVideo = c.kind === 'video';
    // Audio always goes through the dedicated <audio> element (see
    // index.html): it plays with no visual surface, so it keeps working
    // for audio-only calls where the video element stays hidden.
    const audio = $('remoteAudio');
    if (audio) {
      if (audio.srcObject !== c.remoteStream) audio.srcObject = c.remoteStream;
      audio.play().catch(() => {});
    }
    const remote = $('remoteVideo');
    if (isVideo) {
      // Muted on purpose: the audio comes from remoteAudio, so the
      // video must not double it — and muted autoplay is never blocked
      // by the browser's autoplay-with-sound policy.
      if (remote.srcObject !== c.remoteStream) remote.srcObject = c.remoteStream;
      remote.hidden = false;
      // Never rely on the autoplay attribute alone: it only attempts
      // playback once, and if that attempt fails (element still hidden,
      // no user activation left when media arrives) the remote video
      // stays black forever with nothing retrying it.
      remote.play().catch(() => {});
    } else {
      remote.hidden = true;
    }
    $('remoteFallback').style.display = isVideo ? 'none' : 'flex';
    $('callStatusBar').hidden = !isVideo;
    if (isVideo) {
      $('callPeerName2').textContent = c.peer.full_name || c.peer.username || '';
      $('callAvatar').innerHTML = avatarHtml(c.peer, 'lg');
    }
  };
  pc.onconnectionstatechange = () => {
    if (!current || current.callId !== callId) return;
    if (pc.connectionState === 'disconnected' && !current.disconnectedToastShown) {
      // ICE can recover from a short disconnect on its own — warn once
      // and stay on the call instead of hanging up.
      current.disconnectedToastShown = true;
      toast('Connection lost — trying to reconnect…');
    } else if (pc.connectionState === 'failed') {
      toast('Connection failed. The other side may be unreachable (a TURN server may be needed).', 'error');
      hangUp();
    }
  };
  return pc;
}

/* ---------- in-call UI ---------- */
function showCallOverlay(statusText) {
  const c = current;
  if (!c) return;
  $('callAvatar').innerHTML = avatarHtml(c.peer, 'lg');
  $('callPeerName').textContent = c.peer.full_name || c.peer.username || 'Unknown';
  $('callStatus').textContent = statusText || 'Calling…';
  $('remoteVideo').hidden = true;
  $('remoteFallback').style.display = 'flex';
  $('callStatusBar').hidden = true;
  $('muteBtn').innerHTML = icon('mic', 24);
  $('muteBtn').classList.remove('off');
  $('cameraBtn').innerHTML = icon('video', 24);
  $('cameraBtn').classList.remove('off');
  $('cameraBtn').style.display = c.kind === 'video' ? '' : 'none';
  $('endCallBtn').innerHTML = icon('phoneOff', 26);
  $('callOverlay').hidden = false;
  // Race: on the callee side, remote media can arrive (ontrack) while
  // the answer is still being sent, i.e. BEFORE this overlay is shown —
  // and the reset above would then hide the remote video again with no
  // second ontrack to bring it back. If remote media already arrived,
  // re-attach and re-play it now that the overlay is visible.
  if (c.remoteStream) {
    const ra = $('remoteAudio');
    if (ra) { ra.srcObject = c.remoteStream; ra.play().catch(() => {}); }
    if (c.kind === 'video') {
      const rv = $('remoteVideo');
      rv.srcObject = c.remoteStream;
      rv.hidden = false;
      rv.play().catch(() => {});
      $('remoteFallback').style.display = 'none';
      $('callStatusBar').hidden = false;
    }
  }
}

function startTimer() {
  const c = current;
  if (!c) return;
  const tick = () => {
    if (!current || current.callId !== c.callId || !c.startedAt) return;
    const s = formatDuration((Date.now() - c.startedAt) / 1000);
    $('callStatus').textContent = s;
    $('callTimer').textContent = s;
  };
  tick();
  c.timerId = setInterval(tick, 1000);
}

/* Mute / camera toggles (bound once in app boot via event delegation below). */
function toggleMute() {
  const c = current;
  if (!c || !c.localStream) return;
  const track = c.localStream.getAudioTracks()[0];
  if (!track) return;
  track.enabled = !track.enabled;
  $('muteBtn').innerHTML = icon(track.enabled ? 'mic' : 'micOff', 24);
  $('muteBtn').classList.toggle('off', !track.enabled);
}
function toggleCamera() {
  const c = current;
  if (!c || !c.localStream || c.kind !== 'video') return;
  const track = c.localStream.getVideoTracks()[0];
  if (!track) return;
  track.enabled = !track.enabled;
  $('cameraBtn').innerHTML = icon(track.enabled ? 'video' : 'videoOff', 24);
  $('cameraBtn').classList.toggle('off', !track.enabled);
}

/* ---------- hang up ---------- */
export async function hangUp() {
  const c = current;
  if (!c) return;
  clearTimeout(c.timeoutId);
  const wasAnswered = c.status === 'active';
  const callId = c.callId;
  const startedAt = c.startedAt;
  const peerId = c.peerId;
  // Tell the other side first, then tear down locally.
  if (wasAnswered) await sendSignal(peerId, 'call-end', { callId });
  else await sendSignal(peerId, 'call-cancel', { callId });
  const patch = { status: 'ended', ended_at: new Date().toISOString() };
  if (startedAt) patch.duration_seconds = Math.max(0, Math.round((Date.now() - startedAt) / 1000));
  await updateCall(callId, patch);
  endCallLocal();
  renderCallHistory();
}

/* Local teardown only (remote side ended/declined, or an error). */
export function endCallLocal() {
  const c = current;
  if (c) {
    clearTimeout(c.timeoutId);
    if (c.timerId) clearInterval(c.timerId);
    if (c.pc) { try { c.pc.close(); } catch (e) {} }
    if (c.localStream) c.localStream.getTracks().forEach((t) => { try { t.stop(); } catch (e) {} });
  }
  stopRingtone();
  current = null;
  $('callOverlay').hidden = true;
  $('incomingModal').hidden = true;
  const rv = $('remoteVideo');
  if (rv) rv.srcObject = null;
  const ra = $('remoteAudio');
  if (ra) ra.srcObject = null;
  const lv = $('localVideo');
  if (lv) lv.srcObject = null;
}

export function endCallIfActive() {
  if (current) endCallLocal();
}

/* ---------- "Call friends" section ----------
 * The union of accepted friends and people with an existing conversation
 * with me. Everyone here is a friend by construction, so call buttons
 * are always shown. */
export async function renderCallFriends() {
  const list = $('callFriendsList');
  if (!list || !me) return;
  let friendProfiles = [];
  // Refresh the friendship cache first: loadFriendProfiles() reads the
  // cache, which may be stale/empty, so accepted friends with no
  // conversation yet would otherwise never appear here.
  try { await loadFriendships(); } catch (e) { /* ignore */ }
  try { friendProfiles = await loadFriendProfiles(); } catch (e) { /* ignore */ }
  let partnerIds = [];
  try {
    const myParts = await sb.from('conversation_participants').select('conversation_id').eq('user_id', me.id);
    const convIds = (myParts.data || []).map((p) => p.conversation_id);
    if (convIds.length) {
      const others = await sb.from('conversation_participants').select('user_id').in('conversation_id', convIds).neq('user_id', me.id);
      partnerIds = [...new Set((others.data || []).map((p) => p.user_id))];
    }
  } catch (e) { /* ignore */ }
  const byId = new Map(friendProfiles.map((p) => [p.id, p]));
  const missing = partnerIds.filter((id) => !byId.has(id));
  if (missing.length) {
    try {
      const pr = await sb.from('profiles').select('id, username, full_name, avatar_url, is_public').in('id', missing);
      (pr.data || []).forEach((p) => byId.set(p.id, p));
    } catch (e) { /* ignore */ }
  }
  const rows = [...byId.values()]
    .filter((p) => !isBlockedEither(p.id))
    .sort((a, b) => (a.full_name || a.username || '').localeCompare(b.full_name || b.username || ''));
  if (!rows.length) {
    list.innerHTML = '<div class="empty">' + icon('users', 48) + '<h3>No friends yet</h3><p>Add friends from People to call them here.</p></div>';
    return;
  }
  list.innerHTML = rows.map((p) => {
    const online = PC.state.online.has(p.id);
    return '<div class="call-row">'
      + avatarHtml(p, 'sm')
      + '<span class="c-body"><b>' + esc(p.full_name || p.username) + '</b><span>@' + esc(p.username) + (online ? ' · Online' : '') + '</span></span>'
      + '<button class="btn btn-ghost btn-sm" data-call-audio="' + p.id + '" type="button" aria-label="Audio call">' + icon('phone', 16) + '</button>'
      + '<button class="btn btn-ghost btn-sm" data-call-video="' + p.id + '" type="button" aria-label="Video call">' + icon('video', 16) + '</button>'
      + '</div>';
  }).join('');
  list.querySelectorAll('[data-call-audio], [data-call-video]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const peerId = btn.dataset.callAudio || btn.dataset.callVideo;
      const kind = btn.dataset.callVideo ? 'video' : 'audio';
      const peer = byId.get(peerId);
      if (!peer) return;
      const convId = await getOrCreateConversation(peerId);
      if (!convId) return;
      startCall(convId, peer, kind);
    });
  });
}

/* ---------- call history ---------- */
export async function renderCallHistory() {
  const list = $('callsList');
  if (!list || !me) return;
  let rows = [];
  try {
    const r = await sb.from('calls').select('id, conversation_id, caller_id, callee_id, kind, status, created_at, started_at, ended_at, duration_seconds')
      .or('caller_id.eq.' + me.id + ',callee_id.eq.' + me.id)
      .order('created_at', { ascending: false }).limit(50);
    if (r.error) throw r.error;
    rows = r.data || [];
  } catch (e) {
    list.innerHTML = '<div class="empty">Could not load call history.</div>';
    return;
  }
  if (!rows.length) {
    list.innerHTML = '<div class="empty">' + icon('phone', 48) + '<h3>No calls yet</h3><p>Call someone from a chat or from People.</p></div>';
    return;
  }
  const otherIds = [...new Set(rows.map((r) => (r.caller_id === me.id ? r.callee_id : r.caller_id)))];
  let profilesById = new Map();
  try {
    const pr = await sb.from('profiles').select('id, username, full_name, avatar_url').in('id', otherIds);
    if (!pr.error) profilesById = new Map((pr.data || []).map((p) => [p.id, p]));
  } catch (e) {}
  const statusLabel = { ringing: 'Ringing', accepted: 'Accepted', declined: 'Declined', missed: 'Missed', ended: 'Ended' };
  // A 'ringing' row older than ~60s is stale (caller closed the tab, the
  // network dropped, or the timeout never fired) — show it as missed
  // instead of leaving it ringing forever in history.
  const STALE_RINGING_MS = 60000;
  list.innerHTML = rows.map((r) => {
    const otherId = r.caller_id === me.id ? r.callee_id : r.caller_id;
    const other = profilesById.get(otherId) || { id: otherId, username: 'user', full_name: 'PingChat user' };
    const outgoing = r.caller_id === me.id;
    const isStaleRinging = r.status === 'ringing' && (Date.now() - new Date(r.created_at).getTime() > STALE_RINGING_MS);
    const displayStatus = isStaleRinging ? 'missed' : r.status;
    const missed = displayStatus === 'missed';
    const dur = r.duration_seconds ? ' · ' + formatDuration(r.duration_seconds) : '';
    const label = (outgoing ? 'Outgoing ' : 'Incoming ') + (r.kind === 'video' ? 'video' : 'audio') + ' call — ' + (statusLabel[displayStatus] || displayStatus) + dur;
    return '<div class="call-row">'
      + '<span class="c-ic' + (missed ? ' missed' : '') + '">' + icon(missed ? 'phoneMissed' : (r.kind === 'video' ? 'video' : 'phone'), 20) + '</span>'
      + avatarHtml(other, 'sm')
      + '<span class="c-body"><b>' + esc(other.full_name || other.username) + '</b><span>' + esc(label) + ' · ' + timeAgo(r.created_at) + '</span></span>'
      + '<button class="btn btn-ghost btn-sm" data-callback="' + otherId + '" data-callkind="' + r.kind + '" type="button">Call back</button>'
      + '</div>';
  }).join('');
  list.querySelectorAll('[data-callback]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const peerId = btn.dataset.callback;
      const kind = btn.dataset.callkind === 'video' ? 'video' : 'audio';
      const convId = await getOrCreateConversation(peerId);
      if (!convId) return;
      let peer = null;
      try {
        const pr = await sb.from('profiles').select('id, username, full_name, avatar_url').eq('id', peerId).maybeSingle();
        peer = pr.data || { id: peerId, username: 'user', full_name: 'PingChat user' };
      } catch (e) { peer = { id: peerId, username: 'user', full_name: 'PingChat user' }; }
      startCall(convId, peer, kind);
    });
  });
}

/* ---------- wire static call buttons (once) ---------- */
document.getElementById('muteBtn').addEventListener('click', toggleMute);
document.getElementById('cameraBtn').addEventListener('click', toggleCamera);
document.getElementById('endCallBtn').addEventListener('click', hangUp);
document.getElementById('acceptBtn').addEventListener('click', acceptCall);
document.getElementById('declineBtn').addEventListener('click', declineCall);
