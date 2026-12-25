import { listSavedVideoUploads, removeSavedVideoUpload, saveVideoUpload, } from "./uploadPersistence";
const API_BASE = import.meta.env.VITE_API_BASE || "/api";
const DEFAULT_CONCURRENCY = 4;
const MAX_CONCURRENCY = 8;
const MAX_RETRIES = 3;
const FINGERPRINT_CHUNK_SIZE = 1024 * 1024;
const SUPPORTED_VIDEO = /\.(mp4|mov|m4v|mkv|avi|webm|wmv|ts)$/i;
class UploadPausedError extends Error {
}
class UploadCancelledError extends Error {
}
async function requestJson(path, init) {
    const response = await fetch(`${API_BASE}${path}`, init);
    if (!response.ok) {
        const message = await response.text();
        throw new Error(message || `Upload request failed: ${response.status}`);
    }
    return response.json();
}
function jsonRequest(method, body) {
    return {
        method,
        headers: { "Content-Type": "application/json" },
        body: body === undefined ? undefined : JSON.stringify(body),
    };
}
async function fingerprintFile(file, onProgress) {
    if (!globalThis.crypto?.subtle)
        throw new Error("Secure browser cryptography is required to resume uploads");
    const blockCount = Math.ceil(file.size / FINGERPRINT_CHUNK_SIZE);
    const blockDigests = new Uint8Array(blockCount * 32);
    for (let index = 0; index < blockCount; index += 1) {
        const start = index * FINGERPRINT_CHUNK_SIZE;
        const data = await file.slice(start, Math.min(start + FINGERPRINT_CHUNK_SIZE, file.size)).arrayBuffer();
        blockDigests.set(new Uint8Array(await crypto.subtle.digest("SHA-256", data)), index * 32);
        if (index % 64 === 0)
            onProgress?.(Math.floor(((index + 1) / blockCount) * 100));
    }
    const metadata = new TextEncoder().encode(`${file.name}\0${file.size}\0${file.type}\0${file.lastModified}\0`);
    const fingerprintInput = new Uint8Array(metadata.length + blockDigests.length);
    fingerprintInput.set(metadata, 0);
    fingerprintInput.set(blockDigests, metadata.length);
    const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", fingerprintInput));
    return Array.from(digest, (byte) => byte.toString(16).padStart(2, "0")).join("");
}
function partSize(file, chunkSize, partNumber) {
    return Math.min(chunkSize, file.size - (partNumber - 1) * chunkSize);
}
function clampConcurrency(concurrency) {
    const requested = concurrency ?? DEFAULT_CONCURRENCY;
    if (!Number.isInteger(requested) || requested < 1 || requested > MAX_CONCURRENCY) {
        throw new Error(`Upload concurrency must be between 1 and ${MAX_CONCURRENCY}`);
    }
    return requested;
}
class MultipartVideoUpload {
    options;
    paused = false;
    cancelled = false;
    record = null;
    activeRequests = new Set();
    waiters = [];
    partLoaded = new Map();
    completeParts = new Map();
    concurrency;
    constructor(options) {
        this.options = options;
        this.concurrency = clampConcurrency(options.concurrency);
    }
    pause() {
        if (this.cancelled)
            return;
        this.paused = true;
        for (const request of this.activeRequests)
            request.abort();
        this.options.onStage?.("Upload paused");
    }
    resume() {
        if (this.cancelled)
            return;
        this.paused = false;
        this.wakeWaiters();
        this.options.onStage?.("Resuming upload...");
    }
    cancel() {
        if (this.cancelled)
            return;
        this.cancelled = true;
        this.paused = false;
        for (const request of this.activeRequests)
            request.abort();
        this.wakeWaiters();
    }
    async startNew(file) {
        let sessionId = null;
        try {
            this.validateVideo(file);
            this.options.onStage?.("Checking video file...");
            const fingerprint = await fingerprintFile(file, (percent) => {
                this.options.onStage?.(`Fingerprinting video (${percent}%)...`);
            });
            await this.waitUntilRunnable();
            const session = await requestJson("/upload-session", jsonRequest("POST", {
                originalFileName: file.name,
            }));
            sessionId = session.id;
            const initialized = await requestJson(`/upload-session/${encodeURIComponent(session.id)}/file`, jsonRequest("POST", {
                originalName: file.name,
                size: file.size,
                contentType: file.type || "application/octet-stream",
                fingerprint,
            }));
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
        }
        catch (error) {
            if (this.cancelled && sessionId) {
                await this.abortSession(sessionId);
                throw new UploadCancelledError("Upload cancelled");
            }
            throw error;
        }
    }
    async resumeExisting(file, saved) {
        this.record = saved;
        try {
            this.validateVideo(file);
            this.options.onStage?.("Verifying selected video...");
            const fingerprint = await fingerprintFile(file, (percent) => {
                this.options.onStage?.(`Verifying video (${percent}%)...`);
            });
            if (file.name !== saved.originalName ||
                file.size !== saved.size ||
                (file.type || "application/octet-stream") !== saved.contentType ||
                file.lastModified !== saved.lastModified ||
                fingerprint !== saved.fingerprint) {
                throw new Error("The selected video does not match the original upload");
            }
            return await this.upload(file);
        }
        catch (error) {
            if (this.cancelled) {
                await this.abortSession(saved.sessionId);
                throw new UploadCancelledError("Upload cancelled");
            }
            throw error;
        }
    }
    validateVideo(file) {
        if (!SUPPORTED_VIDEO.test(file.name))
            throw new Error(`${file.name} is not a supported video file`);
        if (!Number.isSafeInteger(file.size) || file.size <= 0)
            throw new Error("The selected video file is empty or too large");
    }
    async upload(file) {
        const record = this.requireRecord();
        const session = await requestJson(`/upload-session/${encodeURIComponent(record.sessionId)}`);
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
        const missingParts = [];
        for (let partNumber = 1; partNumber <= record.totalParts; partNumber += 1) {
            if (this.completeParts.has(partNumber))
                continue;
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
        let firstError;
        const workers = Array.from({ length: Math.min(this.concurrency, missingParts.length) }, async () => {
            while (!firstError && cursor < missingParts.length) {
                const partNumber = missingParts[cursor++];
                try {
                    await this.uploadPart(file, partNumber);
                }
                catch (error) {
                    firstError = error;
                }
            }
        });
        await Promise.all(workers);
        if (firstError)
            throw firstError;
        await this.waitUntilRunnable();
        const finalStatus = await this.getRemoteStatus();
        this.updateCompletedParts(finalStatus.parts);
        if (this.completeParts.size !== record.totalParts) {
            throw new Error("R2 has not accepted every video part; the upload can be resumed");
        }
        await this.saveRecord();
        this.options.onStage?.("Finalizing multipart upload...");
        await requestJson(`/upload-session/${encodeURIComponent(record.sessionId)}/file/${encodeURIComponent(record.fileId)}/complete`, jsonRequest("POST", {
            parts: Array.from(this.completeParts.values())
                .sort((a, b) => a.PartNumber - b.PartNumber)
                .map(({ PartNumber, ETag }) => ({ PartNumber, ETag })),
        }));
        record.status = "COMPLETE";
        await this.saveRecord();
        return this.finishSession();
    }
    async uploadPart(file, partNumber) {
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
                const signed = await requestJson(`/upload-session/${encodeURIComponent(record.sessionId)}/file/${encodeURIComponent(record.fileId)}/parts`, jsonRequest("POST", { partNumbers: [partNumber] }));
                const url = signed.urls.find((entry) => entry.partNumber === partNumber)?.url;
                if (!url)
                    throw new Error(`No presigned URL was returned for part ${partNumber}`);
                await this.waitUntilRunnable();
                await this.uploadBlob(url, body, partNumber, size);
                const status = await this.getRemoteStatus();
                const accepted = status.parts.find((part) => part.PartNumber === partNumber && part.Size === size);
                if (!accepted)
                    throw new Error(`R2 did not confirm uploaded part ${partNumber}`);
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
            }
            catch (error) {
                if (this.cancelled)
                    throw new UploadCancelledError("Upload cancelled");
                if (this.paused || error instanceof UploadPausedError) {
                    await this.waitUntilRunnable();
                    let pausedStatus = null;
                    try {
                        pausedStatus = await this.getRemoteStatus();
                    }
                    catch {
                        if (this.cancelled)
                            throw new UploadCancelledError("Upload cancelled");
                    }
                    const accepted = pausedStatus?.parts.find((part) => part.PartNumber === partNumber && part.Size === size);
                    if (accepted) {
                        await this.persistAcceptedPart(accepted, size);
                        return;
                    }
                    continue;
                }
                let remoteStatus = null;
                try {
                    remoteStatus = await this.getRemoteStatus();
                }
                catch {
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
    uploadBlob(url, blob, partNumber, total) {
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
                if (!event.lengthComputable)
                    return;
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
    async getRemoteStatus() {
        const record = this.requireRecord();
        return requestJson(`/upload-session/${encodeURIComponent(record.sessionId)}/file/${encodeURIComponent(record.fileId)}/status`);
    }
    async persistAcceptedPart(part, size) {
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
    updateCompletedParts(parts) {
        const record = this.requireRecord();
        this.completeParts.clear();
        this.partLoaded.clear();
        record.parts = {};
        for (const part of parts) {
            if (part.PartNumber < 1 || part.PartNumber > record.totalParts)
                continue;
            const size = partSize({ size: record.size }, record.partSize, part.PartNumber);
            if (part.Size !== undefined && part.Size !== size)
                continue;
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
    emitProgress() {
        const record = this.requireRecord();
        const total = record.size;
        let loaded = 0;
        for (let partNumber = 1; partNumber <= record.totalParts; partNumber += 1) {
            loaded += Math.min(partSize({ size: record.size }, record.partSize, partNumber), this.partLoaded.get(partNumber) || 0);
        }
        this.options.onProgress?.({ loaded, total, percent: total ? (loaded / total) * 100 : 0 });
    }
    async finishSession() {
        const record = this.requireRecord();
        await this.waitUntilRunnable();
        this.options.onStage?.("Creating processing job...");
        await requestJson(`/upload-session/${encodeURIComponent(record.sessionId)}/complete`, jsonRequest("POST"));
        for (;;) {
            const session = await requestJson(`/upload-session/${encodeURIComponent(record.sessionId)}`);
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
    async saveRecord() {
        const record = this.requireRecord();
        record.updatedAt = Date.now();
        await saveVideoUpload(record);
    }
    async abortSession(sessionId) {
        await requestJson(`/upload-session/${encodeURIComponent(sessionId)}/abort`, jsonRequest("POST"));
        await removeSavedVideoUpload(sessionId);
    }
    async waitUntilRunnable() {
        while (this.paused && !this.cancelled) {
            await new Promise((resolve) => this.waiters.push(resolve));
        }
        if (this.cancelled)
            throw new UploadCancelledError("Upload cancelled");
    }
    wakeWaiters() {
        const waiting = this.waiters;
        this.waiters = [];
        waiting.forEach((resolve) => resolve());
    }
    requireRecord() {
        if (!this.record)
            throw new Error("Upload session has not been initialized");
        return this.record;
    }
}
export function createVideoUpload(file, options = {}) {
    const upload = new MultipartVideoUpload(options);
    return {
        promise: upload.startNew(file),
        pause: () => upload.pause(),
        resume: () => upload.resume(),
        cancel: () => upload.cancel(),
    };
}
export function resumeVideoUpload(file, saved, options = {}) {
    const upload = new MultipartVideoUpload(options);
    return {
        promise: upload.resumeExisting(file, saved),
        pause: () => upload.pause(),
        resume: () => upload.resume(),
        cancel: () => upload.cancel(),
    };
}
export async function getSavedVideoUploads() {
    return listSavedVideoUploads();
}
export async function cancelSavedVideoUpload(sessionId) {
    await requestJson(`/upload-session/${encodeURIComponent(sessionId)}/abort`, jsonRequest("POST"));
    await removeSavedVideoUpload(sessionId);
}
