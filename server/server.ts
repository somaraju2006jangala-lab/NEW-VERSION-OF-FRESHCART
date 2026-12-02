import dotenv from 'dotenv';
import path from 'path';
import http from 'http';
import os from 'os';
import express, { Request, Response } from 'express';

// Load .env and .env.local from project root
dotenv.config({ path: path.resolve(process.cwd(), '.env') });
dotenv.config({ path: path.resolve(process.cwd(), '.env.local') });

import { apiApp } from './apiRouter.ts';
import { connectMySql, isMySqlConnected, getProductsCountFromDb } from './db.ts';

function detectLanIp(): string {
  const interfaces = os.networkInterfaces();
  for (const name of Object.keys(interfaces)) {
    for (const iface of interfaces[name] || []) {
      if (iface.family === 'IPv4' && !iface.internal) {
        return iface.address;
      }
    }
  }
  return '10.240.114.237';
}

const app = express();

// Disable x-powered-by header
app.disable('x-powered-by');

// Global CORS & Preflight handling for Android, iOS, Expo Go, Mobile Web & curl
app.use((req, res, next) => {
  const origin = req.headers.origin;
  if (origin && origin !== 'null') {
    res.setHeader('Access-Control-Allow-Origin', origin);
    res.setHeader('Vary', 'Origin');
    res.setHeader('Access-Control-Allow-Credentials', 'true');
  } else {
    res.setHeader('Access-Control-Allow-Origin', '*');
  }
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, PUT, DELETE, OPTIONS, HEAD, PATCH');
  res.setHeader(
    'Access-Control-Allow-Headers',
    'Origin, X-Requested-With, Content-Type, Authorization, Accept, Cache-Control, Pragma, x-customer-id, x-admin-role, x-admin-token, x-staff-token, x-auth-token, x-client-platform, x-client, x-vercel-matched-path'
  );
  if (req.headers['access-control-request-private-network'] === 'true' || req.method === 'OPTIONS') {
    res.setHeader('Access-Control-Allow-Private-Network', 'true');
  }
  res.setHeader('Access-Control-Max-Age', '86400');
  if (req.method === 'OPTIONS') {
    res.statusCode = 204;
    res.end();
    return;
  }
  next();
});

// Request Logging for diagnostic debugging
app.use((req, res, next) => {
  const start = Date.now();
  const remoteIp = req.headers['x-forwarded-for'] || req.socket.remoteAddress;
  res.on('finish', () => {
    if (req.method !== 'OPTIONS') {
      console.log(`[API ${req.method}] ${req.originalUrl || req.url} -> ${res.statusCode} (${Date.now() - start}ms) [${remoteIp}]`);
    }
  });
  next();
});

// Root & Health Check Endpoints
app.get(['/', '/health', '/api/health'], async (_req: Request, res: Response) => {
  if (!isMySqlConnected()) {
    await connectMySql().catch(() => false);
  }
  let productCount = 0;
  try {
    if (isMySqlConnected()) {
      productCount = await getProductsCountFromDb();
    }
  } catch {
    // ignore
  }

  const currentLanIp = detectLanIp();

  res.json({
    status: 'ok',
    service: 'FreshCart Backend API',
    version: '1.0.0',
    time: new Date().toISOString(),
    database: isMySqlConnected() ? 'connected' : 'disconnected',
    productCount,
    lanIp: currentLanIp,
    port: PORT,
  });
});

// Mount the comprehensive FreshCart API Router
app.use(apiApp);

// 404 handler for undefined API routes
app.use('/api', (req: Request, res: Response) => {
  res.status(404).json({
    success: false,
    error: `API route not found: ${req.method} ${req.originalUrl || req.url}`,
  });
});

const PORT = Number(process.env.PORT) || 3000;
const HOST = process.env.HOST || '0.0.0.0';

async function startServer() {
  console.log('🔄 Initializing TiDB Cloud MySQL connection pool...');
  try {
    await connectMySql();
    console.log('✓ MySQL Database pool connected successfully.');
  } catch (err: any) {
    console.warn('⚠️ Initial MySQL connection warning (will retry on incoming requests):', err?.message || err);
  }

  const server = http.createServer(app);

  server.listen(PORT, HOST, () => {
    const currentLanIp = detectLanIp();
    console.log('====================================================================');
    console.log('🚀 FreshCart Backend API Server running successfully');
    console.log(`📍 Listening on: ${HOST}:${PORT} (LAN network accessible)`);
    console.log(`🌐 Local LAN Access: http://${currentLanIp}:${PORT}`);
    console.log(`🔗 Health Check: http://localhost:${PORT}/api/health`);
    console.log('====================================================================');
  });

  server.on('error', (err: any) => {
    console.error('❌ Server startup error:', err);
    process.exit(1);
  });
}

// Start if executed directly
if (import.meta.url === `file://${process.argv[1]}` || process.argv[1]?.endsWith('server.ts')) {
  startServer();
}

export default app;
export { startServer };

