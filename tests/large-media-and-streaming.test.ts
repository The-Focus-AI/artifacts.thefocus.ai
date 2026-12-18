import { EventEmitter } from "node:events";
import { mkdir, mkdtemp, writeFile } from "node:fs/promises";
import type { ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { describe, expect, it, vi } from "vitest";

const shared = vi.hoisted(() => ({}) as Record<string, unknown>);

vi.mock("../src/storage/publication-metadata.js", async (original) => {
  const actual =
    await original<typeof import("../src/storage/publication-metadata.js")>();
  shared.metadataStore = new actual.InMemoryPublicationMetadataStore();
  return {
    ...actual,
    createNeonPublicationMetadataStore: () => shared.metadataStore,
  };
});
vi.mock("../src/storage/artifact-content.js", async (original) => {
  const actual =
    await original<typeof import("../src/storage/artifact-content.js")>();
  shared.contentStore = new actual.InMemoryArtifactContentStore();
  shared.RealVercelBlobArtifactContentStore =
    actual.VercelBlobArtifactContentStore;
  return {
    ...actual,
    VercelBlobArtifactContentStore: function () {
      return shared.contentStore;
    },
  };
});
vi.mock("../src/auth.js", async (original) => {
  const actual = await original<typeof import("../src/auth.js")>();
  shared.tokenStore = new actual.InMemoryPublisherTokenStore();
  return { ...actual, createNeonPublisherTokenStore: () => shared.tokenStore };
});

import { handleArtifactsApiRequest } from "../api/artifacts.js";
import { config as middlewareConfig } from "../middleware.js";
import { writeWebResponseToNodeResponse } from "../src/http.js";
import {
  artifactBlobPath,
  contentTypeForArtifactPath,
  HttpArtifactApiClient,
  InMemoryArtifactContentStore,
  InMemoryPublicationMetadataStore,
  InMemoryPublicationStateStore,
  InMemoryPublisherTokenStore,
  issuePublisherToken,
  publishArtifact,
  publishDirectoryArtifact,
  servePublicationRequest,
  VercelBlobArtifactContentStore,
  type BlobClient,
} from "../src/index.js";

describe("Edge Middleware matcher scoping", () => {
  it("skips /api, /mcp, and path-scoped /a, /d, /r routes while matching PWA origin-root paths", () => {
    const pattern = middlewareConfig.matcher[0]!;
    // Vercel's path-to-regexp Negative Lookahead inside `/((?!...).*)`
    const inner = pattern.slice(1); // `((?!api/|a/|d/|r/|mcp(?:$|/)).*)`
    const regex = new RegExp(`^/${inner}$`);

    expect(regex.test("/api/artifacts")).toBe(false);
    expect(regex.test("/api/doc")).toBe(false);
    expect(regex.test("/mcp")).toBe(false);
    expect(regex.test("/mcp/sse")).toBe(false);
    expect(regex.test("/a/Ab3xY9kQ")).toBe(false);
    expect(regex.test("/a/Ab3xY9kQ/media/clip.mp4")).toBe(false);
    expect(regex.test("/d/Doc123")).toBe(false);
    expect(regex.test("/r/Rev123")).toBe(false);

    // Origin-root PWA paths still match so {opaque}.artifacts.thefocus.ai rewrites to /api/pwa
    expect(regex.test("/")).toBe(true);
    expect(regex.test("/index.html")).toBe(true);
    expect(regex.test("/sw.js")).toBe(true);
    expect(regex.test("/manifest.webmanifest")).toBe(true);
    expect(regex.test("/assets/app.js")).toBe(true);
  });
});

describe("media, font, document, and 3D MIME types", () => {
  it("maps modern media, font, document, WASM, and 3D extensions accurately", () => {
    expect(contentTypeForArtifactPath("media/clip.mp4")).toBe("video/mp4");
    expect(contentTypeForArtifactPath("media/clip.WEBM")).toBe("video/webm");
    expect(contentTypeForArtifactPath("media/clip.mov")).toBe(
      "video/quicktime",
    );
    expect(contentTypeForArtifactPath("audio/track.mp3")).toBe("audio/mpeg");
    expect(contentTypeForArtifactPath("audio/track.m4a")).toBe("audio/mp4");
    expect(contentTypeForArtifactPath("docs/spec.pdf")).toBe("application/pdf");
    expect(contentTypeForArtifactPath("fonts/inter.woff2")).toBe("font/woff2");
    expect(contentTypeForArtifactPath("engine/core.wasm")).toBe(
      "application/wasm",
    );
    expect(contentTypeForArtifactPath("models/dancer.glb")).toBe(
      "model/gltf-binary",
    );
  });

  it("upgrades legacy application/octet-stream manifest entries for .mp4 assets to video/mp4", async () => {
    const metadataStore = new InMemoryPublicationMetadataStore();
    const contentStore = new InMemoryArtifactContentStore();
    const videoBytes = Buffer.from("00000018ftypmp42", "utf8");
    const videoWritten = await contentStore.write({
      publicationId: "LegacyVid",
      manifestRef: "m1",
      artifactPath: "media/demo.mp4",
      body: videoBytes,
      contentType: "application/octet-stream",
    });
    const entryWritten = await contentStore.write({
      publicationId: "LegacyVid",
      manifestRef: "m1",
      artifactPath: "index.html",
      body: "<!doctype html><h1>Legacy</h1>",
      contentType: "text/html; charset=utf-8",
    });
    const manifestWritten = await contentStore.write({
      publicationId: "LegacyVid",
      manifestRef: "m1",
      artifactPath: "manifest.json",
      body: JSON.stringify({
        kind: "directory-artifact-manifest.v1",
        entryArtifactPath: "index.html",
        files: {
          "index.html": {
            locator: entryWritten.url,
            contentType: "text/html; charset=utf-8",
          },
          "media/demo.mp4": {
            locator: videoWritten.url,
            contentType: "application/octet-stream",
          },
        },
      }),
      contentType: "application/vnd.thefocus.artifact-manifest+json; version=1",
    });
    await metadataStore.create({
      opaqueId: "LegacyVid",
      publisherEmail: "publisher@thefocus.ai",
      activeManifestRef: "m1",
      activeArtifactLocator: manifestWritten.url,
      localSourcePath: "/tmp/legacy",
      revisionWindowExpiresAt: new Date(Date.now() + 60_000),
      title: "Legacy",
      pwa: false,
    });

    const response = await servePublicationRequest({
      request: new Request(
        "https://artifacts.thefocus.ai/a/LegacyVid/media/demo.mp4",
      ),
      metadataStore,
      contentStore,
    });

    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toBe("video/mp4");
    expect(response.headers.get("accept-ranges")).toBe("bytes");
    expect(Buffer.from(await response.arrayBuffer())).toEqual(videoBytes);
  });
});

describe("streaming HTTP 206 Partial Content Range serving", () => {
  it("serves full 200 streams, Safari 0-1 probes, mid-file 206 slices, suffix ranges, and 416 errors", async () => {
    const dir = await mkdtemp(join(tmpdir(), "artifacts-video-range-"));
    await mkdir(join(dir, "media"));
    await writeFile(
      join(dir, "index.html"),
      "<!doctype html><title>Video</title><video src='media/clip.mp4'></video>",
    );
    const mp4Payload = Buffer.alloc(4096);
    for (let i = 0; i < mp4Payload.length; i += 1) {
      mp4Payload[i] = i % 251;
    }
    await writeFile(join(dir, "media", "clip.mp4"), mp4Payload);

    const metadataStore = new InMemoryPublicationMetadataStore();
    const contentStore = new InMemoryArtifactContentStore();
    await publishDirectoryArtifact({
      directoryPath: dir,
      publisherEmail: "publisher@thefocus.ai",
      publicBaseUrl: "https://artifacts.thefocus.ai",
      metadataStore,
      contentStore,
      opaqueId: "VidRange1",
      manifestRef: "m-vid-1",
    });

    const videoUrl = "https://artifacts.thefocus.ai/a/VidRange1/media/clip.mp4";

    // 1. Full GET (no Range)
    const full = await servePublicationRequest({
      request: new Request(videoUrl),
      metadataStore,
      contentStore,
    });
    expect(full.status).toBe(200);
    expect(full.headers.get("content-type")).toBe("video/mp4");
    expect(full.headers.get("accept-ranges")).toBe("bytes");
    expect(full.headers.get("content-length")).toBe("4096");
    expect(Buffer.from(await full.arrayBuffer())).toEqual(mp4Payload);

    // 2. Safari initial 2-byte probe: Range: bytes=0-1
    const probe = await servePublicationRequest({
      request: new Request(videoUrl, { headers: { range: "bytes=0-1" } }),
      metadataStore,
      contentStore,
    });
    expect(probe.status).toBe(206);
    expect(probe.headers.get("content-type")).toBe("video/mp4");
    expect(probe.headers.get("accept-ranges")).toBe("bytes");
    expect(probe.headers.get("content-range")).toBe("bytes 0-1/4096");
    expect(probe.headers.get("content-length")).toBe("2");
    expect(Buffer.from(await probe.arrayBuffer())).toEqual(
      mp4Payload.subarray(0, 2),
    );

    // 3. Mid-stream scrub: Range: bytes=1000-1999
    const scrub = await servePublicationRequest({
      request: new Request(videoUrl, {
        headers: { range: "bytes=1000-1999" },
      }),
      metadataStore,
      contentStore,
    });
    expect(scrub.status).toBe(206);
    expect(scrub.headers.get("content-range")).toBe("bytes 1000-1999/4096");
    expect(scrub.headers.get("content-length")).toBe("1000");
    expect(Buffer.from(await scrub.arrayBuffer())).toEqual(
      mp4Payload.subarray(1000, 2000),
    );

    // 4. Suffix range: Range: bytes=-256
    const suffix = await servePublicationRequest({
      request: new Request(videoUrl, { headers: { range: "bytes=-256" } }),
      metadataStore,
      contentStore,
    });
    expect(suffix.status).toBe(206);
    expect(suffix.headers.get("content-range")).toBe("bytes 3840-4095/4096");
    expect(Buffer.from(await suffix.arrayBuffer())).toEqual(
      mp4Payload.subarray(3840),
    );

    // 5. Out-of-bounds range: 416 Range Not Satisfiable
    const invalid = await servePublicationRequest({
      request: new Request(videoUrl, {
        headers: { range: "bytes=9000-9500" },
      }),
      metadataStore,
      contentStore,
    });
    expect(invalid.status).toBe(416);
    expect(invalid.headers.get("content-range")).toBe("bytes */4096");
  });

  it("forwards Range headers in VercelBlobArtifactContentStore.readStream without buffering", async () => {
    let capturedHeaders: HeadersInit | undefined;
    const mockBlobClient: BlobClient = {
      async put(path) {
        return {
          url: `https://example.public.blob.vercel-storage.com/${path}`,
        };
      },
      async fetch(_url, init) {
        capturedHeaders = init?.headers;
        return new Response(new Uint8Array([10, 20, 30, 40]), {
          status: 206,
          headers: {
            "content-type": "video/mp4",
            "content-range": "bytes 100-103/5000000",
            "content-length": "4",
            "accept-ranges": "bytes",
          },
        });
      },
      async del() {},
    };

    const RealStore =
      shared.RealVercelBlobArtifactContentStore as typeof VercelBlobArtifactContentStore;
    const store = new RealStore(mockBlobClient);
    const streamed = await store.readStream(
      "https://example.public.blob.vercel-storage.com/artifacts/A/m/clip.mp4",
      { range: "bytes=100-103", ifRange: '"etag-1"' },
    );

    expect(capturedHeaders).toEqual({
      range: "bytes=100-103",
      "if-range": '"etag-1"',
    });
    expect(streamed?.status).toBe(206);
    expect(streamed?.contentRange).toBe("bytes 100-103/5000000");
    const response = new Response(streamed?.body);
    expect(new Uint8Array(await response.arrayBuffer())).toEqual(
      new Uint8Array([10, 20, 30, 40]),
    );
  });

  it("streams multi-chunk Web Responses to Node ServerResponse with backpressure", async () => {
    const chunksSent = [
      new Uint8Array([1, 2, 3]),
      new Uint8Array([4, 5, 6]),
      new Uint8Array([7, 8]),
    ];
    const webStream = new ReadableStream<Uint8Array>({
      start(controller) {
        for (const c of chunksSent) controller.enqueue(c);
        controller.close();
      },
    });
    const webResponse = new Response(webStream, {
      status: 206,
      headers: {
        "content-type": "video/mp4",
        "content-range": "bytes 0-7/8",
      },
    });

    class FakeStreamingServerResponse extends EventEmitter {
      statusCode = 0;
      headers: Record<string, string> = {};
      writtenChunks: Buffer[] = [];
      ended = false;
      private writeCount = 0;

      setHeader(k: string, v: string) {
        this.headers[k] = v;
      }
      write(chunk: Buffer): boolean {
        this.writtenChunks.push(Buffer.from(chunk));
        this.writeCount += 1;
        // Simulate backpressure on the first chunk
        if (this.writeCount === 1) {
          setTimeout(() => this.emit("drain"), 5);
          return false;
        }
        return true;
      }
      end(chunk?: Buffer) {
        if (chunk) this.writtenChunks.push(Buffer.from(chunk));
        this.ended = true;
      }
    }

    const fakeNodeRes = new FakeStreamingServerResponse();
    await writeWebResponseToNodeResponse(
      webResponse,
      fakeNodeRes as unknown as ServerResponse,
    );

    expect(fakeNodeRes.statusCode).toBe(206);
    expect(fakeNodeRes.headers["content-type"]).toBe("video/mp4");
    expect(fakeNodeRes.ended).toBe(true);
    expect(fakeNodeRes.writtenChunks.length).toBe(3);
    expect(Buffer.concat(fakeNodeRes.writtenChunks)).toEqual(
      Buffer.from([1, 2, 3, 4, 5, 6, 7, 8]),
    );
  });

  it("keeps Range requests behind the password gate until unlocked", async () => {
    const dir = await mkdtemp(join(tmpdir(), "artifacts-protected-video-"));
    await mkdir(join(dir, "media"));
    await writeFile(join(dir, "index.html"), "<h1>Protected Video</h1>");
    await writeFile(
      join(dir, "media", "secret.mp4"),
      Buffer.from("SECRET_MP4_STREAM_BYTES"),
    );

    const metadataStore = new InMemoryPublicationMetadataStore();
    const contentStore = new InMemoryArtifactContentStore();
    const stateStore = new InMemoryPublicationStateStore();

    await publishArtifact({
      sourcePath: dir,
      publisherEmail: "publisher@thefocus.ai",
      publicBaseUrl: "https://artifacts.thefocus.ai",
      metadataStore,
      contentStore,
      stateStore,
      opaqueIdFactory: () => "LockedVid",
      password: "open-sesame",
    });

    const videoUrl =
      "https://artifacts.thefocus.ai/a/LockedVid/media/secret.mp4";

    // Without unlock cookie: 401 password page, zero leaked bytes
    const locked = await servePublicationRequest({
      request: new Request(videoUrl, { headers: { range: "bytes=0-5" } }),
      metadataStore,
      contentStore,
    });
    expect(locked.status).toBe(401);
    expect(await locked.text()).not.toContain("SECRET_MP4");

    // Unlock and retry Range request
    const unlock = await servePublicationRequest({
      request: new Request("https://artifacts.thefocus.ai/a/LockedVid", {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body: "password=open-sesame",
      }),
      metadataStore,
      contentStore,
    });
    const cookie = unlock.headers.get("set-cookie")!.split(";")[0]!;

    const unlockedRange = await servePublicationRequest({
      request: new Request(videoUrl, {
        headers: { cookie, range: "bytes=0-5" },
      }),
      metadataStore,
      contentStore,
    });
    expect(unlockedRange.status).toBe(206);
    expect(unlockedRange.headers.get("cache-control")).toBe("no-store");
    expect(await unlockedRange.text()).toBe("SECRET");
  });
});

describe("two-phase direct-to-Blob CLI uploads for multi-megabyte bundles", () => {
  it("publishes and updates a >5 MB video bundle directly to Blob without sending file bytes through /api/artifacts", async () => {
    const tokenStore = shared.tokenStore as InMemoryPublisherTokenStore;
    const metadataStore =
      shared.metadataStore as InMemoryPublicationMetadataStore;
    const contentStore = shared.contentStore as InMemoryArtifactContentStore;

    const { token } = await issuePublisherToken({
      email: "publisher@thefocus.ai",
      store: tokenStore,
    });

    const dir = await mkdtemp(join(tmpdir(), "artifacts-direct-blob-"));
    await mkdir(join(dir, "media"));
    await writeFile(
      join(dir, "index.html"),
      "<!doctype html><title>3D Dancer Showcase</title><video src='media/sbs.mp4'></video>",
    );
    // 5.5 MB video so multipart=true is exercised on direct Blob put!
    const largeVideo = Buffer.alloc(5_500_000, 0x42);
    largeVideo.write("ftypmp42", 4, "utf8");
    await writeFile(join(dir, "media", "sbs.mp4"), largeVideo);

    const apiRequestSizes: Array<{ url: string; bytes: number }> = [];
    const blobCalls: Array<{
      pathname: string;
      size: number;
      multipart?: boolean;
      token: string;
    }> = [];

    const fakeFetch: typeof fetch = async (input, init) => {
      const url = input instanceof URL ? input.toString() : String(input);
      const rawBody = init?.body;
      const bodyBytes =
        typeof rawBody === "string"
          ? Buffer.byteLength(rawBody)
          : rawBody instanceof FormData
            ? 999_999_999
            : 0;
      apiRequestSizes.push({ url, bytes: bodyBytes });
      return handleArtifactsApiRequest(new Request(url, init), {
        issueClientUploadToken: async ({ pathname, size, contentType }) =>
          `client_tok:${pathname}:${size}:${contentType}`,
      });
    };

    const client = new HttpArtifactApiClient(
      "https://artifacts.thefocus.ai",
      fakeFetch,
      {
        directUploadThresholdBytes: 1024,
        blobPut: async (pathname, body, options) => {
          const buf = Buffer.isBuffer(body)
            ? body
            : Buffer.from(await body.arrayBuffer());
          blobCalls.push({
            pathname,
            size: buf.byteLength,
            multipart: options.multipart,
            token: options.token,
          });
          // Parse artifacts/{opaqueId}/{manifestRef}/{artifactPath} and store in contentStore
          const [, publicationId, manifestRef, ...rest] = pathname.split("/");
          const written = await contentStore.write({
            publicationId: publicationId!,
            manifestRef: manifestRef!,
            artifactPath: rest.join("/"),
            body: buf,
            contentType: options.contentType,
          });
          return { url: written.url };
        },
      },
    );

    const published = await client.publish(token, dir);
    expect(published.publicationUrl).toMatch(
      /^https:\/\/artifacts\.thefocus\.ai\/a\/[A-Za-z0-9_-]+\/$/,
    );
    expect(published.artifactPaths.sort()).toEqual([
      "index.html",
      "media/sbs.mp4",
    ]);

    // Neither API call carried file bytes (both JSON payloads were < 2 KB!)
    expect(
      apiRequestSizes.map((r) => new URL(r.url).searchParams.get("action")),
    ).toEqual(["upload-plan", "publish-uploaded"]);
    for (const req of apiRequestSizes) {
      expect(req.bytes).toBeLessThan(2048);
    }

    // The 5.5 MB video used multipart=true while index.html used multipart=false
    const videoUpload = blobCalls.find((c) =>
      c.pathname.endsWith("media/sbs.mp4"),
    );
    const htmlUpload = blobCalls.find((c) => c.pathname.endsWith("index.html"));
    expect(videoUpload?.multipart).toBe(true);
    expect(videoUpload?.size).toBe(5_500_000);
    expect(htmlUpload?.multipart).toBe(false);

    // Serving Entry Page has extracted title in Open Graph tags, and video serves 206 ranges!
    const homeRes = await servePublicationRequest({
      request: new Request(published.publicationUrl),
      metadataStore,
      contentStore,
    });
    expect(homeRes.status).toBe(200);
    expect(await homeRes.text()).toContain("3D Dancer Showcase");

    const rangeRes = await servePublicationRequest({
      request: new Request(
        new URL("media/sbs.mp4", published.publicationUrl).toString(),
        {
          headers: { range: "bytes=4-11" },
        },
      ),
      metadataStore,
      contentStore,
    });
    expect(rangeRes.status).toBe(206);
    expect(rangeRes.headers.get("content-type")).toBe("video/mp4");
    expect(rangeRes.headers.get("content-range")).toBe("bytes 4-11/5500000");
    expect(await rangeRes.text()).toBe("ftypmp42");

    // In-place update via direct upload keeps the same Publication URL
    await writeFile(
      join(dir, "index.html"),
      "<!doctype html><title>Updated Showcase</title>",
    );
    const updated = await client.publish(token, dir, {
      updatePublicationUrl: published.publicationUrl,
    });
    expect(updated.publicationUrl).toBe(published.publicationUrl);
    expect(updated.decision).toBe("explicit-update");
  });

  it("rejects forged Blob locators that do not match the planned Publication path", async () => {
    const tokenStore = shared.tokenStore as InMemoryPublisherTokenStore;
    const { token } = await issuePublisherToken({
      email: "publisher@thefocus.ai",
      store: tokenStore,
    });

    const forgedResponse = await handleArtifactsApiRequest(
      new Request(
        "https://artifacts.thefocus.ai/api/artifacts?action=publish-uploaded",
        {
          method: "POST",
          headers: {
            authorization: `Bearer ${token}`,
            "content-type": "application/json",
          },
          body: JSON.stringify({
            opaqueId: "Forged01",
            manifestRef: "m123",
            kind: "single-file",
            localSourcePath: "/tmp/report.html",
            entryArtifactPath: "index.html",
            files: [
              {
                artifactPath: "index.html",
                locator:
                  "https://evil.example.com/artifacts/OtherId/m123/index.html",
                size: 20,
                contentType: "text/html; charset=utf-8",
              },
            ],
          }),
        },
      ),
    );

    expect(forgedResponse.status).toBe(400);
    const err = (await forgedResponse.json()) as { error: string };
    expect(err.error).toContain(
      artifactBlobPath("Forged01", "m123", "index.html"),
    );
  });
});
