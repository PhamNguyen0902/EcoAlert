import fs from 'node:fs';
import path from 'node:path';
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

function maskUrl(raw) {
  try {
    const parsed = new URL(raw);
    const pathPart = parsed.pathname && parsed.pathname !== '/' ? parsed.pathname : '';
    const portPart = parsed.port ? `:${parsed.port}` : '';
    return `${parsed.protocol}//${parsed.hostname}${portPart}${pathPart}`;
  } catch {
    return '<invalid-url>';
  }
}

function isLocalHost(hostname) {
  return ['localhost', '127.0.0.1', '::1', 'redis', 'rabbitmq', 'mongodb'].includes(hostname.toLowerCase());
}

async function verifyRedis(redisUrl) {
  console.log('\n[1/3] Checking Redis (Upstash)...');
  if (!redisUrl) {
    console.error('  FAIL: REDIS_URL is missing in environment and .env');
    return false;
  }

  let parsed;
  try {
    parsed = new URL(redisUrl);
  } catch {
    console.error('  FAIL: REDIS_URL is not a valid URL');
    return false;
  }

  console.log(`  Target: ${maskUrl(redisUrl)}`);
  if (isLocalHost(parsed.hostname)) {
    console.warn(`  WARN: Host "${parsed.hostname}" is local, not Upstash cloud.`);
  }
  if (parsed.hostname.endsWith('upstash.io') && parsed.protocol !== 'rediss:') {
    console.warn('  WARN: Upstash requires TLS — protocol should be "rediss://" instead of "redis://".');
  }

  const Redis = require(path.join(ROOT_DIR, 'backend/api-gateway/node_modules/ioredis'));
  const client = new Redis(redisUrl, {
    connectTimeout: 10_000,
    maxRetriesPerRequest: 1,
    enableOfflineQueue: true,
    retryStrategy: () => null,
  });

  client.on('error', () => {
    // Handled by awaiting commands below; prevent unhandled error noise.
  });

  const testKey = 'ecoalert:cloud_verify';
  try {
    const pong = await client.ping();
    if (pong !== 'PONG') {
      throw new Error(`Unexpected PING reply: ${pong}`);
    }
    await client.setex(testKey, 30, 'ok');
    const fetched = await client.get(testKey);
    if (fetched !== 'ok') {
      throw new Error(`Expected GET "${testKey}" to return "ok", got "${fetched}"`);
    }
    await client.del(testKey);
    console.log('  PASS: PING -> PONG, SETEX/GET/DEL succeeded.');
    return true;
  } catch (err) {
    console.error(`  FAIL: ${err instanceof Error ? err.message : String(err)}`);
    return false;
  } finally {
    try {
      await client.quit();
    } catch {
      client.disconnect();
    }
  }
}

async function verifyRabbitMQ(rabbitUrl) {
  console.log('\n[2/3] Checking RabbitMQ / LavinMQ (CloudAMQP)...');
  if (!rabbitUrl) {
    console.error('  FAIL: RABBITMQ_URL is missing in environment and .env');
    return false;
  }

  let parsed;
  try {
    parsed = new URL(rabbitUrl);
  } catch {
    console.error('  FAIL: RABBITMQ_URL is not a valid URL');
    return false;
  }

  console.log(`  Target: ${maskUrl(rabbitUrl)}`);
  if (isLocalHost(parsed.hostname)) {
    console.warn(`  WARN: Host "${parsed.hostname}" is local, not CloudAMQP cloud.`);
  }

  const amqp = require(path.join(ROOT_DIR, 'backend/alert-service/node_modules/amqplib'));
  const tempQueue = 'ecoalert_cloud_verify_tmp';
  let connection;
  let channel;

  try {
    connection = await amqp.connect(rabbitUrl, { timeout: 10_000 });
    connection.on('error', () => {});
    channel = await connection.createConfirmChannel();
    channel.on('error', () => {});

    await channel.assertExchange('ecoalert_exchange', 'topic', { durable: true });
    await channel.assertExchange('ecoalert_dlx', 'direct', { durable: true });
    await channel.assertQueue(tempQueue, {
      durable: false,
      autoDelete: true,
      arguments: {
        'x-dead-letter-exchange': 'ecoalert_dlx',
        'x-dead-letter-routing-key': tempQueue,
      },
    });

    await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('Publish confirm timed out')), 5_000);
      channel.publish(
        'ecoalert_exchange',
        'cloud.verify',
        Buffer.from(JSON.stringify({ check: 'cloud-infra', ts: new Date().toISOString() })),
        { persistent: false },
        (err) => {
          clearTimeout(timer);
          if (err) reject(err);
          else resolve();
        },
      );
    });

    await channel.deleteQueue(tempQueue);
    console.log('  PASS: Connected, asserted exchanges + DLX queue, and confirmed publish.');
    return true;
  } catch (err) {
    console.error(`  FAIL: ${err instanceof Error ? err.message : String(err)}`);
    return false;
  } finally {
    try {
      if (channel) await channel.close();
    } catch {}
    try {
      if (connection) await connection.close();
    } catch {}
  }
}

async function verifyMongo(mongoUrl) {
  console.log('\n[3/3] Checking MongoDB (Atlas)...');
  if (!mongoUrl) {
    console.error('  FAIL: MONGO_URI_GIS / MONGO_URI_USER is missing in environment and .env');
    return false;
  }

  let parsed;
  try {
    parsed = new URL(mongoUrl);
  } catch {
    console.error('  FAIL: MongoDB URI is not a valid URL');
    return false;
  }

  console.log(`  Target: ${maskUrl(mongoUrl)}`);
  if (isLocalHost(parsed.hostname)) {
    console.warn(`  WARN: Host "${parsed.hostname}" is local, not MongoDB Atlas.`);
  }

  const mongoose = require(path.join(ROOT_DIR, 'backend/user-service/node_modules/mongoose'));
  let conn;
  try {
    conn = await mongoose.createConnection(mongoUrl, { serverSelectionTimeoutMS: 8_000 }).asPromise();
    const ping = await conn.db.admin().ping();
    if (!ping || ping.ok !== 1) {
      throw new Error('Unexpected MongoDB ping response');
    }
    const gisDb = conn.useDb('ecoalert-gis-db').db;
    const areaCount = await gisDb.collection('serviceareas').countDocuments();
    console.log(`  PASS: Ping OK, ecoalert-gis-db.serviceareas count = ${areaCount}.`);
    return true;
  } catch (err) {
    console.error(`  FAIL: ${err instanceof Error ? err.message : String(err)}`);
    return false;
  } finally {
    try {
      if (conn) await conn.close();
    } catch {}
  }
}

async function main() {
  const fileEnv = loadRootEnv(ENV_PATH);
  const redisUrl = process.env.REDIS_URL || fileEnv.REDIS_URL;
  const rabbitUrl = process.env.RABBITMQ_URL || fileEnv.RABBITMQ_URL;
  const mongoUrl = process.env.MONGO_URI_GIS || fileEnv.MONGO_URI_GIS || process.env.MONGO_URI_USER || fileEnv.MONGO_URI_USER;

  const redisOk = await verifyRedis(redisUrl);
  const rabbitOk = await verifyRabbitMQ(rabbitUrl);
  const mongoOk = await verifyMongo(mongoUrl);

  console.log('\n=== Summary ===');
  console.log(`  Redis (Upstash)      : ${redisOk ? 'OK' : 'FAILED'}`);
  console.log(`  RabbitMQ (CloudAMQP) : ${rabbitOk ? 'OK' : 'FAILED'}`);
  console.log(`  MongoDB (Atlas)      : ${mongoOk ? 'OK' : 'FAILED'}`);

  process.exit(redisOk && rabbitOk && mongoOk ? 0 : 1);
}

main().catch((err) => {
  console.error('Unexpected error:', err);
  process.exit(1);
});
