import type { IncomingMessage, ServerResponse } from "node:http";

import { generateClientTokenFromReadWriteToken } from "@vercel/blob/client";
import { metric } from "@vercel/functions";

import {
  authenticatePublisherToken,
  createNeonPublisherTokenStore,
  issuePublisherToken,
  listPublisherTokens,
  revokePublisherToken,
  type PublisherTokenKind,
} from "../src/auth.js";
import { writeWebResponseToNodeResponse } from "../src/http.js";
import {
  defaultPublicBaseUrl,
  planDirectArtifactUpload,
  publishDirectUploadedArtifact,
  publishUploadedArtifact,
  removePublication,
  setPublicationPassword,
  type DirectArtifactUploadFileSpec,
  type DirectUploadedArtifactFile,
  type PreparedArtifactUpload,
  type PreparedArtifactUploadKind,
} from "../src/publication.js";
import type { RemotePublishOptions } from "../src/remote-api.js";
import { InMemoryPublicationStateStore } from "../src/local-config.js";
import { VercelBlobArtifactContentStore } from "../src/storage/artifact-content.js";
import { createNeonPublicationMetadataStore } from "../src/storage/publication-metadata.js";

export default async function handler(
  request: IncomingMessage,
  response: ServerResponse,
): Promise<void> {
  const webRequest = await nodeRequestToWebRequest(request);
  const webResponse = await handleArtifactsApiRequest(webRequest);
  await writeWebResponseToNodeResponse(webResponse, response);
}

export interface ArtifactsApiHandlerDependencies {
  issueClientUploadToken?: (input: {
    pathname: string;
    size: number;
    contentType: string;
  }) => Promise<string>;
}

export async function handleArtifactsApiRequest(
  request: Request,
  dependencies: ArtifactsApiHandlerDependencies = {},
): Promise<Response> {
  const startedAt = performance.now();
  let metricAction = "unknown";
  try {
    const url = new URL(request.url);
    const action =
      url.searchParams.get("action") ??
      url.pathname.split("/").filter(Boolean).at(-1) ??
      "unknown";
    metricAction = normalizeMetricAction(action);
    const token = bearerToken(request);
    if (!token)
      return json({ error: "A valid Publisher Token is required" }, 401);

    const tokenStore = createNeonPublisherTokenStore();
    const metadataStore = createNeonPublicationMetadataStore();
    const contentStore = new VercelBlobArtifactContentStore();
    const stateStore = new InMemoryPublicationStateStore();
    const publisherEmail = await authenticatePublisherToken({
      token,
      store: tokenStore,
    });

    if (request.method === "GET" && action === "whoami") {
      return json({ publisherEmail });
    }

    if (request.method === "GET" && action === "list") {
      const publications =
        await metadataStore.listByPublisherEmail(publisherEmail);
      // The password hash stays on the server. Clients get hasPassword.
      return json({
        publications: publications.map(({ passwordHash, ...publication }) => ({
          ...publication,
          hasPassword: passwordHash !== null,
        })),
      });
    }

    if (request.method === "GET" && action === "tokens") {
      const tokens = await listPublisherTokens({
        publisherEmail,
        store: tokenStore,
      });
      return json({
        tokens: tokens.map((record) => ({
          tokenId: record.tokenId,
          kind: record.kind,
          label: record.label,
          createdAt: record.createdAt,
          lastUsedAt: record.lastUsedAt,
          revokedAt: record.revokedAt,
        })),
      });
    }

    if (request.method === "POST" && action === "token-create") {
      const body = (await request.json()) as {
        kind?: PublisherTokenKind;
        label?: string;
      };
      const kind = body.kind === "mcp" ? "mcp" : "cli";
      const issued = await issuePublisherToken({
        email: publisherEmail,
        store: tokenStore,
        kind,
        label: body.label ?? null,
      });
      return json({
        token: issued.token,
        tokenId: issued.tokenId,
        kind: issued.kind,
        label: issued.label,
      });
    }

    if (request.method === "POST" && action === "token-revoke") {
      const body = (await request.json()) as { tokenId?: string };
      if (!body.tokenId) return json({ error: "tokenId is required" }, 400);
      return json(
        await revokePublisherToken({
          tokenId: body.tokenId,
          publisherEmail,
          store: tokenStore,
        }),
      );
    }

    if (request.method === "POST" && action === "remove") {
      const body = (await request.json()) as { publicationUrl?: string };
      if (!body.publicationUrl)
        return json({ error: "publicationUrl is required" }, 400);
      return json(
        await removePublication({
          publicationUrl: body.publicationUrl,
          publisherToken: token,
          metadataStore,
          contentStore,
          tokenStore,
          stateStore,
        }),
      );
    }

    if (request.method === "POST" && action === "password") {
      const body = (await request.json()) as {
        publicationUrl?: string;
        password?: string | null;
        unlockFor?: string;
      };
      if (!body.publicationUrl)
        return json({ error: "publicationUrl is required" }, 400);
      return json(
        await setPublicationPassword({
          publicationUrl: body.publicationUrl,
          password: body.password,
          unlockFor: body.unlockFor,
          metadataStore,
        }),
      );
    }

    if (request.method === "POST" && action === "publish") {
      const { upload, options } = await uploadFromFormData(
        await request.formData(),
      );
      const totalBytes = upload.files.reduce(
        (sum, file) => sum + file.body.byteLength,
        0,
      );
      const published = await publishUploadedArtifact({
        upload,
        publisherEmail,
        publicBaseUrl: options.publicBaseUrl ?? defaultPublicBaseUrl,
        metadataStore,
        contentStore,
        stateStore,
        forceNew: options.forceNew,
        updatePublicationUrl: options.updatePublicationUrl,
        title: options.title,
        pwa: options.pwa,
        password: options.password,
        unlockFor: options.unlockFor,
        keepPasswordFrom: options.keepPasswordFrom,
      });
      metric("artifacts.published", 1, {
        mode: "inline",
        kind: upload.kind,
        outcome: "success",
      });
      metric("artifacts.publish_bytes", totalBytes, {
        mode: "inline",
        kind: upload.kind,
      });
      return json(published);
    }

    if (request.method === "POST" && action === "upload-plan") {
      const body = (await request.json()) as {
        kind: PreparedArtifactUploadKind;
        localSourcePath: string;
        entryArtifactPath: string;
        files: DirectArtifactUploadFileSpec[];
        options?: RemotePublishOptions;
      };
      const options = body.options ?? {};
      const issueToken =
        dependencies.issueClientUploadToken ?? defaultIssueClientUploadToken;
      const plan = await planDirectArtifactUpload({
        kind: body.kind,
        localSourcePath: body.localSourcePath,
        entryArtifactPath: body.entryArtifactPath,
        files: body.files,
        publisherEmail,
        metadataStore,
        forceNew: options.forceNew,
        updatePublicationUrl: options.updatePublicationUrl,
        pwa: options.pwa,
        password: options.password,
        unlockFor: options.unlockFor,
        keepPasswordFrom: options.keepPasswordFrom,
        issueClientUploadToken: issueToken,
      });
      return json(plan);
    }

    if (request.method === "POST" && action === "publish-uploaded") {
      const body = (await request.json()) as {
        opaqueId: string;
        manifestRef: string;
        kind: PreparedArtifactUploadKind;
        localSourcePath: string;
        entryArtifactPath: string;
        excludedArtifactPaths?: string[];
        files: DirectUploadedArtifactFile[];
        options?: RemotePublishOptions;
      };
      const options = body.options ?? {};
      const totalBytes = (body.files ?? []).reduce(
        (sum, file) => sum + (file.size ?? 0),
        0,
      );
      const published = await publishDirectUploadedArtifact({
        opaqueId: body.opaqueId,
        manifestRef: body.manifestRef,
        kind: body.kind,
        localSourcePath: body.localSourcePath,
        entryArtifactPath: body.entryArtifactPath,
        excludedArtifactPaths: body.excludedArtifactPaths,
        files: body.files,
        publisherEmail,
        publicBaseUrl: options.publicBaseUrl ?? defaultPublicBaseUrl,
        metadataStore,
        contentStore,
        stateStore,
        forceNew: options.forceNew,
        updatePublicationUrl: options.updatePublicationUrl,
        title: options.title,
        pwa: options.pwa,
        password: options.password,
        unlockFor: options.unlockFor,
        keepPasswordFrom: options.keepPasswordFrom,
      });
      metric("artifacts.published", 1, {
        mode: "direct_blob",
        kind: body.kind,
        outcome: "success",
      });
      metric("artifacts.publish_bytes", totalBytes, {
        mode: "direct_blob",
        kind: body.kind,
      });
      return json(published);
    }

    return json({ error: "Not found" }, 404);
  } catch (error) {
    metric("artifacts.api_errors", 1, { action: metricAction });
    return json(
      { error: error instanceof Error ? error.message : String(error) },
      400,
    );
  } finally {
    metric("artifacts.api_duration_ms", performance.now() - startedAt, {
      action: metricAction,
    });
  }
}

async function uploadFromFormData(form: FormData): Promise<{
  upload: PreparedArtifactUpload;
  options: {
    publicBaseUrl?: string;
    forceNew?: boolean;
    updatePublicationUrl?: string;
    title?: string;
    pwa?: boolean;
    password?: string;
    unlockFor?: string;
    keepPasswordFrom?: string;
  };
}> {
  const metadataValue = form.get("metadata");
  if (typeof metadataValue !== "string") {
    throw new Error("metadata is required");
  }
  const metadata = JSON.parse(metadataValue) as {
    kind: PreparedArtifactUpload["kind"];
    localSourcePath: string;
    entryArtifactPath: string;
    excludedArtifactPaths?: string[];
    publicBaseUrl?: string;
    forceNew?: boolean;
    updatePublicationUrl?: string;
    title?: string;
    pwa?: boolean;
    password?: string;
    unlockFor?: string;
    keepPasswordFrom?: string;
  };
  const artifactPaths = form.getAll("artifactPaths").filter(isString);
  const blobs = form.getAll("files").filter(isFile);
  if (artifactPaths.length !== blobs.length) {
    throw new Error("Artifact upload file metadata is incomplete");
  }
  return {
    upload: {
      kind: metadata.kind,
      localSourcePath: metadata.localSourcePath,
      entryArtifactPath: metadata.entryArtifactPath,
      excludedArtifactPaths: metadata.excludedArtifactPaths ?? [],
      files: await Promise.all(
        blobs.map(async (blob, index) => ({
          artifactPath: artifactPaths[index]!,
          body: Buffer.from(await blob.arrayBuffer()),
          contentType: blob.type || "application/octet-stream",
        })),
      ),
    },
    options: {
      publicBaseUrl: metadata.publicBaseUrl,
      forceNew: metadata.forceNew,
      updatePublicationUrl: metadata.updatePublicationUrl,
      title: metadata.title,
      pwa: metadata.pwa,
      password: metadata.password,
      unlockFor: metadata.unlockFor,
      keepPasswordFrom: metadata.keepPasswordFrom,
    },
  };
}

async function nodeRequestToWebRequest(
  request: IncomingMessage,
): Promise<Request> {
  const body = await readRequestBody(request);
  return new Request(nodeRequestUrl(request), {
    method: request.method,
    headers: request.headers as HeadersInit,
    body: body.length > 0 ? new Uint8Array(body) : undefined,
  });
}

function nodeRequestUrl(request: IncomingMessage): string {
  const host = request.headers.host ?? "localhost";
  const protocol = request.headers["x-forwarded-proto"] ?? "https";
  return `${protocol}://${host}${request.url ?? "/"}`;
}

function readRequestBody(request: IncomingMessage): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    request.on("data", (chunk) => chunks.push(Buffer.from(chunk)));
    request.on("end", () => resolve(Buffer.concat(chunks)));
    request.on("error", reject);
  });
}

function bearerToken(request: Request): string | null {
  const header = request.headers.get("authorization");
  const match = header?.match(/^Bearer\s+(.+)$/i);
  return match?.[1] ?? null;
}

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

function isString(value: FormDataEntryValue): value is string {
  return typeof value === "string";
}

function isFile(value: FormDataEntryValue): value is File {
  return typeof value !== "string";
}

const knownMetricActions = new Set([
  "whoami",
  "list",
  "tokens",
  "token-create",
  "token-revoke",
  "remove",
  "password",
  "publish",
  "upload-plan",
  "publish-uploaded",
]);

function normalizeMetricAction(action: string): string {
  return knownMetricActions.has(action) ? action : "other";
}

function defaultIssueClientUploadToken(input: {
  pathname: string;
  size: number;
  contentType: string;
}): Promise<string> {
  return generateClientTokenFromReadWriteToken({
    pathname: input.pathname,
    maximumSizeInBytes: input.size,
    allowedContentTypes: [input.contentType],
    addRandomSuffix: false,
    allowOverwrite: false,
  });
}
