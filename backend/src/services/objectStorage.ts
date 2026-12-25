import {
  AbortMultipartUploadCommand,
  CompleteMultipartUploadCommand,
  CreateMultipartUploadCommand,
  DeleteObjectCommand,
  GetObjectCommand,
  HeadObjectCommand,
  ListPartsCommand,
  PutObjectCommand,
  S3Client,
  UploadPartCommand,
} from "@aws-sdk/client-s3";
import { getSignedUrl } from "@aws-sdk/s3-request-presigner";

const accessKeyId = process.env.S3_ACCESS_KEY_ID || process.env.AWS_ACCESS_KEY_ID;
const secretAccessKey = process.env.S3_SECRET_ACCESS_KEY || process.env.AWS_SECRET_ACCESS_KEY;
const bucket = process.env.S3_BUCKET;
const endpoint = process.env.S3_ENDPOINT;

const missingStorageVariables = [
  !endpoint && "S3_ENDPOINT",
  !accessKeyId && "S3_ACCESS_KEY_ID (or AWS_ACCESS_KEY_ID)",
  !secretAccessKey && "S3_SECRET_ACCESS_KEY (or AWS_SECRET_ACCESS_KEY)",
  !bucket && "S3_BUCKET",
].filter(Boolean) as string[];

export const objectStorageConfigured = Boolean(
  missingStorageVariables.length === 0
);

const client = objectStorageConfigured
  ? new S3Client({
      region: process.env.S3_REGION || "auto",
      endpoint,
      forcePathStyle: process.env.S3_FORCE_PATH_STYLE === "true",
      credentials: {
        accessKeyId: accessKeyId as string,
        secretAccessKey: secretAccessKey as string,
      },
    })
  : null;

function requireStorage(): { client: S3Client; bucket: string } {
  if (!client || !bucket) {
    throw new Error(`S3/R2 storage is not configured. Missing: ${missingStorageVariables.join(", ")}`);
  }
  return { client, bucket };
}

export async function createMultipartUpload(key: string, contentType = "application/zip") {
  const storage = requireStorage();
  const result = await storage.client.send(new CreateMultipartUploadCommand({
    Bucket: storage.bucket,
    Key: key,
    ContentType: contentType,
  }));
  if (!result.UploadId) throw new Error("Object storage did not return a multipart upload ID");
  return result.UploadId;
}

export interface StoredMultipartPart {
  PartNumber: number;
  ETag: string;
  Size: number;
}

export async function listMultipartParts(key: string, uploadId: string): Promise<StoredMultipartPart[]> {
  const storage = requireStorage();
  const parts: StoredMultipartPart[] = [];
  let partNumberMarker: string | undefined;

  do {
    const result = await storage.client.send(new ListPartsCommand({
      Bucket: storage.bucket,
      Key: key,
      UploadId: uploadId,
      PartNumberMarker: partNumberMarker,
      MaxParts: 1000,
    }));

    for (const part of result.Parts || []) {
      if (part.PartNumber === undefined || !part.ETag || part.Size === undefined) {
        throw new Error("Object storage returned incomplete multipart part metadata");
      }
      parts.push({
        PartNumber: part.PartNumber,
        ETag: part.ETag,
        Size: part.Size,
      });
    }

    if (!result.IsTruncated) break;
    const nextMarker = Number(result.NextPartNumberMarker);
    const currentMarker = Number(partNumberMarker || "0");
    if (
      result.NextPartNumberMarker === undefined ||
      !Number.isSafeInteger(nextMarker) ||
      nextMarker <= currentMarker
    ) {
      throw new Error("Object storage returned an invalid multipart part marker");
    }
    partNumberMarker = result.NextPartNumberMarker;
  } while (true);

  return parts.sort((a, b) => a.PartNumber - b.PartNumber);
}

export async function presignUploadPart(key: string, uploadId: string, partNumber: number) {
  const storage = requireStorage();
  return getSignedUrl(
    storage.client,
    new UploadPartCommand({
      Bucket: storage.bucket,
      Key: key,
      UploadId: uploadId,
      PartNumber: partNumber,
    }),
    { expiresIn: Number(process.env.S3_PRESIGN_EXPIRES_SECONDS || 900) }
  );
}

export async function completeMultipartUpload(
  key: string,
  uploadId: string,
  parts: Array<{ PartNumber: number; ETag: string }>
) {
  const storage = requireStorage();
  await storage.client.send(new CompleteMultipartUploadCommand({
    Bucket: storage.bucket,
    Key: key,
    UploadId: uploadId,
    MultipartUpload: { Parts: parts.sort((a, b) => a.PartNumber - b.PartNumber) },
  }));
}

export async function abortMultipartUpload(key: string, uploadId: string) {
  const storage = requireStorage();
  await storage.client.send(new AbortMultipartUploadCommand({
    Bucket: storage.bucket,
    Key: key,
    UploadId: uploadId,
  }));
}

export async function deleteObject(key: string) {
  const storage = requireStorage();
  await storage.client.send(new DeleteObjectCommand({ Bucket: storage.bucket, Key: key }));
}

export async function presignObjectUpload(key: string, contentType: string) {
  const storage = requireStorage();
  return getSignedUrl(
    storage.client,
    new PutObjectCommand({ Bucket: storage.bucket, Key: key, ContentType: contentType }),
    { expiresIn: Number(process.env.S3_DOWNLOAD_EXPIRES_SECONDS || 43200) }
  );
}

export async function headObject(key: string) {
  const storage = requireStorage();
  return storage.client.send(new HeadObjectCommand({ Bucket: storage.bucket, Key: key }));
}

export async function presignDownload(key: string) {
  const storage = requireStorage();
  return getSignedUrl(
    storage.client,
    new GetObjectCommand({ Bucket: storage.bucket, Key: key }),
    { expiresIn: Number(process.env.S3_DOWNLOAD_EXPIRES_SECONDS || 43200) }
  );
}

export async function getObjectUrl(key: string, isPublic = false) {
  const publicPrefix = process.env.S3_PUBLIC_URL_PREFIX?.replace(/\/+$/, "");
  if (isPublic && publicPrefix) {
    const encodedKey = key.split("/").map(encodeURIComponent).join("/");
    return `${publicPrefix}/${encodedKey}`;
  }
  return presignDownload(key);
}
