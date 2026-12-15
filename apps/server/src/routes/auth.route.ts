import express from 'express';
import rateLimit, { ipKeyGenerator } from 'express-rate-limit';
import { rateLimitBody } from '../utils/responseHandlers.js';
import authController from '../controllers/auth.controller.js';
import { validateBody } from '../middleware/validate.middleware.js';
import { requireAuth } from '../middleware/auth.middleware.js';
import {
  changePasswordBodySchema,
  registerBodySchema,
  loginBodySchema,
  deleteAccountBodySchema,
  registerDeviceBodySchema,
  updateProfileBodySchema,
} from '@projekt-manga/schemas';

const router = express.Router();

// Stops a script from hammering bcrypt or brute-forcing passwords through the
// password endpoints.
const authRateLimit = rateLimit({
  windowMs: 15 * 60 * 1000,
  limit: 20,
  standardHeaders: true,
  legacyHeaders: false,
  message: rateLimitBody('Too many attempts — please wait and try again.'),
});

// Secondary per-email limiter prevents distributed credential stuffing across multiple IPs.
const loginEmailRateLimit = rateLimit({
  windowMs: 15 * 60 * 1000,
  limit: 20,
  standardHeaders: true,
  legacyHeaders: false,
  keyGenerator: (req) => {
    const email = (req.validated as { email?: string } | undefined)?.email;
    return email ? `email:${email}` : `ip:${ipKeyGenerator(req.ip ?? '127.0.0.1')}`;
  },
  message: rateLimitBody('Too many attempts — please wait and try again.'),
});

router.post('/register', authRateLimit, validateBody(registerBodySchema), authController.register);
router.post(
  '/login',
  authRateLimit,
  validateBody(loginBodySchema),
  loginEmailRateLimit,
  authController.login,
);
router.post('/logout', authController.logout);
router.get('/me', authController.me);
router.patch(
  '/me',
  requireAuth,
  validateBody(updateProfileBodySchema),
  authController.updateProfile,
);
router.delete(
  '/me',
  requireAuth,
  authRateLimit,
  validateBody(deleteAccountBodySchema),
  authController.deleteAccount,
);
router.post(
  '/password',
  requireAuth,
  authRateLimit,
  validateBody(changePasswordBodySchema),
  authController.changePassword,
);
router.post(
  '/devices/register',
  requireAuth,
  validateBody(registerDeviceBodySchema),
  authController.registerDevice,
);
router.post('/sessions/revoke-others', requireAuth, authController.signOutOtherDevices);

export default router;
