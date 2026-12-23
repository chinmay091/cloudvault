# CloudVault

A secure, multi-tenant file storage API with Cloudflare R2 storage and background processing.

![Node.js](https://img.shields.io/badge/Node.js-20-green)
![TypeScript](https://img.shields.io/badge/TypeScript-5.3-blue)
![PostgreSQL](https://img.shields.io/badge/PostgreSQL-15-blue)
![Redis](https://img.shields.io/badge/Redis-7-red)

## Features

- 🔐 **Multi-tenant authentication** with API keys
- 📁 **Pre-signed URL uploads** for direct S3/R2 uploads
- ⚡ **Background processing** with BullMQ
- 🔎 **Metadata and text extraction** from PDF, Excel, CSV and images, with full-text search
- 🔔 **Signed webhooks** when a file is processed or fails
- 📊 **Comprehensive audit logging**
- 🏥 **Health checks & metrics** endpoints
- 🐳 **Docker ready** with multi-stage builds

## Tech Stack

| Layer | Technology |
|-------|------------|
| API | Express.js, TypeScript |
| Database | PostgreSQL, Prisma |
| Queue | Redis, BullMQ |
| Storage | S3-compatible (AWS S3, Cloudflare R2) |
| Logging | Pino |

## Quick Start

```bash
# Install dependencies
npm install

# Start Redis & LocalStack (S3 mock)
docker compose up -d

# Setup database
cd packages/api
npx prisma migrate deploy
npx prisma generate

# Run services
npm run dev
```

## API Overview

| Endpoint | Description |
|----------|-------------|
| `POST /api/v1/admin/organizations` | Create organization (operator only: `X-Admin-Token`) |
| `POST /api/v1/admin/api-keys` | Create API key |
| `GET /api/v1/admin/audit-logs` | List audit logs, filter with `fileId` and `action` |
| `POST /api/v1/files/upload-url` | Get pre-signed upload URL |
| `GET /api/v1/files` | List files |
| `GET /api/v1/files/search?q=` | Search names, tags and contents, filter with `tag` |
| `GET /api/v1/files/:id` | Get a file's details and extracted metadata |
| `GET /api/v1/files/:id/download-url` | Get download URL |
| `POST /api/v1/webhooks` | Register a webhook URL (also `GET`, and `DELETE /:id`) |
| `GET /api/v1/webhooks/:id/deliveries` | See what was sent and whether it arrived |
| `GET /health/ready` | Health check |
| `GET /health/metrics` | Metrics across all tenants (operator only: `X-Admin-Token`) |

Notes:
- Tenant isolation is enforced in the API: every file query is filtered by the organization of the calling API key, and object keys are prefixed with the organization ID.
- Pre-signed download URLs are bearer URLs: one issued before a file is deleted or a key is revoked stays valid until it expires (`DOWNLOAD_URL_EXPIRY`, default 1 hour).
- Uploads that are never confirmed are marked `FAILED` and their objects deleted by the worker once the upload URL has expired.
- After an upload is confirmed, the worker checks its size and compares its first bytes with the declared content type. Files that don't match are marked `FAILED`, and only `PROCESSED` files can be downloaded.
- The stored objects of deleted and rejected files are deleted by the worker, which runs every 15 minutes.
- Confirmed files whose processing job was lost are queued again automatically, up to 3 times.
- An upload URL can be used again until it expires (`UPLOAD_URL_EXPIRY`, default 1 hour), so a client can still replace a file's contents after the checks.
- Audit logs record the client's IP address. Behind a proxy, set `TRUST_PROXY_HOPS` to the number of proxies, or the proxy's address is recorded instead.

## Database Migrations

Schema changes live in `packages/api/prisma/migrations`. Apply them with `npx prisma migrate deploy` from `packages/api`, before starting code that needs them.

A database created earlier with `prisma db push` needs this once first, to mark the baseline as already applied:

```bash
npx prisma migrate resolve --applied 0_init
```

## Extracted Metadata

Returned as `extractedMetadata`, separate from the `metadata` the client sent:

| Type | Fields | Size limit |
|------|--------|------------|
| PDF | `pageCount`, `title`, `author` | 20 MB |
| Excel (`.xlsx`) | `sheets` with `name` and `rowCount` | 10 MB, 40 MB unzipped |
| CSV | `rowCount` (including the header), `columnCount` | 20 MB |
| JPEG, PNG, GIF, WebP | `width`, `height`, `format` | None |
| Text, JSON | None, contents are only searchable | None |

- If a file can't be read it is still `PROCESSED`, and `extractedMetadata.error` says why: `password_protected`, `unreadable`, `too_large`, `timeout` or `unsupported` (old `.xls` files).
- The first 400 KB of text is searchable. `textTruncated` is set when there was more.
- Scanned PDFs have no text to search, because there is no OCR.
- Search uses English word forms. Text in other languages is found by exact word.

## Webhooks

CloudVault sends a `POST` with the file's details when a file becomes `PROCESSED` (`file.processed`) or `FAILED` (`file.failed`). Any 2xx response counts as delivered. Otherwise it tries again up to 7 times over about two hours. The same event can arrive more than once, so ignore an `id` you have already handled.

Check the `X-CloudVault-Signature` header (`t=<timestamp>,v1=<signature>`) before trusting a request:

```js
const expected = crypto.createHmac('sha256', secret).update(`${timestamp}.${rawBody}`).digest('hex');
```

URLs must use `https` and can't point to private network addresses. For local development, `WEBHOOK_ALLOW_PRIVATE=true` lifts both rules.

## Tests

Tests need Postgres, Redis and an S3-compatible store on localhost (CI starts them; see `.github/workflows/ci-cd.yml` for the env vars):

```bash
npm test
```

Benchmarks: see [BENCHMARKS.md](BENCHMARKS.md).

## Project Structure

```
cloudvault/
├── packages/
│   ├── api/          # REST API service
│   ├── worker/       # Background job processor
│   └── shared/       # Shared utilities
└── docker-compose.yml
```

## License

MIT
