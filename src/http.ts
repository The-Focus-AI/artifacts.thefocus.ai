import { once } from "node:events";
import type { IncomingMessage, ServerResponse } from "node:http";

import { metric } from "@vercel/functions";

import {
  serveLivingDocViewRequest,
  type ServeLivingDocViewInput,
} from "./living-doc.js";
import {
  servePublicationRequest,
  type ServePublicationInput,
} from "./publication.js";
import { isPwaWildcardHost } from "./pwa-host.js";

export async function writeWebResponseToNodeResponse(
  webResponse: Response,
  nodeResponse: ServerResponse,
): Promise<void> {
  nodeResponse.statusCode = webResponse.status;
  webResponse.headers.forEach((value, key) => {
    nodeResponse.setHeader(key, value);
  });

  if (!webResponse.body) {
    nodeResponse.end();
    return;
  }

  // Stream chunk-by-chunk on real Node ServerResponses so large video/media
  // assets never buffer as a single arrayBuffer() inside the Function.
  // Minimal unit-test stubs that only implement end(Buffer) fall back cleanly.
  if (
    typeof nodeResponse.write === "function" &&
    typeof nodeResponse.on === "function"
  ) {
    const reader = webResponse.body.getReader();
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        if (!nodeResponse.write(Buffer.from(value))) {
          await once(nodeResponse, "drain");
        }
      }
      nodeResponse.end();
    } catch (error) {
      await reader.cancel().catch(() => {});
      throw error;
    }
    return;
  }

  const body = Buffer.from(await webResponse.arrayBuffer());
  nodeResponse.end(body);
}

export async function servePublicationNodeRequest(
  nodeRequest: IncomingMessage,
  nodeResponse: ServerResponse,
  dependencies: Omit<ServePublicationInput, "request">,
): Promise<void> {
  const startedAt = performance.now();
  const hasRange = Boolean(nodeRequest.headers.range);
  try {
    // The password gate reads the Cookie header and the posted form.
    const body =
      nodeRequest.method === "POST"
        ? await readNodeRequestBody(nodeRequest)
        : Buffer.alloc(0);
    const request = new Request(publicationRequestUrl(nodeRequest), {
      method: nodeRequest.method,
      headers: nodeRequest.headers as HeadersInit,
      body: body.length > 0 ? new Uint8Array(body) : undefined,
    });
    const response = await servePublicationRequest({
      request,
      ...dependencies,
    });
    await writeWebResponseToNodeResponse(response, nodeResponse);
    metric("artifacts.publication_served", 1, {
      status: String(response.status),
      range: hasRange ? "true" : "false",
    });
  } finally {
    metric(
      "artifacts.publication_serve_duration_ms",
      performance.now() - startedAt,
      {
        range: hasRange ? "true" : "false",
      },
    );
  }
}

export async function serveLivingDocViewNodeRequest(
  nodeRequest: IncomingMessage,
  nodeResponse: ServerResponse,
  dependencies: Omit<ServeLivingDocViewInput, "request">,
): Promise<void> {
  const request = new Request(livingDocViewRequestUrl(nodeRequest), {
    method: nodeRequest.method,
    headers: nodeRequest.headers as HeadersInit,
  });
  const response = await serveLivingDocViewRequest({
    request,
    ...dependencies,
  });
  await writeWebResponseToNodeResponse(response, nodeResponse);
}

export async function nodeRequestToWebRequest(
  request: IncomingMessage,
): Promise<Request> {
  const body = await readNodeRequestBody(request);
  return new Request(nodeRequestUrl(request), {
    method: request.method,
    headers: request.headers as HeadersInit,
    body: body.length > 0 ? new Uint8Array(body) : undefined,
  });
}

export function nodeRequestUrl(request: IncomingMessage): string {
  const host = request.headers.host ?? "localhost";
  const protocol = request.headers["x-forwarded-proto"] ?? "https";
  return `${protocol}://${host}${request.url ?? "/"}`;
}

function readNodeRequestBody(request: IncomingMessage): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    request.on("data", (chunk) => chunks.push(Buffer.from(chunk)));
    request.on("end", () => resolve(Buffer.concat(chunks)));
    request.on("error", reject);
  });
}

export function publicationRequestUrl(request: IncomingMessage): string {
  const hostHeader = request.headers.host ?? "localhost";
  const host = hostHeader.split(":")[0] ?? hostHeader;
  const protocol = request.headers["x-forwarded-proto"] ?? "https";
  if (isPwaWildcardHost(host)) {
    const artifactPath = pwaArtifactPathFromVercelRequest(request);
    return artifactPath
      ? `${protocol}://${host}/${artifactPath}`
      : `${protocol}://${host}/`;
  }
  const artifactPath = artifactPathFromVercelRequest(request);
  return `${protocol}://${hostHeader}/a/${artifactPath}`;
}

function artifactPathFromVercelRequest(request: IncomingMessage): string {
  const queryOpaque = (
    request as IncomingMessage & {
      query?: { opaque?: unknown; path?: unknown };
    }
  ).query?.opaque;
  const queryPath = (
    request as IncomingMessage & {
      query?: { opaque?: unknown; path?: unknown };
    }
  ).query?.path;
  if (typeof queryOpaque === "string") {
    return [queryOpaque, queryPathFromVercelCatchAll(queryPath)]
      .filter(Boolean)
      .join("/");
  }
  if (Array.isArray(queryOpaque) && typeof queryOpaque[0] === "string") {
    return [queryOpaque[0], queryPathFromVercelCatchAll(queryPath)]
      .filter(Boolean)
      .join("/");
  }

  const pathname = new URL(request.url ?? "/", "https://localhost").pathname;
  const apiPrefix = "/api/a/";
  if (pathname.startsWith(apiPrefix)) return pathname.slice(apiPrefix.length);
  const publicPrefix = "/a/";
  if (pathname.startsWith(publicPrefix))
    return pathname.slice(publicPrefix.length);
  return pathname.split("/").filter(Boolean).at(-1) ?? "";
}

function pwaArtifactPathFromVercelRequest(request: IncomingMessage): string {
  const queryPath = (
    request as IncomingMessage & {
      query?: { path?: unknown };
    }
  ).query?.path;
  const fromQuery = queryPathFromVercelCatchAll(queryPath);
  if (fromQuery) return fromQuery.replace(/^\/+/, "");

  const pathname = new URL(request.url ?? "/", "https://localhost").pathname;
  if (pathname === "/api/pwa" || pathname.startsWith("/api/pwa/")) {
    return pathname.slice("/api/pwa".length).replace(/^\/+/, "");
  }
  return pathname.replace(/^\/+/, "");
}

function queryPathFromVercelCatchAll(path: unknown): string {
  if (Array.isArray(path)) return path.filter(isString).join("/");
  if (typeof path === "string") return path;
  return "";
}

function isString(value: unknown): value is string {
  return typeof value === "string";
}

export function livingDocViewRequestUrl(request: IncomingMessage): string {
  const host = request.headers.host ?? "localhost";
  const protocol = request.headers["x-forwarded-proto"] ?? "https";
  const viewPath = livingDocPathFromVercelRequest(request);
  const search = new URL(request.url ?? "/", "https://localhost").search;
  return `${protocol}://${host}/d/${viewPath}${search}`;
}

function livingDocPathFromVercelRequest(request: IncomingMessage): string {
  const queryOpaque = (
    request as IncomingMessage & {
      query?: { opaque?: unknown; path?: unknown };
    }
  ).query?.opaque;
  const queryPath = (
    request as IncomingMessage & {
      query?: { opaque?: unknown; path?: unknown };
    }
  ).query?.path;
  if (typeof queryOpaque === "string") {
    return [queryOpaque, queryPathFromVercelCatchAll(queryPath)]
      .filter(Boolean)
      .join("/");
  }
  if (Array.isArray(queryOpaque) && typeof queryOpaque[0] === "string") {
    return [queryOpaque[0], queryPathFromVercelCatchAll(queryPath)]
      .filter(Boolean)
      .join("/");
  }

  const pathname = new URL(request.url ?? "/", "https://localhost").pathname;
  const apiPrefix = "/api/d/";
  if (pathname.startsWith(apiPrefix)) return pathname.slice(apiPrefix.length);
  const publicPrefix = "/d/";
  if (pathname.startsWith(publicPrefix))
    return pathname.slice(publicPrefix.length);
  return pathname.split("/").filter(Boolean).at(-1) ?? "";
}
