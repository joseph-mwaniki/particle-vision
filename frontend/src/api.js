import { createVideoUpload } from "./multipartUpload";
export { cancelSavedVideoUpload, createVideoUpload, getSavedVideoUploads, resumeVideoUpload, } from "./multipartUpload";
const API_BASE = import.meta.env.VITE_API_BASE || "/api";
export async function checkHealth() {
    try {
        const res = await fetch(`${API_BASE}/health`);
        if (!res.ok)
            return null;
        return res.json();
    }
    catch {
        return null;
    }
}
export async function listJobs() {
    const res = await fetch(`${API_BASE}/job`);
    if (!res.ok)
        throw new Error(`Failed to list jobs: ${res.status}`);
    return res.json();
}
export async function getJob(id) {
    const res = await fetch(`${API_BASE}/job/${id}`);
    if (!res.ok)
        throw new Error(`Failed to get job: ${res.status}`);
    return res.json();
}
export async function uploadVideoFiles(files, onProgress, onStage) {
    if (files.length !== 1) {
        throw new Error("Upload one video per processing job");
    }
    const upload = createVideoUpload(files[0], {
        onProgress: (progress) => onProgress?.(progress.percent),
        onStage,
    });
    return upload.promise;
}
export async function uploadZipFiles(files, onProgress, onStage) {
    return uploadVideoFiles(files, onProgress, onStage);
}
export async function startTraining(jobId, matcher = "auto") {
    const res = await fetch(`${API_BASE}/train`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ jobId, matcher }),
    });
    if (!res.ok) {
        const text = await res.text();
        throw new Error(text || `Training request failed: ${res.status}`);
    }
    return res.json();
}
export async function uploadJobArtifact(jobId, kind, blob) {
    const apiKey = localStorage.getItem("pv_api_key");
    const headers = {};
    if (apiKey)
        headers["x-api-key"] = apiKey;
    const initResponse = await fetch(`${API_BASE}/job/${encodeURIComponent(jobId)}/artifacts/${kind}`, {
        method: "POST",
        headers,
    });
    if (!initResponse.ok)
        throw new Error(await initResponse.text());
    const upload = await initResponse.json();
    const uploadResponse = await fetch(upload.url, {
        method: "PUT",
        headers: { "Content-Type": kind === "voxel-json" ? "application/json" : kind === "voxel-collision" ? "model/gltf-binary" : "application/octet-stream" },
        body: blob,
    });
    if (!uploadResponse.ok)
        throw new Error(`R2 artifact upload failed: ${uploadResponse.status}`);
    const completeResponse = await fetch(`${API_BASE}/job/${encodeURIComponent(jobId)}/artifacts/${kind}/complete`, {
        method: "POST",
        headers,
    });
    if (!completeResponse.ok)
        throw new Error(await completeResponse.text());
    return completeResponse.json();
}
export async function uploadSplatArtifact(splatId, kind, blob) {
    const apiKey = localStorage.getItem("pv_api_key");
    const headers = {};
    if (apiKey)
        headers["x-api-key"] = apiKey;
    const initResponse = await fetch(`${API_BASE}/splats/${encodeURIComponent(splatId)}/artifacts/${kind}`, {
        method: "POST",
        headers,
    });
    if (!initResponse.ok)
        throw new Error(await initResponse.text());
    const upload = await initResponse.json();
    const uploadResponse = await fetch(upload.url, {
        method: "PUT",
        headers: {
            "Content-Type": kind === "voxel-json"
                ? "application/json"
                : kind === "voxel-collision"
                    ? "model/gltf-binary"
                    : "application/octet-stream",
        },
        body: blob,
    });
    if (!uploadResponse.ok)
        throw new Error(`R2 artifact upload failed: ${uploadResponse.status}`);
    const completeResponse = await fetch(`${API_BASE}/splats/${encodeURIComponent(splatId)}/artifacts/${kind}/complete`, {
        method: "POST",
        headers,
    });
    if (!completeResponse.ok)
        throw new Error(await completeResponse.text());
    return completeResponse.json();
}
// ---------------- SPLATS & SHOWCASE API ----------------
export async function listSplats(onlyPublished = false) {
    const url = `${API_BASE}/splats${onlyPublished ? "?published=true" : ""}`;
    const res = await fetch(url);
    if (!res.ok)
        throw new Error(`Failed to list splats: ${res.status}`);
    return res.json();
}
export async function getSplat(identifier, token, apiKey) {
    const params = new URLSearchParams();
    if (token)
        params.set("token", token);
    if (apiKey)
        params.set("apiKey", apiKey);
    const query = params.toString() ? `?${params.toString()}` : "";
    const headers = {};
    if (token)
        headers["x-share-token"] = token;
    if (apiKey)
        headers["x-api-key"] = apiKey;
    const res = await fetch(`${API_BASE}/splats/${encodeURIComponent(identifier)}${query}`, {
        headers,
    });
    if (!res.ok) {
        const errorData = await res.json().catch(() => ({}));
        throw new Error(errorData.error || `Failed to fetch splat: ${res.status}`);
    }
    return res.json();
}
export async function createSplat(data) {
    const res = await fetch(`${API_BASE}/splats`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(data),
    });
    if (!res.ok) {
        const text = await res.text();
        throw new Error(text || `Failed to create splat: ${res.status}`);
    }
    return res.json();
}
export async function updateSplat(id, data) {
    const res = await fetch(`${API_BASE}/splats/${id}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(data),
    });
    if (!res.ok) {
        const text = await res.text();
        throw new Error(text || `Failed to update splat: ${res.status}`);
    }
    return res.json();
}
export async function publishSplat(id, status) {
    const res = await fetch(`${API_BASE}/splats/${id}/publish`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ status }),
    });
    if (!res.ok) {
        const text = await res.text();
        throw new Error(text || `Failed to change publish status: ${res.status}`);
    }
    return res.json();
}
export async function deleteSplat(id) {
    const res = await fetch(`${API_BASE}/splats/${id}`, {
        method: "DELETE",
    });
    if (!res.ok) {
        const text = await res.text();
        throw new Error(text || `Failed to delete splat: ${res.status}`);
    }
}
export function assetUrl(path) {
    if (!path)
        return "";
    if (path.startsWith("http://") || path.startsWith("https://"))
        return path;
    if (path.startsWith("/samples/"))
        return path;
    if (path.startsWith("/"))
        return `${API_BASE}${path}`;
    return `${API_BASE}/${path}`;
}
