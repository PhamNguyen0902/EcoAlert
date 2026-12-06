import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT_DIR = path.resolve(__dirname, '..');
const ENV_PATH = path.join(ROOT_DIR, '.env');

function loadRootEnv(filePath) {
  const parsed = {};
  if (!fs.existsSync(filePath)) return parsed;
  const content = fs.readFileSync(filePath, 'utf8');
  for (const rawLine of content.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    const eqIndex = line.indexOf('=');
    if (eqIndex <= 0) continue;
    const key = line.slice(0, eqIndex).trim();
    let value = line.slice(eqIndex + 1).trim();
    if (
      (value.startsWith('"') && value.endsWith('"')) ||
      (value.startsWith("'") && value.endsWith("'"))
    ) {
      value = value.slice(1, -1);
    }
    parsed[key] = value;
  }
  return parsed;
}

async function uploadFile(s3, bucket, key, localPath, contentType = 'application/octet-stream') {
  const { PutObjectCommand } = require(
    path.join(ROOT_DIR, 'backend/media-service/node_modules/@aws-sdk/client-s3'),
  );
  const stat = fs.statSync(localPath);
  const sizeMb = (stat.size / (1024 * 1024)).toFixed(2);
  console.log(`Uploading ${path.relative(ROOT_DIR, localPath)} (${sizeMb} MB) -> s3://${bucket}/${key}`);

  const stream = fs.createReadStream(localPath);
  await s3.send(
    new PutObjectCommand({
      Bucket: bucket,
      Key: key,
      Body: stream,
      ContentLength: stat.size,
      ContentType: contentType,
    }),
  );
}

async function main() {
  const fileEnv = loadRootEnv(ENV_PATH);
  const region = process.env.AWS_REGION || fileEnv.AWS_REGION || 'ap-southeast-1';
  const accessKeyId = process.env.AWS_ACCESS_KEY_ID || fileEnv.AWS_ACCESS_KEY_ID;
  const secretAccessKey = process.env.AWS_SECRET_ACCESS_KEY || fileEnv.AWS_SECRET_ACCESS_KEY;
  const bucket = process.env.AWS_S3_BUCKET_NAME || fileEnv.AWS_S3_BUCKET_NAME;

  if (!accessKeyId || !secretAccessKey || !bucket) {
    throw new Error('Missing AWS_ACCESS_KEY_ID, AWS_SECRET_ACCESS_KEY, or AWS_S3_BUCKET_NAME');
  }

  const { S3Client, ListObjectsV2Command } = require(
    path.join(ROOT_DIR, 'backend/media-service/node_modules/@aws-sdk/client-s3'),
  );

  const s3 = new S3Client({
    region,
    credentials: { accessKeyId, secretAccessKey },
  });

  const modelFiles = [
    {
      localPath: path.join(ROOT_DIR, 'backend/vision-service/models/BEST_ECOALERT_YOLO11N.pt'),
      key: 'bootstrap/models/BEST_ECOALERT_YOLO11N.pt',
    },
    {
      localPath: path.join(ROOT_DIR, 'backend/vision-service/models/BEST_ASIAN_WASTE_YOLO11S.pt'),
      key: 'bootstrap/models/BEST_ASIAN_WASTE_YOLO11S.pt',
    },
  ];

  for (const item of modelFiles) {
    if (!fs.existsSync(item.localPath)) {
      throw new Error(`Missing local model file: ${item.localPath}`);
    }
    await uploadFile(s3, bucket, item.key, item.localPath);
  }

  const osrmDir = path.join(ROOT_DIR, 'data/osrm/hcm');
  const activeTxtPath = path.join(osrmDir, 'active.txt');
  if (!fs.existsSync(activeTxtPath)) {
    throw new Error(`Missing OSRM active.txt at ${activeTxtPath}`);
  }
  const activeRelPath = fs.readFileSync(activeTxtPath, 'utf8').trim();
  const activeGraphDir = path.join(osrmDir, activeRelPath);
  if (!fs.existsSync(activeGraphDir)) {
    throw new Error(`Missing OSRM graph directory at ${activeGraphDir}`);
  }

  const tempArchive = path.join(os.tmpdir(), `osrm-hcm-graph-${Date.now()}.tar.gz`);
  try {
    console.log(`Compressing OSRM graph (${activeRelPath})...`);
    execFileSync('tar', ['-czf', tempArchive, '-C', osrmDir, 'active.txt', activeRelPath], {
      stdio: 'inherit',
    });

    const tarList = execFileSync('tar', ['-tzf', tempArchive], { encoding: 'utf8' })
      .trim()
      .split(/\r?\n/);
    if (!tarList.some((entry) => entry === 'active.txt') || tarList.some((entry) => entry.includes('\\'))) {
      throw new Error(`Unexpected archive entry paths: ${tarList.slice(0, 5).join(', ')}`);
    }
    console.log(`Archive verified (${tarList.length} entries, sample: ${tarList.slice(0, 3).join(', ')})`);

    await uploadFile(s3, bucket, 'bootstrap/osrm/osrm-hcm-graph.tar.gz', tempArchive, 'application/gzip');
  } finally {
    if (fs.existsSync(tempArchive)) {
      fs.unlinkSync(tempArchive);
    }
  }

  const listed = await s3.send(
    new ListObjectsV2Command({
      Bucket: bucket,
      Prefix: 'bootstrap/',
    }),
  );

  console.log(`\n=== S3 Objects in s3://${bucket}/bootstrap/ ===`);
  for (const obj of listed.Contents || []) {
    const mb = ((obj.Size || 0) / (1024 * 1024)).toFixed(2);
    console.log(`  ${obj.Key} (${mb} MB)`);
  }
}

main().catch((err) => {
  console.error('Upload failed:', err instanceof Error ? err.message : String(err));
  process.exit(1);
});
