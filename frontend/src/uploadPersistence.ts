export interface SavedUploadPart {
  ETag: string;
  size: number;
}

export interface SavedVideoUpload {
  sessionId: string;
  fileId: string;
  objectKey: string;
  uploadId: string;
  originalName: string;
  size: number;
  contentType: string;
  lastModified: number;
  fingerprint: string;
  partSize: number;
  totalParts: number;
  parts: Record<string, SavedUploadPart>;
  status: "UPLOADING" | "COMPLETE";
  updatedAt: number;
}

const DATABASE_NAME = "particle-vision-uploads";
const STORE_NAME = "video-uploads";

function openDatabase(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const request = indexedDB.open(DATABASE_NAME, 1);
    request.onupgradeneeded = () => {
      request.result.createObjectStore(STORE_NAME, { keyPath: "sessionId" });
    };
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error || new Error("Could not open upload recovery storage"));
    request.onblocked = () => reject(new Error("Upload recovery storage is blocked by another browser tab"));
  });
}

async function withStore<T>(
  mode: IDBTransactionMode,
  run: (store: IDBObjectStore) => IDBRequest<T>,
): Promise<T | undefined> {
  const database = await openDatabase();
  try {
    return await new Promise<T | undefined>((resolve, reject) => {
      const transaction = database.transaction(STORE_NAME, mode);
      const request = run(transaction.objectStore(STORE_NAME));
      let result: T | undefined;
      request.onsuccess = () => {
        result = request.result;
      };
      request.onerror = () => reject(request.error || new Error("Upload recovery storage request failed"));
      transaction.oncomplete = () => resolve(result);
      transaction.onabort = () => reject(transaction.error || new Error("Upload recovery storage transaction failed"));
    });
  } finally {
    database.close();
  }
}

export async function saveVideoUpload(upload: SavedVideoUpload): Promise<void> {
  await withStore("readwrite", (store) => store.put(upload));
}

export async function listSavedVideoUploads(): Promise<SavedVideoUpload[]> {
  const records = await withStore<SavedVideoUpload[]>("readonly", (store) => store.getAll());
  return (records || []).sort((a, b) => b.updatedAt - a.updatedAt);
}

export async function removeSavedVideoUpload(sessionId: string): Promise<void> {
  await withStore("readwrite", (store) => store.delete(sessionId));
}
