'use client';

import React, { useEffect, useRef, useState } from 'react';
import { useConnect } from './context';
import { toEmbed } from './media';
import { Avatar, Icon, Media } from './ui';
import { play } from './sounds';

/* ------------------------------------------------------------------
   Post composer: opens over the page like LinkedIn's. Text first, then
   an optional photo, video file or video link from the toolbar.
   Any "Post" control opens it with openComposer().
------------------------------------------------------------------- */

const OPEN = 'cx:compose';
export const openComposer = () => window.dispatchEvent(new Event(OPEN));

const MAX_IMAGE = 20 * 1024 * 1024; // resized before upload, so phone photos are fine
const MAX_VIDEO = 50 * 1024 * 1024; // Supabase free plan's per-file limit
export const MAX_PHOTOS = 10;

/** One picked photo: shown at once, uploaded in the background */
type Pic = { key: string; preview: string; url: string | null; progress: number };

type Attach =
  | { type: 'none' }
  | { type: 'image' | 'video'; preview: string; url: string | null; progress: number }
  | { type: 'link'; url: string };

/** Events the feed listens to, so a post appears before the upload finishes */
export type PostingDetail = { preview: string | null; kind: 'image' | 'video' | 'text'; caption: string; community: boolean };
export const POST_START = 'cx:post-start';
export const POST_DONE = 'cx:post-done';
export const POST_FAIL = 'cx:post-fail';
export const POST_PROGRESS = 'cx:post-progress';

export function Composer() {
  const { api, me, toast, ask } = useConnect();
  const [open, setOpen] = useState(false);
  const [text, setText] = useState('');
  const [attach, setAttach] = useState<Attach>({ type: 'none' });
  const [feedback, setFeedback] = useState(false);
  const [err, setErr] = useState('');
  const [posting, setPosting] = useState(false);
  const box = useRef<HTMLTextAreaElement>(null);
  const photoInput = useRef<HTMLInputElement>(null);
  const videoInput = useRef<HTMLInputElement>(null);
  const upload = useRef<Promise<string> | null>(null);
  const progress = useRef(0);
  const [pics, setPics] = useState<Pic[]>([]);
  const picJobs = useRef(new Map<string, Promise<string>>());
  const picQueue = useRef<{ key: string; file: File }[]>([]);
  const picBusy = useRef(0);

  const sensei = Boolean(me?.is_sensei);
  const canPost = Boolean(me?.is_student || me?.is_sensei);

  useEffect(() => {
    const on = () => {
      setErr('');
      setOpen(true);
    };
    window.addEventListener(OPEN, on);
    return () => window.removeEventListener(OPEN, on);
  }, []);

  useEffect(() => {
    if (!open) return;
    const prev = document.body.style.overflow;
    document.body.style.overflow = 'hidden';
    const t = window.setTimeout(() => box.current?.focus(), 60);
    return () => {
      document.body.style.overflow = prev;
      window.clearTimeout(t);
    };
  }, [open]);

  if (!canPost) return null;

  const clearAttach = () => {
    if ((attach.type === 'image' || attach.type === 'video') && attach.preview.startsWith('blob:')) URL.revokeObjectURL(attach.preview);
    upload.current = null;
    setAttach({ type: 'none' });
  };

  const clearPics = () => {
    pics.forEach((p) => p.preview.startsWith('blob:') && URL.revokeObjectURL(p.preview));
    picJobs.current.clear();
    picQueue.current = [];
    setPics([]);
  };

  const removePic = (key: string) => {
    picJobs.current.delete(key);
    picQueue.current = picQueue.current.filter((q) => q.key !== key);
    setPics((cur) => {
      const gone = cur.find((p) => p.key === key);
      if (gone?.preview.startsWith('blob:')) URL.revokeObjectURL(gone.preview);
      return cur.filter((p) => p.key !== key);
    });
  };

  /** Uploads three photos at a time, so ten photos don't choke a phone connection */
  const pumpPics = () => {
    while (picBusy.current < 3 && picQueue.current.length) {
      const { key, file } = picQueue.current.shift()!;
      picBusy.current += 1;
      let resolve!: (u: string) => void;
      let reject!: (e: unknown) => void;
      const job = new Promise<string>((a, b) => {
        resolve = a;
        reject = b;
      });
      job.catch(() => {});
      picJobs.current.set(key, job);
      api
        .uploadImage(file, 'posts', (share) => setPics((cur) => cur.map((p) => (p.key === key ? { ...p, progress: share } : p))))
        .then(
          (url) => {
            setPics((cur) => cur.map((p) => (p.key === key ? { ...p, url, progress: 1 } : p)));
            resolve(url);
          },
          (e) => {
            if (picJobs.current.get(key) === job) {
              picJobs.current.delete(key);
              setPics((cur) => cur.filter((p) => p.key !== key));
              setErr((e as Error).message || 'A photo didn’t upload. Pick it again.');
            }
            reject(e);
          },
        )
        .finally(() => {
          picBusy.current -= 1;
          pumpPics();
        });
    }
  };

  /** Adds up to 10 photos in one go */
  const pickPhotos = (files: File[]) => {
    setErr('');
    if (attach.type !== 'none') clearAttach();
    const room = MAX_PHOTOS - pics.length;
    if (room <= 0) return setErr(`You can add up to ${MAX_PHOTOS} photos.`);
    const ok = files.filter((f) => f.size <= MAX_IMAGE);
    const take = ok.slice(0, room);
    if (files.length > ok.length) setErr('Some photos were over 20 MB and were left out.');
    else if (ok.length > room) setErr(`Only ${MAX_PHOTOS} photos per post. The rest were left out.`);
    const added = take.map((file) => ({ key: `${Date.now()}-${Math.random().toString(36).slice(2)}`, file }));
    // A placeholder job, so posting waits for photos still in the queue
    added.forEach(({ key }) => picJobs.current.set(key, new Promise<string>(() => {})));
    setPics((cur) => [...cur, ...added.map(({ key, file }) => ({ key, preview: URL.createObjectURL(file), url: null, progress: 0 }))]);
    picQueue.current.push(...added);
    pumpPics();
  };

  const reset = () => {
    setText('');
    setAttach({ type: 'none' });
    picJobs.current.clear();
    picQueue.current = [];
    setPics([]);
    upload.current = null;
    setFeedback(false);
    setErr('');
  };

  const close = async () => {
    const dirty = text.trim() || attach.type !== 'none' || pics.length > 0;
    if (dirty) {
      const ok = await ask({ title: 'Discard this post?', body: 'What you’ve written will be lost.', confirm: 'Discard', danger: true });
      if (!ok) return;
      clearAttach();
      clearPics();
    }
    reset();
    setOpen(false);
  };

  /** Shows the file at once and uploads it in the background */
  const pickFile = (file: File, kind: 'image' | 'video') => {
    setErr('');
    if (kind === 'image' && file.size > MAX_IMAGE) return setErr('Pick a photo under 20 MB.');
    if (kind === 'video' && file.size > MAX_VIDEO) return setErr('Pick a video under 50 MB, or add a YouTube link instead.');
    if (attach.type === 'image' || attach.type === 'video') URL.revokeObjectURL(attach.preview);
    if (pics.length) clearPics();
    const preview = URL.createObjectURL(file);
    progress.current = 0;
    setAttach({ type: kind, preview, url: null, progress: 0 });
    const job = api.uploadImage(file, kind === 'image' ? 'posts' : 'videos', (share) => {
      progress.current = share;
      setAttach((a) => (a.type === kind && a.preview === preview ? { ...a, progress: share } : a));
      window.dispatchEvent(new CustomEvent(POST_PROGRESS, { detail: share }));
    });
    upload.current = job;
    job.then(
      (url) => setAttach((a) => (a.type === kind && a.preview === preview ? { ...a, url, progress: 1 } : a)),
      (e) => {
        if (upload.current !== job) return;
        upload.current = null;
        setAttach((a) => (a.type === kind && a.preview === preview ? { type: 'none' } : a));
        setErr((e as Error).message);
      },
    );
  };

  const addLink = async () => {
    const v = await ask({ title: 'Add a video link', body: 'YouTube, Vimeo, Instagram or TikTok.', input: 'Paste the link', confirm: 'Add' });
    if (!v) return;
    if (!toEmbed(v)) return setErr('That link isn’t from YouTube, Vimeo, Instagram, TikTok or Google Drive.');
    setErr('');
    clearAttach();
    clearPics();
    setAttach({ type: 'link', url: v.trim() });
  };

  const caption = text.trim();
  const ready = !posting && (caption.length > 0 || attach.type !== 'none' || pics.length > 0);

  /** Closes straight away; the post finishes in the background and lands in the feed */
  const submit = async () => {
    if (!ready) return;
    const draft = { text, attach, feedback };
    const photos = pics;
    const kind = photos.length || attach.type === 'image' ? 'image' : attach.type === 'video' || attach.type === 'link' ? 'video' : 'text';
    const preview = photos.length ? photos[0].preview : attach.type === 'image' || attach.type === 'video' ? attach.preview : attach.type === 'link' ? attach.url : null;
    const job = upload.current;
    setPosting(true);
    setOpen(false);
    window.dispatchEvent(new CustomEvent<PostingDetail>(POST_START, { detail: { preview, kind, caption, community: sensei } }));
    if (job) window.dispatchEvent(new CustomEvent(POST_PROGRESS, { detail: progress.current }));
    try {
      let images: string[] | undefined;
      if (photos.length) {
        // The feed's bar shows how far all the photos have got together
        const shares = photos.map((p) => (p.url ? 1 : p.progress));
        const tell = () => window.dispatchEvent(new CustomEvent(POST_PROGRESS, { detail: shares.reduce((a, b) => a + b, 0) / shares.length }));
        tell();
        images = await Promise.all(
          photos.map((p, i) => {
            if (p.url) return p.url;
            const j = picJobs.current.get(p.key);
            if (!j) throw new Error('A photo didn’t upload. Remove it and pick it again.');
            return j.then((u) => {
              shares[i] = 1;
              tell();
              return u;
            });
          }),
        );
      }
      const media_url = images
        ? images[0]
        : attach.type === 'image' || attach.type === 'video' ? attach.url ?? (job ? await job : null) : attach.type === 'link' ? attach.url : null;
      if (kind !== 'text' && !media_url) throw new Error(attach.type === 'video' ? 'The video didn’t upload. Remove it and pick it again.' : 'The photo didn’t upload. Remove it and pick it again.');
      const p = await api.createPost({ kind, media_url, images: images && images.length > 1 ? images : undefined, caption, tag: feedback && !sensei ? 'feedback' : 'sharing', community: sensei });
      play('post');
      toast(sensei ? 'Posted to Community' : 'Posted');
      window.dispatchEvent(new CustomEvent(POST_DONE, { detail: p }));
      reset();
    } catch (e) {
      window.dispatchEvent(new Event(POST_FAIL));
      setText(draft.text);
      // Keep the photo or video only if it finished uploading; otherwise ask for it again
      const done = draft.attach.type === 'link' || ((draft.attach.type === 'image' || draft.attach.type === 'video') && draft.attach.url);
      if (done || upload.current) setAttach(draft.attach);
      else setAttach({ type: 'none' });
      setPics(photos.filter((p) => p.url || picJobs.current.has(p.key)));
      setFeedback(draft.feedback);
      setErr((e as Error).message || 'Posting failed. Try again.');
      setOpen(true);
    } finally {
      setPosting(false);
    }
  };

  if (!open) return null;

  const preview =
    pics.length === 1 && attach.type === 'none' ? (
      <div className="cx-cmp-attach">
        <img src={pics[0].preview} alt="" />
        {pics[0].progress < 1 && (
          <span className="cx-cmp-progress" role="progressbar" aria-label="Uploading" aria-valuenow={Math.round(pics[0].progress * 100)} aria-valuemin={0} aria-valuemax={100}>
            <span style={{ transform: `scaleX(${Math.max(0.04, pics[0].progress)})` }} />
          </span>
        )}
        <button type="button" className="cx-cmp-remove" onClick={() => removePic(pics[0].key)} aria-label="Remove">
          <Icon name="close" size={18} />
        </button>
      </div>
    ) : pics.length > 1 ? (
      <div className="cx-cmp-pics">
        <p className="cx-cmp-pics-n">
          {pics.length} of {MAX_PHOTOS} photos
        </p>
        <div className="cx-cmp-pics-row">
          {pics.map((p, i) => (
            <div key={p.key} className="cx-cmp-pic">
              <img src={p.preview} alt={`Photo ${i + 1}`} />
              {p.progress < 1 && (
                <span className="cx-cmp-progress" role="progressbar" aria-label="Uploading" aria-valuenow={Math.round(p.progress * 100)} aria-valuemin={0} aria-valuemax={100}>
                  <span style={{ transform: `scaleX(${Math.max(0.04, p.progress)})` }} />
                </span>
              )}
              <button type="button" className="cx-cmp-remove" onClick={() => removePic(p.key)} aria-label={`Remove photo ${i + 1}`}>
                <Icon name="close" size={14} />
              </button>
            </div>
          ))}
          {pics.length < MAX_PHOTOS && (
            <button type="button" className="cx-cmp-pic cx-cmp-pic-add" onClick={() => photoInput.current?.click()} aria-label="Add more photos">
              <Icon name="plus" size={22} />
            </button>
          )}
        </div>
      </div>
    ) : attach.type === 'image' || attach.type === 'video' ? (
      <div className="cx-cmp-attach">
        {attach.type === 'image' ? (
          <img src={attach.preview} alt="" />
        ) : (
          <video src={`${attach.preview}#t=0.1`} controls playsInline muted preload="metadata" />
        )}
        {attach.progress < 1 && (
          <span className="cx-cmp-progress" role="progressbar" aria-label="Uploading" aria-valuenow={Math.round(attach.progress * 100)} aria-valuemin={0} aria-valuemax={100}>
            <span style={{ transform: `scaleX(${Math.max(0.04, attach.progress)})` }} />
          </span>
        )}
        <button type="button" className="cx-cmp-remove" onClick={clearAttach} aria-label="Remove">
          <Icon name="close" size={18} />
        </button>
      </div>
    ) : attach.type === 'link' ? (
      <div className="cx-cmp-attach">
        <Media post={{ kind: 'video', media_url: attach.url, caption: '' }} />
        <button type="button" className="cx-cmp-remove" onClick={clearAttach} aria-label="Remove">
          <Icon name="close" size={18} />
        </button>
      </div>
    ) : null;

  return (
    <div className="cx-cmp-wrap" onMouseDown={(e) => e.target === e.currentTarget && close()} onKeyDown={(e) => e.key === 'Escape' && close()}>
      <div className="cx-cmp" role="dialog" aria-modal="true" aria-label={sensei ? 'Post to the community' : 'Create a post'}>
        <header className="cx-cmp-head">
          <button type="button" className="cx-icon-btn cx-icon-flat" onClick={close} aria-label="Close">
            <Icon name="close" />
          </button>
          <div className="cx-cmp-who">
            {me && <Avatar p={me} size={40} />}
            <span>
              <strong>{me?.name}</strong>
              <small>{sensei ? 'Community feed · everyone is notified' : 'Visible to everyone on Connect'}</small>
            </span>
          </div>
          <button type="button" className="btn btn-primary btn-sm" disabled={!ready} onClick={submit}>
            Post
          </button>
        </header>

        <div className="cx-cmp-body">
          <textarea
            ref={box}
            className="cx-cmp-text"
            maxLength={1000}
            value={text}
            placeholder={sensei ? 'What do you want to tell the dojo?' : 'What are you working on?'}
            onChange={(e) => setText(e.target.value)}
          />
          {preview}
          {err && (
            <p className="cx-error" role="alert">
              {err}
            </p>
          )}
        </div>

        <footer className="cx-cmp-tools">
          <button type="button" onClick={() => photoInput.current?.click()}>
            <Icon name="image" />
            <span>Photos</span>
          </button>
          <button type="button" onClick={() => videoInput.current?.click()}>
            <Icon name="video" />
            <span>Video</span>
          </button>
          <button type="button" onClick={addLink}>
            <Icon name="link" />
            <span>Link</span>
          </button>
          {!sensei && (
            <button type="button" className={feedback ? 'cx-cmp-fb is-on' : 'cx-cmp-fb'} aria-pressed={feedback} onClick={() => setFeedback((f) => !f)}>
              <Icon name="comment" />
              <span>Ask for feedback</span>
            </button>
          )}
          <span className="cx-cmp-count" aria-hidden="true">
            {text.length > 800 ? 1000 - text.length : ''}
          </span>
          <input
            ref={photoInput}
            type="file"
            accept="image/*"
            multiple
            className="sr-only"
            onChange={(e) => {
              const files: File[] = e.target.files ? Array.from(e.target.files) : [];
              e.target.value = '';
              if (files.length) pickPhotos(files);
            }}
          />
          <input
            ref={videoInput}
            type="file"
            accept="video/mp4,video/quicktime,video/webm,video/*"
            className="sr-only"
            onChange={(e) => {
              const f = e.target.files?.[0];
              e.target.value = '';
              if (f) pickFile(f, 'video');
            }}
          />
        </footer>
      </div>
    </div>
  );
}
