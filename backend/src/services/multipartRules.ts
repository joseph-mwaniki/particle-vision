import type { StoredMultipartPart } from "./objectStorage";

export function multipartPartCount(fileSize: number, partSize: number): number {
  return Math.ceil(fileSize / partSize);
}

export function expectedMultipartPartSize(fileSize: number, partSize: number, partNumber: number): number {
  return Math.min(partSize, fileSize - (partNumber - 1) * partSize);
}

function normalizeEtag(etag: string): string {
  return etag.replace(/^"+|"+$/g, "");
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

function isInteger(value: unknown): value is number {
  return typeof value === "number" && Number.isInteger(value);
}

export function validateMultipartCompletion(
  storedParts: StoredMultipartPart[],
  submittedParts: unknown[],
  fileSize: number,
  partSize: number,
  totalParts: number,
): string | null {
  if (submittedParts.length !== totalParts || storedParts.length !== totalParts) {
    return "Every multipart part must be present in R2 and submitted";
  }

  const submittedByNumber = new Map<number, { ETag: string }>();
  for (const candidate of submittedParts) {
    if (
      !isRecord(candidate) ||
      !isInteger(candidate.PartNumber) ||
      typeof candidate.ETag !== "string" ||
      !candidate.ETag
    ) {
      return "Invalid multipart part metadata";
    }
    const partNumber = candidate.PartNumber;
    const etag = candidate.ETag;
    if (partNumber < 1 || partNumber > totalParts || submittedByNumber.has(partNumber)) {
      return "Invalid or duplicate multipart part number";
    }
    submittedByNumber.set(partNumber, { ETag: etag });
  }

  const storedByNumber = new Map(storedParts.map((part) => [part.PartNumber, part]));
  for (let partNumber = 1; partNumber <= totalParts; partNumber += 1) {
    const stored = storedByNumber.get(partNumber);
    const submitted = submittedByNumber.get(partNumber);
    if (
      !stored ||
      !submitted ||
      normalizeEtag(stored.ETag) !== normalizeEtag(submitted.ETag) ||
      stored.Size !== expectedMultipartPartSize(fileSize, partSize, partNumber)
    ) {
      return `R2 part ${partNumber} is missing or does not match the expected upload`;
    }
  }
  return null;
}
