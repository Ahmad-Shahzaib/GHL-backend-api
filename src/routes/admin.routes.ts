import { Router, Request, Response } from 'express';
import { authenticate, requireSuperAdmin } from '../middleware/auth';
import { asyncHandler, Errors } from '../middleware/errorHandler';
import { Clinic, Subscription, Payment, Appointment, Patient } from '../models';
import { User } from '../models/User';
import { ApiResponse } from '../types';

const router = Router();

// Protect ALL admin routes: must be authenticated and must be superadmin
router.use(authenticate, requireSuperAdmin);

/**
 * @route   GET /api/admin/clinics
 * @desc    Get all clinics with owner email, sign-up date, subscription status, trial end date, last login, and usage stats
 * @access  Superadmin only
 */
router.get(
  '/clinics',
  asyncHandler(async (req: Request, res: Response) => {
    const search = String(req.query.search || '').trim().toLowerCase();
    const statusFilter = String(req.query.status || 'all').trim().toLowerCase();

    // Fetch all clinics
    const allClinics = await Clinic.find({ deletedAt: null }).sort({ createdAt: -1 }).lean();
    const clinicIds = allClinics.map((c) => c._id);

    // Fetch all users associated with these clinics
    const allUsers = await User.find({ clinicId: { $in: clinicIds } }).lean();

    // Map users by clinicId string
    const usersByClinic = new Map<string, typeof allUsers>();
    for (const u of allUsers) {
      if (!u.clinicId) continue;
      const cid = u.clinicId.toString();
      const list = usersByClinic.get(cid) || [];
      list.push(u);
      usersByClinic.set(cid, list);
    }

    // Aggregate appointment counts by clinicId
    const appointmentCounts = await Appointment.aggregate([
      { $match: { clinicId: { $in: clinicIds } } },
      { $group: { _id: '$clinicId', count: { $sum: 1 } } },
    ]);
    const appointmentMap = new Map<string, number>(
      appointmentCounts.map((a) => [a._id.toString(), a.count])
    );

    // Aggregate payment counts by clinicId
    const paymentCounts = await Payment.aggregate([
      { $match: { clinicId: { $in: clinicIds } } },
      { $group: { _id: '$clinicId', count: { $sum: 1 }, sumCents: { $sum: '$amountCents' } } },
    ]);
    const paymentMap = new Map<string, { count: number; sumCents: number }>(
      paymentCounts.map((p) => [p._id.toString(), { count: p.count, sumCents: p.sumCents }])
    );

    // Build formatted list
    let list = allClinics.map((clinic: any) => {
      const cid = clinic._id.toString();
      const clinicUsers = usersByClinic.get(cid) || [];
      const owner = clinicUsers.find((u) => u.role === 'owner') || clinicUsers[0];

      // Find last login among all clinic users
      const logins = clinicUsers
        .map((u) => (u.lastLogin ? new Date(u.lastLogin).getTime() : 0))
        .filter((t) => t > 0);
      const latestLoginTime = logins.length > 0 ? Math.max(...logins) : null;
      const lastLogin = latestLoginTime ? new Date(latestLoginTime) : (owner?.lastLogin || null);

      const appointmentsCount = appointmentMap.get(cid) || 0;
      const paymentInfo = paymentMap.get(cid) || { count: 0, sumCents: 0 };

      return {
        id: cid,
        name: clinic.name,
        slug: clinic.slug,
        plan: clinic.plan,
        subscriptionStatus: clinic.subscriptionStatus || 'trialing',
        trialEndsAt: clinic.trialEndsAt,
        createdAt: clinic.createdAt,
        ownerEmail: owner?.email || 'N/A',
        ownerName: owner?.fullName || 'N/A',
        ownerPhone: owner?.phone || '',
        usersCount: clinicUsers.length,
        appointmentsCount,
        paymentsCount: paymentInfo.count,
        revenue: paymentInfo.sumCents / 100,
        lastLogin,
      };
    });

    // Summary statistics before filters
    const summary = {
      total: list.length,
      active: list.filter((c) => c.subscriptionStatus === 'active').length,
      trialing: list.filter((c) => c.subscriptionStatus === 'trialing').length,
      paused: list.filter((c) => c.subscriptionStatus === 'paused').length,
      canceled: list.filter((c) => ['canceled', 'past_due', 'unpaid'].includes(c.subscriptionStatus)).length,
      totalAppointments: list.reduce((sum, c) => sum + c.appointmentsCount, 0),
      totalPayments: list.reduce((sum, c) => sum + c.paymentsCount, 0),
    };

    // Apply status filter
    if (statusFilter && statusFilter !== 'all') {
      if (statusFilter === 'canceled') {
        list = list.filter((c) => ['canceled', 'past_due', 'unpaid'].includes(c.subscriptionStatus));
      } else {
        list = list.filter((c) => String(c.subscriptionStatus).toLowerCase() === statusFilter);
      }
    }

    // Apply search filter
    if (search) {
      list = list.filter(
        (c) =>
          c.name.toLowerCase().includes(search) ||
          c.slug.toLowerCase().includes(search) ||
          c.ownerEmail.toLowerCase().includes(search) ||
          c.ownerName.toLowerCase().includes(search)
      );
    }

    const response: ApiResponse<{ clinics: typeof list; summary: typeof summary }> = {
      success: true,
      data: { clinics: list, summary },
    };

    res.json(response);
  })
);

/**
 * @route   GET /api/admin/clinics/:id
 * @desc    Get detailed clinic info with all its users and basic usage stats
 * @access  Superadmin only
 */
router.get(
  '/clinics/:id',
  asyncHandler(async (req: Request, res: Response) => {
    const { id } = req.params;

    const clinic = await Clinic.findById(id).lean();
    if (!clinic) {
      throw Errors.NotFound('Clinic not found');
    }

    // Fetch users for this clinic
    const users = await User.find({ clinicId: clinic._id })
      .select('-passwordHash -passwordSetToken -passwordResetToken')
      .sort({ createdAt: -1 })
      .lean();

    // Fetch usage counts
    const appointmentsCount = await Appointment.countDocuments({ clinicId: clinic._id });
    const paymentsCount = await Payment.countDocuments({ clinicId: clinic._id });
    const patientsCount = await Patient.countDocuments({ clinicId: clinic._id });

    // Aggregate total payment revenue
    const paymentSums = await Payment.aggregate([
      { $match: { clinicId: clinic._id, status: 'succeeded' } },
      { $group: { _id: null, totalCents: { $sum: '$amountCents' } } },
    ]);
    const totalRevenue = paymentSums[0]?.totalCents ? paymentSums[0].totalCents / 100 : 0;

    // Fetch subscription details if any
    const subscription = await Subscription.findOne({ clinicId: clinic._id }).lean();

    const response: ApiResponse<any> = {
      success: true,
      data: {
        clinic: {
          id: (clinic as any)._id.toString(),
          name: clinic.name,
          slug: clinic.slug,
          plan: clinic.plan,
          subscriptionStatus: clinic.subscriptionStatus,
          trialEndsAt: clinic.trialEndsAt,
          timezone: clinic.timezone,
          currency: clinic.currency,
          stripeCustomerId: clinic.stripeCustomerId,
          stripeSubscriptionId: clinic.stripeSubscriptionId,
          createdAt: (clinic as any).createdAt,
          updatedAt: (clinic as any).updatedAt,
        },
        users: users.map((u: any) => ({
          id: u._id.toString(),
          fullName: u.fullName,
          email: u.email,
          role: u.role,
          status: u.status,
          isActive: u.isActive,
          locationId: u.locationId,
          companyName: u.companyName,
          phone: u.phone,
          lastLogin: u.lastLogin,
          createdAt: u.createdAt,
        })),
        usage: {
          appointmentsCount,
          paymentsCount,
          patientsCount,
          totalRevenue,
        },
        subscription: subscription
          ? {
              id: (subscription as any)._id.toString(),
              plan: subscription.plan,
              status: subscription.status,
              stripeCustomerId: subscription.stripeCustomerId,
              stripeSubscriptionId: subscription.stripeSubscriptionId,
              currentPeriodStartsAt: subscription.currentPeriodStartsAt,
              currentPeriodEndsAt: subscription.currentPeriodEndsAt,
            }
          : null,
      },
    };

    res.json(response);
  })
);

/**
 * @route   PATCH /api/admin/clinics/:id/status
 * @desc    Update clinic subscription status (e.g. active, paused, canceled, trialing)
 * @access  Superadmin only
 */
router.patch(
  '/clinics/:id/status',
  asyncHandler(async (req: Request, res: Response) => {
    const { id } = req.params;
    const { status } = req.body;

    const allowed = ['trialing', 'active', 'paused', 'canceled', 'unpaid', 'past_due'];
    if (!status || !allowed.includes(status)) {
      throw Errors.BadRequest(`Invalid status. Must be one of: ${allowed.join(', ')}`);
    }

    const clinic = await Clinic.findByIdAndUpdate(
      id,
      { subscriptionStatus: status, updatedAt: new Date() },
      { new: true }
    );
    if (!clinic) {
      throw Errors.NotFound('Clinic not found');
    }

    // Also update Subscription record if exists
    await Subscription.findOneAndUpdate(
      { clinicId: clinic._id },
      { status, latestEventCreatedAt: new Date(), updatedAt: new Date() }
    );

    res.json({
      success: true,
      data: {
        id: (clinic as any)._id.toString(),
        name: clinic.name,
        subscriptionStatus: clinic.subscriptionStatus,
      },
    });
  })
);

export default router;
