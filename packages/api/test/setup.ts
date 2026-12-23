import { S3Client, CreateBucketCommand } from '@aws-sdk/client-s3';
import { beforeAll } from 'vitest';

// Never run against a real database, Redis or bucket (packages/api/.env points at production)
for (const name of ['DATABASE_URL', 'REDIS_URL', 'S3_ENDPOINT']) {
  const value = process.env[name];
  if (!value || !/^[a-z+]+:\/\/([^@/]*@)?(localhost|127\.0\.0\.1)[:/]/.test(value)) {
    throw new Error(`${name} must point at localhost for tests`);
  }
}

process.env.ADMIN_TOKEN = 'test-admin-token';
process.env.LOG_LEVEL = 'silent';
process.env.TRUST_PROXY_HOPS = '1';

beforeAll(async () => {
  const s3 = new S3Client({ region: process.env.AWS_REGION, endpoint: process.env.S3_ENDPOINT, forcePathStyle: true });
  try {
    await s3.send(new CreateBucketCommand({ Bucket: process.env.S3_BUCKET }));
  } catch (error) {
    const name = (error as Error).name;
    if (name !== 'BucketAlreadyOwnedByYou' && name !== 'BucketAlreadyExists') throw error;
  }
});
