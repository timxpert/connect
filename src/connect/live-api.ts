/* Motion Dojo Connect: Supabase implementation of ConnectApi.
   Every rule (who can post, message, delete) is enforced by row-level security
   in supabase/schema.sql; this file only shapes the data for the UI. */

import { createClient, type SupabaseClient } from '@supabase/supabase-js';
import { prepareImage } from './resize';
import { markPushOn, pushSubscription } from './alerts';
import { plainText } from './format';
import { specialLine } from './special';
import { to } from './router';
import type { CallSignal, TypingSignal, Assignment, BriefItem, Challenge, ChallengeEntry, ChallengeStat, Comment, ConnectApi, ConnectionStatus, Conversation, DeviceRow, GroupInfo, GroupMessage, Lesson, LessonWork, LiveRecording, Message, Notice, PhaseRequest, Post, Profile, ProfileInput, Status, StatusViewer, StudentFilter } from './types';

/** Shown when the database is missing the chat changes */
const NEEDS_UPDATE = 'Voice notes and files need the latest database update. Run supabase/update-all.sql in Supabase, then try again.';

const POST_SELECT = '*, author:profiles!posts_author_id_fkey(*)';

function fail(error: { message: string } | null) {
  if (!error) return;
  throw new Error(error.message);
}

export function createLiveApi(url: string, anonKey: string, redirectTo: string): ConnectApi {
  const sb: SupabaseClient = createClient(url, anonKey, {
    auth: { persistSession: true, autoRefreshToken: true, detectSessionInUrl: true },
  });

  const uid = async () => (await sb.auth.getSession()).data.session?.user.id ?? null;
  const needUid = async () => {
    const id = await uid();
    if (!id) throw new Error('Sign in first.');
    return id;
  };

  /** Adds like/comment counts and "liked/saved by me" to raw post rows */
  async function decorate(rows: (Omit<Post, 'likes' | 'comments' | 'liked' | 'saved'>)[]): Promise<Post[]> {
    if (rows.length === 0) return [];
    const ids = rows.map((r) => r.id);
    const me = await uid();
    const none = Promise.resolve({ data: [] });
    const [{ data: stats }, mine, saves] = await Promise.all([
      sb.from('post_stats').select('*').in('post_id', ids),
      me ? sb.from('likes').select('post_id').eq('user_id', me).in('post_id', ids) : none,
      me ? sb.from('bookmarks').select('post_id').eq('user_id', me).in('post_id', ids) : none,
    ]);
    const saved = new Set(((saves as unknown as { data: { post_id: string }[] | null }).data ?? []).map((b) => b.post_id));
    const byId = new Map<string, { likes: number; comments: number }>(
      ((stats ?? []) as unknown as { post_id: string; likes: number; comments: number }[]).map((s) => [s.post_id, s]),
    );
    const liked = new Set(((mine as unknown as { data: { post_id: string }[] | null }).data ?? []).map((l) => l.post_id));
    return rows.map((r) => ({
      ...r,
      likes: Number(byId.get(r.id)?.likes ?? 0),
      comments: Number(byId.get(r.id)?.comments ?? 0),
      liked: liked.has(r.id),
      saved: saved.has(r.id),
    }));
  }

  /** Sends a file with real progress (XHR, not fetch) */
  function xhrSend(method: 'POST' | 'PUT', target: string, headers: Record<string, string>, file: Blob, onProgress?: (share: number) => void, bucket = '') {
    return new Promise<void>((resolve, reject) => {
      const x = new XMLHttpRequest();
      x.open(method, target);
      for (const [k, v] of Object.entries(headers)) x.setRequestHeader(k, v);
      x.upload.onprogress = (e) => {
        if (e.lengthComputable) onProgress?.(e.loaded / e.total);
      };
      x.onload = () => {
        if (x.status >= 200 && x.status < 300) {
          onProgress?.(1);
          return resolve();
        }
        let msg = `Upload failed (${x.status}). Try again.`;
        try {
          const body = JSON.parse(x.responseText) as { message?: string; error?: string };
          const why = body.message || body.error || '';
          if (/size|large|maximum/i.test(why)) msg = 'That file is too big to upload.';
          else if (/bucket not found/i.test(why)) msg = NEEDS_UPDATE;
          else if (/row-level security|policy|unauthorized/i.test(why)) msg = bucket === 'chat' ? NEEDS_UPDATE : 'You don’t have permission to upload this.';
          else if (why) msg = `Upload failed: ${why}`;
        } catch {
          /* R2 answers in XML; keep the default */
        }
        reject(new Error(msg));
      };
      x.onerror = () => reject(new Error('Upload failed. Check your connection and try again.'));
      x.send(file);
    });
  }

  /** Signs this phone up for notifications when Connect is closed */
  async function enablePushNow() {
    const me = await uid();
    const sub = me ? await pushSubscription() : null;
    if (!me || !sub) return false;
    // this phone now belongs to whoever is signed in (it may have been someone else's before)
    let { error } = await sb.rpc('claim_push', { endpoint: sub.endpoint, p256dh: sub.p256dh, auth: sub.auth });
    if (error && /claim_push/.test(error.message)) ({ error } = await sb.from('push_subscriptions').upsert({ ...sub, user_id: me }));
    markPushOn(!error);
    return !error;
  }

  const callOut = new Map<string, { ch: ReturnType<typeof sb.channel>; ready: Promise<void>; idle: number }>();

  /* "typing…": live signals only (Realtime broadcast), nothing saved */
  type TypingRoom = { ch: ReturnType<typeof sb.channel>; ready: Promise<void>; cbs: Set<(t: TypingSignal) => void>; idle: number };
  const typingRooms = new Map<string, TypingRoom>();
  function typingRoom(room: string): TypingRoom {
    const have = typingRooms.get(room);
    if (have) return have;
    const ch = sb.channel(`cx-typing-${room}`, { config: { broadcast: { self: false } } });
    const t: TypingRoom = { ch, ready: Promise.resolve(), cbs: new Set(), idle: 0 };
    ch.on('broadcast', { event: 'typing' }, (m: { payload: TypingSignal }) => t.cbs.forEach((f) => f(m.payload)));
    t.ready = new Promise((res) => ch.subscribe((status: string) => status === 'SUBSCRIBED' && res()));
    typingRooms.set(room, t);
    return t;
  }
  function dropTypingRoom(room: string) {
    const t = typingRooms.get(room);
    if (!t || t.cbs.size) return;
    window.setTimeout(() => {
      const again = typingRooms.get(room);
      if (again === t && !t.cbs.size) {
        typingRooms.delete(room);
        sb.removeChannel(t.ch);
      }
    }, 60000);
  }

  /** Tells the server to send phone notifications for a message just sent (never blocks the send) */
  function ping(kind: 'dm' | 'group' | 'status', id: string, path: string) {
    void (async () => {
      try {
        const token = (await sb.auth.getSession()).data.session?.access_token;
        if (!token) return;
        await fetch('/api/push/send', {
          method: 'POST',
          headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
          body: JSON.stringify({ kind, id, url: new URL(to(path), window.location.href).href }),
          keepalive: true,
        });
      } catch {
        /* the message is sent; only the phone alert is missed */
      }
    })();
  }

  /** Uploads into a Supabase Storage bucket */
  async function xhrUpload(bucket: string, path: string, file: Blob, onProgress?: (share: number) => void) {
    const token = (await sb.auth.getSession()).data.session?.access_token;
    if (!token) throw new Error('Sign in first.');
    await xhrSend(
      'POST',
      `${url}/storage/v1/object/${bucket}/${path}`,
      {
        Authorization: `Bearer ${token}`,
        apikey: anonKey,
        'x-upsert': 'false',
        'cache-control': 'max-age=31536000',
        'Content-Type': file.type || 'application/octet-stream',
      },
      file,
      onProgress,
      bucket,
    );
  }

  /* Cloudflare R2 for videos and chat files (more free space than Supabase).
     The server signs a one-time upload link; until R2 is set up it answers 503
     and everything quietly goes to Supabase as before. */
  let r2Off = false;
  const authHeader = async () => {
    const token = (await sb.auth.getSession()).data.session?.access_token;
    if (!token) throw new Error('Sign in first.');
    return { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' };
  };
  async function r2Upload(purpose: 'video' | 'chat' | 'group' | 'brief', file: File, onProgress?: (share: number) => void, conversationId?: string) {
    if (r2Off) return null;
    const res = await fetch('/api/r2/upload', {
      method: 'POST',
      headers: await authHeader(),
      body: JSON.stringify({ purpose, conversationId, name: file.name, type: file.type, size: file.size }),
    }).catch(() => null);
    if (!res || res.status === 503 || res.status === 404) {
      r2Off = true;
      return null;
    }
    const data = (await res.json().catch(() => null)) as { uploadUrl?: string; key?: string; publicUrl?: string | null; error?: string } | null;
    if (!res.ok || !data?.uploadUrl || !data.key) throw new Error(data?.error || 'Upload failed. Try again.');
    try {
      await xhrSend('PUT', data.uploadUrl, { 'Content-Type': file.type || 'application/octet-stream' }, file, onProgress);
    } catch (e) {
      // R2 refused (usually a missing CORS rule or a wrong key): use Supabase for the rest of this visit
      console.warn('[connect] R2 upload failed, using Supabase instead:', (e as Error).message);
      r2Off = true;
      onProgress?.(0);
      return null;
    }
    return { key: data.key, publicUrl: data.publicUrl ?? null };
  }

  // Signed links for private chat files, reused until shortly before they expire
  // (re-signing on every poll would reload voice notes and photos)
  // Signed links for private photos/files, kept on this device while they're valid
  // so reopening a chat doesn't wait to sign them again
  const SIGNED_KEY = 'cx-signed-v1';
  const signed = new Map<string, { url: string; until: number }>();
  try {
    const raw = typeof localStorage !== 'undefined' ? localStorage.getItem(SIGNED_KEY) : null;
    if (raw) for (const [k, v] of JSON.parse(raw) as [string, { url: string; until: number }][]) if (v.until > Date.now()) signed.set(k, v);
  } catch {
    /* nothing kept */
  }
  let saveSigned = 0;
  const keepSigned = () => {
    window.clearTimeout(saveSigned);
    saveSigned = window.setTimeout(() => {
      try {
        const now = Date.now();
        const list = [...signed].filter(([, v]) => v.until > now).slice(-800);
        localStorage.setItem(SIGNED_KEY, JSON.stringify(list));
      } catch {
        /* storage full or blocked */
      }
    }, 500);
  };
  async function sign(paths: string[]) {
    const now = Date.now();
    const need = [...new Set(paths)].filter((p) => (signed.get(p)?.until ?? 0) <= now);
    const fromR2 = need.filter((p) => p.startsWith('r2:'));
    const fromSupabase = need.filter((p) => !p.startsWith('r2:'));
    // both at once
    await Promise.all([
      fromSupabase.length
        ? sb.storage
            .from('chat')
            .createSignedUrls(fromSupabase, 6 * 3600)
            .then(({ data }) => {
              for (const d of (data ?? []) as unknown as { path: string | null; signedUrl: string }[]) {
                if (d.path && d.signedUrl) signed.set(d.path, { url: d.signedUrl, until: now + 5 * 3600 * 1000 });
              }
            })
        : null,
      fromR2.length
        ? (async () => {
            const res = await fetch('/api/r2/read', {
              method: 'POST',
              headers: await authHeader(),
              body: JSON.stringify({ keys: fromR2.map((p) => p.slice(3)) }),
            }).catch(() => null);
            const body = (res && res.ok ? await res.json().catch(() => null) : null) as { urls?: Record<string, string> } | null;
            for (const [k, u] of Object.entries(body?.urls ?? {})) signed.set(`r2:${k}`, { url: u, until: now + 5 * 3600 * 1000 });
          })()
        : null,
    ]);
    if (need.length) keepSigned();
    return (p: string) => signed.get(p)?.url ?? null;
  }

  const preview = (m: { body: string; kind?: string; file_name?: string | null; deleted_at?: string | null }) =>
    m.deleted_at
      ? 'Message deleted'
      : m.kind === 'voice'
        ? 'Voice message'
        : m.kind === 'image'
          ? m.body || 'Photo'
          : m.kind === 'video'
            ? m.body || 'Video'
            : m.kind === 'file'
              ? m.file_name || 'File'
              : (specialLine(m.kind, m.body) ?? plainText(m.body));

  // Faster single-request reads, used once the database has the speed update
  let fastFeed = true;
  let fastInbox = true;

  const api: ConnectApi = {
    mode: 'live',

    async session() {
      const s = (await sb.auth.getSession()).data.session;
      return s ? { userId: s.user.id, email: s.user.email ?? '' } : null;
    },
    presence(cb) {
      // Realtime presence: everyone with Connect open joins one channel.
      // Also stamps "last seen" every minute while the app is open.
      let channel: ReturnType<typeof sb.channel> | null = null;
      let beat = 0;
      let stopped = false;
      const seen = () => {
        sb.rpc('touch_seen').then(() => {}, () => {});
      };
      uid().then((me) => {
        if (!me || stopped) return;
        channel = sb.channel('cx-online', { config: { presence: { key: me } } });
        channel
          .on('presence', { event: 'sync' }, () => cb(new Set(Object.keys(channel!.presenceState()))))
          .subscribe((status: string) => {
            if (status === 'SUBSCRIBED') channel!.track({ at: Date.now() }).catch(() => {});
          });
        seen();
        beat = window.setInterval(() => document.visibilityState === 'visible' && seen(), 60000);
      });
      const vis = () => {
        if (!channel) return;
        if (document.visibilityState === 'visible') channel.track({ at: Date.now() }).catch(() => {});
        else {
          seen();
          channel.untrack().catch(() => {});
        }
      };
      document.addEventListener('visibilitychange', vis);
      return () => {
        stopped = true;
        window.clearInterval(beat);
        document.removeEventListener('visibilitychange', vis);
        if (channel) sb.removeChannel(channel);
      };
    },
    subscribe(table, filter, cb) {
      // Supabase Realtime: the database pushes changes the moment they happen
      const channel = sb
        .channel(`cx-${table}-${filter || 'all'}-${Math.random().toString(36).slice(2, 8)}`)
        .on('postgres_changes', { event: '*', schema: 'public', table, ...(filter ? { filter } : {}) }, (p: { eventType: string; new: Record<string, unknown> }) =>
          cb({ event: p.eventType, row: p.new ?? {} }),
        )
        .subscribe();
      return () => {
        sb.removeChannel(channel);
      };
    },
    callListen(cb) {
      let ch: ReturnType<typeof sb.channel> | null = null;
      let stopped = false;
      uid().then((me) => {
        if (!me || stopped) return;
        ch = sb.channel(`cx-call-${me}`, { config: { broadcast: { self: false } } });
        ch.on('broadcast', { event: 'call' }, (m: { payload: CallSignal }) => cb(m.payload)).subscribe();
      });
      return () => {
        stopped = true;
        if (ch) sb.removeChannel(ch);
      };
    },
    callSend(to, sig) {
      // a short-lived channel to the other person's call line
      const name = `cx-call-${to}`;
      let t = callOut.get(name);
      if (!t) {
        const ch = sb.channel(name, { config: { broadcast: { self: false } } });
        t = { ch, ready: new Promise<void>((res) => ch.subscribe((st: string) => st === 'SUBSCRIBED' && res())), idle: 0 };
        callOut.set(name, t);
      }
      const r = t;
      r.ready.then(() => r.ch.send({ type: 'broadcast', event: 'call', payload: sig })).catch(() => {});
      window.clearTimeout(r.idle);
      r.idle = window.setTimeout(() => {
        callOut.delete(name);
        sb.removeChannel(r.ch);
      }, 5 * 60000);
    },
    async iceServers() {
      const fallback = [{ urls: ['stun:stun.cloudflare.com:3478', 'stun:stun.l.google.com:19302'] }];
      try {
        const token = (await sb.auth.getSession()).data.session?.access_token;
        const res = await fetch('/api/turn', { headers: { Authorization: `Bearer ${token ?? ''}` } });
        const body = (await res.json()) as { iceServers?: RTCIceServer[] };
        return body.iceServers?.length ? body.iceServers : fallback;
      } catch {
        return fallback;
      }
    },
    async ringPhone(conversationId, video) {
      const token = (await sb.auth.getSession()).data.session?.access_token;
      if (!token) return;
      await fetch('/api/push/send', {
        method: 'POST',
        headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ kind: 'call', conv: conversationId, video, url: new URL(to(`/messages/${conversationId}`), window.location.href).href }),
      }).catch(() => {});
    },
    async logCall(conversationId, call) {
      const me = await needUid();
      const { data, error } = await sb.from('messages').insert({ conversation_id: conversationId, sender_id: me, kind: 'call', body: JSON.stringify(call) }).select('id').single();
      if (error) return; // calls.sql not run yet: no line in the chat
      if (call.status === 'missed') ping('dm', (data as { id: string }).id, `/messages/${conversationId}`);
    },
    typingListen(room, cb) {
      const t = typingRoom(room);
      t.cbs.add(cb);
      return () => {
        t.cbs.delete(cb);
        dropTypingRoom(room);
      };
    },
    typingSend(room, t) {
      const r = typingRoom(room);
      r.ready.then(() => r.ch.send({ type: 'broadcast', event: 'typing', payload: t })).catch(() => {});
      // a room opened only to send closes itself after a while
      window.clearTimeout(r.idle);
      r.idle = window.setTimeout(() => dropTypingRoom(room), 60000);
    },
    onAuthChange(cb) {
      const { data } = sb.auth.onAuthStateChange(() => cb());
      return () => data.subscription.unsubscribe();
    },
    async signIn(email) {
      // Only accounts that already exist (the team) get a link; nobody can make a new account this way
      const { error } = await sb.auth.signInWithOtp({ email, options: { emailRedirectTo: redirectTo, shouldCreateUser: false } });
      if (error && /signups? not allowed|not found|otp_disabled/i.test(error.message)) throw new Error('That email isn’t on the team list.');
      fail(error);
    },
    async studentSignIn(email, studentId) {
      const res = await fetch('/api/student-login', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ email, studentId }),
      });
      const data = (await res.json().catch(() => null)) as { token_hash?: string; message?: string } | null;
      if (!res.ok || !data?.token_hash) throw new Error(data?.message || 'We couldn’t sign you in. Try again.');
      const { error } = await sb.auth.verifyOtp({ token_hash: data.token_hash, type: 'magiclink' });
      if (error) {
        const retry = await sb.auth.verifyOtp({ token_hash: data.token_hash, type: 'email' });
        if (retry.error) throw new Error('That sign-in didn’t go through. Try again.');
      }
    },
    async signOut() {
      // this phone stops getting my notifications
      try {
        const reg = 'serviceWorker' in navigator ? await navigator.serviceWorker.getRegistration() : undefined;
        const sub = await reg?.pushManager?.getSubscription();
        if (sub) await sb.from('push_subscriptions').delete().eq('endpoint', sub.endpoint);
      } catch {
        /* signing out still works */
      }
      markPushOn(false);
      // only this device: the one-device rule must not sign out the new device
      await sb.auth.signOut({ scope: 'local' });
    },

    async me() {
      const id = await uid();
      if (!id) return null;
      const { data } = await sb.from('profiles').select('*').eq('id', id).maybeSingle();
      return (data as unknown as Profile) ?? null;
    },
    async createProfile(input) {
      const id = await needUid();
      let { data, error } = await sb.from('profiles').insert({ ...input, id }).select().single();
      // Database not yet updated (phase privacy, links): save everything else
      if (error && /phase_public|links/.test(error.message)) {
        const { phase_public: _p, links: _l, ...rest } = input;
        ({ data, error } = await sb.from('profiles').insert({ ...rest, id }).select().single());
      }
      if (error?.code === '23505') throw new Error('That username is taken. Try another.');
      fail(error);
      return data as unknown as Profile;
    },
    async updateProfile(input) {
      const id = await needUid();
      let { data, error } = await sb.from('profiles').update(input).eq('id', id).select().single();
      if (error && /pinned_post_id/.test(error.message)) throw new Error('Pinning needs a database update: run nov20b.sql in Supabase.');
      if (error && /phase_public|links/.test(error.message)) {
        const { phase_public: _p, links: _l, ...rest } = input;
        ({ data, error } = await sb.from('profiles').update(rest).eq('id', id).select().single());
      }
      if (error?.code === '23505') throw new Error('That username is taken. Try another.');
      fail(error);
      return data as unknown as Profile;
    },
    async refreshStudentStatus() {
      const { data, error } = await sb.rpc('refresh_student_status');
      fail(error);
      return Boolean(data);
    },
    async redeemInvite(code) {
      const { data, error } = await sb.rpc('redeem_invite', { invite: code });
      fail(error);
      return Boolean(data);
    },
    async uploadImage(original, folder, onProgress) {
      const id = await needUid();
      if (folder === 'videos') {
        const r = await r2Upload('video', original, onProgress);
        if (r?.publicUrl) return r.publicUrl;
      }
      const file = folder === 'videos' ? original : await prepareImage(original, folder);
      const ext = (file.name.split('.').pop() || 'jpg').toLowerCase().replace(/[^a-z0-9]/g, '');
      const path = `${id}/${folder}/${Date.now()}.${ext}`;
      await xhrUpload('media', path, file, onProgress);
      onProgress?.(1);
      return sb.storage.from('media').getPublicUrl(path).data.publicUrl;
    },

    async listStudents(filter: StudentFilter) {
      let q = sb.from('profiles').select('*').eq('is_student', true).order('created_at', { ascending: false }).limit(200);
      if (filter.skill) q = q.contains('skills', [filter.skill]);
      // Private phases never show up in a phase filter
      if (filter.phase) q = q.eq('phase', filter.phase);
      if (filter.q) {
        const term = filter.q.replace(/[%,()]/g, ' ').trim();
        if (term) q = q.or(`name.ilike.%${term}%,handle.ilike.%${term}%,country.ilike.%${term}%`);
      }
      const { data, error } = await q;
      fail(error);
      return (data ?? []) as unknown as Profile[];
    },
    async getProfile(handle) {
      const { data } = await sb.from('profiles').select('*').eq('handle', handle.toLowerCase()).maybeSingle();
      return (data as unknown as Profile) ?? null;
    },
    async counts(userId) {
      const head = { count: 'exact' as const, head: true };
      const [a, c] = await Promise.all([
        sb.from('connections').select('*', head).eq('status', 'accepted').or(`requester_id.eq.${userId},addressee_id.eq.${userId}`),
        sb.from('posts').select('*', head).eq('author_id', userId).eq('community', false),
      ]);
      return { connections: a.count ?? 0, posts: c.count ?? 0 };
    },

    async connectionStatus(userId): Promise<ConnectionStatus> {
      const me = await uid();
      if (!me) return 'none';
      const { data } = await sb
        .from('connections')
        .select('requester_id,status')
        .or(`and(requester_id.eq.${me},addressee_id.eq.${userId}),and(requester_id.eq.${userId},addressee_id.eq.${me})`)
        .maybeSingle();
      const row = data as unknown as { requester_id: string; status: string } | null;
      if (!row) return 'none';
      if (row.status === 'accepted') return 'connected';
      return row.requester_id === me ? 'requested' : 'incoming';
    },
    async requestConnection(userId) {
      const me = await needUid();
      const { error } = await sb.from('connections').insert({ requester_id: me, addressee_id: userId });
      if (error?.code === '23505') throw new Error('There’s already a request between you two.');
      if (error?.message.includes('blocked')) throw new Error('You can’t connect with this member.');
      fail(error);
    },
    async answerRequest(userId, accept) {
      const me = await needUid();
      const q = sb.from('connections');
      const { error } = accept
        ? await q.update({ status: 'accepted' }).eq('requester_id', userId).eq('addressee_id', me)
        : await q.delete().eq('requester_id', userId).eq('addressee_id', me);
      fail(error);
    },
    async removeConnection(userId) {
      const me = await needUid();
      const { error } = await sb
        .from('connections')
        .delete()
        .or(`and(requester_id.eq.${me},addressee_id.eq.${userId}),and(requester_id.eq.${userId},addressee_id.eq.${me})`);
      fail(error);
    },
    async listConnections() {
      const me = await needUid();
      const { data, error } = await sb
        .from('connections')
        .select('requester_id, r:profiles!connections_requester_id_fkey(*), a:profiles!connections_addressee_id_fkey(*)')
        .eq('status', 'accepted')
        .or(`requester_id.eq.${me},addressee_id.eq.${me}`)
        .order('accepted_at', { ascending: false });
      fail(error);
      return ((data ?? []) as unknown as { requester_id: string; r: Profile; a: Profile }[]).map((c) => (c.requester_id === me ? c.a : c.r));
    },
    async listRequests() {
      const me = await needUid();
      const sel = 'requester_id, r:profiles!connections_requester_id_fkey(*), a:profiles!connections_addressee_id_fkey(*)';
      const [inc, out] = await Promise.all([
        sb.from('connections').select(sel).eq('status', 'pending').eq('addressee_id', me).order('created_at', { ascending: false }),
        sb.from('connections').select(sel).eq('status', 'pending').eq('requester_id', me).order('created_at', { ascending: false }),
      ]);
      fail(inc.error || out.error);
      return {
        incoming: ((inc.data ?? []) as unknown as { r: Profile }[]).map((c) => c.r),
        sent: ((out.data ?? []) as unknown as { a: Profile }[]).map((c) => c.a),
      };
    },

    async listNotices() {
      await needUid();
      const { data, error } = await sb
        .from('notifications')
        .select('*, actor:profiles!notifications_actor_id_fkey(*)')
        .order('created_at', { ascending: false })
        .limit(60);
      fail(error);
      return (data ?? []) as unknown as Notice[];
    },
    async unreadCount() {
      if (!(await uid())) return 0;
      const { count } = await sb.from('notifications').select('*', { count: 'exact', head: true }).is('read_at', null);
      return count ?? 0;
    },
    async unreadMessageCount() {
      const me = await uid();
      if (!me) return 0;
      // Row rules limit this to my own conversations
      const [{ count }, group] = await Promise.all([
        sb.from('messages').select('id', { count: 'exact', head: true }).neq('sender_id', me).is('read_at', null).is('deleted_at', null),
        sb.rpc('group_unread'),
      ]);
      return (count ?? 0) + (group.error ? 0 : Number(group.data ?? 0));
    },
    async markNoticesRead() {
      const me = await needUid();
      await sb.from('notifications').update({ read_at: new Date().toISOString() }).eq('user_id', me).is('read_at', null);
    },

    async listPosts({ authorId, feed = 'everyone', limit = 30 }) {
      if (fastFeed) {
        let f = sb.from('posts_feed').select('*').order('created_at', { ascending: false }).limit(limit);
        if (authorId) f = f.eq('author_id', authorId).eq('community', false);
        else f = f.eq('community', feed === 'community');
        if (feed === 'connections' && !authorId) f = f.eq('by_connection', true);
        const { data, error } = await f;
        if (!error) return (data ?? []) as unknown as Post[];
        if (!/posts_feed|by_connection|schema cache/.test(error.message)) fail(error);
        fastFeed = false; // database not updated yet: old way below
      }
      let q = sb.from('posts').select(POST_SELECT).order('created_at', { ascending: false }).limit(limit);
      if (authorId) q = q.eq('author_id', authorId).eq('community', false);
      else q = q.eq('community', feed === 'community');
      if (feed === 'connections' && !authorId) {
        const people = await api.listConnections();
        if (people.length === 0) return [];
        q = q.in('author_id', people.map((p) => p.id));
      }
      const { data, error } = await q;
      fail(error);
      return decorate((data ?? []) as unknown as Post[]);
    },
    async listSaved() {
      const me = await needUid();
      const { data, error } = await sb
        .from('bookmarks')
        .select(`created_at, post:posts(${POST_SELECT})`)
        .eq('user_id', me)
        .order('created_at', { ascending: false });
      fail(error);
      return decorate(((data ?? []) as unknown as { post: Post | null }[]).map((b) => b.post).filter((p): p is Post => Boolean(p)));
    },
    async setSaved(postId, on) {
      const me = await needUid();
      const { error } = on
        ? await sb.from('bookmarks').upsert({ user_id: me, post_id: postId })
        : await sb.from('bookmarks').delete().eq('user_id', me).eq('post_id', postId);
      fail(error);
    },
    async getPost(id) {
      if (fastFeed) {
        const { data, error } = await sb.from('posts_feed').select('*').eq('id', id).maybeSingle();
        if (!error) return (data as unknown as Post) ?? null;
        fastFeed = false;
      }
      const { data } = await sb.from('posts').select(POST_SELECT).eq('id', id).maybeSingle();
      if (!data) return null;
      return (await decorate([data as unknown as Post]))[0];
    },
    async createPost(input) {
      const me = await needUid();
      const row: Record<string, unknown> = { ...input, author_id: me };
      if (!input.images || input.images.length < 2) delete row.images;
      const { data, error } = await sb.from('posts').insert(row).select(POST_SELECT).single();
      if (error && /images/.test(error.message)) throw new Error('Posting several photos needs a database update first (posts-images.sql).');
      if (error?.message.includes('row-level security')) {
        throw new Error(input.community ? 'Only the grand sensei can post to the Community feed.' : 'Only members can post work.');
      }
      fail(error);
      // A brand-new post has no likes, comments or saves: skip the extra queries
      return { ...(data as unknown as Post), likes: 0, comments: 0, liked: false, saved: false };
    },
    async deletePost(id) {
      const { error } = await sb.from('posts').delete().eq('id', id);
      fail(error);
    },
    async setLike(postId, on) {
      const me = await needUid();
      const { error } = on
        ? await sb.from('likes').upsert({ post_id: postId, user_id: me })
        : await sb.from('likes').delete().eq('post_id', postId).eq('user_id', me);
      fail(error);
    },
    async listLikers(postId) {
      const { data, error } = await sb.from('likes').select('created_at, user:profiles(*)').eq('post_id', postId).order('created_at', { ascending: false }).limit(200);
      fail(error);
      return ((data ?? []) as unknown as { user: Profile | null }[]).map((r) => r.user).filter((p): p is Profile => Boolean(p));
    },
    async listComments(postId) {
      const { data, error } = await sb
        .from('comments')
        .select('*, author:profiles!comments_author_id_fkey(*)')
        .eq('post_id', postId)
        .order('created_at');
      fail(error);
      return (data ?? []) as unknown as Comment[];
    },
    async addComment(postId, body) {
      const me = await needUid();
      const { data, error } = await sb
        .from('comments')
        .insert({ post_id: postId, author_id: me, body })
        .select('*, author:profiles!comments_author_id_fkey(*)')
        .single();
      fail(error);
      return data as unknown as Comment;
    },
    async deleteComment(id) {
      const { error } = await sb.from('comments').delete().eq('id', id);
      fail(error);
    },

    async listConversations() {
      const me = await needUid();
      if (fastInbox) {
        const { data, error } = await sb.from('inbox').select('*').order('last_message_at', { ascending: false });
        if (!error) {
          type Row = {
            id: string;
            last_message_at: string;
            other: Profile;
            last_body: string | null;
            last_kind: Conversation['last_kind'] | null;
            last_file_name: string | null;
            last_sender: string | null;
            last_delivered_at: string | null;
            last_read_at: string | null;
            last_deleted_at: string | null;
            unread: number;
          };
          return ((data ?? []) as unknown as Row[]).map((r) => ({
            id: r.id,
            other: r.other,
            last_message_at: r.last_message_at,
            last_body: (r.last_kind as string) === 'join' ? (r.last_sender === me ? 'You joined the community' : 'Joined the community') : r.last_sender ? preview({ body: r.last_body ?? '', kind: r.last_kind ?? 'text', file_name: r.last_file_name, deleted_at: r.last_deleted_at }) : '',
            unread: r.unread ?? 0,
            last_kind: r.last_kind ?? 'text',
            last_mine: r.last_sender === me,
            last_delivered: Boolean(r.last_delivered_at),
            last_read: Boolean(r.last_read_at),
            last_deleted: Boolean(r.last_deleted_at),
          }));
        }
        fastInbox = false;
      }
      const { data, error } = await sb
        .from('conversations')
        .select('*, a:profiles!conversations_user_a_fkey(*), b:profiles!conversations_user_b_fkey(*)')
        .order('last_message_at', { ascending: false });
      fail(error);
      const rows = (data ?? []) as unknown as { id: string; user_a: string; a: Profile; b: Profile; last_message_at: string }[];
      const lasts = await Promise.all(
        rows.map((r) =>
          sb
            .from('messages')
            .select('body, kind, file_name, deleted_at, sender_id, delivered_at, read_at')
            .eq('conversation_id', r.id)
            .order('created_at', { ascending: false })
            .limit(1)
            .maybeSingle(),
        ),
      );
      const unread = new Map<string, number>();
      if (rows.length) {
        const { data: un } = await sb
          .from('messages')
          .select('conversation_id')
          .in('conversation_id', rows.map((r) => r.id))
          .neq('sender_id', me)
          .is('read_at', null)
          .is('deleted_at', null);
        for (const u of (un ?? []) as unknown as { conversation_id: string }[]) unread.set(u.conversation_id, (unread.get(u.conversation_id) ?? 0) + 1);
      }
      return rows.map((r, i) => {
        const last = lasts[i].data as unknown as
          | { body: string; kind?: Conversation['last_kind']; file_name?: string | null; deleted_at?: string | null; sender_id: string; delivered_at?: string | null; read_at?: string | null }
          | null;
        return {
          id: r.id,
          other: r.user_a === me ? r.b : r.a,
          last_message_at: r.last_message_at,
          last_body: last ? ((last.kind as string) === 'join' ? (last.sender_id === me ? 'You joined the community' : 'Joined the community') : preview(last)) : '',
          unread: unread.get(r.id) ?? 0,
          last_kind: last?.kind ?? 'text',
          last_mine: last?.sender_id === me,
          last_delivered: Boolean(last?.delivered_at),
          last_read: Boolean(last?.read_at),
          last_deleted: Boolean(last?.deleted_at),
        };
      });
    },
    async openConversation(userId) {
      const { data, error } = await sb.rpc('open_conversation', { other: userId });
      if (error?.message.includes('not connected')) throw new Error('Connect with this member before messaging them.');
      if (error?.message.includes('blocked')) throw new Error('You can’t message this member.');
      fail(error);
      return data as unknown as string;
    },
    async getConversation(id) {
      const me = await needUid();
      const { data } = await sb
        .from('conversations')
        .select('*, a:profiles!conversations_user_a_fkey(*), b:profiles!conversations_user_b_fkey(*)')
        .eq('id', id)
        .maybeSingle();
      if (!data) return null;
      const r = data as unknown as { id: string; user_a: string; a: Profile; b: Profile; last_message_at: string };
      return { id: r.id, other: r.user_a === me ? r.b : r.a, last_message_at: r.last_message_at, last_body: '' } as Conversation;
    },
    async listMessages(conversationId) {
      // the newest 300 (oldest first on screen)
      const { data, error } = await sb.from('messages').select('*').eq('conversation_id', conversationId).order('created_at', { ascending: false }).limit(300);
      fail(error);
      const rows = ((data ?? []) as unknown as Message[]).reverse();
      const paths = rows.map((m) => m.media_path).filter((p): p is string => Boolean(p));
      // file links and reactions at the same time
      const ids = rows.map((m) => m.id);
      const [link, me, rx] = await Promise.all([
        paths.length ? sign(paths) : Promise.resolve(() => null),
        uid(),
        ids.length
          ? sb.from('message_reactions').select('message_id, user_id, emoji').in('message_id', ids.slice(-300)).then((r) => (r.error ? [] : (r.data ?? [])))
          : Promise.resolve([]),
      ]);
      const by = new Map<string, { emoji: string; count: number; mine: boolean; who: string[] }[]>();
      for (const r of rx as { message_id: string; user_id: string; emoji: string }[]) {
        const list = by.get(r.message_id) ?? [];
        const e = list.find((x) => x.emoji === r.emoji) ?? (list.push({ emoji: r.emoji, count: 0, mine: false, who: [] }), list[list.length - 1]);
        e.count += 1;
        e.who.push(r.user_id);
        if (r.user_id === me) e.mine = true;
        by.set(r.message_id, list);
      }
      return rows.map((m) => ({ ...m, ...(m.media_path ? { media_url: link(m.media_path) } : {}), reactions: by.get(m.id) ?? [] }));
    },
    enablePush: () => enablePushNow(),
    async setAlertLevel(level) {
      const me = await needUid();
      const { error } = await sb.from('profiles').update({ alert_level: level }).eq('id', me);
      if (error && /alert_level/.test(error.message)) throw new Error('This needs a database update: run alerts.sql in Supabase.');
      fail(error);
    },
    async testPush() {
      const on = await enablePushNow();
      const token = (await sb.auth.getSession()).data.session?.access_token;
      const res = await fetch('/api/push/test', { method: 'POST', headers: { Authorization: `Bearer ${token ?? ''}` } }).catch(() => null);
      const body = (res ? await res.json().catch(() => null) : null) as { ok?: boolean; why?: string } | null;
      if (!body) return { ok: false, why: on ? 'The server didn’t answer.' : 'Couldn’t sign this phone up for notifications.' };
      return { ok: Boolean(body.ok), why: body.why || '' };
    },
    async sendMessage(conversationId, body, quote, forwarded) {
      const me = await needUid();
      let { data, error } = await sb.from('messages').insert({ conversation_id: conversationId, sender_id: me, body, ...(quote ? { quote } : {}), ...(forwarded ? { forwarded: true } : {}) }).select().single();
      if (error && forwarded && /forwarded/.test(error.message)) {
        // database without forwarding yet (forward-and-reads.sql): send it plain
        ({ data, error } = await sb.from('messages').insert({ conversation_id: conversationId, sender_id: me, body }).select().single());
      }
      if (error && quote && /quote/.test(error.message)) {
        // database without private replies yet: send it without the quote
        ({ data, error } = await sb.from('messages').insert({ conversation_id: conversationId, sender_id: me, body }).select().single());
      }
      fail(error);
      const sent = data as unknown as Message;
      ping('dm', sent.id, `/messages/${conversationId}`);
      return sent;
    },
    async sendAttachment(conversationId, a, caption, onProgress, forwarded) {
      const me = await needUid();
      const file = a.kind === 'image' ? await prepareImage(a.file, 'posts') : a.file;
      const ext = (file.name.split('.').pop() || (a.kind === 'voice' ? 'webm' : 'bin')).toLowerCase().replace(/[^a-z0-9]/g, '').slice(0, 8);
      const asFile = file instanceof File ? file : new File([file], `upload.${ext}`, { type: a.file.type });
      const r = await r2Upload('chat', asFile, onProgress, conversationId);
      let path: string;
      if (r) {
        path = `r2:${r.key}`;
      } else {
        path = `${conversationId}/${me}-${Date.now()}.${ext}`;
        await xhrUpload('chat', path, file, onProgress);
      }
      const row: Record<string, unknown> = {
        conversation_id: conversationId,
        sender_id: me,
        body: caption,
        kind: a.kind,
        media_path: path,
        file_name: a.kind === 'file' ? a.file.name.slice(0, 200) : null,
        file_size: file.size,
        duration: a.duration ?? null,
        ...(a.thumb ? { thumb: a.thumb } : {}),
        ...(forwarded ? { forwarded: true } : {}),
      };
      let { data, error } = await sb.from('messages').insert(row).select().single();
      if (error && /forwarded/.test(error.message) && row.forwarded) {
        delete row.forwarded;
        ({ data, error } = await sb.from('messages').insert(row).select().single());
      }
      if (error && /thumb/i.test(error.message) && row.thumb) {
        // Database without previews yet: save the message without one (the file is already uploaded)
        delete row.thumb;
        ({ data, error } = await sb.from('messages').insert(row).select().single());
      }
      if (error && /column|kind|media_path|schema cache/i.test(error.message)) throw new Error(NEEDS_UPDATE);
      fail(error);
      ping('dm', (data as unknown as Message).id, `/messages/${conversationId}`);
      const link = await sign([path]);
      return { ...(data as unknown as Message), media_url: link(path) };
    },
    async markGroupDelivered() {
      await sb.rpc('mark_group_delivered').then(() => {}, () => {});
    },
    async groupReceipts(messageId) {
      const { data, error } = await sb.from('group_receipts').select('user_id, delivered_at, seen_at').eq('message_id', messageId);
      return error ? null : ((data ?? []) as { user_id: string; delivered_at: string; seen_at: string | null }[]);
    },
    async markPlayed(messageId) {
      const me = await uid();
      if (!me) return;
      // ignore "already played" and a database without voice-plays.sql
      await sb.from('voice_plays').insert({ message_id: messageId, user_id: me }).then(() => {}, () => {});
    },
    async listPlays(messageId) {
      const { data, error } = await sb.from('voice_plays').select('user_id, played_at').eq('message_id', messageId).order('played_at');
      return error ? [] : ((data ?? []) as { user_id: string; played_at: string }[]);
    },
    async reactMessage(id, emoji) {
      const me = await needUid();
      const { error } = emoji
        ? await sb.from('message_reactions').upsert({ message_id: id, user_id: me, emoji })
        : await sb.from('message_reactions').delete().eq('message_id', id).eq('user_id', me);
      if (error && /message_reactions/.test(error.message)) throw new Error('Reactions in chats need a database update: run dm-reactions.sql in Supabase.');
      fail(error);
    },
    async editMessage(id, body) {
      const { error } = await sb.rpc('edit_message', { mid: id, new_body: body });
      if (error?.message.includes('too_late')) throw new Error('You can edit a message within 24 hours, or within 1 hour once it’s been seen.');
      if (error && /edit_message/.test(error.message)) throw new Error('Editing needs a database update: run edit-pin.sql in Supabase.');
      fail(error);
    },
    async deleteMessage(id) {
      const { error } = await sb.rpc('delete_message', { mid: id });
      if (error?.message.includes('not_your_message')) throw new Error('You can only delete your own messages.');
      if (error?.message.includes('too_late')) throw new Error('It’s too late to delete this for everyone.');
      fail(error);
    },
    async markRead(conversationId) {
      await sb.rpc('mark_read', { conv: conversationId });
    },
    async markDelivered() {
      await sb.rpc('mark_delivered');
    },

    async listLessons() {
      const { data, error } = await sb.rpc('course_outline');
      if (error && /course_outline/.test(error.message)) throw new Error('The Learn section needs its database update. Run supabase/learn.sql in Supabase.');
      fail(error);
      return ((data ?? []) as { id: string; phase: number; lesson_position: number; title: string; summary: string; duration: string; published: boolean; has_video: boolean; done: boolean; is_open: boolean; size_mb: number | null; section?: string | null }[]).map(
        (r) => ({ id: r.id, phase: r.phase, position: r.lesson_position, title: r.title, summary: r.summary, duration: r.duration, published: r.published, has_video: r.has_video, done: r.done, open: r.is_open, size_mb: r.size_mb ?? null, section: r.section ?? '' }),
      );
    },
    async getLesson(id) {
      const { data, error } = await sb.rpc('get_lesson', { lid: id });
      if (error) throw new Error(/members_only|banned|locked|not_found/.exec(error.message)?.[0] ?? error.message);
      const r = ((data ?? []) as { id: string; phase: number; lesson_position: number; title: string; summary: string; duration: string; video_url: string; notes: string; files: Lesson['files']; published: boolean; done: boolean; is_open: boolean; size_mb: number | null; portrait?: boolean; images?: string[] | null; section?: string | null }[])[0];
      if (!r) throw new Error('not_found');
      return { id: r.id, phase: r.phase, position: r.lesson_position, title: r.title, summary: r.summary, duration: r.duration, published: r.published, has_video: Boolean(r.video_url), done: r.done, open: r.is_open, size_mb: r.size_mb ?? null, portrait: r.portrait ?? true, images: r.images ?? [], section: r.section ?? '', video_url: r.video_url, notes: r.notes, files: r.files ?? [] };
    },
    async lessonWorkOpen(lid) {
      const { data, error } = await sb.from('lesson_work_open').select('lesson_id').eq('lesson_id', lid).maybeSingle();
      return !error && Boolean(data);
    },
    async setLessonWorkOpen(lid, open) {
      const { error } = open ? await sb.from('lesson_work_open').upsert({ lesson_id: lid }) : await sb.from('lesson_work_open').delete().eq('lesson_id', lid);
      if (error && /lesson_work/.test(error.message)) throw new Error('Lesson work needs a database update: run nov20.sql in Supabase.');
      fail(error);
    },
    async myLessonWork(lid) {
      const me = await needUid();
      const { data, error } = await sb.from('lesson_work').select('*').eq('lesson_id', lid).eq('user_id', me).maybeSingle();
      if (error) return null;
      return (data as LessonWork | null) ?? null;
    },
    async lessonWorkAll(lid) {
      const { data, error } = await sb
        .from('lesson_work')
        .select('*, student:profiles!lesson_work_user_id_fkey(id, handle, name, avatar_url, phase, phase_public, team_role, is_student, is_moderator, is_sensei)')
        .eq('lesson_id', lid)
        .order('created_at', { ascending: false });
      if (error) return [];
      return (data ?? []) as unknown as LessonWork[];
    },
    async handInLessonWork(lid, url, note) {
      const me = await needUid();
      const { error } = await sb.from('lesson_work').upsert({ lesson_id: lid, user_id: me, url, note, created_at: new Date().toISOString() }, { onConflict: 'lesson_id,user_id' });
      if (error && /lesson_work/.test(error.message)) throw new Error('Handing in work needs a database update: run nov20.sql in Supabase.');
      fail(error);
    },
    async removeLessonWork(lid) {
      const me = await needUid();
      const { error } = await sb.from('lesson_work').delete().eq('lesson_id', lid).eq('user_id', me);
      fail(error);
    },
    async setLessonDone(id, done) {
      const { error } = await sb.rpc('set_lesson_done', { lid: id, is_done: done });
      fail(error);
    },
    async saveLesson(input) {
      /* Where a lesson goes in its phase: straight after the last lesson of its
         section, or at the end of the phase. Lessons below it move down one. */
      const slot = async (selfId?: string) => {
        const { data, error } = await sb.from('lessons').select('id, position, section').eq('phase', input.phase).order('position');
        const rows = ((error ? [] : data ?? []) as { id: string; position: number; section: string | null }[]).filter((r) => r.id !== selfId);
        const sec = input.section.trim();
        const inSec = sec ? rows.filter((r) => (r.section ?? '').trim() === sec) : [];
        if (!inSec.length) return (rows.at(-1)?.position ?? 0) + 1;
        const pos = inSec[inSec.length - 1].position + 1;
        for (const r of rows.filter((x) => x.position >= pos).reverse()) await sb.from('lessons').update({ position: r.position + 1 }).eq('id', r.id);
        return pos;
      };
      const row: Record<string, unknown> = { phase: input.phase, title: input.title.trim(), summary: input.summary.trim(), duration: input.duration.trim(), video_url: input.video_url.trim(), size_mb: input.size_mb, notes: input.notes, files: input.files, published: input.published, portrait: input.portrait, images: input.images, section: input.section.trim().slice(0, 80), updated_at: new Date().toISOString() };
      if (input.id) {
        // moved to another phase or section: put it with the others
        const { data: was } = await sb.from('lessons').select('phase, section').eq('id', input.id).maybeSingle();
        const old = was as { phase: number; section?: string | null } | null;
        if (old && (old.phase !== input.phase || (old.section ?? '').trim() !== input.section.trim())) row.position = await slot(input.id);
        let { error } = await sb.from('lessons').update(row).eq('id', input.id);
        if (error && /portrait|images|section/.test(error.message)) {
          // database without these settings yet (phases.sql)
          delete row.portrait;
          delete row.images;
          delete row.section;
          ({ error } = await sb.from('lessons').update(row).eq('id', input.id));
        }
        fail(error);
        return api.getLesson(input.id);
      }
      const position = await slot();
      let { data, error } = await sb.from('lessons').insert({ ...row, position }).select('id').single();
      if (error && /portrait|images|section/.test(error.message)) {
        delete row.portrait;
        delete row.images;
        delete row.section;
        ({ data, error } = await sb.from('lessons').insert({ ...row, position }).select('id').single());
      }
      fail(error);
      return api.getLesson((data as { id: string }).id);
    },
    async deleteLesson(id) {
      const { error } = await sb.from('lessons').delete().eq('id', id);
      fail(error);
    },
    async moveLesson(id, dir) {
      const { error } = await sb.rpc('move_lesson', { lid: id, dir });
      fail(error);
    },

    async myAssignments() {
      const me = await uid();
      if (!me) return [];
      const { data, error } = await sb.from('assignments').select('*').eq('user_id', me).order('created_at', { ascending: false });
      fail(error);
      return (data ?? []) as Assignment[];
    },
    async submitAssignment(phase, kind, mediaUrl, caption) {
      const { error } = await sb.rpc('submit_assignment', { ph: phase, media_kind: kind, url: mediaUrl, note: caption });
      if (error) throw new Error(/members_only|finish_lessons|already_sent|no_media/.exec(error.message)?.[0] ?? error.message);
    },
    async getBriefs() {
      const { data } = await sb.from('phase_briefs').select('phase, brief');
      return Object.fromEntries(((data ?? []) as { phase: number; brief: string }[]).map((b) => [b.phase, b.brief]));
    },
    async saveBrief(phase, brief, items) {
      let { error } = await sb.from('phase_briefs').upsert({ phase, brief, ...(items ? { attachments: items } : {}) });
      if (error && items && /attachments/.test(error.message)) {
        ({ error } = await sb.from('phase_briefs').upsert({ phase, brief }));
        fail(error);
        throw new Error('Saved the text. Attachments need a database update: run supabase/phases.sql in Supabase.');
      }
      fail(error);
    },
    async getBriefItems() {
      const { data, error } = await sb.from('phase_briefs').select('phase, attachments');
      if (error) return {};
      return Object.fromEntries(((data ?? []) as { phase: number; attachments: BriefItem[] | null }[]).map((b) => [b.phase, b.attachments ?? []]));
    },
    async uploadBriefFile(file, onProgress) {
      const r = await r2Upload('brief', file, onProgress);
      if (r?.publicUrl) return r.publicUrl;
      // no R2: the public Supabase bucket
      const id = await needUid();
      const ext = (file.name.split('.').pop() || 'bin').toLowerCase().replace(/[^a-z0-9]/g, '').slice(0, 8);
      const path = `${id}/briefs/${Date.now()}.${ext}`;
      await xhrUpload('media', path, file, onProgress);
      return sb.storage.from('media').getPublicUrl(path).data.publicUrl;
    },
    async setTeamRole(userId, role) {
      const { error } = await sb.rpc('set_team_role', { uid: userId, role: role ?? '' });
      if (error && /function|schema cache/i.test(error.message)) throw new Error('Team roles need a database update: run supabase/team.sql in Supabase.');
      if (error?.message.includes('sensei_only')) throw new Error('Only the Grand Sensei can change the team.');
      fail(error);
    },
    async teamRoles() {
      const { data, error } = await sb.from('profiles').select('id, team_role').not('team_role', 'is', null);
      if (error) return {};
      return Object.fromEntries(((data ?? []) as { id: string; team_role: string }[]).map((r) => [r.id, r.team_role]));
    },
    async listChallenges() {
      const [{ data, error }, { data: counts }] = await Promise.all([sb.from('challenges').select('*').order('ends_at', { ascending: false }).limit(50), sb.rpc('challenge_counts')]);
      if (error) {
        if (/challenges|schema cache/.test(error.message)) return [];
        fail(error);
      }
      const n = new Map(((counts ?? []) as { challenge_id: string; entries: number }[]).map((c) => [c.challenge_id, c.entries]));
      return ((data ?? []) as Challenge[]).map((c) => ({ ...c, entries: n.get(c.id) ?? 0 }));
    },
    async listEntries(challengeId) {
      const { data, error } = await sb.from('challenge_entries').select('*, user:profiles(*)').eq('challenge_id', challengeId).order('created_at');
      fail(error);
      return (data ?? []) as ChallengeEntry[];
    },
    async submitEntry(challengeId, url) {
      const me = await needUid();
      const { error } = await sb.from('challenge_entries').upsert({ challenge_id: challengeId, user_id: me, url: url.trim(), created_at: new Date().toISOString() }, { onConflict: 'challenge_id,user_id' });
      if (error && /row-level|policy/i.test(error.message)) throw new Error('This challenge has closed.');
      fail(error);
    },
    async removeEntry(entryId) {
      const { error } = await sb.from('challenge_entries').delete().eq('id', entryId);
      fail(error);
    },
    async saveChallenge(c) {
      const row = { title: c.title.trim(), brief: c.brief.trim(), ends_at: c.ends_at };
      const { error } = c.id ? await sb.from('challenges').update(row).eq('id', c.id) : await sb.from('challenges').insert(row);
      if (error && /challenges|schema cache/.test(error.message)) throw new Error('Challenges need a database update: run supabase/challenges.sql in Supabase.');
      fail(error);
    },
    async deleteChallenge(id) {
      const { error } = await sb.from('challenges').delete().eq('id', id);
      fail(error);
    },
    async pickEntry(challengeId, entryId, note) {
      const { error } = await sb.from('challenges').update({ pick_id: entryId, pick_note: note.trim().slice(0, 300) }).eq('id', challengeId);
      fail(error);
    },
    async challengeStats() {
      const { data, error } = await sb.rpc('challenge_stats');
      if (error) return [];
      return (data ?? []) as ChallengeStat[];
    },
    async listProjects(phase) {
      const { data, error } = await sb.from('posts').select(POST_SELECT).eq('assignment_phase', phase).order('created_at', { ascending: false }).limit(60);
      fail(error);
      return decorate((data ?? []) as unknown as Post[]);
    },
    async requestPhase(phase) {
      const { error } = await sb.rpc('request_phase', { ph: phase });
      if (error?.message.includes('already_placed')) throw new Error('Your phase is already confirmed. Ask the Grand Sensei if it needs to change.');
      if (error && /function|schema cache/i.test(error.message)) throw new Error('Phase check needs a database update: run supabase/phases.sql in Supabase.');
      fail(error);
    },
    async phaseRequests() {
      const { data, error } = await sb.rpc('phase_requests');
      if (error) return [];
      return (data ?? []) as PhaseRequest[];
    },
    async setStudentPhase(userId, phase) {
      const { error } = await sb.rpc('set_student_phase', { uid: userId, ph: phase });
      fail(error);
    },
    async reviewQueue() {
      const { data, error } = await sb
        .from('assignments')
        .select('*, student:profiles!assignments_user_id_fkey(*)')
        .order('created_at', { ascending: true })
        .limit(200);
      fail(error);
      const rows = (data ?? []) as Assignment[];
      // waiting first, oldest first; then the latest reviewed
      return [...rows.filter((r) => r.status === 'pending'), ...rows.filter((r) => r.status !== 'pending').reverse()];
    },
    async reviewAssignment(id, approve, note) {
      const { error } = await sb.rpc('review_assignment', { aid: id, approve, note });
      fail(error);
    },
    async claimDevice(token, label) {
      const { error } = await sb.rpc('claim_device', { tok: token, lbl: label });
      fail(error);
    },
    async checkDevice(token) {
      const { data, error } = await sb.rpc('check_device', { tok: token });
      // database not updated yet, or offline: don't sign anyone out
      if (error) return true;
      return Boolean(data);
    },
    async teamDevices() {
      const { data, error } = await sb.rpc('team_devices');
      fail(error);
      return (data ?? []) as DeviceRow[];
    },
    async banUser(userId, on) {
      const { error } = await sb.rpc('ban_user', { uid: userId, on_: on });
      if (error && /ban_user/.test(error.message) && /function/i.test(error.message)) throw new Error('Run supabase/admin.sql in Supabase first.');
      fail(error);
    },
    async removeUser(userId) {
      const { error } = await sb.rpc('remove_user', { uid: userId });
      if (error && /remove_user/.test(error.message) && /function/i.test(error.message)) throw new Error('Run supabase/admin.sql in Supabase first.');
      fail(error);
    },
    async resetMemberId(userId) {
      const { data, error } = await sb.rpc('reset_member_id', { uid: userId });
      fail(error);
      return String(data ?? '');
    },

    async groupInfo(gid) {
      if (gid) {
        const { data, error } = await sb.rpc('grp_info', { gid });
        if (error) return null;
        return ((data ?? []) as GroupInfo[])[0] ?? null;
      }
      const [{ data, error }, { data: g }] = await Promise.all([sb.rpc('group_info'), sb.from('group_settings').select('*').eq('id', 1).maybeSingle()]);
      if (error) return null;
      const r = ((data ?? []) as GroupInfo[])[0];
      const row = g as { photo_url?: string | null; pinned_by?: string | null; pinned_at?: string | null } | null;
      return r ? { ...r, photo_url: row?.photo_url ?? null, pinned_by: row?.pinned_by ?? null, pinned_at: row?.pinned_at ?? null } : null;
    },
    async listGroupMessages(gid) {
      const me = await uid();
      // only the parts of the sender a chat shows (not their bio, links and skills)
      const FULL = '*, sender:profiles!group_messages_sender_id_fkey(*)';
      const SLIM = '*, sender:profiles!group_messages_sender_id_fkey(id, handle, name, avatar_url, phase, phase_public, team_role, is_student, is_moderator, is_sensei)';
      // (typed as the full select: the rows are read as GroupMessage below either way)
      const pick = (sel: string) => () => sb.from('group_messages').select(sel as typeof FULL).order('created_at', { ascending: false }).limit(200);
      let q = pick(SLIM);
      let { data, error } = await (gid ? q().eq('group_id', gid) : q().is('group_id', null));
      // a database without team roles yet
      if (error && /team_role|phase_public/.test(error.message)) {
        q = pick(FULL);
        ({ data, error } = await (gid ? q().eq('group_id', gid) : q().is('group_id', null)));
      }
      // database without your own groups yet (groups.sql): everything is the community group
      if (error && !gid && /group_id/.test(error.message)) ({ data, error } = await q());
      if (error && /group_messages/.test(error.message)) throw new Error('The group needs its database update. Run supabase/group.sql in Supabase.');
      fail(error);
      const rows = ((data ?? []) as GroupMessage[]).reverse();
      const ids = rows.map((r) => r.id);
      // reactions and file links at the same time
      const pollIds = rows.filter((r) => (r.kind as string) === 'poll').map((r) => r.id);
      const [{ data: rx }, link, votes] = await Promise.all([
        ids.length ? sb.from('group_reactions').select('message_id, user_id, emoji').in('message_id', ids) : Promise.resolve({ data: [] as unknown[] }),
        sign(rows.map((r) => r.media_path).filter((p): p is string => Boolean(p))),
        pollIds.length
          ? sb.from('poll_votes').select('message_id, user_id, option').in('message_id', pollIds).then((r) => (r.error ? [] : (r.data ?? [])))
          : Promise.resolve([]),
      ]);
      const votesBy = new Map<string, { option: number; user_id: string }[]>();
      for (const v of votes as { message_id: string; user_id: string; option: number }[]) votesBy.set(v.message_id, [...(votesBy.get(v.message_id) ?? []), { option: v.option, user_id: v.user_id }]);
      const by = new Map<string, { emoji: string; count: number; mine: boolean; who: string[] }[]>();
      for (const r of (rx ?? []) as { message_id: string; user_id: string; emoji: string }[]) {
        const list = by.get(r.message_id) ?? [];
        const e = list.find((x) => x.emoji === r.emoji) ?? (list.push({ emoji: r.emoji, count: 0, mine: false, who: [] }), list[list.length - 1]);
        e.count += 1;
        e.who.push(r.user_id);
        if (r.user_id === me) e.mine = true;
        by.set(r.message_id, list);
      }
      return rows.map((r) => ({ ...r, conversation_id: gid ? `g:${gid}` : 'group', media_url: r.media_path ? link(r.media_path) : null, reactions: by.get(r.id) ?? [], votes: votesBy.get(r.id) ?? [] }));
    },
    async groupPreview() {
      // everything at once: last message, unread count, name and picture
      const q = () => sb.from('group_messages').select('body, kind, file_name, deleted_at, created_at, sender:profiles!group_messages_sender_id_fkey(name)').order('created_at', { ascending: false }).limit(1);
      const [last1, { data: n }, { data: info }, { data: g }] = await Promise.all([
        q().is('group_id', null).then(async (r) => (r.error && /group_id/.test(r.error.message) ? await q() : r)),
        sb.rpc('group_unread'),
        sb.rpc('group_info'),
        sb.from('group_settings').select('name, photo_url').eq('id', 1).maybeSingle(),
      ]);
      const i = ((info ?? []) as { name?: string | null }[])[0];
      const row = g as { name?: string | null; photo_url?: string | null } | null;
      const name = row?.name || i?.name || 'Dojo group';
      const photo_url = row?.photo_url ?? null;
      if (last1.error) {
        // still show the group in Messages; opening it shows what's wrong
        console.warn('[connect] group preview', last1.error.message);
        return { name, photo_url, text: 'Tap to open', at: '', unread: 0 };
      }
      const r = ((last1.data ?? []) as unknown as { body: string; kind: string; file_name?: string | null; deleted_at: string | null; created_at: string; sender: { name: string } | null }[])[0];
      if (!r) return { name, photo_url, text: 'No messages yet', at: '', unread: 0 };
      const text = r.kind === 'join' ? `${r.sender?.name ?? 'Someone'} joined the group` : r.kind === 'pin' ? `${r.sender?.name ?? 'Someone'} pinned a message` : `${r.sender?.name ?? 'Someone'}: ${preview(r)}`;
      return { name, photo_url, text, at: r.created_at, unread: Number(n ?? 0) };
    },
    async sendGroupSpecial(kind, body, gid) {
      const me = await needUid();
      const { data, error } = await sb
        .from('group_messages')
        .insert({ ...(gid ? { group_id: gid } : {}), sender_id: me, body, kind })
        .select('*, sender:profiles!group_messages_sender_id_fkey(*)')
        .single();
      if (error?.message.includes('team_only')) throw new Error('Only the team can post polls and live classes here.');
      if (error && /kind_check|poll|live/.test(error.message)) throw new Error('Polls and live classes need a database update: run polls-live.sql in Supabase.');
      fail(error);
      ping('group', (data as GroupMessage).id, gid ? `/messages/g/${gid}` : '/messages/group');
      return { ...(data as GroupMessage), conversation_id: gid ? `g:${gid}` : 'group', reactions: [], votes: [] };
    },
    async votePoll(messageId, options) {
      const me = await needUid();
      const { error: e1 } = await sb.from('poll_votes').delete().eq('message_id', messageId).eq('user_id', me);
      if (e1 && /poll_votes/.test(e1.message)) throw new Error('Polls need a database update: run polls-live.sql in Supabase.');
      fail(e1);
      if (!options.length) return;
      const { error } = await sb.from('poll_votes').insert(options.map((option) => ({ message_id: messageId, user_id: me, option })));
      fail(error);
    },
    async sendGroupMessage(body, replyTo, forwarded, gid) {
      const me = await needUid();
      const sel = '*, sender:profiles!group_messages_sender_id_fkey(*)';
      const g = gid ? { group_id: gid } : {};
      let { data, error } = await sb.from('group_messages').insert({ ...g, sender_id: me, body, kind: 'text', reply_to: replyTo ?? null, ...(forwarded ? { forwarded: true } : {}) }).select(sel).single();
      if (error && forwarded && /forwarded/.test(error.message)) ({ data, error } = await sb.from('group_messages').insert({ ...g, sender_id: me, body, kind: 'text', reply_to: replyTo ?? null }).select(sel).single());
      if (error && /row-level|policy/i.test(error.message)) throw new Error('You can’t send messages in the group right now.');
      fail(error);
      ping('group', (data as GroupMessage).id, gid ? `/messages/g/${gid}` : '/messages/group');
      return { ...(data as GroupMessage), conversation_id: gid ? `g:${gid}` : 'group', reactions: [] };
    },
    async sendGroupAttachment(a, caption, replyTo, onProgress, forwarded, gid) {
      const me = await needUid();
      const file = a.kind === 'image' ? await prepareImage(a.file, 'posts') : a.file;
      const ext = (file.name.split('.').pop() || (a.kind === 'voice' ? 'webm' : 'bin')).toLowerCase().replace(/[^a-z0-9]/g, '').slice(0, 8);
      const asFile = file instanceof File ? file : new File([file], `upload.${ext}`, { type: a.file.type });
      const r = await r2Upload('group', asFile, onProgress);
      let path: string;
      if (r) path = `r2:${r.key}`;
      else {
        path = `group/${me}-${Date.now()}.${ext}`;
        await xhrUpload('chat', path, file, onProgress);
      }
      const row: Record<string, unknown> = { ...(gid ? { group_id: gid } : {}), sender_id: me, body: caption, kind: a.kind, media_path: path, file_size: file.size, duration: a.duration ?? null, thumb: a.thumb ?? null, reply_to: replyTo ?? null, ...(a.kind === 'file' ? { file_name: a.file.name.slice(0, 200) } : {}), ...(forwarded ? { forwarded: true } : {}) };
      const sel = '*, sender:profiles!group_messages_sender_id_fkey(*)';
      let { data, error } = await sb.from('group_messages').insert(row).select(sel).single();
      if (error && /forwarded/.test(error.message) && row.forwarded) {
        delete row.forwarded;
        ({ data, error } = await sb.from('group_messages').insert(row).select(sel).single());
      }
      if (error && /row-level|policy/i.test(error.message)) throw new Error('You can’t send messages in the group right now.');
      if (error && /file_name|kind_check/.test(error.message)) throw new Error('Documents need a database update: run supabase/group-files.sql in Supabase.');
      fail(error);
      ping('group', (data as GroupMessage).id, gid ? `/messages/g/${gid}` : '/messages/group');
      const link = await sign([path]);
      return { ...(data as GroupMessage), conversation_id: gid ? `g:${gid}` : 'group', media_url: link(path), reactions: [] };
    },
    async editGroupMessage(id, body) {
      const { error } = await sb.rpc('edit_group_message', { mid: id, new_body: body });
      if (error?.message.includes('too_late')) throw new Error('You can edit a message within 24 hours, or within 1 hour once it’s been seen.');
      if (error && /edit_group_message/.test(error.message)) throw new Error('Editing needs a database update: run edit-pin.sql in Supabase.');
      fail(error);
    },
    async addLiveRecording(mid, video, onLearn) {
      const { error } = await sb.rpc('add_live_recording', { mid, video, on_learn: onLearn });
      if (error && /add_live_recording|live_recordings/.test(error.message)) throw new Error('Recordings need a database update: run live-recordings.sql in Supabase.');
      if (error?.message.includes('team_only')) throw new Error('Only the team can add recordings.');
      if (error?.message.includes('bad_link')) throw new Error('Paste a YouTube link.');
      fail(error);
    },
    async listLiveRecordings() {
      const { data, error } = await sb.from('live_recordings').select('message_id, group_id, title, video, held_at, on_learn').eq('on_learn', true).order('held_at', { ascending: false }).limit(100);
      if (error) return [];
      return (data ?? []) as LiveRecording[];
    },
    async getLiveRecording(mid) {
      const { data, error } = await sb.from('live_recordings').select('message_id, group_id, title, video, held_at, on_learn').eq('message_id', mid).maybeSingle();
      if (error) return null;
      return (data as LiveRecording | null) ?? null;
    },
    async deleteGroupMessage(id) {
      const { error } = await sb.rpc('delete_group_message', { mid: id });
      if (error?.message.includes('not_your_message')) throw new Error('You can only delete your own messages.');
      if (error?.message.includes('too_late')) throw new Error('It’s too late to delete this for everyone.');
      fail(error);
    },
    async reactGroup(id, emoji) {
      const me = await needUid();
      const { error } = emoji
        ? await sb.from('group_reactions').upsert({ message_id: id, user_id: me, emoji })
        : await sb.from('group_reactions').delete().eq('message_id', id).eq('user_id', me);
      fail(error);
    },
    async groupLastRead(gid) {
      const me = await uid();
      if (!me) return null;
      if (gid) {
        const { data } = await sb.from('group_people').select('last_read_at, added_at').eq('group_id', gid).eq('user_id', me).maybeSingle();
        const r = data as { last_read_at: string | null; added_at: string } | null;
        return r ? (r.last_read_at ?? r.added_at) : null;
      }
      const { data } = await sb.from('group_reads').select('last_read_at').eq('user_id', me).maybeSingle();
      return (data as { last_read_at: string } | null)?.last_read_at ?? null;
    },
    async groupReaders(gid) {
      const { data, error } = gid ? await sb.rpc('grp_readers', { gid }) : await sb.rpc('group_readers');
      // not set up yet (group-reads.sql): no counts, nothing breaks
      if (error) return [];
      return ((data ?? []) as { user_id: string; name: string; avatar_url: string | null; last_read_at: string }[]).map((r) => ({ id: r.user_id, name: r.name, avatar_url: r.avatar_url, read_at: r.last_read_at }));
    },
    async markGroupRead(gid) {
      const me = await uid();
      if (!me) return;
      if (gid) {
        await sb.rpc('grp_mark_read', { gid });
        return;
      }
      // also marks when other people's messages were first seen (group-update.sql)
      const { error } = await sb.rpc('mark_group_read');
      if (error) await sb.from('group_reads').upsert({ user_id: me, last_read_at: new Date().toISOString() });
    },
    async setGroupSettings(s, gid) {
      if (gid) {
        const { data, error } = await sb.from('groups').update(s).eq('id', gid).select('id');
        fail(error);
        if (!data?.length) throw new Error('Only the Grand Sensei can change this group.');
        return;
      }
      const { data, error } = await sb.from('group_settings').update(s).eq('id', 1).select('id');
      fail(error);
      // nothing changed means the database didn't allow it: say so instead of pretending it saved
      if (!data?.length) throw new Error('Couldn’t save the group settings. Only the Grand Sensei and moderators can change them.');
    },
    async groupMembers(gid) {
      if (gid) {
        const { data, error } = await sb.rpc('grp_members', { gid });
        fail(error);
        return (data ?? []) as Profile[];
      }
      const { data, error } = await sb.rpc('group_members');
      if (!error) return (data ?? []) as Profile[];
      // database without the member list yet
      const r = await sb.from('profiles').select('*').or('is_student.eq.true,is_sensei.eq.true,is_moderator.eq.true').order('name').limit(1000);
      fail(r.error);
      return (r.data ?? []) as Profile[];
    },
    async groupStatus(gid) {
      if (gid) return 'none';
      const { data, error } = await sb.rpc('my_group_status');
      if (error) return 'member';
      return data as 'member' | 'removed' | 'banned' | 'none';
    },
    async rejoinGroup() {
      const { error } = await sb.rpc('rejoin_group');
      if (error?.message.includes('banned_from_group')) throw new Error('You can’t join the group right now.');
      fail(error);
    },
    async removeFromGroup(userId, ban, gid) {
      if (gid) {
        const { error } = await sb.rpc('grp_remove', { gid, uid: userId });
        fail(error);
        return;
      }
      const { error } = await sb.rpc('remove_from_group', { uid: userId, ban });
      if (error && /remove_from_group/.test(error.message)) throw new Error('Run supabase/admin.sql in Supabase first.');
      fail(error);
    },
    async addToGroup(userId, gid) {
      if (gid) {
        const { error } = await sb.rpc('grp_add', { gid, uids: [userId] });
        fail(error);
        return;
      }
      const { error } = await sb.rpc('add_to_group', { uid: userId });
      fail(error);
    },
    async groupRemoved(gid) {
      if (gid) return [];
      const { data, error } = await sb.from('group_removed').select('banned, profile:profiles!group_removed_user_id_fkey(*)').order('at', { ascending: false });
      if (error) return [];
      return ((data ?? []) as unknown as { banned: boolean; profile: Profile }[]).filter((r) => r.profile);
    },
    async muteInGroup(userId, hours, gid) {
      if (gid) {
        const { error } = await sb.rpc('grp_mute', { gid, uid: userId, hours });
        fail(error);
        return;
      }
      const me = await needUid();
      const { error } = hours > 0
        ? await sb.from('group_mutes').upsert({ user_id: userId, until: new Date(Date.now() + hours * 3600_000).toISOString(), by: me })
        : await sb.from('group_mutes').delete().eq('user_id', userId);
      fail(error);
    },

    /* Pinned chats (pins.sql); on this phone only until that's run */
    async listPins() {
      const me = await uid();
      if (!me) return [];
      const { data, error } = await sb.from('chat_pins').select('chat').eq('user_id', me).order('pinned_at');
      if (!error) return ((data ?? []) as { chat: string }[]).map((r) => r.chat);
      try {
        return JSON.parse(localStorage.getItem(`cx-pins-${me}`) || '[]') as string[];
      } catch {
        return [];
      }
    },
    async setPin(chat, on) {
      const me = await needUid();
      const { error } = on ? await sb.from('chat_pins').insert({ user_id: me, chat }) : await sb.from('chat_pins').delete().eq('user_id', me).eq('chat', chat);
      if (error?.message.includes('pin_limit')) throw new Error('You can pin up to 5 chats.');
      if (error && /duplicate/i.test(error.message)) return;
      if (error && /chat_pins/.test(error.message)) {
        // database without pins yet: keep them on this phone
        const key = `cx-pins-${me}`;
        let list: string[] = [];
        try {
          list = JSON.parse(localStorage.getItem(key) || '[]') as string[];
        } catch {
          /* none */
        }
        list = list.filter((c) => c !== chat);
        if (on) list.push(chat);
        localStorage.setItem(key, JSON.stringify(list));
        return;
      }
      fail(error);
    },
    /* Your own groups (groups.sql) */
    async myGroups() {
      const { data, error } = await sb.rpc('my_groups');
      if (error) return [];
      return ((data ?? []) as { id: string; name: string; photo_url: string | null; last_body: string | null; last_kind: string | null; last_file: string | null; last_deleted: boolean | null; last_sender: string | null; last_at: string | null; unread: number; created_at: string }[]).map((r) => ({
        id: r.id,
        name: r.name,
        photo_url: r.photo_url,
        text: !r.last_kind ? 'No messages yet' : r.last_kind === 'join' ? `${r.last_sender ?? 'Someone'} joined the group` : r.last_kind === 'pin' ? `${r.last_sender ?? 'Someone'} pinned a message` : `${r.last_sender ?? 'Someone'}: ${preview({ body: r.last_body ?? '', kind: r.last_kind, deleted_at: r.last_deleted ? 'x' : null, file_name: r.last_file } as never)}`,
        at: r.last_at ?? r.created_at,
        unread: Number(r.unread ?? 0),
      }));
    },
    async createGroup(name, photoUrl) {
      const { data, error } = await sb.rpc('create_group', { gname: name, photo: photoUrl ?? null });
      if (error && /create_group/.test(error.message) && /function/i.test(error.message)) throw new Error('Run supabase/groups.sql in Supabase first.');
      if (error?.message.includes('sensei_only')) throw new Error('Only the Grand Sensei can create groups.');
      fail(error);
      return String(data);
    },
    async deleteGroup(gid) {
      const { error } = await sb.rpc('delete_group', { gid });
      fail(error);
    },
    async addPeopleToGroup(gid, userIds) {
      const { data, error } = await sb.rpc('grp_add', { gid, uids: userIds });
      fail(error);
      return Number(data ?? 0);
    },
    async leaveGroup(gid) {
      const me = await needUid();
      const { error } = await sb.rpc('grp_remove', { gid, uid: me });
      fail(error);
    },
    async createInvite(gid, message) {
      const { data, error } = await sb.rpc('create_group_invite', { gid, msg: message });
      fail(error);
      return String(data);
    },
    async getInvite(token) {
      const { data, error } = await sb.rpc('group_invite', { t: token });
      fail(error);
      const r = ((data ?? []) as { group_id: string; name: string; photo_url: string | null; message: string; expires_at: string; members: number; sender: string | null; expired: boolean; joined: boolean }[])[0];
      return r ? { gid: r.group_id, name: r.name, photo_url: r.photo_url, message: r.message, expires_at: r.expires_at, members: r.members, sender: r.sender, expired: r.expired, joined: r.joined } : null;
    },
    async joinInvite(token) {
      const { data, error } = await sb.rpc('join_group_invite', { t: token });
      if (error?.message.includes('invite_expired')) throw new Error('This invite link has expired. Ask the Grand Sensei for a new one.');
      if (error?.message.includes('invite_not_found')) throw new Error('This invite link isn’t valid.');
      if (error?.message.includes('members_only')) throw new Error('Groups are for Motion Dojo students. Sign in with your student ID first.');
      fail(error);
      return String(data);
    },

    async report(target, id, reason) {
      const me = await needUid();
      const { error } = await sb.from('reports').insert({ reporter_id: me, target_type: target, target_id: id, reason });
      fail(error);
    },
    async setBlock(userId, on) {
      const me = await needUid();
      const { error } = on
        ? await sb.from('blocks').upsert({ blocker_id: me, blocked_id: userId })
        : await sb.from('blocks').delete().eq('blocker_id', me).eq('blocked_id', userId);
      fail(error);
    },
    async listStatuses() {
      const me = await uid();
      if (!me) return [];
      const { data, error } = await sb
        .from('statuses')
        .select('*, author:profiles!statuses_author_id_fkey(*)')
        .gt('expires_at', new Date().toISOString())
        .order('created_at');
      if (error && /statuses|schema cache/.test(error.message)) return [];
      fail(error);
      const rows = (data ?? []) as unknown as Status[];
      if (!rows.length) return [];
      const ids = rows.map((r) => r.id);
      const { data: v } = await sb.from('status_views').select('status_id, user_id, liked, reaction, seen_at').in('status_id', ids);
      const views = (v ?? []) as { status_id: string; user_id: string; liked: boolean; reaction: string | null; seen_at: string }[];
      return rows.map((r) => {
        const mine = views.find((x) => x.status_id === r.id && x.user_id === me);
        const own = r.author_id === me;
        return {
          ...r,
          seen: own || Boolean(mine),
          liked: Boolean(mine?.liked),
          reaction: mine?.reaction ?? null,
          ...(own
            ? (() => {
                const seen = views.filter((x) => x.status_id === r.id && x.user_id !== me);
                return { views: seen.length, likes: seen.filter((x) => x.liked).length, last_view: seen.reduce<string | null>((a, x) => (!a || x.seen_at > a ? x.seen_at : a), null) };
              })()
            : {}),
        };
      });
    },
    async postStatus(input) {
      const me = await needUid();
      let { data, error } = await sb.from('statuses').insert({ ...input, author_id: me }).select('*, author:profiles!statuses_author_id_fkey(*)').single();
      if (error && /font/.test(error.message)) {
        // database without fonts yet: post it in the default font
        const { font, ...rest } = input;
        void font;
        ({ data, error } = await sb.from('statuses').insert({ ...rest, author_id: me }).select('*, author:profiles!statuses_author_id_fkey(*)').single());
      }
      if (error && /statuses|schema cache/.test(error.message)) throw new Error('Status needs a database update: run status.sql in Supabase.');
      if (error?.message.includes('row-level security')) throw new Error('Only the Grand Sensei can post a status.');
      fail(error);
      const made = data as unknown as Status;
      ping('status', made.id, '/status');
      return { ...made, seen: true, liked: false, reaction: null, views: 0 };
    },
    async deleteStatus(id) {
      const { error } = await sb.from('statuses').delete().eq('id', id);
      fail(error);
    },
    async seeStatus(id) {
      const me = await uid();
      if (!me) return;
      // first view only: a like or reaction already made stays
      await sb.from('status_views').upsert({ status_id: id, user_id: me }, { onConflict: 'status_id,user_id', ignoreDuplicates: true }).then(() => {}, () => {});
    },
    async likeStatus(id, on) {
      const me = await needUid();
      const { error } = await sb.from('status_views').upsert({ status_id: id, user_id: me, liked: on }, { onConflict: 'status_id,user_id' });
      fail(error);
    },
    async reactStatus(id, emoji) {
      const me = await needUid();
      const { error } = await sb.from('status_views').upsert({ status_id: id, user_id: me, reaction: emoji }, { onConflict: 'status_id,user_id' });
      fail(error);
    },
    async statusViewers(id) {
      const me = await uid();
      const { data, error } = await sb.from('status_views').select('seen_at, liked, reaction, user:profiles!status_views_user_id_fkey(*)').eq('status_id', id).order('seen_at', { ascending: false });
      fail(error);
      return ((data ?? []) as unknown as StatusViewer[]).filter((r) => r.user && r.user.id !== me);
    },
    async replyStatus(st, body) {
      const cid = await api.openConversation(st.author_id);
      const text = st.body || (st.kind === 'image' ? 'Photo' : st.kind === 'video' ? 'Video' : 'Status');
      const quote = JSON.stringify({ name: 'Status', text: text.slice(0, 200), dm: true, status: { kind: st.kind, img: st.kind === 'image' ? st.media_url : null, bg: st.bg } });
      await api.sendMessage(cid, body, quote);
    },
    async isBlocked(userId) {
      const me = await uid();
      if (!me) return false;
      const { data } = await sb.from('blocks').select('blocked_id').eq('blocker_id', me).eq('blocked_id', userId).maybeSingle();
      return Boolean(data);
    },
  };
  return api;
}

export type { ProfileInput };
