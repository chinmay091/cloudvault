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
| `GET /api/v1/files/:id/download-url` | Get download URL |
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
