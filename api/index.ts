import type { Express, Request, Response } from 'express';
import { createApiApp } from '../server/app.ts';
import { logServerError } from '../server/logger.ts';

let cachedApp: Express | null = null;

function getApiApp(): Express {
  if (!cachedApp) {
    cachedApp = createApiApp();
  }
  return cachedApp;
}

export default function handler(req: Request, res: Response): Promise<void> {
  return new Promise<void>((resolve) => {
    let settled = false;
    const finish = () => {
      if (settled) return;
      settled = true;
      res.removeListener('finish', finish);
      res.removeListener('close', finish);
      resolve();
    };
    res.on('finish', finish);
    res.on('close', finish);

    try {
      const app = getApiApp();
      app(req, res);
    } catch (err) {
      logServerError('VERCEL_HANDLER_INVOCATION_FAILED', err, {
        method: req.method,
        url: req.url,
      });
      if (!res.headersSent) {
        res.status(500).setHeader('Content-Type', 'application/json; charset=utf-8');
        res.end(
          JSON.stringify({
            error: 'Server initialization failed. Please check deployment configuration.',
            code: 'SERVER_INITIALIZATION_ERROR',
          })
        );
      }
      finish();
    }
  });
}
