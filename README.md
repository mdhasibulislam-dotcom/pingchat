# PingChat v2

A fresh rebuild of PingChat — fast, private real-time messaging with **audio and video calls** as the main feature.

Same features as the original PingChat, rebuilt from scratch as a single-page app with a different design (light theme, emerald primary) and a different architecture (ES modules + hash routing, no build step).

## Features

- **Auth** — email + password login / register, **Continue with Google**, unique usernames (3–20 chars, live availability check), forgot / reset password, email confirmation flow. Logging out reloads the app so no state from the previous user leaks into the next login on a shared phone. **Two-step verification (MFA) step-up:** if the account has a verified authenticator (TOTP) factor, login / session restore shows a 6-digit code screen before entering the app (with a sign-out option); accounts without a factor are unaffected. **Enrolment is not offered on web yet** — there is no MFA setup UI in Settings; factors are added from the Android app.
- **Chats** — conversation list with unread badges and last-message preview, realtime messages, typing indicator, read ticks (sent / delivered / seen). History loads the **newest 200 messages** first, with a **Load older messages** button for earlier pages. Message bubbles shrink to fit their text. **Long-press** a message (or right-click) for its menu: React (emoji picker), Reply (with a quoted preview above the composer and a tappable quote that jumps to the original), Copy, Delete for me and Delete for everyone (own messages). Reactions show as small chips under the bubble and update live for both sides. If sending fails, your typed text is restored so you can retry — it is not lost.
- **Voice messages (view-once)** — tap the mic button in the composer to record (up to 2 minutes), preview it, then send. The voice uploads to Supabase Storage (bucket `voice-messages`, 5 MB, audio only) and arrives as a playable bubble with a progress bar. No public file URL is stored; playback uses a short-lived **signed URL**. When the **recipient** listens all the way to the end (seeking to the end is blocked), the message row is deleted from the database — pausing or stopping early does not count, and playing your own sent voice never deletes it. **Honest limit:** permanently removing the audio *file* from Storage needs the backend change (private bucket + server-side delete, see “Backend hardening still required” below); until that SQL is applied the app reports it if the file could not be removed, instead of claiming it is gone.
- **Audio & video calls** — WebRTC peer-to-peer calls with Supabase Realtime Broadcast signaling (Google STUN + shared OpenRelay TURN, see `js/call-config.js`). Incoming-call modal with ringtone, mute / camera toggles, live timer, call history with call-back buttons, 30-second no-answer → missed. Calls to or from a blocked user are refused (incoming calls from someone you blocked auto-decline).
- **Friends** — everyone is listed in People, but nobody can message or call anyone until a friend request is sent and accepted. People rows and the profile preview show state-aware actions: Add Friend, Request sent + Cancel, Accept + Decline, or (for friends) Message + audio/video call buttons. A Requests tab lists incoming requests (Accept / Decline + View profile) and outgoing requests (Cancel), with a badge count of incoming requests.
- **Profile** — redesigned hero: large avatar with a photo-upload button, full name, @username, bio, member-since date, friends + chats stats, and an Edit button that toggles the edit form. Real photo upload to Supabase Storage (bucket `avatars`, free) — no photo-URL field. A prominent Settings button sits at the bottom.
- **Settings** (`#/settings`) — Appearance (light/dark theme, also in the top bar), Privacy (profile visibility Public / Private), Sound (incoming-call ringtone on/off), Security (change password), and Log out. **Log out lives only here** — there is no logout button anywhere else.
- **Privacy** — public profiles show full info (bio, member-since, friend status) to everyone. Private profiles show full info only to friends, or while a friend request is pending either way — so a request recipient can inspect the sender before accepting. Otherwise only avatar, name and username are shown, with a "This profile is private" note. The directory list itself always shows avatar + name + username so people can be identified.
- **Profile preview** — tap any avatar or name to open it. Order: big avatar, full name, @username, Online/Offline status, then Message / Audio call / Video call (friends only), then the profile info (bio, member since, friend status), then Clear chat (clears the whole chat for you, after a confirm), Block / Unblock, and Report (reason + optional details). Blocked people show "Blocked" with an Unblock button instead of Message/Call buttons, and no contact is possible either way while a block exists.
- **Calls** — two sections: "Call friends" (accepted friends plus people you already have a conversation with, each with audio + video call buttons) and "Recent calls" (call history with call-back buttons).
- **Presence** — online dots via Supabase Presence.
- **Push notifications** — OneSignal web push (free tier): new messages and incoming calls notify the other phone even when the app is closed, with Reply / Open chat buttons. The OneSignal worker is merged into `sw.js`; only the public App ID is in the client (`js/push.js`), the API key lives in the database (see Setup).
- **PWA** — installable to the home screen (`manifest.webmanifest` + `sw.js` offline app shell; Supabase API calls are never cached).

## Tech

- No build step. One `index.html` shell, ES modules, hash routing (`#/login`, `#/chats`, `#/chat/<id>`, `#/calls`, `#/people`, `#/profile`, `#/settings`).
- **Supabase Auth** (free) — email/password + Google OAuth.
- **Supabase Postgres + Realtime** (free) — messages, conversations, calls, friendships, presence, broadcast signaling.
- **Supabase Storage** (free) — profile photos in the public `avatars` bucket (2 MB limit, images only); voice messages in the `voice-messages` bucket (5 MB, audio only), played via signed URLs.
- **WebRTC** — peer-to-peer media, Google free public STUN servers plus the shared OpenRelay TURN relay (enabled in `js/call-config.js`; it is a public shared service, so relay metadata is visible to its operator and it can be slow at peak times — replace with your own TURN credentials for production).
- **OneSignal** (free) — web push. **CDN code is pinned** where possible (`@supabase/supabase-js@2.120.0`); a Content-Security-Policy in `index.html` limits script origins. SRI hashes are not used: a static `+esm` import cannot carry an integrity attribute, and OneSignal's `v16` SDK file changes under the same URL, so a hash would break push on their updates.
- Works from GitHub Pages over plain HTTP(S).

## Project structure

```
index.html            SPA shell (all views)
css/app.css           Design system (light/dark via CSS variables)
js/config.js          Supabase client + helpers (toast, avatar, icons, time)
js/call-config.js     STUN + shared OpenRelay TURN
js/app.js             Bootstrap + hash router + auth guard + presence
js/auth.js            Login / register / forgot / reset / logout / MFA step-up
js/chats.js           Conversations, messages, typing, read ticks, reactions, replies, deletes, view-once voice
js/calls.js           WebRTC call engine + call UI + call history
js/people.js          People directory + friend requests (tabs, actions)
js/friends.js         Friend system: requests, state, privacy, profile preview, blocks, reports
js/profile.js         Own profile editor + photo upload
js/settings.js        Settings view (appearance, privacy, sound, password, logout)
js/ui.js              Small shared helpers (escape, debounce, duration)
js/push.js            OneSignal web push (init, login/logout, opt-in)
js/install.js         PWA install prompt
js/theme-init.js      Applies saved theme before first paint (CSP-safe)
database/schema.sql   Main idempotent SQL schema (run first)
database/fix-voice-reactions.sql       Voice bucket + reaction-update fix
database/fix-reactions-constraint.sql  Reaction primary-key fix
database/notify-push.sql               OneSignal push triggers (run last)
assets/icons/         Logo + favicon (emerald)
```

## Setup

### 1. Run the SQL (required, in this order)

In the Supabase Dashboard, open **SQL Editor → New query** and run each
file below, **in order**. All of them are idempotent (safe to re-run on
the same project; existing users, conversations and messages are kept):

1. `database/schema.sql` — tables (`profiles`, `conversations`,
   `conversation_participants`, `messages`, `calls`, `friendships`,
   `message_reactions`, `blocks`, `reports`), RLS policies, RPCs
   (`get_or_create_conversation`, `is_username_available`,
   `send_friend_request`, `respond_friend_request`, `friendship_status`,
   `delete_message_for_me`, `delete_message_for_everyone`,
   `clear_chat_for_me`, `consume_voice_message`), triggers, the public
   `avatars` bucket (2 MB, images only) and the `voice-messages` bucket
   (5 MB, audio only), and Realtime for `messages`, `calls`,
   `conversation_participants`, `friendships` and `message_reactions`.
   Re-running it after the friend-system update also auto-creates
   accepted friendships for pairs that already share a conversation.
2. `database/fix-voice-reactions.sql` — voice bucket policies, reaction
   UPDATE policy, removes leftover v1 message validation.
3. `database/fix-reactions-constraint.sql` — adds the
   `message_reactions` primary key if the live table is missing it.
4. `database/notify-push.sql` — **only if you want push notifications.**
   Fresh install order matters: run this file **once first** (it creates
   the `onesignal_config` table; push stays inactive while no key is
   saved), then save your OneSignal App API key with
   `INSERT INTO public.onesignal_config(api_key) VALUES ('os_v2_app_...');`
   in the SQL Editor. Never commit the real key to git. Also set your
   own OneSignal App ID in `js/push.js` and check `SITE_PATH` /
   `WORKER_SCOPE` there if your Pages path is not `/pingchat/`.

The app is already pointed at the existing project in `js/config.js`, so
existing users keep working. Only the publishable (anon) key is used —
never put a service_role / secret key in this project. A fork must
change the Supabase URL/key in `js/config.js`, the Google redirect URL
in `js/auth.js`, and the OneSignal App ID in `js/push.js`.

### 2. Auth URLs (required for email links)

In Supabase Dashboard → **Authentication → URL Configuration**, set:

- **Site URL:** `https://<your-username>.github.io/pingchat/` (your Pages URL)
- **Redirect URLs:** add the same Pages URL (and `http://localhost:8000/` for local testing)

Otherwise confirmation / password-reset emails link back to the wrong place.

For **Google login**, also enable the Google provider in
**Authentication → Providers** (with your Google OAuth client ID/secret)
and add the same Pages URL to the redirect list.

### 3. TURN (already enabled — shared relay)

`js/call-config.js` already includes Google STUN **and** the shared
OpenRelay TURN relay (public shared credentials, best-effort), so calls
can connect across strict NATs / mobile data. Because it is shared, the
relay operator can see connection metadata (not call content, which stays
end-to-end encrypted by WebRTC) and it may be slow at peak times. For a
production deployment, replace it with your own TURN server (Metered.ca
free tier, Twilio, Cloudflare Calls, or self-hosted coturn) and never
commit real TURN credentials to a public repo without rotating them if
they leak.

### 4. Deploy to GitHub Pages

Upload the whole project folder contents to the repository (repo root),
then **Settings → Pages → Build and deployment → Deploy from a branch →
branch `main`, folder `/ (root)`**. The live site is then
`https://<your-username>.github.io/pingchat/`.

Root URL opens the login page when signed out (there is no landing page) and
the chat list when signed in.

### 5. Local test

```bash
cd pingchat
python3 -m http.server 8000
# open http://localhost:8000/
```

## Notes

- Calls need microphone / camera permission and work best on HTTPS (or
  localhost). Browsers block `getUserMedia` on plain `http://` sites other
  than localhost.
- The ringtone is generated with WebAudio — no audio file needed.
- If a call cannot connect at all, the app shows a clear error toast instead
  of getting stuck.
- Bump the `CACHE` version in `sw.js` on every release, or installed PWAs
  keep serving the old app shell.

## Backend hardening still required (SQL, not in this repo state)

The client now behaves correctly, but these locks only exist when the
matching backend SQL/settings are applied — hiding a button is not
security, anyone can call the Supabase API directly:

- Friendships / conversation participants / calls must be RPC-only
  (no direct INSERT/UPDATE), with friend + block checks in SQL.
- `onesignal_send_push` must not be callable by API users
  (`REVOKE EXECUTE ... FROM PUBLIC, anon, authenticated`).
- Private profiles need a view/RPC + column grants so `bio` /
  `created_at` are not readable by non-friends through the API.
- Realtime signaling/typing/presence now use **private channels**
  (`user-<uid>` for calls, `conv-<conversationId>` for typing,
  `presence-global` for presence; payloads unchanged). This only
  works with the matching backend, in this order:
  1. **Apply the SQL first (or together with the deploy):** RLS
     policies on `realtime.messages` for those exact topics
     (SELECT = receive, INSERT = send). Without them every private
     join is refused and calls/typing/presence break. Policies for
     the old public topics (`calls:<uid>`, `typing:<conversationId>`,
     `online`) do not cover the new topics.
  2. **Deploy both updated clients** (this web app and the Android
     app, which uses the same topics/payloads).
  3. **Only after both updated clients are in users' hands**, turn
     OFF "Allow public access" in the Supabase Dashboard Realtime
     settings. Turning it off earlier breaks old clients still on
     the public topics; leaving it on leaves those old topics
     joinable by anyone with the publishable key.
  The same sequencing is documented at the top of `js/calls.js`.
  The `postgres_changes` channels (`messages-feed`, `reactions-feed`,
  `friendships-feed`, `room:<id>`) are unchanged.
- View-once voice needs a private `voice-messages` bucket with a
  participant SELECT policy and server-side file deletion on consume.
- Length limits (message ≤ 2000 chars etc.), an unfriend action, and
  cleanup of replaced avatar files are not implemented yet.
