'use client';

import React, { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { navigate, onLinkClick, to } from './router';
import { withLinks } from './format';
import { useConnect } from './context';
import { driveFolderId, isTall, timeAgo, toEmbed } from './media';
import { PHASES, type Post, type Profile } from './types';
import { play } from './sounds';

/* ---------- Icons: one outline set on a 24px grid ---------- */
const PATHS = {
  home: <path d="M4 10.5 12 4l8 6.5V20h-5v-6h-6v6H4z" />,
  mic: (
    <>
      <rect x="9" y="3" width="6" height="11" rx="3" />
      <path d="M5.5 11a6.5 6.5 0 0 0 13 0M12 17.5V21" />
    </>
  ),
  clip: <path d="m20 11.5-7.8 7.8a5 5 0 0 1-7.1-7.1l8.5-8.5a3.3 3.3 0 0 1 4.7 4.7l-8.4 8.4a1.7 1.7 0 0 1-2.4-2.4l7.7-7.7" />,
  trash: <path d="M4.5 7h15M9.5 7V4.5h5V7M6.5 7l1 13h9l1-13M10 11v5M14 11v5" />,
  file: (
    <>
      <path d="M6 3h8l4 4v14H6z" />
      <path d="M14 3v4h4M9 13h6M9 16.5h6" />
    </>
  ),
  play: <path d="M8 5.5v13l10.5-6.5z" />,
  flip: <path d="M5 9.5A7.5 7.5 0 0 1 18.4 7M19 14.5A7.5 7.5 0 0 1 5.6 17M18.5 3.5V7.5h-4M5.5 20.5v-4h4" />,
  forward: <path d="M14 6.5 19.5 12 14 17.5M19.5 12H10a5.5 5.5 0 0 0-5.5 5.5v1" />,
  camera: <path d="M4 8h3l1.6-2.2h6.8L17 8h3v11H4zM12 16.5a3.4 3.4 0 1 0 0-6.8 3.4 3.4 0 0 0 0 6.8z" />,
  pause: <path d="M8 5v14M16 5v14" />,
  rewind: <path d="M11 7l-5 5 5 5M18 7l-5 5 5 5" />,
  ffwd: <path d="M6 7l5 5-5 5M13 7l5 5-5 5" />,
  expand: <path d="M4 9V4h5M20 9V4h-5M4 15v5h5M20 15v5h-5" />,
  tick: <path d="m4.5 12.5 4.5 4.5 10-10" />,
  download: <path d="M12 4v11M7 10.5l5 5 5-5M5 20h14" />,
  tiktok: (
    <>
      <path d="M14 3.5v11a3.5 3.5 0 1 1-3.5-3.5" />
      <path d="M14 3.5c.4 2.6 2.2 4.3 5 4.5" />
    </>
  ),
  linkedin: (
    <>
      <rect x="3.5" y="3.5" width="17" height="17" rx="3" />
      <path d="M8 10.5V16M8 7.9v.1M11.5 16v-5.5M11.5 13c0-1.6 1-2.6 2.4-2.6s2.1.9 2.1 2.6V16" />
    </>
  ),
  facebook: (
    <>
      <circle cx="12" cy="12" r="8.5" />
      <path d="M14.6 8.4h-1.3a1.8 1.8 0 0 0-1.8 1.8v10.3M9.4 13.2h4.9" />
    </>
  ),
  x: <path d="M4.5 4.5h3.8l11.2 15h-3.8zM19 4.5l-5.8 6.6M10.6 13.2 5 19.5" />,
  behance: <path d="M3.5 6.5h4.8a2.5 2.5 0 0 1 0 5H3.5zM3.5 11.5h5.4a2.75 2.75 0 0 1 0 5.5H3.5zM15 7.5h5M14.2 13.6h6.8a3.4 3.4 0 1 0-1 2.5" />,
  dribbble: (
    <>
      <circle cx="12" cy="12" r="8.5" />
      <path d="M5 7.4c4.2 1 9 .4 13.4-2M3.6 12.6c5-1.4 11-1 16.6 2M8.8 3.9c2.6 3 4.6 9 5.6 16" />
    </>
  ),
  github: (
    <path d="M9 19.5c-4 1.2-4-2-5.6-2.4m11.2 4.4v-3.2a2.8 2.8 0 0 0-.8-2.2c2.7-.3 5.6-1.3 5.6-6a4.6 4.6 0 0 0-1.3-3.2 4.3 4.3 0 0 0-.1-3.2s-1-.3-3.3 1.2a11.4 11.4 0 0 0-6 0C6.5 3.4 5.4 3.7 5.4 3.7a4.3 4.3 0 0 0-.1 3.2A4.6 4.6 0 0 0 4 10.1c0 4.7 2.9 5.7 5.6 6a2.8 2.8 0 0 0-.8 2.2v3.2" />
  ),
  threads: <path d="M16.5 10.8C16 7.6 14.2 6 11.8 6 8.6 6 6.5 8.6 6.5 12s2.1 6 5.6 6c2.8 0 4.7-1.6 4.7-4 0-2.2-1.8-3.4-4.3-3.4-2 0-3.3 1-3.3 2.4 0 1.3 1.1 2.1 2.5 2.1 2.2 0 3.3-1.8 3.3-4.6" />,
  vimeo: <path d="M3.5 8.5c1.5-1.2 2.8-2.5 4-2.3 1.6.2 1.7 2.4 2.2 5 .5 2.6.9 4 1.6 4 .8 0 2.6-2.7 3.4-4.6.8-1.9-.3-3-1.9-2 .9-3 3.6-4.3 5.3-3.6 1.6.7 1.5 3.4-.4 6.8-2 3.5-4.6 6.7-6.7 6.7-2 0-2.8-3.8-3.4-6.5-.6-2.6-1-3.6-1.6-3.6-.4 0-1.2.6-1.9 1.1z" />,
  pinterest: (
    <>
      <circle cx="12" cy="12" r="8.5" />
      <path d="M10.6 20.2 12.4 13M12.4 13c-.6-2.5.4-4.6 2.4-4.6 1.6 0 2.3 1.3 2.1 2.8-.3 2.2-1.6 3.8-3.2 3.8-1 0-1.6-.7-1.3-2" />
    </>
  ),
  whatsapp: (
    <>
      <path d="M4 20l1.2-3.8A8.5 8.5 0 1 1 8 19z" />
      <path d="M9 8.5c0 3.5 2.9 6.5 6.4 6.5l1-1.5-2-1-1 .8c-1.1-.5-2-1.4-2.5-2.5l.8-1-1-2z" />
    </>
  ),
  crown: <path d="M4 18.5h16l1-11-5 4-4-6-4 6-5-4z" />,
  seal: (
    <>
      <path d="M12 2.5l2.2 1.6 2.7-.2.9 2.5 2.3 1.4-.6 2.7 1 2.5-2 1.8-.4 2.7-2.7.6L14 21.5l-2-1-2 1-1.4-2.4-2.7-.6-.4-2.7-2-1.8 1-2.5-.6-2.7 2.3-1.4.9-2.5 2.7.2z" />
      <path d="m8.8 12.2 2.2 2.2 4.2-4.4" />
    </>
  ),
  ticks: <path d="m2 12.5 4.5 4.5 10-10M11.5 16.5l.5.5 10-10" />,
  clock: (
    <>
      <circle cx="12" cy="12" r="8" />
      <path d="M12 8v4.5l3 1.8" />
    </>
  ),
  share: (
    <>
      <circle cx="18" cy="5.5" r="2.5" />
      <circle cx="6" cy="12" r="2.5" />
      <circle cx="18" cy="18.5" r="2.5" />
      <path d="m8.2 10.8 7.6-4.1M8.2 13.2l7.6 4.1" />
    </>
  ),
  copy: (
    <>
      <rect x="8" y="8" width="12" height="12" rx="2" />
      <path d="M16 8V5a1 1 0 0 0-1-1H5a1 1 0 0 0-1 1v10a1 1 0 0 0 1 1h3" />
    </>
  ),
  people: (
    <>
      <circle cx="9" cy="8.5" r="3.2" />
      <path d="M3 19.5c.6-3.2 3-5 6-5s5.4 1.8 6 5M15.5 5.6a3 3 0 0 1 0 5.8M17.5 14.8c1.9.6 3.1 2.2 3.5 4.7" />
    </>
  ),
  chat: <path d="M4 5h16v11H9l-5 4z" />,
  plus: <path d="M12 5v14M5 12h14" />,
  heart: <path d="M12 20s-7-4.4-7-10a4 4 0 0 1 7-2.6A4 4 0 0 1 19 10c0 5.6-7 10-7 10z" />,
  comment: <path d="M5 5h14v10H10l-5 4z" />,
  send: <path d="M20.6 11.1 5 3.6c-.8-.4-1.6.4-1.3 1.2L6.4 12l-2.7 7.2c-.3.8.5 1.6 1.3 1.2l15.6-7.5c.7-.4.7-1.4 0-1.8zM6.4 12h6" fill="currentColor" />,
  back: <path d="M15 5l-7 7 7 7" />,
  more: (
    <>
      <circle cx="5" cy="12" r="1.2" fill="currentColor" />
      <circle cx="12" cy="12" r="1.2" fill="currentColor" />
      <circle cx="19" cy="12" r="1.2" fill="currentColor" />
    </>
  ),
  search: (
    <>
      <circle cx="11" cy="11" r="6" />
      <path d="m20 20-4.5-4.5" />
    </>
  ),
  image: (
    <>
      <rect x="3.5" y="4.5" width="17" height="15" rx="3" />
      <circle cx="9" cy="10" r="1.6" />
      <path d="m4 18 5-5 4 4 2.5-2.5L20 19" />
    </>
  ),
  video: (
    <>
      <rect x="3" y="5" width="18" height="14" rx="3" />
      <path d="m10.5 9.5 4 2.5-4 2.5z" fill="currentColor" stroke="none" />
    </>
  ),
  user: (
    <>
      <circle cx="12" cy="8.5" r="3.5" />
      <path d="M5 20c1-3.6 3.7-5.5 7-5.5s6 1.9 7 5.5" />
    </>
  ),
  instagram: (
    <>
      <rect x="3" y="3" width="18" height="18" rx="5" />
      <circle cx="12" cy="12" r="4" />
      <circle cx="17.5" cy="6.5" r="0.9" fill="currentColor" stroke="none" />
    </>
  ),
  youtube: (
    <>
      <rect x="2.5" y="5" width="19" height="14" rx="4" />
      <path d="m10 9 5 3-5 3z" fill="currentColor" stroke="none" />
    </>
  ),
  link: <path d="M10 14a4 4 0 0 0 5.7 0l3-3a4 4 0 0 0-5.7-5.7l-1 1M14 10a4 4 0 0 0-5.7 0l-3 3a4 4 0 0 0 5.7 5.7l1-1" />,
  belt: (
    <>
      <circle cx="12" cy="9" r="5.5" />
      <path d="m8.6 13.4-1.6 7.1 5-2.6 5 2.6-1.6-7.1" />
    </>
  ),
  out: <path d="M7 17 17 7M9 7h8v8" />,
  obi: (
    <>
      <path d="M2.5 9.5h19v4h-19z" />
      <rect x="9.5" y="8" width="5" height="7" rx="1.2" />
      <path d="m10.4 15-1.9 5.5M13.6 15l1.9 5.5" />
    </>
  ),
  bookmark: <path d="M6.5 4h11v16l-5.5-4-5.5 4z" />,
  cam: <path d="M3.5 7.5h11a1 1 0 0 1 1 1v7a1 1 0 0 1-1 1h-11a1 1 0 0 1-1-1v-7a1 1 0 0 1 1-1zM15.5 10.5l5-3v9l-5-3" />,
  phone: <path d="M6.6 3.5h2.6l1.4 4.1-1.9 1.3a12 12 0 0 0 6.4 6.4l1.3-1.9 4.1 1.4v2.6a2 2 0 0 1-2.2 2A16.5 16.5 0 0 1 4.6 5.7a2 2 0 0 1 2-2.2z" />,
  poll: <path d="M6 20V11M12 20V5M18 20v-6" />,
  pen: <path d="M5 19h3.5L18.2 9.3a2 2 0 0 0 0-2.8l-.7-.7a2 2 0 0 0-2.8 0L5 15.5zM13.5 7l3.5 3.5" />,
  smile: (
    <>
      <circle cx="12" cy="12" r="8.5" />
      <path d="M8.5 14c.9 1.3 2.1 2 3.5 2s2.6-.7 3.5-2M9.2 9.8h.01M14.8 9.8h.01" />
    </>
  ),
  pin: <path d="M9 4h6l-1 6 4 4H6l4-4zM12 14v6" />,
  bell: <path d="M6 16V11a6 6 0 0 1 12 0v5l1.5 2h-15zM10 20.5a2 2 0 0 0 4 0" />,
  link2: (
    <>
      <circle cx="8" cy="12" r="4" />
      <circle cx="16" cy="12" r="4" />
    </>
  ),
  check: <path d="m5 12.5 4.5 4.5L19 7.5" />,
  close: <path d="M6 6l12 12M18 6 6 18" />,
  learn: <path d="M2.5 9 12 4.5 21.5 9 12 13.5zM6.5 11v4.5c0 1.6 2.5 3 5.5 3s5.5-1.4 5.5-3V11M21.5 9v5" />,
  lock: <path d="M7.5 11V8a4.5 4.5 0 0 1 9 0v3M5.5 11h13v9.5h-13z" />,
  up: <path d="m6 15 6-6 6 6" />,
  status: (
    <>
      <circle cx="12" cy="12" r="9" strokeDasharray="5.2 2.3" />
      <circle cx="12" cy="12" r="4" />
    </>
  ),
  eye: (
    <>
      <path d="M2 12s3.6-7 10-7 10 7 10 7-3.6 7-10 7S2 12 2 12z" />
      <circle cx="12" cy="12" r="3" />
    </>
  ),
  down: <path d="m6 9 6 6 6-6" />,
};
export type IconName = keyof typeof PATHS;

/* The bottom bar: rounded outline icons, filled when that tab is open */
const NAV = {
  home: {
    off: <path d="M3.8 10.4 12 3.8l8.2 6.6v8.8c0 .9-.7 1.6-1.6 1.6H15v-5.2a3 3 0 0 0-6 0v5.2H5.4c-.9 0-1.6-.7-1.6-1.6z" />,
    on: <path fillRule="evenodd" d="M3.8 10.4 12 3.8l8.2 6.6v8.8c0 .9-.7 1.6-1.6 1.6H5.4c-.9 0-1.6-.7-1.6-1.6zM10 20.8v-4.6a2 2 0 0 1 4 0v4.6z" fill="currentColor" />,
  },
  learn: {
    off: <path d="M12 6.8C10.1 5.3 7.6 4.6 4 4.6v13.6c3.6 0 6.1.7 8 2.2 1.9-1.5 4.4-2.2 8-2.2V4.6c-3.6 0-6.1.7-8 2.2zM12 6.8v13.6" />,
    on: (
      <>
        <path d="M11.1 6.2C9.3 5 6.9 4.5 3.8 4.5c-.6 0-1 .4-1 1v12.6c0 .6.4 1 1 1 3.1 0 5.4.5 7.3 1.6z" fill="currentColor" stroke="none" />
        <path d="M12.9 6.2c1.8-1.2 4.2-1.7 7.3-1.7.6 0 1 .4 1 1v12.6c0 .6-.4 1-1 1-3.1 0-5.4.5-7.3 1.6z" fill="currentColor" stroke="none" />
      </>
    ),
  },
  members: {
    off: (
      <>
        <circle cx="9" cy="8" r="3.4" />
        <path d="M2.8 19.6c.5-3.4 3-5.5 6.2-5.5s5.7 2.1 6.2 5.5zM15.6 4.9a3.4 3.4 0 0 1 0 6.3M18 14.3c1.8.8 3 2.6 3.3 5.3" />
      </>
    ),
    on: (
      <>
        <circle cx="9" cy="8" r="3.6" fill="currentColor" stroke="none" />
        <path d="M2.6 19.4c.4-3.6 3-5.9 6.4-5.9s6 2.3 6.4 5.9c.1.6-.4 1.1-1 1.1H3.6c-.6 0-1.1-.5-1-1.1z" fill="currentColor" stroke="none" />
        <path d="M15.6 4.9a3.4 3.4 0 0 1 0 6.3M18 14.3c1.8.8 3 2.6 3.3 5.3" />
      </>
    ),
  },
  status: {
    off: (
      <>
        <path d="M12 3.2a8.8 8.8 0 0 1 8.8 8.8M20.1 15.6a8.8 8.8 0 0 1-4.5 4.5M12 20.8A8.8 8.8 0 0 1 3.2 12M3.9 8.4a8.8 8.8 0 0 1 4.5-4.5" />
        <circle cx="12" cy="12" r="3.6" />
      </>
    ),
    on: (
      <>
        <circle cx="12" cy="12" r="8.8" />
        <circle cx="12" cy="12" r="4.4" fill="currentColor" stroke="none" />
      </>
    ),
  },
  chat: {
    off: <path d="M12 3.6c-4.8 0-8.6 3.4-8.6 7.6 0 2.3 1.1 4.3 2.9 5.7l-.8 3.6 3.9-1.9c.8.2 1.7.3 2.6.3 4.8 0 8.6-3.4 8.6-7.7S16.8 3.6 12 3.6z" />,
    on: <path d="M12 3.6c-4.8 0-8.6 3.4-8.6 7.6 0 2.3 1.1 4.3 2.9 5.7l-.8 3.6 3.9-1.9c.8.2 1.7.3 2.6.3 4.8 0 8.6-3.4 8.6-7.7S16.8 3.6 12 3.6z" fill="currentColor" />,
  },
};
export type NavIconName = keyof typeof NAV;
export function NavIcon({ name, on = false, size = 24 }: { name: NavIconName; on?: boolean; size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.8} strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" focusable="false">
      {on ? NAV[name].on : NAV[name].off}
    </svg>
  );
}

export function Icon({ name, size = 22, filled = false }: { name: IconName; size?: number; filled?: boolean }) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill={filled ? 'currentColor' : 'none'}
      stroke="currentColor"
      strokeWidth={1.8}
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      focusable="false"
      className={name === 'play' ? 'play-icon' : undefined}
    >
      {PATHS[name]}
    </svg>
  );
}

/* ---------- Links that switch pages without a reload ---------- */
export function A({ path, className, children, ...rest }: { path: string; className?: string; children: React.ReactNode } & Omit<React.AnchorHTMLAttributes<HTMLAnchorElement>, 'href'>) {
  return (
    <a href={to(path)} className={className} onClick={(e) => onLinkClick(e, path)} {...rest}>
      {children}
    </a>
  );
}

/* ---------- Sharing: the phone's share sheet, or copy the link ---------- */
export async function shareLink(path: string, title: string, toast: (m: string) => void) {
  const url = new URL(to(path), window.location.href).href;
  const nav = navigator as Navigator & { share?: (d: { title?: string; url?: string }) => Promise<void> };
  if (nav.share) {
    try {
      await nav.share({ title, url });
      return;
    } catch (e) {
      if ((e as Error).name === 'AbortError') return;
    }
  }
  try {
    await navigator.clipboard.writeText(url);
    toast('Link copied');
  } catch {
    window.prompt('Copy this link', url);
  }
}

/* ---------- People ---------- */
const TINTS = ['#6d32e8', '#a77bff', '#8452f0', '#5a24cf'];
export function Avatar({ p, size = 44 }: { p: Pick<Profile, 'name' | 'avatar_url' | 'handle'>; size?: number }) {
  const initials = p.name
    .replace(/\(.*?\)/g, '')
    .trim()
    .split(/\s+/)
    .slice(0, 2)
    .map((w) => w[0]?.toUpperCase() ?? '')
    .join('');
  const tint = TINTS[[...p.handle].reduce((n, c) => n + c.charCodeAt(0), 0) % TINTS.length];
  // a photo that can't load (slow network, removed file) falls back to the initials
  const [broken, setBroken] = React.useState<string | null>(null);
  return p.avatar_url && broken !== p.avatar_url ? (
    <img className="cx-avatar" src={p.avatar_url} alt="" width={size} height={size} decoding="async" onError={() => setBroken(p.avatar_url ?? null)} style={{ width: size, height: size, background: tint }} />
  ) : (
    <span className="cx-avatar cx-avatar-initials" aria-hidden="true" style={{ width: size, height: size, background: tint, fontSize: size * 0.38 }}>
      {initials || '?'}
    </span>
  );
}

/** Belt by Black Belt phase: White → Yellow → Green → Black */
export const BELTS = ['White Belt', 'Yellow Belt', 'Green Belt', 'Black Belt'];

/** The phase this viewer may see: members only, and only if the student keeps it public (the team sees all). */
export function visiblePhase(p: Pick<Profile, 'id' | 'phase' | 'phase_public'>, viewer: Profile | null | undefined): number | null {
  if (!p.phase || !viewer) return null;
  if (viewer.id === p.id || viewer.is_sensei || viewer.is_moderator) return p.phase;
  // every belt shows to members (it can't be hidden any more)
  return viewer.is_student ? p.phase : null;
}

/** A scalloped seal, like a verified badge (made for Connect) */
const SEAL = 'M12.00 0.87L12.69 1.03L13.33 1.46L13.91 2.01L14.44 2.50L14.99 2.80L15.61 2.88L16.33 2.79L17.12 2.69L17.89 2.72L18.54 3.00L19.00 3.53L19.27 4.25L19.42 5.03L19.56 5.75L19.82 6.31L20.28 6.74L20.92 7.10L21.61 7.48L22.22 7.95L22.58 8.56L22.64 9.27L22.44 10.01L22.09 10.72L21.79 11.38L21.67 12.00L21.79 12.62L22.09 13.28L22.44 13.99L22.64 14.73L22.58 15.44L22.22 16.05L21.61 16.52L20.92 16.90L20.28 17.26L19.82 17.69L19.56 18.25L19.42 18.97L19.27 19.75L19.00 20.47L18.54 21.00L17.89 21.28L17.12 21.31L16.33 21.21L15.61 21.12L14.99 21.20L14.44 21.50L13.91 21.99L13.33 22.54L12.69 22.97L12.00 23.13L11.31 22.97L10.67 22.54L10.09 21.99L9.56 21.50L9.01 21.20L8.39 21.12L7.67 21.21L6.88 21.31L6.11 21.28L5.46 21.00L5.00 20.47L4.73 19.75L4.58 18.97L4.44 18.25L4.18 17.69L3.72 17.26L3.08 16.90L2.39 16.52L1.78 16.05L1.42 15.44L1.36 14.73L1.56 13.99L1.91 13.28L2.21 12.62L2.33 12.00L2.21 11.38L1.91 10.72L1.56 10.01L1.36 9.27L1.42 8.56L1.78 7.95L2.39 7.48L3.08 7.10L3.72 6.74L4.18 6.31L4.44 5.75L4.58 5.03L4.73 4.25L5.00 3.53L5.46 3.00L6.11 2.72L6.88 2.69L7.67 2.79L8.39 2.88L9.01 2.80L9.56 2.50L10.09 2.01L10.67 1.46L11.31 1.03Z';

/** The belt as a verified-style seal in the belt's colour, right after a name */
export function BeltBadge({ p, small = false, showRole = false }: { p: Pick<Profile, 'id' | 'phase' | 'phase_public'> & { team_role?: string | null }; small?: boolean; showRole?: boolean }) {
  const { me } = useConnect();
  if ((p as { is_sensei?: boolean }).is_sensei) return <SenseiBadge small={small} />;
  const phase = visiblePhase(p, me);
  const belt = phase ? BELTS[phase - 1] : null;
  // team members who are students: their role sits next to the belt
  const role = showRole && p.team_role ? <span className={small ? 'cx-role-tag is-sm' : 'cx-role-tag'}>{p.team_role}</span> : null;
  if (!belt) return role;
  return (
    <>
      <span className={`cx-seal cx-seal-${phase}${small ? ' is-sm' : ''}`} role="img" aria-label={`${belt}, phase ${phase}`} title={`${belt}: phase ${phase}, ${PHASES[phase! - 1]}`}>
        <svg viewBox="0 0 24 24" aria-hidden="true" focusable="false">
          <path className="cx-seal-bg" d={SEAL} />
          {/* the belt: a band, its knot and two hanging ends */}
          <g className="cx-seal-belt">
            <rect x="5" y="9.4" width="14" height="2.6" rx="0.9" />
            <rect x="10.3" y="8.6" width="3.4" height="4.2" rx="0.8" />
            <path d="M11 12.4 8.6 16.6M13 12.4l2.4 4.2" />
          </g>
        </svg>
      </span>
      {!small && <span className="cx-seal-name">{belt}</span>}
      {role}
    </>
  );
}

/** The Grand Sensei's crown: a filled two-tone mark, unlike the outline icons used for members */
export function Crown({ size = 16 }: { size?: number }) {
  const id = React.useId();
  return (
    <svg className="cx-crown" width={size} height={size} viewBox="0 0 24 24" aria-hidden="true" focusable="false">
      <defs>
        <linearGradient id={id} x1="0" y1="0" x2="0" y2="1">
          <stop offset="0" stopColor="#d9c8ff" />
          <stop offset="1" stopColor="#8b5cf6" />
        </linearGradient>
      </defs>
      <path d="M3.2 8.6a1 1 0 0 1 1.6-.9l3.6 2.9 2.8-4.9a1 1 0 0 1 1.6 0l2.8 4.9 3.6-2.9a1 1 0 0 1 1.6.9l-1.1 9.6a1.6 1.6 0 0 1-1.6 1.4H5.9a1.6 1.6 0 0 1-1.6-1.4z" fill={`url(#${id})`} />
      <rect x="8.4" y="13.2" width="2.2" height="3.2" rx="1.1" fill="#2b1666" />
      <rect x="13.4" y="13.2" width="2.2" height="3.2" rx="1.1" fill="#2b1666" />
    </svg>
  );
}

/** The Grand Sensei: a gold and a purple crown seal, no words */
export function SenseiBadge({ small = true }: { small?: boolean }) {
  const seal = (tone: 'gold' | 'purple') => (
    <span className={`cx-seal cx-seal-sensei is-${tone}${small ? ' is-sm' : ''}`} aria-hidden="true">
      <svg viewBox="0 0 24 24" aria-hidden="true" focusable="false">
        <path className="cx-seal-bg" d={SEAL} />
        <path className="cx-seal-crown" d="M7.2 9.6a.5.5 0 0 1 .8-.45l1.8 1.45 1.4-2.45a.5.5 0 0 1 .8 0l1.4 2.45 1.8-1.45a.5.5 0 0 1 .8.45l-.55 4.8a.8.8 0 0 1-.8.7H8.55a.8.8 0 0 1-.8-.7z" />
      </svg>
    </span>
  );
  // two crown seals, gold and purple, side by side
  return (
    <span className="cx-seal-pair" role="img" aria-label="Grand Sensei" title="Grand Sensei of Motion Dojo">
      {seal('gold')}
      {seal('purple')}
    </span>
  );
}

export function SampleTag() {
  return <span className="cx-sample">Sample</span>;
}

/** Four steps of Black Belt, filled up to the student's current phase */
export function PhaseTrack({ phase }: { phase: number }) {
  return (
    <div className="cx-phases" aria-label={`Black Belt phase ${phase} of 4: ${PHASES[phase - 1]}`}>
      <ol aria-hidden="true">
        {PHASES.map((t, i) => (
          <li key={t} className={i < phase ? 'is-done' : ''} />
        ))}
      </ol>
      <span>
        Phase {phase}: {PHASES[phase - 1]}
      </span>
    </div>
  );
}

/** A role given by Motion Dojo: the Motion Dojo mark and the role in violet,
    so it reads as official (members can't set it themselves) */
export function TeamRole({ role, full = false }: { role: string; full?: boolean }) {
  return (
    <span className="cx-team-role" title="A role given by Motion Dojo">
      <img src="/assets/icon-192.png" alt="" width={14} height={14} />
      <span className="cx-team-role-text">{role}</span>
      {full && <span className="cx-team-role-org">· Motion Dojo team</span>}
    </span>
  );
}

/** What shows under a name in lists: a team member's role, else the student's phase */
export function subLine(p: Pick<Profile, 'id' | 'phase' | 'phase_public' | 'team_role' | 'is_sensei' | 'is_student'>, viewer: Profile | null | undefined) {
  if (p.is_sensei) return '';
  if (p.team_role) return p.team_role;
  const ph = visiblePhase(p, viewer);
  return ph ? `Phase ${ph} · ${PHASES[ph - 1]}` : 'Member';
}

export function PersonLine({ p, when }: { p: Profile; when?: string }) {
  return (
    <A path={`/u/${p.handle}`} className="cx-person">
      <Avatar p={p} size={40} />
      <span className="cx-person-text">
        <span className="cx-person-name">
          <span className="cx-name-text">{p.name}</span>
          {p.is_sensei && <SenseiBadge />}
          {p.is_student && !p.is_sensei && <BeltBadge p={p} small />}
          {p.sample && <SampleTag />}
        </span>
        <span className="cx-person-meta">
          {p.team_role ? <TeamRole role={p.team_role} /> : `@${p.handle}`}
          {when && <> · {timeAgo(when)}</>}
        </span>
      </span>
    </A>
  );
}

/* ---------- Media ---------- */
/** Uploaded video files (not share links) play in a plain <video> */
/** Bios are 150 characters at most; longer ones (written before the limit) are cut at the last whole word */
export const BIO_MAX = 150;
export function shortBio(bio: string | null | undefined) {
  const b = (bio ?? '').trim();
  if (b.length <= BIO_MAX) return b;
  const cut = b.slice(0, BIO_MAX);
  const space = cut.lastIndexOf(' ');
  return (space > 100 ? cut.slice(0, space) : cut).replace(/[\s,;:–-]+$/, '') + '…';
}

export const isVideoFile = (url: string) => /\.(mp4|mov|webm|m4v)(\?|$)/i.test(url) || url.startsWith('blob:');

/** Back button closes an open layer instead of leaving the page */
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

/** Several photos, laid out like LinkedIn: the first one large, the rest in a row under it */
export function Gallery({ images, alt, priority = false }: { images: string[]; alt: string; priority?: boolean }) {
  const [open, setOpen] = useState<number | null>(null);
  const [ratio, setRatio] = useState<number | null>(null);
  const shown = images.length === 2 ? images : images.slice(0, 4);
  const extra = images.length - shown.length;
  const tap = (e: React.MouseEvent, i: number) => {
    e.preventDefault();
    e.stopPropagation();
    setOpen(i);
  };
  const two = images.length === 2;
  return (
    <>
      <div className={`cx-media cx-grid cx-grid-${two ? 'two' : 'many'}`} style={{ ['--rows' as string]: String(shown.length - 1) }}>
        {shown.map((src, i) => (
          <button
            type="button"
            key={src + i}
            className={i === 0 && !two ? 'cx-grid-cell is-big' : 'cx-grid-cell'}
            style={i === 0 && !two && ratio ? { aspectRatio: String(Math.max(0.8, Math.min(1.91, ratio))) } : undefined}
            onClick={(e) => tap(e, i)}
            aria-label={`Open photo ${i + 1} of ${images.length}`}
          >
            <img
              src={src}
              alt={`${alt} (${i + 1} of ${images.length})`}
              loading={priority && i === 0 ? 'eager' : 'lazy'}
              draggable={false}
              onLoad={i === 0 ? (e) => {
                const im = e.currentTarget;
                if (im.naturalWidth && im.naturalHeight) setRatio(im.naturalWidth / im.naturalHeight);
              } : undefined}
            />
            {i === shown.length - 1 && extra > 0 && <span className="cx-grid-more">+{extra}</span>}
          </button>
        ))}
      </div>
      {open !== null && createPortal(<PhotoViewer images={images} start={open} alt={alt} onClose={() => setOpen(null)} />, document.body)}
    </>
  );
}

/** Full screen: swipe through every photo in the post */
function PhotoViewer({ images, start, alt, onClose }: { images: string[]; start: number; alt: string; onClose: () => void }) {
  const track = useRef<HTMLDivElement>(null);
  const [at, setAt] = useState(start);
  useBackToClose(true, onClose);
  useLayoutEffect(() => {
    const el = track.current;
    if (el) el.scrollLeft = start * el.clientWidth;
    const prev = document.body.style.overflow;
    document.body.style.overflow = 'hidden';
    return () => {
      document.body.style.overflow = prev;
    };
  }, [start]);
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const el = track.current;
      if (e.key === 'Escape') onClose();
      else if (el && (e.key === 'ArrowRight' || e.key === 'ArrowLeft')) el.scrollBy({ left: e.key === 'ArrowRight' ? el.clientWidth : -el.clientWidth, behavior: 'smooth' });
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onClose]);
  return (
    <div className="cx-pv" role="dialog" aria-modal="true" aria-label="Photos">
      <div className="cx-pv-track" ref={track} onScroll={(e) => setAt(Math.round(e.currentTarget.scrollLeft / Math.max(1, e.currentTarget.clientWidth)))}>
        {images.map((src, i) => (
          <div className="cx-pv-slide" key={src + i}>
            <img src={src} alt={`${alt} (${i + 1} of ${images.length})`} draggable={false} />
          </div>
        ))}
      </div>
      <header className="cx-pv-head">
        <button type="button" onClick={onClose} aria-label="Close">
          <Icon name="close" />
        </button>
        <span>
          {at + 1} of {images.length}
        </span>
      </header>
    </div>
  );
}

export function Media({ post, priority = false }: { post: Pick<Post, 'kind' | 'media_url' | 'caption'> & { images?: string[] | null }; priority?: boolean }) {
  const url = post.media_url;
  if (post.kind === 'text' || !url) return null;
  if (post.kind === 'image' && post.images && post.images.length > 1) {
    return <Gallery images={post.images} alt={post.caption ? post.caption.slice(0, 120) : 'Posted work'} priority={priority} />;
  }
  if (post.kind === 'image') {
    return (
      <div className="cx-media cx-media-img">
        <img src={url} alt={post.caption ? post.caption.slice(0, 120) : 'Posted work'} loading={priority ? 'eager' : 'lazy'} />
      </div>
    );
  }
  if (isVideoFile(url)) {
    return (
      <div className="cx-media cx-media-file">
        <video src={url} controls playsInline preload="metadata" />
      </div>
    );
  }
  // a Google Drive folder: its files in a grid, and a link to open it
  const folder = driveFolderId(url);
  if (folder) {
    return (
      <div className="cx-media cx-media-folder">
        <iframe src={`https://drive.google.com/embeddedfolderview?id=${folder}#grid`} title="Google Drive folder" loading="lazy" />
        <a href={url} target="_blank" rel="noopener noreferrer">
          <Icon name="out" size={16} />
          Open the folder in Google Drive
        </a>
      </div>
    );
  }
  const embed = toEmbed(url);
  if (!embed) {
    return (
      <a className="cx-media cx-media-link" href={url} target="_blank" rel="noopener noreferrer">
        <Icon name="video" size={28} />
        Watch the video
      </a>
    );
  }
  // Instagram: only the video, without Instagram's own header, likes and comment box around it
  if (/instagram\.com/.test(embed)) {
    return (
      <div className="cx-media cx-media-ig">
        <iframe src={embed} title="Posted video" loading="lazy" scrolling="no" allow="autoplay; fullscreen; picture-in-picture; encrypted-media" allowFullScreen />
      </div>
    );
  }
  return (
    <div className={isTall(url) ? 'cx-media cx-media-tall' : 'cx-media cx-media-wide'}>
      <iframe src={embed} title="Posted video" loading="lazy" allow="autoplay; fullscreen; picture-in-picture; encrypted-media" allowFullScreen />
    </div>
  );
}

/* ---------- Posts ---------- */
export function LikeButton({ post, onChange }: { post: Post; onChange?: (p: Post) => void }) {
  const { api, signedIn, toast } = useConnect();
  const [state, setState] = useState({ liked: post.liked, likes: post.likes });
  const [pop, setPop] = useState(false);
  const toggle = async () => {
    if (!signedIn) {
      toast('Only members can like posts.');
      return;
    }
    const next = { liked: !state.liked, likes: state.likes + (state.liked ? -1 : 1) };
    setState(next);
    if (next.liked) {
      play('like');
      setPop(true);
      window.setTimeout(() => setPop(false), 500);
    }
    try {
      await api.setLike(post.id, next.liked);
      onChange?.({ ...post, ...next });
    } catch (e) {
      setState(state);
      toast((e as Error).message);
    }
  };
  return (
    <button
      type="button"
      className={['cx-act', state.liked ? 'is-liked' : '', pop ? 'is-pop' : ''].join(' ').trim()}
      onClick={toggle}
      aria-pressed={state.liked}
      aria-label={state.liked ? 'Unlike' : 'Like'}
    >
      <Icon name="heart" filled={state.liked} />
      <span>{state.likes}</span>
    </button>
  );
}

export function SaveButton({ post }: { post: Post }) {
  const { api, signedIn, me, toast } = useConnect();
  const [saved, setSaved] = useState(post.saved);
  if (signedIn && me && me.id === post.author_id) return null;
  const toggle = async () => {
    if (!signedIn || !me) {
      toast('Only members can save projects.');
      return;
    }
    setSaved(!saved);
    try {
      await api.setSaved(post.id, !saved);
      toast(saved ? 'Removed from Saved.' : 'Saved. Find it under Saved in your menu.');
    } catch (e) {
      setSaved(saved);
      toast((e as Error).message);
    }
  };
  return (
    <button type="button" className={saved ? 'cx-act is-saved' : 'cx-act'} onClick={toggle} aria-pressed={saved} aria-label={saved ? 'Remove from saved' : 'Save project'}>
      <Icon name="bookmark" filled={saved} />
    </button>
  );
}

export const POST_DELETED = 'cx:post-deleted';

/** ⋯ on a post: delete for its author and moderators, report for other members */
export function PostMenu({ post, onDeleted }: { post: Post; onDeleted?: () => void }) {
  const { api, me, toast, ask, refreshMe } = useConnect();
  const [open, setOpen] = useState(false);
  const member = Boolean(me && (me.is_student || me.is_sensei || me.is_moderator));
  const own = Boolean(me && me.id === post.author_id);
  const canDelete = member && (own || me!.is_moderator || me!.is_sensei);

  const remove = async () => {
    setOpen(false);
    if (!(await ask({ title: 'Delete this post?', body: 'Its likes and comments go too. This can’t be undone.', confirm: 'Delete', danger: true }))) return;
    try {
      await api.deletePost(post.id);
      window.dispatchEvent(new CustomEvent(POST_DELETED, { detail: post.id }));
      toast('Post deleted');
      onDeleted?.();
    } catch (e) {
      toast((e as Error).message);
    }
  };
  // one post at a time sits first on your profile
  const pinnedHere = me?.pinned_post_id === post.id;
  const pin = async () => {
    setOpen(false);
    try {
      await api.updateProfile({ pinned_post_id: pinnedHere ? null : post.id });
      await refreshMe();
      window.dispatchEvent(new Event('cx:pinned'));
      toast(pinnedHere ? 'Unpinned' : 'Pinned to your profile');
    } catch (e) {
      toast((e as Error).message);
    }
  };
  const report = async () => {
    setOpen(false);
    const reason = await ask({ title: 'Report this post', body: 'A moderator will look at it. The member won’t see who reported them.', input: 'What’s wrong?', confirm: 'Send report' });
    if (!reason) return;
    await api.report('post', post.id, reason);
    toast('Thanks. A moderator will take a look.');
  };

  return (
    <div className="cx-menu cx-post-menu">
      <button type="button" className="cx-icon-btn cx-icon-flat" aria-label="Post options" aria-expanded={open} onClick={() => setOpen((o) => !o)}>
        <Icon name="more" />
      </button>
      {open && (
        <>
          <div className="cx-menu-scrim" onClick={() => setOpen(false)} aria-hidden="true" />
          <div className="cx-menu-list" role="menu">
            <button
              type="button"
              role="menuitem"
              onClick={() => {
                setOpen(false);
                shareLink(`/p/${post.id}`, `${post.author.name} on Motion Dojo Connect`, toast);
              }}
            >
              Share post
            </button>
            {own && !post.community && (
              <button type="button" role="menuitem" onClick={pin}>
                {pinnedHere ? 'Unpin from profile' : 'Pin to your profile'}
              </button>
            )}
            {canDelete && (
              <button type="button" role="menuitem" className="cx-danger" onClick={remove}>
                Delete post
              </button>
            )}
            {member && !own && (
              <button type="button" role="menuitem" onClick={report}>
                Report post
              </button>
            )}
          </div>
        </>
      )}
    </div>
  );
}

export function PostCard({ post, plain = false, pinned = false }: { post: Post; plain?: boolean; pinned?: boolean }) {
  return (
    <article className={['cx-post', post.community ? 'cx-post-community' : '', (post as Post & { fresh?: boolean }).fresh ? 'cx-post-fresh' : ''].filter(Boolean).join(' ')}>
      {pinned && (
        <p className="cx-post-pinned">
          <Icon name="pin" size={14} />
          Pinned
        </p>
      )}
      <header className="cx-post-head">
        <PersonLine p={post.author} when={post.created_at} />
        {post.community || plain ? null : post.assignment_phase ? (
          <span className="cx-tag cx-tag-passed">Passed phase {post.assignment_phase}</span>
        ) : (
          post.tag === 'feedback' && <span className="cx-tag">Wants feedback</span>
        )}
        <PostMenu post={post} />
      </header>
      {post.caption && (
        // tapping the words opens the post; a link in them opens the link
        <p className="cx-caption cx-caption-link" onClick={(e) => !(e.target as HTMLElement).closest('a') && navigate(`/p/${post.id}`)}>
          {withLinks(post.caption)}
        </p>
      )}
      {post.kind === 'image' ? (
        <A path={`/p/${post.id}`} className="cx-post-media" aria-label="Open post">
          <Media post={post} />
        </A>
      ) : (
        <Media post={post} />
      )}
      <footer className="cx-post-actions">
        <LikeButton post={post} />
        <A path={`/p/${post.id}`} className="cx-act" aria-label={`${post.comments} comments`}>
          <Icon name="comment" />
          <span>{post.comments}</span>
        </A>
        <span className="cx-spacer" />
        <SaveButton post={post} />
      </footer>
    </article>
  );
}

/* ---------- States ---------- */
export function Loading({ label = 'Loading' }: { label?: string }) {
  return (
    <div className="cx-loading" role="status">
      <span className="cx-spinner" aria-hidden="true" />
      {label}…
    </div>
  );
}

export function Empty({ title, children }: { title: string; children?: React.ReactNode }) {
  return (
    <div className="cx-empty">
      <p className="cx-empty-title">{title}</p>
      {children}
    </div>
  );
}
