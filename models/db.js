const mysql = require('mysql2');

const isVercel = process.env.VERCEL === '1' || !!process.env.VERCEL_ENV;
const globalPoolKey = '__polMysqlPoolPromise';
const globalPoolLogKey = '__polMysqlPoolLogged';

const dbConfig = {
  host: process.env.DB_HOST,
  user: process.env.DB_USER,
  password: process.env.DB_PASSWORD,
  database: process.env.DB_NAME,
  port: Number(process.env.DB_PORT || 3306),
};

if (!globalThis[globalPoolKey]) {
  const useSsl = String(process.env.DB_SSL || '').trim().toLowerCase() === 'true';

  const poolConfig = {
    ...dbConfig,
    waitForConnections: true,
    connectionLimit: isVercel ? 4 : 20,
    maxIdle: isVercel ? 2 : 5,
    idleTimeout: 30000,
    queueLimit: 0,
    connectTimeout: 15000,
    namedPlaceholders: true,
    enableKeepAlive: true,
    keepAliveInitialDelay: 10000,
    ...(useSsl ? { ssl: { rejectUnauthorized: false } } : {}),
  };

  const rawPool = mysql.createPool(poolConfig);

  rawPool.on('error', (err) => {
    const ignorable = ['ECONNRESET', 'PROTOCOL_CONNECTION_LOST', 'EPIPE', 'ETIMEDOUT'].includes(err.code);
    if (ignorable) {
      console.warn(`MySQL pool notice: ${err.code}`);
    } else {
      console.error('MySQL pool error:', err.message);
    }
  });

  rawPool.on('connection', (conn) => {
    conn.on('error', (err) => {
      console.warn('MySQL connection notice:', err.code || err.message);
    });
  });

  globalThis[globalPoolKey] = rawPool.promise();

  if (!globalThis[globalPoolLogKey]) {
    console.log('MySQL Pool Init:', {
      host: poolConfig.host,
      port: poolConfig.port,
      database: poolConfig.database,
      ssl: Boolean(poolConfig.ssl),
      isVercel,
    });
    globalThis[globalPoolLogKey] = true;
  }
}

module.exports = globalThis[globalPoolKey];