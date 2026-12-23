'use client';
// The Center inside another application's window. The RSSD Obsidian plugin opens /rssd in a tab of its own
// with ?embed=obsidian; the page then drops what that window already has (the brand row, its own light/dark
// switch) and takes the window's colours and font, so the Center reads as part of Obsidian.
// The colours arrive as a window message the host posts into this page (see rssd/UI.md, "Embedded in Obsidian").
import { useEffect, useState } from 'react';
import { applyMode, type Mode } from './mode';

export const EMBED_HOSTS = ['obsidian'] as const;
export type EmbedHost = (typeof EMBED_HOSTS)[number];
export const EMBED_THEME_MESSAGE = 'rssd-embed:theme';
const REMEMBERED = 'rssd-embed', REMEMBERED_THEME = 'rssd-embed-theme';

export const embedHost = (value: unknown): EmbedHost | '' => (EMBED_HOSTS as readonly unknown[]).includes(value) ? value as EmbedHost : '';

/** Theme field → the page variables it sets. Each field is optional; a missing one keeps the Center's own value. */
const THEME_VARIABLES: Record<string, string[]> = {
  background: ['--panel', '--reader', '--resize-backing'],
  backgroundAlt: ['--panel-2'],
  sidebar: ['--paper'],
  text: ['--ink', '--ink-2'],
  muted: ['--muted'],
  faint: ['--muted-2'],
  border: ['--hair', '--hair-strong'],
  hover: ['--hover', '--selected'],
  accent: ['--accent'],
  accentText: ['--accent-ink'],
  font: ['--ui'],
};
// A colour as the host computed it: a name, #hex, rgb()/hsl()/oklch()/color-mix() and the like. No quotes,
// colons, semicolons or braces, so a value cannot reach out (url()) or end the declaration.
const COLOUR = /^[#a-zA-Z0-9(),.%\s/+-]{1,160}$/;
// A font list: family names, quoted or not, separated by commas.
const FONT = /^[\p{L}\p{N}\s"',._?-]{1,300}$/u;

export type EmbedTheme = { mode?: Mode; variables: Record<string, string> };

/** The page variables a host's theme sets, keeping only fields and values this page accepts. */
export function embedTheme(input: unknown): EmbedTheme {
  const theme = input && typeof input === 'object' ? input as Record<string, unknown> : {}, variables: Record<string, string> = {};
  for (const [field, names] of Object.entries(THEME_VARIABLES)) {
    const value = typeof theme[field] === 'string' ? (theme[field] as string).trim() : '';
    if (!value || !(field === 'font' ? FONT : COLOUR).test(value) || /url\s*\(/i.test(value)) continue;
    for (const name of names) variables[name] = value;
  }
  return { mode: theme.mode === 'light' || theme.mode === 'dark' ? theme.mode : undefined, variables };
}

const remembered = (key: string) => { try { return sessionStorage.getItem(key); } catch { return null; } };
const remember = (key: string, value: string) => { try { sessionStorage.setItem(key, value); } catch { /* private window: the host posts again on its next load */ } };

/**
 * The window this page is embedded in, if any, and the variables of its theme. `initial` is the ?embed= of the
 * request; once seen, the tab remembers it, so a reload or a return from the sign-in page stays embedded.
 */
export function useEmbed(initial?: string): { host: EmbedHost | ''; variables: Record<string, string> } {
  const [host, setHost] = useState<EmbedHost | ''>(embedHost(initial));
  const [variables, setVariables] = useState<Record<string, string>>({});
  useEffect(() => {
    const current = embedHost(initial) || embedHost(remembered(REMEMBERED));
    if (!current) return;
    setHost(current); remember(REMEMBERED, current);
    const apply = (input: unknown) => { const theme = embedTheme(input); if (theme.mode) applyMode(theme.mode); setVariables(theme.variables); };
    try { const saved = remembered(REMEMBERED_THEME); if (saved) apply(JSON.parse(saved)); } catch { /* a damaged copy is replaced by the next message */ }
    // Only this window's own messages: the host runs its post inside this page. A frame the page shows is another source.
    const listen = (event: MessageEvent) => {
      if (event.source !== window || event.origin !== window.location.origin || event.data?.type !== EMBED_THEME_MESSAGE) return;
      apply(event.data.theme); remember(REMEMBERED_THEME, JSON.stringify(event.data.theme ?? {}));
    };
    window.addEventListener('message', listen);
    return () => window.removeEventListener('message', listen);
  }, [initial]);
  return { host, variables };
}

export const NAVIGATIONS = ['hidden', 'ribbon'] as const;
export type Navigation = (typeof NAVIGATIONS)[number];
const REMEMBERED_NAV = 'rssd-nav';
export const navigationOf = (value: unknown): Navigation | undefined => (NAVIGATIONS as readonly unknown[]).includes(value) ? value as Navigation : undefined;

/**
 * ?nav=hidden leaves only the panel, for a window that has its own navigation (an application or editor that
 * shows one tab of the Center); ?nav=ribbon starts on the icon-only sidebar. Like ?embed=, the tab remembers
 * it for its session; ?nav=full forgets it.
 */
export function useNavigation(initial?: string): Navigation | undefined {
  const [navigation, setNavigation] = useState<Navigation | undefined>(navigationOf(initial));
  useEffect(() => {
    if (initial === 'full') { try { sessionStorage.removeItem(REMEMBERED_NAV); } catch { /* nothing kept */ } setNavigation(undefined); return; }
    const current = navigationOf(initial) || navigationOf(remembered(REMEMBERED_NAV));
    if (current) remember(REMEMBERED_NAV, current);
    setNavigation(current);
  }, [initial]);
  return navigation;
}
