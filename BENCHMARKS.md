# Benchmarks

All numbers below come from the committed scripts in `bench/`. Nothing was tuned to hit a target.

## Environment

| | |
|---|---|
| Commit | `6cdf6d6`, no uncommitted changes to tracked files |
| Date | 22 Dec 2026 |
| Machine | AMD Ryzen 9 270 (8 cores / 16 threads), 15.3 GB RAM, NVMe SSD (Micron MTFDKBA1T0QGN), Windows 11 Home |
| API / worker | Node v24.8.0 on the Windows host, `NODE_ENV=production`, one API process, built with `npm run build` |
| Services | Docker Desktop (WSL2 VM, 16 CPUs, 7.4 GB): `postgres:15-alpine`, `redis:7-alpine`, MinIO `minio/minio@sha256:14cea493…` (S3-compatible stand-in for R2) |
| Load generator | k6 v2.4.0 in Docker (`grafana/k6:latest`), calling the host through `host.docker.internal` |

Everything runs on one laptop, so these are relative numbers for this codebase, not production capacity. There is no network latency to a real R2, Supabase or Upstash.

## 1. API latency: list, metadata and URL issuing (k6)

The URL endpoints only sign URLs. No file bytes are transferred, so these numbers exclude transfer time.

**Dataset:** `bench/seed.mjs` creates one tenant through `POST /api/v1/admin/organizations` and inserts 10,000 `PROCESSED` file rows (1 KiB declared size) for it. The database is emptied, seeded and vacuumed before each concurrency level, so every level starts at exactly 10,000 files. The count only grows during the upload-url test, which runs last.

**Method:** each endpoint runs on its own. It gets 10 s of warm-up (not recorded), then 30 s measured at a constant number of virtual users. Metadata and download-url pick a random seeded file. List picks a random page from 1–10 with `pageSize=20`. Upload-url creates a new `PENDING_UPLOAD` row on every call.

**Cache state:** warm (Postgres buffers and Prisma connections warmed by the warm-up phase).

**Commands:**
```
cd packages/api && NODE_ENV=production PORT=3999 ADMIN_TOKEN=bench node dist/index.js   # plus DB/Redis/S3 env
ADMIN_TOKEN=bench API_URL=http://localhost:3999 node bench/seed.mjs --files 10000
docker run --rm -v "$PWD/bench:/bench" -w /bench -e API_URL=http://host.docker.internal:3999 -e VUS=20 grafana/k6 run api.k6.js
```

### 20 concurrent virtual users

| Endpoint | Samples | p50 | p95 | p99 |
|---|---|---|---|---|
| `GET /api/v1/files` (list, page of 20) | 22,970 | 25.73 ms | 28.97 ms | 31.73 ms |
| `GET /api/v1/files/:id` (metadata) | 17,655 | 33.48 ms | 37.50 ms | 42.44 ms |
| `GET /api/v1/files/:id/download-url` | 17,080 | 34.46 ms | 39.24 ms | 44.03 ms |
| `POST /api/v1/files/upload-url` | 16,937 | 31.43 ms | 35.29 ms | 38.73 ms |

Errors: 2 of 74,642 measured requests. k6 logged two upload-url requests that timed out while connecting (`dial: i/o timeout`). The cause was not investigated.

Every endpoint is roughly 4 to 6 times slower than with 1 user, which points to a shared limit rather than per-endpoint work. It has not been investigated. Candidates: one Node process, the per-request API key lookup plus `lastUsedAt` write, and the Prisma connection pool.

### 1 virtual user (uncontended)

| Endpoint | Samples | p50 | p95 | p99 |
|---|---|---|---|---|
| `GET /api/v1/files` (list, page of 20) | 4,828 | 5.94 ms | 6.89 ms | 7.74 ms |
| `GET /api/v1/files/:id` (metadata) | 4,325 | 5.99 ms | 8.33 ms | 10.41 ms |
| `GET /api/v1/files/:id/download-url` | 4,500 | 6.24 ms | 7.30 ms | 8.37 ms |
| `POST /api/v1/files/upload-url` | 3,828 | 7.35 ms | 8.88 ms | 10.03 ms |

Errors: 0 of 17,481 measured requests.

## 2. BullMQ throughput: file-processing job

The job is the real one (`processFile` in `packages/worker`). It streams the object from storage, computes its SHA-256, checks the size against the record, moves the file `UPLOADED → PROCESSING → PROCESSED`, and writes an audit entry.

**Dataset:** `bench/bullmq-throughput.mjs` creates files in a fresh tenant, each with a 64 KiB random object uploaded to MinIO. There are 200 warm-up files (processed first, not recorded) and 2,000 measured files.

**Method:** all 2,000 jobs are enqueued before the worker starts. Time runs from worker start until the last job completes. Jobs/sec = completed ÷ elapsed. Per-job latency is the time spent inside `processFile`, excluding queue wait.

**Cache state:** warm (warm-up run on the same queue setup, same DB and MinIO containers).

**Command:**
```
npm run build
node bench/bullmq-throughput.mjs --jobs 2000 --warmup 200 --concurrency 5 --size 65536   # plus DB/Redis/S3 env
```

| Worker concurrency | Jobs | Failed | Elapsed | Jobs/sec | Job p50 | Job p95 | Job p99 |
|---|---|---|---|---|---|---|---|
| 1 | 2,000 | 0 | 27.70 s | 72.2 | 12.5 ms | 15.1 ms | 18.3 ms |
| **5 (production setting)** | 2,000 | 0 | 5.85 s | **342.0** | 13.1 ms | 15.8 ms | 17.7 ms |
| 10 | 2,000 | 0 | 4.04 s | 494.8 | 18.0 ms | 22.1 ms | 24.7 ms |

All 2,000 files reached `PROCESSED` in the database in every run. Each number is from a single run.

## Earlier run

A first run on 21 Dec 2026, on uncommitted code, gave p95 of 37 to 41 ms at 20 users and 307.5 jobs/sec at concurrency 5. Its 1-user figures were labelled 10,000 files but reused the tenant from the 20-user run, which had grown by more than 16,000 rows. The figures above replace it.
