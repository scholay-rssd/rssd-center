import { Metadata } from 'next';
import { cookies } from 'next/headers';
import { RssdCenter } from '@gitroom/frontend/components/rssd/live-center';
export const metadata: Metadata = { title: 'RSSD 中心' };
export default async function RssdPage({searchParams}: {searchParams: Promise<Record<string,string|string[]|undefined>>}) {
  const query = await searchParams, text = (value: unknown) => typeof value === 'string' ? value : undefined;
  // A window that embeds the Center (?embed=) names its own light/dark in ?mode=; elsewhere the cookie decides.
  const asked = text(query.embed) && ['light', 'dark'].includes(text(query.mode) || '') ? text(query.mode) : undefined;
  const mode = (asked || (await cookies()).get('mode')?.value) === 'light' ? 'light' : 'dark';
  return <RssdCenter key={JSON.stringify([query.tab,query.view,query.workspaceId,query.calendar])} initialCalendar={text(query.calendar)} initialTab={text(query.tab)} initialView={text(query.view)} initialWorkspace={text(query.workspaceId)} initialMode={mode} accountsAdded={Boolean(text(query.added))} embed={text(query.embed)} nav={text(query.nav)}/>;
}
