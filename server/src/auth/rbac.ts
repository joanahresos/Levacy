/**
 * Role-based access control (Section 13). Least privilege: each role receives only
 * the permissions listed here; routes declare the permission they require.
 */
export const ROLES = ['ADMINISTRATOR', 'BILLING_MANAGER', 'BILLING_STAFF', 'ATTORNEY', 'READ_ONLY'] as const;
export type Role = (typeof ROLES)[number];

export const PERMISSIONS = [
  'dashboard:view',
  'matters:view',
  'matters:view_all',          // otherwise limited to own matters (ATTORNEY)
  'reports:view',
  'reports:export',
  'review:classify',           // propose / approve payment classifications
  'arrangements:edit',         // draft fee arrangements
  'arrangements:approve',      // verify/approve fee arrangements
  'reconciliation:view',
  'reconciliation:review',     // move discrepancies to Under Review
  'reconciliation:approve',    // approve / correct / verify discrepancies
  'adjustments:request',
  'adjustments:approve',
  'tracker:import',
  'sync:run',
  'integrations:manage',
  'users:manage',
  'settings:manage',
  'audit:view',
] as const;
export type Permission = (typeof PERMISSIONS)[number];

const ALL = new Set<Permission>(PERMISSIONS);

export const ROLE_PERMISSIONS: Record<Role, Set<Permission>> = {
  ADMINISTRATOR: ALL,
  BILLING_MANAGER: new Set<Permission>([
    'dashboard:view', 'matters:view', 'matters:view_all', 'reports:view', 'reports:export',
    'review:classify', 'arrangements:edit', 'arrangements:approve',
    'reconciliation:view', 'reconciliation:review', 'reconciliation:approve',
    'adjustments:request', 'adjustments:approve', 'tracker:import', 'sync:run', 'audit:view',
  ]),
  BILLING_STAFF: new Set<Permission>([
    'dashboard:view', 'matters:view', 'matters:view_all', 'reports:view',
    'review:classify', 'arrangements:edit', 'reconciliation:view', 'reconciliation:review', 'adjustments:request',
  ]),
  ATTORNEY: new Set<Permission>(['dashboard:view', 'matters:view', 'reports:view', 'reconciliation:view']),
  READ_ONLY: new Set<Permission>(['dashboard:view', 'reports:view']),
};

export function can(role: Role, p: Permission): boolean {
  return ROLE_PERMISSIONS[role].has(p);
}

/**
 * Separation of duties: the person who requested an adjustment or drafted an arrangement
 * cannot also approve it (unless they are the only administrator — disabled by default).
 */
export const REQUIRE_SEPARATE_APPROVER = true;
