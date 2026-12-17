'use client';
import { useEffect, useState } from 'react';

export type Mode = 'light' | 'dark';
/** Show `next` without remembering it: an embedding window (embed.ts) sets the mode of its own theme. */
export function applyMode(next: Mode) {
  const body = document.body;
  if (!body.classList.contains(next)) { body.classList.remove('dark', 'light'); body.classList.add(next); }
}
/** Light/dark is the `mode` cookie and a class on <body>. Without `initial` the cookie is read on mount. */
export function useShellMode(initial?: Mode): [Mode, () => void] {
  const [mode, setMode] = useState<Mode>(initial || 'dark');
  useEffect(() => {
    const body = document.body, wanted = initial || (/(?:^|; )mode=light(?:;|$)/.test(document.cookie) ? 'light' : 'dark');
    if (!body.classList.contains(wanted)) { body.classList.remove('dark', 'light'); body.classList.add(wanted); }
    const read = () => setMode(body.classList.contains('light') ? 'light' : 'dark');
    read();
    const observer = new MutationObserver(read);
    observer.observe(body, { attributes: true, attributeFilter: ['class'] });
    return () => observer.disconnect();
  }, [initial]);
  const toggle = () => {
    const next = mode === 'dark' ? 'light' : 'dark';
    document.cookie = 'mode=' + next + '; path=/; max-age=31536000; SameSite=Lax';
    applyMode(next);
  };
  return [mode, toggle];
}
