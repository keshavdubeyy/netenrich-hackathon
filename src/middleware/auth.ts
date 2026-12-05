import type { NextFunction, Request, Response } from 'express';
import type { Pool } from 'pg';
import { verifyApiKey, type AuthenticatedTenant } from '../services/apiKeys';

declare module 'express-serve-static-core' {
  interface Request {
    tenant?: AuthenticatedTenant;
  }
}

/**
 * Resolves the tenant from `Authorization: Bearer <api key>`. The tenant is always
 * derived from the key, never from the request body, so a customer cannot write
 * into another tenant's data. Not mounted on any route yet (ingestion is Phase 2).
 */
export function requireApiKey(pool: Pool, pepper: string) {
  return async (req: Request, res: Response, next: NextFunction) => {
    const header = req.get('authorization') ?? '';
    const [scheme, token] = header.split(' ');
    if (scheme !== 'Bearer' || !token) {
      res.status(401).json({ error: 'missing_api_key' });
      return;
    }
    try {
      const tenant = await verifyApiKey(pool, token, pepper);
      if (!tenant) {
        res.status(401).json({ error: 'invalid_api_key' });
        return;
      }
      req.tenant = tenant;
      next();
    } catch (err) {
      next(err);
    }
  };
}
