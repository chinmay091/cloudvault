import crypto from 'crypto';
import { Readable } from 'stream';
import { S3Client, GetObjectCommand, DeleteObjectCommand } from '@aws-sdk/client-s3';

/**
 * S3 / R2 access for the worker (same env vars as the API)
 */

let s3Client: S3Client | null = null;

function getS3Client(): S3Client {
  if (!s3Client) {
    const endpoint = process.env.S3_ENDPOINT;
    s3Client = new S3Client({
      region: process.env.AWS_REGION || 'ap-south-1',
      ...(endpoint && { endpoint, forcePathStyle: true }),
    });
  }
  return s3Client;
}

const HEAD_BYTES = 4096;

/**
 * Stream an object and compute its SHA-256 and byte count.
 * Also returns its first bytes, for checking the file type.
 */
export async function hashObject(
  bucket: string,
  key: string
): Promise<{ checksum: string; bytes: number; head: Buffer }> {
  const res = await getS3Client().send(new GetObjectCommand({ Bucket: bucket, Key: key }));
  const hash = crypto.createHash('sha256');
  let bytes = 0;
  let head = Buffer.alloc(0);

  for await (const chunk of res.Body as Readable) {
    hash.update(chunk);
    if (head.length < HEAD_BYTES) {
      head = Buffer.concat([head, chunk.subarray(0, HEAD_BYTES - head.length)]);
    }
    bytes += chunk.length;
  }

  return { checksum: hash.digest('hex'), bytes, head };
}

/**
 * Read at most the first `maxBytes` of an object into memory
 */
export async function readObject(bucket: string, key: string, maxBytes: number): Promise<Uint8Array> {
  const res = await getS3Client().send(
    new GetObjectCommand({ Bucket: bucket, Key: key, Range: `bytes=0-${maxBytes - 1}` })
  );
  return res.Body!.transformToByteArray();
}

/**
 * Delete an object (succeeds if it does not exist)
 */
export async function deleteObject(bucket: string, key: string): Promise<void> {
  await getS3Client().send(new DeleteObjectCommand({ Bucket: bucket, Key: key }));
}
