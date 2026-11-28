import { createServerClient } from "@supabase/ssr";
import { NextResponse } from "next/server";
import type { NextRequest } from "next/server";

const PUBLIC_PATHS = ["/login", "/signup"];
const PUBLIC_API_PREFIX = "/api/bajaj/auth/";
// Scheduled (cron) endpoints have no user session — they authorize themselves
// with CRON_SECRET inside the handler, so the middleware must let them through.
const CRON_API_PREFIX = "/api/bajaj/cron/";
// The scheduled sheet sync (vercel.json cron) also self-authorizes: GET
// requires CRON_SECRET; POST requires an admin session OR the cron secret —
// both checks live in the route handler.
const SELF_AUTH_API_PATHS = ["/api/bajaj/sheet-sync"];

export async function middleware(request: NextRequest) {
  const { pathname } = request.nextUrl;

  // Always allow public auth API + cron API routes (each self-authorizes)
  if (
    pathname.startsWith(PUBLIC_API_PREFIX) ||
    pathname.startsWith(CRON_API_PREFIX) ||
    SELF_AUTH_API_PATHS.includes(pathname)
  ) {
    return NextResponse.next({ request });
  }

  // Build a mutable response so Supabase can refresh the session cookie
  let supabaseResponse = NextResponse.next({ request });

  const supabase = createServerClient(
    process.env.NEXT_PUBLIC_SUPABASE_URL!,
    process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY!,
    {
      cookies: {
        getAll() {
          return request.cookies.getAll();
        },
        setAll(cookiesToSet) {
          cookiesToSet.forEach(({ name, value }) =>
            request.cookies.set(name, value)
          );
          supabaseResponse = NextResponse.next({ request });
          cookiesToSet.forEach(({ name, value, options }) =>
            supabaseResponse.cookies.set(name, value, options)
          );
        },
      },
    }
  );

  // getClaims() verifies the JWT locally against the project's cached ES256
  // public keys — no network call to Supabase Auth on every request (getUser()
  // made one). It still refreshes an expired session and writes the cookies.
  // It can THROW on a malformed/corrupt session cookie — treat that as signed
  // out (redirect / 401 below) rather than a 500 on every route.
  let user: object | null = null;
  try {
    const { data: claimsData } = await supabase.auth.getClaims();
    user = claimsData?.claims ?? null;
  } catch {
    user = null;
  }

  const isPublicPage = PUBLIC_PATHS.some(
    (p) => pathname === p || pathname.startsWith(p + "/")
  );

  // Protected API routes → 401 JSON
  const isProtectedApi =
    pathname.startsWith("/api/bajaj/") &&
    !pathname.startsWith(PUBLIC_API_PREFIX);

  if (isProtectedApi && !user) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }

  // Authenticated user visiting login/signup → redirect to app
  if (user && isPublicPage) {
    const url = request.nextUrl.clone();
    url.pathname = "/bajaj/boards/vipar";
    return NextResponse.redirect(url);
  }

  // Unauthenticated user visiting protected page → redirect to login
  const isProtectedPage =
    !isPublicPage &&
    !pathname.startsWith("/api/") &&
    pathname !== "/";

  if (!user && isProtectedPage) {
    const url = request.nextUrl.clone();
    url.pathname = "/login";
    return NextResponse.redirect(url);
  }

  return supabaseResponse;
}

export const config = {
  matcher: [
    "/((?!_next/static|_next/image|favicon.ico|.*\\.(?:svg|png|jpg|jpeg|gif|webp)$).*)",
  ],
};
