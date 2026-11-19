import { Router, Request, Response } from 'express';
import { asyncHandler } from '../middleware/errorHandler';
import { logger } from '../utils/logger';
import axios from 'axios';
import { authenticate } from '../middleware/auth';
import { getKpiData } from '../services/analyticsService';
import { getDateRange } from '../utils/dateRange';

const router = Router();

const BASE44_APP_ID  = process.env.BASE44_APP_ID  || '69a7881ffc513255b74dd969';
const BASE44_API_URL = 'https://quirky-clinic-flow-pro.base44.app';

router.get('/context', authenticate, asyncHandler(async (req: Request, res: Response) => {
  const data = await getKpiData(req.user!.clinicId, getDateRange(req));
  res.json({ success: true, data });
}));

/**
 * @route   POST /api/base44/invoke
 * @desc    Proxy Base44 InvokeLLM calls to avoid CORS
 * @access  Public
 */
router.post(
  '/invoke',
  authenticate,
  asyncHandler(async (req: Request, res: Response) => {
    try {
      const { context: _untrustedContext, clinicId: _untrustedClinicId, ...safeBody } = req.body || {};
      const response = await axios.post(
        `${BASE44_API_URL}/api/apps/${BASE44_APP_ID}/integration-endpoints/Core/InvokeLLM`,
        safeBody,
        {
          headers: {
            'Content-Type': 'application/json',
            ...(req.headers.authorization ? { Authorization: req.headers.authorization } : {}),
          },
          timeout: 30000,
        }
      );
      res.json(response.data);
    } catch (err: any) {
      logger.error('Base44 proxy error:', err?.response?.data || err?.message);
      res.status(err?.response?.status || 500).json(
        err?.response?.data || { error: 'Base44 request failed' }
      );
    }
  })
);

export default router;
