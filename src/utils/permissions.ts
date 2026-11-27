/**
 * Permission model
 *  - Module permission, e.g. "reports"        -> full access (view and change)
 *  - View-only form,    e.g. "reports:view"   -> may read the module, never change it
 *  - Action permission, e.g. "payments.delete" -> a single sensitive action, granted separately
 * Owners, agency admins and super admins hold "*".
 */
export const PERMISSIONS = ['dashboard', 'scheduling', 'patients', 'treatments', 'payments', 'analytics', 'reports', 'alerts', 'settings', 'staff'] as const;
export type Permission = (typeof PERMISSIONS)[number];

/** Sensitive actions that a module permission does NOT include. */
export const ACTION_PERMISSIONS = ['payments.delete'] as const;

export const CLINIC_ROLES = ['owner', 'agency_admin', 'manager', 'front_desk', 'provider', 'viewer', 'staff'] as const;
export type ClinicRole = (typeof CLINIC_ROLES)[number];

export const ROLE_LABELS: Record<ClinicRole, string> = {
  owner: 'Owner', agency_admin: 'Agency Admin', manager: 'Manager', front_desk: 'Front Desk', provider: 'Provider', viewer: 'Viewer', staff: 'Staff',
};

const VIEW = (list: readonly Permission[]) => list.map(p => `${p}:view`);

export const ROLE_DEFAULTS: Record<ClinicRole, string[]> = {
  owner: [...PERMISSIONS, ...ACTION_PERMISSIONS],
  agency_admin: [...PERMISSIONS, ...ACTION_PERMISSIONS],
  manager: ['dashboard', 'scheduling', 'patients', 'treatments', 'payments', 'analytics', 'reports', 'alerts', 'settings', 'payments.delete'],
  // Runs the desk: books, edits patients, takes payments. No reports/analytics, costs, settings, staff, or deleting payments.
  front_desk: ['dashboard', 'scheduling', 'patients', 'payments'],
  provider: ['dashboard', 'scheduling', 'patients'],
  // Read-only access to the business pages (accountants, investors, agency staff). Never settings or staff.
  viewer: VIEW(['dashboard', 'scheduling', 'patients', 'treatments', 'payments', 'analytics', 'reports', 'alerts']),
  staff: ['dashboard', 'scheduling', 'patients'],
};

const VIEW_FORMS = PERMISSIONS.map(p => `${p}:view`);
const ALL_VALID: readonly string[] = [...PERMISSIONS, ...VIEW_FORMS, ...ACTION_PERMISSIONS];

export function isPermission(value: unknown): value is string {
  return typeof value === 'string' && ALL_VALID.includes(value);
}

/** Resolve effective permissions: owner/agency admin/superadmin get everything; others use the custom list if set, else role defaults. */
export function resolvePermissions(role: string, custom?: string[] | null): string[] {
  if (role === 'owner' || role === 'agency_admin' || role === 'superadmin') return ['*'];
  if (Array.isArray(custom)) return normalize(custom.filter(isPermission));
  return [...(ROLE_DEFAULTS[role as ClinicRole] || ROLE_DEFAULTS.staff)];
}

/** If both "x" and "x:view" are present, full access wins. */
function normalize(list: string[]): string[] {
  return [...new Set(list)].filter(p => !p.endsWith(':view') || !list.includes(p.slice(0, -5)));
}

/** Full access to a module, or the exact action permission. */
export function hasPermission(granted: string[] | undefined, needed: string): boolean {
  return !!granted && (granted.includes('*') || granted.includes(needed));
}

/** May read the module (full access also counts). */
export function hasView(granted: string[] | undefined, module: string): boolean {
  return hasPermission(granted, module) || hasPermission(granted, `${module}:view`);
}
