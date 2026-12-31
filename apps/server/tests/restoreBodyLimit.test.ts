import http from 'node:http';
import { describe, expect, it } from 'vitest';
import { RESTORE_UPLOAD_LIMIT_BYTES } from '@projekt-manga/schemas';
import app from '../src/app.js';

describe('restore upload body limit', () => {
  it('rejects a request one byte over the shared limit before restore handling', async () => {
    const server = http.createServer(app);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const address = server.address();
    if (!address || typeof address === 'string') {
      server.close();
      throw new Error('Could not bind test server');
    }

    try {
      const response = await new Promise<{ status: number; body: string }>((resolve, reject) => {
        let stopped = false;
        const req = http.request(
          {
            hostname: '127.0.0.1',
            port: address.port,
            path: '/api/restore/jobs',
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
              'Content-Length': String(RESTORE_UPLOAD_LIMIT_BYTES + 1),
              Connection: 'close',
            },
          },
          (res) => {
            stopped = true;
            const chunks: Buffer[] = [];
            res.on('data', (chunk: Buffer) => chunks.push(chunk));
            res.on('end', () => {
              req.destroy();
              resolve({
                status: res.statusCode ?? 0,
                body: Buffer.concat(chunks).toString('utf8'),
              });
            });
          },
        );
        req.on('error', (error: NodeJS.ErrnoException) => {
          stopped = true;
          // The server may close the socket right after answering 413 before the body finishes.
          if (error.code === 'ECONNRESET' || error.code === 'EPIPE') return;
          reject(error);
        });
        // Stream using a single reusable 1 MiB chunk so we never allocate >1 MiB for the 256 MiB limit.
        const chunk = Buffer.alloc(1024 * 1024, 0x20);
        let remaining = RESTORE_UPLOAD_LIMIT_BYTES + 1;
        const pump = () => {
          while (!stopped && remaining > 0) {
            const slice = remaining >= chunk.length ? chunk : chunk.subarray(0, remaining);
            remaining -= slice.length;
            if (!req.write(slice)) {
              req.once('drain', pump);
              return;
            }
          }
          if (!stopped) req.end();
        };
        pump();
      });

      expect(response.status).toBe(413);
      expect(response.body).not.toContain('SyntaxError');
    } finally {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  }, 30_000);
});
