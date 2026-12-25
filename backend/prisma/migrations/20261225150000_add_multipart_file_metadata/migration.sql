ALTER TABLE "UploadFile"
ADD COLUMN "contentType" TEXT NOT NULL DEFAULT 'application/octet-stream',
ADD COLUMN "fingerprint" TEXT NOT NULL DEFAULT '';
