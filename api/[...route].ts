import type { Request, Response } from 'express';
import { createApiApp } from '../server/app.ts';

const app = createApiApp();

export default function handler(req: Request, res: Response): Promise<void> {
  return new Promise<void>((resolve) => {
    const finish = () => {
      res.removeListener('finish', finish);
      res.removeListener('close', finish);
      resolve();
    };
    res.on('finish', finish);
    res.on('close', finish);
    app(req, res);
  });
}
