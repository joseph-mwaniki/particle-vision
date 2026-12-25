import { Router, Request, Response } from "express";
import crypto from "crypto";
import { prisma } from "../db";
import {
  abortMultipartUpload,
  completeMultipartUpload,
  createMultipartUpload,
  deleteObject,
  headObject,
  listMultipartParts,
  objectStorageConfigured,
  presignUploadPart,
  type StoredMultipartPart,
} from "../services/objectStorage";
import { multipartPartCount, validateMultipartCompletion } from "../services/multipartRules";

const MAX_FILE_SIZE = Number(process.env.MAX_UPLOAD_FILE_SIZE || 5 * 1024 * 1024 * 1024);
const MIN_PART_SIZE = 5 * 1024 * 1024;
const MAX_PART_SIZE = 5 * 1024 * 1024 * 1024;
const CONFIGURED_PART_SIZE = Number(process.env.S3_UPLOAD_PART_SIZE || 50 * 1024 * 1024);
if (!Number.isSafeInteger(CONFIGURED_PART_SIZE) || CONFIGURED_PART_SIZE > MAX_PART_SIZE) {
  throw new Error("S3_UPLOAD_PART_SIZE must be an integer no larger than 5 GiB");
}
const PART_SIZE = Math.max(MIN_PART_SIZE, CONFIGURED_PART_SIZE);
const MAX_PARTS = 10_000;
const SESSION_TTL_MS = Number(process.env.UPLOAD_SESSION_TTL_MS || 7 * 24 * 60 * 60 * 1000);
const PRESIGN_EXPIRES_SECONDS = Number(process.env.S3_PRESIGN_EXPIRES_SECONDS || 900);
if (!Number.isSafeInteger(MAX_FILE_SIZE) || MAX_FILE_SIZE <= 0) {
  throw new Error("MAX_UPLOAD_FILE_SIZE must be a positive safe integer");
}
if (!Number.isSafeInteger(SESSION_TTL_MS) || SESSION_TTL_MS <= 0) {
  throw new Error("UPLOAD_SESSION_TTL_MS must be a positive safe integer");
}
if (!Number.isSafeInteger(PRESIGN_EXPIRES_SECONDS) || PRESIGN_EXPIRES_SECONDS < 1 || PRESIGN_EXPIRES_SECONDS > 604_800) {
  throw new Error("S3_PRESIGN_EXPIRES_SECONDS must be between 1 and 604800");
}
const VIDEO_EXTENSIONS = [".mp4", ".mov", ".m4v", ".mkv", ".avi", ".webm", ".wmv", ".ts"];

function requireDatabase() {
  if (!prisma) throw new Error("Database is required for multi-file uploads");
  return prisma;
}

function sessionResponse(session: any) {
  return {
    ...session,
    totalSize: Number(session.totalSize || 0),
    files: session.files?.map((file: any) => ({
      id: file.id,
      originalName: file.originalName,
      size: Number(file.size),
      contentType: file.contentType,
      totalParts: file.totalParts,
      status: file.status,
      objectKey: file.objectKey,
      partSize: file.partSize,
    })),
  };
}

function videoExtension(name: string): string | null {
  const normalized = name.toLowerCase();
  return VIDEO_EXTENSIONS.find((extension) => normalized.endsWith(extension)) || null;
}

function isValidPartNumber(value: unknown, totalParts: number): value is number {
  return typeof value === "number" && Number.isInteger(value) && value >= 1 && value <= totalParts;
}

function activeSession(session: { status: string; expiresAt: Date }): string | null {
  if (session.status !== "UPLOADING") return `Session is ${session.status}`;
  if (session.expiresAt.getTime() <= Date.now()) return "Upload session has expired";
  return null;
}

async function createJobForSession(sessionId: string) {
  const database = requireDatabase();
  const session = await database.uploadSession.findUnique({
    where: { id: sessionId },
    include: { files: true, job: true },
  });
  if (!session) throw new Error("Upload session not found");
  if (session.job) return session.job;
  if (!session.files.length || session.files.some((file) => file.status !== "COMPLETE")) {
    throw new Error("The video file must finish uploading first");
  }

  const jobId = `job_${crypto.randomUUID().replace(/-/g, "").slice(0, 12)}`;
  const now = new Date();
  return database.$transaction(async (transaction) => {
    const claimed = await transaction.uploadSession.updateMany({
      where: { id: sessionId, status: "UPLOADING" },
      data: { status: "ASSEMBLING" },
    });
    if (claimed.count !== 1) {
      const existing = await transaction.job.findUnique({ where: { uploadSessionId: sessionId } });
      if (existing) return existing;
      throw new Error("Upload session is already being finalized");
    }

    const job = await transaction.job.create({
      data: {
        id: jobId,
        status: "PENDING",
        progress: 0,
        imagesPath: session.files[0].objectKey,
        uploadSessionId: sessionId,
        logs: `[${now.toISOString()}] Job created. Source files are stored in object storage. Ready to train.`,
      },
    });
    await transaction.uploadSession.update({
      where: { id: sessionId },
      data: { status: "ASSEMBLED", combinedKey: null },
    });
    return job;
  });
}

export function createUploadSessionRouter(): Router {
  const router = Router();

  router.post("/", async (req: Request, res: Response) => {
    try {
      if (!objectStorageConfigured) return res.status(503).json({ error: "S3/R2 storage is not configured" });
      const database = requireDatabase();
      const id = `upload_${crypto.randomUUID()}`;
      const session = await database.uploadSession.create({
        data: {
          id,
          originalFileName: typeof req.body?.originalFileName === "string" ? req.body.originalFileName.slice(0, 255) : "capture.mp4",
          storagePrefix: `uploads/${id}`,
          expiresAt: new Date(Date.now() + SESSION_TTL_MS),
        },
        include: { files: true },
      });
      res.status(201).json(sessionResponse(session));
    } catch (error) {
      res.status(500).json({ error: error instanceof Error ? error.message : "Failed to create upload session" });
    }
  });

  router.post("/:id/file", async (req: Request, res: Response) => {
    try {
      const database = requireDatabase();
      const session = await database.uploadSession.findUnique({ where: { id: req.params.id }, include: { files: true } });
      if (!session) return res.status(404).json({ error: "Upload session not found" });
      const sessionError = activeSession(session);
      if (sessionError) return res.status(session.expiresAt.getTime() <= Date.now() ? 410 : 409).json({ error: sessionError });

      const originalName = typeof req.body?.originalName === "string" ? req.body.originalName.slice(0, 255) : "";
      const extension = videoExtension(originalName);
      const size = Number(req.body?.size);
      const contentType = typeof req.body?.contentType === "string" && req.body.contentType.length <= 255
        ? req.body.contentType
        : "application/octet-stream";
      const fingerprint = typeof req.body?.fingerprint === "string" && req.body.fingerprint.length <= 128
        ? req.body.fingerprint
        : "";
      if (!extension) return res.status(400).json({ error: "Only supported video files are allowed" });
      if (!Number.isSafeInteger(size) || size <= 0 || size > MAX_FILE_SIZE) {
        return res.status(400).json({ error: "Invalid or oversized video file" });
      }
      const totalParts = multipartPartCount(size, PART_SIZE);
      if (totalParts > MAX_PARTS) {
        return res.status(400).json({ error: `Video exceeds the ${MAX_PARTS}-part multipart upload limit` });
      }

      const existing = session.files[0];
      if (existing) {
        const sameFile = existing.originalName === originalName
          && Number(existing.size) === size
          && existing.contentType === contentType
          && (!fingerprint || !existing.fingerprint || existing.fingerprint === fingerprint);
        if (!sameFile) return res.status(409).json({ error: "This session already belongs to a different video file" });
        return res.status(200).json({
          fileId: existing.id,
          partSize: existing.partSize,
          totalParts: existing.totalParts,
          objectKey: existing.objectKey,
          uploadId: existing.multipartId,
        });
      }

      const fileId = `file_${crypto.randomUUID()}`;
      const objectKey = `${session.storagePrefix}/source-video${extension}`;
      const multipartId = await createMultipartUpload(objectKey, contentType);
      try {
        const file = await database.$transaction(async (transaction) => {
          const created = await transaction.uploadFile.create({
            data: {
              id: fileId,
              sessionId: session.id,
              originalName,
              objectKey,
              size: BigInt(size),
              contentType,
              fingerprint,
              multipartId,
              partSize: PART_SIZE,
              totalParts,
            },
          });
          await transaction.uploadSession.update({
            where: { id: session.id },
            data: { totalFiles: 1, totalSize: BigInt(size), originalFileName: originalName },
          });
          return created;
        });
        res.status(201).json({
          fileId: file.id,
          partSize: PART_SIZE,
          totalParts,
          objectKey,
          uploadId: multipartId,
        });
      } catch (error) {
        await abortMultipartUpload(objectKey, multipartId);
        throw error;
      }
    } catch (error) {
      res.status(500).json({ error: error instanceof Error ? error.message : "Failed to initialize video upload" });
    }
  });

  router.post("/:id/file/:fileId/parts", async (req: Request, res: Response) => {
    try {
      const database = requireDatabase();
      const file = await database.uploadFile.findFirst({
        where: { id: req.params.fileId, sessionId: req.params.id },
        include: { session: true },
      });
      if (!file) return res.status(404).json({ error: "Upload file not found" });
      const sessionError = activeSession(file.session);
      if (sessionError) return res.status(file.session.expiresAt.getTime() <= Date.now() ? 410 : 409).json({ error: sessionError });

      const requested = req.body?.partNumbers;
      if (!Array.isArray(requested) || requested.length < 1 || requested.length > 100) {
        return res.status(400).json({ error: "Request between 1 and 100 part numbers" });
      }
      const partNumbers = requested.filter((partNumber: unknown): partNumber is number =>
        isValidPartNumber(partNumber, file.totalParts),
      );
      if (
        partNumbers.length !== requested.length ||
        new Set(partNumbers).size !== partNumbers.length
      ) {
        return res.status(400).json({ error: "Invalid multipart part numbers" });
      }

      const expiresAt = new Date(Date.now() + PRESIGN_EXPIRES_SECONDS * 1000);
      const urls = await Promise.all(partNumbers.map(async (partNumber) => ({
        partNumber,
        url: await presignUploadPart(file.objectKey, file.multipartId, partNumber),
        expiresAt: expiresAt.toISOString(),
      })));
      res.json({ urls });
    } catch (error) {
      res.status(500).json({ error: error instanceof Error ? error.message : "Failed to sign upload parts" });
    }
  });

  router.get("/:id/file/:fileId/status", async (req: Request, res: Response) => {
    try {
      const database = requireDatabase();
      const file = await database.uploadFile.findFirst({
        where: { id: req.params.fileId, sessionId: req.params.id },
        include: { session: true },
      });
      if (!file) return res.status(404).json({ error: "Upload file not found" });
      if (file.session.expiresAt.getTime() <= Date.now() && file.status === "UPLOADING") {
        return res.status(410).json({ error: "Upload session has expired", status: "EXPIRED" });
      }

      if (file.status === "COMPLETE") {
        return res.json({
          fileId: file.id,
          status: file.status,
          partSize: file.partSize,
          totalParts: file.totalParts,
          parts: file.completedParts,
        });
      }
      if (file.status !== "UPLOADING") return res.status(409).json({ error: `Upload file is ${file.status}` });

      try {
        const parts = await listMultipartParts(file.objectKey, file.multipartId);
        res.json({
          fileId: file.id,
          status: file.status,
          partSize: file.partSize,
          totalParts: file.totalParts,
          parts,
        });
      } catch (listError) {
        const object = await headObject(file.objectKey);
        if (object.ContentLength !== Number(file.size)) throw listError;
        await database.uploadFile.update({
          where: { id: file.id },
          data: { status: "COMPLETE", completedAt: new Date() },
        });
        res.json({
          fileId: file.id,
          status: "COMPLETE",
          partSize: file.partSize,
          totalParts: file.totalParts,
          parts: [],
        });
      }
    } catch (error) {
      res.status(500).json({ error: error instanceof Error ? error.message : "Failed to retrieve multipart status" });
    }
  });

  router.post("/:id/file/:fileId/complete", async (req: Request, res: Response) => {
    try {
      const database = requireDatabase();
      const file = await database.uploadFile.findFirst({
        where: { id: req.params.fileId, sessionId: req.params.id },
        include: { session: true },
      });
      if (!file) return res.status(404).json({ error: "Upload file not found" });
      if (file.status === "COMPLETE") return res.json({ fileId: file.id, status: "COMPLETE" });
      const sessionError = activeSession(file.session);
      if (sessionError) return res.status(file.session.expiresAt.getTime() <= Date.now() ? 410 : 409).json({ error: sessionError });

      const submitted = Array.isArray(req.body?.parts) ? req.body.parts as unknown[] : [];

      let storedParts: StoredMultipartPart[];
      try {
        storedParts = await listMultipartParts(file.objectKey, file.multipartId);
      } catch (listError) {
        const object = await headObject(file.objectKey);
        if (object.ContentLength !== Number(file.size)) throw listError;
        await database.uploadFile.update({
          where: { id: file.id },
          data: { status: "COMPLETE", completedAt: new Date() },
        });
        return res.json({ fileId: file.id, status: "COMPLETE" });
      }
      const validationError = validateMultipartCompletion(
        storedParts,
        submitted,
        Number(file.size),
        file.partSize,
        file.totalParts,
      );
      if (validationError) return res.status(400).json({ error: validationError });

      const authoritativeParts = storedParts.map(({ PartNumber, ETag, Size }) => ({ PartNumber, ETag, Size }));
      await completeMultipartUpload(file.objectKey, file.multipartId, authoritativeParts);
      await database.uploadFile.update({
        where: { id: file.id },
        data: { status: "COMPLETE", completedParts: authoritativeParts, completedAt: new Date() },
      });
      res.json({ fileId: file.id, status: "COMPLETE" });
    } catch (error) {
      res.status(500).json({ error: error instanceof Error ? error.message : "Failed to complete video upload" });
    }
  });

  router.post("/:id/complete", async (req: Request, res: Response) => {
    try {
      const database = requireDatabase();
      const session = await database.uploadSession.findUnique({
        where: { id: req.params.id },
        include: { files: true, job: true },
      });
      if (!session) return res.status(404).json({ error: "Upload session not found" });
      if (session.job) return res.status(202).json({ id: session.id, status: "ASSEMBLED", job: session.job });
      if (!session.files.length || session.files.some((file) => file.status !== "COMPLETE")) {
        return res.status(400).json({ error: "The video file must finish uploading first" });
      }
      if (session.status !== "UPLOADING") return res.status(409).json({ error: `Session is already ${session.status}` });
      if (session.expiresAt.getTime() <= Date.now()) return res.status(410).json({ error: "Upload session has expired" });

      const job = await createJobForSession(session.id);
      res.status(202).json({ id: session.id, status: "ASSEMBLED", job });
    } catch (error) {
      res.status(500).json({ error: error instanceof Error ? error.message : "Failed to complete upload session" });
    }
  });

  router.get("/:id", async (req: Request, res: Response) => {
    try {
      const database = requireDatabase();
      const session = await database.uploadSession.findUnique({
        where: { id: req.params.id },
        include: { files: true, job: true },
      });
      if (!session) return res.status(404).json({ error: "Upload session not found" });
      res.json({ ...sessionResponse(session), jobId: session.job?.id || null, job: session.job || null });
    } catch (error) {
      res.status(500).json({ error: error instanceof Error ? error.message : "Failed to read upload session" });
    }
  });

  router.post("/:id/abort", async (req: Request, res: Response) => {
    try {
      const database = requireDatabase();
      const session = await database.uploadSession.findUnique({ where: { id: req.params.id }, include: { files: true, job: true } });
      if (!session) return res.status(404).json({ error: "Upload session not found" });
      if (session.status === "ABORTED") return res.json({ id: session.id, status: "ABORTED" });
      if (session.job || session.status === "ASSEMBLED") {
        return res.status(409).json({ error: "A completed upload cannot be aborted after job creation" });
      }

      for (const file of session.files) {
        if (file.status === "UPLOADING") await abortMultipartUpload(file.objectKey, file.multipartId);
        if (file.status === "COMPLETE") await deleteObject(file.objectKey);
      }
      await database.uploadSession.update({ where: { id: session.id }, data: { status: "ABORTED" } });
      res.json({ id: session.id, status: "ABORTED" });
    } catch (error) {
      res.status(500).json({ error: error instanceof Error ? error.message : "Failed to abort upload session" });
    }
  });

  return router;
}
