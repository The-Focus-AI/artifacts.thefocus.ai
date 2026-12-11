import { del, put } from "@vercel/blob";

export interface ArtifactContentWrite {
  publicationId: string;
  manifestRef: string;
  artifactPath: string;
  body: BlobContentBody;
  contentType?: string;
}

export type BlobContentBody =
  | string
  | ArrayBuffer
  | ArrayBufferView
  | Blob
  | ReadableStream;

export interface ArtifactContentLocation {
  blobPath: string;
  url: string;
}

export interface ArtifactContentRead {
  body: Buffer;
  contentType: string | null;
}

export interface ArtifactContentStreamReadOptions {
  range?: string | null;
  ifRange?: string | null;
}

export interface ArtifactContentStreamRead {
  status: 200 | 206 | 416;
  body: ReadableStream<Uint8Array> | null;
  contentType: string | null;
  contentLength?: string | null;
  contentRange?: string | null;
  acceptRanges?: string | null;
  etag?: string | null;
}

export interface ArtifactContentStore {
  write(input: ArtifactContentWrite): Promise<ArtifactContentLocation>;
  read(locator: string): Promise<ArtifactContentRead | null>;
  readStream?(
    locator: string,
    options?: ArtifactContentStreamReadOptions,
  ): Promise<ArtifactContentStreamRead | null>;
  delete(locators: string[]): Promise<void>;
}

export interface BlobClient {
  put(
    path: string,
    body: BlobContentBody,
    options: { access: "public"; contentType?: string; addRandomSuffix: false },
  ): Promise<{ url: string }>;
  fetch(url: string, init?: RequestInit): Promise<Response>;
  del(urlOrPath: string | string[]): Promise<void>;
}

export class InMemoryArtifactContentStore implements ArtifactContentStore {
  private readonly entries = new Map<
    string,
    ArtifactContentRead & { url: string }
  >();

  async write(input: ArtifactContentWrite): Promise<ArtifactContentLocation> {
    const blobPath = artifactBlobPath(
      input.publicationId,
      input.manifestRef,
      input.artifactPath,
    );
    const url = `memory://${blobPath}`;
    this.entries.set(blobPath, {
      body: await bodyToBuffer(input.body),
      contentType: input.contentType ?? null,
      url,
    });
    return { blobPath, url };
  }

  async read(locator: string): Promise<ArtifactContentRead | null> {
    const entry = this.entries.get(locator) ?? this.entryByUrl(locator);
    return entry
      ? { body: Buffer.from(entry.body), contentType: entry.contentType }
      : null;
  }

  async readStream(
    locator: string,
    options: ArtifactContentStreamReadOptions = {},
  ): Promise<ArtifactContentStreamRead | null> {
    const entry = this.entries.get(locator) ?? this.entryByUrl(locator);
    if (!entry) return null;
    const total = entry.body.byteLength;
    const rangeHeader = options.range?.trim();
    if (!rangeHeader) {
      return {
        status: 200,
        body: bufferToWebStream(entry.body),
        contentType: entry.contentType,
        contentLength: String(total),
        acceptRanges: "bytes",
      };
    }

    const parsed = parseSingleByteRange(rangeHeader, total);
    if (parsed === "unsatisfiable") {
      return {
        status: 416,
        body: null,
        contentType: entry.contentType,
        contentRange: `bytes */${total}`,
        acceptRanges: "bytes",
      };
    }
    if (!parsed) {
      return {
        status: 200,
        body: bufferToWebStream(entry.body),
        contentType: entry.contentType,
        contentLength: String(total),
        acceptRanges: "bytes",
      };
    }

    const slice = entry.body.subarray(parsed.start, parsed.end + 1);
    return {
      status: 206,
      body: bufferToWebStream(slice),
      contentType: entry.contentType,
      contentLength: String(slice.byteLength),
      contentRange: `bytes ${parsed.start}-${parsed.end}/${total}`,
      acceptRanges: "bytes",
    };
  }

  async delete(locators: string[]): Promise<void> {
    for (const locator of locators) {
      this.entries.delete(locator);
      const entry = this.entryByUrl(locator);
      if (entry) {
        for (const [blobPath, candidate] of this.entries.entries()) {
          if (candidate.url === locator) this.entries.delete(blobPath);
        }
      }
    }
  }

  private entryByUrl(
    locator: string,
  ): (ArtifactContentRead & { url: string }) | undefined {
    return [...this.entries.values()].find((entry) => entry.url === locator);
  }
}

export class VercelBlobArtifactContentStore implements ArtifactContentStore {
  private readonly pathToUrl = new Map<string, string>();

  constructor(private readonly blob: BlobClient = defaultBlobClient) {}

  async write(input: ArtifactContentWrite): Promise<ArtifactContentLocation> {
    const blobPath = artifactBlobPath(
      input.publicationId,
      input.manifestRef,
      input.artifactPath,
    );
    const result = await this.blob.put(blobPath, input.body, {
      access: "public",
      contentType: input.contentType,
      addRandomSuffix: false,
    });
    this.pathToUrl.set(blobPath, result.url);
    return { blobPath, url: result.url };
  }

  async read(locator: string): Promise<ArtifactContentRead | null> {
    const url = this.resolveUrl(locator);
    if (!url) return null;
    const response = await this.blob.fetch(url);
    if (response.status === 404) return null;
    if (!response.ok)
      throw new Error(
        `Unable to read Artifact content ${locator}: ${response.status}`,
      );
    return {
      body: Buffer.from(await response.arrayBuffer()),
      contentType: response.headers.get("content-type"),
    };
  }

  async readStream(
    locator: string,
    options: ArtifactContentStreamReadOptions = {},
  ): Promise<ArtifactContentStreamRead | null> {
    const url = this.resolveUrl(locator);
    if (!url) return null;
    const headers: Record<string, string> = {};
    if (options.range) headers["range"] = options.range;
    if (options.ifRange) headers["if-range"] = options.ifRange;
    const response = await this.blob.fetch(
      url,
      Object.keys(headers).length > 0 ? { headers } : undefined,
    );
    if (response.status === 404) return null;
    if (response.status === 416) {
      return {
        status: 416,
        body: null,
        contentType: response.headers.get("content-type"),
        contentRange: response.headers.get("content-range"),
        acceptRanges: response.headers.get("accept-ranges") ?? "bytes",
      };
    }
    if (!response.ok && response.status !== 206) {
      throw new Error(
        `Unable to read Artifact content ${locator}: ${response.status}`,
      );
    }
    return {
      status: response.status === 206 ? 206 : 200,
      body: response.body,
      contentType: response.headers.get("content-type"),
      contentLength: response.headers.get("content-length"),
      contentRange: response.headers.get("content-range"),
      acceptRanges: response.headers.get("accept-ranges") ?? "bytes",
      etag: response.headers.get("etag"),
    };
  }

  async delete(locators: string[]): Promise<void> {
    if (locators.length === 0) return;
    const resolvedLocators = locators.map(
      (locator) => this.pathToUrl.get(locator) ?? locator,
    );
    await this.blob.del(resolvedLocators);
    for (const locator of locators) {
      this.pathToUrl.delete(locator);
    }
  }

  private resolveUrl(locator: string): string | null {
    const mappedUrl = this.pathToUrl.get(locator);
    if (mappedUrl) return mappedUrl;
    try {
      return new URL(locator).toString();
    } catch {
      return null;
    }
  }
}

export function artifactBlobPath(
  publicationId: string,
  manifestRef: string,
  artifactPath: string,
): string {
  const safeArtifactPath = artifactPath.replace(/^\/+/, "");
  return ["artifacts", publicationId, manifestRef, safeArtifactPath].join("/");
}

const defaultBlobClient: BlobClient = {
  async put(path, body, options) {
    return put(path, body as Parameters<typeof put>[1], options);
  },
  fetch,
  del,
};

async function bodyToBuffer(body: BlobContentBody): Promise<Buffer> {
  if (typeof body === "string") return Buffer.from(body);
  if (body instanceof Blob) return Buffer.from(await body.arrayBuffer());
  if (body instanceof ArrayBuffer) return Buffer.from(body);
  if (ArrayBuffer.isView(body))
    return Buffer.from(body.buffer, body.byteOffset, body.byteLength);

  const chunks: Buffer[] = [];
  const reader = body.getReader();
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    chunks.push(Buffer.from(value));
  }
  return Buffer.concat(chunks);
}

function bufferToWebStream(buffer: Buffer): ReadableStream<Uint8Array> {
  const copy = new Uint8Array(buffer);
  return new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(copy);
      controller.close();
    },
  });
}

function parseSingleByteRange(
  rangeHeader: string,
  totalLength: number,
): { start: number; end: number } | "unsatisfiable" | null {
  const match = rangeHeader.match(/^bytes=(\d*)-(\d*)$/i);
  if (!match) return null;
  const [, rawStart, rawEnd] = match;
  if (!rawStart && !rawEnd) return null;
  if (totalLength === 0) return "unsatisfiable";

  if (!rawStart && rawEnd) {
    const suffixLength = Number.parseInt(rawEnd, 10);
    if (!Number.isFinite(suffixLength) || suffixLength <= 0) {
      return "unsatisfiable";
    }
    const start = Math.max(0, totalLength - suffixLength);
    return { start, end: totalLength - 1 };
  }

  const start = Number.parseInt(rawStart!, 10);
  const end = rawEnd ? Number.parseInt(rawEnd, 10) : totalLength - 1;
  if (
    !Number.isFinite(start) ||
    !Number.isFinite(end) ||
    start < 0 ||
    start >= totalLength ||
    end < start
  ) {
    return "unsatisfiable";
  }
  return { start, end: Math.min(end, totalLength - 1) };
}
