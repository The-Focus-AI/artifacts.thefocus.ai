import type { IncomingMessage } from "node:http";

import { describe, expect, it } from "vitest";

import middleware, { config as middlewareConfig } from "../middleware.js";
import { publicationRequestUrl } from "../src/http.js";

describe("Vercel Publication routing", () => {
  it("maps rewritten /api/a/{opaque} function requests back to canonical /a/{opaque} Publication URLs", () => {
    const request = {
      url: "/api/a/Ab3xY9kQ/assets/app.js",
      headers: {
        host: "artifacts.thefocus.ai",
        "x-forwarded-proto": "https",
      },
    };

    expect(publicationRequestUrl(request as unknown as IncomingMessage)).toBe(
      "https://artifacts.thefocus.ai/a/Ab3xY9kQ/assets/app.js",
    );
  });

  it("uses Vercel dynamic route query params when available", () => {
    const request = {
      url: "/api/a/ignored",
      headers: { host: "preview.vercel.app" },
      query: { opaque: "QueryOpaque" },
    };

    expect(publicationRequestUrl(request as unknown as IncomingMessage)).toBe(
      "https://preview.vercel.app/a/QueryOpaque",
    );
  });
});

describe("Edge Middleware trailing-slash canonicalization", () => {
  it("308-redirects slashless GET/HEAD /a/{opaque} requests to /a/{opaque}/ with query preserved", () => {
    expect(middlewareConfig.matcher).toContain("/a/:opaque");

    const getRes = middleware(
      new Request("https://artifacts.thefocus.ai/a/Ab3xY9kQ"),
    );
    expect(getRes?.status).toBe(308);
    expect(getRes?.headers.get("location")).toBe("/a/Ab3xY9kQ/");
    expect(getRes?.headers.get("cache-control")).toBe("no-store");
    expect(getRes?.headers.get("x-robots-tag")).toBe("noindex, nofollow");

    const queryRes = middleware(
      new Request("https://artifacts.thefocus.ai/a/Ab3xY9kQ?tab=2"),
    );
    expect(queryRes?.status).toBe(308);
    expect(queryRes?.headers.get("location")).toBe("/a/Ab3xY9kQ/?tab=2");

    const headRes = middleware(
      new Request("https://artifacts.thefocus.ai/a/Ab3xY9kQ", {
        method: "HEAD",
      }),
    );
    expect(headRes?.status).toBe(308);
    expect(headRes?.headers.get("location")).toBe("/a/Ab3xY9kQ/");
  });

  it("passes through slashed, non-GET/HEAD, and nested /a/ paths untouched", () => {
    expect(
      middleware(new Request("https://artifacts.thefocus.ai/a/Ab3xY9kQ/")),
    ).toBeUndefined();
    expect(
      middleware(
        new Request("https://artifacts.thefocus.ai/a/Ab3xY9kQ", {
          method: "POST",
        }),
      ),
    ).toBeUndefined();
    expect(
      middleware(
        new Request("https://artifacts.thefocus.ai/a/Ab3xY9kQ", {
          method: "OPTIONS",
        }),
      ),
    ).toBeUndefined();
    expect(
      middleware(
        new Request("https://artifacts.thefocus.ai/a/Ab3xY9kQ/media/clip.mp4"),
      ),
    ).toBeUndefined();
  });
});
