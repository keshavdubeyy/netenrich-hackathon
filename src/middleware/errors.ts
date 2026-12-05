import type { NextFunction, Request, Response } from 'express';

export function notFound(_req: Request, res: Response) {
  res.status(404).json({ error: 'not_found' });
}

// Express recognises error handlers by their 4-argument signature.
export function errorHandler(err: unknown, _req: Request, res: Response, _next: NextFunction) {
  const status = typeof (err as { status?: unknown })?.status === 'number' ? (err as { status: number }).status : 500;
  if (status >= 500) {
    console.error(JSON.stringify({ level: 'error', msg: 'unhandled error', err: (err as Error)?.message }));
  }
  // Never return stack traces or internal messages to clients.
  res.status(status).json({ error: status >= 500 ? 'internal_error' : 'bad_request' });
}
