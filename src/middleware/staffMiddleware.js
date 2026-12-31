/**
 * Platform Staff Clearance Middleware (Super Admin / Tech / Sales / Marketing).
 * SECURITY: Strictly excludes institute-level roles (teacher, receptionist,
 * institute_admin, owner, student) so tenant users can never access platform
 * admin, payment settings, website-settings, or cross-tenant endpoints.
 */
const staffMiddleware = (req, res, next) => {
  if (!req.user) {
    return res.status(401).json({ message: "Not authorized" });
  }

  const platformStaffRoles = [
    "super_admin",
    "tech_admin",
    "sales_admin",
    "sales_person",
    "marketing_admin",
    "marketing_person",
  ];

  const role = String(req.user.role || "").toLowerCase();
  if (platformStaffRoles.includes(role) || req.user.isSuperAdmin === true) {
    return next();
  }

  return res.status(403).json({ message: "Access denied. Platform staff clearance required." });
};

export default staffMiddleware;
