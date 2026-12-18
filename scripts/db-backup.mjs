import { execFile, spawn } from 'node:child_process';
import { createHash, X509Certificate } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { appendFile, mkdtemp, rm, stat, writeFile } from 'node:fs/promises';
import { connect } from 'node:net';
import { devNull, tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import { setTimeout as delay } from 'node:timers/promises';

const run = promisify(execFile);
const coreTables = [
  'products', 'stores', 'inventory', 'material_library',
  'settlements_v2', 'settlement_lines_v2',
];
const bucket = 'backups';
const pgClientDirectory = '/usr/lib/postgresql';
const defaultDbCa = fileURLToPath(new URL('./supabase-db-ca.pem', import.meta.url));
const auxiliaryArchives = [
  { file: 'auth-data.dump', schema: 'auth', tables: ['users', 'identities'] },
  { file: 'storage-metadata.dump', schema: 'storage', tables: ['buckets', 'objects'] },
];

function classifyDatabaseError(error) {
  const message = String(error.stderr ?? '');
  if (/tenant\s*[/ ]\s*user not found|tenant or user not found/i.test(message)) {
    return { label: 'Supabase pooler could not find the project/user pair.', retry: false };
  }
  if (/password authentication failed|no password supplied|permission denied/i.test(message)) {
    return { label: 'Database credentials or permissions were rejected.', retry: false };
  }
  if (/certificate|version mismatch/i.test(message)) {
    return { label: 'Database TLS verification or PostgreSQL version check failed.', retry: false };
  }
  const retry = /timeout expired|connection timed out|connection refused|server closed the connection|connection reset|temporary failure in name resolution|could not receive data from server/i.test(message);
  return { label: retry ? 'Temporary database connection failure.' : 'PostgreSQL command failed.', retry };
}

async function withDatabaseRetries(operation) {
  for (let attempt = 1; ; attempt += 1) {
    try {
      return await operation();
    } catch (error) {
      if (error instanceof BackupError) throw error;
      const { label, retry } = classifyDatabaseError(error);
      if (!retry || attempt === 3) throw new BackupError(label);
      console.warn('Temporary database connection failure. Retrying.');
      await delay(attempt * 5000);
    }
  }
}

class BackupError extends Error {}

function projectRef(ref) {
  if (!/^[a-z0-9]{20}$/.test(ref ?? '')) {
    throw new BackupError('Set BACKUP_SOURCE_PROJECT_REF from the current production project.');
  }
  return ref;
}

async function checkDirectIpv6(ref) {
  const status = await new Promise(resolve => {
    const socket = connect({ host: 'db.' + ref + '.supabase.co', port: 5432, family: 6 });
    const finish = result => {
      socket.destroy();
      resolve(result);
    };
    socket.once('connect', () => finish('reachable'));
    socket.once('timeout', () => finish('timeout'));
    socket.once('error', error => {
      const dnsUnavailable = ['ENOTFOUND', 'ENODATA', 'EAI_AGAIN'].includes(error.code);
      finish(dnsUnavailable ? 'IPv6 DNS unavailable' : 'connection failed');
    });
    socket.setTimeout(5000);
  });
  console.log('Direct PostgreSQL over IPv6 from this runner: ' + status + '.');
}

function sourceConnection(settings) {
  const ref = projectRef(settings.BACKUP_SOURCE_PROJECT_REF);
  let source;
  let username;
  let password;
  try {
    source = new URL(settings.DATABASE_URL_DIRECT);
    username = decodeURIComponent(source.username);
    password = decodeURIComponent(source.password);
  } catch {
    throw new BackupError('Set DATABASE_URL_DIRECT from the current Supabase Connect dialog.');
  }

  const direct = source.hostname === 'db.' + ref + '.supabase.co' && username === 'postgres';
  const sessionPooler = /^aws-\d+-[a-z0-9-]+\.pooler\.supabase\.com$/.test(source.hostname)
    && username === 'postgres.' + ref;
  const unsupportedOptions = [...source.searchParams.keys()].some(key => key !== 'sslmode');
  if (!['postgres:', 'postgresql:'].includes(source.protocol)
    || !['', '5432'].includes(source.port) || source.pathname !== '/postgres'
    || !password || /[\u0000\r\n]/.test(password)
    || source.hash || unsupportedOptions || !(direct || sessionPooler)) {
    throw new BackupError('Database source must match production using Supabase direct or session pooler on port 5432.');
  }

  return {
    ...childEnvironment(),
    PGHOST: source.hostname,
    PGPORT: '5432',
    PGDATABASE: 'postgres',
    PGUSER: username,
    PGPASSWORD: password,
    PGSSLMODE: 'verify-full',
    PGSSLROOTCERT: settings.BACKUP_CA_FILE || defaultDbCa,
    PGCONNECT_TIMEOUT: '15',
    PGOPTIONS: '-c default_transaction_read_only=on',
    LC_ALL: 'C',
  };
}

function childEnvironment() {
  const allowed = ['PATH', 'HOME', 'USERPROFILE', 'SystemRoot', 'WINDIR', 'TEMP', 'TMP'];
  return Object.fromEntries(Object.entries(process.env).filter(([key]) => allowed.includes(key)));
}

async function getDatabaseVersion(psql, env) {
  return withDatabaseRetries(async () => {
    const { stdout } = await run(psql, ['-XAtw', '-v', 'ON_ERROR_STOP=1', '-c',
      "SELECT current_setting('server_version_num')"], { env });
    const serverVersion = Number(stdout.trim());
    if (!Number.isInteger(serverVersion) || serverVersion < 170000 || serverVersion >= 190000) {
      throw new BackupError('Unexpected server version. Review the backup PostgreSQL clients.');
    }
    return serverVersion;
  });
}

async function inSnapshot(psql, env, operation) {
  const child = spawn(psql, ['-XAtw', '-v', 'ON_ERROR_STOP=1'], { env, stdio: 'pipe' });
  const lines = createInterface({ input: child.stdout });
  let stderr = '';
  child.stderr.setEncoding('utf8').on('data', chunk => { stderr = (stderr + chunk).slice(-16000); });
  child.stdin.on('error', () => {});
  const finished = new Promise(resolve => {
    child.once('error', () => resolve(false));
    child.once('close', code => resolve(code === 0));
  });
  child.stdin.write('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY;\nSELECT pg_export_snapshot();\n');

  try {
    for await (const snapshot of lines) {
      if (/^[0-9A-F]+-[0-9A-F]+-[0-9]+$/i.test(snapshot)) {
        return await operation(snapshot);
      }
    }
    await finished;
    throw Object.assign(new Error('Snapshot could not be opened.'), { stderr });
  } finally {
    child.stdin.end('ROLLBACK;\n\\q\n');
    await finished;
    lines.close();
  }
}

async function digest(file) {
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(file)) hash.update(chunk);
  return hash.digest('hex');
}

async function checkArchive(pgRestore, file, schema, tables, hasDefinitions) {
  const { stdout } = await run(pgRestore, ['--list', file], { env: childEnvironment() });
  const lines = stdout.split(/\r?\n/);
  for (const table of tables) {
    const data = ' TABLE DATA ' + schema + ' ' + table + ' ';
    const definition = ' TABLE ' + schema + ' ' + table + ' ';
    if (!lines.some(line => line.includes(data)) ||
      (hasDefinitions && !lines.some(line => line.includes(definition)))) {
      throw new BackupError('Archive does not contain required table data for ' + schema + '.' + table + '.');
    }
  }
  await run(pgRestore, ['--exit-on-error', '--file', devNull, file], { env: childEnvironment() });
  return {
    policies: lines.filter(line => line.includes(' POLICY public ')).length,
    functions: lines.filter(line => line.includes(' FUNCTION public ')).length,
  };
}

export async function createArchives({ env, directory, psql, pgDump, pgRestore, serverVersion }) {
  return withDatabaseRetries(() => inSnapshot(psql, env, async snapshot => {
    const archives = [
      { file: 'public.dump', schema: 'public', tables: coreTables },
      ...auxiliaryArchives,
    ];
    const startedAt = new Date().toISOString();
    const entries = [];
    for (const archive of archives) {
      const path = join(directory, archive.file);
      const hasDefinitions = archive.schema === 'public';
      const selection = hasDefinitions
        ? ['--schema=public']
        : ['--data-only', ...archive.tables.map(table => '--table=' + archive.schema + '.' + table)];
      await run(pgDump, ['--no-password', '--format=custom', '--lock-wait-timeout=15000',
        '--snapshot=' + snapshot, '--file', path, ...selection], { env });
      const scope = await checkArchive(pgRestore, path, archive.schema, archive.tables, hasDefinitions);
      entries.push({ ...archive, ...scope, sha256: await digest(path), bytes: (await stat(path)).size });
    }

    const manifest = { version: 1, startedAt, finishedAt: new Date().toISOString(), serverVersion, archives: entries };
    await writeFile(join(directory, 'manifest.json'), JSON.stringify(manifest, null, 2) + '\n');
    return manifest;
  }));
}

function validateCertificate(pem) {
  try {
    if (!/^-----BEGIN CERTIFICATE-----[A-Za-z0-9+=/\r\n]+-----END CERTIFICATE-----$/.test(pem)) throw new Error();
    const certificate = new X509Certificate(pem);
    const now = Date.now();
    if (certificate.publicKey.asymmetricKeyType !== 'rsa'
      || certificate.publicKey.asymmetricKeyDetails.modulusLength < 2048
      || Date.parse(certificate.validFrom) > now || Date.parse(certificate.validTo) <= now) throw new Error();
  } catch {
    throw new BackupError('BACKUP_RECIPIENT_CERT must contain one valid RSA public certificate.');
  }
}

export async function encryptArchives(directory, pem, output, openssl = 'openssl') {
  validateCertificate(pem);
  const certPath = join(directory, 'recipient.pem');
  const tarPath = join(directory, 'snapshot.tar');
  await writeFile(certPath, pem + '\n');
  const env = childEnvironment();
  await run('tar', ['-cf', tarPath, '-C', directory, 'manifest.json', 'public.dump',
    ...auxiliaryArchives.map(archive => archive.file)], { env });
  await run(openssl, ['cms', '-encrypt', '-binary', '-stream', '-aes-256-gcm',
    '-in', tarPath, '-out', output, '-outform', 'DER', '-recip', certPath,
    '-keyopt', 'rsa_padding_mode:oaep', '-keyopt', 'rsa_oaep_md:sha256'], { env });
}

function storageConnection(settings) {
  const origin = settings.SUPABASE_URL?.replace(/\/$/, '');
  const key = settings.SUPABASE_SERVICE_ROLE_KEY;
  if (origin !== 'https://' + settings.BACKUP_SOURCE_PROJECT_REF + '.supabase.co' || !key) {
    throw new BackupError('Backup Storage must be configured for the verified production project.');
  }
  const headers = { apikey: key };
  if (key.startsWith('eyJ')) headers.Authorization = 'Bearer ' + key;
  return { origin, headers };
}

async function privateBucket(storage) {
  const response = await fetch(storage.origin + '/storage/v1/bucket/' + bucket, {
    headers: storage.headers, redirect: 'error', signal: AbortSignal.timeout(15000),
  });
  if (!response.ok) throw new BackupError('Backup bucket settings could not be verified.');
  const metadata = await response.json();
  if (metadata.public !== false) throw new BackupError('Upload blocked because the backup bucket is not private.');
  return metadata.file_size_limit;
}

async function uploadBackup(storage, bucketLimit, name, file, size) {
  if (!size || (Number.isFinite(bucketLimit) && size > bucketLimit)) {
    throw new BackupError('Encrypted file is empty or exceeds the bucket file-size limit.');
  }
  const path = '/storage/v1/object/';
  const target = storage.origin + path + bucket + '/' + name;
  const uploaded = await fetch(target, {
    method: 'POST', body: createReadStream(file), duplex: 'half', redirect: 'error',
    headers: { ...storage.headers, 'Content-Type': 'application/octet-stream',
      'Content-Length': String(size), 'x-upsert': 'false' },
    signal: AbortSignal.timeout(240000),
  });
  await uploaded.body?.cancel();
  if (!uploaded.ok) throw new BackupError('Encrypted upload did not succeed (HTTP ' + uploaded.status + ').');
  const stored = await fetch(storage.origin + path + 'authenticated/' + bucket + '/' + name, {
    method: 'HEAD', headers: storage.headers, redirect: 'error', signal: AbortSignal.timeout(20000),
  });
  if (!stored.ok || Number(stored.headers.get('content-length')) !== size) {
    throw new BackupError('Encrypted upload was accepted but stored size could not be verified.');
  }
  const publicCheck = await fetch(storage.origin + path + 'public/' + bucket + '/' + name, {
    method: 'HEAD', redirect: 'error', signal: AbortSignal.timeout(20000),
  });
  if (![400, 401, 403, 404].includes(publicCheck.status)) {
    throw new BackupError('The public URL did not return an access denial after encrypted upload.');
  }
}

async function main(mode) {
  if (mode === 'ipv6') {
    await checkDirectIpv6(projectRef(process.env.BACKUP_SOURCE_PROJECT_REF));
    return;
  }
  if (!['health', 'preflight', 'backup'].includes(mode)) throw new BackupError('Invalid backup mode.');
  const directory = await mkdtemp(join(process.env.RUNNER_TEMP || tmpdir(), 'stock-backup-'));
  try {
    const ca = process.env.BACKUP_DB_CA_CERT?.trim();
    const caFile = ca ? join(directory, 'supabase-ca.pem') : undefined;
    if (caFile) await writeFile(caFile, ca + '\n');
    const env = sourceConnection({ ...process.env, BACKUP_CA_FILE: caFile });
    const psql = mode === 'health' ? 'psql' : join(pgClientDirectory, '18/bin/psql');
    const databaseVersion = await getDatabaseVersion(psql, env);
    const major = Math.floor(databaseVersion / 10000);
    console.log('Production database answered a read-only query. PostgreSQL major: ' + major);
    if (mode === 'health') return;

    const storage = storageConnection(process.env);
    const limit = await privateBucket(storage);
    const certificate = process.env.BACKUP_RECIPIENT_CERT?.trim() ?? '';
    validateCertificate(certificate);
    if (mode === 'preflight') {
      console.log('Private backup bucket and encryption certificate were verified. No dump was created.');
      return;
    }

    const client = join(pgClientDirectory, String(major), 'bin');
    const manifest = await createArchives({ env, directory, serverVersion: databaseVersion,
      psql: join(client, 'psql'), pgDump: join(client, 'pg_dump'), pgRestore: join(client, 'pg_restore') });
    const runId = process.env.GITHUB_RUN_ID;
    const attempt = process.env.GITHUB_RUN_ATTEMPT;
    if (!/^\d+$/.test(runId ?? '') || !/^\d+$/.test(attempt ?? '')) throw new BackupError('Missing Actions run identity.');
    const stamp = manifest.startedAt.slice(0, 19).replace(/:/g, '') + 'Z';
    const name = 'db-' + stamp + '-' + runId + '-' + attempt + '.tar.cms';
    const file = join(directory, name);
    await encryptArchives(directory, certificate, file);
    const { size } = await stat(file);
    const checksum = await digest(file);
    await uploadBackup(storage, limit, name, file, size);
    const publicArchive = manifest.archives[0];
    const summary = 'Encrypted backup stored and checked: ' + bucket + '/' + name + '\n'
      + 'Completed (UTC): ' + new Date().toISOString() + '\n'
      + 'Encrypted bytes: ' + size + '\nSHA-256: ' + checksum + '\n'
      + 'Public policies: ' + publicArchive.policies + ' | Functions: ' + publicArchive.functions + '\n';
    console.log(summary.trimEnd());
    if (process.env.GITHUB_STEP_SUMMARY) await appendFile(process.env.GITHUB_STEP_SUMMARY, '## DB Backup\n\n' + summary);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main(process.argv[2]).catch(error => {
    console.error(error instanceof BackupError ? error.message : 'Backup operation failed. Details suppressed to protect credentials.');
    process.exitCode = 1;
  });
}
