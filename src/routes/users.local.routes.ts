import { Router } from 'express';
import bcrypt from 'bcryptjs';
import { authenticate } from '../middleware/auth';
import { asyncHandler, Errors } from '../middleware/errorHandler';
import { User } from '../models/User';
import { Provider } from '../models';

const router = Router();
router.use(authenticate);
router.get('/', asyncHandler(async (_req, res) => res.json({ success: true, data: await User.find().select('-passwordHash').lean() })));
router.get('/me/details', asyncHandler(async (req, res) => {
  const user = await User.findById(req.user!.id).select('-passwordHash').lean();
  if (!user) throw Errors.NotFound('User not found');
  res.json({ success: true, data: user });
}));
router.get('/:id', asyncHandler(async (req, res) => {
  const user = await User.findById(req.params.id).select('-passwordHash').lean();
  if (!user) throw Errors.NotFound('User not found');
  res.json({ success: true, data: user });
}));
router.post('/', asyncHandler(async (req, res) => {
  const email = req.body.email;
  const fullName = req.body.fullName || [req.body.firstName, req.body.lastName].filter(Boolean).join(' ').trim();
  const password = req.body.password;
  const role = ['owner', 'staff'].includes(req.body.role) ? req.body.role : 'staff';

  if (!email || !fullName || !password) throw Errors.BadRequest('email, fullName and password are required');
  if (String(password).length < 8) throw Errors.BadRequest('Password must be at least 8 characters');

  const user = await User.create({
    ...req.body,
    fullName,
    clinicId: req.user!.clinicId,
    passwordHash: await bcrypt.hash(String(password), 12),
    role,
    status: 'active',
    isActive: true,
  });

  if (req.user?.clinicId) {
    await Provider.findOneAndUpdate(
      { clinicId: req.user.clinicId, displayName: fullName },
      { $setOnInsert: { clinicId: req.user.clinicId, displayName: fullName, status: 'active', userId: user._id } },
      { upsert: true }
    );
  }

  const data: any = user.toObject();
  delete data.passwordHash;
  data.id = user._id.toString();
  res.status(201).json({ success: true, data });
}));
router.put('/:id', asyncHandler(async (req, res) => {
  const updates = { ...req.body }; delete updates.clinicId; delete updates.password; delete updates.passwordHash;
  const user = await User.findByIdAndUpdate(req.params.id, { $set: updates }, { new: true, runValidators: true }).select('-passwordHash').lean();
  if (!user) throw Errors.NotFound('User not found');
  res.json({ success: true, data: user });
}));
router.delete('/:id', asyncHandler(async (req, res) => {
  if (req.params.id === req.user!.id) throw Errors.BadRequest('You cannot deactivate your own account');
  const user = await User.findByIdAndUpdate(req.params.id, { $set: { isActive: false } }, { new: true }).select('-passwordHash').lean();
  if (!user) throw Errors.NotFound('User not found');
  res.json({ success: true, data: user });
}));
export default router;
