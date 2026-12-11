import { basename } from "node:path";

import { put as clientBlobPut } from "@vercel/blob/client";

import type {
  PublishLivingDocResult,
  PullLivingDocResult,
  RemoveLivingDocResult,
  RespondLivingDocResult,
  RespondReplyInput,
  RespondSuggestionInput,
} from "./living-doc.js";
import {
  defaultPublicBaseUrl,
  prepareArtifactUpload,
  type DirectArtifactUploadPlan,
  type PreparedArtifactUpload,
  type PublishArtifactDecision,
  type PublishArtifactResult,
  type RemovePublicationResult,
  type SetPublicationPasswordResult,
} from "./publication.js";
import type { LivingDoc } from "./storage/living-doc-metadata.js";
import type { PublicationMetadata } from "./storage/publication-metadata.js";

export interface ArtifactApiClient {
  whoami(token: string): Promise<string>;
  list(token: string): Promise<PublicationMetadata[]>;
  remove(
    token: string,
    publicationUrl: string,
  ): Promise<RemovePublicationResult>;
  setPassword(
    token: string,
    publicationUrl: string,
    change: { password?: string | null; unlockFor?: string },
  ): Promise<SetPublicationPasswordResult>;
  publish(
    token: string,
    sourcePath: string,
    options?: RemotePublishOptions,
  ): Promise<PublishArtifactResult & { excludedArtifactPaths?: string[] }>;
}

export interface RemotePublishOptions {
  publicBaseUrl?: string;
  entryPage?: string;
  forceNew?: boolean;
  updatePublicationUrl?: string;
  title?: string;
  pwa?: boolean;
  password?: string;
  unlockFor?: string;
  keepPasswordFrom?: string;
}

export const defaultDirectBlobUploadThresholdBytes = 3_500_000;
const directBlobMultipartThresholdBytes = 5 * 1024 * 1024;
const directBlobUploadConcurrency = 4;

export type DirectBlobPutFn = (
  pathname: string,
  body: Buffer | Blob,
  options: {
    access: "public";
    contentType?: string;
    token: string;
    multipart?: boolean;
  },
) => Promise<{ url: string }>;

export interface HttpArtifactApiClientOptions {
  directUploadThresholdBytes?: number;
  blobPut?: DirectBlobPutFn;
}

export class HttpArtifactApiClient implements ArtifactApiClient {
  private readonly directUploadThresholdBytes: number;
  private readonly blobPut: DirectBlobPutFn;

  constructor(
    private readonly publicBaseUrl: string = defaultPublicBaseUrl,
    private readonly fetchImpl: typeof fetch = fetch,
    clientOptions: HttpArtifactApiClientOptions = {},
  ) {
    this.directUploadThresholdBytes =
      clientOptions.directUploadThresholdBytes ??
      defaultDirectBlobUploadThresholdBytes;
    this.blobPut =
      clientOptions.blobPut ??
      ((pathname, body, options) => clientBlobPut(pathname, body, options));
  }

  async whoami(token: string): Promise<string> {
    const response = await this.request("/api/artifacts?action=whoami", token);
    const body = (await response.json()) as { publisherEmail: string };
    return body.publisherEmail;
  }

  async list(token: string): Promise<PublicationMetadata[]> {
    const response = await this.request("/api/artifacts?action=list", token);
    const body = (await response.json()) as {
      publications: SerializedPublication[];
    };
    return body.publications.map(deserializePublication);
  }

  async remove(
    token: string,
    publicationUrl: string,
  ): Promise<RemovePublicationResult> {
    const response = await this.request("/api/artifacts?action=remove", token, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ publicationUrl }),
    });
    return (await response.json()) as RemovePublicationResult;
  }

  async setPassword(
    token: string,
    publicationUrl: string,
    change: { password?: string | null; unlockFor?: string },
  ): Promise<SetPublicationPasswordResult> {
    const response = await this.request(
      "/api/artifacts?action=password",
      token,
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ publicationUrl, ...change }),
      },
    );
    return (await response.json()) as SetPublicationPasswordResult;
  }

  async publish(
    token: string,
    sourcePath: string,
    options: RemotePublishOptions = {},
  ): Promise<PublishArtifactResult & { excludedArtifactPaths?: string[] }> {
    const prepared = await prepareArtifactUpload(sourcePath, {
      entryPage: options.entryPage,
    });
    const totalBytes = prepared.files.reduce(
      (sum, file) => sum + file.body.byteLength,
      0,
    );
    if (totalBytes > this.directUploadThresholdBytes) {
      return this.publishViaDirectBlobUpload(token, prepared, options);
    }
    const form = artifactUploadForm(prepared, options);
    const response = await this.request(
      "/api/artifacts?action=publish",
      token,
      {
        method: "POST",
        body: form,
      },
    );
    const body = (await response.json()) as SerializedPublishResult;
    return {
      ...body,
      revisionWindowExpiresAt: new Date(body.revisionWindowExpiresAt),
    };
  }

  private async publishViaDirectBlobUpload(
    token: string,
    prepared: PreparedArtifactUpload,
    options: RemotePublishOptions,
  ): Promise<PublishArtifactResult & { excludedArtifactPaths?: string[] }> {
    const planResponse = await this.request(
      "/api/artifacts?action=upload-plan",
      token,
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          kind: prepared.kind,
          localSourcePath: prepared.localSourcePath,
          entryArtifactPath: prepared.entryArtifactPath,
          files: prepared.files.map((file) => ({
            artifactPath: file.artifactPath,
            size: file.body.byteLength,
            contentType: file.contentType,
          })),
          options,
        }),
      },
    );
    const plan = (await planResponse.json()) as DirectArtifactUploadPlan;

    const fileByPath = new Map(
      prepared.files.map((file) => [file.artifactPath, file]),
    );
    const uploadedFiles = await mapWithConcurrency(
      plan.uploads,
      directBlobUploadConcurrency,
      async (planned) => {
        const sourceFile = fileByPath.get(planned.artifactPath);
        if (!sourceFile) {
          throw new Error(
            `Upload plan referenced unknown Artifact Path: ${planned.artifactPath}`,
          );
        }
        const uploaded = await this.blobPut(planned.pathname, sourceFile.body, {
          access: "public",
          contentType: planned.contentType,
          token: planned.clientToken,
          multipart:
            sourceFile.body.byteLength > directBlobMultipartThresholdBytes,
        });
        return {
          artifactPath: planned.artifactPath,
          locator: uploaded.url,
          size: sourceFile.body.byteLength,
          contentType: planned.contentType,
        };
      },
    );

    const commitResponse = await this.request(
      "/api/artifacts?action=publish-uploaded",
      token,
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          opaqueId: plan.opaqueId,
          manifestRef: plan.manifestRef,
          kind: prepared.kind,
          localSourcePath: prepared.localSourcePath,
          entryArtifactPath: prepared.entryArtifactPath,
          excludedArtifactPaths: prepared.excludedArtifactPaths,
          files: uploadedFiles,
          options,
        }),
      },
    );
    const body = (await commitResponse.json()) as SerializedPublishResult;
    return {
      ...body,
      revisionWindowExpiresAt: new Date(body.revisionWindowExpiresAt),
    };
  }

  private async request(
    path: string,
    token: string,
    init: RequestInit = {},
  ): Promise<Response> {
    const response = await this.fetchImpl(new URL(path, this.publicBaseUrl), {
      ...init,
      headers: {
        ...(init.headers ?? {}),
        authorization: `Bearer ${token}`,
      },
    });
    if (!response.ok) {
      const text = await response.text();
      throw new Error(
        text || `Artifacts API request failed: ${response.status}`,
      );
    }
    return response;
  }
}

export interface PublisherTokenSummary {
  tokenId: string;
  kind: "cli" | "mcp";
  label: string | null;
  createdAt: string;
  lastUsedAt: string | null;
  revokedAt: string | null;
}

/**
 * Token administration, kept separate from `ArtifactApiClient` because it is
 * about the credential rather than about Publications.
 */
export interface PublisherTokenApiClient {
  listTokens(token: string): Promise<PublisherTokenSummary[]>;
  createToken(
    token: string,
    options: { kind: "cli" | "mcp"; label?: string },
  ): Promise<{
    token: string;
    tokenId: string;
    kind: "cli" | "mcp";
    label: string | null;
  }>;
  revokeToken(
    token: string,
    tokenId: string,
  ): Promise<{ tokenId: string; status: string }>;
}

export class HttpPublisherTokenApiClient implements PublisherTokenApiClient {
  constructor(
    private readonly publicBaseUrl: string = defaultPublicBaseUrl,
    private readonly fetchImpl: typeof fetch = fetch,
  ) {}

  async listTokens(token: string): Promise<PublisherTokenSummary[]> {
    const response = await this.request("/api/artifacts?action=tokens", token);
    const body = (await response.json()) as { tokens: PublisherTokenSummary[] };
    return body.tokens;
  }

  async createToken(
    token: string,
    options: { kind: "cli" | "mcp"; label?: string },
  ) {
    const response = await this.request(
      "/api/artifacts?action=token-create",
      token,
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(options),
      },
    );
    return (await response.json()) as {
      token: string;
      tokenId: string;
      kind: "cli" | "mcp";
      label: string | null;
    };
  }

  async revokeToken(token: string, tokenId: string) {
    const response = await this.request(
      "/api/artifacts?action=token-revoke",
      token,
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ tokenId }),
      },
    );
    return (await response.json()) as { tokenId: string; status: string };
  }

  private async request(
    path: string,
    token: string,
    init: RequestInit = {},
  ): Promise<Response> {
    const response = await this.fetchImpl(new URL(path, this.publicBaseUrl), {
      ...init,
      headers: { ...(init.headers ?? {}), authorization: `Bearer ${token}` },
    });
    if (!response.ok) {
      const text = await response.text();
      throw new Error(text || `Token API request failed: ${response.status}`);
    }
    return response;
  }
}

export interface PublishDocAssetWire {
  relativeRef: string;
  assetPath: string;
  contentType?: string;
  data: string;
}

export interface LivingDocApiClient {
  publishDoc(
    token: string,
    markdown: string,
    options?: { title?: string; assets?: PublishDocAssetWire[] },
  ): Promise<PublishLivingDocResult>;
  pullDoc(token: string, opaqueId: string): Promise<PullLivingDocResult>;
  respondDoc(
    token: string,
    opaqueId: string,
    body: {
      suggestions?: RespondSuggestionInput[];
      replies?: RespondReplyInput[];
    },
  ): Promise<RespondLivingDocResult>;
  listDocs(token: string): Promise<LivingDoc[]>;
  removeDoc(token: string, opaqueId: string): Promise<RemoveLivingDocResult>;
}

export class HttpLivingDocApiClient implements LivingDocApiClient {
  constructor(
    private readonly publicBaseUrl: string = defaultPublicBaseUrl,
    private readonly fetchImpl: typeof fetch = fetch,
  ) {}

  async publishDoc(
    token: string,
    markdown: string,
    options: { title?: string; assets?: PublishDocAssetWire[] } = {},
  ): Promise<PublishLivingDocResult> {
    const response = await this.request("/api/doc?action=publish", token, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        markdown,
        title: options.title,
        assets: options.assets,
      }),
    });
    return (await response.json()) as PublishLivingDocResult;
  }

  async pullDoc(token: string, opaqueId: string): Promise<PullLivingDocResult> {
    const response = await this.request("/api/doc?action=pull", token, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ opaqueId }),
    });
    return (await response.json()) as PullLivingDocResult;
  }

  async respondDoc(
    token: string,
    opaqueId: string,
    body: {
      suggestions?: RespondSuggestionInput[];
      replies?: RespondReplyInput[];
    },
  ): Promise<RespondLivingDocResult> {
    const response = await this.request("/api/doc?action=respond", token, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ opaqueId, ...body }),
    });
    return (await response.json()) as RespondLivingDocResult;
  }

  async listDocs(token: string): Promise<LivingDoc[]> {
    const response = await this.request("/api/doc?action=list", token);
    const body = (await response.json()) as { livingDocs: LivingDoc[] };
    return body.livingDocs;
  }

  async removeDoc(
    token: string,
    opaqueId: string,
  ): Promise<RemoveLivingDocResult> {
    const response = await this.request("/api/doc?action=remove", token, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ opaqueId }),
    });
    return (await response.json()) as RemoveLivingDocResult;
  }

  private async request(
    path: string,
    token: string,
    init: RequestInit = {},
  ): Promise<Response> {
    const response = await this.fetchImpl(new URL(path, this.publicBaseUrl), {
      ...init,
      headers: {
        ...(init.headers ?? {}),
        authorization: `Bearer ${token}`,
      },
    });
    if (!response.ok) {
      const text = await response.text();
      throw new Error(
        text || `Living Doc API request failed: ${response.status}`,
      );
    }
    return response;
  }
}

export function artifactUploadForm(
  upload: PreparedArtifactUpload,
  options: RemotePublishOptions = {},
): FormData {
  const form = new FormData();
  form.set(
    "metadata",
    JSON.stringify({
      kind: upload.kind,
      localSourcePath: upload.localSourcePath,
      entryArtifactPath: upload.entryArtifactPath,
      excludedArtifactPaths: upload.excludedArtifactPaths,
      publicBaseUrl: options.publicBaseUrl,
      forceNew: options.forceNew ?? false,
      updatePublicationUrl: options.updatePublicationUrl,
      title: options.title,
      pwa: options.pwa ?? false,
      password: options.password,
      unlockFor: options.unlockFor,
      keepPasswordFrom: options.keepPasswordFrom,
    }),
  );
  for (const file of upload.files) {
    form.append(
      "files",
      new Blob([new Uint8Array(file.body)], { type: file.contentType }),
      file.artifactPath || basename(upload.localSourcePath),
    );
    form.append("artifactPaths", file.artifactPath);
  }
  return form;
}

interface SerializedPublication extends Omit<
  PublicationMetadata,
  | "createdAt"
  | "updatedAt"
  | "removedAt"
  | "revisionWindowExpiresAt"
  | "passwordHash"
> {
  hasPassword?: boolean;
  createdAt: string;
  updatedAt: string;
  removedAt: string | null;
  revisionWindowExpiresAt: string | null;
}

interface SerializedPublishResult extends Omit<
  PublishArtifactResult,
  "revisionWindowExpiresAt" | "decision"
> {
  revisionWindowExpiresAt: string;
  decision: PublishArtifactDecision;
  excludedArtifactPaths?: string[];
}

function deserializePublication(
  publication: SerializedPublication,
): PublicationMetadata {
  return {
    ...publication,
    createdAt: new Date(publication.createdAt),
    updatedAt: new Date(publication.updatedAt),
    removedAt: publication.removedAt ? new Date(publication.removedAt) : null,
    revisionWindowExpiresAt: publication.revisionWindowExpiresAt
      ? new Date(publication.revisionWindowExpiresAt)
      : null,
    pwa: publication.pwa ?? false,
    // The API never sends the hash.
    passwordHash: null,
    unlockTtlMs: publication.unlockTtlMs ?? null,
  };
}

async function mapWithConcurrency<T, R>(
  items: T[],
  concurrency: number,
  worker: (item: T) => Promise<R>,
): Promise<R[]> {
  const results = new Array<R>(items.length);
  let nextIndex = 0;
  const runners = Array.from(
    { length: Math.min(concurrency, items.length) },
    async () => {
      while (true) {
        const current = nextIndex;
        nextIndex += 1;
        if (current >= items.length) break;
        results[current] = await worker(items[current]!);
      }
    },
  );
  await Promise.all(runners);
  return results;
}
