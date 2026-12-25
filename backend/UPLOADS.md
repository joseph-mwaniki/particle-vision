# Resumable video uploads

The browser uploads 50 MiB `Blob.slice()` parts directly to R2. The backend
creates and completes multipart uploads, stores the upload-session metadata in
PostgreSQL through Prisma, and creates the existing pending job only after R2
has completed the object. The GPU worker still receives a presigned download
URL for that complete object; it does not receive upload parts.

The frontend initially runs four part uploads concurrently (configurable from
1 to 8). A failed part is retried up to three times with exponential backoff
and a new presigned URL. The browser stores session metadata and accepted-part
hints in IndexedDB. On resume, it requires the original file to be reselected,
checks metadata and a SHA-256 fingerprint built from every 1 MiB file block
plus the metadata (only one file block is held in memory at a time), then
obtains the authoritative part list from R2 before skipping parts. A failed
upload is retained for resume; only the explicit cancel action aborts it.

## Environment

Configure these on the backend; do not expose R2 credentials to the browser:

| Variable | Purpose |
| --- | --- |
| `DATABASE_URL` | PostgreSQL/Neon connection string used by Prisma |
| `S3_ENDPOINT` | `https://<account-id>.r2.cloudflarestorage.com` |
| `S3_REGION` | `auto` for R2 |
| `S3_ACCESS_KEY_ID` | R2 access key |
| `S3_SECRET_ACCESS_KEY` | R2 secret key |
| `S3_BUCKET` | Private R2 bucket name |
| `S3_UPLOAD_PART_SIZE` | Part size in bytes; default `52428800` (50 MiB), minimum 5 MiB |
| `S3_PRESIGN_EXPIRES_SECONDS` | Part URL lifetime; default 900 seconds |
| `S3_DOWNLOAD_EXPIRES_SECONDS` | Worker source URL lifetime |
| `MAX_UPLOAD_FILE_SIZE` | Maximum file size; default 5 GiB |
| `UPLOAD_SESSION_TTL_MS` | Session lifetime; default 7 days |

The configured maximum must remain within R2's 10,000-part limit. With 50 MiB
parts, 5 GiB is well below that limit.

## R2 bucket configuration

Set a bucket CORS policy containing only the deployed frontend origins. Add
local development origins only to a development bucket/policy:

```json
[
  {
    "AllowedOrigins": [
      "https://your-production-frontend.example",
      "http://localhost:5173"
    ],
    "AllowedMethods": ["PUT"],
    "AllowedHeaders": ["Content-Type"],
    "ExposeHeaders": ["ETag"],
    "MaxAgeSeconds": 3600
  }
]
```

`ETag` must be exposed for browser multipart upload compatibility. The
multipart initiation stores the original MIME type; the browser sends each
`Blob.slice()` unchanged and does not encode or compress the source.

In the R2 bucket Lifecycle rules, enable **Abort incomplete multipart uploads**
for the `uploads/` prefix after 7 days. For example, where supported by the
R2 S3 API:

```json
{
  "Rules": [
    {
      "ID": "abort-abandoned-video-multipart-uploads",
      "Status": "Enabled",
      "Filter": { "Prefix": "uploads/" },
      "AbortIncompleteMultipartUpload": { "DaysAfterInitiation": 7 }
    }
  ]
}
```

This rule cleans up R2 parts. The repository has no scheduled database
retention worker, so expired/aborted Prisma rows require a separate retention
job before they can be automatically purged.

## Prisma migration

The migration adds MIME type and file fingerprint metadata to the existing
`UploadFile` model:

```sh
cd backend
npx prisma migrate deploy
npx prisma generate
```

For local development, `npm run prisma:migrate -- --name add_multipart_file_metadata`
can create/apply a development migration instead. The checked-in migration is
`prisma/migrations/20261225150000_add_multipart_file_metadata`.

## Verification

Run the backend tests and build, then the frontend build:

```sh
cd backend
npm test
npm run build
cd ../frontend
npm run build
```

For an R2 integration test:

1. Upload a valid video of at least 1 GiB and compare its local SHA-256 with
   the completed object's SHA-256 after download.
2. Pause/resume, take the browser offline during a part, then reconnect. Check
   that already accepted parts are retained and only missing parts are sent.
3. Refresh or close/reopen the browser, reselect the original file, and confirm
   that a different file is rejected.
4. Use a short presign lifetime to exercise expired URLs and automatic URL
   renewal. Force a part failure and verify retry/backoff.
5. Attempt completion with missing or modified part metadata and confirm that
   the backend rejects it. Repeat successful file/session completion requests
   to check idempotency.
6. Cancel an upload and confirm the R2 multipart upload is aborted. Leave
   another upload abandoned and verify the bucket lifecycle rule removes its
   incomplete parts.
7. Simulate a database failure during job creation after R2 completion, then
   retry session completion and confirm the same completed object can create
   the pending job.

The video-processing flow still requires a valid supported video and should
be checked separately by starting the created job. Cross-tenant authorization
cannot be tested because this change intentionally adds no authentication or
tenant system.

## Existing limitations

This change intentionally does not add authentication or tenant ownership, as
requested. The upload-session endpoints remain unauthenticated and anyone who
obtains a session ID may operate on that session. Do not expose these endpoints
to untrusted users until the application has an identity/tenant authorization
mechanism. R2 credentials remain backend-only; presigned URLs are short-lived
and scoped to one bucket, object key, upload ID, and part number.
