import request from 'supertest';
import { app } from '../src/app.js';
import { createOrganization, createApiKey } from '../src/services/auth.service.js';

export const api = () => request(app);

export async function createTenant(name: string) {
  const { organization, apiKey } = await createOrganization(`${name}-${Date.now()}`);
  return { orgId: organization.id, key: apiKey.key };
}

export async function createKey(orgId: string, permissions: string[]) {
  const apiKey = await createApiKey({ organizationId: orgId, name: 'test', permissions });
  return apiKey.key;
}

/** Request an upload URL; optionally PUT the bytes to storage */
export async function requestUpload(key: string, opts: { content?: string; filename?: string } = {}) {
  const content = opts.content ?? 'hello cloudvault';
  const res = await api()
    .post('/api/v1/files/upload-url')
    .set('X-API-Key', key)
    .send({ filename: opts.filename ?? 'hello.txt', contentType: 'text/plain', size: Buffer.byteLength(content) });

  if (res.status !== 201) {
    throw new Error(`upload-url failed: ${res.status} ${JSON.stringify(res.body)}`);
  }

  return { fileId: res.body.fileId as string, uploadUrl: res.body.uploadUrl as string, content };
}

export async function putObject(uploadUrl: string, content: string) {
  const res = await fetch(uploadUrl, { method: 'PUT', headers: { 'Content-Type': 'text/plain' }, body: content });
  if (!res.ok) {
    throw new Error(`PUT to storage failed: ${res.status} ${await res.text()}`);
  }
}

/** Upload and confirm a file. No worker runs here, so it stays UPLOADED */
export async function uploadFile(key: string) {
  const upload = await requestUpload(key);
  await putObject(upload.uploadUrl, upload.content);
  const res = await api().post(`/api/v1/files/${upload.fileId}/confirm-upload`).set('X-API-Key', key);
  if (res.status !== 200) {
    throw new Error(`confirm failed: ${res.status} ${JSON.stringify(res.body)}`);
  }
  return upload.fileId;
}
