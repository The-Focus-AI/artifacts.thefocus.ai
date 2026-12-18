import { rewrite } from "@vercel/functions";

import {
  publicationTrailingSlashRedirectUrl,
  pwaMiddlewareRewriteUrl,
} from "./src/pwa-host.js";

// Only origin-root PWA requests on {opaque}.artifacts.thefocus.ai and exact
// slashless /a/:opaque requests pass through Edge Middleware. Skipping /api,
// /mcp, and /a/:opaque/:path* avoids buffering multi-megabyte uploads or
// media range streams through Edge Middleware.
export const config = {
  matcher: ["/((?!api/|a/|d/|r/|mcp(?:$|/)).*)", "/a/:opaque"],
};

export default function middleware(request: Request): Response | undefined {
  const destination = pwaMiddlewareRewriteUrl(request);
  if (destination) return rewrite(destination);

  const redirectUrl = publicationTrailingSlashRedirectUrl(request);
  if (!redirectUrl) return undefined;

  return new Response(null, {
    status: 308,
    headers: {
      location: `${redirectUrl.pathname}${redirectUrl.search}`,
      "cache-control": "no-store",
      "x-robots-tag": "noindex, nofollow",
    },
  });
}
