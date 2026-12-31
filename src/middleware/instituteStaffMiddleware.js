/**
 * Rejects student / parent JWTs on institute-staff & educator routes
 * (batches, WhatsApp settings, leads, notices, student CRUD).
 */
const requireInstituteStaff = (req, res, next) => {
  if (!req.user) {
    return res.status(401).json({ message: "Not authorized" });
  }
  const role = String(req.user.role || "").toLowerCase().trim();
  if (role === "student" || role === "student_parent") {
    return res.status(403).json({ message: "Access denied. Educator or institute staff role required." });
  }
  return next();
};

export default requireInstituteStaff;
