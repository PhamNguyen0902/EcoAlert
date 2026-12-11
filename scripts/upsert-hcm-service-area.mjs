import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT_DIR = path.resolve(__dirname, '..');
const ENV_PATH = path.join(ROOT_DIR, '.env');
const POLYGON_PATH = path.join(ROOT_DIR, 'backend', 'data', 'hcm-service-area.polygon.json');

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

async function main() {
  const fileEnv = loadRootEnv(ENV_PATH);
  const mongoUri =
    process.env.MONGO_URI_GIS ||
    fileEnv.MONGO_URI_GIS ||
    process.env.MONGO_URI_USER ||
    fileEnv.MONGO_URI_USER;

  if (!mongoUri) {
    console.error('Missing MONGO_URI_GIS in environment or .env');
    process.exit(1);
  }

  const parsedUrl = new URL(mongoUri);
  console.log(`Connecting to MongoDB host: ${parsedUrl.hostname}`);

  const geometry = JSON.parse(fs.readFileSync(POLYGON_PATH, 'utf8'));
  const mongoose = require(path.join(ROOT_DIR, 'backend/user-service/node_modules/mongoose'));

  let conn;
  try {
    conn = await mongoose.createConnection(mongoUri, { serverSelectionTimeoutMS: 8_000 }).asPromise();
    const userDb = conn.useDb('ecoalert-user-db').db;
    const gisDb = conn.useDb('ecoalert-gis-db').db;

    const officers = await userDb
      .collection('users')
      .find({ role: 'OFFICER', isActive: true, isDeleted: { $ne: true } })
      .project({ _id: 1, fullName: 1 })
      .toArray();

    const assignedOfficerIds = [...new Set(officers.map((u) => String(u._id).toLowerCase()))];
    if (assignedOfficerIds.length === 0) {
      throw new Error('No active OFFICER accounts found in ecoalert-user-db.users');
    }

    const now = new Date();
    const result = await gisDb.collection('serviceareas').updateOne(
      { code: 'HCM-ALL' },
      {
        $set: {
          code: 'HCM-ALL',
          name: 'Toàn TP. Hồ Chí Minh (Khu vực mặc định)',
          administrativeLevel: 'CUSTOM',
          geometry,
          assignedOfficerIds,
          isActive: true,
          priority: 1,
          updatedAt: now,
        },
        $setOnInsert: {
          createdAt: now,
          createdBy: '',
          updatedBy: '',
        },
      },
      { upsert: true },
    );

    console.log('Upsert result:', {
      matchedCount: result.matchedCount,
      modifiedCount: result.modifiedCount,
      upsertedCount: result.upsertedCount,
      assignedOfficerCount: assignedOfficerIds.length,
    });
  } finally {
    if (conn) {
      await conn.close();
    }
  }
}

main().catch((err) => {
  console.error('Upsert failed:', err instanceof Error ? err.message : String(err));
  process.exit(1);
});
