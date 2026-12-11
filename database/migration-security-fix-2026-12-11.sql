-- ============================================================
-- *** NOT YET APPLIED — STAGING ONLY (prepared 2026-12-11) ***
-- PingChat web — backend security fix migration (unprefixed schema)
-- Target (when Hasibul approves): Supabase project "hasibulialam's Project"
--   (tjsalnhtuqqigyhvgpnb), SQL Editor. The web and Android apps share this
--   ONE project but use DISJOINT table sets (web: profiles/friendships/…;
--   Android: pingchat_*), so BOTH this file and
--   pingchat-android-migration-fix.sql must run — neither alone covers it.
--   Storage buckets (avatars/covers/stories/chat-photos/voice-messages)
--   and realtime topics ARE shared; policy names here are distinct from
--   the Android file's and permissive policies OR together by design.
--
-- RUN ORDER: after ALL existing pingchat/database/*.sql
--   (schema.sql, notify-push.sql, fix-voice-reactions.sql,
--   fix-reactions-constraint.sql) and pingchat-android/database/
--   fix-photo-viewonce.sql (it widens messages.kind + consume_voice_message
--   for the web tables). This file is LAST for the web schema. Never re-run
--   schema.sql / fix-voice-reactions.sql after it: they recreate
--   profiles_select USING(true), voice_public_read (public bucket read),
--   and loose friendships/participants/calls policies.
--   Companion Android file: same session, either order.
-- IDEMPOTENT: safe to re-run.
--
-- CLIENT WARNING: §3 (profiles bio column) and §5 (private voice bucket)
--   need web client changes to keep working fully — see notes inline and
--   the report. Everything else is compatible with the current client
--   (friend requests/conversations already go through RPCs; markRead
--   direct update still allowed, guarded).
--
-- FIXES: (1) friendships RPC-only (send_friend_request kept working,
--   + block check added; only recipient accepts) (2) participants: no
--   direct INSERT, update guard, mark-read RPC (3) onesignal_send_push +
--   notify_*_push: EXECUTE revoked from PUBLIC/anon/authenticated
--   (4) profiles: bio closed to non-friends via column grant + RPC
--   (5) calls: friend+block INSERT check, caller/callee frozen on UPDATE
--   (6) storage: voice-messages/chat-photos/stories private + participant
--   read, recipient delete; avatars/covers public read, own-folder write
--   (7) SECURITY DEFINER execute/search_path hardening (8) message body
--   length, username format, server-set created_at/deleted_by
--   (9) realtime.messages policies for calls:/typing:/room:/online/feeds
--   (10) MFA AAL: OPTIONAL commented section only — not enabled.
-- ROLLBACK: commented section at the end.
-- ============================================================

BEGIN;

-- ------------------------------------------------------------
-- §0. Helpers (is_conversation_participant exists in schema.sql;
--     is_blocked / shares_conversation / is_friend_or_self are NEW,
--     mirroring the Android pingchat_* helpers, for web tables).
-- ------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.is_blocked(p_blocker_id uuid, p_blocked_id uuid)
RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public
AS $$
  SELECT EXISTS (SELECT 1 FROM public.blocks
                 WHERE blocker_id = p_blocker_id AND blocked_id = p_blocked_id);
$$;

CREATE OR REPLACE FUNCTION public.shares_conversation_with(p_user_id uuid)
RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public
AS $$
  SELECT EXISTS (
    SELECT 1 FROM public.conversation_participants p1
    JOIN public.conversation_participants p2
      ON p2.conversation_id = p1.conversation_id
    WHERE p1.user_id = auth.uid() AND p2.user_id = p_user_id);
$$;

CREATE OR REPLACE FUNCTION public.is_friend_or_self(p_user_id uuid)
RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public
AS $$
  SELECT auth.uid() = p_user_id
    OR EXISTS (SELECT 1 FROM public.friendships
               WHERE status = 'accepted'
                 AND ((requester_id = auth.uid() AND addressee_id = p_user_id)
                   OR (requester_id = p_user_id AND addressee_id = auth.uid())));
$$;

-- ------------------------------------------------------------
-- §1. Friendships — RPC-only. Current client already uses
--     send_friend_request / respond_friend_request RPCs (js/friends.js);
--     cancel uses direct DELETE of a pending row (kept). Direct
--     INSERT/UPDATE revoked: no more inserting status='accepted' for a
--     victim, no self-accepting. send_friend_request recreated with the
--     missing block check (same signature/behaviour otherwise).
--     Names: schema.sql §7.
-- ------------------------------------------------------------
REVOKE INSERT, UPDATE ON public.friendships FROM authenticated;
DROP POLICY IF EXISTS "friendships_insert_requester" ON public.friendships;
DROP POLICY IF EXISTS "friendships_update_addressee" ON public.friendships;

CREATE OR REPLACE FUNCTION public.send_friend_request(p_user_id uuid)
RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path = public
AS $$
DECLARE v_me uuid := auth.uid();
BEGIN
  IF v_me IS NULL THEN RAISE EXCEPTION 'not authenticated'; END IF;
  IF p_user_id = v_me THEN RAISE EXCEPTION 'cannot send a friend request to yourself'; END IF;
  IF EXISTS (SELECT 1 FROM blocks
             WHERE (blocker_id = v_me AND blocked_id = p_user_id)
                OR (blocker_id = p_user_id AND blocked_id = v_me)) THEN
    RAISE EXCEPTION 'You cannot send a friend request to this person.';
  END IF;
  DELETE FROM friendships
  WHERE status = 'declined'
    AND ((requester_id = v_me AND addressee_id = p_user_id)
      OR (requester_id = p_user_id AND addressee_id = v_me));
  IF EXISTS (SELECT 1 FROM friendships
             WHERE (requester_id = v_me AND addressee_id = p_user_id)
                OR (requester_id = p_user_id AND addressee_id = v_me)) THEN
    RAISE EXCEPTION 'a friend request already exists for this person';
  END IF;
  INSERT INTO friendships (requester_id, addressee_id, status)
  VALUES (v_me, p_user_id, 'pending');
END;
$$;
-- respond_friend_request unchanged: only addressee, only pending row.

-- ------------------------------------------------------------
-- §2. Conversation participants — membership only via
--     get_or_create_conversation (SECURITY DEFINER, friend+block checked).
--     Direct INSERT revoked (no adding yourself to a leaked conversation
--     UUID); direct conversation INSERT revoked too. Update-self kept
--     (js/chats.js markRead) with a guard freezing membership columns.
--     Names: schema.sql §2.
-- ------------------------------------------------------------
REVOKE INSERT ON public.conversation_participants FROM authenticated;
REVOKE INSERT ON public.conversations FROM authenticated;
DROP POLICY IF EXISTS "participants_insert_self" ON public.conversation_participants;
DROP POLICY IF EXISTS "conversations_insert_auth" ON public.conversations;

CREATE OR REPLACE FUNCTION public.guard_participant_update()
RETURNS trigger LANGUAGE plpgsql SET search_path = public
AS $$
BEGIN
  IF current_user = 'authenticated' AND (
       NEW.conversation_id IS DISTINCT FROM OLD.conversation_id
    OR NEW.user_id         IS DISTINCT FROM OLD.user_id
  ) THEN
    RAISE EXCEPTION 'participant membership cannot be changed directly';
  END IF;
  RETURN NEW;
END;
$$;
DROP TRIGGER IF EXISTS guard_participant_update ON public.conversation_participants;
CREATE TRIGGER guard_participant_update
  BEFORE UPDATE ON public.conversation_participants
  FOR EACH ROW EXECUTE FUNCTION public.guard_participant_update();

CREATE OR REPLACE FUNCTION public.mark_conversation_read(p_conversation_id uuid)
RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path = public
AS $$
BEGIN
  IF auth.uid() IS NULL THEN RAISE EXCEPTION 'not authenticated'; END IF;
  UPDATE public.conversation_participants
     SET last_read_at = now()
   WHERE conversation_id = p_conversation_id AND user_id = auth.uid();
  IF NOT FOUND THEN RAISE EXCEPTION 'not a participant of this conversation'; END IF;
END;
$$;

-- ------------------------------------------------------------
-- §3. Profiles — "private profile" enforced in DB, not just UI.
--     profiles columns (schema.sql §1): id, username, full_name, bio,
--     avatar_url, is_public, created_at, updated_at. Directory fields
--     stay readable by any signed-in user; bio is the private detail:
--     column grant removes it from direct reads, RPC returns it only
--     for public / self / accepted-friend / pending-request profiles
--     (matching the app's stated rule in schema.sql §7).
--     CLIENT CHANGE NEEDED before/with this section: stop selecting
--     bio (and '*') from profiles directly (js/people.js, js/friends.js,
--     js/chats.js, js/calls.js select bio; js/auth.js select('*') own
--     row; js/auth.js/js/profile.js/js/settings.js update(...).select()
--     RETURNING * ) — use get_profiles_public() / my_profile() instead,
--     or those queries fail with permission denied.
-- ------------------------------------------------------------
REVOKE SELECT ON public.profiles FROM authenticated;
REVOKE SELECT ON public.profiles FROM anon;
GRANT SELECT (id, username, full_name, avatar_url, is_public,
              created_at, updated_at)
  ON public.profiles TO authenticated;
-- profiles_select USING(true) now only exposes the granted columns.

CREATE OR REPLACE FUNCTION public.get_profiles_public(p_ids uuid[] DEFAULT NULL)
RETURNS TABLE (
  id uuid, username text, full_name text, bio text, avatar_url text,
  is_public boolean, created_at timestamptz, updated_at timestamptz
)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public
AS $$
  SELECT p.id, p.username, COALESCE(p.full_name, ''),
         CASE WHEN p.is_public OR p.id = auth.uid()
                   OR EXISTS (SELECT 1 FROM public.friendships f
                              WHERE f.status IN ('accepted', 'pending')
                                AND ((f.requester_id = auth.uid() AND f.addressee_id = p.id)
                                  OR (f.requester_id = p.id AND f.addressee_id = auth.uid())))
              THEN p.bio ELSE NULL END,
         p.avatar_url, p.is_public, p.created_at, p.updated_at
  FROM public.profiles p
  WHERE auth.uid() IS NOT NULL
    AND (p_ids IS NULL OR p.id = ANY(p_ids));
$$;

CREATE OR REPLACE FUNCTION public.my_profile()
RETURNS public.profiles
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public
AS $$ SELECT * FROM public.profiles WHERE id = auth.uid(); $$;

-- ------------------------------------------------------------
-- §4. Calls — INSERT: caller self, accepted friend, no block either
--     way, starts 'ringing', and if conversation_id is set both parties
--     are participants of it. (Insert triggers notify_call_push, so this
--     also stops push spam.) UPDATE guard freezes parties/kind.
--     Client updates only status/started_at/ended_at (js/calls.js).
--     Names: schema.sql §2 calls policies.
-- ------------------------------------------------------------
DROP POLICY IF EXISTS "calls_insert_caller" ON public.calls;
CREATE POLICY "calls_insert_caller" ON public.calls
  FOR INSERT TO authenticated WITH CHECK (
    caller_id = auth.uid()
    AND callee_id <> auth.uid()
    AND status = 'ringing'
    AND public.is_friend_or_self(callee_id)
    AND NOT public.is_blocked(callee_id, auth.uid())
    AND NOT public.is_blocked(auth.uid(), callee_id)
    AND (conversation_id IS NULL
         OR (public.is_conversation_participant(conversation_id)
             AND EXISTS (SELECT 1 FROM public.conversation_participants cp
                         WHERE cp.conversation_id = calls.conversation_id
                           AND cp.user_id = callee_id)))
  );

CREATE OR REPLACE FUNCTION public.guard_call_update()
RETURNS trigger LANGUAGE plpgsql SET search_path = public
AS $$
BEGIN
  IF current_user = 'authenticated' AND (
       NEW.id              IS DISTINCT FROM OLD.id
    OR NEW.conversation_id IS DISTINCT FROM OLD.conversation_id
    OR NEW.caller_id       IS DISTINCT FROM OLD.caller_id
    OR NEW.callee_id       IS DISTINCT FROM OLD.callee_id
    OR NEW.kind            IS DISTINCT FROM OLD.kind
    OR NEW.created_at      IS DISTINCT FROM OLD.created_at
  ) THEN
    RAISE EXCEPTION 'call parties/kind cannot be changed directly';
  END IF;
  RETURN NEW;
END;
$$;
DROP TRIGGER IF EXISTS guard_call_update ON public.calls;
CREATE TRIGGER guard_call_update
  BEFORE UPDATE ON public.calls
  FOR EACH ROW EXECUTE FUNCTION public.guard_call_update();

-- ------------------------------------------------------------
-- §5. Storage — voice-messages was PUBLIC (schema.sql §10,
--     fix-voice-reactions.sql): anyone with the URL could play it
--     forever. Now private; read = owner or conversation participant
--     (signed URL flow), delete = owner or participant (recipient
--     consume cleanup). Same shape for chat-photos/stories (Android
--     buckets, web policies as second OR-path). avatars/covers stay
--     public-read, own-folder write.
--     CLIENT CHANGE NEEDED: js/chats.js uses getPublicUrl for voice —
--     switch to createSignedUrl(media_path) at play time, and stop
--     trusting stored media_url. Until then voice playback breaks
--     (bucket already private live, so it may already be broken).
--     consume_voice_message recreated: recipient-only, participant,
--     kind voice/photo (fix-photo-viewonce), deletes message row AND
--     the storage object server-side, returns true/false as before.
--     NOTE: deleting storage.objects via SQL removes access; the
--     underlying S3 object may remain as an orphan (same pattern as
--     existing cleanup functions) — participant DELETE policy below
--     lets the client remove it properly via the Storage API too.
-- ------------------------------------------------------------
UPDATE storage.buckets SET public = false
 WHERE id IN ('voice-messages', 'chat-photos', 'stories');
UPDATE storage.buckets SET public = true
 WHERE id IN ('avatars', 'covers');

DROP POLICY IF EXISTS "voice_public_read" ON storage.objects;
DROP POLICY IF EXISTS "photo_public_read" ON storage.objects;
DROP POLICY IF EXISTS "pingchat_photo_public_read" ON storage.objects;
DROP POLICY IF EXISTS "pingchat_voice_public_read" ON storage.objects;
DROP POLICY IF EXISTS "pingchat_stories_public_read" ON storage.objects;

DROP POLICY IF EXISTS "voice_read_participant" ON storage.objects;
CREATE POLICY "voice_read_participant" ON storage.objects
  FOR SELECT TO authenticated USING (
    bucket_id = 'voice-messages'
    AND CASE WHEN (storage.foldername(name))[1] ~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
      THEN (storage.foldername(name))[1] = auth.uid()::text
        OR (public.shares_conversation_with((storage.foldername(name))[1]::uuid)
            AND NOT public.is_blocked(auth.uid(), (storage.foldername(name))[1]::uuid)
            AND NOT public.is_blocked((storage.foldername(name))[1]::uuid, auth.uid()))
      ELSE false END
  );
DROP POLICY IF EXISTS "photo_read_participant" ON storage.objects;
CREATE POLICY "photo_read_participant" ON storage.objects
  FOR SELECT TO authenticated USING (
    bucket_id = 'chat-photos'
    AND CASE WHEN (storage.foldername(name))[1] ~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
      THEN (storage.foldername(name))[1] = auth.uid()::text
        OR (public.shares_conversation_with((storage.foldername(name))[1]::uuid)
            AND NOT public.is_blocked(auth.uid(), (storage.foldername(name))[1]::uuid)
            AND NOT public.is_blocked((storage.foldername(name))[1]::uuid, auth.uid()))
      ELSE false END
  );

-- Own-folder write + participant delete (voice/photo), public avatars.
DO $$
DECLARE b text; p text;
BEGIN
  FOREACH b IN ARRAY ARRAY['avatars','voice-messages','chat-photos'] LOOP
    p := CASE b WHEN 'avatars' THEN 'avatars'
                WHEN 'voice-messages' THEN 'voice'
                ELSE 'photo' END;
    EXECUTE format('DROP POLICY IF EXISTS %I ON storage.objects', p || '_insert_own');
    EXECUTE format('CREATE POLICY %I ON storage.objects FOR INSERT TO authenticated
                    WITH CHECK (bucket_id = %L AND (storage.foldername(name))[1] = auth.uid()::text)',
                   p || '_insert_own', b);
    EXECUTE format('DROP POLICY IF EXISTS %I ON storage.objects', p || '_update_own');
    EXECUTE format('CREATE POLICY %I ON storage.objects FOR UPDATE TO authenticated
                    USING (bucket_id = %L AND (storage.foldername(name))[1] = auth.uid()::text)
                    WITH CHECK (bucket_id = %L AND (storage.foldername(name))[1] = auth.uid()::text)',
                   p || '_update_own', b, b);
    EXECUTE format('DROP POLICY IF EXISTS %I ON storage.objects', p || '_delete_own');
    EXECUTE format('CREATE POLICY %I ON storage.objects FOR DELETE TO authenticated
                    USING (bucket_id = %L AND (storage.foldername(name))[1] = auth.uid()::text)',
                   p || '_delete_own', b);
  END LOOP;
END $$;

DROP POLICY IF EXISTS "voice_delete_participant" ON storage.objects;
CREATE POLICY "voice_delete_participant" ON storage.objects
  FOR DELETE TO authenticated USING (
    bucket_id = 'voice-messages'
    AND CASE WHEN (storage.foldername(name))[1] ~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
      THEN public.shares_conversation_with((storage.foldername(name))[1]::uuid)
      ELSE false END
  );
DROP POLICY IF EXISTS "photo_delete_participant" ON storage.objects;
CREATE POLICY "photo_delete_participant" ON storage.objects
  FOR DELETE TO authenticated USING (
    bucket_id = 'chat-photos'
    AND CASE WHEN (storage.foldername(name))[1] ~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
      THEN public.shares_conversation_with((storage.foldername(name))[1]::uuid)
      ELSE false END
  );

DROP POLICY IF EXISTS "avatars_public_read" ON storage.objects;
CREATE POLICY "avatars_public_read" ON storage.objects
  FOR SELECT TO public USING (bucket_id = 'avatars');
-- covers public read + own-folder write are in the Android file
-- (pingchat_covers_*); not duplicated here.

CREATE OR REPLACE FUNCTION public.consume_voice_message(p_message_id uuid)
RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path = public
AS $$
DECLARE
  v_kind text; v_once boolean; v_sender uuid;
  v_consumed timestamptz; v_conv uuid; v_path text;
BEGIN
  IF auth.uid() IS NULL THEN RETURN false; END IF;
  SELECT kind, view_once, sender_id, consumed_at, conversation_id, media_path
    INTO v_kind, v_once, v_sender, v_consumed, v_conv, v_path
    FROM public.messages WHERE id = p_message_id;
  IF NOT FOUND THEN RETURN false; END IF;
  IF v_kind NOT IN ('voice', 'photo') OR v_once IS NOT TRUE THEN RETURN false; END IF;
  IF v_sender = auth.uid() THEN RETURN false; END IF;
  IF v_consumed IS NOT NULL THEN RETURN false; END IF;
  IF NOT public.is_conversation_participant(v_conv) THEN RETURN false; END IF;
  DELETE FROM public.messages WHERE id = p_message_id;
  IF v_path IS NOT NULL THEN
    DELETE FROM storage.objects
     WHERE bucket_id = CASE v_kind WHEN 'photo' THEN 'chat-photos'
                                   ELSE 'voice-messages' END
       AND name = v_path;
  END IF;
  RETURN true;
END;
$$;

-- ------------------------------------------------------------
-- §6. Messages validation + server-set columns. INSERT policy =
--     schema.sql messages_insert_participant + body <= 2000 (the UI cap
--     in index.html), deleted_by empty, reply_to_id same conversation,
--     media_path (if set) inside caller's own folder.
--     Guard trigger: direct INSERT gets created_at := now(),
--     deleted_by := '{}', consumed_at := NULL.
-- ------------------------------------------------------------
DROP POLICY IF EXISTS "messages_insert_participant" ON public.messages;
CREATE POLICY "messages_insert_participant" ON public.messages
  FOR INSERT TO authenticated WITH CHECK (
    sender_id = auth.uid()
    AND public.is_conversation_participant(messages.conversation_id)
    AND NOT EXISTS (
      SELECT 1 FROM public.blocks b
      JOIN public.conversation_participants p ON p.user_id = b.blocker_id
      WHERE p.conversation_id = messages.conversation_id
        AND p.user_id <> auth.uid() AND b.blocked_id = auth.uid())
    AND NOT EXISTS (
      SELECT 1 FROM public.blocks b
      JOIN public.conversation_participants p ON p.user_id = b.blocked_id
      WHERE p.conversation_id = messages.conversation_id
        AND p.user_id <> auth.uid() AND b.blocker_id = auth.uid())
    AND char_length(body) <= 2000
    AND COALESCE(deleted_by, '{}') = '{}'
    AND (media_path IS NULL
         OR split_part(media_path, '/', 1) = auth.uid()::text)
    AND (reply_to_id IS NULL OR EXISTS (
           SELECT 1 FROM public.messages r
           WHERE r.id = reply_to_id
             AND r.conversation_id = messages.conversation_id))
  );

CREATE OR REPLACE FUNCTION public.guard_message_insert()
RETURNS trigger LANGUAGE plpgsql SET search_path = public
AS $$
BEGIN
  IF current_user = 'authenticated' THEN
    NEW.created_at := now();
    NEW.deleted_by := '{}';
    NEW.consumed_at := NULL;
  END IF;
  RETURN NEW;
END;
$$;
DROP TRIGGER IF EXISTS guard_message_insert ON public.messages;
CREATE TRIGGER guard_message_insert
  BEFORE INSERT ON public.messages
  FOR EACH ROW EXECUTE FUNCTION public.guard_message_insert();

-- Username format (guarded: skipped if legacy rows violate it).
-- handle_new_user already forces ^[a-z0-9_]{3,20}$ or a user_ fallback.
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint
                 WHERE conname = 'profiles_username_lowercase')
     AND NOT EXISTS (SELECT 1 FROM public.profiles
                     WHERE username <> lower(username)
                        OR username !~ '^[a-z0-9_]{3,20}$') THEN
    ALTER TABLE public.profiles
      ADD CONSTRAINT profiles_username_lowercase
      CHECK (username = lower(username) AND username ~ '^[a-z0-9_]{3,20}$');
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_indexes
                 WHERE schemaname = 'public'
                   AND indexname = 'profiles_username_lower_unique')
     AND NOT EXISTS (SELECT lower(username) FROM public.profiles
                     GROUP BY lower(username) HAVING count(*) > 1) THEN
    CREATE UNIQUE INDEX profiles_username_lower_unique
      ON public.profiles (lower(username));
  END IF;
END $$;

-- ------------------------------------------------------------
-- §7. Push + SECURITY DEFINER hardening.
--     onesignal_send_push (notify-push.sql) was callable by PUBLIC via
--     RPC — arbitrary push to any user. Revoke from PUBLIC, anon AND
--     authenticated; triggers (notify_message_push / notify_call_push,
--     SECURITY DEFINER, owner postgres) keep working, they need no
--     caller EXECUTE. Same for the trigger functions themselves and
--     handle_new_user / sync_message_body / set_updated_at /
--     on_message_created / guard_*.
--     Client RPCs: revoke PUBLIC/anon, grant authenticated.
--     is_username_available keeps anon (pre-signup check, schema.sql).
--     search_path pinned where missing (trigger fns had none).
-- ------------------------------------------------------------
DO $$
DECLARE
  r record;
  v_server_only text[] := ARRAY[
    'onesignal_send_push','notify_message_push','notify_call_push',
    'handle_new_user','sync_message_body','set_updated_at',
    'on_message_created','guard_participant_update','guard_call_update',
    'guard_message_insert'];
  v_client text[] := ARRAY[
    'is_conversation_participant','is_blocked','shares_conversation_with',
    'is_friend_or_self','get_or_create_conversation','send_friend_request',
    'respond_friend_request','friendship_status','delete_message_for_me',
    'delete_message_for_everyone','clear_chat_for_me','consume_voice_message',
    'mark_conversation_read','get_profiles_public','my_profile'];
BEGIN
  FOR r IN
    SELECT p.proname, pg_get_function_identity_arguments(p.oid) AS args,
           p.proconfig
    FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
    WHERE n.nspname = 'public'
      AND p.proname = ANY(v_server_only || v_client
                          || ARRAY['is_username_available'])
  LOOP
    IF r.proconfig IS NULL
       OR NOT EXISTS (SELECT 1 FROM unnest(r.proconfig) c
                      WHERE c LIKE 'search_path=%') THEN
      EXECUTE format('ALTER FUNCTION public.%I(%s) SET search_path = public',
                     r.proname, r.args);
    END IF;
    EXECUTE format('REVOKE EXECUTE ON FUNCTION public.%I(%s) FROM PUBLIC, anon',
                   r.proname, r.args);
    IF r.proname = ANY(v_server_only) THEN
      EXECUTE format('REVOKE EXECUTE ON FUNCTION public.%I(%s) FROM authenticated',
                     r.proname, r.args);
    ELSIF r.proname = 'is_username_available' THEN
      EXECUTE format('GRANT EXECUTE ON FUNCTION public.%I(%s) TO anon, authenticated',
                     r.proname, r.args);
    ELSE
      EXECUTE format('GRANT EXECUTE ON FUNCTION public.%I(%s) TO authenticated',
                     r.proname, r.args);
    END IF;
  END LOOP;
END $$;
-- onesignal_config: RLS on, no policies (notify-push.sql) — re-assert
-- no client grants, so the API key stays unreadable via PostgREST.
DO $$
BEGIN
  IF to_regclass('public.onesignal_config') IS NOT NULL THEN
    EXECUTE 'REVOKE ALL ON public.onesignal_config FROM PUBLIC, anon, authenticated';
  END IF;
END $$;

-- ------------------------------------------------------------
-- §8. Realtime private-channel authorization (realtime.messages).
--     Web topics (js/calls.js, js/chats.js, js/app.js, js/friends.js):
--     calls:<userId> signaling, typing:<convId>, room:<convId>,
--     online presence, messages-feed / reactions-feed / friendships-feed.
--     calls: SELECT own topic only; INSERT to a friend who has not
--     blocked the sender. typing/room: participants only.
--     NOTE: the web client does not open private channels yet
--     (no private:true in sb.channel calls), so these policies do not
--     bite until the client is updated AND dashboard "Allow public
--     access to channels" is turned OFF — that flip also affects the
--     Android app, so coordinate both clients first. Adding the
--     policies now is harmless.
-- ------------------------------------------------------------
DROP POLICY IF EXISTS "web_realtime_calls_select" ON realtime.messages;
CREATE POLICY "web_realtime_calls_select" ON realtime.messages
  FOR SELECT TO authenticated USING (
    split_part(topic, ':', 1) = 'calls'
    AND split_part(topic, ':', 2) = auth.uid()::text);
DROP POLICY IF EXISTS "web_realtime_calls_insert" ON realtime.messages;
CREATE POLICY "web_realtime_calls_insert" ON realtime.messages
  FOR INSERT TO authenticated WITH CHECK (
    split_part(topic, ':', 1) = 'calls'
    AND split_part(topic, ':', 2) ~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
    AND split_part(topic, ':', 2)::uuid <> auth.uid()
    AND extension = 'broadcast'
    AND public.is_friend_or_self(split_part(topic, ':', 2)::uuid)
    AND NOT public.is_blocked(split_part(topic, ':', 2)::uuid, auth.uid())
    AND NOT public.is_blocked(auth.uid(), split_part(topic, ':', 2)::uuid));

DROP POLICY IF EXISTS "web_realtime_room_select" ON realtime.messages;
CREATE POLICY "web_realtime_room_select" ON realtime.messages
  FOR SELECT TO authenticated USING (
    split_part(topic, ':', 1) = 'room'
    AND split_part(topic, ':', 2) ~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
    AND public.is_conversation_participant(split_part(topic, ':', 2)::uuid));
DROP POLICY IF EXISTS "web_realtime_typing_select" ON realtime.messages;
CREATE POLICY "web_realtime_typing_select" ON realtime.messages
  FOR SELECT TO authenticated USING (
    split_part(topic, ':', 1) = 'typing'
    AND split_part(topic, ':', 2) ~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
    AND public.is_conversation_participant(split_part(topic, ':', 2)::uuid));
DROP POLICY IF EXISTS "web_realtime_typing_insert" ON realtime.messages;
CREATE POLICY "web_realtime_typing_insert" ON realtime.messages
  FOR INSERT TO authenticated WITH CHECK (
    split_part(topic, ':', 1) = 'typing'
    AND split_part(topic, ':', 2) ~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
    AND extension = 'broadcast'
    AND public.is_conversation_participant(split_part(topic, ':', 2)::uuid));

DROP POLICY IF EXISTS "web_realtime_online_select" ON realtime.messages;
CREATE POLICY "web_realtime_online_select" ON realtime.messages
  FOR SELECT TO authenticated USING (topic = 'online');
DROP POLICY IF EXISTS "web_realtime_online_insert" ON realtime.messages;
CREATE POLICY "web_realtime_online_insert" ON realtime.messages
  FOR INSERT TO authenticated WITH CHECK (topic = 'online');

DROP POLICY IF EXISTS "web_realtime_feeds_select" ON realtime.messages;
CREATE POLICY "web_realtime_feeds_select" ON realtime.messages
  FOR SELECT TO authenticated USING (
    topic IN ('messages-feed', 'reactions-feed', 'friendships-feed'));

COMMIT;

-- ============================================================
-- §9. OPTIONAL — MFA AAL enforcement. *** DO NOT ENABLE YET ***
-- Same decision as the Android file §9. The web app has NO MFA
-- step-up at all, so enabling AAL2 RLS would lock every user who has
-- a TOTP factor (enrolled via Android) out of the web app completely
-- until web step-up exists. Sketch (commented, per table):
--
-- CREATE POLICY "web_mfa_aal2" ON public.messages
--   AS RESTRICTIVE FOR ALL TO authenticated
--   USING (
--     NOT EXISTS (SELECT 1 FROM auth.mfa_factors f
--                 WHERE f.user_id = auth.uid() AND f.status = 'verified')
--     OR (auth.jwt() ->> 'aal') = 'aal2')
--   WITH CHECK (
--     NOT EXISTS (SELECT 1 FROM auth.mfa_factors f
--                 WHERE f.user_id = auth.uid() AND f.status = 'verified')
--     OR (auth.jwt() ->> 'aal') = 'aal2');
-- ... repeat for profiles, conversations, conversation_participants,
-- friendships, calls, blocks, storage.objects.
-- Rollback: DROP POLICY "web_mfa_aal2" ON <each table>;
-- ============================================================

-- ============================================================
-- ROLLBACK (commented — restores pre-migration repo state, NOT secure):
--   GRANT INSERT, UPDATE ON public.friendships TO authenticated;
--   GRANT INSERT ON public.conversation_participants TO authenticated;
--   GRANT INSERT ON public.conversations TO authenticated;
--   GRANT SELECT ON public.profiles TO authenticated;  -- bio readable again
--   DROP TRIGGER guard_participant_update ON public.conversation_participants;
--   DROP TRIGGER guard_call_update ON public.calls;
--   DROP TRIGGER guard_message_insert ON public.messages;
--   -- storage/realtime: DROP POLICY <name> ON storage.objects /
--   --   realtime.messages for each policy in §5/§8; bucket public flags:
--   --   UPDATE storage.buckets SET public = true WHERE id = 'voice-messages';
--   -- push: GRANT EXECUTE ON FUNCTION
--   --   public.onesignal_send_push(text,text,text,jsonb,text,text,jsonb)
--   --   TO authenticated;  -- only if a client truly needs it (it should not)
-- ============================================================
