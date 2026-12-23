import { NextResponse } from 'next/server';
import type { NextRequest } from 'next/server';
import { getCookieUrlFromDomain } from '@gitroom/helpers/subdomain/subdomain.management';
import { internalFetch } from '@gitroom/helpers/utils/internal.fetch';
import acceptLanguage from 'accept-language';
import {
  cookieName,
  headerName,
  languages,
} from '@gitroom/react/translation/i18n.config';
acceptLanguage.languages(languages);

// This function can be marked `async` if using `await` inside
export async function proxy(request: NextRequest) {
  const nextUrl = request.nextUrl;
  const authCookie =
    request.cookies.get('auth') ||
    request.headers.get('auth') ||
    nextUrl.searchParams.get('loggedAuth');
  // Preserve only our exact consent route across every existing login provider.
  const deviceReturn=request.cookies.get('rssd_device_return')?.value;
  if(authCookie&&deviceReturn&&/^\/rssd\/authorize\?(request=[a-f0-9-]{36}|code=[A-F0-9]{10})$/.test(deviceReturn)){
    const response=NextResponse.redirect(new URL(deviceReturn,nextUrl.origin));
    response.cookies.set('rssd_device_return','',{path:'/',maxAge:0});
    return response;
  }
  if(!authCookie&&nextUrl.pathname==='/rssd/authorize'){
    const id=nextUrl.searchParams.get('request'),code=nextUrl.searchParams.get('code');
    const query=id&&/^[a-f0-9-]{36}$/.test(id)?'request='+id:code&&/^[A-F0-9]{10}$/.test(code)?'code='+code:'';
    const response=NextResponse.redirect(new URL('/auth/login',nextUrl.origin));
    if(query)response.cookies.set('rssd_device_return','/rssd/authorize?'+query,{httpOnly:true,secure:!process.env.NOT_SECURED,sameSite:'lax',path:'/',maxAge:600});
    return response;
  }
  const lng = request.cookies.has(cookieName)
    ? acceptLanguage.get(request.cookies.get(cookieName).value)
    : acceptLanguage.get(
        request.headers.get('Accept-Language') ||
          request.headers.get('accept-language')
      );

  const requestHeaders = new Headers(request.headers);
  if (lng) {
    requestHeaders.set(headerName, lng);
  }

  const topResponse = NextResponse.next({
    request: {
      headers: requestHeaders,
    },
  });

  if (lng) {
    topResponse.headers.set(cookieName, lng);
  }

  if (nextUrl.pathname.startsWith('/modal/') && !authCookie) {
    return NextResponse.redirect(new URL(`/auth/login-required`, nextUrl.href));
  }

  if (
    nextUrl.pathname.startsWith('/uploads/') ||
    nextUrl.pathname.startsWith('/p/') ||
    nextUrl.pathname.startsWith('/provider/') ||
    nextUrl.pathname.startsWith('/icons/') ||
    // the RSSD icon and fonts, which the public home and sign-in pages use
    nextUrl.pathname.startsWith('/rssd-ui/') ||
    // the consent screen of MCP / OAuth clients handles signed-out visitors
    // itself (sign in and come back, or connect a self-hosted instance)
    nextUrl.pathname.startsWith('/oauth/authorize')
  ) {
    return topResponse;
  }

  if (
    nextUrl.pathname.startsWith('/integrations/social/') &&
    nextUrl.href.indexOf('state=login') === -1
  ) {
    return topResponse;
  }

  // If the URL is logout, delete the cookie and redirect to login
  if (nextUrl.href.indexOf('/auth/logout') > -1) {
    const response = NextResponse.redirect(
      new URL('/auth/login', nextUrl.href)
    );
    response.cookies.set('auth', '', {
      path: '/',
      ...(!process.env.NOT_SECURED
        ? {
            secure: true,
            httpOnly: true,
            sameSite: false,
          }
        : {}),
      maxAge: -1,
      domain: getCookieUrlFromDomain(process.env.FRONTEND_URL!),
    });
    return response;
  }

  if (
    nextUrl.pathname.startsWith('/auth/register') &&
    process.env.DISABLE_REGISTRATION === 'true'
  ) {
    return NextResponse.redirect(new URL('/auth/login', nextUrl.href));
  }

  const org = nextUrl.searchParams.get('org');
  const url = new URL(nextUrl).search;
  // The home page is public: what RSSD is and where to download it.
  if (nextUrl.pathname === '/' && !authCookie && !org) {
    return topResponse;
  }
  if (!nextUrl.pathname.startsWith('/auth') && !authCookie) {
    const providers = ['google', 'settings'];
    const findIndex = providers.find((p) => nextUrl.href.indexOf(p) > -1);
    const additional = !findIndex
      ? ''
      : (url.indexOf('?') > -1 ? '&' : '?') +
        `provider=${(findIndex === 'settings'
          ? process.env.POSTIZ_GENERIC_OAUTH
            ? 'generic'
            : 'github'
          : findIndex
        ).toUpperCase()}`;
    return NextResponse.redirect(
      new URL(`/auth${url}${additional}`, nextUrl.href)
    );
  }

  // If the url is /auth and the cookie exists, redirect to /
  if (nextUrl.pathname.startsWith('/auth') && authCookie) {
    return NextResponse.redirect(new URL(`/${url}`, nextUrl.href));
  }
  if (nextUrl.pathname.startsWith('/auth') && !authCookie) {
    if (org) {
      const redirect = NextResponse.redirect(new URL(`/`, nextUrl.href));
      redirect.cookies.set('org', org, {
        ...(!process.env.NOT_SECURED
          ? {
              path: '/',
              secure: true,
              httpOnly: true,
              sameSite: false,
              domain: getCookieUrlFromDomain(process.env.FRONTEND_URL!),
            }
          : {}),
        expires: new Date(Date.now() + 15 * 60 * 1000),
      });
      return redirect;
    }
    return topResponse;
  }
  try {
    if (org) {
      const { id } = await (
        await internalFetch('/user/join-org', {
          body: JSON.stringify({
            org,
          }),
          method: 'POST',
        })
      ).json();
      const redirect = NextResponse.redirect(
        new URL(`/?added=true`, nextUrl.href)
      );
      if (id) {
        redirect.cookies.set('showorg', id, {
          ...(!process.env.NOT_SECURED
            ? {
                path: '/',
                secure: true,
                httpOnly: true,
                sameSite: false,
                domain: getCookieUrlFromDomain(process.env.FRONTEND_URL!),
              }
            : {}),
          expires: new Date(Date.now() + 15 * 60 * 1000),
        });
      }
      return redirect;
    }
    // After a platform's sign-in the application returns to its own calendar;
    // the work centre is the interface, so the return lands on its channels.
    if (nextUrl.pathname === '/launches' && nextUrl.searchParams.has('added')) {
      const target = new URL('/rssd', nextUrl.href);
      target.searchParams.set('view', 'channels');
      for (const key of ['added', 'continue', 'msg']) {
        const value = nextUrl.searchParams.get(key);
        if (value) target.searchParams.set(key, value);
      }
      return NextResponse.redirect(target);
    }
    if (nextUrl.pathname === '/') {
      // The work centre is this Center's home; the publishing tools are reached from it.
      // After sign-in the login page reloads /auth?<query>, which lands here: the screen asked for
      // and the embedding window (?embed=, see rssd/UI.md) carry on to /rssd.
      const target = new URL('/rssd', nextUrl.href);
      for (const key of ['view', 'workspaceId', 'embed', 'nav', 'mode']) {
        const value = nextUrl.searchParams.get(key);
        if (value) target.searchParams.set(key, value);
      }
      return NextResponse.redirect(target);
    }

    return topResponse;
  } catch (err) {
    console.log('err', err);
    return NextResponse.redirect(new URL('/auth/logout', nextUrl.href));
  }
}

// See "Matching Paths" below to learn more
export const config = {
  matcher: '/((?!api/|_next/|_static/|_vercel|[\\w-]+\\.\\w+).*)',
};
