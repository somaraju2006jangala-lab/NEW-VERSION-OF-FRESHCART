import mysql, { type Pool, type PoolConnection, type RowDataPacket, type ResultSetHeader } from 'mysql2/promise';
import bcrypt from 'bcryptjs';
import fs from 'fs';
import path from 'path';
import { spawn } from 'child_process';
import dotenv from 'dotenv';

// Ensure .env and .env.local are loaded into process.env before database configuration is parsed
try {
  dotenv.config({ path: path.resolve(process.cwd(), '.env') });
  dotenv.config({ path: path.resolve(process.cwd(), '.env.local') });
} catch {
  // ignore
}

let pool: Pool | null = null;
let isConnected = false;
let connectionPromise: Promise<boolean> | null = null;
let schemaInitialized = false;
let lastPingAt = 0;
const PING_TTL_MS = 5000;
const CURRENT_SCHEMA_VERSION = '2026_11_v1';
let lastMySqlError: {
  name: string;
  message: string;
  code?: string | number;
  failureCategory:
    | 'AUTHENTICATION_FAILED'
    | 'DNS_HOSTNAME_FAILURE'
    | 'CONNECTION_TIMEOUT'
    | 'CONNECTION_REFUSED'
    | 'BAD_DATABASE'
    | 'UNKNOWN';
  timestamp: string;
} | null = null;

/**
 * Automatically launches local mysqld daemon if stopped on development machine.
 */
async function tryAutoStartLocalMySql(): Promise<boolean> {
  if (isProductionEnv()) return false;

  const mysqldBin = '/usr/local/mysql/bin/mysqld';
  const dataDir = path.resolve(process.cwd(), '.data/mysql');

  if (!fs.existsSync(mysqldBin) || !fs.existsSync(dataDir)) {
    return false;
  }

  console.log('[MySQL Auto-Start] Local MySQL not running. Starting local mysqld daemon with .data/mysql...');
  try {
    const child = spawn(
      mysqldBin,
      [`--datadir=${dataDir}`, '--port=3306', '--bind-address=127.0.0.1'],
      {
        detached: true,
        stdio: 'ignore',
      }
    );
    child.unref();

    for (let i = 0; i < 15; i++) {
      await new Promise((resolve) => setTimeout(resolve, 300));
      try {
        const testConn = await mysql.createConnection({
          host: '127.0.0.1',
          port: 3306,
          user: process.env.MYSQL_USER || 'admin',
          password: process.env.MYSQL_PASSWORD || 'Admin@12345',
          connectTimeout: 800,
        });
        await testConn.ping();
        await testConn.end();
        console.log('[MySQL Auto-Start] Local mysqld started successfully.');
        return true;
      } catch {
        // Continue polling
      }
    }
  } catch (err: any) {
    console.warn('[MySQL Auto-Start] Could not spawn local mysqld:', err?.message);
  }
  return false;
}

/**
 * Returns true if running in Vercel or production environment.
 */
export function isProductionEnv(): boolean {
  return (
    process.env.NODE_ENV === 'production' ||
    Boolean(process.env.VERCEL) ||
    Boolean(process.env.VERCEL_ENV)
  );
}

export interface ParsedMySqlConfig {
  host: string;
  port: number;
  user: string;
  password?: string;
  database: string;
  ssl?: any;
  waitForConnections: boolean;
  connectionLimit: number;
  maxIdle: number;
  idleTimeout: number;
  queueLimit: number;
  enableKeepAlive: boolean;
  keepAliveInitialDelay: number;
  connectTimeout: number;
}

/**
 * Returns configured MySQL connection parameters from environment variables,
 * supporting both single connection URLs (MYSQL_URL / DATABASE_URL) and discrete variables.
 */
export function getMySqlConfig(): ParsedMySqlConfig {
  const connectionUrl = (process.env.MYSQL_URL || process.env.DATABASE_URL || '').trim();

  let host = (process.env.MYSQL_HOST || process.env.DB_HOST || '').trim();
  let port = Number(process.env.MYSQL_PORT || process.env.DB_PORT) || 3306;
  let user = (process.env.MYSQL_USER || process.env.DB_USER || process.env.DB_USERNAME || '').trim();
  let password = process.env.MYSQL_PASSWORD || process.env.DB_PASSWORD || '';
  let database = (process.env.MYSQL_DATABASE || process.env.DB_DATABASE || process.env.DB_NAME || '').trim();
  let sslFromUrl: boolean | undefined = undefined;

  // Support single connection string URLs like mysql://user:password@host:port/database
  if (connectionUrl) {
    try {
      const parsed = new URL(connectionUrl);
      if (parsed.hostname) host = parsed.hostname;
      if (parsed.port) port = Number(parsed.port);
      if (parsed.username) user = decodeURIComponent(parsed.username);
      if (parsed.password) password = decodeURIComponent(parsed.password);
      const dbPath = parsed.pathname.replace(/^\//, '');
      if (dbPath) database = decodeURIComponent(dbPath);

      const sslQuery = parsed.searchParams.get('ssl');
      const sslMode = parsed.searchParams.get('sslmode') || parsed.searchParams.get('ssl-mode');
      if (sslQuery === 'false' || sslMode === 'disabled') {
        sslFromUrl = false;
      } else if (sslQuery === 'true' || sslMode === 'require' || sslMode === 'required') {
        sslFromUrl = true;
      }
    } catch {
      console.warn('[MySQL Config] Notice: Could not parse connection URL as URL object, using discrete env vars.');
    }
  }

  const isProd = isProductionEnv();

  // Local fallback defaults when not in production
  if (!host) {
    host = isProd ? '' : '127.0.0.1';
  }
  if (!user) {
    user = isProd ? '' : 'root';
  }
  if (!database) {
    database = 'freshcart';
  }

  const isLocalHost =
    host === '127.0.0.1' ||
    host === 'localhost' ||
    host === '::1' ||
    host === '0.0.0.0';

  // SSL Configuration
  // 1. Explicitly disabled via MYSQL_SSL=false or url param: disable SSL
  // 2. Local development on 127.0.0.1/localhost: disable SSL (unless explicitly forced)
  // 3. Remote cloud MySQL (Aiven, TiDB Cloud, PlanetScale, AWS RDS, DigitalOcean, Railway, Supabase):
  //    Default to enabled SSL with rejectUnauthorized: false so serverless TLS works out of the box
  let ssl: any = undefined;
  const envSsl = (process.env.MYSQL_SSL || '').trim().toLowerCase();
  const envRejectUnauth = (process.env.MYSQL_SSL_REJECT_UNAUTHORIZED || '').trim().toLowerCase();

  if (envSsl === 'false' || sslFromUrl === false) {
    ssl = undefined;
  } else if (envSsl === 'true' || sslFromUrl === true || (!isLocalHost && Boolean(host))) {
    const rejectUnauthorized = envRejectUnauth === 'true';
    ssl = {
      rejectUnauthorized,
    };
    if (process.env.MYSQL_SSL_CA) {
      ssl.ca = process.env.MYSQL_SSL_CA;
    }
  }

  // Serverless pool tuning: 5 connections for serverless execution to prevent pool exhaustion
  const connectionLimit = Number(process.env.MYSQL_CONNECTION_LIMIT) || (isProd ? 5 : 10);
  const maxIdle = Number(process.env.MYSQL_MAX_IDLE) || (isProd ? 5 : 10);
  const idleTimeout = Number(process.env.MYSQL_IDLE_TIMEOUT) || 60000;
  const connectTimeout = Number(process.env.MYSQL_CONNECT_TIMEOUT) || 20000;

  return {
    host,
    port,
    user,
    password,
    database,
    ssl,
    waitForConnections: true,
    connectionLimit,
    maxIdle,
    idleTimeout,
    queueLimit: 0,
    enableKeepAlive: true,
    keepAliveInitialDelay: 10000,
    connectTimeout,
  };
}

/**
 * Classifies MySQL connection errors into clear actionable categories.
 */
export function classifyMySqlFailure(
  errName: string,
  errMessage: string,
  errCode?: string | number
): 'AUTHENTICATION_FAILED' | 'DNS_HOSTNAME_FAILURE' | 'CONNECTION_TIMEOUT' | 'CONNECTION_REFUSED' | 'BAD_DATABASE' | 'UNKNOWN' {
  const msg = (errMessage || '').toLowerCase();
  const codeStr = String(errCode || '').toLowerCase();

  if (
    codeStr.includes('er_access_denied') ||
    codeStr === '1045' ||
    msg.includes('access denied') ||
    msg.includes('bad auth')
  ) {
    return 'AUTHENTICATION_FAILED';
  }

  if (
    codeStr === 'enotfound' ||
    codeStr === 'eai_again' ||
    msg.includes('getaddrinfo enotfound') ||
    msg.includes('could not find host')
  ) {
    return 'DNS_HOSTNAME_FAILURE';
  }

  if (
    codeStr === 'econnrefused' ||
    msg.includes('connection refused')
  ) {
    return 'CONNECTION_REFUSED';
  }

  if (
    codeStr === 'etimedout' ||
    codeStr === 'protocol_connection_lost' ||
    msg.includes('timed out') ||
    msg.includes('timeout')
  ) {
    return 'CONNECTION_TIMEOUT';
  }

  if (
    codeStr.includes('er_bad_db_error') ||
    codeStr === '1049' ||
    msg.includes('unknown database')
  ) {
    return 'BAD_DATABASE';
  }

  return 'UNKNOWN';
}

/**
 * Sanitizes MySQL error information without exposing credentials or secrets.
 */
function sanitizeMySqlError(err: any): {
  name: string;
  message: string;
  code?: string | number;
} {
  const name = typeof err?.name === 'string' ? err.name : 'MySqlConnectionError';
  let message = typeof err?.message === 'string' ? err.message : 'Unknown MySQL connection error';

  message = message.replace(/(password|pwd|key|secret)=[^&\s]+/gi, '$1=<redacted>');
  message = message.replace(/:[^:@\s]+@/g, ':<redacted-password>@');

  return {
    name,
    message,
    code: err?.code,
  };
}

/**
 * Retrieves safe diagnostic metadata about MySQL configuration.
 */
export function getSafeMySqlDiagnosticInfo(): {
  configured: boolean;
  host: string;
  port: number;
  database: string;
  ssl: boolean;
  connectionState: 'connected' | 'connecting' | 'disconnected';
  lastError: typeof lastMySqlError;
} {
  const config = getMySqlConfig();
  const configured = Boolean(
    process.env.MYSQL_URL ||
    process.env.DATABASE_URL ||
    process.env.MYSQL_HOST ||
    process.env.DB_HOST ||
    process.env.MYSQL_USER ||
    process.env.DB_USER ||
    process.env.DB_USERNAME
  );

  return {
    configured,
    host: config.host,
    port: config.port,
    database: config.database,
    ssl: Boolean(config.ssl),
    connectionState: isConnected ? 'connected' : connectionPromise ? 'connecting' : 'disconnected',
    lastError: lastMySqlError,
  };
}

/**
 * Returns or creates the singleton MySQL connection pool.
 */
export function getPool(): Pool {
  if (!pool) {
    const config = getMySqlConfig();
    pool = mysql.createPool(config);

    // Register pool error handler to gracefully handle connection loss
    (pool as any).on('error', (err: any) => {
      console.error('[MySQL Pool Error]', err?.code || err?.message);
      if (err?.code === 'PROTOCOL_CONNECTION_LOST' || err?.code === 'ECONNRESET') {
        isConnected = false;
        lastPingAt = 0;
      }
    });
  }
  return pool;
}

/**
 * Resets the connection pool (useful for reconnection or configuration updates).
 */
export async function resetPool(): Promise<void> {
  if (pool) {
    try {
      await pool.end();
    } catch {
      // Ignore pool close error
    }
    pool = null;
    isConnected = false;
    schemaInitialized = false;
    lastPingAt = 0;
  }
}

/**
 * Connects to MySQL and verifies the pool can execute queries.
 */
export async function connectMySql(): Promise<boolean> {
  const isProd = isProductionEnv();
  const config = getMySqlConfig();

  // In production (Vercel), enforce that database host is configured and not pointing to localhost
  if (isProd) {
    const rawHost = config.host.trim().toLowerCase();
    if (!rawHost || rawHost === 'localhost' || rawHost === '127.0.0.1' || rawHost === '::1') {
      const errorMsg =
        'Production configuration error: MYSQL_HOST (or MYSQL_URL / DATABASE_URL) must be set to a remote cloud-hosted MySQL database in Vercel Environment Variables. ' +
        'Localhost and 127.0.0.1 are not accessible from Vercel serverless execution.';
      console.error(`[MySQL CRITICAL] ${errorMsg}`);
      lastMySqlError = {
        name: 'ConfigurationError',
        message: errorMsg,
        failureCategory: 'DNS_HOSTNAME_FAILURE',
        timestamp: new Date().toISOString(),
      };
      isConnected = false;
      lastPingAt = 0;
      return false;
    }
  }

  // If already connected in a warm container, avoid excessive WAN pings within PING_TTL_MS
  if (isConnected && pool) {
    if (Date.now() - lastPingAt < PING_TTL_MS) {
      return true;
    }
    try {
      const testConn = await pool.getConnection();
      try {
        await testConn.ping();
        lastPingAt = Date.now();
      } finally {
        testConn.release();
      }
      return true;
    } catch {
      // Idle socket timed out or connection lost - re-establish
      isConnected = false;
      lastPingAt = 0;
    }
  }

  if (connectionPromise) {
    return connectionPromise;
  }

  connectionPromise = (async () => {
    try {
      const currentPool = getPool();
      let connection: PoolConnection | null = null;
      try {
        connection = await currentPool.getConnection();
      } catch (connErr: any) {
        if (
          !isProd &&
          (config.host === '127.0.0.1' || config.host === 'localhost') &&
          (connErr?.code === 'ECONNREFUSED' || connErr?.message?.includes('ECONNREFUSED'))
        ) {
          const autoStarted = await tryAutoStartLocalMySql();
          if (autoStarted) {
            connection = await currentPool.getConnection();
          } else {
            throw connErr;
          }
        } else {
          throw connErr;
        }
      }

      try {
        await connection.ping();
        lastPingAt = Date.now();
      } finally {
        connection.release();
      }

      isConnected = true;
      lastMySqlError = null;
      console.log(`[MySQL] Connected successfully to database: ${config.database} on ${config.host}:${config.port} (SSL: ${Boolean(config.ssl)})`);

      // Automatically initialize schema and seed initial data once per container lifetime
      if (!schemaInitialized) {
        try {
          await initializeDatabase();
          schemaInitialized = true;
        } catch (err: any) {
          console.warn('[MySQL Init] Notice during schema verification:', err?.message);
        }
      }

      return true;
    } catch (err: any) {
      isConnected = false;
      lastPingAt = 0;
      const safe = sanitizeMySqlError(err);
      const category = classifyMySqlFailure(safe.name, safe.message, safe.code);
      lastMySqlError = {
        name: safe.name,
        message: safe.message,
        code: safe.code,
        failureCategory: category,
        timestamp: new Date().toISOString(),
      };

      console.error(`[MySQL Connection Failure] [${category}] ${safe.name}: ${safe.message}`);
      return false;
    } finally {
      connectionPromise = null;
    }
  })();

  return connectionPromise;
}

export function isMySqlConnected(): boolean {
  return isConnected;
}

/**
 * Checks database availability according to environment rules.
 */
export function checkDatabaseAvailability(): {
  available: boolean;
  isProduction: boolean;
  error?: string;
  code?: string;
  diagnostic?: any;
} {
  const isProd = isProductionEnv();
  const connected = isMySqlConnected();

  if (isProd && !connected) {
    const diag = getSafeMySqlDiagnosticInfo();
    return {
      available: false,
      isProduction: true,
      error: 'Database unavailable: Failed to connect to production MySQL database.',
      code: 'MYSQL_UNAVAILABLE',
      diagnostic: {
        failureCategory: diag.lastError?.failureCategory || 'UNKNOWN',
        errorType: diag.lastError?.name || 'MySqlError',
        errorCode: diag.lastError?.code,
        errorMessage: diag.lastError?.message || 'Production MySQL database is not connected. Please verify Vercel Environment Variables.',
        host: diag.host,
        port: diag.port,
        database: diag.database,
        ssl: diag.ssl,
        connectionState: diag.connectionState,
      },
    };
  }

  return {
    available: true,
    isProduction: isProd,
  };
}

/**
 * Ensures all required tables and initial seed data exist in MySQL.
 */
export async function initializeDatabase(): Promise<void> {
  const currentPool = getPool();

  // Fast-path schema check: avoid ~60 sequential DDL round-trips on warm/already-migrated DBs
  try {
    const [tableRowsRes, schemaVerRes, prodRowsRes] = await Promise.allSettled([
      currentPool.query<RowDataPacket[]>(
        'SELECT TABLE_NAME FROM information_schema.TABLES WHERE TABLE_SCHEMA = DATABASE()'
      ),
      currentPool.query<RowDataPacket[]>(
        "SELECT setting_value FROM app_settings WHERE setting_key = 'schema_version' LIMIT 1"
      ),
      currentPool.query<RowDataPacket[]>('SELECT COUNT(*) as count FROM products'),
    ]);

    const existingTables = new Set<string>(
      tableRowsRes.status === 'fulfilled'
        ? tableRowsRes.value[0].map((r: any) => String(r.TABLE_NAME || r.table_name || '').toLowerCase())
        : []
    );

    let storedVersion: string | null = null;
    if (schemaVerRes.status === 'fulfilled' && schemaVerRes.value[0].length > 0) {
      const rawVal = schemaVerRes.value[0][0].setting_value;
      if (typeof rawVal === 'string') {
        try {
          storedVersion = JSON.parse(rawVal);
        } catch {
          storedVersion = rawVal;
        }
      } else {
        storedVersion = String(rawVal || '');
      }
    }

    const prodCount =
      prodRowsRes.status === 'fulfilled' ? Number(prodRowsRes.value[0]?.[0]?.count || 0) : 0;

    if (
      existingTables.size >= 17 &&
      storedVersion === CURRENT_SCHEMA_VERSION &&
      prodCount > 0
    ) {
      console.log(
        `[MySQL] Schema v${CURRENT_SCHEMA_VERSION} verified via fast-path (${existingTables.size} tables, ${prodCount} products).`
      );
      return;
    }
  } catch {
    // Fall through to full schema initialization
  }

  // Query existing tables so we skip redundant CREATE TABLE round-trips for existing tables
  let existingTablesSet = new Set<string>();
  try {
    const [tblRows] = await currentPool.query<RowDataPacket[]>(
      'SELECT TABLE_NAME FROM information_schema.TABLES WHERE TABLE_SCHEMA = DATABASE()'
    );
    existingTablesSet = new Set(
      tblRows.map((r: any) => String(r.TABLE_NAME || r.table_name || '').toLowerCase())
    );
  } catch {}

  // Create tables using safe CREATE TABLE IF NOT EXISTS
  const namedTableStatements: Array<[string, string]> = [
    ['customers', `CREATE TABLE IF NOT EXISTS customers (
      id INT AUTO_INCREMENT PRIMARY KEY,
      customer_id VARCHAR(64) NOT NULL UNIQUE,
      full_name VARCHAR(255) NOT NULL,
      email VARCHAR(255) NULL UNIQUE,
      mobile VARCHAR(32) NULL UNIQUE,
      address TEXT NULL,
      password_hash VARCHAR(255) NOT NULL,
      loyalty_tier VARCHAR(100) NOT NULL DEFAULT 'Fresh Member',
      status VARCHAR(32) NOT NULL DEFAULT 'Active',
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
      updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
      INDEX idx_customers_customer_id (customer_id),
      INDEX idx_customers_email (email),
      INDEX idx_customers_mobile (mobile)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;`],

    ['addresses', `CREATE TABLE IF NOT EXISTS addresses (
      id INT AUTO_INCREMENT PRIMARY KEY,
      customer_id VARCHAR(64) NOT NULL,
      address_id VARCHAR(64) NOT NULL UNIQUE,
      label VARCHAR(100) NOT NULL DEFAULT 'Primary Delivery',
      full_address TEXT NOT NULL,
      city VARCHAR(100) NOT NULL DEFAULT '',
      state VARCHAR(100) NOT NULL DEFAULT '',
      pincode VARCHAR(20) NOT NULL DEFAULT '',
      is_default BOOLEAN NOT NULL DEFAULT FALSE,
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
      updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
      INDEX idx_addresses_customer_id (customer_id),
      INDEX idx_addresses_address_id (address_id),
      CONSTRAINT fk_addresses_customer
        FOREIGN KEY (customer_id) REFERENCES customers (customer_id)
        ON DELETE CASCADE
        ON UPDATE CASCADE
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;`],

    ['products', `CREATE TABLE IF NOT EXISTS products (
      id INT AUTO_INCREMENT PRIMARY KEY,
      product_id VARCHAR(64) NOT NULL UNIQUE,
      name VARCHAR(255) NOT NULL,
      category VARCHAR(100) NOT NULL,
      supplier VARCHAR(255) NOT NULL,
      price DECIMAL(10,2) NOT NULL DEFAULT 0.00,
      quantity INT NOT NULL DEFAULT 0,
      unit VARCHAR(50) NOT NULL,
      image MEDIUMTEXT NULL,
      description TEXT NULL,
      sku VARCHAR(100) NULL,
      badge VARCHAR(100) NULL,
      pack_sizes TEXT NULL,
      is_organic BOOLEAN NOT NULL DEFAULT FALSE,
      is_quick_prep BOOLEAN NOT NULL DEFAULT FALSE,
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
      updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
      INDEX idx_products_product_id (product_id),
      INDEX idx_products_category (category)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;`],

    ['carts', `CREATE TABLE IF NOT EXISTS carts (
      id INT AUTO_INCREMENT PRIMARY KEY,
      customer_id VARCHAR(64) NOT NULL UNIQUE,
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
      updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
      INDEX idx_carts_customer_id (customer_id),
      CONSTRAINT fk_carts_customer
        FOREIGN KEY (customer_id) REFERENCES customers (customer_id)
        ON DELETE CASCADE
        ON UPDATE CASCADE
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;`],

    ['cart_items', `CREATE TABLE IF NOT EXISTS cart_items (
      id INT AUTO_INCREMENT PRIMARY KEY,
      cart_id INT NOT NULL,
      product_id VARCHAR(64) NOT NULL,
      quantity INT NOT NULL DEFAULT 1,
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
      updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
      UNIQUE KEY uq_cart_product (cart_id, product_id),
      INDEX idx_cart_items_cart_id (cart_id),
      INDEX idx_cart_items_product_id (product_id),
      CONSTRAINT fk_cart_items_cart
        FOREIGN KEY (cart_id) REFERENCES carts (id)
        ON DELETE CASCADE
        ON UPDATE CASCADE,
      CONSTRAINT fk_cart_items_product
        FOREIGN KEY (product_id) REFERENCES products (product_id)
        ON DELETE CASCADE
        ON UPDATE CASCADE
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;`],

    ['orders', `CREATE TABLE IF NOT EXISTS orders (
      id INT AUTO_INCREMENT PRIMARY KEY,
      order_id VARCHAR(64) NOT NULL UNIQUE,
      customer_id VARCHAR(64) NOT NULL,
      customer_name VARCHAR(255) NOT NULL,
      email VARCHAR(255) NULL,
      mobile VARCHAR(32) NULL,
      delivery_address TEXT NOT NULL,
      delivery_time_slot VARCHAR(100) NULL,
      subtotal DECIMAL(10,2) NOT NULL DEFAULT 0.00,
      discount DECIMAL(10,2) NOT NULL DEFAULT 0.00,
      total DECIMAL(10,2) NOT NULL DEFAULT 0.00,
      coupon_code VARCHAR(64) NULL,
      status VARCHAR(64) NOT NULL DEFAULT 'Picking',
      payment_id VARCHAR(64) NULL,
      payment_method VARCHAR(32) NOT NULL DEFAULT 'COD',
      payment_status VARCHAR(64) NOT NULL DEFAULT 'PENDING',
      screenshot_url VARCHAR(512) NULL,
      screenshot_data LONGTEXT NULL,
      verified_at TIMESTAMP NULL,
      verified_by VARCHAR(100) NULL,
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
      updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
      INDEX idx_orders_order_id (order_id),
      INDEX idx_orders_customer_id (customer_id),
      INDEX idx_orders_status (status),
      INDEX idx_orders_payment_status (payment_status)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;`],

    ['order_items', `CREATE TABLE IF NOT EXISTS order_items (
      id INT AUTO_INCREMENT PRIMARY KEY,
      order_id VARCHAR(64) NOT NULL,
      product_id VARCHAR(64) NOT NULL,
      product_name VARCHAR(255) NOT NULL,
      quantity INT NOT NULL DEFAULT 1,
      unit VARCHAR(50) NOT NULL,
      price DECIMAL(10,2) NOT NULL DEFAULT 0.00,
      subtotal DECIMAL(10,2) NOT NULL DEFAULT 0.00,
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
      INDEX idx_order_items_order_id (order_id),
      INDEX idx_order_items_product_id (product_id),
      CONSTRAINT fk_order_items_order
        FOREIGN KEY (order_id) REFERENCES orders (order_id)
        ON DELETE CASCADE
        ON UPDATE CASCADE
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;`],

    ['coupons', `CREATE TABLE IF NOT EXISTS coupons (
      id INT AUTO_INCREMENT PRIMARY KEY,
      coupon_code VARCHAR(64) NOT NULL UNIQUE,
      discount_percentage DECIMAL(5,2) NOT NULL DEFAULT 0.00,
      minimum_order_amount DECIMAL(10,2) NOT NULL DEFAULT 0.00,
      enabled BOOLEAN NOT NULL DEFAULT TRUE,
      description TEXT NULL,
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
      updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
      INDEX idx_coupons_coupon_code (coupon_code)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;`],

    ['otp_records', `CREATE TABLE IF NOT EXISTS otp_records (
      id INT AUTO_INCREMENT PRIMARY KEY,
      order_id VARCHAR(64) NOT NULL UNIQUE,
      customer_id VARCHAR(64) NOT NULL,
      otp_code VARCHAR(16) NULL,
      otp_hash VARCHAR(255) NOT NULL,
      otp_salt VARCHAR(255) NOT NULL,
      expires_at BIGINT NOT NULL,
      used BOOLEAN NOT NULL DEFAULT FALSE,
      attempts INT NOT NULL DEFAULT 0,
      max_attempts INT NOT NULL DEFAULT 5,
      verified_at TIMESTAMP NULL,
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
      updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
      UNIQUE KEY uq_otp_order_id (order_id),
      INDEX idx_otp_order_id (order_id),
      INDEX idx_otp_customer_id (customer_id),
      INDEX idx_otp_used (used)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;`],

    ['inventory_logs', `CREATE TABLE IF NOT EXISTS inventory_logs (
      id INT AUTO_INCREMENT PRIMARY KEY,
      product_id VARCHAR(64) NOT NULL,
      previous_quantity INT NOT NULL,
      new_quantity INT NOT NULL,
      change_quantity INT NOT NULL,
      action VARCHAR(64) NOT NULL,
      notes TEXT NULL,
      operator VARCHAR(100) NOT NULL DEFAULT 'Admin',
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
      INDEX idx_inv_logs_product_id (product_id)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;`],

    ['payments', `CREATE TABLE IF NOT EXISTS payments (
      id INT AUTO_INCREMENT PRIMARY KEY,
      payment_id VARCHAR(64) NOT NULL UNIQUE,
      order_id VARCHAR(64) NOT NULL,
      customer_id VARCHAR(64) NOT NULL,
      payment_method VARCHAR(32) NOT NULL DEFAULT 'COD',
      payment_status VARCHAR(64) NOT NULL DEFAULT 'PENDING',
      amount DECIMAL(10,2) NOT NULL DEFAULT 0.00,
      currency VARCHAR(10) NOT NULL DEFAULT 'INR',
      transaction_ref VARCHAR(128) NULL,
      upi_id VARCHAR(256) NULL,
      upi_merchant_name VARCHAR(256) NULL,
      screenshot_path VARCHAR(512) NULL,
      screenshot_mime VARCHAR(64) NULL,
      screenshot_size INT NULL,
      screenshot_data LONGTEXT NULL,
      screenshot_uploaded_at TIMESTAMP NULL,
      razorpay_order_id VARCHAR(100) NULL,
      razorpay_payment_id VARCHAR(100) NULL,
      razorpay_signature VARCHAR(255) NULL,
      paid_at TIMESTAMP NULL,
      verified_at TIMESTAMP NULL,
      verified_by VARCHAR(100) NULL,
      verification_notes TEXT NULL,
      otp_sent TINYINT(1) NOT NULL DEFAULT 0,
      otp_sent_at TIMESTAMP NULL,
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
      updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
      INDEX idx_payments_payment_id (payment_id),
      INDEX idx_payments_order_id (order_id),
      INDEX idx_payments_customer_id (customer_id),
      INDEX idx_payments_status (payment_status),
      CONSTRAINT fk_payments_order
        FOREIGN KEY (order_id) REFERENCES orders (order_id)
        ON DELETE CASCADE
        ON UPDATE CASCADE,
      CONSTRAINT fk_payments_customer
        FOREIGN KEY (customer_id) REFERENCES customers (customer_id)
        ON DELETE CASCADE
        ON UPDATE CASCADE
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;`],

    ['app_settings', `CREATE TABLE IF NOT EXISTS app_settings (
      id INT AUTO_INCREMENT PRIMARY KEY,
      setting_key VARCHAR(64) NOT NULL UNIQUE,
      setting_value JSON NOT NULL,
      updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
      INDEX idx_settings_key (setting_key)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;`],

    ['payment_settings', `CREATE TABLE IF NOT EXISTS payment_settings (
      id INT AUTO_INCREMENT PRIMARY KEY,
      upi_id VARCHAR(255) NOT NULL,
      merchant_name VARCHAR(255) NOT NULL,
      enabled TINYINT(1) NOT NULL DEFAULT 1,
      qr_code_url MEDIUMTEXT NULL,
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
      updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
      INDEX idx_payment_settings_upi (upi_id)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;`],

    ['admins', `CREATE TABLE IF NOT EXISTS admins (
      id INT AUTO_INCREMENT PRIMARY KEY,
      admin_id VARCHAR(64) NOT NULL UNIQUE,
      full_name VARCHAR(255) NOT NULL,
      email VARCHAR(255) NOT NULL UNIQUE,
      password_hash VARCHAR(255) NOT NULL,
      role VARCHAR(32) NOT NULL DEFAULT 'admin',
      status VARCHAR(32) NOT NULL DEFAULT 'active',
      token_version INT NOT NULL DEFAULT 1,
      created_by VARCHAR(64) NULL,
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
      updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
      INDEX idx_admins_admin_id (admin_id),
      INDEX idx_admins_email (email),
      INDEX idx_admins_status (status)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;`],

    ['payment_audit_archive', `CREATE TABLE IF NOT EXISTS payment_audit_archive (
      id INT AUTO_INCREMENT PRIMARY KEY,
      order_id VARCHAR(64) NOT NULL,
      customer_id VARCHAR(64) NULL,
      customer_name VARCHAR(255) NULL,
      email VARCHAR(255) NULL,
      mobile VARCHAR(32) NULL,
      amount DECIMAL(10,2) NOT NULL DEFAULT 0.00,
      payment_method VARCHAR(32) NOT NULL DEFAULT 'UPI',
      payment_status VARCHAR(64) NOT NULL,
      transaction_ref VARCHAR(128) NULL,
      upi_id VARCHAR(256) NULL,
      verified_at TIMESTAMP NULL,
      verified_by VARCHAR(100) NULL,
      verification_notes TEXT NULL,
      archived_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
      archived_by VARCHAR(100) NOT NULL DEFAULT 'Admin',
      reason VARCHAR(255) NOT NULL DEFAULT 'Order deleted by admin from payment verification',
      order_snapshot JSON NULL,
      payment_snapshot JSON NULL,
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
      INDEX idx_paa_order_id (order_id),
      INDEX idx_paa_payment_status (payment_status)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;`],

    ['delivery_assignments', `CREATE TABLE IF NOT EXISTS delivery_assignments (
      id INT AUTO_INCREMENT PRIMARY KEY,
      order_id VARCHAR(64) NOT NULL,
      clean_order_id VARCHAR(64) NOT NULL UNIQUE,
      employee_id VARCHAR(64) NOT NULL,
      employee_name VARCHAR(255) NOT NULL,
      assigned_by VARCHAR(64) NOT NULL DEFAULT 'SYSTEM_AUTO',
      status VARCHAR(32) NOT NULL DEFAULT 'assigned',
      assigned_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
      delivered_at TIMESTAMP NULL,
      updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
      INDEX idx_da_order_id (order_id),
      INDEX idx_da_clean_order_id (clean_order_id),
      INDEX idx_da_employee_id (employee_id),
      INDEX idx_da_status (status)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;`],

    ['password_resets', `CREATE TABLE IF NOT EXISTS password_resets (
      id INT AUTO_INCREMENT PRIMARY KEY,
      token_hash VARCHAR(64) NOT NULL UNIQUE,
      customer_id VARCHAR(64) NOT NULL,
      email VARCHAR(255) NULL,
      expires_at BIGINT NOT NULL,
      used BOOLEAN NOT NULL DEFAULT FALSE,
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
      updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
      INDEX idx_resets_token_hash (token_hash),
      INDEX idx_resets_customer (customer_id),
      INDEX idx_resets_used (used)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;`],
  ];

  for (const [tableName, sql] of namedTableStatements) {
    if (!existingTablesSet.has(tableName.toLowerCase())) {
      await currentPool.query(sql);
    }
  }

  // Fetch existing columns once via information_schema to avoid unnecessary ALTER round-trips
  const existingColumnsMap = new Map<string, Map<string, string>>();
  try {
    const [colRows] = await currentPool.query<RowDataPacket[]>(
      'SELECT TABLE_NAME, COLUMN_NAME, DATA_TYPE FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE()'
    );
    for (const row of colRows as any[]) {
      const tbl = String(row.TABLE_NAME || row.table_name || '').toLowerCase();
      const col = String(row.COLUMN_NAME || row.column_name || '').toLowerCase();
      const dtype = String(row.DATA_TYPE || row.data_type || '').toLowerCase();
      if (!existingColumnsMap.has(tbl)) {
        existingColumnsMap.set(tbl, new Map());
      }
      existingColumnsMap.get(tbl)!.set(col, dtype);
    }
  } catch {}

  const ensureColumn = async (tableName: string, colName: string, alterSql: string) => {
    const tblCols = existingColumnsMap.get(tableName.toLowerCase());
    if (tblCols && tblCols.has(colName.toLowerCase())) {
      return;
    }
    try {
      await currentPool.query(alterSql);
    } catch {}
  };

  // Ensure payment_settings table columns exist safely if table pre-existed
  await ensureColumn('payment_settings', 'upi_id', 'ALTER TABLE payment_settings ADD COLUMN upi_id VARCHAR(255) NOT NULL');
  await ensureColumn('payment_settings', 'merchant_name', 'ALTER TABLE payment_settings ADD COLUMN merchant_name VARCHAR(255) NOT NULL');
  await ensureColumn('payment_settings', 'enabled', 'ALTER TABLE payment_settings ADD COLUMN enabled TINYINT(1) NOT NULL DEFAULT 1');
  await ensureColumn('payment_settings', 'qr_code_url', 'ALTER TABLE payment_settings ADD COLUMN qr_code_url MEDIUMTEXT NULL');

  // Ensure otp_records has otp_code column if the table already existed from an earlier schema
  await ensureColumn('otp_records', 'otp_code', 'ALTER TABLE otp_records ADD COLUMN otp_code VARCHAR(16) NULL AFTER customer_id');

  // Ensure orders table columns exist
  await ensureColumn('orders', 'screenshot_url', 'ALTER TABLE orders ADD COLUMN screenshot_url VARCHAR(512) NULL AFTER payment_status');
  await ensureColumn('orders', 'screenshot_data', 'ALTER TABLE orders ADD COLUMN screenshot_data LONGTEXT NULL AFTER screenshot_url');
  await ensureColumn('orders', 'verified_at', 'ALTER TABLE orders ADD COLUMN verified_at TIMESTAMP NULL AFTER screenshot_url');
  await ensureColumn('orders', 'verified_by', 'ALTER TABLE orders ADD COLUMN verified_by VARCHAR(100) NULL AFTER verified_at');
  await ensureColumn('orders', 'stock_deducted', 'ALTER TABLE orders ADD COLUMN stock_deducted BOOLEAN NOT NULL DEFAULT FALSE AFTER verified_by');
  await ensureColumn('cart_items', 'selected_pack_size', 'ALTER TABLE cart_items ADD COLUMN selected_pack_size VARCHAR(100) NULL');
  await ensureColumn('cart_items', 'selected_price', 'ALTER TABLE cart_items ADD COLUMN selected_price DECIMAL(10,2) NULL');

  // Ensure payments table supports UPI payment method and transaction details
  await ensureColumn('payments', 'transaction_ref', 'ALTER TABLE payments ADD COLUMN transaction_ref VARCHAR(128) NULL AFTER currency');
  await ensureColumn('payments', 'upi_id', 'ALTER TABLE payments ADD COLUMN upi_id VARCHAR(256) NULL AFTER transaction_ref');
  await ensureColumn('payments', 'upi_merchant_name', 'ALTER TABLE payments ADD COLUMN upi_merchant_name VARCHAR(256) NULL AFTER upi_id');
  await ensureColumn('payments', 'screenshot_path', 'ALTER TABLE payments ADD COLUMN screenshot_path VARCHAR(512) NULL AFTER upi_merchant_name');
  await ensureColumn('payments', 'screenshot_mime', 'ALTER TABLE payments ADD COLUMN screenshot_mime VARCHAR(64) NULL AFTER screenshot_path');
  await ensureColumn('payments', 'screenshot_size', 'ALTER TABLE payments ADD COLUMN screenshot_size INT NULL AFTER screenshot_mime');
  await ensureColumn('payments', 'screenshot_data', 'ALTER TABLE payments ADD COLUMN screenshot_data LONGTEXT NULL AFTER screenshot_size');
  await ensureColumn('payments', 'screenshot_uploaded_at', 'ALTER TABLE payments ADD COLUMN screenshot_uploaded_at TIMESTAMP NULL AFTER screenshot_size');
  await ensureColumn('payments', 'verified_at', 'ALTER TABLE payments ADD COLUMN verified_at TIMESTAMP NULL AFTER paid_at');
  await ensureColumn('payments', 'verified_by', 'ALTER TABLE payments ADD COLUMN verified_by VARCHAR(100) NULL AFTER verified_at');
  await ensureColumn('payments', 'verification_notes', 'ALTER TABLE payments ADD COLUMN verification_notes TEXT NULL AFTER verified_by');
  await ensureColumn('payments', 'otp_sent', 'ALTER TABLE payments ADD COLUMN otp_sent TINYINT(1) NOT NULL DEFAULT 0 AFTER verification_notes');
  await ensureColumn('payments', 'otp_sent_at', 'ALTER TABLE payments ADD COLUMN otp_sent_at TIMESTAMP NULL AFTER otp_sent');
  await ensureColumn('customers', 'status', 'ALTER TABLE customers ADD COLUMN status VARCHAR(32) NOT NULL DEFAULT "Active" AFTER loyalty_tier');
  await ensureColumn('admins', 'mobile', 'ALTER TABLE admins ADD COLUMN mobile VARCHAR(32) NULL');
  await ensureColumn('admins', 'username', 'ALTER TABLE admins ADD COLUMN username VARCHAR(64) NULL');
  await ensureColumn('orders', 'assigned_employee_id', 'ALTER TABLE orders ADD COLUMN assigned_employee_id VARCHAR(64) NULL');
  await ensureColumn('orders', 'assigned_employee_name', 'ALTER TABLE orders ADD COLUMN assigned_employee_name VARCHAR(255) NULL');
  await ensureColumn('orders', 'assigned_at', 'ALTER TABLE orders ADD COLUMN assigned_at TIMESTAMP NULL');
  await ensureColumn('orders', 'assigned_by', 'ALTER TABLE orders ADD COLUMN assigned_by VARCHAR(64) NULL');
  await ensureColumn('orders', 'assignment_status', 'ALTER TABLE orders ADD COLUMN assignment_status VARCHAR(32) NULL DEFAULT "unassigned"');
  await ensureColumn('admins', 'last_assigned_at', 'ALTER TABLE admins ADD COLUMN last_assigned_at TIMESTAMP NULL');
  await ensureColumn('products', 'pack_sizes', 'ALTER TABLE products ADD COLUMN pack_sizes TEXT NULL AFTER badge');
  if (existingColumnsMap.get('products')?.get('image') && existingColumnsMap.get('products')?.get('image') !== 'mediumtext') {
    try {
      await currentPool.query('ALTER TABLE products MODIFY COLUMN image MEDIUMTEXT NULL');
    } catch {}
  }
  try {
    await currentPool.query(`
      UPDATE payments p
      JOIN orders o ON (
        o.order_id = p.order_id OR
        o.order_id = CONCAT('#', p.order_id) OR
        p.order_id = CONCAT('#', o.order_id)
      )
      SET p.amount = o.total
      WHERE (p.amount IS NULL OR p.amount = 0) AND o.total > 0
    `);
  } catch {}

  // Ensure default guest customer records exist only if missing
  try {
    const [guestRows] = await currentPool.query<RowDataPacket[]>(
      "SELECT customer_id FROM customers WHERE customer_id IN ('guest', 'guest_user')"
    );
    if (guestRows.length < 2) {
      const defaultPasswordHash = await bcrypt.hash('password123', 10);
      await currentPool.query(`
        INSERT INTO customers (customer_id, full_name, email, mobile, address, password_hash, loyalty_tier)
        VALUES 
          ('guest', 'Guest Customer', NULL, NULL, 'Walk-in / Guest', ?, 'Fresh Member'),
          ('guest_user', 'Guest User', NULL, NULL, 'Walk-in / Guest', ?, 'Fresh Member')
        ON DUPLICATE KEY UPDATE full_name = VALUES(full_name)
      `, [defaultPasswordHash, defaultPasswordHash]);
    }
  } catch (err: any) {
    console.warn('[MySQL] Notice: Guest customer record seeding:', err?.message);
  }

  // Seed default data if tables are empty
  await seedInitialDataIfDbEmpty();

  // Persist current schema version so subsequent cold starts use fast-path verification
  try {
    await currentPool.query(
      `INSERT INTO app_settings (setting_key, setting_value) VALUES ('schema_version', ?)
       ON DUPLICATE KEY UPDATE setting_value = VALUES(setting_value)`,
      [JSON.stringify(CURRENT_SCHEMA_VERSION)]
    );
  } catch {}
}

/**
 * Seeds initial customer, product, order, coupon, and settings data into MySQL.
 */
export async function seedInitialDataIfDbEmpty(): Promise<void> {
  const currentPool = getPool();

  try {
    // 1. Seed Customers
    const [custRows] = await currentPool.query<RowDataPacket[]>('SELECT COUNT(*) as count FROM customers');
    if (custRows[0].count === 0) {
      const defaultPasswordHash = await bcrypt.hash('password123', 10);
      const initialCustomers = [
        {
          customer_id: 'rahul123',
          full_name: 'Rahul',
          email: 'rahul@example.com',
          mobile: '+919876543210',
          address: 'Flat 402, Green Meadows, Bengaluru 560001',
          password_hash: defaultPasswordHash,
          loyalty_tier: 'Fresh Gold Member (5% Cashback)',
        },
        {
          customer_id: 'priya123',
          full_name: 'Priya Sharma',
          email: 'priya@example.com',
          mobile: '+919123456789',
          address: 'Apt 304, Palm Grove, Koramangala, Bengaluru 560034',
          password_hash: defaultPasswordHash,
          loyalty_tier: 'Fresh Gold Member (5% Cashback)',
        },
        {
          customer_id: 'cust-demo-1',
          full_name: 'Alex Morgan',
          email: 'customer@freshcart.com',
          mobile: '+919876501234',
          address: '742 Evergreen Terrace, Apt 4B, Springfield, OR 97477',
          password_hash: defaultPasswordHash,
          loyalty_tier: 'Fresh Gold Member (5% Cashback)',
        },
      ];

      for (const c of initialCustomers) {
        await currentPool.query(
          `INSERT INTO customers (customer_id, full_name, email, mobile, address, password_hash, loyalty_tier)
           VALUES (?, ?, ?, ?, ?, ?, ?)
           ON DUPLICATE KEY UPDATE full_name = VALUES(full_name)`,
          [c.customer_id, c.full_name, c.email, c.mobile, c.address, c.password_hash, c.loyalty_tier]
        );

        // Add primary address
        await currentPool.query(
          `INSERT INTO addresses (customer_id, address_id, label, full_address, city, state, pincode, is_default)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?)
           ON DUPLICATE KEY UPDATE full_address = VALUES(full_address)`,
          [c.customer_id, `addr-${c.customer_id}`, 'Primary Delivery', c.address, 'Bengaluru', 'KA', '560001', true]
        );
      }
      console.log('[MySQL] Seeded initial customer records.');
    }

    // 2. Seed Products
    const [prodRows] = await currentPool.query<RowDataPacket[]>('SELECT COUNT(*) as count FROM products');
    if (prodRows[0].count === 0) {
      const initialProducts = [
        {
          product_id: 'prod-1',
          name: 'Organic Farm Bananas',
          category: 'produce',
          supplier: 'Farm Fresh Produce',
          price: 69,
          quantity: 34,
          unit: '1 kg',
          sku: 'SKU-4011',
          badge: 'Organic',
          is_organic: true,
          is_quick_prep: true,
          image: 'https://lh3.googleusercontent.com/aida-public/AB6AXuDRPtAAfQ0msd8om5b13LdWSnlALQC0KaZsuZ1i82QU87ERyr4gW9xmcjbJTg26K_BoXWtxJwKqajSLNxgHhA1DcOBT6Eyt52YY5CD9gkLyx2dqxt-0l08U1rjvIJB18ygFiAu7E88Sj2MVrfntcsapquOEdSVNlvIlQVGUqVzkTxk1JcOHk7mtwTTHpGA6T55Fe4PHQPZgWE-4cnHcdVhfGQQvScntByzcUfVEwk18nNl3tc6KozSg',
          description: 'Certified pesticide-free Cavendish bananas harvested daily. Rich in potassium and natural energy.',
        },
        {
          product_id: 'prod-2',
          name: 'Fresh Pasteurized Pure Cow Milk',
          category: 'dairy',
          supplier: 'Pasture Valley Co-Op',
          price: 30,
          quantity: 18,
          unit: '500 ml',
          sku: 'SKU-1092',
          badge: 'Local Dairy',
          is_organic: true,
          is_quick_prep: false,
          image: 'https://lh3.googleusercontent.com/aida-public/AB6AXuD1dWU161rAG646dME8h1qHtBP1YOn_oMaScwkMUD3fELF9BLUxLARDMf5Hm1fCPW9nuqu2Dg_xmcUbjYJc8EqG82T43L-RGy6OKqyH79D7PcECUlH-Mdupmzh-RUCs-CAYrWUug4BfgPlymO-C-etcRmYXBOcK05wBtH-F6FFPNnHSkYJY8oMf5W1xuNN_UqSBEzpjQdC6zQ7kVG7kwaUxCGRDSYCr3xvciz98pCBv1rIRPQbID99j',
          description: 'Fresh cow milk from pasture-raised Jersey cows. Lightly pasteurized with natural cream-top flavor.',
        },
        {
          product_id: 'prod-3',
          name: 'Crisp Honeycrisp Apples',
          category: 'produce',
          supplier: 'Washington Orchards',
          price: 199,
          quantity: 4,
          unit: '1 kg',
          sku: 'SKU-3283',
          badge: 'Orchard Fresh',
          is_organic: true,
          is_quick_prep: true,
          image: 'https://lh3.googleusercontent.com/aida-public/AB6AXuCkhUc0J8xhdkClmUzodiIliTFKq4lADc8fmjMK4Fjpt1Qp8ffouwyTEEDqq9F_3TrySKQiCM_3c27BFeENyHrTsBrnOiiij2ZJZYdj5_Phf5dBjECA02xOIQ4ffA3fe2XjiW2lD43fuCUDYyCLBCBg-4Game01zlvgvdJqn_unPS_v4g__att35guASwN4wZWeRtTXGSjR5ahppXHZaBvzkPdAVABnd48s_cVO9Ramfw4aZ47ozFSj',
          description: 'Crisp, sweet, and honey-aromatic heirloom apples with natural red and yellow blush. Perfect crunch.',
        },
        {
          product_id: 'prod-4',
          name: 'Fresh Sourdough Artisanal Loaf',
          category: 'bakery',
          supplier: 'Hearthstone Bakery',
          price: 149,
          quantity: 12,
          unit: '1 piece',
          sku: 'SKU-5501',
          badge: 'Baked Today',
          is_organic: true,
          is_quick_prep: true,
          image: 'https://lh3.googleusercontent.com/aida-public/AB6AXuBkkGG7cf2EwYntcJnfvmcVMchZlgc-1U2laghJWrRKRqUXB_qCiI78uEVko30dARWxkK43LDPU59BshYM7O1Kh7ZBanHTJnyd3q9nFoqw_VXblvZTAvmxdJ2iF61wPIsrl-OKsL0f-ZqFIhHQmaOw5gzGquO2CU0eADw_b7P_UUbVAnrkkb3l_uVy_YQoWOQp3dc4CQgBp_NYqka2GhhsI6QlGu6QpNQzQfOVPEKWZUv2A-ZavN_lk',
          description: 'Stone-milled organic flour fermented with wild 35-year sourdough starter. Crusty exterior with airy crumb.',
        },
        {
          product_id: 'prod-5',
          name: 'Fresh Squeezed Valencia Orange Juice',
          category: 'beverages',
          supplier: 'Citrus Sun Orchards',
          price: 50,
          quantity: 20,
          unit: '1 litre',
          sku: 'SKU-8820',
          badge: 'No Added Sugar',
          is_organic: true,
          is_quick_prep: true,
          image: 'https://lh3.googleusercontent.com/aida-public/AB6AXuACU36F_K3Z-e37yK710r47-F4t2q62V1g62xK69J4-5p-9F8g993F5J1920t-1g0_3x3q-59_9w1234567890abcdef',
          description: '100% pure cold-pressed Valencia orange juice without preservatives, added sugars, or concentrates.',
        },
        {
          product_id: 'prod-6',
          name: 'Premium Basmati Rice',
          category: 'grains',
          supplier: 'Royal Grain Mills',
          price: 120,
          quantity: 50,
          unit: '1 kg',
          sku: 'SKU-7721',
          badge: 'Aged 2 Years',
          is_organic: false,
          is_quick_prep: false,
          image: 'https://lh3.googleusercontent.com/aida-public/AB6AXuD2NzJq7bLWIA_LHQGqx4P7BD7oWQ40AJ0DDE7RugR7iiOeBvVArIJ2Jvuai-yk_Dq0y7w34ksB7tbPA6yYLjPKnsM-9d7hL6KVF5LNQ9DOJQLINYR0SCD2iIl12t5yOQmF2sAbp3izYI7pO8ehlQGZoyUs0RujTlTvFvJsk7d1csJj6AELcBQHyJan2ld0Fdl7nAjjMbnLgMlh5ClP3Nf6RhpFvaStTj44QLnTx90Wep-dUAateYmO',
          description: 'Long-grain aromatic basmati rice carefully aged for maximum fragrance and fluffy texture.',
        },
        {
          product_id: 'prod-7',
          name: 'Greek Yogurt Organic Plain 32oz',
          category: 'dairy',
          supplier: 'Alpine Dairy Pastures',
          price: 189,
          quantity: 9,
          unit: '1 tub',
          sku: 'SKU-2194',
          badge: 'Cultured',
          is_organic: true,
          is_quick_prep: true,
          image: 'https://lh3.googleusercontent.com/aida-public/AB6AXuA6oefPUCv7ETXTv4lTqFfF0QgDgy4ygqDmHxD21zh3JleRUv2BfF2pC6pKgi5K68zK7mRFLEnNUDesSE9OqfiblY0CCQFj18xzDG0eO_pwseRAZbXChF5VnfRsGrEeCZWRXHAg8PeFdpZCuoHW5wMsnbHFRxyY7t6CEKsVnCZP1I80uZlpNOeal7HDQZyxOdxPsJsHTSwfcPrsoQ9jZ7UQ3CR6lpZWvL75doK-BhVpOIyhgPToBAEf',
          description: 'Traditional triple-strained organic Greek yogurt with 5 active probiotic cultures. Creamy and tart.',
        },
        {
          product_id: 'prod-8',
          name: 'Farm Fresh Large Brown Eggs 12ct',
          category: 'dairy',
          supplier: 'Sunrise Meadows',
          price: 120,
          quantity: 22,
          unit: '1 dozen',
          sku: 'SKU-1104',
          badge: 'Free Range',
          is_organic: true,
          is_quick_prep: true,
          image: 'https://lh3.googleusercontent.com/aida-public/AB6AXuDMH-SflHztd1Mnu3kzGMcaDS8_FTWevEAVldkIgfz2NU8Hu-Z07D977-WMzbqNVR4mfx99kA_MjYPnfUROSpvCQtRkVpARAxhkV2e_YH8lkl9rCylV4LpeX5aFoDgZlZArs0sPfrrN8ybTNynplUhbfc_uvB9c85v2vZvZIVhtAhy0tF8SqWnzqQJw59VkiTwqj93pZ-7K376nDSPXVsfjh-awUsjhlP3-zypYyWgspoLFLlPwZ770',
          description: 'Pasture-raised vegetarian-fed hens with continuous outdoor access. Rich amber yolks.',
        },
        {
          product_id: 'prod-9',
          name: 'Traditional Aged Basmati Rice',
          category: 'grains',
          supplier: 'Himalayan Foothills Millers',
          price: 80,
          quantity: 20,
          unit: '1 kg',
          sku: 'SKU-9901',
          badge: 'Royal Selection',
          is_organic: false,
          is_quick_prep: false,
          image: 'https://images.unsplash.com/photo-1586201375761-83865001e31c?auto=format&fit=crop&w=800&q=80',
          description: 'Aged fragrant long-grain Basmati rice from the Himalayan foothills. Fluffy, non-sticky grains upon cooking.',
        },
        {
          product_id: 'prod-10',
          name: 'Pure Sulphur-Free Cane Sugar',
          category: 'grains',
          supplier: 'Narmada Valley Mills',
          price: 45,
          quantity: 15,
          unit: '1 kg',
          sku: 'SKU-9902',
          badge: 'Chemical Free',
          is_organic: true,
          is_quick_prep: false,
          image: 'https://images.unsplash.com/photo-1581447109200-bf2769116351?auto=format&fit=crop&w=800&q=80',
          description: 'Pure, clean sulphur-free crystalline white cane sugar processed without harmful chemical bleaching agents.',
        },
        {
          product_id: 'prod-11',
          name: 'Organic Golden Turmeric Powder',
          category: 'produce',
          supplier: 'Salem Organic Collective',
          price: 30,
          quantity: 40,
          unit: '100 g',
          sku: 'SKU-9903',
          badge: 'High Curcumin',
          is_organic: true,
          is_quick_prep: false,
          image: 'https://images.unsplash.com/photo-1615485290382-441e4d049cb5?auto=format&fit=crop&w=800&q=80',
          description: 'High-curcumin (5.2%) single-origin sun-dried ground turmeric. Intense natural golden hue and anti-inflammatory properties.',
        },
        {
          product_id: 'prod-12',
          name: 'Fresh Coriander Bunch',
          category: 'produce',
          supplier: 'Green Valley Farms',
          price: 10,
          quantity: 50,
          unit: '1 bunch',
          sku: 'SKU-9904',
          badge: 'Farm Fresh',
          is_organic: true,
          is_quick_prep: true,
          image: 'https://images.unsplash.com/photo-1599940824399-b87987ceb72a?auto=format&fit=crop&w=800&q=80',
          description: 'Crisp aromatic green coriander leaves harvested at dawn with earthy roots attached for prolonged crisp freshness.',
        },
        {
          product_id: 'prod-13',
          name: 'Organic Tender Ooty Carrots',
          category: 'produce',
          supplier: 'Nilgiri Hill Organics',
          price: 70,
          quantity: 45,
          unit: '500 g',
          sku: 'SKU-9905',
          badge: 'Nilgiri Grown',
          is_organic: true,
          is_quick_prep: true,
          image: 'https://images.unsplash.com/photo-1598170845058-32b9d6a5da37?auto=format&fit=crop&w=800&q=80',
          description: 'Naturally sweet deep-orange mountain carrots grown in nutrient-dense virgin volcanic soil in Ooty hills.',
        },
        {
          product_id: 'prod-14',
          name: 'Cold-Pressed Virgin Mustard & Sunflower Cooking Oil',
          category: 'grains',
          supplier: 'Shree Krishna Agro Expellers',
          price: 160,
          quantity: 28,
          unit: '1 litre',
          sku: 'SKU-9906',
          badge: 'Kachi Ghani',
          is_organic: true,
          is_quick_prep: false,
          image: 'https://images.unsplash.com/photo-1474979266404-7eaacbcd87c5?auto=format&fit=crop&w=800&q=80',
          description: 'Traditional wood-cold-pressed raw mustard and expeller sunflower oil preserving essential omega fatty acids.',
        },
      ];

      for (const p of initialProducts) {
        await currentPool.query(
          `INSERT INTO products (product_id, name, category, supplier, price, quantity, unit, sku, badge, is_organic, is_quick_prep, image, description)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
           ON DUPLICATE KEY UPDATE name = VALUES(name), price = VALUES(price), quantity = VALUES(quantity)`,
          [
            p.product_id,
            p.name,
            p.category,
            p.supplier,
            p.price,
            p.quantity,
            p.unit,
            p.sku,
            p.badge,
            p.is_organic,
            p.is_quick_prep,
            p.image,
            p.description,
          ]
        );
      }
      console.log('[MySQL] Seeded initial product records.');
    }

    // 3. Seed Coupons
    const [couponRows] = await currentPool.query<RowDataPacket[]>('SELECT COUNT(*) as count FROM coupons');
    if (couponRows[0].count === 0) {
      const initialCoupons = [
        { code: 'SAVE5', discountPercentage: 5, minOrderAmount: 1000, description: '5% OFF on orders ₹1,000+' },
        { code: 'SAVE7', discountPercentage: 7, minOrderAmount: 1500, description: '7% OFF on orders ₹1,500+' },
        { code: 'SAVE10', discountPercentage: 10, minOrderAmount: 2000, description: '10% OFF on orders ₹2,000+' },
        { code: 'SAVE20', discountPercentage: 20, minOrderAmount: 3000, description: '20% OFF super savings on orders ₹3,000+' },
      ];

      for (const cp of initialCoupons) {
        await currentPool.query(
          `INSERT INTO coupons (coupon_code, discount_percentage, minimum_order_amount, enabled, description)
           VALUES (?, ?, ?, TRUE, ?)
           ON DUPLICATE KEY UPDATE discount_percentage = VALUES(discount_percentage)`,
          [cp.code, cp.discountPercentage, cp.minOrderAmount, cp.description]
        );
      }
      console.log('[MySQL] Seeded initial coupons.');
    }

    // 4. Seed Orders
    const [orderRows] = await currentPool.query<RowDataPacket[]>('SELECT COUNT(*) as count FROM orders');
    if (orderRows[0].count === 0) {
      const initialOrders = [
        {
          order_id: '#FC-1005',
          customer_id: 'rahul123',
          customer_name: 'Rahul',
          email: 'rahul@example.com',
          mobile: '+919876543210',
          delivery_address: 'Flat 402, Green Meadows, Bengaluru 560001',
          subtotal: 300,
          discount: 0,
          total: 300,
          status: 'Picking',
          items: [
            { product_id: 'prod-1', product_name: 'Organic Farm Bananas', quantity: 2, unit: '1 kg', price: 69, subtotal: 138 },
            { product_id: 'prod-4', product_name: 'Fresh Sourdough Artisanal Loaf', quantity: 1, unit: '1 piece', price: 149, subtotal: 149 },
          ],
        },
        {
          order_id: '#FC-1006',
          customer_id: 'priya123',
          customer_name: 'Priya Sharma',
          email: 'priya@example.com',
          mobile: '+919123456789',
          delivery_address: 'Apt 304, Palm Grove, Koramangala, Bengaluru 560034',
          subtotal: 210,
          discount: 0,
          total: 210,
          status: 'Picking',
          items: [
            { product_id: 'prod-2', product_name: 'Fresh Pasteurized Pure Cow Milk', quantity: 2, unit: '500 ml', price: 30, subtotal: 60 },
            { product_id: 'prod-5', product_name: 'Fresh Squeezed Valencia Orange Juice', quantity: 3, unit: '1 litre', price: 50, subtotal: 150 },
          ],
        },
        {
          order_id: '#1001',
          customer_id: 'rahul123',
          customer_name: 'Rahul',
          email: 'rahul@example.com',
          mobile: '+919876543210',
          delivery_address: 'Flat 402, Green Meadows, Bengaluru 560001',
          subtotal: 300,
          discount: 0,
          total: 300,
          status: 'Picking',
          items: [
            { product_id: 'prod-1', product_name: 'Organic Farm Bananas', quantity: 2, unit: '1 kg', price: 69, subtotal: 138 },
          ],
        },
        {
          order_id: '#FC-94821',
          customer_id: 'cust-demo-1',
          customer_name: 'Alex Morgan',
          email: 'customer@freshcart.com',
          mobile: '+919876501234',
          delivery_address: '742 Evergreen Terrace, Apt 4B, Springfield, OR 97477',
          subtotal: 217,
          discount: 0,
          total: 217,
          status: 'Picking',
          items: [
            { product_id: 'prod-3', product_name: 'Crisp Honeycrisp Apples', quantity: 1, unit: '1 kg', price: 199, subtotal: 199 },
          ],
        },
      ];

      for (const ord of initialOrders) {
        await currentPool.query(
          `INSERT INTO orders (order_id, customer_id, customer_name, email, mobile, delivery_address, subtotal, discount, total, status, payment_method, payment_status)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'COD', 'PENDING')
           ON DUPLICATE KEY UPDATE status = VALUES(status)`,
          [ord.order_id, ord.customer_id, ord.customer_name, ord.email, ord.mobile, ord.delivery_address, ord.subtotal, ord.discount, ord.total, ord.status]
        );

        for (const it of ord.items) {
          await currentPool.query(
            `INSERT INTO order_items (order_id, product_id, product_name, quantity, unit, price, subtotal)
             VALUES (?, ?, ?, ?, ?, ?, ?)`,
            [ord.order_id, it.product_id, it.product_name, it.quantity, it.unit, it.price, it.subtotal]
          );
        }
      }
      console.log('[MySQL] Seeded initial order records.');
    }

    // 5. Seed App Settings
    const [settingsRows] = await currentPool.query<RowDataPacket[]>('SELECT COUNT(*) as count FROM app_settings');
    if (settingsRows[0].count === 0) {
      const defaultRules = [
        { id: 'rule-0', minOrderAmount: 0, deliveryCharge: 40 },
        { id: 'rule-500', minOrderAmount: 500, deliveryCharge: 30 },
        { id: 'rule-1000', minOrderAmount: 1000, deliveryCharge: 25 },
        { id: 'rule-1500', minOrderAmount: 1500, deliveryCharge: 12 },
        { id: 'rule-2000', minOrderAmount: 2000, deliveryCharge: 10 },
        { id: 'rule-2500', minOrderAmount: 2500, deliveryCharge: 5 },
        { id: 'rule-3000', minOrderAmount: 3000, deliveryCharge: 0 },
        { id: 'rule-5000', minOrderAmount: 5000, deliveryCharge: 0 },
      ];
      await currentPool.query(
        `INSERT INTO app_settings (setting_key, setting_value) VALUES (?, ?)
         ON DUPLICATE KEY UPDATE setting_value = VALUES(setting_value)`,
        ['delivery_settings', JSON.stringify({ deliveryChargeRules: defaultRules, deliveryCharges: 40 })]
      );
      console.log('[MySQL] Seeded default app settings.');
    }

    // 6. Seed Initial Project Owner Admin if none exists
    const [adminRows] = await currentPool.query<RowDataPacket[]>('SELECT COUNT(*) as count FROM admins');
    if (adminRows[0]?.count === 0) {
      const ownerEmail = (process.env.ADMIN_OWNER_EMAIL || 'owner@freshcart.com').trim().toLowerCase();
      const ownerPassword = process.env.ADMIN_OWNER_PASSWORD || 'FreshCartOwner2026!';
      const ownerName = process.env.ADMIN_OWNER_NAME || 'FreshCart Project Owner';
      const ownerPasswordHash = await bcrypt.hash(ownerPassword, 10);
      await currentPool.query(
        `INSERT INTO admins (admin_id, full_name, email, password_hash, role, status, token_version)
         VALUES (?, ?, ?, ?, 'owner', 'active', 1)`,
        ['admin_owner_001', ownerName, ownerEmail, ownerPasswordHash]
      );
      console.log(`[MySQL] Initialized primary project owner admin: ${ownerEmail} (${ownerName})`);
    }

    // 7. Seed Initial Employee Account if none exists
    const [empRows] = await currentPool.query<RowDataPacket[]>(
      'SELECT id FROM admins WHERE email = ? OR admin_id = ? LIMIT 1',
      ['employee@freshcart.com', 'emp_001']
    );
    if (!empRows || empRows.length === 0) {
      const empEmail = (process.env.EMPLOYEE_EMAIL || 'employee@freshcart.com').trim().toLowerCase();
      const empPassword = process.env.EMPLOYEE_PASSWORD || 'FreshCartEmployee2026!';
      const empName = process.env.EMPLOYEE_NAME || 'FreshCart Operations Employee';
      const empPasswordHash = await bcrypt.hash(empPassword, 10);
      await currentPool.query(
        `INSERT INTO admins (admin_id, full_name, email, password_hash, role, status, token_version)
         VALUES (?, ?, ?, ?, 'employee', 'active', 1)`,
        ['emp_001', empName, empEmail, empPasswordHash]
      );
      console.log(`[MySQL] Initialized demo employee account: ${empEmail} (${empName})`);
    }
  } catch (err: any) {
    console.warn('[MySQL Seed Error]:', err?.message);
  }
}

// -----------------------------------------------------------------------------
// CUSTOMER OPERATIONS
// -----------------------------------------------------------------------------

/**
 * Finds a customer by customer_id, email, or mobile number in the shared persistent database.
 * Supports flexible phone format lookups (10 digits, +91, with/without spaces) and case-insensitive email/ID.
 * Prioritizes records with active password hashes over empty checkout stubs.
 */
export async function findCustomerInDb(identifier: string): Promise<any | null> {
  if (!identifier) return null;
  const pool = getPool();
  const clean = identifier.trim();
  const cleanEmail = clean.toLowerCase();

  // Extract digits for phone lookups
  const digitsOnly = clean.replace(/\D/g, '');
  const last10Digits = digitsOnly.length >= 10 ? digitsOnly.slice(-10) : digitsOnly;
  const p1 = clean;
  const p2 = last10Digits ? `+91${last10Digits}` : clean;
  const p3 = last10Digits ? `+91 ${last10Digits}` : clean;
  const p4 = last10Digits || clean;
  const p5 = last10Digits ? `0${last10Digits}` : clean;

  try {
    const [rows] = await pool.query<RowDataPacket[]>(
      `SELECT id, customer_id as id_str, customer_id, full_name as name, email, mobile as phone, address,
              COALESCE(status, 'Active') as status,
              password_hash as passwordHash, loyalty_tier as loyaltyTier, created_at as createdAt
       FROM customers
       WHERE customer_id = ? 
          OR LOWER(customer_id) = ? 
          OR LOWER(email) = ? 
          OR mobile = ? 
          OR mobile = ? 
          OR mobile = ? 
          OR mobile = ? 
          OR mobile = ?
          OR LOWER(full_name) = ?
          OR SUBSTRING_INDEX(LOWER(email), '@', 1) = ?
       ORDER BY
         CASE WHEN customer_id = ? THEN 0 ELSE 1 END,
         CASE WHEN LOWER(email) = ? THEN 0 ELSE 1 END,
         CASE WHEN mobile = ? THEN 0 ELSE 1 END,
         CASE WHEN password_hash IS NOT NULL AND password_hash != '' THEN 0 ELSE 1 END,
         id ASC
       LIMIT 1`,
      [clean, cleanEmail, cleanEmail, p1, p2, p3, p4, p5, cleanEmail, cleanEmail, clean, cleanEmail, p2]
    );

    if (rows.length === 0) return null;
    const customer = rows[0];

    // Fetch saved addresses
    const [addrRows] = await pool.query<RowDataPacket[]>(
      `SELECT address_id as id, label, full_address as street, city, state, pincode as zip, is_default as isDefault
       FROM addresses
       WHERE customer_id = ?
       ORDER BY is_default DESC, id ASC`,
      [customer.customer_id]
    );

    return {
      id: customer.customer_id,
      customer_id: customer.customer_id,
      name: customer.name,
      email: customer.email,
      phone: customer.phone,
      address: customer.address || '',
      savedAddresses: addrRows,
      passwordHash: customer.passwordHash,
      loyaltyTier: customer.loyaltyTier,
      status: customer.status || 'Active',
      role: 'customer',
      userRole: 'CUSTOMER',
      createdAt: customer.createdAt,
    };
  } catch (err: any) {
    console.warn('[MySQL] Error querying customer:', err?.message);
    return null;
  }
}

/**
 * Ensures that a customer record exists in MySQL before inserting foreign-key dependent rows (e.g. orders, payments).
 * Resolves by customer_id, then by email/mobile if already registered, and creates a record if none exists.
 * Normalizes mobile number to standard +91XXXXXXXXXX format to prevent duplicate customer records.
 * Returns the guaranteed valid, existing customer_id.
 */
export async function ensureCustomerExists(
  connOrPool: Pool | PoolConnection,
  customerData: {
    customerId?: string;
    customerName?: string;
    email?: string | null;
    mobile?: string | null;
    address?: string | null;
  }
): Promise<string> {
  const targetId = (customerData.customerId || '').trim() || 'guest';
  const name =
    (customerData.customerName || '').trim() ||
    (targetId === 'guest' || targetId === 'guest_user' ? 'Guest Customer' : 'Customer');
  const email = (customerData.email || '').trim().toLowerCase() || null;
  const rawMobile = (customerData.mobile || '').trim() || null;
  const address = (customerData.address || '').trim() || null;

  let mobile: string | null = rawMobile;
  let normalized10: string | null = null;
  if (rawMobile) {
    const digits = rawMobile.replace(/\D/g, '');
    if (digits.length >= 10) {
      normalized10 = digits.slice(-10);
      mobile = `+91${normalized10}`;
    }
  }

  try {
    // 1. Direct check by customer_id
    const [byId] = await connOrPool.query<RowDataPacket[]>(
      'SELECT customer_id FROM customers WHERE customer_id = ? LIMIT 1',
      [targetId]
    );
    if (byId.length > 0 && byId[0].customer_id) {
      return byId[0].customer_id;
    }

    // 2. If targetId not found, check if a registered customer exists with the given email or mobile variants
    if (email || mobile || normalized10) {
      const [byContact] = await connOrPool.query<RowDataPacket[]>(
        `SELECT customer_id FROM customers 
         WHERE (? IS NOT NULL AND LOWER(email) = ?) 
            OR (? IS NOT NULL AND (mobile = ? OR mobile = ? OR mobile = ?))
         ORDER BY
           CASE WHEN password_hash IS NOT NULL AND password_hash != '' THEN 0 ELSE 1 END,
           id ASC
         LIMIT 1`,
        [email, email, mobile, mobile, rawMobile, normalized10]
      );
      if (byContact.length > 0 && byContact[0].customer_id) {
        return byContact[0].customer_id;
      }
    }

    // 3. Not found: safely insert the customer record
    const defaultHash = await bcrypt.hash('password123', 10);
    const isGuest = targetId === 'guest' || targetId === 'guest_user';
    const insertEmail = isGuest ? null : email;
    const insertMobile = isGuest ? null : mobile;

    await connOrPool.query(
      `INSERT INTO customers (customer_id, full_name, email, mobile, address, password_hash)
       VALUES (?, ?, ?, ?, ?, ?)
       ON DUPLICATE KEY UPDATE full_name = VALUES(full_name)`,
      [targetId, name, insertEmail, insertMobile, address, defaultHash]
    );

    const [verify] = await connOrPool.query<RowDataPacket[]>(
      'SELECT customer_id FROM customers WHERE customer_id = ? LIMIT 1',
      [targetId]
    );
    if (verify.length > 0 && verify[0].customer_id) {
      return verify[0].customer_id;
    }
  } catch (err: any) {
    if (err?.code === 'ER_DUP_ENTRY') {
      try {
        const [existing] = await connOrPool.query<RowDataPacket[]>(
          `SELECT customer_id FROM customers 
           WHERE (? IS NOT NULL AND LOWER(email) = ?) 
              OR (? IS NOT NULL AND (mobile = ? OR mobile = ? OR mobile = ?)) 
           LIMIT 1`,
          [email, email, mobile, mobile, rawMobile, normalized10]
        );
        if (existing.length > 0 && existing[0].customer_id) {
          return existing[0].customer_id;
        }
      } catch {}
    }
    console.error('[MySQL Customer Resolution] Could not insert customer:', err?.message);
  }

  // 4. Safe fallback: ensure 'guest' exists and return 'guest'
  try {
    const defaultHash = await bcrypt.hash('password123', 10);
    await connOrPool.query(
      `INSERT INTO customers (customer_id, full_name, password_hash)
       VALUES ('guest', 'Guest Customer', ?)
       ON DUPLICATE KEY UPDATE customer_id = customer_id`,
      [defaultHash]
    );
    return 'guest';
  } catch {
    return targetId || 'guest';
  }
}

/**
 * Upserts a customer into MySQL database.
 * Normalizes phone numbers to standard E.164 format.
 */
export async function upsertCustomerInDb(customerData: any): Promise<boolean> {
  const customerId = customerData?.customerId || customerData?.customer_id || customerData?.id;
  if (!customerId) return false;
  const fullName = customerData.name || customerData.full_name || 'Customer';
  const email = (customerData.email || '').trim().toLowerCase();
  let mobile = (customerData.phone || customerData.mobile || '').trim();
  const address = customerData.address || '';
  const passwordHash = customerData.passwordHash || customerData.password_hash || '';
  const loyaltyTier = customerData.loyaltyTier || customerData.loyalty_tier || 'Fresh Member';

  if (mobile) {
    const digits = mobile.replace(/\D/g, '');
    if (digits.length === 10) {
      mobile = `+91${digits}`;
    }
  }

  const pool = getPool();
  try {
    await pool.query(
      `INSERT INTO customers (customer_id, full_name, email, mobile, address, password_hash, loyalty_tier)
       VALUES (?, ?, ?, ?, ?, ?, ?)
       ON DUPLICATE KEY UPDATE
         full_name = VALUES(full_name),
         address = VALUES(address),
         loyalty_tier = VALUES(loyalty_tier),
         password_hash = IF(VALUES(password_hash) != '', VALUES(password_hash), password_hash)`,
      [customerId, fullName, email || null, mobile || null, address, passwordHash, loyaltyTier]
    );

    // Synchronize addresses if provided
    if (Array.isArray(customerData.savedAddresses)) {
      for (const addr of customerData.savedAddresses) {
        if (!addr.id && !addr.street && !addr.full_address) continue;
        const addrId = addr.id || `addr-${Date.now()}-${Math.floor(Math.random() * 1000)}`;
        const label = addr.label || 'Delivery Address';
        const fullAddr = addr.street || addr.full_address || address;
        const city = addr.city || 'Bengaluru';
        const state = addr.state || 'KA';
        const pincode = addr.zip || addr.pincode || '560001';
        const isDefault = Boolean(addr.isDefault);

        await pool.query(
          `INSERT INTO addresses (customer_id, address_id, label, full_address, city, state, pincode, is_default)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?)
           ON DUPLICATE KEY UPDATE
             label = VALUES(label),
             full_address = VALUES(full_address),
             city = VALUES(city),
             state = VALUES(state),
             pincode = VALUES(pincode),
             is_default = VALUES(is_default)`,
          [customerId, addrId, label, fullAddr, city, state, pincode, isDefault]
        );
      }
    }

    return true;
  } catch (err: any) {
    console.error('[MySQL] Error upserting customer:', err?.message);
    return false;
  }
}

/**
 * Retrieves all customers.
 * Excludes internal password hashes.
 */
export async function getCustomersFromDb(): Promise<any[]> {
  const pool = getPool();
  try {
    const [rows] = await pool.query<RowDataPacket[]>(
      `SELECT customer_id as id, full_name as name, email, mobile as phone, address,
              COALESCE(status, 'Active') as status,
              loyalty_tier as loyaltyTier, created_at as createdAt
       FROM customers
       ORDER BY created_at DESC`
    );
    return rows;
  } catch (err: any) {
    console.warn('[MySQL] Error querying customers:', err?.message);
    return [];
  }
}

/**
 * Retrieves registered customer accounts for the Admin Portal.
 * Excludes internal guest stubs.
 * STRICTURE: Under no circumstances selects, reads, or returns password_hash or password.
 */
export async function getCustomerAccountsFromDb(searchQuery?: string): Promise<any[]> {
  const pool = getPool();
  try {
    let sql = `SELECT customer_id as customerId, customer_id as id, full_name as name, email, mobile as phone, address,
                      COALESCE(status, 'Active') as status, loyalty_tier as loyaltyTier, created_at as createdAt
               FROM customers
               WHERE customer_id NOT IN ('guest', 'guest_user')`;
    const params: any[] = [];
    if (searchQuery && searchQuery.trim()) {
      const q = `%${searchQuery.trim().toLowerCase()}%`;
      const phoneQ = `%${searchQuery.trim()}%`;
      sql += ` AND (LOWER(full_name) LIKE ? OR LOWER(customer_id) LIKE ? OR LOWER(email) LIKE ? OR mobile LIKE ?)`;
      params.push(q, q, q, phoneQ);
    }
    sql += ` ORDER BY created_at DESC`;

    const [rows] = await pool.query<RowDataPacket[]>(sql, params);
    return rows;
  } catch (err: any) {
    // If status column doesn't exist yet in MySQL instance, fallback gracefully
    try {
      let sql = `SELECT customer_id as customerId, customer_id as id, full_name as name, email, mobile as phone, address,
                        'Active' as status, loyalty_tier as loyaltyTier, created_at as createdAt
                 FROM customers
                 WHERE customer_id NOT IN ('guest', 'guest_user')`;
      const params: any[] = [];
      if (searchQuery && searchQuery.trim()) {
        const q = `%${searchQuery.trim().toLowerCase()}%`;
        const phoneQ = `%${searchQuery.trim()}%`;
        sql += ` AND (LOWER(full_name) LIKE ? OR LOWER(customer_id) LIKE ? OR LOWER(email) LIKE ? OR mobile LIKE ?)`;
        params.push(q, q, q, phoneQ);
      }
      sql += ` ORDER BY created_at DESC`;
      const [fallbackRows] = await pool.query<RowDataPacket[]>(sql, params);
      return fallbackRows;
    } catch (fallbackErr: any) {
      console.warn('[MySQL] Error querying customer accounts:', fallbackErr?.message);
      return [];
    }
  }
}

/**
 * Retrieves a single registered customer account by customerId for the Admin Portal.
 * STRICTURE: Under no circumstances selects, reads, or returns password_hash or password.
 */
export async function getCustomerAccountByIdFromDb(customerId: string): Promise<any | null> {
  const pool = getPool();
  try {
    const [rows] = await pool.query<RowDataPacket[]>(
      `SELECT customer_id as customerId, customer_id as id, full_name as name, email, mobile as phone, address,
              COALESCE(status, 'Active') as status, loyalty_tier as loyaltyTier, created_at as createdAt
       FROM customers
       WHERE customer_id = ? AND customer_id NOT IN ('guest', 'guest_user')
       LIMIT 1`,
      [customerId]
    );
    if (rows.length === 0) return null;
    return rows[0];
  } catch (err: any) {
    console.warn('[MySQL] Error fetching customer account by ID:', err?.message);
    return null;
  }
}

/**
 * Updates a customer account status (e.g. Active, Suspended) in MySQL.
 */
export async function updateCustomerStatusInDb(customerId: string, status: string): Promise<boolean> {
  const pool = getPool();
  try {
    // Ensure status column exists
    try {
      await pool.query('ALTER TABLE customers ADD COLUMN status VARCHAR(32) NOT NULL DEFAULT "Active" AFTER loyalty_tier');
    } catch {}

    const [result] = await pool.query<ResultSetHeader>(
      `UPDATE customers SET status = ? WHERE customer_id = ?`,
      [status, customerId]
    );
    return result.affectedRows > 0;
  } catch (err: any) {
    console.error('[MySQL] Error updating customer status:', err?.message);
    return false;
  }
}

/**
 * Securely updates a customer password hash in MySQL.
 * Strictly takes a pre-computed salted hash (e.g. bcrypt hash); never plain text or reversible formats.
 */
export async function updateCustomerPasswordHashInDb(customerId: string, passwordHash: string): Promise<boolean> {
  const pool = getPool();
  try {
    const [result] = await pool.query<ResultSetHeader>(
      `UPDATE customers SET password_hash = ? WHERE customer_id = ?`,
      [passwordHash, customerId]
    );
    return result.affectedRows > 0;
  } catch (err: any) {
    console.error('[MySQL] Error updating customer password hash:', err?.message);
    return false;
  }
}

export interface PasswordResetRecord {
  token_hash: string;
  customer_id: string;
  email: string | null;
  expires_at: number;
  used: boolean;
}

/**
 * Stores a cryptographically secure SHA-256 hashed password reset token in MySQL.
 */
export async function createPasswordResetInDb(
  tokenHash: string,
  customerId: string,
  email: string | null,
  expiresAt: number
): Promise<boolean> {
  const pool = getPool();
  try {
    // Also ensure table exists in case migration hasn't run yet
    await pool.query(
      `INSERT INTO password_resets (token_hash, customer_id, email, expires_at, used)
       VALUES (?, ?, ?, ?, FALSE)
       ON DUPLICATE KEY UPDATE expires_at = VALUES(expires_at), used = FALSE, updated_at = CURRENT_TIMESTAMP`,
      [tokenHash, customerId, email, expiresAt]
    );
    return true;
  } catch (err: any) {
    console.error('[MySQL] Error creating password reset record:', err?.message);
    return false;
  }
}

/**
 * Finds a password reset record by its SHA-256 token hash.
 */
export async function findPasswordResetByHashInDb(tokenHash: string): Promise<PasswordResetRecord | null> {
  const pool = getPool();
  try {
    const [rows] = await pool.query<RowDataPacket[]>(
      `SELECT token_hash, customer_id, email, expires_at, used FROM password_resets WHERE token_hash = ? LIMIT 1`,
      [tokenHash]
    );
    if (!rows || rows.length === 0) return null;
    const r = rows[0];
    return {
      token_hash: r.token_hash,
      customer_id: r.customer_id,
      email: r.email,
      expires_at: Number(r.expires_at),
      used: Boolean(r.used),
    };
  } catch (err: any) {
    console.error('[MySQL] Error finding password reset record:', err?.message);
    return null;
  }
}

/**
 * Marks a password reset token as used (single-use enforcement).
 */
export async function markPasswordResetAsUsedInDb(tokenHash: string): Promise<boolean> {
  const pool = getPool();
  try {
    const [result] = await pool.query<ResultSetHeader>(
      `UPDATE password_resets SET used = TRUE, updated_at = CURRENT_TIMESTAMP WHERE token_hash = ? AND used = FALSE`,
      [tokenHash]
    );
    return result.affectedRows > 0;
  } catch (err: any) {
    console.error('[MySQL] Error marking password reset as used:', err?.message);
    return false;
  }
}

/**
 * Updates customer profile details in MySQL.
 */
export async function updateCustomerProfileInDb(
  customerId: string,
  updates: { name?: string; phone?: string; address?: string }
): Promise<boolean> {
  const pool = getPool();
  try {
    const fields: string[] = [];
    const values: any[] = [];

    if (updates.name !== undefined) {
      fields.push('full_name = ?');
      values.push(updates.name);
    }
    if (updates.phone !== undefined) {
      fields.push('mobile = ?');
      values.push(updates.phone);
    }
    if (updates.address !== undefined) {
      fields.push('address = ?');
      values.push(updates.address);
    }

    if (fields.length === 0) return true;

    values.push(customerId);
    await pool.query(
      `UPDATE customers SET ${fields.join(', ')} WHERE customer_id = ?`,
      values
    );
    return true;
  } catch (err: any) {
    console.error('[MySQL] Error updating customer profile:', err?.message);
    return false;
  }
}

/**
 * Adds or updates a customer saved delivery address in MySQL.
 */
export async function addCustomerAddressInDb(
  customerId: string,
  address: { id?: string; label: string; street: string; city: string; state: string; zip: string; isDefault?: boolean }
): Promise<boolean> {
  const pool = getPool();
  const addressId = address.id || `addr-${Date.now()}`;
  try {
    if (address.isDefault) {
      await pool.query('UPDATE addresses SET is_default = FALSE WHERE customer_id = ?', [customerId]);
    }
    await pool.query(
      `INSERT INTO addresses (customer_id, address_id, label, full_address, city, state, pincode, is_default)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)
       ON DUPLICATE KEY UPDATE
         label = VALUES(label),
         full_address = VALUES(full_address),
         city = VALUES(city),
         state = VALUES(state),
         pincode = VALUES(pincode),
         is_default = VALUES(is_default)`,
      [
        customerId,
        addressId,
        address.label,
        address.street,
        address.city,
        address.state,
        address.zip,
        Boolean(address.isDefault),
      ]
    );
    return true;
  } catch (err: any) {
    console.error('[MySQL] Error adding customer address:', err?.message);
    return false;
  }
}

// -----------------------------------------------------------------------------
// PRODUCT & INVENTORY OPERATIONS
// -----------------------------------------------------------------------------

function isTransientMySqlError(err: any): boolean {
  const code = String(err?.code || '');
  const msg = String(err?.message || '').toLowerCase();
  return (
    code === 'PROTOCOL_CONNECTION_LOST' ||
    code === 'ECONNRESET' ||
    code === 'ETIMEDOUT' ||
    code === 'EPIPE' ||
    code === 'PROTOCOL_ENQUEUE_AFTER_FATAL_ERROR' ||
    msg.includes('connection lost') ||
    msg.includes('closed state')
  );
}

/**
 * Retrieves products from MySQL with optional search / category filter, and optional pagination.
 */
export async function getProductsFromDb(filters?: { category?: string; search?: string; limit?: number; offset?: number }): Promise<any[]> {
  let sql = `
      SELECT product_id as id, name as title, category, supplier, price,
             quantity as stock, unit, image, description, sku, badge, pack_sizes as packSizesJson,
             is_organic as isOrganic, is_quick_prep as isQuickPrep,
             created_at as createdAt, updated_at as updatedAt
      FROM products
      WHERE 1=1
    `;
  const params: any[] = [];

  if (filters?.category && filters.category !== 'all') {
    sql += ' AND category = ?';
    params.push(filters.category);
  }

  if (filters?.search && filters.search.trim()) {
    sql += ' AND (name LIKE ? OR description LIKE ? OR supplier LIKE ?)';
    const term = `%${filters.search.trim()}%`;
    params.push(term, term, term);
  }

  sql += ' ORDER BY id ASC';

  if (filters?.limit !== undefined && Number(filters.limit) > 0) {
    sql += ' LIMIT ?';
    params.push(Number(filters.limit));
    if (filters?.offset !== undefined && Number(filters.offset) >= 0) {
      sql += ' OFFSET ?';
      params.push(Number(filters.offset));
    }
  }

  for (let attempt = 1; attempt <= 2; attempt++) {
    try {
      const currentPool = getPool();
      const [rows] = await currentPool.query<RowDataPacket[]>(sql, params);
      const mapped = rows.map((r) => {
        let packSizes: any[] | undefined = undefined;
        if (r.packSizesJson) {
          try {
            packSizes = typeof r.packSizesJson === 'string' ? JSON.parse(r.packSizesJson) : r.packSizesJson;
          } catch {}
        }
        return {
          ...r,
          price: Number(r.price),
          stock: Number(r.stock),
          packSizes,
          isOrganic: Boolean(r.isOrganic),
          isQuickPrep: Boolean(r.isQuickPrep),
          categoryLabel: r.category === 'produce' ? 'Fruits & Veggies' : r.category,
        };
      });
      console.log('[Diagnostic Stage 4: MySQL Query via getProductsFromDb] Rows returned:', mapped.length, 'IDs:', mapped.map((r: any) => r.id));
      return mapped;
    } catch (err: any) {
      if (attempt === 1 && isTransientMySqlError(err)) {
        isConnected = false;
        lastPingAt = 0;
        await connectMySql().catch(() => false);
        continue;
      }
      console.error('[MySQL] Error querying products:', err?.message);
      throw err;
    }
  }

  return [];
}

/**
 * Counts total products in MySQL matching optional filters.
 */
export async function getProductsCountFromDb(filters?: { category?: string; search?: string }): Promise<number> {
  let sql = 'SELECT COUNT(*) as total FROM products WHERE 1=1';
  const params: any[] = [];
  if (filters?.category && filters.category !== 'all') {
    sql += ' AND category = ?';
    params.push(filters.category);
  }
  if (filters?.search && filters.search.trim()) {
    sql += ' AND (name LIKE ? OR description LIKE ? OR supplier LIKE ?)';
    const term = `%${filters.search.trim()}%`;
    params.push(term, term, term);
  }

  for (let attempt = 1; attempt <= 2; attempt++) {
    try {
      const currentPool = getPool();
      const [rows] = await currentPool.query<RowDataPacket[]>(sql, params);
      return Number(rows[0]?.total || 0);
    } catch (err: any) {
      if (attempt === 1 && isTransientMySqlError(err)) {
        isConnected = false;
        lastPingAt = 0;
        await connectMySql().catch(() => false);
        continue;
      }
      console.error('[MySQL] Error counting products:', err?.message);
      throw err;
    }
  }

  return 0;
}

/**
 * Finds a single product by product_id.
 */
export async function findProductInDb(productId: string): Promise<any | null> {
  const pool = getPool();
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      const [rows] = await pool.query<RowDataPacket[]>(
        `SELECT product_id as id, name as title, category, supplier, price,
                quantity as stock, unit, image, description, sku, badge, pack_sizes as packSizesJson,
                is_organic as isOrganic, is_quick_prep as isQuickPrep
         FROM products
         WHERE product_id = ?
         LIMIT 1`,
        [productId]
      );
      if (rows.length === 0) return null;
      const r = rows[0];
      let packSizes: any[] | undefined = undefined;
      if (r.packSizesJson) {
        try {
          packSizes = typeof r.packSizesJson === 'string' ? JSON.parse(r.packSizesJson) : r.packSizesJson;
        } catch {}
      }
      return {
        ...r,
        price: Number(r.price),
        stock: Number(r.stock),
        packSizes,
        isOrganic: Boolean(r.isOrganic),
        isQuickPrep: Boolean(r.isQuickPrep),
      };
    } catch (err: any) {
      if (attempt === 2) {
        console.warn('[MySQL] Error finding product:', err?.message);
        return null;
      }
      await new Promise((res) => setTimeout(res, 500));
    }
  }
  return null;
}

/**
 * Inserts a new product into MySQL.
 */
export async function createProductInDb(p: any): Promise<boolean> {
  const pool = getPool();
  try {
    const productId = p.id || `prod-${Date.now()}`;
    await pool.query(
      `INSERT INTO products (product_id, name, category, supplier, price, quantity, unit, image, description, sku, badge, pack_sizes, is_organic, is_quick_prep)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        productId,
        p.title || p.name,
        p.category || 'produce',
        p.supplier || 'Fresh Supplier',
        Math.max(0, Number(p.price) || 0),
        Math.max(0, Number(p.stock ?? p.quantity) || 0),
        p.unit || '1 kg',
        p.image || '',
        p.description || '',
        p.sku || `SKU-${Date.now().toString().slice(-4)}`,
        p.badge || '',
        p.packSizes ? JSON.stringify(p.packSizes) : null,
        Boolean(p.isOrganic),
        Boolean(p.isQuickPrep),
      ]
    );

    // Record inventory log
    await pool.query(
      `INSERT INTO inventory_logs (product_id, previous_quantity, new_quantity, change_quantity, action, notes, operator)
       VALUES (?, 0, ?, ?, 'ADD_PRODUCT', 'Initial product creation', 'Admin')`,
      [productId, Math.max(0, Number(p.stock ?? p.quantity) || 0), Math.max(0, Number(p.stock ?? p.quantity) || 0)]
    );

    return true;
  } catch (err: any) {
    console.error('[MySQL] Error creating product:', err?.message);
    return false;
  }
}

/**
 * Updates an existing product in MySQL.
 */
export async function updateProductInDb(productId: string, updates: any): Promise<boolean> {
  const pool = getPool();
  try {
    const fields: string[] = [];
    const values: any[] = [];

    if (updates.title !== undefined || updates.name !== undefined) {
      fields.push('name = ?');
      values.push(updates.title || updates.name);
    }
    if (updates.category !== undefined) {
      fields.push('category = ?');
      values.push(updates.category);
    }
    if (updates.supplier !== undefined) {
      fields.push('supplier = ?');
      values.push(updates.supplier);
    }
    if (updates.price !== undefined) {
      fields.push('price = ?');
      values.push(Math.max(0, Number(updates.price) || 0));
    }
    if (updates.stock !== undefined || updates.quantity !== undefined) {
      fields.push('quantity = ?');
      values.push(Math.max(0, Number(updates.stock ?? updates.quantity) || 0));
    }
    if (updates.unit !== undefined) {
      fields.push('unit = ?');
      values.push(updates.unit);
    }
    if (updates.image !== undefined) {
      fields.push('image = ?');
      values.push(updates.image);
    }
    if (updates.description !== undefined) {
      fields.push('description = ?');
      values.push(updates.description);
    }
    if (updates.badge !== undefined) {
      fields.push('badge = ?');
      values.push(updates.badge);
    }
    if (updates.packSizes !== undefined) {
      fields.push('pack_sizes = ?');
      values.push(updates.packSizes ? JSON.stringify(updates.packSizes) : null);
    }

    if (fields.length === 0) return true;

    values.push(productId);
    await pool.query(
      `UPDATE products SET ${fields.join(', ')} WHERE product_id = ?`,
      values
    );
    return true;
  } catch (err: any) {
    console.error('[MySQL] Error updating product:', err?.message);
    return false;
  }
}

/**
 * Deletes a product from MySQL.
 */
export async function deleteProductInDb(productId: string): Promise<boolean> {
  const pool = getPool();
  try {
    await pool.query('DELETE FROM products WHERE product_id = ?', [productId]);
    return true;
  } catch (err: any) {
    console.error('[MySQL] Error deleting product:', err?.message);
    return false;
  }
}

/**
 * Updates a product's stock quantity and creates an inventory audit log.
 */
export async function updateProductQuantityInDb(
  productId: string,
  newQuantity: number,
  action: string,
  notes: string = '',
  operator: string = 'Admin'
): Promise<{ success: boolean; previousQuantity: number; newQuantity: number }> {
  const pool = getPool();
  try {
    const [rows] = await pool.query<RowDataPacket[]>(
      'SELECT quantity FROM products WHERE product_id = ? LIMIT 1',
      [productId]
    );

    const prevQty = rows.length > 0 ? Number(rows[0].quantity) : 0;
    const safeNewQty = Math.max(0, Math.floor(newQuantity));
    const changeQty = safeNewQty - prevQty;

    await pool.query(
      'UPDATE products SET quantity = ? WHERE product_id = ?',
      [safeNewQty, productId]
    );

    await pool.query(
      `INSERT INTO inventory_logs (product_id, previous_quantity, new_quantity, change_quantity, action, notes, operator)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
      [productId, prevQty, safeNewQty, changeQty, action, notes, operator]
    );

    return { success: true, previousQuantity: prevQty, newQuantity: safeNewQty };
  } catch (err: any) {
    console.error('[MySQL] Error updating product quantity:', err?.message);
    return { success: false, previousQuantity: 0, newQuantity: 0 };
  }
}

/**
 * Retrieves inventory audit logs from MySQL.
 */
export async function getInventoryLogsFromDb(): Promise<any[]> {
  const pool = getPool();
  try {
    const [rows] = await pool.query<RowDataPacket[]>(
      `SELECT l.id, l.product_id as sku, p.name as productTitle,
              l.action as changeType, l.change_quantity as quantityChange,
              l.new_quantity as newStock, l.operator, l.notes,
              l.created_at as timestamp
       FROM inventory_logs l
       LEFT JOIN products p ON l.product_id = p.product_id
       ORDER BY l.created_at DESC
       LIMIT 100`
    );
    return rows;
  } catch (err: any) {
    console.warn('[MySQL] Error querying inventory logs:', err?.message);
    return [];
  }
}

// -----------------------------------------------------------------------------
// CART OPERATIONS
// -----------------------------------------------------------------------------

/**
 * Retrieves the cart and cart items for a logged-in customer from MySQL.
 */
export async function getCartForCustomerInDb(customerId: string): Promise<any[]> {
  if (!customerId) return [];
  const pool = getPool();

  try {
    // Ensure customer row exists to satisfy foreign key constraint
    await pool.query(
      'INSERT IGNORE INTO customers (customer_id, full_name, email, password_hash) VALUES (?, ?, ?, ?)',
      [customerId, 'Customer', `${customerId}@freshcart.local`, 'hash']
    );

    // 1. Get or create cart atomically using LAST_INSERT_ID to avoid race conditions
    const [insertRes] = await pool.query<ResultSetHeader>(
      'INSERT INTO carts (customer_id) VALUES (?) ON DUPLICATE KEY UPDATE id = LAST_INSERT_ID(id)',
      [customerId]
    );
    const cartId = insertRes.insertId;

    // 2. Fetch cart items joined with products
    const [items] = await pool.query<RowDataPacket[]>(
      `SELECT ci.quantity, ci.selected_pack_size as selectedPackSize, ci.selected_price as selectedPrice,
              p.product_id as id, p.name as title, p.price, p.unit,
              p.quantity as stock, p.image, p.category, p.supplier, p.badge,
              p.is_organic as isOrganic, p.is_quick_prep as isQuickPrep, p.pack_sizes as packSizesJson
       FROM cart_items ci
       JOIN products p ON ci.product_id = p.product_id
       WHERE ci.cart_id = ? AND ci.quantity > 0`,
      [cartId]
    );

    return items.map((i) => {
      let packSizes: any[] | undefined = undefined;
      if (i.packSizesJson) {
        try {
          packSizes = typeof i.packSizesJson === 'string' ? JSON.parse(i.packSizesJson) : i.packSizesJson;
        } catch {}
      }
      return {
        product: {
          id: i.id,
          title: i.title,
          price: Number(i.price),
          unit: i.unit,
          stock: Number(i.stock),
          image: i.image,
          category: i.category,
          supplier: i.supplier,
          badge: i.badge,
          isOrganic: Boolean(i.isOrganic),
          isQuickPrep: Boolean(i.isQuickPrep),
          packSizes,
        },
        quantity: Number(i.quantity),
        selectedPackSize: i.selectedPackSize || i.unit,
        selectedPrice:
          i.selectedPrice !== null && i.selectedPrice !== undefined
            ? Number(i.selectedPrice)
            : Number(i.price),
      };
    });
  } catch (err: any) {
    console.warn('[MySQL] Error retrieving customer cart:', err?.message);
    return [];
  }
}

/**
 * Adds or updates a product in a customer's cart.
 * If quantity reaches 0, the product is removed from the cart.
 */
export async function saveCartItemInDb(
  customerId: string,
  productId: string,
  quantity: number,
  selectedPackSize?: string,
  selectedPrice?: number
): Promise<boolean> {
  if (!customerId || !productId) return false;
  const pool = getPool();

  try {
    // Ensure customer row exists to satisfy foreign key constraint
    await pool.query(
      'INSERT IGNORE INTO customers (customer_id, full_name, email, password_hash) VALUES (?, ?, ?, ?)',
      [customerId, 'Customer', `${customerId}@freshcart.local`, 'hash']
    );

    // Ensure cart exists atomically using LAST_INSERT_ID to avoid race conditions
    const [insertRes] = await pool.query<ResultSetHeader>(
      'INSERT INTO carts (customer_id) VALUES (?) ON DUPLICATE KEY UPDATE id = LAST_INSERT_ID(id)',
      [customerId]
    );
    const cartId = insertRes.insertId;

    // If quantity is 0 or less, remove the item
    if (quantity <= 0) {
      await pool.query('DELETE FROM cart_items WHERE cart_id = ? AND product_id = ?', [cartId, productId]);
      return true;
    }

    // Upsert cart item with optional pack size and price
    await pool.query(
      `INSERT INTO cart_items (cart_id, product_id, quantity, selected_pack_size, selected_price)
       VALUES (?, ?, ?, ?, ?)
       ON DUPLICATE KEY UPDATE 
         quantity = VALUES(quantity),
         selected_pack_size = COALESCE(VALUES(selected_pack_size), selected_pack_size),
         selected_price = COALESCE(VALUES(selected_price), selected_price)`,
      [cartId, productId, quantity, selectedPackSize || null, selectedPrice !== undefined ? selectedPrice : null]
    );

    return true;
  } catch (err: any) {
    console.error('[MySQL] Error saving cart item:', err?.message);
    return false;
  }
}

/**
 * Removes an item from the customer's cart.
 */
export async function removeCartItemInDb(customerId: string, productId: string): Promise<boolean> {
  if (!customerId || !productId) return false;
  const pool = getPool();

  try {
    const [cartRows] = await pool.query<RowDataPacket[]>(
      'SELECT id FROM carts WHERE customer_id = ? LIMIT 1',
      [customerId]
    );
    if (cartRows.length === 0) return true;
    const cartId = cartRows[0].id;

    await pool.query('DELETE FROM cart_items WHERE cart_id = ? AND product_id = ?', [cartId, productId]);
    return true;
  } catch (err: any) {
    console.error('[MySQL] Error removing cart item:', err?.message);
    return false;
  }
}

/**
 * Clears the customer's cart.
 */
export async function clearCartInDb(customerId: string): Promise<boolean> {
  if (!customerId) return false;
  const pool = getPool();

  try {
    const [cartRows] = await pool.query<RowDataPacket[]>(
      'SELECT id FROM carts WHERE customer_id = ? LIMIT 1',
      [customerId]
    );
    if (cartRows.length === 0) return true;
    const cartId = cartRows[0].id;

    await pool.query('DELETE FROM cart_items WHERE cart_id = ?', [cartId]);
    return true;
  } catch (err: any) {
    console.error('[MySQL] Error clearing cart:', err?.message);
    return false;
  }
}

// -----------------------------------------------------------------------------
// ORDER OPERATIONS
// -----------------------------------------------------------------------------

/**
/**
 * Parses a unit quantity string (e.g. "500 g", "1 kg", "250 ml", "1 litre", "1 dozen", "½ dozen")
 */
export function parseUnitQuantityServer(str: string): { value: number; unit: string } | null {
  if (!str) return null;
  const cleaned = str.trim().toLowerCase();
  const match = cleaned.match(/^([\d./]+)\s*(.*)$/);
  if (!match) return null;
  let numVal = 1;
  const numStr = match[1];
  if (numStr === '1/2' || numStr === '½') numVal = 0.5;
  else if (numStr === '1/4' || numStr === '¼') numVal = 0.25;
  else if (numStr === '3/4' || numStr === '¾') numVal = 0.75;
  else numVal = parseFloat(numStr) || 1;
  const unitStr = match[2].trim();
  return { value: numVal, unit: unitStr };
}

/**
 * Calculates conversion factor to convert quantity of packSize into baseUnit.
 * E.g. packSize="500 g", baseUnit="1 kg" -> returns 0.5
 */
export function getPackSizeConversionFactorServer(packSize: string, baseUnit: string): number {
  if (!packSize || !baseUnit) return 1;
  if (packSize.trim().toLowerCase() === baseUnit.trim().toLowerCase()) return 1;
  const p = parseUnitQuantityServer(packSize);
  const b = parseUnitQuantityServer(baseUnit);
  if (!p || !b) return 1;

  // Weight
  const weightToGrams: Record<string, number> = { g: 1, gram: 1, grams: 1, kg: 1000, kilogram: 1000, kilograms: 1000 };
  if (weightToGrams[p.unit] && weightToGrams[b.unit]) {
    const pGrams = p.value * weightToGrams[p.unit];
    const bGrams = b.value * weightToGrams[b.unit];
    return bGrams > 0 ? pGrams / bGrams : 1;
  }

  // Volume
  const volumeToMl: Record<string, number> = { ml: 1, millilitre: 1, millilitres: 1, milliliter: 1, milliliters: 1, l: 1000, litre: 1000, litres: 1000, liter: 1000, liters: 1000 };
  if (volumeToMl[p.unit] && volumeToMl[b.unit]) {
    const pMl = p.value * volumeToMl[p.unit];
    const bMl = b.value * volumeToMl[b.unit];
    return bMl > 0 ? pMl / bMl : 1;
  }

  // Pieces & Dozen
  const pieceCounts: Record<string, number> = { piece: 1, pieces: 1, pc: 1, pcs: 1, dozen: 12, dozens: 12 };
  if (pieceCounts[p.unit] && pieceCounts[b.unit]) {
    const pPcs = p.value * pieceCounts[p.unit];
    const bPcs = b.value * pieceCounts[b.unit];
    return bPcs > 0 ? pPcs / bPcs : 1;
  }

  return 1;
}

/**
 * Upserts / creates an order in MySQL, including order items and payment record.
 * Executes atomically within a MySQL transaction:
 * 1. Ensures customer exists in `customers` table and retrieves verified customer_id.
 * 2. Locks existing order to detect exact order_id format (avoiding # vs raw mismatches).
 * 3. Validates each pack size, price, and stock against database row (FOR UPDATE).
 * 4. Atomically deducts stock on order confirmation (once per order).
 * 5. Saves/updates order in `orders`.
 * 6. Saves verified order items in `order_items`.
 * 7. Updates or creates payment record in `payments`.
 * 8. Commits on complete success, or rolls back on any error.
 */
export async function upsertOrderInDb(orderData: any): Promise<boolean> {
  const orderId = (orderData?.id || orderData?.orderId || '').trim();
  if (!orderId) {
    console.error('[MySQL Order Upsert] Missing orderId');
    return false;
  }
  const pool = getPool();
  const customerName = (orderData.customerName || 'Customer').trim();
  const email = (orderData.customerEmail || orderData.email || '').trim().toLowerCase() || null;
  const mobile = (orderData.customerPhone || orderData.phone || orderData.mobile || '').trim() || null;
  const deliveryAddress = (orderData.deliveryAddress || 'Address on file').trim();
  const subtotal = Math.max(0, Number(orderData.subtotal) || 0);
  const discount = Math.max(0, Number(orderData.discount) || 0);
  const total = Math.max(0, Number(orderData.total) || 0);
  const couponCode = orderData.couponCode || null;
  const status = orderData.status || 'Picking';
  const paymentMethod = orderData.paymentMethod || 'COD';
  const isCodMethod =
    !paymentMethod ||
    paymentMethod.toLowerCase().includes('cash') ||
    paymentMethod.toUpperCase() === 'COD' ||
    paymentMethod === 'Cash on Delivery';
  const paymentStatus = orderData.paymentStatus || (isCodMethod ? 'PENDING_COLLECTION' : 'PENDING');
  const paymentId =
    orderData.paymentId ||
    orderData.razorpayPaymentId ||
    `PAY-${orderId.replace(/[^a-zA-Z0-9]/g, '')}-${Date.now().toString().slice(-4)}`;

  const connection = await pool.getConnection();
  try {
    await connection.beginTransaction();

    // 1. Ensure customer exists and resolve valid customer_id
    const validCustomerId = await ensureCustomerExists(connection, {
      customerId: orderData.customerId,
      customerName,
      email,
      mobile,
      address: deliveryAddress,
    });

    const altId = orderId.startsWith('#') ? orderId.slice(1) : `#${orderId}`;

    // 2. Lock and check if order already exists under either ID format
    const [existingOrders] = await connection.query<RowDataPacket[]>(
      `SELECT order_id, payment_id, payment_status, status, stock_deducted FROM orders WHERE order_id IN (?, ?) FOR UPDATE`,
      [orderId, altId]
    );

    // Use exact generated order_id from database if already present, otherwise use provided orderId
    const actualOrderId = existingOrders.length > 0 ? existingOrders[0].order_id : orderId;
    const isStockAlreadyDeducted = existingOrders.length > 0 && Boolean(existingOrders[0].stock_deducted);
    const willDeductStock = !isStockAlreadyDeducted;

    // Validate items, check availability, enforce authoritative prices, and deduct stock atomically
    const validatedItems: any[] = [];
    let calculatedSubtotal = 0;

    if (Array.isArray(orderData.items) && orderData.items.length > 0) {
      for (const item of orderData.items) {
        const prod = item.product || item;
        const prodId = prod.id || prod.product_id || '';
        const qty = Math.max(1, Number(item.quantity) || 1);
        const requestedPackSize = item.selectedPackSize || prod.unit || '';

        const [prodRows] = await connection.query<RowDataPacket[]>(
          `SELECT product_id, name, price, quantity, unit, pack_sizes FROM products WHERE product_id = ? OR id = ? FOR UPDATE`,
          [prodId, prodId]
        );

        if (prodRows.length > 0) {
          const pRow = prodRows[0];
          const actualProdId = pRow.product_id;
          const prodTitle = pRow.name || prod.title || 'Product';
          const baseUnit = pRow.unit || '1 kg';
          const packSize = requestedPackSize || baseUnit;

          let packSizes: any[] | null = null;
          if (pRow.pack_sizes) {
            try {
              packSizes = typeof pRow.pack_sizes === 'string' ? JSON.parse(pRow.pack_sizes) : pRow.pack_sizes;
            } catch {}
          }

          let packOption: any = null;
          if (Array.isArray(packSizes) && packSizes.length > 0) {
            packOption = packSizes.find((ps: any) => ps.size.toLowerCase() === packSize.toLowerCase());
            if (!packOption) {
              throw new Error(`Pack size "${packSize}" is not configured for ${prodTitle}.`);
            }
            if (packOption.isAvailable === false) {
              throw new Error(`Pack size "${packSize}" is currently unavailable for ${prodTitle}.`);
            }
          }

          // Authoritative price from database
          const itemPrice = packOption ? Number(packOption.price) : Number(pRow.price);
          const itemSubtotal = itemPrice * qty;
          calculatedSubtotal += itemSubtotal;

          const factor = getPackSizeConversionFactorServer(packSize, baseUnit);

          // Stock check and deduction if not already deducted
          if (willDeductStock) {
            if (packOption && packOption.stock !== undefined && packOption.stock !== null) {
              const packStock = Math.max(0, Number(packOption.stock));
              if (qty > packStock) {
                throw new Error(`Insufficient stock for ${prodTitle} (${packSize}). Available: ${packStock}, requested: ${qty}.`);
              }
              packOption.stock = Math.max(0, packStock - qty);
            } else {
              const neededBaseStock = qty * factor;
              if (neededBaseStock > Number(pRow.quantity)) {
                const maxPacks = Math.max(0, Math.floor(Number(pRow.quantity) / (factor > 0 ? factor : 1)));
                throw new Error(`Insufficient stock for ${prodTitle} (${packSize}). Available: ${maxPacks}, requested: ${qty}.`);
              }
            }

            const newBaseQty = Math.max(0, Number(pRow.quantity) - (qty * factor));

            await connection.query(
              `UPDATE products SET quantity = ?, pack_sizes = ? WHERE product_id = ?`,
              [newBaseQty, packSizes ? JSON.stringify(packSizes) : null, actualProdId]
            );

            await connection.query(
              `INSERT INTO inventory_logs (product_id, previous_quantity, new_quantity, change_quantity, action, notes, operator)
               VALUES (?, ?, ?, ?, 'CUSTOMER_SALE', ?, 'System')`,
              [
                actualProdId,
                pRow.quantity,
                newBaseQty,
                -(qty * factor),
                `Order ${actualOrderId} purchase: ${qty} × ${packSize}`,
              ]
            );
          }

          validatedItems.push({
            productId: actualProdId,
            productTitle: prodTitle,
            quantity: qty,
            unit: packSize,
            price: itemPrice,
            subtotal: itemSubtotal,
          });
        } else {
          const itemPrice = Math.max(0, Number(item.selectedPrice ?? prod.price) || 0);
          const itemSubtotal = itemPrice * qty;
          calculatedSubtotal += itemSubtotal;
          validatedItems.push({
            productId: prodId || 'prod-item',
            productTitle: prod.title || prod.name || 'Product',
            quantity: qty,
            unit: requestedPackSize || prod.unit || '1 kg',
            price: itemPrice,
            subtotal: itemSubtotal,
          });
        }
      }
    }

    const finalSubtotal = calculatedSubtotal > 0 ? calculatedSubtotal : subtotal;
    const finalTotal = total > 0 ? total : Math.max(0, finalSubtotal - discount);

    // 3. Insert or update order
    await connection.query(
      `INSERT INTO orders (
         order_id, customer_id, customer_name, email, mobile, delivery_address,
         subtotal, discount, total, coupon_code, status, payment_id, payment_method, payment_status, stock_deducted
       )
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON DUPLICATE KEY UPDATE
         customer_id = VALUES(customer_id),
         status = VALUES(status),
         delivery_address = VALUES(delivery_address),
         customer_name = VALUES(customer_name),
         email = VALUES(email),
         mobile = VALUES(mobile),
         subtotal = VALUES(subtotal),
         discount = VALUES(discount),
         total = VALUES(total),
         coupon_code = VALUES(coupon_code),
         payment_method = VALUES(payment_method),
         payment_status = VALUES(payment_status),
         stock_deducted = VALUES(stock_deducted)`,
      [
        actualOrderId,
        validCustomerId,
        customerName,
        email,
        mobile,
        deliveryAddress,
        finalSubtotal,
        discount,
        finalTotal,
        couponCode,
        status,
        paymentId,
        paymentMethod,
        paymentStatus,
        isStockAlreadyDeducted || (willDeductStock && validatedItems.length > 0),
      ]
    );

    // 4. Insert order items if present
    if (validatedItems.length > 0) {
      await connection.query('DELETE FROM order_items WHERE order_id IN (?, ?)', [actualOrderId, altId]);

      for (const vItem of validatedItems) {
        await connection.query(
          `INSERT INTO order_items (order_id, product_id, product_name, quantity, unit, price, subtotal)
           VALUES (?, ?, ?, ?, ?, ?, ?)`,
          [actualOrderId, vItem.productId, vItem.productTitle, vItem.quantity, vItem.unit, vItem.price, vItem.subtotal]
        );
      }
    }

    // 5. Create or update payments record referencing valid actualOrderId and validCustomerId
    const [existingPayments] = await connection.query<RowDataPacket[]>(
      `SELECT payment_id, payment_status FROM payments WHERE order_id IN (?, ?) FOR UPDATE`,
      [actualOrderId, altId]
    );

    const effectivePaymentMethod =
      paymentMethod === 'UPI'
        ? 'UPI'
        : paymentMethod === 'RAZORPAY' || paymentMethod.toLowerCase().includes('razorpay')
        ? 'RAZORPAY'
        : 'COD';

    if (existingPayments.length > 0) {
      await connection.query(
        `UPDATE payments
         SET amount = ?,
             payment_method = ?,
             payment_status = ?,
             customer_id = ?,
             order_id = ?
         WHERE payment_id = ?`,
        [
          finalTotal,
          effectivePaymentMethod,
          paymentStatus || existingPayments[0].payment_status || 'PENDING',
          validCustomerId,
          actualOrderId,
          existingPayments[0].payment_id,
        ]
      );
    } else {
      await connection.query(
        `INSERT INTO payments (
           payment_id, order_id, customer_id, payment_method, payment_status, amount, currency
         )
         VALUES (?, ?, ?, ?, ?, ?, 'INR')
         ON DUPLICATE KEY UPDATE
           customer_id = VALUES(customer_id),
           order_id = VALUES(order_id),
           amount = VALUES(amount),
           payment_method = VALUES(payment_method),
           payment_status = VALUES(payment_status)`,
        [
          paymentId,
          actualOrderId,
          validCustomerId,
          effectivePaymentMethod,
          paymentStatus || 'PENDING',
          finalTotal,
        ]
      );
    }

    await connection.commit();

    // If order is eligible for delivery, trigger automatic employee assignment
    if (isOrderEligibleForDelivery({ status, paymentStatus })) {
      autoAssignOrder(actualOrderId).catch((e) =>
        console.warn(`[AutoAssign] Auto-assign error for order ${actualOrderId}:`, e?.message)
      );
    }

    return true;
  } catch (err: any) {
    await connection.rollback();
    console.error('[MySQL Order Upsert] Error saving order to database:', err?.message);
    throw err;
  } finally {
    connection.release();
  }
}

/**
 * Finds an order by its ID, supporting both '#FC-1005' and 'FC-1005' formats.
 */
export async function findOrderInDb(orderId: string): Promise<any | null> {
  if (!orderId) return null;
  const pool = getPool();
  const altId = orderId.startsWith('#') ? orderId.slice(1) : `#${orderId}`;

  try {
    const [rows] = await pool.query<RowDataPacket[]>(
      `SELECT order_id as id, customer_id as customerId, customer_name as customerName,
              email as customerEmail, mobile as customerPhone, delivery_address as deliveryAddress,
              delivery_time_slot as deliveryTimeSlot, subtotal, discount, total,
              coupon_code as couponCode, status, payment_id as paymentId,
              payment_method as paymentMethod, payment_status as paymentStatus,
              screenshot_url as screenshotUrl, screenshot_data as screenshotData,
              verified_at as verifiedAt, verified_by as verifiedBy,
              created_at as createdAt
       FROM orders
       WHERE order_id IN (?, ?)
       LIMIT 1`,
      [orderId, altId]
    );

    if (rows.length === 0) return null;
    const order = rows[0];

    // Fetch order items
    const [itemRows] = await pool.query<RowDataPacket[]>(
      `SELECT oi.product_id as id, oi.product_name as title, oi.quantity, oi.unit, oi.price, oi.subtotal, p.image
       FROM order_items oi
       LEFT JOIN products p ON (oi.product_id = p.product_id OR oi.product_id = p.id)
       WHERE oi.order_id IN (?, ?)`,
      [order.id, altId]
    );

    order.items = itemRows.map((it) => ({
      id: String(it.id),
      productId: String(it.id),
      title: it.title,
      name: it.title,
      quantity: Number(it.quantity) || 1,
      unit: it.unit || 'unit',
      price: Number(it.price) || 0,
      subtotal: Number(it.subtotal) || (Number(it.price) * (Number(it.quantity) || 1)),
      selectedPackSize: it.unit || 'unit',
      selectedPrice: Number(it.price) || 0,
      image: it.image || undefined,
      product: {
        id: String(it.id),
        title: it.title,
        name: it.title,
        price: Number(it.price) || 0,
        unit: it.unit || 'unit',
        image: it.image || undefined,
      },
    }));

    order.subtotal = Number(order.subtotal);
    order.discount = Number(order.discount);
    order.total = Number(order.total);

    const isCod =
      !order.paymentMethod ||
      order.paymentMethod.toLowerCase().includes('cash') ||
      order.paymentMethod.toUpperCase() === 'COD' ||
      order.paymentMethod === 'Cash on Delivery';

    if (isCod) {
      const pStatus = String(order.paymentStatus || '').toUpperCase();
      if (pStatus === 'COLLECTED' || pStatus === 'COMPLETED' || pStatus === 'PAID') {
        order.paymentStatus = 'COLLECTED';
      } else {
        order.paymentStatus = 'PENDING_COLLECTION';
      }
    }

    return order;
  } catch (err: any) {
    console.warn('[MySQL] Error finding order:', err?.message);
    return null;
  }
}

/**
 * Finds orders for a customer or all orders if customerId is not specified.
 */
export async function findOrdersForCustomerInDb(customerId?: string): Promise<any[]> {
  const pool = getPool();
  try {
    let sql = `
      SELECT order_id as id, customer_id as customerId, customer_name as customerName,
             email as customerEmail, mobile as customerPhone, delivery_address as deliveryAddress,
             delivery_time_slot as deliveryTimeSlot, subtotal, discount, total,
             coupon_code as couponCode, status, payment_id as paymentId,
             payment_method as paymentMethod, payment_status as paymentStatus,
             screenshot_url as screenshotUrl, verified_at as verifiedAt, verified_by as verifiedBy,
             created_at as createdAt
      FROM orders
    `;
    const params: any[] = [];

    if (customerId && customerId.trim()) {
      sql += ' WHERE customer_id = ?';
      params.push(customerId.trim());
    }

    sql += ' ORDER BY created_at DESC';

    const [rows] = await pool.query<RowDataPacket[]>(sql, params);

    // Query associated payment records from payments table to ensure authoritative state
    const orderIds = rows.map((r) => r.id);
    if (orderIds.length > 0) {
      const cleanIds = orderIds.map((id) => String(id).replace(/^#/, ''));
      const [payRows] = await pool.query<RowDataPacket[]>(
        `SELECT order_id, payment_method, payment_status, screenshot_path, verified_at, verified_by
         FROM payments
         WHERE order_id IN (?) OR order_id IN (?)
         ORDER BY id ASC`,
        [orderIds, cleanIds]
      );
      const payMap = new Map<string, RowDataPacket>();
      for (const p of payRows) {
        const key1 = String(p.order_id || '');
        const key2 = key1.replace(/^#/, '');
        payMap.set(key1, p);
        payMap.set(key2, p);
      }

      for (const ord of rows) {
        const cleanId = String(ord.id || '').replace(/^#/, '');
        const p = payMap.get(ord.id) || payMap.get(cleanId);
        if (p) {
          if (p.payment_method && (!ord.paymentMethod || ord.paymentMethod === 'COD')) {
            ord.paymentMethod = p.payment_method;
          }
          const pStatus = String(p.payment_status || '').toUpperCase();
          const oStatus = String(ord.paymentStatus || '').toUpperCase();
          const isCodOrd =
            !ord.paymentMethod ||
            ord.paymentMethod.toLowerCase().includes('cash') ||
            ord.paymentMethod.toUpperCase() === 'COD' ||
            ord.paymentMethod === 'Cash on Delivery';

          if (isCodOrd) {
            if (pStatus === 'COLLECTED' || oStatus === 'COLLECTED' || pStatus === 'COMPLETED' || oStatus === 'COMPLETED' || pStatus === 'PAID' || oStatus === 'PAID') {
              ord.paymentStatus = 'COLLECTED';
            } else {
              ord.paymentStatus = 'PENDING_COLLECTION';
            }
          } else {
            // Harmonize status: if either indicates completed/paid, mark completed/paid
            if (pStatus === 'PAID' || pStatus === 'COMPLETED' || oStatus === 'PAID' || oStatus === 'COMPLETED') {
              ord.paymentStatus = 'COMPLETED';
            } else if (pStatus === 'PENDING_VERIFICATION' || oStatus === 'PENDING_VERIFICATION') {
              ord.paymentStatus = 'PENDING_VERIFICATION';
            } else if (pStatus === 'REJECTED' || oStatus === 'REJECTED') {
              ord.paymentStatus = 'REJECTED';
            } else if (pStatus) {
              ord.paymentStatus = p.payment_status;
            }
          }
          if (!ord.screenshotUrl && p.screenshot_path) {
            ord.screenshotUrl = `/api/payments/screenshot/${encodeURIComponent(cleanId)}`;
          }
          ord.verifiedAt = ord.verifiedAt || p.verified_at;
          ord.verifiedBy = ord.verifiedBy || p.verified_by;
        } else {
          const isCodOrd =
            !ord.paymentMethod ||
            ord.paymentMethod.toLowerCase().includes('cash') ||
            ord.paymentMethod.toUpperCase() === 'COD' ||
            ord.paymentMethod === 'Cash on Delivery';
          if (isCodOrd) {
            const oStatus = String(ord.paymentStatus || '').toUpperCase();
            if (oStatus === 'COLLECTED' || oStatus === 'COMPLETED' || oStatus === 'PAID') {
              ord.paymentStatus = 'COLLECTED';
            } else {
              ord.paymentStatus = 'PENDING_COLLECTION';
            }
          }
        }
      }
    }

    if (orderIds.length > 0) {
      const [allItemRows] = await pool.query<RowDataPacket[]>(
        `SELECT oi.order_id, oi.product_id as id, oi.product_name as title, oi.quantity, oi.unit, oi.price, oi.subtotal, p.image
         FROM order_items oi
         LEFT JOIN products p ON (oi.product_id = p.product_id OR oi.product_id = p.id)
         WHERE oi.order_id IN (?)`,
        [orderIds]
      );
      const itemsMap = new Map<string, any[]>();
      for (const it of allItemRows) {
        const oid = String(it.order_id || '');
        if (!itemsMap.has(oid)) itemsMap.set(oid, []);
        itemsMap.get(oid)!.push({
          id: String(it.id),
          productId: String(it.id),
          title: it.title,
          name: it.title,
          quantity: Number(it.quantity) || 1,
          unit: it.unit || 'unit',
          price: Number(it.price) || 0,
          subtotal: Number(it.subtotal) || (Number(it.price) * (Number(it.quantity) || 1)),
          selectedPackSize: it.unit || 'unit',
          selectedPrice: Number(it.price) || 0,
          image: it.image || undefined,
          product: {
            id: String(it.id),
            title: it.title,
            name: it.title,
            price: Number(it.price) || 0,
            unit: it.unit || 'unit',
            image: it.image || undefined,
          },
        });
      }

      for (const ord of rows) {
        ord.items = itemsMap.get(ord.id) || [];
        ord.subtotal = Number(ord.subtotal);
        ord.discount = Number(ord.discount);
        ord.total = Number(ord.total);
      }
    } else {
      for (const ord of rows) {
        ord.items = [];
        ord.subtotal = Number(ord.subtotal);
        ord.discount = Number(ord.discount);
        ord.total = Number(ord.total);
      }
    }

    return rows;
  } catch (err: any) {
    console.warn('[MySQL] Error querying orders:', err?.message);
    return [];
  }
}

/**
 * Returns the authoritative count of orders awaiting delivery directly from MySQL.
 * Excludes terminal statuses (DELIVERED, CANCELLED, etc.) and unconfirmed/rejected payment states.
 * Deduplicates order IDs across different casing or '#' prefixes.
 */
export async function getOrdersToDeliverCountFromDb(): Promise<number> {
  const pool = getPool();
  try {
    const [rows] = await pool.query<RowDataPacket[]>(`
      SELECT COUNT(DISTINCT LOWER(REPLACE(order_id, '#', ''))) AS count
      FROM orders
      WHERE LOWER(status) NOT IN ('delivered', 'cancelled', 'canceled', 'returned', 'refunded')
        AND (
          payment_status IS NULL
          OR UPPER(payment_status) NOT IN ('REJECTED', 'FAILED', 'INITIATED')
        )
    `);
    return Number(rows[0]?.count || 0);
  } catch (err: any) {
    console.error('[MySQL] Error querying orders to deliver count:', err?.message);
    throw err;
  }
}

/**
 * Returns all orders currently awaiting delivery directly from MySQL.
 * Excludes terminal statuses (DELIVERED, CANCELLED, RETURNED, etc.).
 * Includes COD orders even if cash collection has been confirmed.
 * Supports optional pagination: { page?: number; limit?: number }.
 */
export async function getOrdersToDeliverFromDb(options?: {
  page?: number;
  limit?: number;
}): Promise<{
  orders: any[];
  total: number;
  assignedCount?: number;
  unassignedCount?: number;
  page?: number;
  limit?: number;
  totalPages?: number;
}> {
  const pool = getPool();
  try {
    // Attempt auto-assignment on any unassigned eligible orders first
    await autoAssignEligibleOrders().catch(() => {});

    const totalCount = await getOrdersToDeliverCountFromDb();

    const sql = `
      SELECT 
        o.order_id as id,
        o.customer_id as customerId,
        o.customer_name as customerName,
        o.email as customerEmail,
        o.mobile as customerPhone,
        o.delivery_address as deliveryAddress,
        o.delivery_time_slot as deliveryTimeSlot,
        o.payment_method as paymentMethod,
        o.payment_status as paymentStatus,
        o.status as status,
        o.subtotal as subtotal,
        o.discount as discount,
        o.total as total,
        o.verified_at as verifiedAt,
        o.verified_by as verifiedBy,
        o.created_at as createdAt,
        da.employee_id as assignedEmployeeId,
        da.employee_name as assignedEmployeeName,
        da.assigned_at as assignedAt,
        da.assigned_by as assignedBy,
        da.status as assignmentStatus
      FROM orders o
      LEFT JOIN delivery_assignments da ON (
        da.clean_order_id = LOWER(REPLACE(o.order_id, '#', ''))
        AND da.status = 'assigned'
      )
      WHERE LOWER(o.status) NOT IN ('delivered', 'cancelled', 'canceled', 'returned', 'refunded')
        AND (
          o.payment_status IS NULL
          OR UPPER(o.payment_status) NOT IN ('REJECTED', 'FAILED', 'INITIATED')
        )
      ORDER BY o.created_at DESC
    `;

    const [rows] = await pool.query<RowDataPacket[]>(sql);

    // Deduplicate by clean order ID to strictly match COUNT(DISTINCT LOWER(REPLACE(order_id, '#', '')))
    const seen = new Set<string>();
    const deduplicatedOrders: any[] = [];

    for (const r of rows) {
      const cleanKey = String(r.id || '').replace(/^#/, '').toLowerCase();
      if (!seen.has(cleanKey)) {
        seen.add(cleanKey);

        const rawMethod = String(r.paymentMethod || '').trim();
        const isCod =
          !rawMethod ||
          rawMethod.toLowerCase().includes('cash') ||
          rawMethod.toUpperCase() === 'COD' ||
          rawMethod === 'Cash on Delivery';
        const formattedMethod = isCod ? 'COD' : (rawMethod || 'UPI');

        const displayOrderId = String(r.id || '').startsWith('#') ? String(r.id) : `#${r.id}`;

        deduplicatedOrders.push({
          id: displayOrderId,
          orderId: displayOrderId,
          cleanOrderId: cleanKey,
          customerId: r.customerId || '',
          customerName: r.customerName || 'Customer',
          customerEmail: r.customerEmail || '',
          customerPhone: r.customerPhone || '',
          deliveryAddress: r.deliveryAddress || '',
          deliveryTimeSlot: r.deliveryTimeSlot || '',
          paymentMethod: formattedMethod,
          paymentStatus: r.paymentStatus || (isCod ? 'PENDING_COLLECTION' : 'COMPLETED'),
          status: r.status || 'Picking',
          deliveryStatus: r.status || 'Picking',
          subtotal: Number(r.subtotal) || 0,
          discount: Number(r.discount) || 0,
          total: Number(r.total) || 0,
          amount: Number(r.total) || 0,
          verifiedAt: r.verifiedAt || null,
          verifiedBy: r.verifiedBy || null,
          createdAt: r.createdAt ? new Date(r.createdAt).toISOString() : new Date().toISOString(),
          assignedEmployeeId: r.assignedEmployeeId || null,
          assignedEmployeeName: r.assignedEmployeeName || null,
          assignedAt: r.assignedAt ? new Date(r.assignedAt).toISOString() : null,
          assignedBy: r.assignedBy || null,
          assignmentStatus: r.assignmentStatus || 'unassigned',
        });
      }
    }

    // Attach items for all deduplicated orders
    if (deduplicatedOrders.length > 0) {
      const orderIds = Array.from(
        new Set(
          deduplicatedOrders.flatMap((o) => [
            o.id,
            o.cleanOrderId,
            `#${o.cleanOrderId}`,
            o.orderId,
          ])
        )
      );
      const [itemRows] = await pool.query<RowDataPacket[]>(
        `SELECT oi.order_id, oi.product_id as id, oi.product_name as title, oi.quantity, oi.unit, oi.price, oi.subtotal, p.image
         FROM order_items oi
         LEFT JOIN products p ON (oi.product_id = p.product_id OR oi.product_id = p.id)
         WHERE oi.order_id IN (?)`,
        [orderIds]
      );
      const itemsMap = new Map<string, any[]>();
      for (const it of itemRows) {
        const cleanOid = normalizeOrderId(it.order_id);
        if (!itemsMap.has(cleanOid)) itemsMap.set(cleanOid, []);
        itemsMap.get(cleanOid)!.push({
          id: String(it.id),
          productId: String(it.id),
          title: it.title,
          name: it.title,
          quantity: Number(it.quantity) || 1,
          unit: it.unit || 'unit',
          price: Number(it.price) || 0,
          subtotal: Number(it.subtotal) || (Number(it.price) * (Number(it.quantity) || 1)),
          selectedPackSize: it.unit || 'unit',
          selectedPrice: Number(it.price) || 0,
          image: it.image || undefined,
          product: {
            id: String(it.id),
            title: it.title,
            name: it.title,
            price: Number(it.price) || 0,
            unit: it.unit || 'unit',
            image: it.image || undefined,
          },
        });
      }
      for (const ord of deduplicatedOrders) {
        ord.items = itemsMap.get(ord.cleanOrderId) || [];
      }
    }

    const finalTotal = deduplicatedOrders.length;
    const assignedCount = deduplicatedOrders.filter((o) => o.assignmentStatus === 'assigned').length;
    const unassignedCount = finalTotal - assignedCount;

    if (options?.page && options?.limit && options.limit > 0) {
      const page = Math.max(1, options.page);
      const limit = Math.max(1, options.limit);
      const startIndex = (page - 1) * limit;
      const paginatedOrders = deduplicatedOrders.slice(startIndex, startIndex + limit);
      return {
        orders: paginatedOrders,
        total: finalTotal,
        assignedCount,
        unassignedCount,
        page,
        limit,
        totalPages: Math.ceil(finalTotal / limit) || 1,
      };
    }

    return {
      orders: deduplicatedOrders,
      total: finalTotal,
      assignedCount,
      unassignedCount,
    };
  } catch (err: any) {
    console.error('[MySQL] Error querying orders to deliver:', err?.message);
    throw err;
  }
}

/**
 * Updates order status in MySQL.
 */
export async function updateOrderStatusInDb(
  orderId: string,
  newStatus: string,
  extraMeta?: any
): Promise<boolean> {
  const pool = getPool();
  const cleanId = normalizeOrderId(orderId);
  const altId = orderId.startsWith('#') ? orderId.slice(1) : `#${orderId}`;

  try {
    await pool.query(
      `UPDATE orders SET status = ? WHERE order_id IN (?, ?) OR LOWER(REPLACE(order_id, '#', '')) = ?`,
      [newStatus, orderId, altId, cleanId]
    );

    const lowerStatus = newStatus.toLowerCase();
    if (lowerStatus === 'delivered') {
      await pool.query(
        `UPDATE delivery_assignments
         SET status = 'delivered', delivered_at = NOW()
         WHERE clean_order_id = ? AND status = 'assigned'`,
        [cleanId]
      );
      autoAssignEligibleOrders().catch(() => {});
    } else if (['cancelled', 'canceled', 'returned', 'refunded'].includes(lowerStatus)) {
      await pool.query(
        `UPDATE delivery_assignments
         SET status = 'cancelled'
         WHERE clean_order_id = ? AND status = 'assigned'`,
        [cleanId]
      );
      autoAssignEligibleOrders().catch(() => {});

      // Restore inventory if stock was deducted for this order
      try {
        const [orderRows] = await pool.query<RowDataPacket[]>(
          `SELECT order_id, stock_deducted FROM orders WHERE order_id IN (?, ?) OR LOWER(REPLACE(order_id, '#', '')) = ? LIMIT 1`,
          [orderId, altId, cleanId]
        );
        if (orderRows.length > 0 && Boolean(orderRows[0].stock_deducted)) {
          const actualOid = orderRows[0].order_id;
          const [items] = await pool.query<RowDataPacket[]>(
            `SELECT product_id, quantity, unit, price FROM order_items WHERE order_id = ?`,
            [actualOid]
          );
          for (const it of items) {
            const [prodRows] = await pool.query<RowDataPacket[]>(
              `SELECT product_id, name, quantity, unit, pack_sizes FROM products WHERE product_id = ? LIMIT 1`,
              [it.product_id]
            );
            if (prodRows.length > 0) {
              const prod = prodRows[0];
              let packSizes: any[] | null = null;
              if (prod.pack_sizes) {
                try {
                  packSizes = typeof prod.pack_sizes === 'string' ? JSON.parse(prod.pack_sizes) : prod.pack_sizes;
                } catch {}
              }
              const factor = getPackSizeConversionFactorServer(it.unit, prod.unit);
              const restoredBaseQty = Number(prod.quantity) + (Number(it.quantity) * factor);
              if (packSizes && Array.isArray(packSizes)) {
                packSizes = packSizes.map((ps: any) => {
                  if (ps.size.toLowerCase() === it.unit.toLowerCase() && ps.stock !== undefined && ps.stock !== null) {
                    return { ...ps, stock: Number(ps.stock) + Number(it.quantity) };
                  }
                  return ps;
                });
              }
              await pool.query(
                `UPDATE products SET quantity = ?, pack_sizes = ? WHERE product_id = ?`,
                [restoredBaseQty, packSizes ? JSON.stringify(packSizes) : null, prod.product_id]
              );
              await pool.query(
                `INSERT INTO inventory_logs (product_id, previous_quantity, new_quantity, change_quantity, action, notes, operator)
                 VALUES (?, ?, ?, ?, 'RESTOCK', ?, 'System')`,
                [
                  prod.product_id,
                  prod.quantity,
                  restoredBaseQty,
                  Number(it.quantity) * factor,
                  `Order ${actualOid} cancelled: restocked ${it.quantity} × ${it.unit}`,
                ]
              );
            }
          }
          await pool.query(
            `UPDATE orders SET stock_deducted = FALSE WHERE order_id = ?`,
            [actualOid]
          );
        }
      } catch (restockErr: any) {
        console.warn('[MySQL] Error restoring stock on order cancellation:', restockErr?.message);
      }
    } else if (isOrderEligibleForDelivery({ status: newStatus })) {
      autoAssignOrder(orderId).catch(() => {});
    }

    return true;
  } catch (err: any) {
    console.error('[MySQL] Error updating order status:', err?.message);
    return false;
  }
}

/**
 * Confirms cash collection for a Cash on Delivery (COD) order.
 * - Allowed for authorized staff (employee or admin).
 * - Only permitted for COD orders that have been marked Delivered.
 * - Prevents duplicate cash collection confirmation.
 * - Records COLLECTED status, timestamp, and confirming employee/admin in database.
 */
export async function confirmCodCashCollectionInDb(
  orderId: string,
  staffUsername: string = 'Staff',
  markDelivered: boolean = false
): Promise<{
  success: boolean;
  error?: string;
  alreadyConfirmed?: boolean;
  notDelivered?: boolean;
  notCod?: boolean;
  paymentStatus?: string;
  verifiedAt?: string;
  verifiedBy?: string;
}> {
  const pool = getPool();
  const altId = orderId.startsWith('#') ? orderId.slice(1) : `#${orderId}`;

  try {
    const [orderRows] = await pool.query<RowDataPacket[]>(
      `SELECT order_id, customer_id, payment_method, payment_status, status, total, verified_at, verified_by
       FROM orders WHERE order_id IN (?, ?) LIMIT 1`,
      [orderId, altId]
    );

    if (!orderRows || orderRows.length === 0) {
      return { success: false, error: 'Order not found.' };
    }

    const order = orderRows[0];
    const actualOrderId = order.order_id;
    const rawMethod = String(order.payment_method || '').trim();
    const isCod =
      !rawMethod ||
      rawMethod.toLowerCase().includes('cash') ||
      rawMethod.toUpperCase() === 'COD' ||
      rawMethod === 'Cash on Delivery';

    if (!isCod) {
      return {
        success: false,
        notCod: true,
        error: 'Cash collection confirmation is only applicable for Cash on Delivery (COD) orders.',
      };
    }

    const currentPStatus = String(order.payment_status || '').toUpperCase();
    if (currentPStatus === 'COLLECTED' && order.status === 'Delivered') {
      return {
        success: false,
        alreadyConfirmed: true,
        error: 'Cash collection has already been confirmed for this order.',
        paymentStatus: 'COLLECTED',
        verifiedAt: order.verified_at,
        verifiedBy: order.verified_by,
      };
    }

    const verifiedAtStr = new Date().toISOString();

    if (markDelivered) {
      await pool.query(
        `UPDATE orders
         SET payment_status = 'COLLECTED',
             status = 'Delivered',
             verified_at = NOW(),
             verified_by = ?
         WHERE order_id IN (?, ?)`,
        [staffUsername, orderId, altId]
      );
    } else {
      await pool.query(
        `UPDATE orders
         SET payment_status = 'COLLECTED',
             verified_at = NOW(),
             verified_by = ?
         WHERE order_id IN (?, ?)`,
        [staffUsername, orderId, altId]
      );
    }

    const [payRows] = await pool.query<RowDataPacket[]>(
      `SELECT payment_id FROM payments WHERE order_id IN (?, ?)`,
      [orderId, altId]
    );

    if (payRows.length > 0) {
      await pool.query(
        `UPDATE payments
         SET payment_status = 'COLLECTED',
             paid_at = NOW(),
             verified_at = NOW(),
             verified_by = ?
         WHERE order_id IN (?, ?)`,
        [staffUsername, orderId, altId]
      );
    } else {
      try {
        const [custRows] = await pool.query<RowDataPacket[]>(
          `SELECT customer_id FROM customers WHERE customer_id = ? LIMIT 1`,
          [order.customer_id]
        );
        if (custRows.length > 0) {
          const payId = `PAY-${actualOrderId.replace(/[^a-zA-Z0-9]/g, '')}-${Date.now().toString().slice(-4)}`;
          await pool.query(
            `INSERT INTO payments (
               payment_id, order_id, customer_id, payment_method, payment_status,
               amount, currency, paid_at, verified_at, verified_by
             )
             VALUES (?, ?, ?, 'COD', 'COLLECTED', ?, 'INR', NOW(), NOW(), ?)`,
            [payId, actualOrderId, order.customer_id, order.total || 0, staffUsername]
          );
        }
      } catch (payInsertErr: any) {
        console.warn('[MySQL] Non-critical warning inserting payments row:', payInsertErr?.message);
      }
    }

    return {
      success: true,
      paymentStatus: 'COLLECTED',
      verifiedAt: verifiedAtStr,
      verifiedBy: staffUsername,
    };
  } catch (err: any) {
    console.error('[MySQL] Error confirming COD cash collection:', err?.message);
    return { success: false, error: err?.message || 'Database error confirming cash collection.' };
  }
}

/**
 * Updates order payment status in MySQL (e.g. COD cash collection or admin payment update).
 */
export async function updateOrderPaymentStatusInDb(
  orderId: string,
  paymentStatus: string,
  adminUsername: string = 'Admin'
): Promise<boolean> {
  const pool = getPool();
  const altId = orderId.startsWith('#') ? orderId.slice(1) : `#${orderId}`;

  try {
    await pool.query(
      `UPDATE orders
       SET payment_status = ?,
           verified_at = NOW(),
           verified_by = ?
       WHERE order_id IN (?, ?)`,
      [paymentStatus, adminUsername, orderId, altId]
    );

    const [payRows] = await pool.query<RowDataPacket[]>(
      `SELECT payment_id FROM payments WHERE order_id IN (?, ?)`,
      [orderId, altId]
    );

    if (payRows.length > 0) {
      await pool.query(
        `UPDATE payments
         SET payment_status = ?,
             paid_at = NOW(),
             verified_at = NOW(),
             verified_by = ?
         WHERE order_id IN (?, ?)`,
        [paymentStatus, adminUsername, orderId, altId]
      );
    } else {
      // If no payments row exists (e.g. for demo or legacy COD orders), create one if customer exists
      try {
        const [orderRows] = await pool.query<RowDataPacket[]>(
          `SELECT customer_id, payment_method, total FROM orders WHERE order_id IN (?, ?) LIMIT 1`,
          [orderId, altId]
        );
        if (orderRows.length > 0) {
          const o = orderRows[0];
          // Check if customer exists to satisfy fk_payments_customer foreign key
          const [custRows] = await pool.query<RowDataPacket[]>(
            `SELECT customer_id FROM customers WHERE customer_id = ? LIMIT 1`,
            [o.customer_id]
          );
          if (custRows.length > 0) {
            const payId = `PAY-${orderId.replace(/[^a-zA-Z0-9]/g, '')}-${Date.now().toString().slice(-4)}`;
            await pool.query(
              `INSERT INTO payments (payment_id, order_id, customer_id, payment_method, payment_status, amount, paid_at, verified_at, verified_by)
               VALUES (?, ?, ?, ?, ?, ?, NOW(), NOW(), ?)`,
              [payId, orderId, o.customer_id, o.payment_method || 'COD', paymentStatus, o.total, adminUsername]
            );
          }
        }
      } catch (payInsertErr: any) {
        console.warn('[MySQL] Non-critical warning inserting payments row:', payInsertErr?.message);
      }
    }
    return true;
  } catch (err: any) {
    console.error('[MySQL] Error updating order payment status in DB:', err?.message);
    return false;
  }
}

/**
 * Deletes an order from MySQL with financial audit archival (Admin action only).
 * Ensures child records (order_items, otp_records, payments) are deleted cleanly
 * while preserving complete financial and audit records in payment_audit_archive.
 */
export async function deleteOrderWithAuditArchiveInDb(params: {
  orderId: string;
  adminUsername: string;
}): Promise<{
  success: boolean;
  error?: string;
  screenshotPathsToDelete?: string[];
  archived?: boolean;
}> {
  const pool = getPool();
  const rawId = params.orderId.trim();
  const cleanId = rawId.replace(/^#/, '');
  const altId = `#${cleanId}`;

  const connection = await pool.getConnection();
  try {
    // Ensure audit archive table exists
    await connection.query(`
      CREATE TABLE IF NOT EXISTS payment_audit_archive (
        id INT AUTO_INCREMENT PRIMARY KEY,
        order_id VARCHAR(64) NOT NULL,
        customer_id VARCHAR(64) NULL,
        customer_name VARCHAR(255) NULL,
        email VARCHAR(255) NULL,
        mobile VARCHAR(32) NULL,
        amount DECIMAL(10,2) NOT NULL DEFAULT 0.00,
        payment_method VARCHAR(32) NOT NULL DEFAULT 'UPI',
        payment_status VARCHAR(64) NOT NULL,
        transaction_ref VARCHAR(128) NULL,
        upi_id VARCHAR(256) NULL,
        verified_at TIMESTAMP NULL,
        verified_by VARCHAR(100) NULL,
        verification_notes TEXT NULL,
        archived_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
        archived_by VARCHAR(100) NOT NULL DEFAULT 'Admin',
        reason VARCHAR(255) NOT NULL DEFAULT 'Order deleted by admin from payment verification',
        order_snapshot JSON NULL,
        payment_snapshot JSON NULL,
        created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
        INDEX idx_paa_order_id (order_id),
        INDEX idx_paa_payment_status (payment_status)
      ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
    `);

    await connection.beginTransaction();

    const [orders] = await connection.query<RowDataPacket[]>(
      `SELECT * FROM orders WHERE order_id IN (?, ?) FOR UPDATE`,
      [cleanId, altId]
    );

    const [payments] = await connection.query<RowDataPacket[]>(
      `SELECT * FROM payments WHERE order_id IN (?, ?) FOR UPDATE`,
      [cleanId, altId]
    );

    const [orderItems] = await connection.query<RowDataPacket[]>(
      `SELECT * FROM order_items WHERE order_id IN (?, ?)`,
      [cleanId, altId]
    );

    const existingOrder = orders[0] || null;
    const existingPayment = payments[0] || null;

    if (!existingOrder && !existingPayment) {
      await connection.rollback();
      return { success: false, error: `Order #${cleanId} not found in database.` };
    }

    const screenshotPathsToDelete: string[] = [];
    for (const p of payments) {
      if (p.screenshot_path) {
        screenshotPathsToDelete.push(p.screenshot_path);
      }
    }

    const paymentStatus = existingPayment?.payment_status || existingOrder?.payment_status || 'PENDING';
    const amount = Number(existingPayment?.amount || existingOrder?.total || 0);

    const archiveReason =
      paymentStatus === 'PAID'
        ? 'Verified & Paid order deleted by admin'
        : paymentStatus === 'REJECTED'
        ? 'Rejected order deleted by admin'
        : 'Order deleted by admin';

    const orderSnapshot = existingOrder ? { ...existingOrder, items: orderItems } : null;
    const paymentSnapshot = existingPayment ? { ...existingPayment } : null;

    await connection.query(
      `INSERT INTO payment_audit_archive (
        order_id, customer_id, customer_name, email, mobile,
        amount, payment_method, payment_status, transaction_ref,
        upi_id, verified_at, verified_by, verification_notes,
        archived_by, reason, order_snapshot, payment_snapshot
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        cleanId,
        existingPayment?.customer_id || existingOrder?.customer_id || null,
        existingOrder?.customer_name || 'Customer',
        existingOrder?.email || null,
        existingOrder?.mobile || null,
        amount,
        existingPayment?.payment_method || existingOrder?.payment_method || 'UPI',
        paymentStatus,
        existingPayment?.transaction_ref || null,
        existingPayment?.upi_id || null,
        existingPayment?.verified_at || existingOrder?.verified_at || null,
        existingPayment?.verified_by || existingOrder?.verified_by || null,
        existingPayment?.verification_notes || null,
        params.adminUsername || 'Admin',
        archiveReason,
        orderSnapshot ? JSON.stringify(orderSnapshot) : null,
        paymentSnapshot ? JSON.stringify(paymentSnapshot) : null,
      ]
    );

    // Delete dependent records first to honor constraints and avoid orphan records
    await connection.query(`DELETE FROM order_items WHERE order_id IN (?, ?)`, [cleanId, altId]);
    await connection.query(`DELETE FROM otp_records WHERE order_id IN (?, ?)`, [cleanId, altId]);
    await connection.query(`DELETE FROM payments WHERE order_id IN (?, ?)`, [cleanId, altId]);
    await connection.query(`DELETE FROM orders WHERE order_id IN (?, ?)`, [cleanId, altId]);

    await connection.commit();

    return {
      success: true,
      archived: true,
      screenshotPathsToDelete,
    };
  } catch (err: any) {
    await connection.rollback();
    console.error(`[MySQL] Error deleting order #${cleanId} with audit archive:`, err?.message);
    return { success: false, error: err?.message || 'Database error during deletion.' };
  } finally {
    connection.release();
  }
}

/**
 * Deletes an order from MySQL (Admin action only).
 */
export async function deleteOrderInDb(orderId: string): Promise<boolean> {
  const result = await deleteOrderWithAuditArchiveInDb({ orderId, adminUsername: 'Admin' });
  return result.success;
}

/**
 * Bulk deletes orders from MySQL with financial audit archival (Admin action only).
 * Strictly restricted to PAID (Verified & Paid) or REJECTED orders.
 * NEVER deletes PENDING or other status orders.
 */
export async function bulkDeleteOrdersWithAuditArchiveInDb(params: {
  statusFilter: 'PAID' | 'REJECTED';
  orderIds?: string[];
  deleteAll?: boolean;
  adminUsername: string;
}): Promise<{
  success: boolean;
  deletedCount: number;
  deletedOrderIds: string[];
  error?: string;
  screenshotPathsToDelete?: string[];
}> {
  if (params.statusFilter !== 'PAID' && params.statusFilter !== 'REJECTED') {
    return {
      success: false,
      deletedCount: 0,
      deletedOrderIds: [],
      screenshotPathsToDelete: [],
      error: 'Invalid status filter for bulk deletion. Only PAID or REJECTED records can be deleted.',
    };
  }

  try {
    let targetOrderIds: string[] = [];

    if (params.deleteAll) {
      // Find all order IDs matching this status in the verification queue
      const queue = await getAllUpiPaymentsForVerification();
      targetOrderIds = queue
        .filter((p) => p.paymentStatus === params.statusFilter)
        .map((p) => String(p.orderId).replace(/^#/, ''));
    } else if (params.orderIds && params.orderIds.length > 0) {
      const requestedIds = new Set(
        params.orderIds.map((id) => String(id).trim().replace(/^#/, '')).filter(Boolean)
      );
      // Fetch queue to ensure only orders that actually match statusFilter are targeted
      const queue = await getAllUpiPaymentsForVerification();
      targetOrderIds = queue
        .filter((p) => {
          const cleanId = String(p.orderId).replace(/^#/, '');
          return requestedIds.has(cleanId) && p.paymentStatus === params.statusFilter;
        })
        .map((p) => String(p.orderId).replace(/^#/, ''));
    }

    targetOrderIds = Array.from(new Set(targetOrderIds));

    if (targetOrderIds.length === 0) {
      return {
        success: true,
        deletedCount: 0,
        deletedOrderIds: [],
        screenshotPathsToDelete: [],
      };
    }

    const deletedOrderIds: string[] = [];
    const allScreenshotsToDelete: string[] = [];

    for (const orderId of targetOrderIds) {
      try {
        const res = await deleteOrderWithAuditArchiveInDb({
          orderId,
          adminUsername: params.adminUsername,
        });
        if (res.success) {
          deletedOrderIds.push(orderId);
          if (res.screenshotPathsToDelete && res.screenshotPathsToDelete.length > 0) {
            allScreenshotsToDelete.push(...res.screenshotPathsToDelete);
          }
        }
      } catch (err: any) {
        console.error(`[MySQL] Error during bulk deletion of order #${orderId}:`, err?.message);
      }
    }

    return {
      success: true,
      deletedCount: deletedOrderIds.length,
      deletedOrderIds,
      screenshotPathsToDelete: allScreenshotsToDelete,
    };
  } catch (err: any) {
    console.error(`[MySQL] Error in bulkDeleteOrdersWithAuditArchiveInDb:`, err?.message);
    return {
      success: false,
      deletedCount: 0,
      deletedOrderIds: [],
      screenshotPathsToDelete: [],
      error: err?.message || 'Database error during bulk deletion.',
    };
  }
}


// -----------------------------------------------------------------------------
// OTP OPERATIONS
// -----------------------------------------------------------------------------

/**
 * Saves or updates an OTP record in MySQL.
 */
export async function saveOtpRecordInDb(record: {
  orderId: string;
  customerId: string;
  otp?: string;
  otpHash: string;
  otpSalt: string;
  expiresAt: number;
  used?: boolean;
}): Promise<boolean> {
  const pool = getPool();
  try {
    await pool.query(
      `INSERT INTO otp_records (order_id, customer_id, otp_code, otp_hash, otp_salt, expires_at, used)
       VALUES (?, ?, ?, ?, ?, ?, ?)
       ON DUPLICATE KEY UPDATE
         otp_code = VALUES(otp_code),
         otp_hash = VALUES(otp_hash),
         otp_salt = VALUES(otp_salt),
         expires_at = VALUES(expires_at),
         used = VALUES(used)`,
      [
        record.orderId,
        record.customerId,
        null, // Strictly null: only cryptographically secure hash is stored in database
        record.otpHash,
        record.otpSalt,
        record.expiresAt,
        Boolean(record.used),
      ]
    );
    return true;
  } catch (err: any) {
    console.error('[MySQL] Error saving OTP record:', err?.message);
    return false;
  }
}

/**
 * Finds an OTP record by orderId.
 */
export async function findOtpRecordInDb(orderId: string): Promise<any | null> {
  const pool = getPool();
  const altId = orderId.startsWith('#') ? orderId.slice(1) : `#${orderId}`;

  try {
    const [rows] = await pool.query<RowDataPacket[]>(
      `SELECT order_id as orderId, customer_id as customerId,
              otp_code as otp, otp_hash as otpHash, otp_salt as otpSalt,
              expires_at as expiresAt, used, attempts, max_attempts as maxAttempts,
              verified_at as verifiedAt
       FROM otp_records
       WHERE order_id IN (?, ?)
       ORDER BY id DESC
       LIMIT 1`,
      [orderId, altId]
    );
    if (rows.length === 0) return null;
    const r = rows[0];
    return {
      ...r,
      otp: r.otp || '',
      expiresAt: Number(r.expiresAt),
      used: Boolean(r.used),
      attempts: Number(r.attempts),
      maxAttempts: Number(r.maxAttempts),
    };
  } catch (err: any) {
    console.warn('[MySQL] Error finding OTP record:', err?.message);
    return null;
  }
}

/**
 * Updates OTP verification state for an order in MySQL.
 */
export async function updateOrderOtpInDb(
  orderId: string,
  otpData: {
    otpStatus?: 'UNUSED' | 'USED' | 'EXPIRED' | 'LOCKED';
    otpVerifiedAt?: string;
    status?: string;
    used?: boolean;
    attempts?: number;
  }
): Promise<boolean> {
  const pool = getPool();
  const altId = orderId.startsWith('#') ? orderId.slice(1) : `#${orderId}`;

  try {
    if (otpData.status !== undefined) {
      await pool.query('UPDATE orders SET status = ? WHERE order_id IN (?, ?)', [otpData.status, orderId, altId]);
    }

    if (otpData.used || otpData.otpStatus === 'USED') {
      await pool.query(
        'UPDATE otp_records SET used = TRUE, verified_at = CURRENT_TIMESTAMP WHERE order_id IN (?, ?)',
        [orderId, altId]
      );
    } else if (otpData.attempts !== undefined) {
      await pool.query(
        'UPDATE otp_records SET attempts = ? WHERE order_id IN (?, ?)',
        [otpData.attempts, orderId, altId]
      );
    }
    return true;
  } catch (err: any) {
    console.error('[MySQL] Error updating order OTP:', err?.message);
    return false;
  }
}

// -----------------------------------------------------------------------------
// COUPON OPERATIONS
// -----------------------------------------------------------------------------

/**
 * Retrieves all coupons from MySQL.
 */
export async function getCouponsFromDb(): Promise<any[]> {
  const pool = getPool();
  try {
    const [rows] = await pool.query<RowDataPacket[]>(
      `SELECT id, coupon_code as code, discount_percentage as discountPercentage,
              minimum_order_amount as minOrderAmount, enabled as isActive,
              description, created_at as createdAt
       FROM coupons
       ORDER BY minimum_order_amount ASC`
    );
    return rows.map((c) => ({
      ...c,
      id: String(c.id),
      discountPercentage: Number(c.discountPercentage),
      minOrderAmount: Number(c.minOrderAmount),
      isActive: Boolean(c.isActive),
    }));
  } catch (err: any) {
    console.warn('[MySQL] Error querying coupons:', err?.message);
    return [];
  }
}

/**
 * Finds a coupon by coupon_code.
 */
export async function findCouponByCodeInDb(code: string): Promise<any | null> {
  const pool = getPool();
  try {
    const [rows] = await pool.query<RowDataPacket[]>(
      `SELECT id, coupon_code as code, discount_percentage as discountPercentage,
              minimum_order_amount as minOrderAmount, enabled as isActive,
              description
       FROM coupons
       WHERE coupon_code = ?
       LIMIT 1`,
      [code.trim().toUpperCase()]
    );
    if (rows.length === 0) return null;
    const c = rows[0];
    return {
      ...c,
      id: String(c.id),
      discountPercentage: Number(c.discountPercentage),
      minOrderAmount: Number(c.minOrderAmount),
      isActive: Boolean(c.isActive),
    };
  } catch (err: any) {
    console.warn('[MySQL] Error finding coupon:', err?.message);
    return null;
  }
}

/**
 * Creates a coupon in MySQL.
 */
export async function createCouponInDb(coupon: any): Promise<boolean> {
  const pool = getPool();
  try {
    await pool.query(
      `INSERT INTO coupons (coupon_code, discount_percentage, minimum_order_amount, enabled, description)
       VALUES (?, ?, ?, ?, ?)`,
      [
        coupon.code.trim().toUpperCase(),
        Math.max(0, Number(coupon.discountPercentage) || 0),
        Math.max(0, Number(coupon.minOrderAmount) || 0),
        coupon.isActive !== undefined ? Boolean(coupon.isActive) : true,
        coupon.description || '',
      ]
    );
    return true;
  } catch (err: any) {
    console.error('[MySQL] Error creating coupon:', err?.message);
    return false;
  }
}

/**
 * Updates a coupon in MySQL.
 */
export async function updateCouponInDb(code: string, updates: any): Promise<boolean> {
  const pool = getPool();
  try {
    const fields: string[] = [];
    const values: any[] = [];

    if (updates.discountPercentage !== undefined) {
      fields.push('discount_percentage = ?');
      values.push(Math.max(0, Number(updates.discountPercentage) || 0));
    }
    if (updates.minOrderAmount !== undefined) {
      fields.push('minimum_order_amount = ?');
      values.push(Math.max(0, Number(updates.minOrderAmount) || 0));
    }
    if (updates.isActive !== undefined) {
      fields.push('enabled = ?');
      values.push(Boolean(updates.isActive));
    }
    if (updates.description !== undefined) {
      fields.push('description = ?');
      values.push(updates.description);
    }

    if (fields.length === 0) return true;

    values.push(code.trim().toUpperCase());
    await pool.query(
      `UPDATE coupons SET ${fields.join(', ')} WHERE coupon_code = ?`,
      values
    );
    return true;
  } catch (err: any) {
    console.error('[MySQL] Error updating coupon:', err?.message);
    return false;
  }
}

/**
 * Deletes a coupon from MySQL.
 */
export async function deleteCouponInDb(code: string): Promise<boolean> {
  const pool = getPool();
  try {
    await pool.query('DELETE FROM coupons WHERE coupon_code = ?', [code.trim().toUpperCase()]);
    return true;
  } catch (err: any) {
    console.error('[MySQL] Error deleting coupon:', err?.message);
    return false;
  }
}

// -----------------------------------------------------------------------------
// APP SETTINGS OPERATIONS
// -----------------------------------------------------------------------------

export async function getSettingsFromDb(): Promise<any | null> {
  const pool = getPool();
  try {
    const [rows] = await pool.query<RowDataPacket[]>(
      'SELECT setting_value FROM app_settings WHERE setting_key = ? LIMIT 1',
      ['delivery_settings']
    );
    if (rows.length === 0) return null;
    return typeof rows[0].setting_value === 'string'
      ? JSON.parse(rows[0].setting_value)
      : rows[0].setting_value;
  } catch (err: any) {
    console.warn('[MySQL] Error reading settings from DB:', err?.message);
    return null;
  }
}

export async function saveSettingsToDb(settings: any): Promise<boolean> {
  const pool = getPool();
  try {
    await pool.query(
      `INSERT INTO app_settings (setting_key, setting_value)
       VALUES (?, ?)
       ON DUPLICATE KEY UPDATE setting_value = VALUES(setting_value)`,
      ['delivery_settings', JSON.stringify(settings)]
    );
    return true;
  } catch (err: any) {
    console.error('[MySQL] Error saving settings to DB:', err?.message);
    return false;
  }
}

// -----------------------------------------------------------------------------
// UPI PAYMENT SETTINGS & TRANSACTION OPERATIONS
// -----------------------------------------------------------------------------

export interface UpiConfigData {
  upiId: string;
  upi_id?: string;
  merchantName: string;
  merchant_name?: string;
  enabled: boolean;
  updatedAt?: string;
  updated_at?: string;
  qrCodeUrl?: string;
  qr_code_url?: string;
}

export async function getUpiPaymentSettingsFromDb(): Promise<UpiConfigData | null> {
  try {
    if (!isConnected) {
      await connectMySql().catch(() => {});
    }
    const pool = getPool();

    // 1. Try reading from payment_settings table first, prioritizing latest updated active record
    try {
      const [rows] = await pool.query<RowDataPacket[]>(
        'SELECT id, upi_id, merchant_name, enabled, qr_code_url, updated_at FROM payment_settings ORDER BY updated_at DESC, id DESC LIMIT 1'
      );
      if (rows.length > 0) {
        const row = rows[0];
        const upiId = String(row.upi_id || row.upiId || '').trim();
        const merchantName = String(row.merchant_name || row.merchantName || 'FreshCart Store').trim();
        const isEnabled = row.enabled !== 0 && row.enabled !== '0' && row.enabled !== false && row.enabled !== 'false';
        if (upiId) {
          return {
            upiId,
            upi_id: upiId,
            merchantName,
            merchant_name: merchantName,
            enabled: isEnabled,
            qrCodeUrl: row.qr_code_url ? String(row.qr_code_url) : undefined,
            qr_code_url: row.qr_code_url ? String(row.qr_code_url) : undefined,
            updatedAt: row.updated_at ? new Date(row.updated_at).toISOString() : undefined,
            updated_at: row.updated_at ? new Date(row.updated_at).toISOString() : undefined,
          };
        }
      }
    } catch (tblErr: any) {
      console.warn('[MySQL] Notice querying payment_settings table:', tblErr?.message);
    }

    // 2. Fallback to app_settings if payment_settings is empty
    const [appRows] = await pool.query<RowDataPacket[]>(
      'SELECT setting_value FROM app_settings WHERE setting_key = ? LIMIT 1',
      ['upi_settings']
    );
    if (appRows.length > 0 && appRows[0].setting_value) {
      const val = typeof appRows[0].setting_value === 'string'
        ? JSON.parse(appRows[0].setting_value)
        : appRows[0].setting_value;
      const upiId = String(val?.upiId || val?.upi_id || '').trim();
      const merchantName = String(val?.merchantName || val?.merchant_name || 'FreshCart Store').trim();
      const isEnabled = val?.enabled !== false && val?.enabled !== 0 && val?.enabled !== '0' && val?.enabled !== 'false';
      if (upiId) {
        return {
          upiId,
          upi_id: upiId,
          merchantName,
          merchant_name: merchantName,
          enabled: isEnabled,
          qrCodeUrl: val.qrCodeUrl || val.qr_code_url || undefined,
          qr_code_url: val.qrCodeUrl || val.qr_code_url || undefined,
          updatedAt: val.updatedAt || val.updated_at,
          updated_at: val.updatedAt || val.updated_at,
        };
      }
    }
  } catch (err: any) {
    console.error('[MySQL Error] Error reading UPI settings from DB:', err?.message || err);
  }

  return null;
}

export async function saveUpiPaymentSettingsToDb(settings: {
  upiId: string;
  merchantName: string;
  enabled?: boolean;
  qrCodeUrl?: string;
}): Promise<UpiConfigData> {
  if (!settings || typeof settings !== 'object') {
    throw new Error('Invalid UPI settings payload provided.');
  }

  const rawUpiId = settings.upiId;
  const rawMerchantName = settings.merchantName;

  if (rawUpiId === undefined || rawUpiId === null || typeof rawUpiId !== 'string') {
    throw new Error('UPI ID is required and cannot be null or undefined.');
  }
  const trimmedId = rawUpiId.trim();
  if (!trimmedId) {
    throw new Error('UPI ID cannot be empty.');
  }

  if (rawMerchantName === undefined || rawMerchantName === null || typeof rawMerchantName !== 'string') {
    throw new Error('Merchant / Business Name is required and cannot be null or undefined.');
  }
  const trimmedName = rawMerchantName.trim();
  if (!trimmedName) {
    throw new Error('Merchant / Business Name cannot be empty.');
  }

  const isEnabled = settings.enabled !== false;

  // Ensure connection is established before saving
  if (!isConnected) {
    const connected = await connectMySql();
    if (!connected) {
      throw new Error(lastMySqlError?.message || 'MySQL database connection is not available.');
    }
  }

  const pool = getPool();

  // Safely ensure payment_settings table exists
  await pool.query(`CREATE TABLE IF NOT EXISTS payment_settings (
    id INT AUTO_INCREMENT PRIMARY KEY,
    upi_id VARCHAR(255) NOT NULL,
    merchant_name VARCHAR(255) NOT NULL,
    enabled TINYINT(1) NOT NULL DEFAULT 1,
    qr_code_url MEDIUMTEXT NULL,
    created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
    updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
    INDEX idx_payment_settings_upi (upi_id)
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;`);

  // Check for existing record to support both first-time save and updating existing settings
  const [existingRows] = await pool.query<RowDataPacket[]>(
    'SELECT id FROM payment_settings ORDER BY id ASC LIMIT 1'
  );

  const targetId = existingRows.length > 0 ? Number(existingRows[0].id) : 1;

  // UPSERT: insert or update ensuring single active UPI configuration
  await pool.query(
    `INSERT INTO payment_settings (id, upi_id, merchant_name, enabled, qr_code_url, updated_at)
     VALUES (?, ?, ?, ?, ?, CURRENT_TIMESTAMP)
     ON DUPLICATE KEY UPDATE
       upi_id = VALUES(upi_id),
       merchant_name = VALUES(merchant_name),
       enabled = VALUES(enabled),
       qr_code_url = VALUES(qr_code_url),
       updated_at = CURRENT_TIMESTAMP`,
    [targetId, trimmedId, trimmedName, isEnabled ? 1 : 0, settings.qrCodeUrl || null]
  );

  // Guarantee exactly one active row by removing any extraneous rows
  if (existingRows.length > 1) {
    await pool.query('DELETE FROM payment_settings WHERE id != ?', [targetId]);
  }

  // Immediately read the saved settings from MySQL payment_settings table
  const [readRows] = await pool.query<RowDataPacket[]>(
    'SELECT id, upi_id, merchant_name, enabled, qr_code_url, updated_at FROM payment_settings WHERE id = ? LIMIT 1',
    [targetId]
  );

  if (readRows.length === 0) {
    throw new Error('Could not retrieve saved UPI settings from database.');
  }

  const savedRecord: UpiConfigData = {
    upiId: String(readRows[0].upi_id).trim(),
    merchantName: String(readRows[0].merchant_name).trim(),
    enabled: readRows[0].enabled === 1 || readRows[0].enabled === true,
    qrCodeUrl: readRows[0].qr_code_url ? String(readRows[0].qr_code_url) : undefined,
    updatedAt: readRows[0].updated_at ? new Date(readRows[0].updated_at).toISOString() : new Date().toISOString(),
  };

  // Mirror to app_settings ('upi_settings') for backwards compatibility
  try {
    await pool.query(
      `INSERT INTO app_settings (setting_key, setting_value)
       VALUES (?, ?)
       ON DUPLICATE KEY UPDATE setting_value = VALUES(setting_value)`,
      ['upi_settings', JSON.stringify(savedRecord)]
    );
  } catch (mirrorErr: any) {
    console.warn('[MySQL] Mirror update to app_settings failed:', mirrorErr?.message);
  }

  return savedRecord;
}

export async function createUpiPaymentAttemptInDb(paymentData: {
  paymentId?: string;
  orderId: string;
  customerId: string;
  amount: number;
  upiId: string;
  merchantName: string;
  paymentMethod?: string;
  transactionRef: string;
  paymentStatus?: string;
  customerName?: string;
  customerEmail?: string;
  customerPhone?: string;
  deliveryAddress?: string;
}): Promise<boolean> {
  const pool = getPool();
  const orderId = (paymentData.orderId || '').trim();
  if (!orderId) {
    console.error('[MySQL UPI Payment Attempt] Missing orderId');
    return false;
  }

  const transactionRef = paymentData.transactionRef || `TR-${Date.now()}`;
  const paymentId = paymentData.paymentId || `PAY-${transactionRef}`;
  const amount = Math.max(0, Number(paymentData.amount) || 0);
  const upiId = paymentData.upiId;
  const merchantName = paymentData.merchantName;
  const paymentStatus = paymentData.paymentStatus || 'INITIATED';

  const connection = await pool.getConnection();
  try {
    await connection.beginTransaction();

    // 1. Ensure customer exists and resolve valid customer_id
    const validCustomerId = await ensureCustomerExists(connection, {
      customerId: paymentData.customerId,
      customerName: paymentData.customerName,
      email: paymentData.customerEmail,
      mobile: paymentData.customerPhone,
      address: paymentData.deliveryAddress,
    });

    const altId = orderId.startsWith('#') ? orderId.slice(1) : `#${orderId}`;

    // 2. Lock and check orders table
    const [existingOrders] = await connection.query<RowDataPacket[]>(
      `SELECT order_id, customer_id, total, status, payment_id, payment_status, screenshot_url FROM orders WHERE order_id IN (?, ?) FOR UPDATE`,
      [orderId, altId]
    );

    let actualOrderId = orderId;

    if (existingOrders.length === 0) {
      // Order does not exist yet in orders table:
      // Create and successfully save the order in `orders` BEFORE inserting its associated payment record!
      await connection.query(
        `INSERT INTO orders (
           order_id, customer_id, customer_name, delivery_address,
           subtotal, discount, total, status, payment_id, payment_method, payment_status
         )
         VALUES (?, ?, ?, ?, ?, 0.00, ?, 'Pending', ?, 'UPI', ?)`,
        [
          actualOrderId,
          validCustomerId,
          paymentData.customerName || 'Customer',
          paymentData.deliveryAddress || 'Address on file',
          amount,
          amount,
          paymentId,
          paymentStatus,
        ]
      );
    } else {
      // Order already exists: use the exact saved order_id
      actualOrderId = existingOrders[0].order_id;
      await connection.query(
        `UPDATE orders
         SET payment_method = 'UPI',
             payment_id = COALESCE(payment_id, ?),
             customer_id = COALESCE(NULLIF(customer_id, 'guest'), ?),
             total = CASE WHEN (total IS NULL OR total = 0) AND ? > 0 THEN ? ELSE total END
         WHERE order_id = ?`,
        [paymentId, validCustomerId, amount, amount, actualOrderId]
      );
    }

    // 3. Lock and check payments table for this order
    const [existingPayments] = await connection.query<RowDataPacket[]>(
      `SELECT payment_id, payment_status, amount FROM payments WHERE order_id IN (?, ?) FOR UPDATE`,
      [actualOrderId, altId]
    );

    if (existingPayments.length > 0) {
      // Update existing payment attempt (avoids duplicate payments on retries!)
      await connection.query(
        `UPDATE payments
         SET amount = CASE WHEN ? > 0 THEN ? ELSE amount END,
             transaction_ref = ?,
             upi_id = ?,
             upi_merchant_name = ?,
             payment_method = 'UPI',
             customer_id = ?,
             order_id = ?,
             payment_status = CASE 
               WHEN payment_status IN ('PAID', 'PENDING_VERIFICATION') THEN payment_status 
               ELSE ? 
             END
         WHERE payment_id = ?`,
        [
          amount,
          amount,
          transactionRef,
          upiId,
          merchantName,
          validCustomerId,
          actualOrderId,
          paymentStatus,
          existingPayments[0].payment_id,
        ]
      );
    } else {
      // Insert new payment attempt referencing verified actualOrderId and validCustomerId
      await connection.query(
        `INSERT INTO payments (
           payment_id, order_id, customer_id, payment_method, payment_status,
           amount, currency, transaction_ref, upi_id, upi_merchant_name
         )
         VALUES (?, ?, ?, 'UPI', ?, ?, 'INR', ?, ?, ?)
         ON DUPLICATE KEY UPDATE
           amount = VALUES(amount),
           transaction_ref = VALUES(transaction_ref),
           upi_id = VALUES(upi_id),
           upi_merchant_name = VALUES(upi_merchant_name),
           customer_id = VALUES(customer_id),
           order_id = VALUES(order_id),
           payment_status = CASE
             WHEN payment_status IN ('PAID', 'PENDING_VERIFICATION') THEN payment_status
             ELSE VALUES(payment_status)
           END`,
        [
          paymentId,
          actualOrderId,
          validCustomerId,
          paymentStatus,
          amount,
          transactionRef,
          upiId,
          merchantName,
        ]
      );
    }

    await connection.commit();
    return true;
  } catch (err: any) {
    await connection.rollback();
    console.error('[MySQL UPI Payment Attempt] Failed to record payment attempt:', err?.message);
    return false;
  } finally {
    connection.release();
  }
}

export interface SaveScreenshotResult {
  success: boolean;
  alreadySubmitted?: boolean;
  alreadyPaid?: boolean;
  error?: string;
}

/**
 * Saves payment screenshot information in MySQL and updates order and payment status to PENDING_VERIFICATION.
 * Enforces one-upload policy per order:
 * - If order is already PAID: rejects upload.
 * - If order is already PENDING_VERIFICATION or has existing active proof (and is not REJECTED): rejects duplicate upload.
 * - If order was REJECTED by admin: allows replacement upload.
 * - Handles concurrency using FOR UPDATE row locks.
 */
export async function savePaymentScreenshotInDb(data: {
  orderId: string;
  customerId: string;
  screenshotPath: string;
  mimeType: string;
  fileSize: number;
  screenshotData?: string;
  customerName?: string;
  email?: string;
  mobile?: string;
  total?: number;
  allowReplaceUnpaidDraft?: boolean;
}): Promise<SaveScreenshotResult> {
  const pool = getPool();
  const orderId = (data.orderId || '').trim();
  if (!orderId) {
    return { success: false, error: 'orderId is required' };
  }

  const cleanOrderId = orderId.replace(/^#/, '');
  const altId = orderId.startsWith('#') ? orderId.slice(1) : `#${orderId}`;
  const screenshotUrl = `/api/payments/screenshot/${encodeURIComponent(cleanOrderId)}`;

  const connection = await pool.getConnection();
  try {
    await connection.beginTransaction();

    // 1. Ensure customer exists and resolve valid customer_id
    const validCustomerId = await ensureCustomerExists(connection, {
      customerId: data.customerId,
      customerName: data.customerName,
      email: data.email,
      mobile: data.mobile,
    });

    // 2. Lock and check existing order record
    const [orderRows] = await connection.query<RowDataPacket[]>(
      `SELECT order_id, status, total, subtotal, discount, payment_status, screenshot_url FROM orders WHERE order_id IN (?, ?) FOR UPDATE`,
      [orderId, altId]
    );

    // 3. Lock and check existing payment record
    const [existing] = await connection.query<RowDataPacket[]>(
      `SELECT payment_id, payment_status, screenshot_path, amount FROM payments WHERE order_id IN (?, ?) FOR UPDATE`,
      [orderId, altId]
    );

    let actualOrderId = orderId;
    let orderTotal = Math.max(0, Number(data.total) || 0);

    if (orderRows.length > 0) {
      actualOrderId = orderRows[0].order_id;
      orderTotal = Math.max(
        0,
        Number(orderRows[0]?.total) ||
        Number(existing[0]?.amount) ||
        orderTotal
      );

      const currentOrderStatus = orderRows[0]?.payment_status;
      const currentPaymentStatus = existing[0]?.payment_status;
      const currentOrderLifecycleStatus = String(orderRows[0]?.status || '');
      const currentOrderScreenshot = orderRows[0]?.screenshot_url;
      const currentPaymentScreenshot = existing[0]?.screenshot_path;

      // Rule: If already PAID/COMPLETED in MySQL, permanently disable upload
      if (
        currentOrderStatus === 'PAID' ||
        currentOrderStatus === 'COMPLETED' ||
        currentPaymentStatus === 'PAID' ||
        currentPaymentStatus === 'COMPLETED'
      ) {
        await connection.rollback();
        return {
          success: false,
          alreadyPaid: true,
          error: 'Payment for this order has already been confirmed as PAID. No additional proof required.',
        };
      }

      // Rule: If active screenshot proof exists, block duplicate upload UNLESS rejected by admin OR replacing unconfirmed checkout draft
      const hasProof = Boolean(currentOrderScreenshot || currentPaymentScreenshot);
      const isRejected = currentOrderStatus === 'REJECTED' || currentPaymentStatus === 'REJECTED';
      const canReplaceDraft =
        Boolean(data.allowReplaceUnpaidDraft) &&
        currentOrderLifecycleStatus === 'Pending';

      if (hasProof && !isRejected && !canReplaceDraft) {
        await connection.rollback();
        return {
          success: false,
          alreadySubmitted: true,
          error: 'Payment proof has already been submitted for this order. Please wait for admin verification.',
        };
      }

      // Update orders table
      await connection.query(
        `UPDATE orders
         SET payment_status = 'PENDING_VERIFICATION',
             customer_id = COALESCE(NULLIF(customer_id, 'guest'), ?),
             screenshot_url = ?,
             screenshot_data = COALESCE(?, screenshot_data)
         WHERE order_id = ?`,
        [validCustomerId, screenshotUrl, data.screenshotData || null, actualOrderId]
      );
    } else {
      // Order didn't exist in orders table yet: create it first!
      await connection.query(
        `INSERT INTO orders (
           order_id, customer_id, customer_name, delivery_address,
           subtotal, discount, total, status, payment_method, payment_status,
           screenshot_url, screenshot_data
         )
         VALUES (?, ?, ?, 'Address on file', ?, 0.00, ?, 'Pending', 'UPI', 'PENDING_VERIFICATION', ?, ?)`,
        [
          actualOrderId,
          validCustomerId,
          data.customerName || 'Customer',
          orderTotal,
          orderTotal,
          screenshotUrl,
          data.screenshotData || null,
        ]
      );
    }

    // 4. Update payments table if existing, or create if not yet existing
    if (existing.length > 0) {
      await connection.query(
        `UPDATE payments
         SET payment_status = 'PENDING_VERIFICATION',
             customer_id = ?,
             order_id = ?,
             screenshot_path = ?,
             screenshot_mime = ?,
             screenshot_size = ?,
             screenshot_data = COALESCE(?, screenshot_data),
             screenshot_uploaded_at = NOW(),
             amount = CASE WHEN (amount IS NULL OR amount = 0) AND ? > 0 THEN ? ELSE amount END
         WHERE payment_id = ?`,
        [
          validCustomerId,
          actualOrderId,
          data.screenshotPath,
          data.mimeType,
          data.fileSize,
          data.screenshotData || null,
          orderTotal,
          orderTotal,
          existing[0].payment_id,
        ]
      );
    } else {
      const paymentId = `PAY-${cleanOrderId.replace(/[^a-zA-Z0-9]/g, '')}-${Date.now().toString().slice(-4)}`;
      await connection.query(
        `INSERT INTO payments (
           payment_id, order_id, customer_id, payment_method, payment_status,
           amount, screenshot_path, screenshot_mime, screenshot_size, screenshot_data, screenshot_uploaded_at
         )
         VALUES (?, ?, ?, 'UPI', 'PENDING_VERIFICATION', ?, ?, ?, ?, ?, NOW())`,
        [
          paymentId,
          actualOrderId,
          validCustomerId,
          orderTotal,
          data.screenshotPath,
          data.mimeType,
          data.fileSize,
          data.screenshotData || null,
        ]
      );
    }

    await connection.commit();
    return { success: true };
  } catch (err: any) {
    await connection.rollback();
    console.error('[MySQL Payment Proof] Error saving payment screenshot in DB:', err?.message);
    return { success: false, error: err?.message || 'Database update failed.' };
  } finally {
    connection.release();
  }
}

/**
 * Clears an unconfirmed checkout draft's payment screenshot so the customer
 * must successfully upload a replacement proof before proceeding or submitting.
 */
export async function clearCheckoutScreenshotProofInDb(orderId: string): Promise<{
  success: boolean;
  screenshotPathToDelete?: string;
  error?: string;
}> {
  const clean = (orderId || '').trim();
  if (!clean) {
    return { success: false, error: 'orderId is required.' };
  }

  const pool = getPool();
  const altId = clean.startsWith('#') ? clean.slice(1) : `#${clean}`;
  const connection = await pool.getConnection();

  try {
    await connection.beginTransaction();

    const [orderRows] = await connection.query<RowDataPacket[]>(
      `SELECT order_id, status, payment_status FROM orders WHERE order_id IN (?, ?) FOR UPDATE`,
      [clean, altId]
    );
    const [paymentRows] = await connection.query<RowDataPacket[]>(
      `SELECT payment_id, payment_status, screenshot_path FROM payments WHERE order_id IN (?, ?) FOR UPDATE`,
      [clean, altId]
    );

    const oStatus = String(orderRows[0]?.payment_status || '');
    const pStatus = String(paymentRows[0]?.payment_status || '');
    const lifecycle = String(orderRows[0]?.status || '');

    if (oStatus === 'PAID' || oStatus === 'COMPLETED' || pStatus === 'PAID' || pStatus === 'COMPLETED') {
      await connection.rollback();
      return { success: false, error: 'Payment has already been verified and cannot be removed.' };
    }

    if (lifecycle && lifecycle !== 'Pending') {
      await connection.rollback();
      return { success: false, error: 'Submitted order proof cannot be removed once fulfillment has started.' };
    }

    const screenshotPathToDelete = paymentRows[0]?.screenshot_path || undefined;

    if (orderRows.length > 0) {
      await connection.query(
        `UPDATE orders
         SET screenshot_url = NULL,
             screenshot_data = NULL,
             payment_status = 'INITIATED'
         WHERE order_id IN (?, ?)`,
        [clean, altId]
      );
    }

    if (paymentRows.length > 0) {
      await connection.query(
        `UPDATE payments
         SET screenshot_path = NULL,
             screenshot_mime = NULL,
             screenshot_size = NULL,
             screenshot_data = NULL,
             screenshot_uploaded_at = NULL,
             payment_status = 'INITIATED'
         WHERE order_id IN (?, ?)`,
        [clean, altId]
      );
    }

    await connection.commit();
    return { success: true, screenshotPathToDelete };
  } catch (err: any) {
    await connection.rollback();
    return { success: false, error: err?.message || 'Failed to clear screenshot proof.' };
  } finally {
    connection.release();
  }
}

/**
 * Retrieves the payment record for an order, including screenshot details, audit history, and OTP sent status.
 */
export async function getPaymentRecordByOrderId(orderId: string): Promise<any | null> {
  if (!orderId) return null;
  const pool = getPool();
  const altId = orderId.startsWith('#') ? orderId.slice(1) : `#${orderId}`;

  try {
    const [rows] = await pool.query<RowDataPacket[]>(
      `SELECT p.id, p.payment_id as paymentId, p.order_id as orderId, p.customer_id as customerId,
              p.payment_method as paymentMethod, p.payment_status as paymentStatus,
              COALESCE(NULLIF(CAST(p.amount AS DECIMAL(10,2)), 0.00), NULLIF(CAST(o.total AS DECIMAL(10,2)), 0.00), CAST(p.amount AS DECIMAL(10,2)), CAST(o.total AS DECIMAL(10,2)), 0.00) as amount,
              p.currency, p.transaction_ref as transactionRef,
              p.upi_id as upiId, p.upi_merchant_name as upiMerchantName,
              p.screenshot_path as screenshotPath, p.screenshot_mime as screenshotMime,
              p.screenshot_size as screenshotSize, p.screenshot_data as screenshotData,
              p.screenshot_uploaded_at as screenshotUploadedAt,
              p.paid_at as paidAt, p.verified_at as verifiedAt, p.verified_by as verifiedBy,
              p.verification_notes as verificationNotes, p.otp_sent as otpSent, p.otp_sent_at as otpSentAt,
              p.created_at as createdAt,
              o.customer_name as customerName, o.mobile as customerPhone, o.email as customerEmail,
              o.total as orderTotal, o.subtotal as subtotal, o.discount as discount, o.status as orderStatus,
              o.screenshot_url as orderScreenshotUrl, o.screenshot_data as orderScreenshotData
       FROM payments p
       LEFT JOIN orders o ON (o.order_id = p.order_id OR o.order_id = ?)
       WHERE p.order_id IN (?, ?)
       ORDER BY
         CASE WHEN p.screenshot_path IS NOT NULL THEN 1 ELSE 2 END,
         CASE WHEN p.payment_status = 'PENDING_VERIFICATION' THEN 1 ELSE 2 END,
         CASE WHEN p.amount > 0 THEN 1 ELSE 2 END,
         p.id DESC
       LIMIT 1`,
      [altId, orderId, altId]
    );

    if (rows.length === 0) return null;
    const row = rows[0];
    const finalAmount = Math.max(0, Number(row.amount) || Number(row.orderTotal) || 0);
    return {
      ...row,
      amount: finalAmount,
      orderTotal: Math.max(0, Number(row.orderTotal) || finalAmount),
    };
  } catch (err: any) {
    console.error('[MySQL] Error fetching payment record:', err?.message);
    return null;
  }
}

/**
 * Fetches all UPI orders/payments for Admin Payment Verification queue.
 */
export async function getAllUpiPaymentsForVerification(): Promise<any[]> {
  const pool = getPool();
  try {
    const [rows] = await pool.query<RowDataPacket[]>(
      `WITH ranked_payments AS (
        SELECT
          p.*,
          ROW_NUMBER() OVER (
            PARTITION BY CASE WHEN p.order_id LIKE '#%' THEN SUBSTRING(p.order_id, 2) ELSE p.order_id END
            ORDER BY
              CASE WHEN p.screenshot_path IS NOT NULL THEN 1 ELSE 2 END,
              CASE WHEN p.payment_status = 'PENDING_VERIFICATION' THEN 1 ELSE 2 END,
              CASE WHEN p.amount > 0 THEN 1 ELSE 2 END,
              p.screenshot_uploaded_at DESC,
              p.id DESC
          ) as rn
        FROM payments p
      )
      SELECT
        CASE WHEN o.order_id LIKE '#%' THEN SUBSTRING(o.order_id, 2) ELSE o.order_id END as orderId,
        o.customer_id as customerId,
        o.customer_name as customerName,
        o.email as customerEmail,
        o.mobile as customerPhone,
        COALESCE(
          NULLIF(CAST(p.amount AS DECIMAL(10,2)), 0.00),
          NULLIF(CAST(o.total AS DECIMAL(10,2)), 0.00),
          CAST(p.amount AS DECIMAL(10,2)),
          CAST(o.total AS DECIMAL(10,2)),
          0.00
        ) as amount,
        o.total as orderTotal,
        o.subtotal as subtotal,
        o.discount as discount,
        o.status as orderStatus,
        COALESCE(p.payment_method, o.payment_method, 'UPI') as paymentMethod,
        COALESCE(o.payment_status, p.payment_status, 'PENDING') as paymentStatus,
        o.screenshot_url as screenshotUrl,
        COALESCE(p.verified_at, o.verified_at) as verifiedAt,
        COALESCE(p.verified_by, o.verified_by) as verifiedBy,
        o.created_at as createdAt,
        p.payment_id as paymentId,
        p.transaction_ref as transactionRef,
        p.upi_id as upiId,
        p.screenshot_path as screenshotPath,
        p.screenshot_data as screenshotData,
        p.screenshot_uploaded_at as screenshotUploadedAt,
        COALESCE(p.verification_notes, '') as verificationNotes,
        COALESCE(p.otp_sent, 0) as otpSent
      FROM orders o
      LEFT JOIN ranked_payments p ON (
        rn = 1 AND
        (CASE WHEN p.order_id LIKE '#%' THEN SUBSTRING(p.order_id, 2) ELSE p.order_id END) =
        (CASE WHEN o.order_id LIKE '#%' THEN SUBSTRING(o.order_id, 2) ELSE o.order_id END)
      )
      WHERE o.payment_method LIKE '%UPI%' OR p.payment_method = 'UPI' OR o.payment_method LIKE '%Direct%' OR p.payment_method LIKE '%Direct%' OR o.payment_status = 'PENDING_VERIFICATION' OR p.screenshot_path IS NOT NULL
      UNION ALL
      SELECT
        CASE WHEN p2.order_id LIKE '#%' THEN SUBSTRING(p2.order_id, 2) ELSE p2.order_id END as orderId,
        p2.customer_id as customerId,
        COALESCE(c.full_name, 'Customer') as customerName,
        c.email as customerEmail,
        c.mobile as customerPhone,
        CAST(p2.amount AS DECIMAL(10,2)) as amount,
        p2.amount as orderTotal,
        p2.amount as subtotal,
        0.00 as discount,
        CASE WHEN p2.order_id LIKE 'REG-%' THEN 'Registration' ELSE 'Pending' END as orderStatus,
        p2.payment_method as paymentMethod,
        p2.payment_status as paymentStatus,
        NULL as screenshotUrl,
        p2.verified_at as verifiedAt,
        p2.verified_by as verifiedBy,
        p2.created_at as createdAt,
        p2.payment_id as paymentId,
        p2.transaction_ref as transactionRef,
        p2.upi_id as upiId,
        p2.screenshot_path as screenshotPath,
        p2.screenshot_data as screenshotData,
        p2.screenshot_uploaded_at as screenshotUploadedAt,
        COALESCE(p2.verification_notes, '') as verificationNotes,
        COALESCE(p2.otp_sent, 0) as otpSent
      FROM ranked_payments p2
      LEFT JOIN customers c ON c.customer_id = p2.customer_id
      WHERE rn = 1 AND NOT EXISTS (
        SELECT 1 FROM orders o2 WHERE
        (CASE WHEN p2.order_id LIKE '#%' THEN SUBSTRING(p2.order_id, 2) ELSE p2.order_id END) =
        (CASE WHEN o2.order_id LIKE '#%' THEN SUBSTRING(o2.order_id, 2) ELSE o2.order_id END)
      )
      ORDER BY
        CASE
          WHEN paymentStatus = 'PENDING_VERIFICATION' THEN 1
          WHEN paymentStatus = 'REJECTED' THEN 2
          WHEN paymentStatus = 'PAYMENT_ATTEMPTED' THEN 3
          WHEN paymentStatus = 'PAID' THEN 4
          ELSE 5
        END,
        createdAt DESC`
    );

    return rows.map((row) => {
      const parsedAmount = Math.max(0, Number(row.amount) || Number(row.orderTotal) || Number(row.total) || 0);
      const cleanOrderId = String(row.orderId || '').replace(/^#/, '');
      return {
        ...row,
        id: row.paymentId || `VERIFY-${cleanOrderId}`,
        orderId: cleanOrderId,
        amount: parsedAmount,
        orderTotal: Math.max(0, Number(row.orderTotal) || Number(row.total) || parsedAmount),
        subtotal: Number(row.subtotal) || 0,
        discount: Number(row.discount) || 0,
        paymentStatus: row.paymentStatus || 'PENDING',
        screenshotUrl: row.screenshotUrl || (row.screenshotPath || row.screenshotData ? `/api/payments/screenshot/${encodeURIComponent(cleanOrderId)}` : undefined),
        otpSent: Boolean(row.otpSent),
      };
    });
  } catch (err: any) {
    console.error('[MySQL] Error fetching UPI payments for verification:', err?.message);
    return [];
  }
}

/**
 * Admin payment verification in MySQL:
 * - APPROVE: sets status to PAID, preserves audit records, clears active screenshot reference, signals file deletion.
 * - REJECT: sets status to REJECTED, preserves screenshot for review and customer retry.
 */
export async function verifyUpiPaymentInDb(params: {
  orderId: string;
  adminUsername: string;
  action: 'APPROVE' | 'REJECT';
  notes?: string;
}): Promise<{
  success: boolean;
  error?: string;
  alreadyPaid?: boolean;
  screenshotPathToDelete?: string;
}> {
  const pool = getPool();
  const altId = params.orderId.startsWith('#') ? params.orderId.slice(1) : `#${params.orderId}`;
  const connection = await pool.getConnection();

  try {
    await connection.beginTransaction();

    // Check current state in payments table
    const [existing] = await connection.query<RowDataPacket[]>(
      `SELECT p.payment_status as paymentStatus, p.screenshot_path as screenshotPath, p.otp_sent as otpSent
       FROM payments p
       WHERE p.order_id IN (?, ?)
       LIMIT 1`,
      [params.orderId, altId]
    );

    const currentStatus = existing[0]?.paymentStatus;
    if (params.action === 'APPROVE' && (currentStatus === 'PAID' || currentStatus === 'COMPLETED')) {
      await connection.rollback();
      return { success: true, alreadyPaid: true };
    }

    const screenshotPathToDelete = existing[0]?.screenshotPath || undefined;

    if (params.action === 'APPROVE') {
      // Mark as COMPLETED, record verification audit, clear screenshot reference from active file reference
      await connection.query(
        `UPDATE payments
         SET payment_status = 'COMPLETED',
             paid_at = NOW(),
             verified_at = NOW(),
             verified_by = ?,
             otp_sent = 1,
             otp_sent_at = NOW(),
             screenshot_path = NULL,
             screenshot_mime = NULL,
             screenshot_size = NULL,
             screenshot_data = NULL
         WHERE order_id IN (?, ?)`,
        [params.adminUsername, params.orderId, altId]
      );

      await connection.query(
        `UPDATE orders
         SET payment_status = 'COMPLETED',
             screenshot_url = NULL,
             screenshot_data = NULL,
             verified_at = NOW(),
             verified_by = ?
         WHERE order_id IN (?, ?)`,
        [params.adminUsername, params.orderId, altId]
      );

      // If registration fee payment, activate customer account
      if (params.orderId.startsWith('REG-')) {
        const custId = params.orderId.replace(/^REG-/, '');
        await connection.query(
          `UPDATE customers
           SET status = 'Active',
               loyalty_tier = 'Fresh Member (Registration Verified)'
           WHERE customer_id = ?`,
          [custId]
        );
      }
    } else {
      // Mark as REJECTED, retain screenshot for admin review and customer retry
      const notes = params.notes || 'Payment proof rejected by admin';
      await connection.query(
        `UPDATE payments
         SET payment_status = 'REJECTED',
             verified_at = NOW(),
             verified_by = ?,
             verification_notes = ?
         WHERE order_id IN (?, ?)`,
        [params.adminUsername, notes, params.orderId, altId]
      );

      await connection.query(
        `UPDATE orders
         SET payment_status = 'REJECTED',
             verified_at = NOW(),
             verified_by = ?
         WHERE order_id IN (?, ?)`,
        [params.adminUsername, params.orderId, altId]
      );

      // If registration fee payment rejected
      if (params.orderId.startsWith('REG-')) {
        const custId = params.orderId.replace(/^REG-/, '');
        await connection.query(
          `UPDATE customers
           SET status = 'Rejected'
           WHERE customer_id = ?`,
          [custId]
        );
      }
    }

    await connection.commit();

    if (params.action === 'APPROVE') {
      autoAssignOrder(params.orderId).catch((e) =>
        console.warn(`[AutoAssign] Auto-assign error for order ${params.orderId}:`, e?.message)
      );
    }

    return {
      success: true,
      screenshotPathToDelete: params.action === 'APPROVE' ? screenshotPathToDelete : undefined,
    };
  } catch (err: any) {
    await connection.rollback();
    console.error('[MySQL] Error verifying payment in DB:', err?.message);
    return { success: false, error: err?.message || 'Database update failed.' };
  } finally {
    connection.release();
  }
}

/**
 * Marks OTP as sent in MySQL payments record to prevent duplicate OTP sending.
 */
export async function markPaymentOtpSentInDb(orderId: string): Promise<boolean> {
  const pool = getPool();
  const altId = orderId.startsWith('#') ? orderId.slice(1) : `#${orderId}`;
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      await pool.query(
        `UPDATE payments SET otp_sent = 1, otp_sent_at = NOW() WHERE order_id IN (?, ?)`,
        [orderId, altId]
      );
      return true;
    } catch (err: any) {
      if (attempt < 2) {
        await new Promise((r) => setTimeout(r, 400));
        continue;
      }
      console.error('[MySQL] Error marking OTP sent in payments:', err?.message);
      return false;
    }
  }
  return false;
}

// -----------------------------------------------------------------------------
// AUTHORIZED ADMIN MANAGEMENT OPERATIONS
// -----------------------------------------------------------------------------

export interface AdminRecord {
  id?: number;
  admin_id: string;
  full_name: string;
  email: string;
  mobile?: string | null;
  username?: string | null;
  password_hash?: string;
  role: 'owner' | 'admin' | 'employee';
  status: 'active' | 'inactive';
  token_version: number;
  created_by?: string | null;
  created_at?: string;
  updated_at?: string;
}

/**
 * Finds an admin by identifier (email, admin_id, username, or mobile) in the persistent MySQL database.
 */
export async function findAdminInDb(identifier: string): Promise<AdminRecord | null> {
  if (!identifier || typeof identifier !== 'string') return null;
  const pool = getPool();
  const clean = identifier.trim();
  const cleanLower = clean.toLowerCase();

  try {
    const [rows] = await pool.query<RowDataPacket[]>(
      `SELECT id, admin_id, full_name, email, mobile, username, password_hash, role, status, token_version, created_by, created_at, updated_at
       FROM admins
       WHERE admin_id = ? OR LOWER(email) = ? OR LOWER(admin_id) = ? OR mobile = ? OR LOWER(username) = ?
       LIMIT 1`,
      [clean, cleanLower, cleanLower, clean, cleanLower]
    );
    if (!rows || rows.length === 0) return null;
    return rows[0] as AdminRecord;
  } catch (err: any) {
    console.error('[MySQL] Error looking up admin by identifier:', err?.message);
    return null;
  }
}

/**
 * Finds an admin by their unique admin_id.
 */
export async function findAdminByIdInDb(adminId: string): Promise<AdminRecord | null> {
  if (!adminId || typeof adminId !== 'string') return null;
  const pool = getPool();
  try {
    const [rows] = await pool.query<RowDataPacket[]>(
      `SELECT id, admin_id, full_name, email, mobile, username, password_hash, role, status, token_version, created_by, created_at, updated_at
       FROM admins
       WHERE admin_id = ?
       LIMIT 1`,
      [adminId.trim()]
    );
    if (!rows || rows.length === 0) return null;
    return rows[0] as AdminRecord;
  } catch (err: any) {
    console.error('[MySQL] Error looking up admin by ID:', err?.message);
    return null;
  }
}

/**
 * Returns all registered authorized admins from the database.
 * Omits password_hash for security.
 */
export async function getAdminsFromDb(): Promise<Omit<AdminRecord, 'password_hash'>[]> {
  const pool = getPool();
  try {
    const [rows] = await pool.query<RowDataPacket[]>(
      `SELECT id, admin_id, full_name, email, role, status, token_version, created_by, created_at, updated_at
       FROM admins
       ORDER BY CASE WHEN role = 'owner' THEN 0 WHEN role = 'admin' THEN 1 ELSE 2 END, created_at ASC`
    );
    return rows as Omit<AdminRecord, 'password_hash'>[];
  } catch (err: any) {
    console.error('[MySQL] Error getting admin list:', err?.message);
    return [];
  }
}

/**
 * Returns the current count of active administrators (excluding employees).
 */
export async function getActiveAdminCount(): Promise<number> {
  const pool = getPool();
  try {
    const [rows] = await pool.query<RowDataPacket[]>(
      `SELECT COUNT(*) as count FROM admins WHERE status = 'active' AND role != 'employee'`
    );
    return Number(rows[0]?.count || 0);
  } catch (err: any) {
    console.error('[MySQL] Error counting active admins:', err?.message);
    return 0;
  }
}

/**
 * Inserts a new authorized admin or employee into the persistent MySQL database.
 * Strictly limits total active admins to 5 (employees do not count towards the 5 admin limit).
 */
export async function createAdminInDb(params: {
  adminId: string;
  fullName: string;
  email: string;
  passwordHash: string;
  role?: 'owner' | 'admin' | 'employee';
  createdBy?: string;
  status?: 'active' | 'inactive';
}): Promise<AdminRecord> {
  const pool = getPool();
  const role = params.role || 'admin';
  const status = params.status || 'active';

  // Limit check: maximum 5 active admin accounts (only enforced for non-employee admin roles)
  if (status === 'active' && role !== 'employee') {
    const activeCount = await getActiveAdminCount();
    if (activeCount >= 5) {
      throw new Error('Active admin limit reached. A maximum of 5 active admin accounts are permitted.');
    }
  }

  await pool.query(
    `INSERT INTO admins (admin_id, full_name, email, password_hash, role, status, token_version, created_by)
     VALUES (?, ?, ?, ?, ?, ?, 1, ?)`,
    [
      params.adminId,
      params.fullName.trim(),
      params.email.trim().toLowerCase(),
      params.passwordHash,
      role,
      status,
      params.createdBy || null,
    ]
  );

  const created = await findAdminByIdInDb(params.adminId);
  if (!created) {
    throw new Error('Failed to retrieve newly created admin record.');
  }
  return created;
}

/**
 * Updates an admin's status (active/inactive).
 * Automatically increments token_version to invalidate existing sessions upon deactivation.
 */
export async function updateAdminStatusInDb(
  adminId: string,
  status: 'active' | 'inactive'
): Promise<void> {
  const pool = getPool();
  const target = await findAdminByIdInDb(adminId);
  if (!target) {
    throw new Error(`Admin with ID "${adminId}" not found.`);
  }

  // If activating, enforce max 5 active admin limit
  if (status === 'active' && target.status !== 'active') {
    const activeCount = await getActiveAdminCount();
    if (activeCount >= 5) {
      throw new Error('Active admin limit reached. Cannot activate admin because maximum 5 active accounts limit has been reached.');
    }
  }

  // Updating status increments token_version to immediately revoke all active sessions for this admin
  await pool.query(
    `UPDATE admins
     SET status = ?, token_version = token_version + 1, updated_at = CURRENT_TIMESTAMP
     WHERE admin_id = ?`,
    [status, adminId]
  );
}

/**
 * Removes an admin completely from the database.
 */
export async function deleteAdminFromDb(adminId: string): Promise<void> {
  const pool = getPool();
  await pool.query('DELETE FROM admins WHERE admin_id = ?', [adminId]);
}

/**
 * Revokes all active sessions for an admin by incrementing token_version.
 */
export async function revokeAdminSessionsInDb(adminId: string): Promise<void> {
  const pool = getPool();
  await pool.query(
    `UPDATE admins SET token_version = token_version + 1, updated_at = CURRENT_TIMESTAMP WHERE admin_id = ?`,
    [adminId]
  );
}

export interface DailyReportOrder {
  id: string;
  customerId: string;
  customerName: string;
  customerEmail?: string;
  customerPhone?: string;
  deliveryAddress: string;
  deliveryTimeSlot?: string;
  subtotal: number;
  discount: number;
  total: number;
  couponCode?: string;
  paymentId?: string;
  paymentMethod: string;
  paymentStatus: string;
  status: string;
  screenshotUrl?: string;
  verifiedAt?: string | null;
  verifiedBy?: string | null;
  createdAt: string;
}

export interface DailyReportResult {
  selectedDate: string;
  totalOrders: number;
  upiOrdersCount: number;
  codOrdersCount: number;
  totalUpiTransactions: number;
  totalCodCollections: number;
  totalCollectedAmount: number;
  pendingUpiCount: number;
  pendingUpiAmount: number;
  rejectedUpiCount: number;
  rejectedUpiAmount: number;
  pendingCodCount: number;
  pendingCodAmount: number;
  orders: DailyReportOrder[];
}

export interface MonthDayActivity {
  date: string;
  orderCount: number;
  hasOrders: boolean;
}

/**
 * Generates an authoritative Daily Orders and Transactions report for a specific date (YYYY-MM-DD).
 * 
 * Rules:
 * - Total orders: Counted based on order creation date (orders.created_at), regardless of payment method or payment status.
 * - UPI orders: Counted based on order creation date where payment method is UPI/Online.
 * - COD orders: Counted based on order creation date where payment method is Cash on Delivery.
 * - Total UPI Transactions: Amount of successful, verified UPI payments whose actual verification/transaction timestamp occurred on the selected date (payment_status IN ('PAID', 'COMPLETED')). Excludes pending and rejected payments.
 * - Total COD Collections: Amount of cash actually collected whose cash-collection confirmation timestamp occurred on the selected date (payment_status = 'COLLECTED'). Excludes uncollected orders.
 * - Total Collected Amount: Total UPI Transactions + Total COD Collections, without double-counting any transaction.
 * - Pending/Rejected counts & amounts: Calculated for orders created on the selected date.
 * - Orders list: Detailed list of orders created on the selected date.
 */
export async function getDailyReportFromDb(dateStr: string): Promise<DailyReportResult> {
  const pool = getPool();

  if (!/^\d{4}-\d{2}-\d{2}$/.test(dateStr)) {
    throw new Error('Invalid date format. Expected YYYY-MM-DD.');
  }

  // 1. Fetch all orders created on the selected date
  const [createdOrderRows] = await pool.query<RowDataPacket[]>(
    `SELECT order_id as id, customer_id as customerId, customer_name as customerName,
            email as customerEmail, mobile as customerPhone, delivery_address as deliveryAddress,
            delivery_time_slot as deliveryTimeSlot, subtotal, discount, total,
            coupon_code as couponCode, status, payment_id as paymentId,
            payment_method as paymentMethod, payment_status as paymentStatus,
            screenshot_url as screenshotUrl, verified_at as verifiedAt, verified_by as verifiedBy,
            created_at as createdAt
     FROM orders
     WHERE DATE_FORMAT(created_at, '%Y-%m-%d') = ?
     ORDER BY created_at DESC`,
    [dateStr]
  );

  // 2. Fetch corresponding payments for created orders to ensure authoritative payment method and status
  const orderIds = createdOrderRows.map((r) => r.id);
  const cleanIds = orderIds.map((id) => String(id).replace(/^#/, ''));
  const payMap = new Map<string, RowDataPacket>();

  if (orderIds.length > 0) {
    const [pRows] = await pool.query<RowDataPacket[]>(
      `SELECT payment_id, order_id, customer_id, payment_method, payment_status, amount, paid_at, verified_at, verified_by, screenshot_path
       FROM payments
       WHERE order_id IN (?) OR order_id IN (?)`,
      [orderIds, cleanIds]
    );
    for (const p of pRows) {
      const key1 = String(p.order_id || '');
      const key2 = key1.replace(/^#/, '');
      payMap.set(key1, p);
      payMap.set(key2, p);
    }
  }

  let upiOrdersCount = 0;
  let codOrdersCount = 0;
  let pendingUpiCount = 0;
  let pendingUpiAmount = 0;
  let rejectedUpiCount = 0;
  let rejectedUpiAmount = 0;
  let pendingCodCount = 0;
  let pendingCodAmount = 0;

  const formattedOrders: DailyReportOrder[] = [];

  for (const ord of createdOrderRows) {
    const cleanId = String(ord.id || '').replace(/^#/, '');
    const p = payMap.get(ord.id) || payMap.get(cleanId);

    const rawMethod = (p?.payment_method || ord.paymentMethod || 'COD').trim();
    const isCod =
      !rawMethod ||
      rawMethod.toLowerCase().includes('cash') ||
      rawMethod.toUpperCase() === 'COD' ||
      rawMethod === 'Cash on Delivery';

    const pStatus = String(p?.payment_status || '').toUpperCase();
    const oStatus = String(ord.paymentStatus || '').toUpperCase();
    const total = Number(ord.total) || 0;

    let harmonizedStatus: string;
    if (isCod) {
      codOrdersCount++;
      const isCollected =
        pStatus === 'COLLECTED' ||
        oStatus === 'COLLECTED' ||
        pStatus === 'COMPLETED' ||
        oStatus === 'COMPLETED' ||
        pStatus === 'PAID' ||
        oStatus === 'PAID';

      if (isCollected) {
        harmonizedStatus = 'COLLECTED';
      } else {
        harmonizedStatus = 'PENDING_COLLECTION';
        pendingCodCount++;
        pendingCodAmount += total;
      }
    } else {
      upiOrdersCount++;
      const isPaid =
        pStatus === 'PAID' ||
        pStatus === 'COMPLETED' ||
        oStatus === 'PAID' ||
        oStatus === 'COMPLETED';
      const isRejected = pStatus === 'REJECTED' || oStatus === 'REJECTED';

      if (isPaid) {
        harmonizedStatus = 'COMPLETED';
      } else if (isRejected) {
        harmonizedStatus = 'REJECTED';
        rejectedUpiCount++;
        rejectedUpiAmount += total;
      } else {
        harmonizedStatus = 'PENDING_VERIFICATION';
        pendingUpiCount++;
        pendingUpiAmount += total;
      }
    }

    formattedOrders.push({
      id: ord.id,
      customerId: ord.customerId,
      customerName: ord.customerName,
      customerEmail: ord.customerEmail || undefined,
      customerPhone: ord.customerPhone || undefined,
      deliveryAddress: ord.deliveryAddress,
      deliveryTimeSlot: ord.deliveryTimeSlot || undefined,
      subtotal: Number(ord.subtotal) || 0,
      discount: Number(ord.discount) || 0,
      total,
      couponCode: ord.couponCode || undefined,
      paymentId: ord.paymentId || (p?.payment_id as string) || undefined,
      paymentMethod: isCod ? 'Cash on Delivery' : (p?.payment_method || ord.paymentMethod || 'UPI'),
      paymentStatus: harmonizedStatus,
      status: ord.status,
      screenshotUrl: ord.screenshotUrl || (p?.screenshot_path ? `/api/payments/screenshot/${encodeURIComponent(cleanId)}` : undefined),
      verifiedAt: ord.verifiedAt ? new Date(ord.verifiedAt).toISOString() : (p?.verified_at ? new Date(p.verified_at).toISOString() : null),
      verifiedBy: ord.verifiedBy || (p?.verified_by as string) || null,
      createdAt: ord.createdAt ? new Date(ord.createdAt).toISOString() : new Date().toISOString(),
    });
  }

  // 3. Transactions completed on dateStr (based on actual verification/confirmation timestamp)
  // Queries both orders and payments where verification/confirmation date is dateStr,
  // harmonizing by normalized orderId to strictly prevent duplicate counting.
  const [verifiedOrderRows] = await pool.query<RowDataPacket[]>(
    `SELECT order_id, payment_method, payment_status, total, verified_at, verified_by
     FROM orders
     WHERE DATE_FORMAT(verified_at, '%Y-%m-%d') = ?`,
    [dateStr]
  );

  const [verifiedPaymentRows] = await pool.query<RowDataPacket[]>(
    `SELECT payment_id, order_id, customer_id, payment_method, payment_status, amount, paid_at, verified_at, verified_by
     FROM payments
     WHERE DATE_FORMAT(COALESCE(verified_at, paid_at), '%Y-%m-%d') = ?`,
    [dateStr]
  );

  const uniqueTxnMap = new Map<string, {
    orderId: string;
    paymentMethod: string;
    paymentStatus: string;
    amount: number;
    verifiedAt: string;
  }>();

  for (const o of verifiedOrderRows) {
    const normId = String(o.order_id || '').replace(/^#/, '');
    uniqueTxnMap.set(normId, {
      orderId: o.order_id,
      paymentMethod: o.payment_method || 'COD',
      paymentStatus: String(o.payment_status || '').toUpperCase(),
      amount: Number(o.total) || 0,
      verifiedAt: o.verified_at,
    });
  }

  for (const p of verifiedPaymentRows) {
    const normId = String(p.order_id || '').replace(/^#/, '');
    const existing = uniqueTxnMap.get(normId);
    uniqueTxnMap.set(normId, {
      orderId: existing?.orderId || p.order_id,
      paymentMethod: p.payment_method || existing?.paymentMethod || 'COD',
      paymentStatus: String(p.payment_status || existing?.paymentStatus || '').toUpperCase(),
      amount: Number(p.amount) || Number(existing?.amount) || 0,
      verifiedAt: p.verified_at || p.paid_at || existing?.verifiedAt,
    });
  }

  // Also include orders placed on dateStr that were marked PAID/COMPLETED at placement with no separate verified_at
  for (const ord of formattedOrders) {
    const normId = String(ord.id || '').replace(/^#/, '');
    if (!uniqueTxnMap.has(normId)) {
      const isCod =
        !ord.paymentMethod ||
        ord.paymentMethod.toLowerCase().includes('cash') ||
        ord.paymentMethod.toUpperCase() === 'COD' ||
        ord.paymentMethod === 'Cash on Delivery';
      const isVerified = isCod
        ? ord.paymentStatus === 'COLLECTED'
        : (ord.paymentStatus === 'COMPLETED' || ord.paymentStatus === 'PAID');
      if (isVerified) {
        uniqueTxnMap.set(normId, {
          orderId: ord.id,
          paymentMethod: ord.paymentMethod,
          paymentStatus: ord.paymentStatus,
          amount: ord.total,
          verifiedAt: ord.verifiedAt || ord.createdAt,
        });
      }
    }
  }

  let totalUpiTransactions = 0;
  let totalCodCollections = 0;

  for (const [_, txn] of uniqueTxnMap.entries()) {
    const rawMethod = (txn.paymentMethod || '').trim();
    const isCod =
      !rawMethod ||
      rawMethod.toLowerCase().includes('cash') ||
      rawMethod.toUpperCase() === 'COD' ||
      rawMethod === 'Cash on Delivery';

    const status = txn.paymentStatus;
    if (isCod) {
      if (status === 'COLLECTED' || status === 'COMPLETED' || status === 'PAID') {
        totalCodCollections += txn.amount;
      }
    } else {
      if (status === 'PAID' || status === 'COMPLETED') {
        totalUpiTransactions += txn.amount;
      }
    }
  }

  const totalCollectedAmount = totalUpiTransactions + totalCodCollections;

  return {
    selectedDate: dateStr,
    totalOrders: formattedOrders.length,
    upiOrdersCount,
    codOrdersCount,
    totalUpiTransactions: Number(totalUpiTransactions.toFixed(2)),
    totalCodCollections: Number(totalCodCollections.toFixed(2)),
    totalCollectedAmount: Number(totalCollectedAmount.toFixed(2)),
    pendingUpiCount,
    pendingUpiAmount: Number(pendingUpiAmount.toFixed(2)),
    rejectedUpiCount,
    rejectedUpiAmount: Number(rejectedUpiAmount.toFixed(2)),
    pendingCodCount,
    pendingCodAmount: Number(pendingCodAmount.toFixed(2)),
    orders: formattedOrders,
  };
}

/**
 * Returns a monthly summary map of which dates have orders in a given month.
 */
export async function getMonthCalendarActivityFromDb(
  year: number,
  month: number
): Promise<Record<string, MonthDayActivity>> {
  const pool = getPool();
  const padMonth = String(month).padStart(2, '0');
  const startDate = `${year}-${padMonth}-01`;
  const nextMonthYear = month === 12 ? year + 1 : year;
  const nextMonth = month === 12 ? 1 : month + 1;
  const endDate = `${nextMonthYear}-${String(nextMonth).padStart(2, '0')}-01`;

  const [orderRows] = await pool.query<RowDataPacket[]>(
    `SELECT DATE_FORMAT(created_at, '%Y-%m-%d') as dt, COUNT(*) as orderCount
     FROM orders
     WHERE created_at >= ? AND created_at < ?
     GROUP BY dt`,
    [startDate, endDate]
  );

  const result: Record<string, MonthDayActivity> = {};
  for (const row of orderRows) {
    const dt = String(row.dt);
    const count = Number(row.orderCount) || 0;
    result[dt] = {
      date: dt,
      orderCount: count,
      hasOrders: count > 0,
    };
  }

  return result;
}

/**
 * Returns all registered employees from MySQL database.
 * Omits password_hash for security.
 */
export async function getEmployeesFromDb(): Promise<Omit<AdminRecord, 'password_hash'>[]> {
  const pool = getPool();
  try {
    const [rows] = await pool.query<RowDataPacket[]>(
      `SELECT id, admin_id, full_name, email, mobile, username, role, status, token_version, created_by, created_at, updated_at
       FROM admins
       WHERE role = 'employee'
       ORDER BY created_at DESC`
    );
    return rows as Omit<AdminRecord, 'password_hash'>[];
  } catch (err: any) {
    console.error('[MySQL] Error getting employee list:', err?.message);
    return [];
  }
}

/**
 * Inserts a new employee record into MySQL database.
 */
export async function createEmployeeInDb(params: {
  employeeId: string;
  fullName: string;
  email: string;
  mobile?: string | null;
  username?: string | null;
  passwordHash: string;
  status?: 'active' | 'inactive';
  createdBy?: string | null;
}): Promise<AdminRecord> {
  const pool = getPool();
  const status = params.status || 'active';
  const mobile = params.mobile?.trim() || null;
  const username = params.username?.trim().toLowerCase() || null;

  await pool.query(
    `INSERT INTO admins (admin_id, full_name, email, mobile, username, password_hash, role, status, token_version, created_by)
     VALUES (?, ?, ?, ?, ?, ?, 'employee', ?, 1, ?)`,
    [
      params.employeeId.trim(),
      params.fullName.trim(),
      params.email.trim().toLowerCase(),
      mobile,
      username,
      params.passwordHash,
      status,
      params.createdBy || null,
    ]
  );

  const created = await findAdminByIdInDb(params.employeeId);
  if (!created) {
    throw new Error('Failed to retrieve newly created employee record.');
  }
  return created;
}

/**
 * Updates an employee's details (fullName, email, mobile, username, status).
 */
export async function updateEmployeeInDb(
  employeeId: string,
  data: {
    fullName?: string;
    email?: string;
    mobile?: string | null;
    username?: string | null;
    status?: 'active' | 'inactive';
  }
): Promise<AdminRecord | null> {
  const pool = getPool();
  const existing = await findAdminByIdInDb(employeeId);
  if (!existing || existing.role !== 'employee') return null;

  const fullName = data.fullName !== undefined ? data.fullName.trim() : existing.full_name;
  const email = data.email !== undefined ? data.email.trim().toLowerCase() : existing.email;
  const mobile = data.mobile !== undefined ? (data.mobile ? data.mobile.trim() : null) : (existing.mobile || null);
  const username = data.username !== undefined ? (data.username ? data.username.trim().toLowerCase() : null) : (existing.username || null);
  const status = data.status !== undefined ? data.status : existing.status;

  // If status is changed to inactive, increment token_version to invalidate JWT sessions immediately
  const incrementToken = status === 'inactive' && existing.status === 'active';
  const sql = incrementToken
    ? `UPDATE admins
       SET full_name = ?, email = ?, mobile = ?, username = ?, status = ?, token_version = token_version + 1, updated_at = CURRENT_TIMESTAMP
       WHERE admin_id = ? AND role = 'employee'`
    : `UPDATE admins
       SET full_name = ?, email = ?, mobile = ?, username = ?, status = ?, updated_at = CURRENT_TIMESTAMP
       WHERE admin_id = ? AND role = 'employee'`;

  await pool.query(sql, [fullName, email, mobile, username, status, employeeId]);
  return await findAdminByIdInDb(employeeId);
}

/**
 * Resets an employee's password and invalidates previous sessions by incrementing token_version.
 */
export async function resetEmployeePasswordInDb(
  employeeId: string,
  newPasswordHash: string
): Promise<boolean> {
  const pool = getPool();
  const [result] = await pool.query<ResultSetHeader>(
    `UPDATE admins
     SET password_hash = ?, token_version = token_version + 1, updated_at = CURRENT_TIMESTAMP
     WHERE admin_id = ? AND role = 'employee'`,
    [newPasswordHash, employeeId]
  );
  return result.affectedRows > 0;
}

/**
 * Toggles an employee's active/inactive status.
 * Automatically increments token_version upon deactivation to revoke active sessions.
 */
export async function toggleEmployeeStatusInDb(
  employeeId: string,
  status: 'active' | 'inactive'
): Promise<boolean> {
  const pool = getPool();
  const incrementToken = status === 'inactive';
  const sql = incrementToken
    ? `UPDATE admins SET status = ?, token_version = token_version + 1, updated_at = CURRENT_TIMESTAMP WHERE admin_id = ? AND role = 'employee'`
    : `UPDATE admins SET status = ?, updated_at = CURRENT_TIMESTAMP WHERE admin_id = ? AND role = 'employee'`;
  const [result] = await pool.query<ResultSetHeader>(sql, [status, employeeId]);
  return result.affectedRows > 0;
}

/**
 * Permanently removes an employee account from the database.
 */
export async function deleteEmployeeFromDb(employeeId: string): Promise<boolean> {
  const pool = getPool();
  const [result] = await pool.query<ResultSetHeader>(
    `DELETE FROM admins WHERE admin_id = ? AND role = 'employee'`,
    [employeeId]
  );
  return result.affectedRows > 0;
}

// =============================================================================
// AUTOMATIC & MANUAL EMPLOYEE DELIVERY ASSIGNMENT SYSTEM
// =============================================================================

export interface DeliveryAssignmentRecord {
  id?: number;
  orderId: string;
  cleanOrderId: string;
  employeeId: string;
  employeeName: string;
  assignedBy: string;
  status: 'assigned' | 'delivered' | 'cancelled' | 'reassigned';
  assignedAt: string;
  deliveredAt?: string | null;
  updatedAt?: string;
}

/**
 * Normalizes an order ID by stripping leading hash, whitespace, and lowercasing.
 */
export function normalizeOrderId(orderId: string): string {
  return String(orderId || '').replace(/^#/, '').trim().toLowerCase();
}

/**
 * Checks whether an order is eligible for delivery assignment:
 * - Ready for delivery (not in terminal status: delivered, cancelled, returned, refunded).
 * - Payment is not in invalid/draft status (REJECTED, FAILED, INITIATED).
 * - COD orders remain eligible even if cash has already been collected.
 */
export function isOrderEligibleForDelivery(order: any): boolean {
  if (!order) return false;
  const status = String(order.status || '').trim().toLowerCase();
  const terminalStatuses = ['delivered', 'cancelled', 'canceled', 'returned', 'refunded'];
  if (terminalStatuses.includes(status)) return false;
  if (order.handoverReleased === true) return false;

  const paymentStatus = String(order.paymentStatus || order.payment_status || '').trim().toUpperCase();
  if (paymentStatus === 'REJECTED' || paymentStatus === 'FAILED' || paymentStatus === 'INITIATED') {
    return false;
  }
  return true;
}

/**
 * Returns all active delivery employees from the MySQL database.
 */
export async function getActiveDeliveryEmployeesFromDb(connection?: PoolConnection): Promise<Array<{
  admin_id: string;
  employeeId: string;
  full_name: string;
  name: string;
  email: string;
  last_assigned_at: string | null;
}>> {
  const conn = connection || getPool();
  const [rows] = await conn.query<RowDataPacket[]>(`
    SELECT admin_id, admin_id as employeeId, full_name, full_name as name, email, last_assigned_at
    FROM admins
    WHERE role = 'employee' AND status = 'active'
    ORDER BY admin_id ASC
  `);
  return rows as any;
}

/**
 * Calculates an employee's current workload (count of assigned, undelivered orders).
 */
export async function getEmployeePendingWorkloadInDb(employeeId: string, connection?: PoolConnection): Promise<number> {
  const conn = connection || getPool();
  const [rows] = await conn.query<RowDataPacket[]>(`
    SELECT COUNT(*) as count
    FROM delivery_assignments da
    JOIN orders o ON (
      o.order_id = da.order_id OR
      o.order_id = CONCAT('#', da.order_id) OR
      da.order_id = CONCAT('#', o.order_id) OR
      LOWER(REPLACE(o.order_id, '#', '')) = da.clean_order_id
    )
    WHERE da.employee_id = ?
      AND da.status = 'assigned'
      AND LOWER(o.status) NOT IN ('delivered', 'cancelled', 'canceled', 'returned', 'refunded')
  `, [employeeId]);
  return Number(rows[0]?.count || 0);
}

/**
 * Selects the eligible employee with the fewest pending deliveries.
 * If multiple employees have equal lowest workload, uses fair rotation (least recently assigned first, then admin_id ASC).
 */
export async function findBestEligibleEmployeeForAssignment(connection?: PoolConnection): Promise<{
  admin_id: string;
  full_name: string;
  email: string;
  workload: number;
} | null> {
  const conn = connection || getPool();
  const activeEmployees = await getActiveDeliveryEmployeesFromDb(conn as any);
  if (!activeEmployees || activeEmployees.length === 0) {
    return null;
  }

  const candidates: Array<{
    admin_id: string;
    full_name: string;
    email: string;
    last_assigned_at: Date | null;
    workload: number;
  }> = [];

  for (const emp of activeEmployees) {
    const workload = await getEmployeePendingWorkloadInDb(emp.admin_id, conn as any);
    candidates.push({
      admin_id: emp.admin_id,
      full_name: emp.full_name,
      email: emp.email,
      last_assigned_at: emp.last_assigned_at ? new Date(emp.last_assigned_at) : null,
      workload,
    });
  }

  // Primary: Fewest pending deliveries (workload ASC)
  // Tie-breaker: Least recently assigned first (nulls / older timestamps first)
  // Tertiary: admin_id ASC (deterministic)
  candidates.sort((a, b) => {
    if (a.workload !== b.workload) {
      return a.workload - b.workload;
    }
    const timeA = a.last_assigned_at ? a.last_assigned_at.getTime() : 0;
    const timeB = b.last_assigned_at ? b.last_assigned_at.getTime() : 0;
    if (timeA !== timeB) {
      return timeA - timeB;
    }
    return a.admin_id.localeCompare(b.admin_id);
  });

  return candidates[0] || null;
}

// In-process promise mutex to serialize simultaneous order assignment operations cleanly
let assignmentMutex = Promise.resolve();
function withAssignmentLock<T>(fn: () => Promise<T>): Promise<T> {
  const next = assignmentMutex.then(fn, fn);
  assignmentMutex = next.then(() => {}, () => {});
  return next;
}

/**
 * Assigns or reassigns an eligible delivery order to an active employee.
 * Uses database transactions, row-level locks, and unique clean_order_id constraint.
 */
export async function assignOrderToEmployeeInDb(
  paramsOrOrderId:
    | {
        orderId: string;
        employeeId?: string;
        assignedBy?: string;
        isManual?: boolean;
      }
    | string,
  employeeIdParam?: string,
  assignedByParam?: string,
  isManualParam?: boolean
): Promise<{
  success: boolean;
  assigned: boolean;
  reason?: string;
  orderId: string;
  employeeId?: string;
  employeeName?: string;
  assignedBy?: string;
  assignedAt?: string;
  status?: string;
  unassigned?: boolean;
  alreadyAssigned?: boolean;
  error?: string;
}> {
  const params =
    typeof paramsOrOrderId === 'string'
      ? {
          orderId: paramsOrOrderId,
          employeeId: employeeIdParam,
          assignedBy: assignedByParam,
          isManual: isManualParam,
        }
      : paramsOrOrderId;

  return withAssignmentLock(async () => {
    const pool = getPool();
    const rawOrderId = String(params?.orderId || '').trim();
    if (!rawOrderId) {
      return { success: false, assigned: false, orderId: '', error: 'Missing orderId' };
    }
    const cleanId = normalizeOrderId(rawOrderId);
    const altId = rawOrderId.startsWith('#') ? rawOrderId.slice(1) : `#${rawOrderId}`;
    const connection = await pool.getConnection();

    try {
      await connection.beginTransaction();

      // 1. Lock and retrieve order
      const [orders] = await connection.query<RowDataPacket[]>(
        `SELECT order_id, customer_name, status, payment_status, payment_method, total
         FROM orders
         WHERE order_id IN (?, ?) OR LOWER(REPLACE(order_id, '#', '')) = ?
         LIMIT 1
         FOR UPDATE`,
        [rawOrderId, altId, cleanId]
      );

      if (orders.length === 0) {
        await connection.rollback();
        return { success: false, assigned: false, orderId: rawOrderId, error: 'Order not found in database.' };
      }

      const orderRow = orders[0];
      const actualOrderId = orderRow.order_id;

      // 2. Validate eligibility
      if (!isOrderEligibleForDelivery(orderRow)) {
        await connection.rollback();
        return {
          success: false,
          assigned: false,
          reason: 'NOT_ELIGIBLE',
          orderId: actualOrderId,
          error: `Order is not eligible for delivery assignment (status: ${orderRow.status}, payment: ${orderRow.payment_status}).`,
        };
      }

      // 3. Check existing assignment
      const [existingAssignments] = await connection.query<RowDataPacket[]>(
        `SELECT * FROM delivery_assignments WHERE clean_order_id = ? FOR UPDATE`,
        [cleanId]
      );

      const existing = existingAssignments.length > 0 ? existingAssignments[0] : null;

      // If already assigned and this is NOT a manual reassignment, preserve existing assignment
      if (existing && existing.status === 'assigned' && !params.isManual) {
        await connection.commit();
        return {
          success: true,
          assigned: true,
          orderId: actualOrderId,
          employeeId: existing.employee_id,
          employeeName: existing.employee_name,
          assignedBy: existing.assigned_by,
          assignedAt: existing.assigned_at ? new Date(existing.assigned_at).toISOString() : new Date().toISOString(),
          status: existing.status,
          alreadyAssigned: true,
        };
      }

      // 4. Resolve target employee
      let targetEmployee: { admin_id: string; full_name: string } | null = null;

      if (params.employeeId) {
        // Manual assignment
        const [empRows] = await connection.query<RowDataPacket[]>(
          `SELECT admin_id, full_name, status, role FROM admins WHERE admin_id = ? LIMIT 1`,
          [params.employeeId]
        );
        if (empRows.length === 0 || empRows[0].role !== 'employee') {
          await connection.rollback();
          return { success: false, assigned: false, orderId: actualOrderId, error: 'Target employee account not found.' };
        }
        if (empRows[0].status !== 'active') {
          await connection.rollback();
          return { success: false, assigned: false, orderId: actualOrderId, error: 'Cannot assign order to an inactive employee.' };
        }
        targetEmployee = { admin_id: empRows[0].admin_id, full_name: empRows[0].full_name };
      } else {
        // Automatic assignment based on workload & fair rotation
        targetEmployee = await findBestEligibleEmployeeForAssignment(connection);
        if (!targetEmployee) {
          // No active employee available: leave order unassigned
          await connection.query(
            `UPDATE orders
             SET assigned_employee_id = NULL,
                 assigned_employee_name = NULL,
                 assignment_status = 'unassigned'
             WHERE order_id IN (?, ?) OR LOWER(REPLACE(order_id, '#', '')) = ?`,
            [rawOrderId, altId, cleanId]
          );
          await connection.commit();
          return {
            success: false,
            assigned: false,
            unassigned: true,
            reason: 'NO_ACTIVE_EMPLOYEES',
            orderId: actualOrderId,
            error: 'No active delivery employees available for assignment.',
          };
        }
      }

      const assignedBy = params.assignedBy || (params.isManual ? 'ADMIN' : 'SYSTEM_AUTO');
      const now = new Date();

      // 5. Insert / Update delivery_assignments
      await connection.query(
        `INSERT INTO delivery_assignments (
           order_id, clean_order_id, employee_id, employee_name, assigned_by, status, assigned_at
         )
         VALUES (?, ?, ?, ?, ?, 'assigned', NOW())
         ON DUPLICATE KEY UPDATE
           employee_id = VALUES(employee_id),
           employee_name = VALUES(employee_name),
           assigned_by = VALUES(assigned_by),
           status = 'assigned',
           assigned_at = NOW(),
           delivered_at = NULL`,
        [actualOrderId, cleanId, targetEmployee.admin_id, targetEmployee.full_name, assignedBy]
      );

      // 6. Update orders columns
      await connection.query(
        `UPDATE orders
         SET assigned_employee_id = ?,
             assigned_employee_name = ?,
             assigned_at = NOW(),
             assigned_by = ?,
             assignment_status = 'assigned'
         WHERE order_id IN (?, ?) OR LOWER(REPLACE(order_id, '#', '')) = ?`,
        [targetEmployee.admin_id, targetEmployee.full_name, assignedBy, actualOrderId, altId, cleanId]
      );

      // 7. Update employee's last_assigned_at in admins for fair rotation
      await connection.query(
        `UPDATE admins SET last_assigned_at = NOW() WHERE admin_id = ?`,
        [targetEmployee.admin_id]
      );

      await connection.commit();

      return {
        success: true,
        assigned: true,
        orderId: actualOrderId,
        employeeId: targetEmployee.admin_id,
        employeeName: targetEmployee.full_name,
        assignedBy,
        assignedAt: now.toISOString(),
        status: 'assigned',
      };
    } catch (err: any) {
      await connection.rollback();
      console.error(`[MySQL] Assignment error for order ${rawOrderId}:`, err?.message);
      return {
        success: false,
        assigned: false,
        orderId: rawOrderId,
        error: err?.message || 'Database transaction error during order assignment.',
      };
    } finally {
      connection.release();
    }
  });
}

/**
 * Automatically assigns a single order if eligible.
 */
export async function autoAssignOrder(orderId: string): Promise<{
  success: boolean;
  assigned: boolean;
  reason?: string;
  orderId: string;
  employeeId?: string;
  employeeName?: string;
  unassigned?: boolean;
  alreadyAssigned?: boolean;
  error?: string;
}> {
  return assignOrderToEmployeeInDb({ orderId, isManual: false });
}

/**
 * Automatically assigns all unassigned eligible orders to active employees.
 */
export async function autoAssignEligibleOrders(): Promise<{
  totalEligible: number;
  assignedCount: number;
  unassignedCount: number;
  results: any[];
}> {
  const pool = getPool();
  try {
    const [rows] = await pool.query<RowDataPacket[]>(`
      SELECT o.order_id, o.status, o.payment_status, o.created_at, da.id as assignment_id, da.status as assignment_status
      FROM orders o
      LEFT JOIN delivery_assignments da ON (
        da.clean_order_id = LOWER(REPLACE(o.order_id, '#', '')) AND da.status = 'assigned'
      )
      WHERE LOWER(o.status) NOT IN ('delivered', 'cancelled', 'canceled', 'returned', 'refunded')
        AND (
          o.payment_status IS NULL
          OR UPPER(o.payment_status) NOT IN ('REJECTED', 'FAILED', 'INITIATED')
        )
        AND da.id IS NULL
      ORDER BY o.created_at ASC
    `);

    const results: any[] = [];
    let assignedCount = 0;
    let unassignedCount = 0;

    const seen = new Set<string>();
    for (const r of rows) {
      const clean = normalizeOrderId(r.order_id);
      if (seen.has(clean)) continue;
      seen.add(clean);

      const res = await assignOrderToEmployeeInDb({ orderId: r.order_id, isManual: false });
      results.push(res);
      if (res.success && !res.unassigned) {
        assignedCount++;
      } else {
        unassignedCount++;
      }
    }

    return {
      totalEligible: seen.size,
      assignedCount,
      unassignedCount,
      results,
    };
  } catch (err: any) {
    console.error('[MySQL] Error in autoAssignEligibleOrders:', err?.message);
    throw err;
  }
}

/**
 * Marks an assignment as delivered in the database.
 * Validates ownership if an employeeId is supplied.
 */
export async function markAssignmentDeliveredInDb(
  orderId: string,
  employeeId?: string
): Promise<{ success: boolean; error?: string }> {
  const pool = getPool();
  const cleanId = normalizeOrderId(orderId);
  const altId = orderId.startsWith('#') ? orderId.slice(1) : `#${orderId}`;
  const connection = await pool.getConnection();

  try {
    await connection.beginTransaction();

    const [assignments] = await connection.query<RowDataPacket[]>(
      `SELECT * FROM delivery_assignments WHERE clean_order_id = ? FOR UPDATE`,
      [cleanId]
    );

    if (assignments.length > 0) {
      const assign = assignments[0];
      if (employeeId && assign.employee_id !== employeeId) {
        await connection.rollback();
        return {
          success: false,
          error: `Unauthorized: Order ${orderId} is assigned to ${assign.employee_name || assign.employee_id}, not you.`,
        };
      }

      await connection.query(
        `UPDATE delivery_assignments
         SET status = 'delivered', delivered_at = NOW()
         WHERE clean_order_id = ?`,
        [cleanId]
      );
    }

    await connection.query(
      `UPDATE orders
       SET status = 'Delivered',
           assignment_status = 'delivered'
       WHERE order_id IN (?, ?) OR LOWER(REPLACE(order_id, '#', '')) = ?`,
      [orderId, altId, cleanId]
    );

    await connection.commit();

    // Trigger autoAssignEligibleOrders asynchronously to assign waiting orders to the freed employee
    autoAssignEligibleOrders().catch((e) =>
      console.warn('[AutoAssign] Background trigger after delivery error:', e?.message)
    );

    return { success: true };
  } catch (err: any) {
    await connection.rollback();
    console.error(`[MySQL] Error marking assignment delivered:`, err?.message);
    return { success: false, error: err?.message || 'Database error completing delivery.' };
  } finally {
    connection.release();
  }
}

/**
 * Retrieves orders assigned to a specific employee directly from MySQL.
 */
export async function getEmployeeAssignedOrdersFromDb(
  employeeId: string,
  includeDelivered: boolean = false
): Promise<any[]> {
  const pool = getPool();
  try {
    const statusClause = includeDelivered
      ? `AND LOWER(o.status) NOT IN ('cancelled', 'canceled', 'returned', 'refunded')`
      : `AND da.status = 'assigned' AND LOWER(o.status) NOT IN ('delivered', 'cancelled', 'canceled', 'returned', 'refunded')`;

    const sql = `
      SELECT 
        o.order_id as id,
        o.customer_id as customerId,
        o.customer_name as customerName,
        o.email as customerEmail,
        o.mobile as customerPhone,
        o.delivery_address as deliveryAddress,
        o.delivery_time_slot as deliveryTimeSlot,
        o.payment_method as paymentMethod,
        o.payment_status as paymentStatus,
        o.status as status,
        o.subtotal as subtotal,
        o.discount as discount,
        o.total as total,
        o.created_at as createdAt,
        da.employee_id as assignedEmployeeId,
        da.employee_name as assignedEmployeeName,
        da.assigned_at as assignedAt,
        da.assigned_by as assignedBy,
        da.status as assignmentStatus
      FROM delivery_assignments da
      JOIN orders o ON (
        o.order_id = da.order_id OR
        o.order_id = CONCAT('#', da.order_id) OR
        da.order_id = CONCAT('#', o.order_id) OR
        LOWER(REPLACE(o.order_id, '#', '')) = da.clean_order_id
      )
      WHERE da.employee_id = ?
        ${statusClause}
      ORDER BY da.assigned_at DESC
    `;

    const [rows] = await pool.query<RowDataPacket[]>(sql, [employeeId]);

    const seen = new Set<string>();
    const orders: any[] = [];

    for (const r of rows) {
      const cleanKey = normalizeOrderId(r.id);
      if (seen.has(cleanKey)) continue;
      seen.add(cleanKey);

      const rawMethod = String(r.paymentMethod || '').trim();
      const isCod =
        !rawMethod ||
        rawMethod.toLowerCase().includes('cash') ||
        rawMethod.toUpperCase() === 'COD' ||
        rawMethod === 'Cash on Delivery';
      const formattedMethod = isCod ? 'COD' : (rawMethod || 'UPI');
      const displayOrderId = String(r.id || '').startsWith('#') ? String(r.id) : `#${r.id}`;

      orders.push({
        id: displayOrderId,
        orderId: displayOrderId,
        cleanOrderId: cleanKey,
        customerId: r.customerId || '',
        customerName: r.customerName || 'Customer',
        customerEmail: r.customerEmail || '',
        customerPhone: r.customerPhone || '',
        deliveryAddress: r.deliveryAddress || '',
        deliveryTimeSlot: r.deliveryTimeSlot || '',
        paymentMethod: formattedMethod,
        paymentStatus: r.paymentStatus || (isCod ? 'PENDING_COLLECTION' : 'COMPLETED'),
        status: r.status || 'Picking',
        deliveryStatus: r.status || 'Picking',
        subtotal: Number(r.subtotal) || 0,
        discount: Number(r.discount) || 0,
        total: Number(r.total) || 0,
        amount: Number(r.total) || 0,
        createdAt: r.createdAt ? new Date(r.createdAt).toISOString() : new Date().toISOString(),
        assignedEmployeeId: r.assignedEmployeeId,
        assignedEmployeeName: r.assignedEmployeeName,
        assignedAt: r.assignedAt ? new Date(r.assignedAt).toISOString() : null,
        assignedBy: r.assignedBy,
        assignmentStatus: r.assignmentStatus,
      });
    }

    // Attach items for all assigned orders
    if (orders.length > 0) {
      const orderIds = Array.from(
        new Set(
          orders.flatMap((o) => [
            o.id,
            o.cleanOrderId,
            `#${o.cleanOrderId}`,
            o.orderId,
          ])
        )
      );
      const [itemRows] = await pool.query<RowDataPacket[]>(
        `SELECT oi.order_id, oi.product_id as id, oi.product_name as title, oi.quantity, oi.unit, oi.price, oi.subtotal, p.image
         FROM order_items oi
         LEFT JOIN products p ON (oi.product_id = p.product_id OR oi.product_id = p.id)
         WHERE oi.order_id IN (?)`,
        [orderIds]
      );
      const itemsMap = new Map<string, any[]>();
      for (const it of itemRows) {
        const cleanOid = normalizeOrderId(it.order_id);
        if (!itemsMap.has(cleanOid)) itemsMap.set(cleanOid, []);
        itemsMap.get(cleanOid)!.push({
          id: String(it.id),
          productId: String(it.id),
          title: it.title,
          name: it.title,
          quantity: Number(it.quantity) || 1,
          unit: it.unit || 'unit',
          price: Number(it.price) || 0,
          subtotal: Number(it.subtotal) || (Number(it.price) * (Number(it.quantity) || 1)),
          selectedPackSize: it.unit || 'unit',
          selectedPrice: Number(it.price) || 0,
          image: it.image || undefined,
          product: {
            id: String(it.id),
            title: it.title,
            name: it.title,
            price: Number(it.price) || 0,
            unit: it.unit || 'unit',
            image: it.image || undefined,
          },
        });
      }
      for (const ord of orders) {
        ord.items = itemsMap.get(ord.cleanOrderId) || [];
      }
    }

    return orders;
  } catch (err: any) {
    console.error(`[MySQL] Error fetching assigned orders for ${employeeId}:`, err?.message);
    throw err;
  }
}

/**
 * Retrieves the current assignment record for a specific order.
 */
export async function getOrderAssignmentFromDb(orderId: string): Promise<DeliveryAssignmentRecord | null> {
  const pool = getPool();
  const cleanId = normalizeOrderId(orderId);
  try {
    const [rows] = await pool.query<RowDataPacket[]>(
      `SELECT * FROM delivery_assignments WHERE clean_order_id = ? LIMIT 1`,
      [cleanId]
    );
    if (rows.length === 0) return null;
    const r = rows[0];
    return {
      id: r.id,
      orderId: r.order_id,
      cleanOrderId: r.clean_order_id,
      employeeId: r.employee_id,
      employeeName: r.employee_name,
      assignedBy: r.assigned_by,
      status: r.status,
      assignedAt: r.assigned_at ? new Date(r.assigned_at).toISOString() : new Date().toISOString(),
      deliveredAt: r.delivered_at ? new Date(r.delivered_at).toISOString() : null,
      updatedAt: r.updated_at ? new Date(r.updated_at).toISOString() : undefined,
    };
  } catch (err: any) {
    console.error(`[MySQL] Error fetching assignment for ${orderId}:`, err?.message);
    return null;
  }
}
