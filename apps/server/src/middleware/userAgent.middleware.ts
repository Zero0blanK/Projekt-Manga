import { NextFunction, Request, Response } from 'express';
import { setBrowserUserAgent } from '../utils/userAgent.js';

const SAFE_UA_PATTERN = /^[\x20-\x7e]{1,512}$/;

// Only capture printable ASCII browser-like User-Agents from authenticated or local callers
// so arbitrary remote bots cannot poison the server's global outbound User-Agent.
export default function captureUserAgent(req: Request, _res: Response, next: NextFunction) {
  const userAgent = req.headers['user-agent'];
  if (
    typeof userAgent === 'string' &&
    SAFE_UA_PATTERN.test(userAgent.trim()) &&
    (req.user || /^(127\.\d+\.\d+\.\d+|::1|::ffff:127\.\d+\.\d+\.\d+)$/.test(req.ip ?? ''))
  ) {
    setBrowserUserAgent(userAgent.trim());
  }

  next();
}
