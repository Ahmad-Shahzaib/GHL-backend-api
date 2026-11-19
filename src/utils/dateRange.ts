import { Request } from 'express';
import { Errors } from '../middleware/errorHandler';

export interface DateRange {
  start: Date;
  end: Date;
}

function parseDateInput(value: unknown): Date | null {
  if (value === undefined || value === null || value === '') return null;
  const str = String(value).trim();
  if (!str) return null;

  // Handle pure numeric timestamps (seconds or milliseconds)
  if (/^\d{10,14}$/.test(str)) {
    const num = Number(str);
    const d = new Date(str.length === 10 ? num * 1000 : num);
    return Number.isNaN(d.getTime()) ? null : d;
  }

  const d = new Date(str);
  return Number.isNaN(d.getTime()) ? null : d;
}

export function getDateRange(req: Request, defaultDays = 30): DateRange {
  const startRaw = req.query.startDate ?? req.query.start ?? req.query.from;
  const endRaw = req.query.endDate ?? req.query.end ?? req.query.to;

  let end: Date;
  if (endRaw !== undefined && endRaw !== null && endRaw !== '') {
    const parsed = parseDateInput(endRaw);
    if (!parsed) throw Errors.BadRequest('startDate and endDate must be valid ISO dates');
    end = parsed;
  } else {
    end = new Date();
  }

  let start: Date;
  if (startRaw !== undefined && startRaw !== null && startRaw !== '') {
    const parsed = parseDateInput(startRaw);
    if (!parsed) throw Errors.BadRequest('startDate and endDate must be valid ISO dates');
    start = parsed;
  } else {
    start = new Date(end.getTime() - defaultDays * 86400000);
  }

  if (Number.isNaN(start.getTime()) || Number.isNaN(end.getTime())) {
    throw Errors.BadRequest('startDate and endDate must be valid dates');
  }

  if (start > end) {
    throw Errors.BadRequest('startDate must be before or equal to endDate');
  }

  // Allow up to 10 years of data query
  if (end.getTime() - start.getTime() > 10 * 366 * 86400000) {
    throw Errors.BadRequest('Date range cannot exceed 10 years');
  }

  return { start, end };
}
