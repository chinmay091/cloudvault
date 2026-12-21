# Benchmarks

All numbers below come from the committed scripts in `bench/`. Nothing was tuned to hit a target.

## Environment

| | |
|---|---|
| Commit | `db7887a` plus uncommitted working tree (worker, fixes and tests from 21 Dec 2026). Re-run after committing and replace this line with the new hash |
| Date | 21 Dec 2026 |
| Machine | AMD Ryzen 9 270 (8 cores / 16 threads), 15.3 GB RAM, NVMe SSD (Micron MTFDKBA1T0QGN), Windows 11 Home |
| API / worker | Node v24.8.0 on the Windows host, `NODE_ENV=production`, one API process, built with `npm run build` |
| Services | Docker Desktop (WSL2 VM, 16 CPUs, 7.4 GB): `postgres:15-alpine`, `redis:7-alpine`, MinIO `minio/minio@sha256:14cea493…` (S3-compatible stand-in for R2) |
| Load generator | k6 v2.4.0 in Docker (`grafana/k6:latest`), calling the host through `host.docker.internal` |

Everything runs on one laptop, so these are relative numbers for this codebase, not production capacity. There is no network latency to a real R2, Supabase or Upstash.

## 1. API latency: list, metadata and URL issuing (k6)

The URL endpoints only sign URLs. No file bytes are transferred, so these numbers exclude transfer time.

**Dataset:** `bench/seed.mjs` creates one tenant through `POST /api/v1/admin/organizations` and inserts 10,000 `PROCESSED` file rows (1 KiB declared size) for it. The `File` table held 10,191 rows in total; the rest are test-suite leftovers in other tenants.

**Method:** each endpoint runs on its own. It gets 10 s of warm-up (not recorded), then 30 s measured at a constant number of virtual users. Metadata and download-url pick a random seeded file. List picks a random page from 1–10 with `pageSize=20`. Upload-url creates a new `PENDING_UPLOAD` row on every call.

**Cache state:** warm (Postgres buffers and Prisma connections warmed by the warm-up phase).

**Commands:**
```
cd packages/api && NODE_ENV=production PORT=3999 ADMIN_TOKEN=bench node dist/index.js   # plus DB/Redis/S3 env
ADMIN_TOKEN=bench API_URL=http://localhost:3999 node bench/seed.mjs --files 10000
docker run --rm -v "$PWD/bench:/bench" -w /bench -e API_URL=http://host.docker.internal:3999 -e VUS=20 grafana/k6 run api.k6.js
```

### 20 concurrent virtual users

| Endpoint | Samples | p50 | p95 | p99 | Errors |
|---|---|---|---|---|---|
| `GET /api/v1/files` (list, page of 20) | 18,076 | 32.35 ms | 41.32 ms | 47.63 ms | 0 |
| `GET /api/v1/files/:id` (metadata) | 17,873 | 33.03 ms | 36.80 ms | 41.24 ms | 0 |
| `GET /api/v1/files/:id/download-url` | 17,619 | 33.50 ms | 36.97 ms | 43.79 ms | 0 |
| `POST /api/v1/files/upload-url` | 16,190 | 36.57 ms | 40.98 ms | 45.95 ms | 0 |

Errors: 0 of 69,758 measured requests.

At 20 VUs every endpoint lands near 33 ms p50, which points to a shared limit rather than per-endpoint work. It has not been investigated. Candidates: one Node process, the per-request API key lookup plus `lastUsedAt` write, and the Prisma connection pool.

### 1 virtual user (uncontended)

| Endpoint | Samples | p50 | p95 | p99 | Errors |
|---|---|---|---|---|---|
| `GET /api/v1/files` (list, page of 20) | 2,375 | 12.27 ms | 14.11 ms | 15.68 ms | 0 |
| `GET /api/v1/files/:id` (metadata) | 4,370 | 6.54 ms | 7.65 ms | 8.34 ms | 0 |
| `GET /api/v1/files/:id/download-url` | 3,810 | 7.49 ms | 8.89 ms | 9.89 ms | 0 |
| `POST /api/v1/files/upload-url` | 3,298 | 8.76 ms | 10.02 ms | 10.78 ms | 0 |

Errors: 0 of 13,853 measured requests.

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
| 1 | 2,000 | 0 | 30.71 s | 65.1 | 13.8 ms | 16.0 ms | 16.8 ms |
| **5 (production setting)** | 2,000 | 0 | 6.50 s | **307.5** | 14.7 ms | 17.1 ms | 18.6 ms |
| 10 | 2,000 | 0 | 4.43 s | 451.8 | 19.4 ms | 24.0 ms | 26.5 ms |

All 2,000 files reached `PROCESSED` in the database in every run. Each number is from a single run.
