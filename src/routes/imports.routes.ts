import { Router, Request, Response } from 'express';
import { Readable } from 'node:stream';
import { asyncHandler, Errors } from '../middleware/errorHandler';
import { csvTemplate, importTypes, ImportType } from '../services/csvImport/definitions';
import { importCsv } from '../services/csvImport/importService';

const router = Router();

for (const type of importTypes) {
  router.get(`/${type}/template`, (_req: Request, res: Response) => {
    res.type('text/csv').attachment(`${type}-template.csv`).send(csvTemplate(type));
  });
  router.post(`/${type}`, asyncHandler(async (req: Request, res: Response) => {
    if (!req.is('text/csv') && !req.is('application/csv')) throw Errors.BadRequest('Content-Type must be text/csv');
    if (!req.user?.clinicId) throw Errors.Unauthorized('Clinic context is required');
    const summary = await importCsv(type as ImportType, req.user.clinicId, req as unknown as Readable);
    res.status(200).json({ success: true, data: summary });
  }));
}

export default router;

