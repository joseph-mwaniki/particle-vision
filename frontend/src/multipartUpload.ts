import type { Job } from "./api";
import {
  listSavedVideoUploads,
  removeSavedVideoUpload,
  saveVideoUpload,
  type SavedVideoUpload,
} from "./uploadPersistence";
export type { SavedVideoUpload } from "./uploadPersistence";

const API_BASE = import.meta.env.VITE_API_BASE || "/api";
const DEFAULT_CONCURRENCY = 4;
const MAX_CONCURRENCY = 8;
const MAX_RETRIES = 3;
const FINGERPRINT_CHUNK_SIZE = 1024 * 1024;
const SUPPORTED_VIDEO = /\.(mp4|mov|m4v|mkv|avi|webm|wmv|ts)$/i;

interface InitiateResponse {
  fileId: string;
  partSize: number;
  totalParts: number;
  objectKey: string;
  uploadId: string;
}

interface RemotePart {
  PartNumber: number;
  ETag: string;
  Size: number;
}

interface PartStatusResponse {
  fileId: string;
  status: "UPLOADING" | "COMPLETE";
  partSize: number;
  totalParts: number;
  parts: RemotePart[];
}

interface UrlResponse {
  urls: Array<{ partNumber: number; url: string; expiresAt: string }>;
}

interface SessionResponse {
  id: string;
  status: string;
  job?: Job | null;
}

export interface VideoUploadProgress {
  loaded: number;
  total: number;
  percent: number;
}

export interface VideoPartProgress {
  partNumber: number;
  totalParts: number;
  loaded: number;
  total: number;
  state: "pending" | "uploading" | "retrying" | "uploaded";
}

export interface VideoUploadOptions {
  concurrency?: number;
  onProgress?: (progress: VideoUploadProgress) => void;
  onPartProgress?: (progress: VideoPartProgress) => void;
  onStage?: (stage: string) => void;
}

export interface VideoUploadHandle {
  promise: Promise<Job>;
  pause(): void;
  resume(): void;
  cancel(): void;
}

class UploadPausedError extends Error {}
class UploadCancelledError extends Error {}

async function requestJson<T>(path: string, init?: RequestInit): Promise<T> {
  const response = await fetch(`${API_BASE}${path}`, init);
  if (!response.ok) {
    const message = await response.text();
    throw new Error(message || `Upload request failed: ${response.status}`);
  }
  return response.json() as Promise<T>;
}

function jsonRequest(method: string, body?: unknown): RequestInit {
  return {
    method,
    headers: { "Content-Type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  };
}

async function fingerprintFile(file: File, onProgress?: (percent: number) => void): Promise<string> {
  if (!globalThis.crypto?.subtle) throw new Error("Secure browser cryptography is required to resume uploads");
  const blockCount = Math.ceil(file.size / FINGERPRINT_CHUNK_SIZE);
  const blockDigests = new Uint8Array(blockCount * 32);
  for (let index = 0; index < blockCount; index += 1) {
    const start = index * FINGERPRINT_CHUNK_SIZE;
    const data = await file.slice(start, Math.min(start + FINGERPRINT_CHUNK_SIZE, file.size)).arrayBuffer();
    blockDigests.set(
      new Uint8Array(await crypto.subtle.digest("SHA-256", data)),
      index * 32,
    );
    if (index % 64 === 0) onProgress?.(Math.floor(((index + 1) / blockCount) * 100));
  }
  const metadata = new TextEncoder().encode(
    `${file.name}\0${file.size}\0${file.type}\0${file.lastModified}\0`,
  );
  const fingerprintInput = new Uint8Array(metadata.length + blockDigests.length);
  fingerprintInput.set(metadata, 0);
  fingerprintInput.set(blockDigests, metadata.length);
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", fingerprintInput));
  return Array.from(digest, (byte) => byte.toString(16).padStart(2, "0")).join("");
}

function partSize(file: Pick<File, "size">, chunkSize: number, partNumber: number): number {
  return Math.min(chunkSize, file.size - (partNumber - 1) * chunkSize);
}

function clampConcurrency(concurrency: number | undefined): number {
  const requested = concurrency ?? DEFAULT_CONCURRENCY;
  if (!Number.isInteger(requested) || requested < 1 || requested > MAX_CONCURRENCY) {
    throw new Error(`Upload concurrency must be between 1 and ${MAX_CONCURRENCY}`);
  }
  return requested;
}

class MultipartVideoUpload {
  private paused = false;
  private cancelled = false;
  private record: SavedVideoUpload | null = null;
  private activeRequests = new Set<XMLHttpRequest>();
  private waiters: Array<() => void> = [];
  private partLoaded = new Map<number, number>();
  private completeParts = new Map<number, RemotePart>();
  private readonly concurrency: number;

  constructor(private readonly options: VideoUploadOptions) {
    this.concurrency = clampConcurrency(options.concurrency);
  }

  pause(): void {
    if (this.cancelled) return;
    this.paused = true;
    for (const request of this.activeRequests) request.abort();
    this.options.onStage?.("Upload paused");
  }

  resume(): void {
    if (this.cancelled) return;
    this.paused = false;
    this.wakeWaiters();
    this.options.onStage?.("Resuming upload...");
  }

  cancel(): void {
    if (this.cancelled) return;
    this.cancelled = true;
    this.paused = false;
    for (const request of this.activeRequests) request.abort();
    this.wakeWaiters();
  }

  async startNew(file: File): Promise<Job> {
    let sessionId: string | null = null;
    try {
      this.validateVideo(file);
      this.options.onStage?.("Checking video file...");
      const fingerprint = await fingerprintFile(file, (percent) => {
        this.options.onStage?.(`Fingerprinting video (${percent}%)...`);
      });
      await this.waitUntilRunnable();
      const session = await requestJson<{ id: string }>("/upload-session", jsonRequest("POST", {
        originalFileName: file.name,
      }));
      sessionId = session.id;
      const initialized = await requestJson<InitiateResponse>(
        `/upload-session/${encodeURIComponent(session.id)}/file`,
        jsonRequest("POST", {
          originalName: file.name,
          size: file.size,
          contentType: file.type || "application/octet-stream",
          fingerprint,
        }),
      );

      this.record = {
        sessionId: session.id,
        fileId: initialized.fileId,
        objectKey: initialized.objectKey,
        uploadId: initialized.uploadId,
        originalName: file.name,
        size: file.size,
        contentType: file.type || "application/octet-stream",
        lastModified: file.lastModified,
        fingerprint,
        partSize: initialized.partSize,
        totalParts: initialized.totalParts,
        parts: {},
        status: "UPLOADING",
        updatedAt: Date.now(),
      };
      await saveVideoUpload(this.record);
      return await this.upload(file);
    } catch (error) {
      if (this.cancelled && sessionId) {
        await this.abortSession(sessionId);
        throw new UploadCancelledError("Upload cancelled");
      }
      throw error;
    }
  }

  async resumeExisting(file: File, saved: SavedVideoUpload): Promise<Job> {
    this.record = saved;
    try {
      this.validateVideo(file);
      this.options.onStage?.("Verifying selected video...");
      const fingerprint = await fingerprintFile(file, (percent) => {
        this.options.onStage?.(`Verifying video (${percent}%)...`);
      });
      if (
        file.name !== saved.originalName ||
        file.size !== saved.size ||
        (file.type || "application/octet-stream") !== saved.contentType ||
        file.lastModified !== saved.lastModified ||
        fingerprint !== saved.fingerprint
      ) {
        throw new Error("The selected video does not match the original upload");
      }
      return await this.upload(file);
    } catch (error) {
      if (this.cancelled) {
        await this.abortSession(saved.sessionId);
        throw new UploadCancelledError("Upload cancelled");
      }
      throw error;
    }
  }

  private validateVideo(file: File): void {
    if (!SUPPORTED_VIDEO.test(file.name)) throw new Error(`${file.name} is not a supported video file`);
    if (!Number.isSafeInteger(file.size) || file.size <= 0) throw new Error("The selected video file is empty or too large");
  }

  private async upload(file: File): Promise<Job> {
    const record = this.requireRecord();
    const session = await requestJson<SessionResponse>(`/upload-session/${encodeURIComponent(record.sessionId)}`);
    if (session.job) {
      await removeSavedVideoUpload(record.sessionId);
      return session.job;
    }

    const status = await this.getRemoteStatus();
    this.updateCompletedParts(status.parts);
    if (status.status === "COMPLETE") {
      record.status = "COMPLETE";
      await this.saveRecord();
      return this.finishSession();
    }
    record.status = "UPLOADING";
    await this.saveRecord();
    this.emitProgress();

    const missingParts: number[] = [];
    for (let partNumber = 1; partNumber <= record.totalParts; partNumber += 1) {
      if (this.completeParts.has(partNumber)) continue;
      missingParts.push(partNumber);
      this.options.onPartProgress?.({
        partNumber,
        totalParts: record.totalParts,
        loaded: 0,
        total: partSize({ size: record.size }, record.partSize, partNumber),
        state: "pending",
      });
    }

    let cursor = 0;
    let firstError: unknown;
    const workers = Array.from({ length: Math.min(this.concurrency, missingParts.length) }, async () => {
      while (!firstError && cursor < missingParts.length) {
        const partNumber = missingParts[cursor++];
        try {
          await this.uploadPart(file, partNumber);
        } catch (error) {
          firstError = error;
        }
      }
    });
    await Promise.all(workers);
    if (firstError) throw firstError;
    await this.waitUntilRunnable();

    const finalStatus = await this.getRemoteStatus();
    this.updateCompletedParts(finalStatus.parts);
    if (this.completeParts.size !== record.totalParts) {
      throw new Error("R2 has not accepted every video part; the upload can be resumed");
    }
    await this.saveRecord();
    this.options.onStage?.("Finalizing multipart upload...");
    await requestJson(
      `/upload-session/${encodeURIComponent(record.sessionId)}/file/${encodeURIComponent(record.fileId)}/complete`,
      jsonRequest("POST", {
        parts: Array.from(this.completeParts.values())
          .sort((a, b) => a.PartNumber - b.PartNumber)
          .map(({ PartNumber, ETag }) => ({ PartNumber, ETag })),
      }),
    );
    record.status = "COMPLETE";
    await this.saveRecord();
    return this.finishSession();
  }

  private async uploadPart(file: File, partNumber: number): Promise<void> {
    const record = this.requireRecord();
    const body = file.slice((partNumber - 1) * record.partSize, partNumber * record.partSize);
    const size = body.size;
    let failures = 0;

    while (true) {
      await this.waitUntilRunnable();
      this.options.onPartProgress?.({
        partNumber,
        totalParts: record.totalParts,
        loaded: 0,
        total: size,
        state: failures ? "retrying" : "pending",
      });
      try {
        const signed = await requestJson<UrlResponse>(
          `/upload-session/${encodeURIComponent(record.sessionId)}/file/${encodeURIComponent(record.fileId)}/parts`,
          jsonRequest("POST", { partNumbers: [partNumber] }),
        );
        const url = signed.urls.find((entry) => entry.partNumber === partNumber)?.url;
        if (!url) throw new Error(`No presigned URL was returned for part ${partNumber}`);
        await this.waitUntilRunnable();
        await this.uploadBlob(url, body, partNumber, size);
        const status = await this.getRemoteStatus();
        const accepted = status.parts.find((part) => part.PartNumber === partNumber && part.Size === size);
        if (!accepted) throw new Error(`R2 did not confirm uploaded part ${partNumber}`);
        this.completeParts.set(partNumber, accepted);
        this.partLoaded.set(partNumber, size);
        await this.saveRecord();
        this.options.onPartProgress?.({
          partNumber,
          totalParts: record.totalParts,
          loaded: size,
          total: size,
          state: "uploaded",
        });
        this.emitProgress();
        return;
      } catch (error) {
        if (this.cancelled) throw new UploadCancelledError("Upload cancelled");
        if (this.paused || error instanceof UploadPausedError) {
          await this.waitUntilRunnable();
          let pausedStatus: PartStatusResponse | null = null;
          try {
            pausedStatus = await this.getRemoteStatus();
          } catch {
            if (this.cancelled) throw new UploadCancelledError("Upload cancelled");
          }
          const accepted = pausedStatus?.parts.find((part) => part.PartNumber === partNumber && part.Size === size);
          if (accepted) {
            await this.persistAcceptedPart(accepted, size);
            return;
          }
          continue;
        }

        let remoteStatus: PartStatusResponse | null = null;
        try {
          remoteStatus = await this.getRemoteStatus();
        } catch {
          // The next attempt will request a fresh URL; R2 status remains authoritative.
        }
        const accepted = remoteStatus?.parts.find((part) => part.PartNumber === partNumber && part.Size === size);
        if (accepted) {
          await this.persistAcceptedPart(accepted, size);
          return;
        }

        if (failures >= MAX_RETRIES) {
          throw error instanceof Error ? error : new Error(`Upload part ${partNumber} failed`);
        }
        failures += 1;
        this.partLoaded.set(partNumber, 0);
        this.options.onPartProgress?.({
          partNumber,
          totalParts: record.totalParts,
          loaded: 0,
          total: size,
          state: "retrying",
        });
        this.options.onStage?.(`Retrying part ${partNumber} (${failures}/${MAX_RETRIES})...`);
        await new Promise((resolve) => setTimeout(resolve, 500 * 2 ** (failures - 1)));
      }
    }
  }

  private uploadBlob(url: string, blob: Blob, partNumber: number, total: number): Promise<void> {
    return new Promise((resolve, reject) => {
      const xhr = new XMLHttpRequest();
      this.activeRequests.add(xhr);
      xhr.open("PUT", url);
      xhr.timeout = 10 * 60 * 1000;
      xhr.onload = () => {
        this.activeRequests.delete(xhr);
        if (xhr.status < 200 || xhr.status >= 300) {
          reject(new Error(`Object storage part upload failed: ${xhr.status}`));
          return;
        }
        if (!xhr.getResponseHeader("ETag")) {
          reject(new Error("Object storage did not expose the ETag header. Check the bucket CORS configuration."));
          return;
        }
        resolve();
      };
      xhr.onerror = () => {
        this.activeRequests.delete(xhr);
        reject(new Error("Network error during object storage upload"));
      };
      xhr.ontimeout = () => {
        this.activeRequests.delete(xhr);
        reject(new Error("Timed out while uploading to object storage"));
      };
      xhr.onabort = () => {
        this.activeRequests.delete(xhr);
        reject(this.cancelled ? new UploadCancelledError("Upload cancelled") : new UploadPausedError("Upload paused"));
      };
      xhr.upload.onprogress = (event) => {
        if (!event.lengthComputable) return;
        this.partLoaded.set(partNumber, event.loaded);
        this.options.onPartProgress?.({
          partNumber,
          totalParts: this.requireRecord().totalParts,
          loaded: event.loaded,
          total,
          state: "uploading",
        });
        this.emitProgress();
      };
      xhr.send(blob);
    });
  }

  private async getRemoteStatus(): Promise<PartStatusResponse> {
    const record = this.requireRecord();
    return requestJson<PartStatusResponse>(
      `/upload-session/${encodeURIComponent(record.sessionId)}/file/${encodeURIComponent(record.fileId)}/status`,
    );
  }

  private async persistAcceptedPart(part: RemotePart, size: number): Promise<void> {
    const record = this.requireRecord();
    this.completeParts.set(part.PartNumber, part);
    this.partLoaded.set(part.PartNumber, size);
    await this.saveRecord();
    this.options.onPartProgress?.({
      partNumber: part.PartNumber,
      totalParts: record.totalParts,
      loaded: size,
      total: size,
      state: "uploaded",
    });
    this.emitProgress();
  }

  private updateCompletedParts(parts: RemotePart[]): void {
    const record = this.requireRecord();
    this.completeParts.clear();
    this.partLoaded.clear();
    record.parts = {};
    for (const part of parts) {
      if (part.PartNumber < 1 || part.PartNumber > record.totalParts) continue;
      const size = partSize({ size: record.size }, record.partSize, part.PartNumber);
      if (part.Size !== undefined && part.Size !== size) continue;
      this.completeParts.set(part.PartNumber, part);
      this.partLoaded.set(part.PartNumber, size);
      record.parts[String(part.PartNumber)] = { ETag: part.ETag, size };
      this.options.onPartProgress?.({
        partNumber: part.PartNumber,
        totalParts: record.totalParts,
        loaded: size,
        total: size,
        state: "uploaded",
      });
    }
  }

  private emitProgress(): void {
    const record = this.requireRecord();
    const total = record.size;
    let loaded = 0;
    for (let partNumber = 1; partNumber <= record.totalParts; partNumber += 1) {
      loaded += Math.min(
        partSize({ size: record.size }, record.partSize, partNumber),
        this.partLoaded.get(partNumber) || 0,
      );
    }
    this.options.onProgress?.({ loaded, total, percent: total ? (loaded / total) * 100 : 0 });
  }

  private async finishSession(): Promise<Job> {
    const record = this.requireRecord();
    await this.waitUntilRunnable();
    this.options.onStage?.("Creating processing job...");
    await requestJson(
      `/upload-session/${encodeURIComponent(record.sessionId)}/complete`,
      jsonRequest("POST"),
    );
    for (;;) {
      const session = await requestJson<SessionResponse>(`/upload-session/${encodeURIComponent(record.sessionId)}`);
      if (session.job) {
        await removeSavedVideoUpload(record.sessionId);
        this.options.onStage?.("Upload complete. Ready to start training.");
        return session.job;
      }
      if (session.status !== "ASSEMBLED") {
        throw new Error(`Upload session cannot create a job while it is ${session.status}`);
      }
      await new Promise((resolve) => setTimeout(resolve, 1500));
    }
  }

  private async saveRecord(): Promise<void> {
    const record = this.requireRecord();
    record.updatedAt = Date.now();
    await saveVideoUpload(record);
  }

  private async abortSession(sessionId: string): Promise<void> {
    await requestJson(`/upload-session/${encodeURIComponent(sessionId)}/abort`, jsonRequest("POST"));
    await removeSavedVideoUpload(sessionId);
  }

  private async waitUntilRunnable(): Promise<void> {
    while (this.paused && !this.cancelled) {
      await new Promise<void>((resolve) => this.waiters.push(resolve));
    }
    if (this.cancelled) throw new UploadCancelledError("Upload cancelled");
  }

  private wakeWaiters(): void {
    const waiting = this.waiters;
    this.waiters = [];
    waiting.forEach((resolve) => resolve());
  }

  private requireRecord(): SavedVideoUpload {
    if (!this.record) throw new Error("Upload session has not been initialized");
    return this.record;
  }
}

export function createVideoUpload(file: File, options: VideoUploadOptions = {}): VideoUploadHandle {
  const upload = new MultipartVideoUpload(options);
  return {
    promise: upload.startNew(file),
    pause: () => upload.pause(),
    resume: () => upload.resume(),
    cancel: () => upload.cancel(),
  };
}

export function resumeVideoUpload(
  file: File,
  saved: SavedVideoUpload,
  options: VideoUploadOptions = {},
): VideoUploadHandle {
  const upload = new MultipartVideoUpload(options);
  return {
    promise: upload.resumeExisting(file, saved),
    pause: () => upload.pause(),
    resume: () => upload.resume(),
    cancel: () => upload.cancel(),
  };
}

export async function getSavedVideoUploads(): Promise<SavedVideoUpload[]> {
  return listSavedVideoUploads();
}

export async function cancelSavedVideoUpload(sessionId: string): Promise<void> {
  await requestJson(`/upload-session/${encodeURIComponent(sessionId)}/abort`, jsonRequest("POST"));
  await removeSavedVideoUpload(sessionId);
}
