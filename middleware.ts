import { rewrite } from "@vercel/functions";

import { pwaMiddlewareRewriteUrl } from "./src/pwa-host.js";

// Only origin-root PWA requests on {opaque}.artifacts.thefocus.ai need the
// Edge rewrite. Skipping /api, /mcp, and path-scoped /a, /d, /r routes avoids
// buffering multi-megabyte upload bodies through Edge Middleware.
export const config = {
  matcher: ["/((?!api/|a/|d/|r/|mcp(?:$|/)).*)"],
};

export default function middleware(request: Request): Response | undefined {
  const destination = pwaMiddlewareRewriteUrl(request);
  if (!destination) return undefined;
  return rewrite(destination);
}
