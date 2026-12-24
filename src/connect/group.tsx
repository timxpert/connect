'use client';
/* The Dojo group: one chat for every student and the team.
   Text, photos, videos (made smaller before sending), voice notes, replies
   and reactions. The team can pin a message, remove any message, mute a
   student for a while and switch the group to announcements only. */

import React, { createContext, useCallback, useContext, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { useConnect } from './context';
import { peek } from './cache';
import { useDragToClose } from './drag';
import { navigate, to } from './router';
import { useOnline, useOnlineSet } from './presence';
import { play } from './sounds';
import { compressVideo, MAX_VIDEO_SECONDS, videoSeconds } from './compress';
import { TypingBubble, AttachSheet, Bubble, canUnsend, TOO_LATE, clock, dayLabel, kindOf, openFile, loadDownloaded, makeThumb, MAX_VOICE_SECONDS, rememberDownloaded, saveToPhone, SendPreview, Viewer, type Picked } from './chat';
import { ForwardSheet } from './forward';
import { MessageField, plainText, smartChange, useDraft } from './format';
import { EmojiButton, EmojiSheet } from './emoji';
import { specialLine } from './special';
import { StudyNudge } from './learning';
import { LiveCard, LiveSheet, PollCard, PollSheet } from './polls-live';
import { typingLine, useTyping, useTypingRoom, useTypingSender } from './typing';
import type { Attachment, GroupHistory, GroupInfo, GroupInvite, GroupMessage, GroupReader, Message, Profile } from './types';
import { A, Avatar, BeltBadge, Empty, Icon, Loading, SenseiBadge, TeamRole } from './ui';
import { coalesce } from './coalesce';
import { useHidden } from './hidden';

const MAX_FILE = 50 * 1024 * 1024;
const EMOJI = ['👍', '❤️', '😂', '🔥', '👏', '🙏'];
const HISTORY: [GroupHistory, string][] = [
  ['all', 'Everything'],
  ['14d', 'The last 14 days'],
  ['100', 'The last 100 messages'],
  ['none', 'Only messages after they join'],
];

/* One screen serves every group: the community group (no id) and the Grand
   Sensei's own groups. GroupScope says which; useGroup() hands out an api
   whose group calls go to that group, so the screens below don't change. */
const GroupScope = createContext<string | null>(null);
// where the group id goes in each call (after the call's own arguments)
const ARITY: Record<string, number> = {
  groupInfo: 0, listGroupMessages: 0, sendGroupMessage: 3, sendGroupAttachment: 5, markGroupRead: 0, groupLastRead: 0, groupReaders: 0,
  setGroupSettings: 1, groupMembers: 0, groupStatus: 0, removeFromGroup: 2, addToGroup: 1, groupRemoved: 0, muteInGroup: 2,
};
type Api = ReturnType<typeof useConnect>['api'];
function scopedApi(api: Api, gid: string): Api {
  return new Proxy(api, {
    get(target, prop: string | symbol) {
      const fn = Reflect.get(target, prop) as unknown;
      if (typeof fn !== 'function') return fn;
      const name = String(prop);
      if (name === 'subscribe')
        return (table: string, filter: string, cb: (c: { event: string; row: Record<string, unknown> }) => void) =>
          table === 'group_messages'
            ? target.subscribe('group_messages', `group_id=eq.${gid}`, cb)
            : table === 'group_settings'
              ? target.subscribe('groups', `id=eq.${gid}`, cb)
              : target.subscribe(table as 'group_reactions', filter, cb);
      if (name in ARITY)
        return (...args: unknown[]) => {
          const a = args.slice(0, ARITY[name]);
          while (a.length < ARITY[name]) a.push(undefined);
          return (fn as (...x: unknown[]) => unknown).apply(target, [...a, gid]);
        };
      return (fn as (...x: unknown[]) => unknown).bind(target);
    },
  });
}
export function groupPath(gid: string | null) {
  return gid ? `/messages/g/${gid}` : '/messages/group';
}
type Scope = ReturnType<typeof useConnect> & { api: Api; gid: string | null; team: boolean; base: string; last: <T>(name: string) => T | undefined };
function useGroup(): Scope {
  const c = useConnect();
  const gid = useContext(GroupScope);
  const api: Api = useMemo(() => (gid ? scopedApi(c.api, gid) : c.api), [c.api, gid]);
  // In your own groups only the Grand Sensei runs things; in the community group the whole team does
  const team = Boolean(gid ? c.me?.is_sensei : c.me?.is_sensei || c.me?.is_moderator);
  function last<T>(name: string): T | undefined {
    return gid ? peek<T>(name, gid) : peek<T>(name);
  }
  return { ...c, api, gid, team, base: groupPath(gid), last };
}

const snippet = (m: GroupMessage) =>
  m.deleted_at ? 'Deleted message' : m.kind === 'voice' ? 'Voice message' : m.kind === 'image' ? m.body || 'Photo' : m.kind === 'video' ? m.body || 'Video' : m.kind === 'file' ? m.body || m.file_name || 'Document' : (specialLine(m.kind, m.body) ?? plainText(m.body));

/** "Ada, Tunde, Kemi, You": the people in the group, for the header */
function memberNames(people: Profile[], me: string) {
  if (!people.length) return '';
  const others = people
    .filter((p) => p.id !== me)
    .sort((a, b) => Number(b.is_sensei || b.is_moderator) - Number(a.is_sensei || a.is_moderator) || a.name.localeCompare(b.name))
    .map((p) => p.name.trim().split(/\s+/)[0]);
  return [...others.slice(0, 30), 'You'].join(', ');
}

/** The name over a group message, with the Grand Sensei's crowns or a team member's role */
function whoLine(m: GroupMessage): { name: string; badge?: React.ReactNode } {
  const name = m.sender?.name ?? 'Member';
  if (m.sender?.is_sensei) return { name, badge: <SenseiBadge /> };
  // students: their belt, and a team member's role after it
  const belt = m.sender?.is_student ? <BeltBadge p={m.sender} small /> : null;
  if (m.sender?.team_role)
    return {
      name,
      badge: (
        <>
          {belt}
          <TeamRole role={m.sender.team_role} />
        </>
      ),
    };
  return { name, badge: belt };
}

export function GroupChat({ gid = null }: { gid?: string | null }) {
  return (
    <GroupScope.Provider value={gid}>
      <GroupChatInner />
    </GroupScope.Provider>
  );
}

function GroupChatInner() {
  const { api, me, signedIn, toast, ask, team, base, gid, last } = useGroup();
  const [info, setInfo] = useState<GroupInfo | null | undefined>(() => last<GroupInfo | null>('groupInfo'));
  const [msgs, setMsgs] = useState<GroupMessage[]>(() => last<GroupMessage[]>('listGroupMessages') ?? []);
  // name and messages appear together: wait for the messages unless we have them from last time
  const [ready, setReady] = useState(() => last<GroupMessage[]>('listGroupMessages') !== undefined);
  const [local, setLocal] = useState<GroupMessage[]>([]);
  const [draft, setDraft] = useDraft(gid ? `g:${gid}` : 'group');
  // "Tunde is typing…"
  const room = gid ? `g:${gid}` : 'g:main';
  const chatKey = gid ? `g:${gid}` : 'group';
  useTypingRoom(api, room, me?.id);
  useTypingSender(api, room, chatKey, me, draft);
  const typers = useTyping(chatKey);
  const [replyTo, setReplyTo] = useState<GroupMessage | null>(null);
  const [held, setHeld] = useState<GroupMessage | null>(null);
  const { hidden, hide } = useHidden(me?.id);
  // + : any emoji as a reaction
  const [rxMore, setRxMore] = useState<GroupMessage | null>(null);
  const [forwarding, setForwarding] = useState<GroupMessage | null>(null);
  const [readers, setReaders] = useState<GroupReader[]>([]);
  const [seenOf, setSeenOf] = useState<GroupMessage | null>(null);
  const [menu, setMenu] = useState(false);
  const [rec, setRec] = useState<{ start: number; secs: number } | null>(null);
  const [picked, setPicked] = useState<Picked[]>([]);
  const [caption, setCaption] = useState('');
  const [downloaded, setDownloaded] = useState<Set<string>>(() => new Set());
  const [viewing, setViewing] = useState<GroupMessage | null>(null);
  const [error, setError] = useState('');
  const [people, setPeople] = useState<Profile[]>([]);
  // editing one of my messages
  const [editing, setEditing] = useState<GroupMessage | null>(null);
  // who reacted to a message
  const [rxOf, setRxOf] = useState<GroupMessage | null>(null);
  // the team making a poll or a live class
  const [making, setMaking] = useState<'poll' | 'live' | 'call' | null>(null);

  const [caret, setCaret] = useState(0);
  const placeCaret = useRef<number | null>(null);
  const end = useRef<HTMLLIElement>(null);
  const box = useRef<HTMLTextAreaElement>(null);
  const fileInput = useRef<HTMLInputElement>(null);
  const [attach, setAttach] = useState(false);
  const recorder = useRef<{ mr: MediaRecorder; chunks: Blob[]; stream: MediaStream; cancel: boolean } | null>(null);
  const heldSheet = useDragToClose<HTMLDivElement>(() => setHeld(null), Boolean(held));
  useEffect(() => setDownloaded(loadDownloaded()), []);

  // after picking a mention, put the cursor right after it
  useEffect(() => {
    const pos = placeCaret.current;
    if (pos === null || !box.current) return;
    placeCaret.current = null;
    box.current.focus();
    box.current.setSelectionRange(pos, pos);
  }, [draft]);

  // people to @mention: members, plus anyone who has posted in the group (the team)
  useEffect(() => {
    if (me) api.groupMembers().then(setPeople).catch(() => {});
  }, [api, me]);

  // the first message I hadn't read when I opened the group
  // (worked out from last time when we have it, so the group opens in place at once)
  const [unreadFrom, setUnreadFrom] = useState<string | null | undefined>(() => {
    const cached = last<GroupMessage[]>('listGroupMessages');
    const lastRead = last<string | null>('groupLastRead');
    if (!cached || lastRead === undefined || !me) return undefined;
    return cached.find((m) => m.sender_id !== me.id && !m.deleted_at && (m.kind as string) !== 'join' && (!lastRead || m.created_at > lastRead))?.id ?? null;
  });
  const firstLoad = useRef(true);
  // the messages on screen, to tell which live updates matter
  const shown = useRef(new Map<string, GroupMessage>());
  useEffect(() => {
    shown.current = new Map(msgs.map((m) => [m.id, m]));
  }, [msgs]);
  const load = useCallback(async () => {
    const [list, i, lastRead] = await Promise.all([api.listGroupMessages(), api.groupInfo(), firstLoad.current ? api.groupLastRead().catch(() => null) : Promise.resolve(null)]);
    if (firstLoad.current && me) {
      firstLoad.current = false;
      setUnreadFrom((u) => (u !== undefined ? u : (list.find((m) => m.sender_id !== me.id && !m.deleted_at && (m.kind as string) !== 'join' && (!lastRead || m.created_at > lastRead))?.id ?? null)));
    }
    setMsgs(list);
    setInfo(i);
    setReady(true);
    api.groupReaders().then(setReaders).catch(() => {});
    api
      .markGroupRead()
      .then(() => window.dispatchEvent(new Event('cx:counts')))
      .catch(() => {});
  }, [api, me]);
  // live updates: only the messages; "read" is marked only when something new came from someone else
  const refresh = useCallback(async () => {
    const list = await api.listGroupMessages();
    const before = shown.current;
    setMsgs(list);
    if (me && list.some((m) => m.sender_id !== me.id && !before.has(m.id))) {
      api
        .markGroupRead()
        .then(() => window.dispatchEvent(new Event('cx:counts')))
        .catch(() => {});
    }
  }, [api, me]);

  useEffect(() => {
    if (!me) return;
    load().catch((e: Error) => setError(e.message));
    const soon = coalesce(refresh);
    const here = gid ?? null;
    const stops = [
      api.subscribe('group_messages', '', ({ event, row }) => {
        // another group
        if ('group_id' in row && ((row.group_id as string | null) ?? null) !== here) return;
        // someone just opened the group (only "seen" changed): nothing to show
        if (event === 'UPDATE') {
          const old = shown.current.get(row.id as string);
          if (old && old.body === row.body && (old.deleted_at ?? null) === (row.deleted_at ?? null) && (old.edited_at ?? null) === ((row.edited_at as string | null) ?? null)) return;
        }
        soon();
      }),
      api.subscribe('group_reactions', '', ({ row }) => {
        if (row.message_id && !shown.current.has(row.message_id as string)) return;
        soon();
      }),
      api.subscribe('poll_votes', '', ({ row }) => {
        if (row.message_id && !shown.current.has(row.message_id as string)) return;
        soon();
      }),
      api.subscribe('group_settings', '', () => load().catch(() => {})),
    ];
    const t = window.setInterval(() => document.visibilityState === 'visible' && soon(), 30000);
    // read counts change when other people open the group
    const r = window.setInterval(() => document.visibilityState === 'visible' && api.groupReaders().then(setReaders).catch(() => {}), 12000);
    return () => {
      stops.forEach((s) => s());
      soon.stop();
      window.clearInterval(t);
      window.clearInterval(r);
    };
  }, [api, me, load, refresh, gid]);

  /** Members (not me) who opened the group after this message arrived */
  const seenBy = (m: GroupMessage) => readers.filter((r) => r.id !== m.sender_id && r.read_at >= m.created_at);

  const all = [...msgs, ...local].filter((m) => !hidden.has(m.id));
  // Open where you left off: at the first message you haven't read (under an
  // "Unread messages" line), or at the newest one if you've read everything.
  // New messages after that glide into view. Only the message list moves.
  const opened = useRef(false);
  // Hidden until it's scrolled into place, so it never shows old messages and then jumps
  const [placed, setPlaced] = useState(false);
  const settle = useRef<() => void>(() => {});
  useLayoutEffect(() => {
    const el = end.current;
    const list = el?.parentElement;
    if (!el || !list) return;
    if (!opened.current) {
      if (unreadFrom === undefined) return; // still finding out what's new
      opened.current = true;
      const place = () => {
        const mark = unreadFrom ? list.querySelector<HTMLElement>('.cx-unread') : null;
        list.scrollTop = mark ? mark.getBoundingClientRect().top - list.getBoundingClientRect().top + list.scrollTop - 8 : list.scrollHeight;
      };
      place();
      setPlaced(true);
      // Photos and videos load after this and push things down: keep the same
      // spot for a few seconds, unless the person starts scrolling themselves.
      // (a new message, sent or received, also ends this)
      let touched = false;
      const stop = () => (touched = true);
      settle.current = stop;
      const again = () => !touched && place();
      list.addEventListener('load', again, true);
      list.addEventListener('loadedmetadata', again, true);
      list.addEventListener('touchstart', stop, { passive: true });
      list.addEventListener('wheel', stop, { passive: true });
      window.setTimeout(() => {
        list.removeEventListener('load', again, true);
        list.removeEventListener('loadedmetadata', again, true);
        list.removeEventListener('touchstart', stop);
        list.removeEventListener('wheel', stop);
      }, 6000);
      return;
    }
    // a new message: show it, and keep showing it while the message box
    // shrinks back and the keyboard settles
    settle.current();
    const toEnd = () => {
      list.scrollTop = list.scrollHeight;
    };
    toEnd();
    requestAnimationFrame(toEnd);
    const t1 = window.setTimeout(toEnd, 150);
    const t2 = window.setTimeout(toEnd, 400);
    return () => {
      window.clearTimeout(t1);
      window.clearTimeout(t2);
    };
  }, [all.length, unreadFrom]);

  useEffect(
    () => () => {
      const r = recorder.current;
      if (r) {
        r.cancel = true;
        if (r.mr.state !== 'inactive') r.mr.stop();
        r.stream.getTracks().forEach((t) => t.stop());
      }
    },
    [],
  );

  if (!signedIn) return <Empty title="Sign in to see the group" />;
  if (me === undefined || info === undefined || (!ready && !error && info !== null)) return error ? <Empty title="The group can’t load">{<p>{error}</p>}</Empty> : <Loading />;
  if (!me || info === null) return <NotInGroup onBack={() => load().catch(() => {})} />;

  const muted = info.muted_until && new Date(info.muted_until).getTime() > Date.now();
  const canSend = !muted && (team || !info.announce_only);
  const byId = new Map(all.map((m) => [m.id, m]));
  const pinned = info.pinned_id ? byId.get(info.pinned_id) : undefined;

  const nameOf = (uid: string) => people.find((p) => p.id === uid)?.name ?? all.find((x) => x.sender_id === uid)?.sender?.name ?? 'a member';
  const hhmm = (iso: string) => new Date(iso).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
  const jump = (mid: string) => {
    const el = document.getElementById(`gm-${mid}`);
    if (!el) return;
    el.scrollIntoView({ block: 'center', behavior: 'smooth' });
    el.classList.add('is-flash');
    window.setTimeout(() => el.classList.remove('is-flash'), 1200);
  };

  /* sending */
  const sendText = async () => {
    const body = draft.trim();
    if (!body) return;
    if (editing) {
      const m = editing;
      setEditing(null);
      setDraft('');
      if (body === m.body) return;
      setMsgs((ms) => ms.map((x) => (x.id === m.id ? { ...x, body, edited_at: new Date().toISOString() } : x)));
      try {
        await api.editGroupMessage(m.id, body);
      } catch (e) {
        setMsgs((ms) => ms.map((x) => (x.id === m.id ? m : x)));
        toast((e as Error).message);
      }
      return;
    }
    const reply = replyTo?.id ?? null;
    setDraft('');
    setReplyTo(null);
    play('send');
    const tmp: GroupMessage = { id: `tmp-${Date.now()}`, conversation_id: 'group', sender_id: me.id, body, created_at: new Date().toISOString(), kind: 'text', reply_to: reply, pending: true };
    setLocal((l) => [...l, tmp]);
    try {
      const m = await api.sendGroupMessage(body, reply);
      setMsgs((xs) => [...xs, m]);
    } catch (e) {
      setDraft(body);
      toast((e as Error).message);
    } finally {
      setLocal((l) => l.filter((x) => x.id !== tmp.id));
    }
    box.current?.focus();
  };

  const setProgress = (id: string, p: number) => setLocal((l) => l.map((x) => (x.id === id ? { ...x, progress: p } : x)));
  const failLocal = (id: string) => setLocal((l) => l.map((x) => (x.id === id ? { ...x, failed: true, pending: false } : x)));

  const sendFile = async (a: Attachment, text = '') => {
    if (a.kind !== 'video' && a.file.size > MAX_FILE) return toast('Files can be up to 50 MB.');
    if (a.kind === 'video') {
      const secs = await videoSeconds(a.file);
      if (secs && !a.duration) a = { ...a, duration: Math.round(secs) };
    }
    if (a.kind === 'video' && (a.duration ?? 0) > MAX_VIDEO_SECONDS) return toast('Videos can be up to 3 minutes. Share a Google Drive link for longer ones.');
    const reply = replyTo?.id ?? null;
    setReplyTo(null);
    const tmp: GroupMessage = {
      id: `tmp-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
      conversation_id: 'group',
      sender_id: me.id,
      body: text,
      created_at: new Date().toISOString(),
      kind: a.kind,
      media_url: URL.createObjectURL(a.file),
      file_name: a.file.name,
      file_size: a.file.size,
      duration: a.duration,
      reply_to: reply,
      pending: true,
      progress: 0,
    };
    setLocal((l) => [...l, tmp]);
    play('send');
    const thumb = await makeThumb(a.file, a.kind);
    let file = a.file;
    if (a.kind === 'video') {
      file = await compressVideo(a.file, (p) => setProgress(tmp.id, p * 0.5));
      if (file.size > MAX_FILE) {
        failLocal(tmp.id);
        return toast('This video is still over 50 MB. Share a Google Drive link instead.');
      }
    }
    const from = a.kind === 'video' ? 0.5 : 0;
    try {
      const m = await api.sendGroupAttachment({ ...a, file, ...(thumb ? { thumb } : {}) }, text, reply, (p) => setProgress(tmp.id, from + p * (1 - from)));
      setMsgs((xs) => [...xs, m]);
      setLocal((l) => l.filter((x) => x.id !== tmp.id));
    } catch (e) {
      failLocal(tmp.id);
      toast((e as Error).message);
    }
  };

  const pickFiles = (files: FileList | File[] | null, asDocument = false) => {
    if (!files?.length) return;
    if (!picked.length) {
      setCaption(draft.trim());
      setDraft('');
    }
    // videos are always videos; from Document, photos go as files too
    const add = Array.from(files).map((f, n) => {
      const k = kindOf(f);
      return { key: `${Date.now()}-${n}-${f.name}`, file: f, kind: k === 'video' ? k : asDocument || k === 'voice' ? ('file' as const) : k, url: URL.createObjectURL(f) };
    });
    setPicked((p) => [...p, ...add].slice(0, 10));
  };
  const closePicked = () => {
    picked.forEach((x) => URL.revokeObjectURL(x.url));
    setPicked([]);
    setDraft((d) => d || caption);
    setCaption('');
  };
  const sendPicked = () => {
    const list = picked;
    const text = caption.trim();
    setPicked([]);
    setCaption('');
    list.forEach((x, n) => {
      URL.revokeObjectURL(x.url);
      sendFile({ file: x.file, kind: x.kind }, n === 0 ? text : '');
    });
  };

  /* voice notes */
  const startRecording = async () => {
    if (!navigator.mediaDevices?.getUserMedia || typeof MediaRecorder === 'undefined') return toast('Voice notes don’t work in this browser.');
    let stream: MediaStream;
    try {
      stream = await navigator.mediaDevices.getUserMedia({ audio: { channelCount: 1, echoCancellation: true, noiseSuppression: true, autoGainControl: true } });
    } catch {
      return toast('Allow microphone access to record a voice note.');
    }
    const type = ['audio/webm;codecs=opus', 'audio/mp4', 'audio/webm', 'audio/ogg;codecs=opus'].find((t) => MediaRecorder.isTypeSupported?.(t));
    const mr = new MediaRecorder(stream, { ...(type ? { mimeType: type } : {}), audioBitsPerSecond: 16000 });
    const r = { mr, chunks: [] as Blob[], stream, cancel: false };
    recorder.current = r;
    const start = Date.now();
    mr.ondataavailable = (e) => e.data.size && r.chunks.push(e.data);
    mr.onstop = () => {
      stream.getTracks().forEach((t) => t.stop());
      recorder.current = null;
      setRec(null);
      const secs = (Date.now() - start) / 1000;
      if (r.cancel || secs < 0.8) return;
      const mime = mr.mimeType || type || 'audio/webm';
      const ext = mime.includes('mp4') ? 'm4a' : mime.includes('ogg') ? 'ogg' : 'webm';
      sendFile({ file: new File(r.chunks, `voice-${Date.now()}.${ext}`, { type: mime.split(';')[0] }), kind: 'voice', duration: Math.round(secs * 10) / 10 });
    };
    mr.start(250);
    setRec({ start, secs: 0 });
    const tick = window.setInterval(() => {
      if (recorder.current !== r) return window.clearInterval(tick);
      const secs = (Date.now() - start) / 1000;
      setRec({ start, secs });
      if (secs >= MAX_VOICE_SECONDS) mr.stop();
    }, 250);
  };
  const stopRecording = (send: boolean) => {
    const r = recorder.current;
    if (!r) return;
    r.cancel = !send;
    if (r.mr.state !== 'inactive') r.mr.stop();
  };

  const download = (m: GroupMessage) => {
    setDownloaded((d) => {
      const next = new Set(d).add(m.id);
      rememberDownloaded(next);
      return next;
    });
    // like WhatsApp: a photo or video you download goes to your phone (gallery / Downloads) too
    if ((m.kind === 'image' || m.kind === 'video') && m.sender_id !== me?.id) saveToPhone(m as unknown as Message, toast);
  };

  /* holding a message */
  const react = async (m: GroupMessage, emoji: string) => {
    setHeld(null);
    const mine = m.reactions?.find((r) => r.mine);
    const next = mine?.emoji === emoji ? null : emoji;
    // show it at once
    setMsgs((xs) =>
      xs.map((x) => {
        if (x.id !== m.id) return x;
        let rx = (x.reactions ?? []).map((r) => (r.mine ? { ...r, count: r.count - 1, mine: false } : r)).filter((r) => r.count > 0);
        if (next) {
          const e = rx.find((r) => r.emoji === next);
          rx = e ? rx.map((r) => (r.emoji === next ? { ...r, count: r.count + 1, mine: true } : r)) : [...rx, { emoji: next, count: 1, mine: true }];
        }
        return { ...x, reactions: rx };
      }),
    );
    if (next) play('like');
    await api.reactGroup(m.id, next).catch((e: Error) => toast(e.message));
  };
  // Polls: show my answer at once, then save it
  const vote = async (m: GroupMessage, options: number[]) => {
    setMsgs((xs) => xs.map((x) => (x.id === m.id ? { ...x, votes: [...(x.votes ?? []).filter((v) => v.user_id !== me.id), ...options.map((option) => ({ option, user_id: me.id }))] } : x)));
    try {
      await api.votePoll(m.id, options);
    } catch (e) {
      toast((e as Error).message);
      load().catch(() => {});
    }
  };
  const sendSpecial = (kind: 'poll' | 'live') => async (body: string) => {
    try {
      const m = await api.sendGroupSpecial(kind, body, gid);
      setMsgs((xs) => [...xs, m]);
      play('send');

    } catch (e) {
      toast((e as Error).message);
      throw e;
    }
  };
  const remove = async (m: GroupMessage) => {
    setHeld(null);
    const theirs = m.sender_id !== me.id;
    if (!(await ask({ title: theirs ? `Delete ${m.sender?.name ?? 'this member'}’s message?` : 'Delete this message?', body: 'Everyone in the group will see “This message was deleted”.', confirm: 'Delete', danger: true }))) return;
    setMsgs((xs) => xs.map((x) => (x.id === m.id ? { ...x, deleted_at: new Date().toISOString(), body: '', media_url: null, reactions: [] } : x)));
    await api.deleteGroupMessage(m.id).catch((e: Error) => toast(e.message));
  };
  const replyPrivately = async (m: GroupMessage) => {
    setHeld(null);
    try {
      const cid = await api.openConversation(m.sender_id);
      try {
        sessionStorage.setItem(`cx-quote-${cid}`, JSON.stringify({ name: m.sender?.name ?? 'Member', text: snippet(m).slice(0, 300) }));
      } catch {
        /* ignore */
      }
      navigate(`/messages/${cid}`);
    } catch (e) {
      toast((e as Error).message);
    }
  };
  const copy = async (m: GroupMessage) => {
    setHeld(null);
    try {
      await navigator.clipboard.writeText(m.body);
      toast('Copied');
    } catch {
      /* ignore */
    }
  };
  const pin = async (m: GroupMessage | null) => {
    setHeld(null);
    setInfo({ ...info, pinned_id: m?.id ?? null, pinned_by: m ? me.id : null, pinned_at: m ? new Date().toISOString() : null });
    await api.setGroupSettings({ pinned_id: m?.id ?? null }).catch((e: Error) => toast(e.message));
    load().catch(() => {});
  };
  const mute = async (m: GroupMessage) => {
    setHeld(null);
    const name = m.sender?.name ?? 'this member';
    if (!(await ask({ title: `Mute ${name} for 24 hours?`, body: 'They can still read the group but can’t send messages until then.', confirm: 'Mute' }))) return;
    await api
      .muteInGroup(m.sender_id, 24)
      .then(() => toast(`${name} is muted for 24 hours`))
      .catch((e: Error) => toast(e.message));
  };
  const reportMsg = async (m: GroupMessage) => {
    setHeld(null);
    const reason = await ask({ title: 'Report this message', body: 'A moderator will look at it. They won’t know who reported it.', input: 'What’s wrong?', confirm: 'Send report' });
    if (!reason) return;
    await api.report('message', m.id, reason);
    toast('Reported. A moderator will look at it.');
  };

  /* @mentions: suggestions while typing @name */
  const before = draft.slice(0, caret);
  const at = /(^|\s)@([A-Za-z0-9_]{0,30})$/.exec(before);
  const term = at ? at[2].toLowerCase() : null;
  const pool = new Map<string, Profile>();
  for (const p of people) pool.set(p.id, p);
  for (const m of msgs) if (m.sender && !pool.has(m.sender.id)) pool.set(m.sender.id, m.sender);
  pool.delete(me.id);
  const suggestions =
    term === null ? [] : [...pool.values()].filter((p) => p.handle.toLowerCase().startsWith(term) || p.name.toLowerCase().split(/\s+/).some((w) => w.startsWith(term))).slice(0, 5);
  // @everyone: tags every member of the group
  const everyone = term !== null && 'everyone'.startsWith(term);
  const mention = (p: Pick<Profile, 'handle'>) => {
    const start = before.length - (at ? at[2].length + 1 : 0);
    const next = `${draft.slice(0, start)}@${p.handle} ${draft.slice(caret)}`;
    setDraft(next);
    const pos = start + p.handle.length + 2;
    setCaret(pos);
    placeCaret.current = pos;
  };



  const typing = draft.trim().length > 0;
  let lastDay = '';
  let lastSender = '';

  return (
    <div className="cx-col cx-chat cx-group">
      <header className="cx-chat-head">
        <A path="/messages" className="cx-icon-btn cx-icon-flat" aria-label="All messages">
          <Icon name="back" />
        </A>
        <A path={`${base}/info`} className="cx-person" aria-label="Group info">
          <GroupPhoto url={info.photo_url} size={40} name={gid ? info.name : undefined} />
          <span className="cx-person-text">
            <span className="cx-person-name">{info.name || (gid ? '' : storedName())}</span>
            {typers.length ? (
              <span className="cx-person-meta is-typing">{typingLine(typers)}</span>
            ) : (
              <span className="cx-person-meta cx-group-names">{memberNames(people, me.id) || `${info.members} members`}</span>
            )}
          </span>
        </A>
        {pinned && team && (
          <div className="cx-menu cx-chat-more">
            <button type="button" className="cx-icon-btn cx-icon-flat" aria-label="Group options" aria-expanded={menu} onClick={() => setMenu((x) => !x)}>
              <Icon name="more" />
            </button>
            {menu && (
              <>
                <div className="cx-menu-scrim" onClick={() => setMenu(false)} aria-hidden="true" />
                <div className="cx-menu-list" role="menu">
                  <A path={`${base}/info`} role="menuitem">
                    Group info
                  </A>
                  <button type="button" role="menuitem" onClick={() => (setMenu(false), pin(null))}>
                    Unpin message
                  </button>
                </div>
              </>
            )}
          </div>
        )}
      </header>

      {pinned && !pinned.deleted_at && (
        <button type="button" className="cx-pinned" onClick={() => jump(pinned.id)}>
          <Icon name="bookmark" size={16} />
          <span>
            <b>{pinned.sender?.name ?? 'Pinned'}</b> {snippet(pinned)}
            {info.pinned_by && <small className="cx-pinned-by">Pinned by {info.pinned_by === me.id ? 'you' : nameOf(info.pinned_by)}</small>}
          </span>
        </button>
      )}

      <StudyNudge />
      <ol className={placed ? 'cx-msgs' : 'cx-msgs is-placing'}>
        {all.length === 0 && <li className="cx-day">No messages yet</li>}
        {all.map((m) => {
          const day = dayLabel(m.created_at);
          const showDay = day !== lastDay;
          if (showDay) lastSender = '';
          lastDay = day;
          // "Ada Okafor joined the group" (sent automatically when a student joins)
          if ((m.kind as string) === 'join') {
            lastSender = '';
            return (
              <React.Fragment key={m.id}>
                {showDay && <li className="cx-day">{day}</li>}
                <li className="cx-day cx-joined">{m.sender_id === me.id ? 'You joined the group' : `${m.sender?.name ?? 'Someone'} joined the group`}</li>
              </React.Fragment>
            );
          }
          // "Grand Sensei pinned a message" (tap to see it)
          if ((m.kind as string) === 'pin') {
            lastSender = '';
            return (
              <React.Fragment key={m.id}>
                {showDay && <li className="cx-day">{day}</li>}
                <li className="cx-day cx-joined">
                  <button type="button" className="cx-pin-line" onClick={() => m.reply_to && jump(m.reply_to)}>
                    <Icon name="pin" size={13} /> {m.sender_id === me.id ? 'You' : m.sender?.name ?? 'Someone'} pinned a message · {hhmm(m.created_at)}
                  </button>
                </li>
              </React.Fragment>
            );
          }
          const mine = m.sender_id === me.id;
          const showWho = !mine && m.sender_id !== lastSender;
          lastSender = m.sender_id;
          const parent = m.reply_to ? byId.get(m.reply_to) : undefined;
          return (
            <React.Fragment key={m.id}>
              {showDay && <li className="cx-day">{day}</li>}
              {m.id === unreadFrom && <li className="cx-unread">Unread messages</li>}
              <Bubble
                  domId={`gm-${m.id}`}
                  m={m}
                  mine={mine}
                  ready={mine || downloaded.has(m.id)}
                  who={showWho ? whoLine(m) : null}
                  avatar={mine ? undefined : showWho ? (m.sender ?? false) : false}
                  onReactions={() => setRxOf(m)}
                  content={
                    (m.kind as string) === 'poll' ? (
                      <PollCard m={m} people={people} onVote={(o) => vote(m, o)} />
                    ) : (m.kind as string) === 'live' ? (
                      <LiveCard
                        m={m}
                        team={team}
                        onRecording={async (video, onLearn) => {
                          await api.addLiveRecording(m.id, video, onLearn);
                          setMsgs((ms) => ms.map((x) => (x.id === m.id ? { ...x, body: JSON.stringify({ ...JSON.parse(x.body), rec: video }) } : x)));
                        }}
                      />
                    ) : undefined
                  }
                  onReply={
                    canSend && !m.deleted_at
                      ? (x) => {
                          setReplyTo(x as GroupMessage);
                          window.setTimeout(() => box.current?.focus(), 50);
                        }
                      : undefined
                  }
                  quote={parent ? { name: parent.sender_id === me.id ? 'You' : parent.sender?.name ?? 'Member', text: snippet(parent).slice(0, 120), onClick: () => jump(parent.id) } : null}
                  reactions={m.reactions}
                  onReact={(e) => react(m, e)}
                  noTicks
                  seen={mine ? seenBy(m).length : undefined}
                  onSeen={() => setSeenOf(m)}
                  onPlayed={(x) => api.markPlayed(x.id).catch(() => {})}
                  onHold={(x) => !x.pending && !x.id.startsWith('tmp-') && !x.deleted_at && setHeld(x as GroupMessage)}
                  onDownload={(x) => download(x as GroupMessage)}
                  onOpen={(x) => (x.kind === 'file' ? openFile(x, toast) : setViewing(x as GroupMessage))}
                />
            </React.Fragment>
          );
        })}
        {typers.length > 0 && <TypingBubble name={typers.length === 1 ? typers[0] : typingLine(typers).replace(/ (is|are) typing…$/, '')} />}
        <li ref={end} className="cx-msgs-end" aria-hidden="true" />
      </ol>

      {!canSend ? (
        <div className="cx-chat-blocked">
          <p>{muted ? `You’re muted in the group until ${new Date(info.muted_until!).toLocaleString([], { weekday: 'short', hour: 'numeric', minute: '2-digit' })}.` : gid ? 'Only the Grand Sensei can post right now.' : 'Only the team can post right now.'}</p>
        </div>
      ) : rec ? (
        <div className="cx-chat-compose cx-rec" role="group" aria-label="Recording a voice note">
          <button type="button" className="cx-icon-btn cx-icon-flat" onClick={() => stopRecording(false)} aria-label="Cancel recording">
            <Icon name="trash" />
          </button>
          <span className="cx-rec-dot" aria-hidden="true" />
          <span className="cx-rec-time">{clock(rec.secs)}</span>
          <span className="cx-rec-hint">Recording…</span>
          <button type="button" className="cx-send" onClick={() => stopRecording(true)} aria-label="Send voice note">
            <Icon name="send" size={20} />
          </button>
        </div>
      ) : (
        <div className="cx-group-foot">
          {(suggestions.length > 0 || everyone) && (
            <ul className="cx-mentions" role="listbox" aria-label="Mention someone">
              {everyone && (
                <li>
                  <button type="button" role="option" aria-selected="false" onMouseDown={(e) => e.preventDefault()} onClick={() => mention({ handle: 'everyone' })}>
                    <span className="cx-mention-all" aria-hidden="true">
                      <Icon name="people" size={16} />
                    </span>
                    <span>
                      <b>Everyone</b>
                      <small>@everyone · tags all {pool.size + 1} members</small>
                    </span>
                  </button>
                </li>
              )}
              {suggestions.map((p) => (
                <li key={p.id}>
                  <button type="button" role="option" aria-selected="false" onMouseDown={(e) => e.preventDefault()} onClick={() => mention(p)}>
                    <Avatar p={p} size={30} />
                    <span>
                      <b>{p.name}</b>
                      <small>@{p.handle}</small>
                    </span>
                  </button>
                </li>
              ))}
            </ul>
          )}
          {editing && (
            <div className="cx-replying cx-editing">
              <span>
                <b>Editing message</b>
                <small>{editing.body.slice(0, 120)}</small>
              </span>
              <button type="button" className="cx-icon-btn cx-icon-flat" aria-label="Stop editing" onClick={() => (setEditing(null), setDraft(''))}>
                <Icon name="close" size={18} />
              </button>
            </div>
          )}
          {replyTo && (
            <div className="cx-replying">
              <span>
                <b>Replying to {replyTo.sender_id === me.id ? 'yourself' : replyTo.sender?.name}</b>
                <small>{snippet(replyTo).slice(0, 120)}</small>
              </span>
              <button type="button" className="cx-icon-btn cx-icon-flat" aria-label="Cancel reply" onClick={() => setReplyTo(null)}>
                <Icon name="close" size={18} />
              </button>
            </div>
          )}
          <form
            className="cx-compose cx-chat-compose"
            onSubmit={(e) => {
              e.preventDefault();
              sendText();
            }}
          >
            <button type="button" className="cx-icon-btn cx-icon-flat cx-attach" onClick={() => setAttach(true)} aria-label="Send a photo, video or document">
              <Icon name="clip" />
            </button>
            <input
              ref={fileInput}
              type="file"
              multiple
              className="sr-only"
              accept="image/*,video/*"
              onChange={(e) => {
                pickFiles(e.target.files);
                e.target.value = '';
              }}
            />
            <AttachSheet
              open={attach}
              onClose={() => setAttach(false)}
              onPick={pickFiles}
              extra={
                team
                  ? [
                      { label: 'Poll', icon: 'poll', color: '#0f9d76', onClick: () => setMaking('poll') },
                      { label: 'Live class', icon: 'cam', color: '#e8590c', onClick: () => setMaking('live') },
                      { label: 'Group call', icon: 'phone', color: '#1c7ed6', onClick: () => setMaking('call') },
                    ]
                  : undefined
              }
            />
            <label className="sr-only" htmlFor="group-box">
              Message
            </label>
            <EmojiButton box={box} value={draft} onValue={setDraft} />
            <MessageField
              box={box}
              id="group-box"
              rows={1}
              maxLength={4000}
              placeholder="Message the group"
              value={draft}
              onChange={(e) => {
                smartChange(draft, e.target, setDraft);
                setCaret(e.target.selectionStart ?? e.target.value.length);
              }}
              onSelect={(e) => setCaret((e.target as HTMLTextAreaElement).selectionStart ?? 0)}
              enterKeyHint="enter"
            />
            {typing ? (
              <button type="submit" className="cx-send" aria-label="Send">
                <Icon name="send" size={20} />
              </button>
            ) : (
              <button type="button" className="cx-send" onClick={startRecording} aria-label="Record a voice note">
                <Icon name="mic" size={20} />
              </button>
            )}
          </form>
        </div>
      )}

      {forwarding && <ForwardSheet m={forwarding} onClose={() => setForwarding(null)} />}

      {seenOf && <SeenBy m={seenOf} readers={seenBy(seenOf)} people={people} onClose={() => setSeenOf(null)} />}

      {making === 'poll' && <PollSheet onClose={() => setMaking(null)} onSend={sendSpecial('poll')} />}
      {making === 'live' && <LiveSheet onClose={() => setMaking(null)} onSend={sendSpecial('live')} />}
      {making === 'call' && <LiveSheet now onClose={() => setMaking(null)} onSend={sendSpecial('live')} />}

      {rxOf && (() => {
        const m = all.find((x) => x.id === rxOf.id) ?? rxOf;
        const rows = (m.reactions ?? []).flatMap((r) => (r.who ?? []).map((uid) => ({ uid, emoji: r.emoji })));
        const total = rows.length;
        return (
          <div className="cx-sheet-wrap" onClick={() => setRxOf(null)}>
            <div className="cx-sheet cx-rx-who" role="dialog" aria-label="Reactions" onClick={(e) => e.stopPropagation()}>
              <span className="cx-grab" aria-hidden="true" />
              <h2 className="cx-fwd-title">{total === 1 ? '1 reaction' : `${total} reactions`}</h2>
              <ul data-scroll>
                {rows.map(({ uid, emoji }) => {
                  const p = people.find((x) => x.id === uid) ?? all.find((x) => x.sender_id === uid)?.sender ?? null;
                  const mineRow = uid === me.id;
                  return (
                    <li key={uid + emoji}>
                      <button type="button" disabled={!mineRow} onClick={() => (react(m, emoji), setRxOf(null))}>
                        {p ? <Avatar p={p} size={40} /> : <span className="cx-rx-who-blank" />}
                        <span className="cx-rx-who-name">
                          <b>{mineRow ? 'You' : p?.name ?? 'Member'}</b>
                          {mineRow && <small>Tap to remove</small>}
                        </span>
                        <span className="cx-rx-who-emoji">{emoji}</span>
                      </button>
                    </li>
                  );
                })}
              </ul>
            </div>
          </div>
        );
      })()}

      {rxMore && <EmojiSheet onClose={() => setRxMore(null)} onPick={(e) => (react(rxMore, e), setRxMore(null))} />}
      {held && (
        <div className="cx-sheet-wrap" onClick={() => setHeld(null)}>
          <div className="cx-sheet cx-drag" role="menu" ref={heldSheet} onClick={(e) => e.stopPropagation()}>
            <span className="cx-grab" aria-hidden="true" />
            <div className="cx-rx-pick" role="group" aria-label="React">
              {EMOJI.map((e) => (
                <button key={e} type="button" className={held.reactions?.some((r) => r.mine && r.emoji === e) ? 'is-on' : ''} onClick={() => react(held, e)} aria-label={`React ${e}`}>
                  {e}
                </button>
              ))}
              <button type="button" className="cx-rx-more" onClick={() => (setRxMore(held), setHeld(null))} aria-label="More reactions">
                  <Icon name="plus" size={20} />
                </button>
              </div>
            {canSend && (
              <button
                type="button"
                role="menuitem"
                onClick={() => {
                  setReplyTo(held);
                  setHeld(null);
                  window.setTimeout(() => box.current?.focus(), 50);
                }}
              >
                <Icon name="back" /> Reply
              </button>
            )}
            {!held.pending && !held.deleted_at && (held.body || held.media_url) && (
              <button type="button" role="menuitem" onClick={() => (setForwarding(held), setHeld(null))}>
                <Icon name="forward" /> Forward
              </button>
            )}
            {held.sender_id === me.id && (
              <button type="button" role="menuitem" onClick={() => (setSeenOf(held), setHeld(null))}>
                <Icon name="clock" /> Info
              </button>
            )}
            {held.sender_id !== me.id && (
              <button type="button" role="menuitem" onClick={() => replyPrivately(held)}>
                <Icon name="chat" /> Reply privately
              </button>
            )}
            {held.body && (
              <button type="button" role="menuitem" onClick={() => copy(held)}>
                <Icon name="copy" /> Copy text
              </button>
            )}
            {held.kind && held.kind !== 'text' && held.media_url && (
              <button
                type="button"
                role="menuitem"
                onClick={() => {
                  const m = held;
                  setHeld(null);
                  saveToPhone(m, toast);
                }}
              >
                <Icon name="download" /> Save to phone
              </button>
            )}
            {team && (
              <button type="button" role="menuitem" onClick={() => pin(info.pinned_id === held.id ? null : held)}>
                <Icon name="bookmark" /> {info.pinned_id === held.id ? 'Unpin' : 'Pin to the top'}
              </button>
            )}
            {team && held.sender_id !== me.id && !held.sender?.is_sensei && !held.sender?.is_moderator && (
              <>
                <button type="button" role="menuitem" onClick={() => mute(held)}>
                  <Icon name="close" /> Mute {held.sender?.name} for 24 hours
                </button>
                <button type="button" role="menuitem" className="cx-danger" onClick={() => (setHeld(null), outOfGroup(api, ask, toast, held.sender!, false))}>
                  <Icon name="out" /> Remove {held.sender?.name} from the group
                </button>
                {!gid && (
                  <button type="button" role="menuitem" className="cx-danger" onClick={() => (setHeld(null), outOfGroup(api, ask, toast, held.sender!, true))}>
                    <Icon name="close" /> Ban {held.sender?.name} from the group
                  </button>
                )}
              </>
            )}
            {held.sender_id === me.id && held.kind === 'text' && canUnsend(held.created_at, held.seen_at) && (
              <button
                type="button"
                role="menuitem"
                onClick={() => {
                  setEditing(held);
                  setDraft(held.body);
                  setHeld(null);
                  window.setTimeout(() => box.current?.focus(), 50);
                }}
              >
                <Icon name="pen" /> Edit
              </button>
            )}
            <button
              type="button"
              role="menuitem"
              className="cx-danger"
              onClick={() => {
                hide(held.id);
                setHeld(null);
                toast('Deleted for you');
              }}
            >
              <Icon name="trash" /> Delete for me
            </button>
            {team || (held.sender_id === me.id && canUnsend(held.created_at, held.seen_at)) ? (
              <button type="button" role="menuitem" className="cx-danger" onClick={() => remove(held)}>
                <Icon name="trash" /> {held.sender_id === me.id ? 'Delete for everyone' : 'Delete message'}
              </button>
            ) : held.sender_id === me.id ? (
              null
            ) : (
              <button type="button" role="menuitem" onClick={() => reportMsg(held)}>
                <Icon name="more" /> Report message
              </button>
            )}
            <button type="button" role="menuitem" onClick={() => setHeld(null)}>
              Cancel
            </button>
          </div>
        </div>
      )}

      {picked.length > 0 && (
        <SendPreview
          items={picked}
          to={info.name || 'the group'}
          caption={caption}
          onCaption={setCaption}
          onRemove={(key) =>
            setPicked((p) => {
              const gone = p.find((x) => x.key === key);
              if (gone) URL.revokeObjectURL(gone.url);
              return p.filter((x) => x.key !== key);
            })
          }
          onAdd={() => fileInput.current?.click()}
          onClose={closePicked}
          onSend={sendPicked}
        />
      )}

      {viewing && <Viewer m={viewing} onClose={() => setViewing(null)} onSave={() => saveToPhone(viewing, toast)} />}
    </div>
  );
}

/** The group's picture: the photo the team chose, or the Motion Dojo logo */
function SeenBy({ m, readers, people, onClose }: { m: GroupMessage; readers: GroupReader[]; people: Profile[]; onClose: () => void }) {
  const { api } = useConnect();
  const sheet = useDragToClose<HTMLDivElement>(onClose);
  const online = useOnlineSet();
  // exact times per person (receipts.sql); without it, a close guess from who opened the group
  const [receipts, setReceipts] = useState<{ user_id: string; delivered_at: string; seen_at: string | null }[] | null | undefined>(undefined);
  const [plays, setPlays] = useState<{ user_id: string; played_at: string }[]>([]);
  useEffect(() => {
    api.groupReceipts(m.id).then(setReceipts).catch(() => setReceipts(null));
    if (m.kind === 'voice') api.listPlays(m.id).then((l) => setPlays(l.filter((p) => p.user_id !== m.sender_id))).catch(() => {});
  }, [api, m.id, m.kind, m.sender_id]);
  const at = (iso: string) => (dayLabel(iso) === 'Today' ? `Today, ${clock2(iso)}` : `${dayLabel(iso)}, ${clock2(iso)}`);
  const others = people.filter((p) => p.id !== m.sender_id);
  const byId = new Map(others.map((p) => [p.id, p]));

  let read: { p: Profile; at: string }[];
  let delivered: { p: Profile; at: string | null }[];
  if (receipts) {
    read = receipts.filter((r) => r.seen_at && byId.has(r.user_id)).map((r) => ({ p: byId.get(r.user_id)!, at: r.seen_at! }));
    delivered = receipts.filter((r) => !r.seen_at && byId.has(r.user_id)).map((r) => ({ p: byId.get(r.user_id)!, at: r.delivered_at }));
  } else {
    read = readers.filter((r) => byId.has(r.id)).map((r) => ({ p: byId.get(r.id)!, at: r.read_at }));
    const seen = new Set(read.map((r) => r.p.id));
    delivered = others.filter((p) => !seen.has(p.id) && (online.has(p.id) || (!!p.last_seen_at && p.last_seen_at >= m.created_at))).map((p) => ({ p, at: null }));
  }
  read.sort((a, b) => (a.at < b.at ? -1 : 1));
  const done = new Set([...read.map((r) => r.p.id), ...delivered.map((d) => d.p.id)]);
  const remaining = others.filter((p) => !done.has(p.id));

  const list = (rows: { p: Profile; at: string | null }[]) => (
    <ul className="cx-fwd-list">
      {rows.map(({ p, at: t }) => (
        <li key={p.id} className="cx-fwd-row cx-info-person">
          <Avatar p={p} size={40} />
          <span className="cx-fwd-name">
            {p.name}
            {t && <small>{at(t)}</small>}
          </span>
        </li>
      ))}
    </ul>
  );
  return (
    <div className="cx-sheet-wrap" onClick={onClose}>
      <div className="cx-sheet cx-drag cx-seen" role="dialog" aria-label="Message info" ref={sheet} onClick={(e) => e.stopPropagation()}>
        <span className="cx-grab" aria-hidden="true" />
        <h2 className="cx-fwd-title">Message info</h2>
        <p className="cx-seen-msg">
          {m.kind === 'voice' ? `Voice message${m.duration ? ` · ${clock(m.duration)}` : ''}` : snippet(m).slice(0, 140)}
          <small> · {at(m.created_at)}</small>
        </p>
        {m.kind === 'voice' && (
          <>
            <h3 className="cx-info-h">
              Played <span>{plays.length}</span>
            </h3>
            {plays.length ? list(plays.filter((x) => byId.has(x.user_id)).map((x) => ({ p: byId.get(x.user_id)!, at: x.played_at }))) : null}
          </>
        )}
        <h3 className="cx-info-h">
          Read by <span>{read.length}</span>
        </h3>
        {read.length ? list(read) : null}
        <h3 className="cx-info-h">
          Delivered to <span>{delivered.length}</span>
        </h3>
        {delivered.length ? list(delivered) : null}
        {remaining.length > 0 && (
          <>
            <h3 className="cx-info-h">
              Remaining <span>{remaining.length}</span>
            </h3>
            {list(remaining.map((p) => ({ p, at: null })))}
          </>
        )}
      </div>
    </div>
  );
}

const clock2 = (iso: string) => new Date(iso).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });

/** The group's name as last seen on this phone (so the old default never flashes) */
function storedName(): string {
  try {
    return (JSON.parse(localStorage.getItem('cx-group-look') || 'null') as { name?: string } | null)?.name || '';
  } catch {
    return '';
  }
}

/** name: your own groups show their first letter until they have a photo */
export function GroupPhoto({ url, size, name }: { url?: string | null; size: number; name?: string }) {
  return (
    <span className="cx-group-ico" style={{ width: size, height: size }} aria-hidden="true">
      {!url && name ? (
        <span className="cx-group-initial" style={{ fontSize: size * 0.42 }}>
          {name.trim().charAt(0).toUpperCase()}
        </span>
      ) : (
        <img src={url || '/assets/favicon-128.png'} alt="" width={size} height={size} />
      )}
    </span>
  );
}

/* ================= Group info ================= */
/** Team: take someone out of the group. Ban: they can't join again by themselves. */
async function outOfGroup(
  api: ReturnType<typeof useConnect>['api'],
  ask: ReturnType<typeof useConnect>['ask'],
  toast: (t: string) => void,
  p: Profile,
  ban: boolean,
  done?: () => void,
) {
  const ok = await ask({
    title: ban ? `Ban ${p.name} from the group?` : `Remove ${p.name} from the group?`,
    body: ban
      ? 'They leave the group and can’t join again until you let them back. They stay on Connect.'
      : 'They leave the group but can join again. They stay on Connect.',
    confirm: ban ? 'Ban' : 'Remove',
    danger: true,
  });
  if (!ok) return;
  try {
    await api.removeFromGroup(p.id, ban);
    toast(ban ? `${p.name} is banned from the group` : `${p.name} was removed from the group`);
    done?.();
  } catch (e) {
    toast((e as Error).message);
  }
}

/** Shown instead of the chat to someone who isn't in the group */
function NotInGroup({ onBack }: { onBack: () => void }) {
  const { api, toast, gid } = useGroup();
  const [status, setStatus] = useState<'member' | 'removed' | 'banned' | 'none' | null>(null);
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    api.groupStatus().then(setStatus).catch(() => setStatus('none'));
  }, [api]);
  if (!status) return <Loading />;
  if (status === 'removed')
    return (
      <Empty title="You were removed from the group">
        <button
          type="button"
          className="btn btn-primary btn-sm"
          disabled={busy}
          onClick={async () => {
            setBusy(true);
            try {
              await api.rejoinGroup();
              onBack();
            } catch (e) {
              toast((e as Error).message);
              setBusy(false);
            }
          }}
        >
          Join again
        </button>
      </Empty>
    );
  if (status === 'banned') return <Empty title="You can’t join the group right now" />;
  if (gid) return <Empty title="You’re not in this group" />;
  return <Empty title="The group is for Black Belt members" />;
}

function MemberRow({ p, me, onMenu }: { p: Profile; me: string; onMenu?: (p: Profile) => void }) {
  const online = useOnline(p.id);
  return (
    <li className="cx-gi-row">

      <A path={`/u/${p.handle}`} className="cx-gi-member">
        <span className="cx-av-wrap">
          <Avatar p={p} size={44} />
          {online && <span className="cx-online-dot" aria-label="Online" />}
        </span>
        <span className="cx-gi-text">
          <b>
            <span className="cx-name-text">{p.id === me ? 'You' : p.name}</span>
            {(p.is_student || p.is_sensei) && <BeltBadge p={p} small />}
          </b>
          <small>
            @{p.handle}
            {p.team_role && (
              <>
                {'\u00a0·\u00a0'}
                <TeamRole role={p.team_role} />
              </>
            )}
          </small>
        </span>
      </A>
      {onMenu && p.id !== me && !p.is_sensei && !p.is_moderator && (
        <button type="button" className="cx-icon-btn cx-icon-flat" aria-label={`Options for ${p.name}`} onClick={() => onMenu(p)}>
          <Icon name="more" />
        </button>
      )}
    </li>
  );
}

export function GroupInfoScreen({ gid = null }: { gid?: string | null }) {
  return (
    <GroupScope.Provider value={gid}>
      <GroupInfoInner />
    </GroupScope.Provider>
  );
}

function GroupInfoInner() {
  const { api, me, toast, ask, team, gid, base, last } = useGroup();
  const [info, setInfo] = useState<GroupInfo | null | undefined>(() => last<GroupInfo | null>('groupInfo'));
  const [adding, setAdding] = useState(false);
  const [inviting, setInviting] = useState(false);
  const [members, setMembers] = useState<Profile[] | null>(null);
  const [media, setMedia] = useState<GroupMessage[]>([]);
  const [tab, setTab] = useState<'members' | 'media' | 'settings'>('members');
  const [q, setQ] = useState('');
  const [viewing, setViewing] = useState<GroupMessage | null>(null);
  const [busy, setBusy] = useState(false);
  const [removed, setRemoved] = useState<{ profile: Profile; banned: boolean }[]>([]);
  const [acting, setActing] = useState<Profile | null>(null);
  const photoInput = useRef<HTMLInputElement>(null);
  const sheet = useDragToClose<HTMLDivElement>(() => setActing(null), Boolean(acting));
  const reloadMembers = () => {
    api.groupMembers().then(setMembers).catch(() => setMembers([]));
    if (me?.is_sensei || me?.is_moderator) api.groupRemoved().then(setRemoved).catch(() => {});
    api.groupInfo().then((i) => i && setInfo(i)).catch(() => {});
  };

  useEffect(() => {
    if (!me) return;
    api.groupInfo().then(setInfo).catch(() => setInfo(null));
    reloadMembers();
    api
      .listGroupMessages()
      .then((l) => setMedia(l.filter((m) => !m.deleted_at && (m.kind === 'image' || m.kind === 'video') && m.media_url).reverse()))
      .catch(() => {});
  }, [api, me]);

  if (me === undefined || info === undefined) return <Loading />;
  if (!me || info === null) return <Empty title={gid ? 'You’re not in this group' : 'The group is for Black Belt members'} />;

  const save = async (s: Parameters<typeof api.setGroupSettings>[0], done?: string) => {
    setInfo({ ...info, ...s });
    await api
      .setGroupSettings(s)
      .then(() => done && toast(done))
      .catch((e: Error) => toast(e.message));
  };
  const rename = async () => {
    const name = ((await ask({ title: 'Group name', input: info.name || 'Dojo group', confirm: 'Save' })) || '').trim().slice(0, 60);
    if (name) save({ name });
  };
  const changePhoto = async (file: File | undefined) => {
    if (!file) return;
    setBusy(true);
    try {
      const url = await api.uploadImage(file, 'avatars');
      await save({ photo_url: url }, 'Group photo updated');
    } catch (e) {
      toast((e as Error).message);
    } finally {
      setBusy(false);
    }
  };

  const term = q.trim().toLowerCase();
  const list = (members ?? [])
    .filter((p) => !term || p.name.toLowerCase().includes(term) || p.handle.toLowerCase().includes(term))
    // the team first, then everyone by name
    .sort((a, b) => Number(b.is_sensei || b.is_moderator) - Number(a.is_sensei || a.is_moderator) || a.name.localeCompare(b.name));

  return (
    <div className="cx-col cx-gi">
      <A path={base} className="cx-back">
        <Icon name="back" size={20} />
        Back to the group
      </A>

      <div className="cx-gi-head">
        <GroupPhoto url={info.photo_url} size={96} name={gid ? info.name : undefined} />
        <h1>{info.name || (gid ? '' : storedName())}</h1>
        <p>{info.members === 1 ? "1 member" : `${info.members} members`}</p>
        {team && (
          <div className="cx-gi-actions">
            <button type="button" className="btn btn-light btn-sm" onClick={() => photoInput.current?.click()} disabled={busy}>
              {busy ? 'Uploading…' : 'Change photo'}
            </button>
            <button type="button" className="btn btn-light btn-sm" onClick={rename}>
              Rename
            </button>
            <input ref={photoInput} type="file" accept="image/*" className="sr-only" onChange={(e) => (changePhoto(e.target.files?.[0]), (e.target.value = ''))} />
          </div>
        )}
      </div>

      <div className="cx-gi-tabs" role="tablist">
        <button type="button" role="tab" aria-selected={tab === 'members'} onClick={() => setTab('members')}>
          Members
        </button>
        <button type="button" role="tab" aria-selected={tab === 'media'} onClick={() => setTab('media')}>
          Media{media.length ? ` (${media.length})` : ''}
        </button>
        {team && (
          <button type="button" role="tab" aria-selected={tab === 'settings'} onClick={() => setTab('settings')}>
            Settings
          </button>
        )}
      </div>

      {tab === 'members' &&
        (!members ? (
          <Loading label="Loading members" />
        ) : (
          <>
            {gid && team && (
              <div className="cx-gi-invite">
                <button type="button" className="cx-gi-act" onClick={() => setAdding(true)}>
                  <span className="cx-gi-act-ico" aria-hidden="true">
                    <Icon name="plus" size={20} />
                  </span>
                  Add people
                </button>
                <button type="button" className="cx-gi-act" onClick={() => setInviting(true)}>
                  <span className="cx-gi-act-ico" aria-hidden="true">
                    <Icon name="link" size={20} />
                  </span>
                  Invite with a link
                </button>
              </div>
            )}
            <label className="cx-search cx-gi-search">
              <Icon name="search" size={20} />
              <input type="search" placeholder="Search members" value={q} onChange={(e) => setQ(e.target.value)} />
            </label>
            <ul className="cx-gi-list">
              {list.map((p) => (
                <MemberRow key={p.id} p={p} me={me.id} onMenu={team ? setActing : undefined} />
              ))}
              {list.length === 0 && <li className="cx-gi-none">No one matches “{q}”.</li>}
            </ul>
            {gid && (
              <button
                type="button"
                className="btn btn-sm cx-ln-delete cx-gi-leave"
                onClick={async () => {
                  const del = team;
                  const ok = await ask({
                    title: del ? `Delete ${info.name}?` : `Leave ${info.name}?`,
                    body: del ? 'The group and all its messages are removed for everyone.' : 'You can join again with a new invite link.',
                    confirm: del ? 'Delete group' : 'Leave',
                    danger: true,
                  });
                  if (!ok) return;
                  try {
                    await (del ? api.deleteGroup(gid) : api.leaveGroup(gid));
                    toast(del ? 'Group deleted' : 'You left the group');
                    navigate('/messages');
                  } catch (e) {
                    toast((e as Error).message);
                  }
                }}
              >
                {team ? 'Delete group' : 'Leave group'}
              </button>
            )}
            {team && removed.length > 0 && (
              <section className="cx-gi-removed">
                <h2>Not in the group</h2>
                <ul className="cx-gi-list">
                  {removed.map(({ profile: p, banned }) => (
                    <li key={p.id} className="cx-gi-row">
                      <A path={`/u/${p.handle}`} className="cx-gi-member">
                        <Avatar p={p} size={44} />
                        <span className="cx-gi-text">
                          <b>{p.name}</b>
                          <small>{banned ? 'Banned' : 'Removed'}</small>
                        </span>
                      </A>
                      <button
                        type="button"
                        className="btn btn-light btn-sm"
                        onClick={async () => {
                          await api.addToGroup(p.id).then(() => toast(`${p.name} is back in the group`)).catch((e: Error) => toast(e.message));
                          reloadMembers();
                        }}
                      >
                        Add back
                      </button>
                    </li>
                  ))}
                </ul>
              </section>
            )}
          </>

        ))}

      {tab === 'media' &&
        (media.length === 0 ? (
          <Empty title="No photos or videos yet" />
        ) : (
          <ul className="cx-gi-media">
            {media.map((m) => (
              <li key={m.id}>
                <button type="button" onClick={() => setViewing(m)} aria-label={m.kind === 'video' ? 'Play video' : 'Open photo'}>
                  {m.kind === 'image' ? <img src={m.thumb || m.media_url!} alt="" loading="lazy" /> : m.thumb ? <img src={m.thumb} alt="" /> : <Icon name="video" size={26} />}
                  {m.kind === 'video' && (
                    <span className="cx-gi-play">
                      <Icon name="play" size={16} filled />
                    </span>
                  )}
                </button>
              </li>
            ))}
          </ul>
        ))}

      {tab === 'settings' && team && (
        <div className="cx-gi-settings">
          <section>
            <h2>Who can post</h2>
            <div className="cx-look-seg cx-gi-seg" role="radiogroup">
              <button type="button" role="radio" aria-checked={!info.announce_only} className={!info.announce_only ? 'is-on' : ''} onClick={() => save({ announce_only: false }, 'Everyone can post')}>
                Everyone
              </button>
              <button type="button" role="radio" aria-checked={info.announce_only} className={info.announce_only ? 'is-on' : ''} onClick={() => save({ announce_only: true }, gid ? 'Only you can post' : 'Only the team can post')}>
                {gid ? 'Only me' : 'Only the team'}
              </button>
            </div>
          </section>
          <section>
            <h2>What new members can see</h2>
            <ul className="cx-gi-options" role="radiogroup">
              {HISTORY.map(([value, label]) => (
                <li key={value}>
                  <button type="button" role="radio" aria-checked={(info.history ?? 'all') === value} onClick={() => save({ history: value })}>
                    <span>{label}</span>
                    {(info.history ?? 'all') === value && <Icon name="check" size={20} />}
                  </button>
                </li>
              ))}
            </ul>
          </section>
          {info.photo_url && (
            <button type="button" className="btn btn-sm cx-ln-delete" onClick={() => save({ photo_url: null }, 'Group photo removed')}>
              Remove group photo
            </button>
          )}
        </div>
      )}

      {acting && (
        <div className="cx-sheet-wrap" onClick={() => setActing(null)}>
          <div className="cx-sheet cx-drag" role="menu" ref={sheet} onClick={(e) => e.stopPropagation()}>
            <span className="cx-grab" aria-hidden="true" />
            <p className="cx-sheet-title">{acting.name}</p>
            <button type="button" role="menuitem" onClick={() => navigate(`/u/${acting.handle}`)}>
              <Icon name="user" /> View profile
            </button>
            <button
              type="button"
              role="menuitem"
              className="cx-danger"
              onClick={() => {
                const p = acting;
                setActing(null);
                outOfGroup(api, ask, toast, p, false, reloadMembers);
              }}
            >
              <Icon name="out" /> Remove from the group
            </button>
            {!gid && (
              <button
                type="button"
                role="menuitem"
                className="cx-danger"
                onClick={() => {
                  const p = acting;
                  setActing(null);
                  outOfGroup(api, ask, toast, p, true, reloadMembers);
                }}
              >
                <Icon name="close" /> Ban from the group
              </button>
            )}
            <button type="button" role="menuitem" onClick={() => setActing(null)}>
              Cancel
            </button>
          </div>
        </div>
      )}

      {adding && gid && <AddPeople gid={gid} have={new Set((members ?? []).map((p) => p.id))} onClose={() => setAdding(false)} onDone={reloadMembers} />}
      {inviting && gid && <InviteSheet gid={gid} name={info.name ?? ''} onClose={() => setInviting(false)} />}
      {viewing && <Viewer m={viewing} onClose={() => setViewing(null)} onSave={() => saveToPhone(viewing, toast)} />}
    </div>
  );
}

/* ================= Your own groups ================= */
/** Grand Sensei: pick students to put in the group */
function AddPeople({ gid, have, onClose, onDone }: { gid: string; have: Set<string>; onClose: () => void; onDone: () => void }) {
  const { api, toast } = useConnect();
  const sheet = useDragToClose<HTMLDivElement>(onClose);
  const [all, setAll] = useState<Profile[] | null>(null);
  const [q, setQ] = useState('');
  const [pick, setPick] = useState<Set<string>>(() => new Set());
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    api.groupMembers(null).then((l) => setAll(l.filter((p) => !have.has(p.id)))).catch(() => setAll([]));
  }, [api]);
  const term = q.trim().toLowerCase();
  const list = (all ?? []).filter((p) => !term || p.name.toLowerCase().includes(term) || p.handle.toLowerCase().includes(term));
  const flip = (id: string) =>
    setPick((s) => {
      const n = new Set(s);
      if (n.has(id)) n.delete(id);
      else n.add(id);
      return n;
    });
  const add = async () => {
    setBusy(true);
    try {
      const n = await api.addPeopleToGroup(gid, [...pick]);
      toast(n === 1 ? '1 person added' : `${n} people added`);
      onDone();
      onClose();
    } catch (e) {
      toast((e as Error).message);
      setBusy(false);
    }
  };
  return (
    <div className="cx-sheet-wrap" onClick={onClose}>
      <div className="cx-sheet cx-drag cx-addp" role="dialog" aria-label="Add people" ref={sheet} onClick={(e) => e.stopPropagation()}>
        <span className="cx-grab" aria-hidden="true" />
        <h2 className="cx-fwd-title">Add people</h2>
        <label className="cx-search cx-gi-search">
          <Icon name="search" size={20} />
          <input type="search" placeholder="Search students" value={q} onChange={(e) => setQ(e.target.value)} />
        </label>
        {!all ? (
          <Loading />
        ) : (
          <ul className="cx-fwd-list" data-scroll>
            {list.map((p) => (
              <li key={p.id}>
                <button type="button" className="cx-fwd-row cx-addp-row" aria-pressed={pick.has(p.id)} onClick={() => flip(p.id)}>
                  <Avatar p={p} size={40} />
                  <span className="cx-fwd-name">
                    <span className="cx-name-text">{p.name}</span>
                    {(p.is_student || p.is_sensei) && <BeltBadge p={p} small />}
                  </span>
                  <span className={pick.has(p.id) ? 'cx-addp-tick is-on' : 'cx-addp-tick'} aria-hidden="true">
                    {pick.has(p.id) && <Icon name="check" size={16} />}
                  </span>
                </button>
              </li>
            ))}
            {list.length === 0 && <li className="cx-fwd-note">{all.length ? `No one matches “${q}”.` : 'Everyone is already in the group.'}</li>}
          </ul>
        )}
        <button type="button" className="btn btn-primary cx-addp-go" disabled={!pick.size || busy} onClick={add}>
          {busy ? 'Adding…' : pick.size ? `Add ${pick.size}` : 'Add'}
        </button>
      </div>
    </div>
  );
}

/** Grand Sensei: a link that works for 3 days, sent with a message */
function InviteSheet({ gid, name, onClose }: { gid: string; name: string; onClose: () => void }) {
  const { api, toast } = useConnect();
  const sheet = useDragToClose<HTMLDivElement>(onClose);
  const [msg, setMsg] = useState(`Join ${name} on Motion Dojo Connect.`);
  const [link, setLink] = useState('');
  const [busy, setBusy] = useState(false);
  const make = async () => {
    setBusy(true);
    try {
      const t = await api.createInvite(gid, msg.trim());
      setLink(new URL(to(`/join/${t}`), window.location.href).href);
    } catch (e) {
      toast((e as Error).message);
    } finally {
      setBusy(false);
    }
  };
  const text = `${msg.trim()}\n${link}`;
  const share = async () => {
    try {
      if (navigator.share) await navigator.share({ title: name, text: msg.trim(), url: link });
      else {
        await navigator.clipboard.writeText(text);
        toast('Copied');
      }
    } catch {
      /* closed the share sheet */
    }
  };
  return (
    <div className="cx-sheet-wrap" onClick={onClose}>
      <div className="cx-sheet cx-drag cx-invite" role="dialog" aria-label="Invite link" ref={sheet} onClick={(e) => e.stopPropagation()}>
        <span className="cx-grab" aria-hidden="true" />
        <h2 className="cx-fwd-title">Invite with a link</h2>
        {!link ? (
          <>
            <label className="cx-invite-label" htmlFor="cx-invite-msg">
              Message
            </label>
            <textarea id="cx-invite-msg" className="cx-invite-msg" rows={4} maxLength={600} value={msg} onChange={(e) => setMsg(e.target.value)} />
            <p className="cx-fwd-note">The link works for 3 days.</p>
            <button type="button" className="btn btn-primary cx-addp-go" disabled={busy} onClick={make}>
              {busy ? 'Making link…' : 'Make link'}
            </button>
          </>
        ) : (
          <>
            <div className="cx-invite-out">
              <p>{msg.trim()}</p>
              <a href={link}>{link}</a>
            </div>
            <p className="cx-fwd-note">Expires {new Date(Date.now() + 3 * 864e5).toLocaleDateString([], { weekday: 'short', day: 'numeric', month: 'short' })}.</p>
            <div className="cx-invite-btns">
              <button type="button" className="btn btn-primary" onClick={share}>
                Share
              </button>
              <button
                type="button"
                className="btn btn-light"
                onClick={() =>
                  navigator.clipboard
                    .writeText(text)
                    .then(() => toast('Copied'))
                    .catch(() => toast('Couldn’t copy'))
                }
              >
                Copy
              </button>
            </div>
          </>
        )}
      </div>
    </div>
  );
}

/** Grand Sensei: name a new group, then add people */
export function NewGroupSheet({ onClose }: { onClose: () => void }) {
  const { api, toast } = useConnect();
  const sheet = useDragToClose<HTMLDivElement>(onClose);
  const [name, setName] = useState('');
  const [busy, setBusy] = useState(false);
  const create = async () => {
    setBusy(true);
    try {
      const gid = await api.createGroup(name.trim());
      onClose();
      navigate(`${groupPath(gid)}/info`);
    } catch (e) {
      toast((e as Error).message);
      setBusy(false);
    }
  };
  return (
    <div className="cx-sheet-wrap" onClick={onClose}>
      <div className="cx-sheet cx-drag cx-invite" role="dialog" aria-label="New group" ref={sheet} onClick={(e) => e.stopPropagation()}>
        <span className="cx-grab" aria-hidden="true" />
        <h2 className="cx-fwd-title">New group</h2>
        <label className="cx-invite-label" htmlFor="cx-group-name">
          Group name
        </label>
        <input id="cx-group-name" className="cx-invite-name" maxLength={60} value={name} onChange={(e) => setName(e.target.value)} placeholder="Phase 3 crew" autoFocus />
        <button type="button" className="btn btn-primary cx-addp-go" disabled={!name.trim() || busy} onClick={create}>
          {busy ? 'Creating…' : 'Create'}
        </button>
      </div>
    </div>
  );
}

/** What someone sees when they open an invite link */
export function JoinGroupScreen({ token }: { token: string }) {
  const { api, me, signedIn, toast } = useConnect();
  const [inv, setInv] = useState<GroupInvite | null | undefined>(undefined);
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    api.getInvite(token).then(setInv).catch(() => setInv(null));
  }, [api, token, me?.id]);
  if (inv === undefined) return <Loading />;
  if (!inv) return <Empty title="This invite link isn’t valid" />;
  if (inv.joined) {
    navigate(groupPath(inv.gid));
    return <Loading />;
  }
  const join = async () => {
    if (!signedIn) {
      try {
        localStorage.setItem('cx-join', token);
      } catch {
        /* storage blocked */
      }
      return navigate('/login');
    }
    setBusy(true);
    try {
      const gid = await api.joinInvite(token);
      navigate(groupPath(gid));
    } catch (e) {
      toast((e as Error).message);
      setBusy(false);
    }
  };
  return (
    <div className="cx-col cx-joinpage">
      <GroupPhoto url={inv.photo_url} size={96} name={inv.name} />
      <h1>{inv.name}</h1>
      <p className="cx-join-count">{inv.members === 1 ? '1 member' : `${inv.members} members`}</p>
      {inv.message && (
        <div className="cx-join-msg">
          <p>{inv.message}</p>
          {inv.sender && <small>{inv.sender}</small>}
        </div>
      )}
      {inv.expired ? (
        <p className="cx-join-note">This link has expired. Ask the Grand Sensei for a new one.</p>
      ) : (
        <>
          <button type="button" className="btn btn-primary cx-join-go" disabled={busy} onClick={join}>
            {busy ? 'Joining…' : signedIn ? 'Join group' : 'Sign in to join'}
          </button>
          <p className="cx-join-note">Link expires {new Date(inv.expires_at).toLocaleDateString([], { weekday: 'short', day: 'numeric', month: 'short' })}</p>
        </>
      )}
    </div>
  );
}
