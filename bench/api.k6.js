/**
 * k6 latency benchmark for list, metadata and URL-issuing endpoints.
 * No file bytes are transferred: the URL endpoints only sign URLs.
 *
 * Each endpoint runs alone: 10s warm-up (not recorded), then 30s measured, at VUS constant virtual users.
 * Usage: see BENCHMARKS.md
 */
import http from 'k6/http';
import exec from 'k6/execution';
import { SharedArray } from 'k6/data';
import { Trend, Rate } from 'k6/metrics';

const BASE = __ENV.API_URL || 'http://host.docker.internal:3000';
const VUS = parseInt(__ENV.VUS || '20', 10);
const seed = JSON.parse(open('./.seed.json'));
const fileIds = new SharedArray('fileIds', () => seed.fileIds);
const headers = { 'X-API-Key': seed.apiKey, 'Content-Type': 'application/json' };

const ENDPOINTS = ['list', 'metadata', 'download_url', 'upload_url'];
const trends = Object.fromEntries(ENDPOINTS.map((e) => [e, new Trend(`${e}_ms`, true)]));
const errors = new Rate('errors');

const WARMUP = 10;
const MEASURE = 30;
const scenarios = {};
ENDPOINTS.forEach((e, i) => {
  const t = i * (WARMUP + MEASURE + 2);
  scenarios[`${e}_warmup`] = { executor: 'constant-vus', vus: VUS, duration: `${WARMUP}s`, startTime: `${t}s`, exec: e };
  scenarios[e] = { executor: 'constant-vus', vus: VUS, duration: `${MEASURE}s`, startTime: `${t + WARMUP}s`, exec: e };
});

export const options = {
  scenarios,
  summaryTrendStats: ['count', 'avg', 'p(50)', 'p(95)', 'p(99)', 'max'],
};

function record(name, res, expected) {
  if (exec.scenario.name.endsWith('_warmup')) return;
  trends[name].add(res.timings.duration);
  errors.add(res.status !== expected);
}

const randomFile = () => fileIds[Math.floor(Math.random() * fileIds.length)];

export function list() {
  const page = 1 + Math.floor(Math.random() * 10);
  record('list', http.get(`${BASE}/api/v1/files?page=${page}&pageSize=20`, { headers }), 200);
}

export function metadata() {
  record('metadata', http.get(`${BASE}/api/v1/files/${randomFile()}`, { headers }), 200);
}

export function download_url() {
  record('download_url', http.get(`${BASE}/api/v1/files/${randomFile()}/download-url`, { headers }), 200);
}

export function upload_url() {
  const body = JSON.stringify({ filename: 'bench.txt', contentType: 'text/plain', size: 1024 });
  record('upload_url', http.post(`${BASE}/api/v1/files/upload-url`, body, { headers }), 201);
}
