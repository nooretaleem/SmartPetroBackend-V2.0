const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');
const multer = require('multer');

function resolveBackupDir() {
  const raw = String(process.env.DB_BACKUP_DIR || process.env.BACKUP_DIR || '').trim().replace(/^["']|["']$/g, '');
  if (!raw) {
    return path.resolve(__dirname, '..', 'backups');
  }
  return path.isAbsolute(raw) ? raw : path.resolve(__dirname, '..', raw);
}

function getUploadTmpDir() {
  return path.resolve(resolveBackupDir(), '_uploads');
}

function ensureBackupDirs() {
  const backupDir = resolveBackupDir();
  const uploadTmpDir = getUploadTmpDir();
  if (!fs.existsSync(backupDir)) {
    fs.mkdirSync(backupDir, { recursive: true });
  }
  if (!fs.existsSync(uploadTmpDir)) {
    fs.mkdirSync(uploadTmpDir, { recursive: true });
  }
}

function resolveDbConfig() {
  const host = String(process.env.DB_HOST || '127.0.0.1').trim();
  const port = String(process.env.DB_PORT || '3306').trim();
  const user = String(process.env.DB_USER || 'root').trim();
  const password = process.env.DB_PASSWORD !== undefined ? String(process.env.DB_PASSWORD) : '';
  const database = String(process.env.DB_NAME || 'petroerp').trim();
  return { host, port, user, password, database };
}

function resolveMysqlBinary(binName) {
  const envKey = binName === 'mysqldump' ? 'MYSQLDUMP_PATH' : 'MYSQL_PATH';
  const configured = String(process.env[envKey] || '').trim().replace(/^["']|["']$/g, '');
  if (configured && fs.existsSync(configured)) {
    return configured;
  }
  if (process.platform === 'win32') {
    const candidates = [
      path.join('D:\\xampp\\mysql\\bin', `${binName}.exe`),
      path.join('C:\\xampp\\mysql\\bin', `${binName}.exe`)
    ];
    for (const candidate of candidates) {
      if (fs.existsSync(candidate)) {
        return candidate;
      }
    }
  }
  return binName;
}

function formatTimestamp(d = new Date()) {
  const pad = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}_${pad(d.getHours())}${pad(d.getMinutes())}${pad(d.getSeconds())}`;
}

function isAdminRequest(req) {
  const rawRole =
    req.headers['x-user-role'] ||
    req.headers['x-role'] ||
    req.body?.role ||
    req.query?.role ||
    '';
  const normalized = String(rawRole).trim().toLowerCase();
  return normalized === 'admin' || normalized === 'administrator' || normalized === '1';
}

exports.requireAdmin = (req, res, next) => {
  if (!isAdminRequest(req)) {
    return res.status(403).json({
      success: false,
      message: 'Forbidden: Admin privileges are required for Database Backup & Restore.'
    });
  }
  return next();
};

const storage = multer.diskStorage({
  destination: (_req, _file, cb) => {
    ensureBackupDirs();
    cb(null, getUploadTmpDir());
  },
  filename: (_req, file, cb) => {
    const safeName = path.basename(file.originalname || 'restore.sql').replace(/[^a-zA-Z0-9._-]/g, '_');
    cb(null, `${Date.now()}_${safeName}`);
  }
});

const upload = multer({
  storage,
  limits: { fileSize: 200 * 1024 * 1024 },
  fileFilter: (_req, file, cb) => {
    const ext = path.extname(String(file.originalname || '')).toLowerCase();
    if (ext !== '.sql') {
      const err = new Error('Only .sql backup files are allowed.');
      err.statusCode = 400;
      return cb(err);
    }
    return cb(null, true);
  }
});

exports.uploadSqlMiddleware = (req, res, next) => {
  upload.single('sqlFile')(req, res, (err) => {
    if (err) {
      return res.status(err.statusCode || 400).json({
        success: false,
        message: err.message || 'Invalid SQL file upload.'
      });
    }
    return next();
  });
};

function runMysqldumpToFile(outputFilePath) {
  return new Promise((resolve, reject) => {
    const { host, port, user, password, database } = resolveDbConfig();
    const bin = resolveMysqlBinary('mysqldump');
    const args = [
      `--host=${host}`,
      `--port=${port}`,
      `--user=${user}`,
      '--single-transaction',
      '--quick',
      '--routines',
      '--triggers',
      database
    ];

    const env = { ...process.env };
    if (password !== '') {
      env.MYSQL_PWD = password;
    } else {
      delete env.MYSQL_PWD;
    }

    const outStream = fs.createWriteStream(outputFilePath);
    const child = spawn(bin, args, { env, windowsHide: true });
    let stderr = '';

    child.stdout.pipe(outStream);
    child.stderr.on('data', (chunk) => {
      stderr += chunk.toString();
    });

    child.on('error', (err) => {
      outStream.destroy();
      try { if (fs.existsSync(outputFilePath)) fs.unlinkSync(outputFilePath); } catch (_) {}
      reject(new Error(`Failed to start mysqldump (${bin}): ${err.message}`));
    });

    child.on('close', (code) => {
      outStream.end(() => {
        if (code !== 0) {
          try { if (fs.existsSync(outputFilePath)) fs.unlinkSync(outputFilePath); } catch (_) {}
          return reject(new Error(`mysqldump exited with code ${code}: ${stderr.trim() || 'Unknown error'}`));
        }
        return resolve(outputFilePath);
      });
    });
  });
}

function runMysqlRestoreFromFile(inputFilePath) {
  return new Promise((resolve, reject) => {
    const { host, port, user, password, database } = resolveDbConfig();
    const bin = resolveMysqlBinary('mysql');
    const args = [
      `--host=${host}`,
      `--port=${port}`,
      `--user=${user}`,
      database
    ];

    const env = { ...process.env };
    if (password !== '') {
      env.MYSQL_PWD = password;
    } else {
      delete env.MYSQL_PWD;
    }

    const child = spawn(bin, args, { env, windowsHide: true });
    let stderr = '';

    child.stderr.on('data', (chunk) => {
      stderr += chunk.toString();
    });

    child.on('error', (err) => {
      reject(new Error(`Failed to start mysql (${bin}): ${err.message}`));
    });

    child.on('close', (code) => {
      if (code !== 0) {
        return reject(new Error(`mysql restore exited with code ${code}: ${stderr.trim() || 'Unknown error'}`));
      }
      return resolve();
    });

    const inStream = fs.createReadStream(inputFilePath);
    inStream.on('error', (err) => {
      child.kill();
      reject(err);
    });
    inStream.pipe(child.stdin);
  });
}

// GET /api/db-backup/list
exports.listBackups = async (_req, res) => {
  try {
    ensureBackupDirs();
    const backupDir = resolveBackupDir();
    const entries = fs.readdirSync(backupDir, { withFileTypes: true });
    const backups = entries
      .filter((e) => e.isFile() && e.name.toLowerCase().endsWith('.sql'))
      .map((e) => {
        const fullPath = path.join(backupDir, e.name);
        const stat = fs.statSync(fullPath);
        return {
          filename: e.name,
          sizeBytes: stat.size,
          createdAt: stat.mtime.toISOString(),
          isPreRestore: e.name.toLowerCase().includes('pre_restore')
        };
      })
      .sort((a, b) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime());

    return res.status(200).json({ success: true, backups });
  } catch (err) {
    console.error('listBackups error:', err);
    return res.status(500).json({ success: false, message: err.message || 'Failed to list backups.' });
  }
};

// POST /api/db-backup/create
exports.createBackup = async (_req, res) => {
  try {
    ensureBackupDirs();
    const { database } = resolveDbConfig();
    const filename = `${database}_backup_${formatTimestamp()}.sql`;
    const fullPath = path.join(resolveBackupDir(), filename);

    await runMysqldumpToFile(fullPath);
    const stat = fs.statSync(fullPath);

    return res.status(201).json({
      success: true,
      message: `Backup "${filename}" created successfully.`,
      backup: {
        filename,
        sizeBytes: stat.size,
        createdAt: stat.mtime.toISOString(),
        isPreRestore: false
      }
    });
  } catch (err) {
    console.error('createBackup error:', err);
    return res.status(500).json({ success: false, message: err.message || 'Failed to create database backup.' });
  }
};

// GET /api/db-backup/download/:filename
exports.downloadBackup = async (req, res) => {
  try {
    ensureBackupDirs();
    const safeFilename = path.basename(String(req.params.filename || '').trim());
    if (!safeFilename || !safeFilename.toLowerCase().endsWith('.sql')) {
      return res.status(400).json({ success: false, message: 'Invalid backup filename.' });
    }
    const fullPath = path.join(resolveBackupDir(), safeFilename);
    if (!fs.existsSync(fullPath)) {
      return res.status(404).json({ success: false, message: 'Backup file not found.' });
    }
    return res.download(fullPath, safeFilename);
  } catch (err) {
    console.error('downloadBackup error:', err);
    return res.status(500).json({ success: false, message: err.message || 'Failed to download backup.' });
  }
};

// POST /api/db-backup/restore
exports.restoreBackup = async (req, res) => {
  const uploadedPath = req.file?.path;
  try {
    if (!uploadedPath || !fs.existsSync(uploadedPath)) {
      return res.status(400).json({ success: false, message: 'Please upload a valid .sql backup file.' });
    }

    ensureBackupDirs();
    const { database } = resolveDbConfig();
    const safetyBackupFilename = `${database}_pre_restore_${formatTimestamp()}.sql`;
    const safetyBackupPath = path.join(resolveBackupDir(), safetyBackupFilename);

    // 1. Automatic pre-restore safety backup
    await runMysqldumpToFile(safetyBackupPath);

    // 2. Restore uploaded .sql via mysql stdin
    await runMysqlRestoreFromFile(uploadedPath);

    return res.status(200).json({
      success: true,
      message: `Database restored successfully. Automatic safety backup saved as "${safetyBackupFilename}".`,
      safetyBackupFilename
    });
  } catch (err) {
    console.error('restoreBackup error:', err);
    return res.status(500).json({ success: false, message: err.message || 'Failed to restore database.' });
  } finally {
    if (uploadedPath && fs.existsSync(uploadedPath)) {
      try { fs.unlinkSync(uploadedPath); } catch (_) {}
    }
  }
};

