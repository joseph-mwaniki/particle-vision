const DATABASE_NAME = "particle-vision-uploads";
const STORE_NAME = "video-uploads";
function openDatabase() {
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
async function withStore(mode, run) {
    const database = await openDatabase();
    try {
        return await new Promise((resolve, reject) => {
            const transaction = database.transaction(STORE_NAME, mode);
            const request = run(transaction.objectStore(STORE_NAME));
            let result;
            request.onsuccess = () => {
                result = request.result;
            };
            request.onerror = () => reject(request.error || new Error("Upload recovery storage request failed"));
            transaction.oncomplete = () => resolve(result);
            transaction.onabort = () => reject(transaction.error || new Error("Upload recovery storage transaction failed"));
        });
    }
    finally {
        database.close();
    }
}
export async function saveVideoUpload(upload) {
    await withStore("readwrite", (store) => store.put(upload));
}
export async function listSavedVideoUploads() {
    const records = await withStore("readonly", (store) => store.getAll());
    return (records || []).sort((a, b) => b.updatedAt - a.updatedAt);
}
export async function removeSavedVideoUpload(sessionId) {
    await withStore("readwrite", (store) => store.delete(sessionId));
}
