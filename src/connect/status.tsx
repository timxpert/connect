'use client';

/* Status: the Grand Sensei's photos, videos and text that disappear after
   24 hours, like WhatsApp status. Only the Grand Sensei posts. Everyone
   signed in can watch, like, react and reply; a reply goes to the Grand
   Sensei's chat with the status quoted. */

import React, { useCallback, useEffect, useRef, useState } from 'react';
import { useConnect } from './context';
import { peek } from './cache';
import { useShown } from './shown';
import { timeAgo } from './media';
import { videoSeconds, compressVideo } from './compress';
import { A, Avatar, Icon, SenseiBadge } from './ui';
import type { Status, StatusViewer as Viewer } from './types';

const CHANGED = 'cx:status-changed';
const OPEN = 'cx:status-open';
const COMPOSE = 'cx:status-compose';
const SHOW_MS = 6000;
const MAX_SECONDS = 60;
export const STATUS_BGS = ['#6d32e8', '#6e257e', '#140a2e', '#c8ff3d', '#a77bff', '#e0245e', '#ff8a00', '#1d63d8', '#1e8449', '#ffffff'];
export const STATUS_FONTS: { key: string; name: string; css: string; size?: number }[] = [
  { key: 'jakarta', name: 'Clean', css: "'Plus Jakarta Sans', system-ui, sans-serif" },
  { key: 'bebas', name: 'Bold', css: "'Bebas Neue', Impact, sans-serif", size: 1.35 },
  { key: 'playfair', name: 'Serif', css: "'Playfair Display', Georgia, serif" },
  { key: 'pacifico', name: 'Script', css: "'Pacifico', cursive", size: 0.9 },
  { key: 'caveat', name: 'Hand', css: "'Caveat', cursive", size: 1.3 },
  { key: 'mono', name: 'Mono', css: "'Space Mono', ui-monospace, monospace", size: 0.85 },
];
const fontOf = (k: string | null | undefined) => STATUS_FONTS.find((f) => f.key === k) ?? STATUS_FONTS[0];
/** The extra fonts load only when a status needs them */
function loadFonts() {
  if (document.getElementById('cx-st-fonts')) return;
  const l = document.createElement('link');
  l.id = 'cx-st-fonts';
  l.rel = 'stylesheet';
  l.href = 'https://fonts.googleapis.com/css2?family=Bebas+Neue&family=Caveat:wght@600&family=Pacifico&family=Playfair+Display:wght@600&family=Space+Mono:wght@700&display=swap';
  document.head.appendChild(l);
}
export const REACTIONS = ['😍', '🔥', '😂', '😮', '👏', '🙏'];

const live = (list: Status[] | null | undefined) => (list ?? []).filter((s) => Date.parse(s.expires_at) > Date.now());
/** Black words on light colours (Electric Lime, white…), white on dark ones (Dojo Violet…) */
const inkOn = (bg: string | null) => {
  const m = /^#([0-9a-f]{2})([0-9a-f]{2})([0-9a-f]{2})$/i.exec(bg ?? '');
  if (!m) return '#fff';
  const [r, g, b] = m.slice(1).map((h) => parseInt(h, 16) / 255).map((c) => (c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4));
  const lum = 0.2126 * r + 0.7152 * g + 0.0722 * b;
  return lum > 0.4 ? '#000' : '#fff';
};

export const openStatus = (at?: number) => window.dispatchEvent(new CustomEvent(OPEN, { detail: at }));
export const openStatusComposer = (kind: 'text' | 'media') => window.dispatchEvent(new CustomEvent(COMPOSE, { detail: kind }));
const changed = () => window.dispatchEvent(new Event(CHANGED));
const NOTE = 'cx:status-note';
/** A quiet line inside the status screen (other app messages stay hidden there) */
const stNote = (t: string) => window.dispatchEvent(new CustomEvent(NOTE, { detail: t }));

/* One list shared by the feed line and the viewer */
let shared: Status[] | null = null;
const subs = new Set<(l: Status[]) => void>();
const put = (l: Status[]) => {
  shared = live(l);
  subs.forEach((f) => f(shared!));
};

/** The active statuses, refreshed when the app comes back or a status changes */
export function useStatuses() {
  const { api, me } = useConnect();
  const [list, setLocal] = useState<Status[]>(() => shared ?? live(peek<Status[]>('listStatuses')));
  useEffect(() => {
    subs.add(setLocal);
    return () => {
      subs.delete(setLocal);
    };
  }, []);
  const load = useCallback(() => {
    if (!me) return;
    api.listStatuses().then(put, () => {});
  }, [api, me]);
  const setList = useCallback((f: (l: Status[]) => Status[]) => put(f(shared ?? [])), []);
  useEffect(() => {
    if (!me) {
      put([]);
      return;
    }
    load();
    const back = () => document.visibilityState === 'visible' && load();
    const tick = window.setInterval(() => {
      // a status that just turned 24 hours old goes away
      if (shared && shared.some((x) => Date.parse(x.expires_at) <= Date.now())) put(shared);
    }, 30_000);
    window.addEventListener(CHANGED, load);
    document.addEventListener('visibilitychange', back);
    return () => {
      window.clearInterval(tick);
      window.removeEventListener(CHANGED, load);
      document.removeEventListener('visibilitychange', back);
    };
  }, [me, load]);
  return { list, setList, load };
}

/* ---------------- The line at the top of the feed ---------------- */

/** A ring split into one piece per status; violet for new, grey once seen */
function Ring({ items, size }: { items: Status[]; size: number }) {
  const n = Math.max(1, items.length);
  const r = size / 2 - 2;
  const c = 2 * Math.PI * r;
  const gap = n > 1 ? Math.min(6, c / n / 4) : 0;
  const seg = c / n - gap;
  return (
    <svg className="cx-st-ring" width={size} height={size} viewBox={`0 0 ${size} ${size}`} aria-hidden="true">
      {items.map((s, i) => (
        <circle
          key={s.id}
          cx={size / 2}
          cy={size / 2}
          r={r}
          fill="none"
          strokeWidth={2.5}
          className={s.seen ? 'is-seen' : ''}
          strokeDasharray={`${seg} ${c - seg}`}
          strokeDashoffset={-(i * (seg + gap)) + c / 4}
          strokeLinecap="round"
        />
      ))}
    </svg>
  );
}

/** A small round picture of one status */
function Thumb({ s, size }: { s: Status; size: number }) {
  const box = { width: size, height: size };
  if (s.kind === 'image' && s.media_url) return <img className="cx-st-thumb" src={s.media_url} alt="" style={box} />;
  if (s.kind === 'video')
    return (
      <span className="cx-st-thumb" style={{ ...box, background: '#140a2e', color: '#fff' }}>
        <Icon name="play" size={size * 0.36} />
      </span>
    );
  const bg = s.bg || STATUS_BGS[0];
  return (
    <span className="cx-st-thumb is-text" style={{ ...box, background: bg, color: inkOn(bg), fontFamily: fontOf(s.font).css, fontSize: Math.max(5, size * 0.11) }}>
      <span>{s.body.slice(0, 90)}</span>
    </span>
  );
}

/** "Just now", "52 minutes ago", "Today, 10:22 AM", like WhatsApp */
function when(iso: string) {
  const m = Math.floor((Date.now() - Date.parse(iso)) / 60000);
  if (m < 1) return 'Just now';
  if (m < 60) return `${m} ${m === 1 ? 'minute' : 'minutes'} ago`;
  return clock(iso);
}

/** "Today, 10:42 AM" / "Yesterday, 9:05 PM" */
function clock(iso: string) {
  const d = new Date(iso);
  const t = d.toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' });
  const day = new Date();
  day.setHours(0, 0, 0, 0);
  return d >= day ? `Today, ${t}` : `Yesterday, ${t}`;
}

/** The Status tab */
export function StatusScreen() {
  const { api, me, signedIn, ask, toast } = useConnect();
  const { list, setList, load } = useStatuses();
  const shown = useShown();
  useEffect(() => {
    if (shown) load();
  }, [shown, load]);
  const [menu, setMenu] = useState<string | null>(null);
  const [seenBy, setSeenBy] = useState<Status | null>(null);
  useEffect(() => {
    if (list.some((s) => s.kind === 'text' && s.font && s.font !== 'jakarta')) loadFonts();
  }, [list]);
  useEffect(() => {
    if (!menu) return;
    const off = () => setMenu(null);
    window.addEventListener('click', off);
    return () => window.removeEventListener('click', off);
  }, [menu]);

  if (!me) {
    return (
      <div className="cx-col cx-st-page">
        <h1 className="cx-st-title">Status</h1>
        <p className="cx-st-empty">
          {signedIn ? (
            'Set up your profile to see status updates.'
          ) : (
            <>
              <A path="/login">Sign in</A> to see the Grand Sensei’s status.
            </>
          )}
        </p>
      </div>
    );
  }

  // Members: one line for the Grand Sensei, like a contact on WhatsApp
  if (!me.is_sensei) {
    const last = list[list.length - 1];
    return (
      <div className="cx-col cx-st-page">
        <h1 className="cx-st-title">Status</h1>
        {last ? (
          <button type="button" className="cx-st-who cx-st-contact" onClick={() => openStatus()}>
            <span className="cx-st-face is-big">
              <Ring items={list} size={64} />
              <Thumb s={last} size={54} />
            </span>
            <span className="cx-st-text">
              <b>
                {last.author.name}
                <SenseiBadge />
              </b>
              <small>{when(last.created_at)}</small>
            </span>
          </button>
        ) : (
          <p className="cx-st-empty">When the Grand Sensei posts a status, it shows here for 24 hours.</p>
        )}
      </div>
    );
  }

  // The Grand Sensei: each status with its views, newest first
  const mine = list.filter((s) => s.author_id === me.id);
  const remove = async (s: Status) => {
    const ok = await ask({ title: 'Delete this status?', body: 'Everyone stops seeing it now.', confirm: 'Delete', danger: true });
    if (!ok) return;
    try {
      await api.deleteStatus(s.id);
      setList((l) => l.filter((x) => x.id !== s.id));
      toast('Status deleted');
    } catch (e) {
      toast((e as Error).message);
    }
  };
  return (
    <div className="cx-col cx-st-page">
      <h1 className="cx-st-title">My status</h1>
      {mine.length === 0 ? (
        <button type="button" className="cx-st-who cx-st-contact" onClick={() => openStatusComposer('media')}>
          <span className="cx-st-face is-big">
            <Avatar p={me} size={54} />
            <span className="cx-st-plus" aria-hidden="true">
              <Icon name="plus" size={14} />
            </span>
          </span>
          <span className="cx-st-text">
            <b>Add a status</b>
            <small>It disappears after 24 hours</small>
          </span>
        </button>
      ) : (
        <ol className="cx-st-my">
          {[...mine].reverse().map((s) => (
            <li key={s.id}>
              <button type="button" className="cx-st-open" onClick={() => openStatus(mine.indexOf(s))}>
                <Thumb s={s} size={52} />
                <span className="cx-st-text">
                  <b>
                    {s.views ?? 0} {s.views === 1 ? 'view' : 'views'}
                    {(s.likes ?? 0) > 0 && (
                      <>
                        <span className="cx-st-sep">·</span>
                        <span className="cx-st-heart" aria-label={`${s.likes} ${s.likes === 1 ? 'like' : 'likes'}`}>
                          <Icon name="heart" size={18} filled />
                        </span>
                      </>
                    )}
                  </b>
                  <small>{when(s.created_at)}</small>
                </span>
              </button>
              <button
                type="button"
                className="cx-icon-btn cx-icon-flat cx-st-more"
                aria-label="More"
                aria-expanded={menu === s.id}
                onClick={(e) => {
                  e.stopPropagation();
                  setMenu(menu === s.id ? null : s.id);
                }}
              >
                <Icon name="more" />
              </button>
              {menu === s.id && (
                <div className="cx-st-menu" role="menu">
                  <button type="button" role="menuitem" onClick={() => setSeenBy(s)}>
                    Seen by
                  </button>
                  <button type="button" role="menuitem" onClick={() => remove(s)}>
                    Delete
                  </button>
                </div>
              )}
            </li>
          ))}
        </ol>
      )}
      <div className="cx-st-fabs">
        <button type="button" className="cx-st-fab is-small" onClick={() => openStatusComposer('text')} aria-label="Write a text status">
          <Icon name="pen" size={20} />
        </button>
        <button type="button" className="cx-st-fab" onClick={() => openStatusComposer('media')} aria-label="Add a photo or video status">
          <Icon name="camera" size={24} />
        </button>
      </div>
      {seenBy && <Viewers s={seenBy} onClose={() => setSeenBy(null)} />}
    </div>
  );
}

/** For the tab bar: how many statuses you haven't watched */
export function useUnseenStatus() {
  const { me } = useConnect();
  const { list } = useStatuses();
  return me && !me.is_sensei ? list.filter((s) => !s.seen).length : 0;
}

/* ---------------- Back button closes full-screen layers ---------------- */
function useBackToClose(open: boolean, close: () => void) {
  const closeRef = useRef(close);
  closeRef.current = close;
  useEffect(() => {
    if (!open) return;
    let popped = false;
    window.history.pushState({ ...(window.history.state ?? {}), cxLayer: Date.now() }, '');
    const onPop = () => {
      popped = true;
      closeRef.current();
    };
    window.addEventListener('popstate', onPop);
    return () => {
      window.removeEventListener('popstate', onPop);
      if (!popped) window.history.back();
    };
  }, [open]);
}

/* ---------------- Watching ---------------- */

export function StatusLayer() {
  const { api, me, toast } = useConnect();
  const { list, setList } = useStatuses();
  const listRef = useRef(list);
  listRef.current = list;
  const [open, setOpen] = useState(false);
  const [compose, setCompose] = useState<'text' | 'media' | null>(null);
  const [i, setI] = useState(0);

  useEffect(() => {
    const o = (e: Event) => {
      const at = (e as CustomEvent<number | undefined>).detail;
      const l = listRef.current;
      const items = me?.is_sensei ? l.filter((s) => s.author_id === me?.id) : l;
      const first = items.findIndex((s) => !s.seen);
      setI(typeof at === 'number' ? at : first < 0 ? 0 : first);
      setOpen(true);
    };
    const c = (e: Event) => setCompose((e as CustomEvent<'text' | 'media'>).detail);
    window.addEventListener(OPEN, o);
    window.addEventListener(COMPOSE, c);
    return () => {
      window.removeEventListener(OPEN, o);
      window.removeEventListener(COMPOSE, c);
    };
  }, [me]);

  const close = useCallback(() => setOpen(false), []);
  useEffect(() => {
    const on = open || Boolean(compose);
    document.documentElement.classList.toggle('cx-st-on', on);
    return () => document.documentElement.classList.remove('cx-st-on');
  }, [open, compose]);
  useBackToClose(open, close);
  const closeCompose = useCallback(() => setCompose(null), []);
  useBackToClose(Boolean(compose), closeCompose);

  if (!me) return null;
  const items = me.is_sensei ? list.filter((s) => s.author_id === me.id) : list;
  const patch = (id: string, p: Partial<Status>) => setList((l) => l.map((s) => (s.id === id ? { ...s, ...p } : s)));

  return (
    <>
      {open && items.length > 0 && (
        <Player
          items={items}
          i={Math.min(i, items.length - 1)}
          setI={setI}
          onClose={close}
          onSeen={(s) => {
            if (s.seen) return;
            patch(s.id, { seen: true });
            api.seeStatus(s.id).catch(() => {});
          }}
          onLike={(s, on) => {
            patch(s.id, { liked: on, seen: true });
            api.likeStatus(s.id, on).catch((e: Error) => {
              patch(s.id, { liked: !on });
              stNote(e.message);
            });
          }}
          onReact={(s, emoji) => {
            const next = s.reaction === emoji ? null : emoji;
            patch(s.id, { reaction: next, seen: true });
            api.reactStatus(s.id, next).catch(
              (e: Error) => {
                patch(s.id, { reaction: s.reaction });
                stNote(e.message);
              },
            );
          }}
          onReply={async (s, text) => {
            await api.replyStatus(s, text);
          }}
          onDelete={async (s) => {
            await api.deleteStatus(s.id);
            setList((l) => l.filter((x) => x.id !== s.id));
            if (items.length <= 1) {
              toast('Status deleted');
              setOpen(false);
            } else {
              stNote('Deleted');
              setI((n) => Math.max(0, Math.min(n, items.length - 2)));
            }
          }}
        />
      )}
      {compose && (
        <Composer
          start={compose}
          onClose={closeCompose}
          onPosted={(s) => {
            setList((l) => [...l, s]);
            setCompose(null);
            changed();
            toast('Posted');
          }}
        />
      )}
    </>
  );
}

function Player({
  items,
  i,
  setI,
  onClose,
  onSeen,
  onLike,
  onReact,
  onReply,
  onDelete,
}: {
  items: Status[];
  i: number;
  setI: (n: number) => void;
  onClose: () => void;
  onSeen: (s: Status) => void;
  onLike: (s: Status, on: boolean) => void;
  onReact: (s: Status, emoji: string) => void;
  onReply: (s: Status, text: string) => Promise<void>;
  onDelete: (s: Status) => Promise<void>;
}) {
  const { me, ask } = useConnect();
  const s = items[i];
  const own = s.author_id === me?.id;
  const [held, setHeld] = useState(false);
  const [typing, setTyping] = useState(false);
  const [sheet, setSheet] = useState(false);
  const [ready, setReady] = useState(s.kind === 'text');
  const [p, setP] = useState(0);
  const [text, setText] = useState('');
  const [sending, setSending] = useState(false);
  const [pop, setPop] = useState<string | null>(null);
  const [note, setNote] = useState('');
  const say = (t: string) => {
    setNote(t);
    window.setTimeout(() => setNote((n) => (n === t ? '' : n)), 1800);
  };
  useEffect(() => {
    const h = (e: Event) => say((e as CustomEvent<string>).detail);
    window.addEventListener(NOTE, h);
    return () => window.removeEventListener(NOTE, h);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  useEffect(() => {
    if (s.kind === 'text' && s.font && s.font !== 'jakarta') loadFonts();
  }, [s.kind, s.font]);
  const vid = useRef<HTMLVideoElement>(null);
  const box = useRef<HTMLInputElement>(null);
  const paused = held || typing || sheet || !ready;

  const next = useCallback(() => (i < items.length - 1 ? setI(i + 1) : onClose()), [i, items.length, setI, onClose]);
  const prev = () => (i > 0 ? setI(i - 1) : setP(0));

  // a new status: start from the beginning
  useEffect(() => {
    setP(0);
    setReady(s.kind === 'text');
    onSeen(s);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [s.id]);

  // the bar fills; photos and text show for 6 seconds, videos for their length
  const pRef = useRef(0);
  pRef.current = p;
  useEffect(() => {
    if (paused) {
      vid.current?.pause();
      return;
    }
    if (s.kind === 'video') {
      const v = vid.current;
      v?.play().catch(() => {
        if (v) {
          v.muted = true;
          v.play().catch(() => {});
        }
      });
      let raf = 0;
      const step = () => {
        if (v && v.duration) setP(Math.min(1, v.currentTime / v.duration));
        raf = requestAnimationFrame(step);
      };
      raf = requestAnimationFrame(step);
      return () => cancelAnimationFrame(raf);
    }
    let raf = 0;
    const from = performance.now() - pRef.current * SHOW_MS;
    const step = (t: number) => {
      const share = (t - from) / SHOW_MS;
      if (share >= 1) {
        setP(1);
        next();
        return;
      }
      setP(share);
      raf = requestAnimationFrame(step);
    };
    raf = requestAnimationFrame(step);
    return () => cancelAnimationFrame(raf);
  }, [paused, s.id, s.kind, next]);

  // Escape closes, arrows move
  useEffect(() => {
    const k = (e: KeyboardEvent) => {
      if (typing) return;
      if (e.key === 'Escape') onClose();
      if (e.key === 'ArrowRight') next();
      if (e.key === 'ArrowLeft') prev();
    };
    window.addEventListener('keydown', k);
    return () => window.removeEventListener('keydown', k);
  });

  // tap the left side to go back, the right to go on, hold to pause, swipe down to close
  const touch = useRef<{ x: number; y: number; t: number; timer: number } | null>(null);
  const [dy, setDy] = useState(0);
  const down = (e: React.PointerEvent) => {
    if (typing) {
      box.current?.blur();
      return;
    }
    const timer = window.setTimeout(() => setHeld(true), 180);
    touch.current = { x: e.clientX, y: e.clientY, t: Date.now(), timer };
  };
  const move = (e: React.PointerEvent) => {
    const t = touch.current;
    if (!t) return;
    const d = e.clientY - t.y;
    if (d > 10) setDy(d);
  };
  const up = (e: React.PointerEvent) => {
    const t = touch.current;
    touch.current = null;
    if (!t) return;
    window.clearTimeout(t.timer);
    const wasHeld = Date.now() - t.t > 180;
    setHeld(false);
    const d = e.clientY - t.y;
    setDy(0);
    if (d > 110) return onClose();
    if (wasHeld || Math.abs(d) > 20) return;
    const w = (e.currentTarget as HTMLElement).clientWidth;
    if (e.clientX < w * 0.3) prev();
    else next();
  };

  const send = async () => {
    const body = text.trim();
    if (!body || sending) return;
    setSending(true);
    try {
      await onReply(s, body);
      setText('');
      say('Sent');
      box.current?.blur();
    } catch (e) {
      say((e as Error).message);
    } finally {
      setSending(false);
    }
  };

  const react = (emoji: string) => {
    onReact(s, emoji);
    if (s.reaction === emoji) say('Reaction removed');
    if (s.reaction !== emoji) {
      setPop(emoji);
      window.setTimeout(() => setPop(null), 900);
    }
    box.current?.blur();
  };

  const remove = async () => {
    setSheet(true);
    const ok = await ask({ title: 'Delete this status?', body: 'Everyone stops seeing it now.', confirm: 'Delete', danger: true });
    setSheet(false);
    if (ok) onDelete(s).catch((e: Error) => say(e.message));
  };

  const bg = s.kind === 'text' ? s.bg || STATUS_BGS[0] : '#000';
  const len = s.body.length;

  return (
    <div className="cx-st" role="dialog" aria-modal="true" aria-label={`Status by ${s.author.name}`} style={{ background: bg, transform: dy ? `translateY(${dy}px)` : undefined, opacity: dy ? Math.max(0.4, 1 - dy / 500) : undefined }}>
      <div className="cx-st-bars" aria-hidden="true">
        {items.map((x, n) => (
          <span key={x.id}>
            <i style={{ transform: `scaleX(${n < i ? 1 : n > i ? 0 : p})` }} />
          </span>
        ))}
      </div>
      <header className="cx-st-head" style={{ color: inkOn(s.kind === 'text' ? bg : null) }}>
        <A path={`/u/${s.author.handle}`} className="cx-st-by">
          <Avatar p={s.author} size={36} />
          <span>
            <b>
              {own ? 'My status' : s.author.name}
              {!own && <SenseiBadge />}
            </b>
            <small>{timeAgo(s.created_at)}</small>
          </span>
        </A>
        {own && (
          <button type="button" className="cx-icon-btn cx-icon-flat" onClick={remove} aria-label="Delete this status">
            <Icon name="trash" />
          </button>
        )}
        <button type="button" className="cx-icon-btn cx-icon-flat" onClick={onClose} aria-label="Close">
          <Icon name="close" />
        </button>
      </header>

      <div className="cx-st-stage" onPointerDown={down} onPointerMove={move} onPointerUp={up} onPointerCancel={() => { touch.current = null; setHeld(false); setDy(0); }} onContextMenu={(e) => e.preventDefault()}>
        {s.kind === 'text' ? (
          <p className={`cx-st-say${len < 60 ? ' is-big' : len > 200 ? ' is-small' : ''}`} style={{ color: inkOn(bg), fontFamily: fontOf(s.font).css, '--fs': fontOf(s.font).size ?? 1 } as React.CSSProperties}>
            {s.body}
          </p>
        ) : s.kind === 'image' ? (
          <img key={s.id} src={s.media_url ?? undefined} alt={s.body || 'Status photo'} onLoad={() => setReady(true)} onError={() => setReady(true)} draggable={false} />
        ) : (
          <video key={s.id} ref={vid} src={s.media_url ?? undefined} playsInline preload="auto" onCanPlay={() => setReady(true)} onWaiting={() => setReady(false)} onPlaying={() => setReady(true)} onEnded={next} onError={() => setReady(true)} />
        )}
        {!ready && <span className="cx-st-wait" aria-label="Loading" />}
        {pop && <span className="cx-st-pop" aria-hidden="true">{pop}</span>}
      </div>

      {s.kind !== 'text' && s.body && <p className="cx-st-caption">{s.body}</p>}

      {own ? (
        <footer className="cx-st-foot is-own">
          <button type="button" className="cx-st-views" onClick={() => setSheet(true)}>
            <Icon name="eye" size={18} />
            {s.views ? `Seen by ${s.views}` : 'No views yet'}
          </button>
        </footer>
      ) : (
        <footer className="cx-st-foot">
          {note && <span className="cx-st-note">{note}</span>}
          {typing && (
            <div className="cx-st-reacts" role="group" aria-label="React">
              {REACTIONS.map((e) => (
                <button key={e} type="button" className={s.reaction === e ? 'is-on' : ''} onPointerDown={(ev) => ev.preventDefault()} onClick={() => react(e)} aria-label={`React ${e}`} aria-pressed={s.reaction === e}>
                  {e}
                </button>
              ))}
            </div>
          )}
          <form
            className="cx-st-reply"
            onSubmit={(e) => {
              e.preventDefault();
              send();
            }}
          >
            <input
              ref={box}
              value={text}
              onChange={(e) => setText(e.target.value)}
              onFocus={() => setTyping(true)}
              onBlur={() => setTyping(false)}
              placeholder="Reply"
              maxLength={1000}
              enterKeyHint="send"
              aria-label={`Reply to ${s.author.name}`}
            />
            {s.reaction && !typing && (
              <button type="button" className="cx-st-mine" onClick={() => react(s.reaction!)} aria-label={`Remove your ${s.reaction} reaction`}>
                {s.reaction}
              </button>
            )}
            {text.trim() ? (
              <button type="submit" className="cx-st-send" disabled={sending} aria-label="Send reply">
                <Icon name="send" size={20} />
              </button>
            ) : (
              <button type="button" className={`cx-st-like${s.liked ? ' is-on' : ''}`} onPointerDown={(ev) => ev.preventDefault()} onClick={() => onLike(s, !s.liked)} aria-label={s.liked ? 'Unlike' : 'Like'} aria-pressed={s.liked}>
                <Icon name="heart" size={26} filled={s.liked} />
              </button>
            )}
          </form>
        </footer>
      )}

      {sheet && own && <Viewers s={s} onClose={() => setSheet(false)} />}
    </div>
  );
}

function Viewers({ s, onClose }: { s: Status; onClose: () => void }) {
  const { api } = useConnect();
  const [list, setList] = useState<Viewer[] | null>(null);
  useEffect(() => {
    api.statusViewers(s.id).then(setList, () => setList([]));
  }, [api, s.id]);
  const likes = list?.filter((v) => v.liked).length ?? 0;
  return (
    <div className="cx-sheet-wrap cx-st-sheet-wrap" onClick={onClose}>
      <div className="cx-sheet cx-likers-sheet cx-st-sheet" role="dialog" aria-label="Seen by" onClick={(e) => e.stopPropagation()}>
        <h2>
          {list === null ? 'Seen by' : list.length ? `Seen by ${list.length}` : 'No views yet'}
          {likes > 0 && <small> · {likes} {likes === 1 ? 'like' : 'likes'}</small>}
        </h2>
        {list === null ? (
          <p className="cx-st-none">Loading…</p>
        ) : list.length === 0 ? (
          <p className="cx-st-none">Nobody has watched it yet.</p>
        ) : (
          <ul>
            {list.map((v) => (
              <li key={v.user.id}>
                <A path={`/u/${v.user.handle}`}>
                  <Avatar p={v.user} size={40} />
                  <span className="cx-st-viewer">
                    <b>{v.user.name}</b>
                    <small>{clock(v.seen_at)}</small>
                  </span>
                  {v.liked && (
                    <span className="cx-st-liked" aria-label="Liked">
                      <Icon name="heart" size={18} filled />
                    </span>
                  )}
                  {v.reaction && <span className="cx-st-emoji" aria-label={`Reacted ${v.reaction}`}>{v.reaction}</span>}
                </A>
              </li>
            ))}
          </ul>
        )}
      </div>
    </div>
  );
}

/* ---------------- Posting (Grand Sensei) ---------------- */

function Composer({ start, onClose, onPosted }: { start: 'text' | 'media'; onClose: () => void; onPosted: (s: Status) => void }) {
  const { api } = useConnect();
  const [note, setNote] = useState('');
  const toast = (t: string) => {
    setNote(t);
    window.setTimeout(() => setNote((n) => (n === t ? '' : n)), 3000);
  };
  const [mode, setMode] = useState<'text' | 'media'>(start);
  const [bg, setBg] = useState(STATUS_BGS[0]);
  const [font, setFont] = useState(STATUS_FONTS[0].key);
  useEffect(loadFonts, []);
  const [body, setBody] = useState('');
  const [file, setFile] = useState<{ f: File; url: string; kind: 'image' | 'video'; seconds: number } | null>(null);
  const [progress, setProgress] = useState<number | null>(null);
  const pick = useRef<HTMLInputElement>(null);
  const area = useRef<HTMLTextAreaElement>(null);

  useEffect(() => {
    if (start === 'media') pick.current?.click();
    else area.current?.focus();
  }, [start]);
  useEffect(
    () => () => {
      if (file) URL.revokeObjectURL(file.url);
    },
    [file],
  );
  // the text box grows with the words, so they stay in the middle
  useEffect(() => {
    const a = area.current;
    if (!a) return;
    a.style.height = 'auto';
    a.style.height = `${a.scrollHeight}px`;
  }, [body, mode, font]);

  const choose = async (f: File | undefined) => {
    if (!f) {
      if (!file && mode === 'media') onClose();
      return;
    }
    const kind = f.type.startsWith('video') ? 'video' : f.type.startsWith('image') ? 'image' : null;
    if (!kind) return toast('Pick a photo or a video.');
    let seconds = 0;
    if (kind === 'video') {
      seconds = await videoSeconds(f);
      if (seconds > MAX_SECONDS + 0.5) return toast('Status videos can be up to 1 minute. Trim it first, then try again.');
    }
    setMode('media');
    setFile({ f, url: URL.createObjectURL(f), kind, seconds });
  };

  const post = async () => {
    if (progress !== null) return;
    const text = body.trim();
    if (mode === 'text' && !text) return area.current?.focus();
    if (mode === 'media' && !file) return pick.current?.click();
    setProgress(0);
    try {
      let url: string | null = null;
      if (mode === 'media' && file) {
        const small = file.kind === 'video' ? await compressVideo(file.f, (x) => setProgress(x * 0.5)) : file.f;
        const base = file.kind === 'video' ? 0.5 : 0;
        url = await api.uploadImage(small, file.kind === 'video' ? 'videos' : 'posts', (x) => setProgress(base + x * (1 - base)));
      }
      const s = await api.postStatus({
        kind: mode === 'text' ? 'text' : file!.kind,
        media_url: url,
        body: text,
        bg: mode === 'text' ? bg : null,
        font: mode === 'text' && font !== 'jakarta' ? font : null,
        duration: file?.kind === 'video' ? Math.round(file.seconds) : null,
      });
      onPosted(s);
    } catch (e) {
      setProgress(null);
      toast((e as Error).message);
    }
  };

  const ink = inkOn(mode === 'text' ? bg : null);
  return (
    <div className="cx-st cx-st-make" role="dialog" aria-modal="true" aria-label="New status" style={{ background: mode === 'text' ? bg : '#000' }}>
      <input ref={pick} type="file" accept="image/*,video/*" hidden onChange={(e) => choose(e.target.files?.[0])} />
      <header className="cx-st-head" style={{ color: ink }}>
        <button type="button" className="cx-icon-btn cx-icon-flat" onClick={onClose} aria-label="Close">
          <Icon name="close" />
        </button>
        <span className="cx-st-grow" />
        {mode === 'text' ? (
          <>
            <button type="button" className="cx-icon-btn cx-icon-flat" onClick={() => pick.current?.click()} aria-label="Photo or video instead">
              <Icon name="camera" />
            </button>
          </>
        ) : (
          <button
            type="button"
            className="cx-icon-btn cx-icon-flat"
            onClick={() => {
              setFile(null);
              setMode('text');
              window.setTimeout(() => area.current?.focus(), 50);
            }}
            aria-label="Text instead"
          >
            <Icon name="pen" />
          </button>
        )}
      </header>

      <div className="cx-st-stage">
        {mode === 'text' ? (
          <textarea
            ref={area}
            className={`cx-st-say cx-st-write${body.length < 60 ? ' is-big' : body.length > 200 ? ' is-small' : ''}`}
            style={{ color: ink, fontFamily: fontOf(font).css, '--fs': fontOf(font).size ?? 1 } as React.CSSProperties}
            value={body}
            onChange={(e) => setBody(e.target.value)}
            maxLength={700}
            rows={1}
            placeholder="Type a status"
            aria-label="Status text"
          />
        ) : file ? (
          file.kind === 'image' ? <img src={file.url} alt="" /> : <video src={file.url} autoPlay loop muted playsInline />
        ) : (
          <button type="button" className="btn btn-light" onClick={() => pick.current?.click()}>
            Pick a photo or video
          </button>
        )}
      </div>

      {mode === 'text' && (
        <div className="cx-st-tools" style={{ color: ink }}>
          <div className="cx-st-fonts" role="group" aria-label="Font">
            {STATUS_FONTS.map((f) => (
              <button key={f.key} type="button" className={font === f.key ? 'is-on' : ''} style={{ fontFamily: f.css }} onClick={() => setFont(f.key)} aria-pressed={font === f.key} aria-label={`${f.name} font`}>
                {f.name}
              </button>
            ))}
          </div>
          <div className="cx-st-colors" role="group" aria-label="Colour">
            {STATUS_BGS.map((c) => (
              <button key={c} type="button" className={bg === c ? 'is-on' : ''} style={{ background: c }} onClick={() => setBg(c)} aria-pressed={bg === c} aria-label={`Colour ${c}`} />
            ))}
            <label className={STATUS_BGS.includes(bg) ? 'cx-st-custom' : 'cx-st-custom is-on'} style={STATUS_BGS.includes(bg) ? undefined : { background: bg }} aria-label="Pick any colour">
              <input type="color" value={bg} onChange={(e) => setBg(e.target.value)} />
              {STATUS_BGS.includes(bg) && <Icon name="plus" size={16} />}
            </label>
          </div>
        </div>
      )}

      <footer className="cx-st-foot">
        {note && <span className="cx-st-note">{note}</span>}
        {progress !== null && (
          <span className="cx-st-progress" aria-label="Posting">
            <i style={{ transform: `scaleX(${Math.max(0.04, progress)})` }} />
          </span>
        )}
        <form
          className="cx-st-reply"
          onSubmit={(e) => {
            e.preventDefault();
            post();
          }}
        >
          {mode === 'media' ? (
            <input value={body} onChange={(e) => setBody(e.target.value)} placeholder="Add a caption" maxLength={700} aria-label="Caption" />
          ) : (
            <span className="cx-st-hint" />
          )}
          <button type="submit" className={mode === 'text' && bg === '#6d32e8' ? 'cx-st-send is-light' : 'cx-st-send'} disabled={progress !== null} aria-label="Post status">
            <Icon name="send" size={20} />
          </button>
        </form>
      </footer>
    </div>
  );
}
