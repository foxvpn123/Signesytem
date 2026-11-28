import express, { type Express } from 'express';
import { registerApiRoutes } from './routes.ts';

export function createApiApp(): Express {
  const app = express();
  app.set('trust proxy', true);

  // Security headers
  app.use((_req, res, next) => {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
    next();
  });

  registerApiRoutes(app);
  return app;
}
