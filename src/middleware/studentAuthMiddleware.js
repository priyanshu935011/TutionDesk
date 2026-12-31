import jwt from "jsonwebtoken";
import Institute from "../models/Institute.js";
import Student from "../models/Student.js";
import User from "../models/User.js";
import { updateConcurrentPeak } from "../utils/activityTracker.js";
import redisClient from "../config/redis.js";
import { isSubscriptionExpired } from "../utils/subscription.js";

// Prevent parallel API calls on first login from racing to create duplicate Student rows
const _studentRecoverLocks = new Map();
// Short-lived L1 RAM cache for student auth resolution (eliminates 4-6 DB queries per student portal request)
const _studentAuthCache = new Map();
const _STUDENT_AUTH_CACHE_TTL_MS = 30 * 1000;

export const invalidateStudentAuthCache = (identityHint) => {
  if (!identityHint) {
    _studentAuthCache.clear();
    return;
  }
  const needle = String(identityHint).toLowerCase();
  for (const key of _studentAuthCache.keys()) {
    if (key.includes(needle)) _studentAuthCache.delete(key);
  }
};

const protectStudent = async (req, res, next) => {
  const authHeader = req.headers.authorization;

  if (!authHeader || !authHeader.startsWith("Bearer ")) {
    return res.status(401).json({ message: "Not authorized" });
  }

  try {
    const token = authHeader.split(" ")[1];
    const decoded = jwt.verify(token, process.env.JWT_SECRET);

    if (
      decoded.role !== "student" ||
      (!decoded.email && !decoded.enrollmentNumber && !decoded.phone && !decoded.studentId && !decoded.id)
    ) {
      return res.status(401).json({ message: "Invalid student token" });
    }

    const authCacheKey = [
      decoded.studentId || "",
      decoded.id || "",
      String(decoded.email || "").toLowerCase().trim(),
      String(decoded.phone || "").replace(/\D/g, "").slice(-10),
      String(decoded.enrollmentNumber || "").trim(),
    ].join("|");

    let students = null;
    const cachedAuth = _studentAuthCache.get(authCacheKey);
    if (cachedAuth && Date.now() - cachedAuth.ts < _STUDENT_AUTH_CACHE_TTL_MS) {
      if (cachedAuth.portalDisabled) {
        return res.status(403).json({ message: "Student portal is disabled for this institute" });
      }
      students = cachedAuth.students;
    }

    // Fetch all sibling student records for this identity so portal contains all enrolled profiles
    const siblingQueries = [];
    if (decoded.studentId) {
      siblingQueries.push({ _id: decoded.studentId });
    }
    if (decoded.id) {
      siblingQueries.push({ _id: decoded.id });
    }
    if (decoded.email && String(decoded.email).trim() !== "") {
      siblingQueries.push({ email: String(decoded.email).toLowerCase().trim() });
    }
    const phoneStr = decoded.phone ? String(decoded.phone).trim() : "";
    const parentPhoneStr = decoded.parentPhone ? String(decoded.parentPhone).trim() : "";
    const cleanPhone = phoneStr.replace(/\D/g, "");
    const cleanParentPhone = parentPhoneStr.replace(/\D/g, "");

    if (phoneStr !== "") {
      siblingQueries.push({ phone: phoneStr });
      siblingQueries.push({ parentPhone: phoneStr });
    }
    if (cleanPhone.length >= 7) {
      const last10 = cleanPhone.slice(-10);
      siblingQueries.push({ phone: { $regex: last10 + "$", $options: "i" } });
      siblingQueries.push({ parentPhone: { $regex: last10 + "$", $options: "i" } });
    }

    if (parentPhoneStr !== "") {
      siblingQueries.push({ phone: parentPhoneStr });
      siblingQueries.push({ parentPhone: parentPhoneStr });
    }
    if (cleanParentPhone.length >= 7) {
      const last10P = cleanParentPhone.slice(-10);
      siblingQueries.push({ phone: { $regex: last10P + "$", $options: "i" } });
      siblingQueries.push({ parentPhone: { $regex: last10P + "$", $options: "i" } });
    }

    if (decoded.enrollmentNumber) {
      siblingQueries.push({ enrollmentNumber: String(decoded.enrollmentNumber).trim() });
    }

    const query = siblingQueries.length > 0 ? { $or: siblingQueries } : {};

    if (!students) {
      students = await Student.find(query)
        .populate({
          path: "batch",
          select: "name scheduleDays startTime endTime teacher",
          populate: {
            path: "teacher",
            select: "name email",
          },
        })
        .populate({
          path: "batches",
          select: "name scheduleDays startTime endTime teacher",
          populate: {
            path: "teacher",
            select: "name email",
          },
        });
    }

    // Auto-recover/heal: If student row is missing in students table for this user
    if (!students || students.length === 0) {
      if (decoded.id || decoded.phone || decoded.email) {
        const lockKey =
          (cleanPhone.length >= 7 ? cleanPhone.slice(-10) : "") ||
          String(decoded.enrollmentNumber || decoded.email || decoded.id);

        const recoverStudent = async () => {
          // Re-check inside lock so concurrent requests never create duplicates
          const existing = await Student.find(query);
          if (existing && existing.length > 0) return existing;

          const userDoc = await User.findOne({
            $or: [
              ...(decoded.id ? [{ _id: decoded.id }] : []),
              ...(decoded.phone ? [{ phone: decoded.phone }] : []),
              ...(cleanPhone.length >= 7
                ? [{ phone: { $regex: cleanPhone.slice(-10) + "$", $options: "i" } }]
                : []),
              ...(decoded.email ? [{ email: decoded.email }] : []),
            ],
          });
          if (userDoc && (userDoc.role === "student" || userDoc.student_type === "independent_direct")) {
            const cleanP = (userDoc.phone || decoded.phone || "").replace(/\D/g, "");
            const last10 = cleanP.length >= 7 ? cleanP.slice(-10) : cleanP;
            const existingByUser = await Student.findOne({
              $or: [
                ...(decoded.enrollmentNumber ? [{ enrollmentNumber: String(decoded.enrollmentNumber).trim() }] : []),
                ...(last10 ? [
                  { phone: last10 },
                  { phone: { $regex: last10 + "$", $options: "i" } },
                  { parentPhone: { $regex: last10 + "$", $options: "i" } },
                ] : []),
                ...(userDoc.email ? [{ email: String(userDoc.email).toLowerCase().trim() }] : []),
              ],
            });
            if (existingByUser) return [existingByUser];

            const newStudent = await Student.create({
              user: null,
              name: userDoc.name || decoded.name || "Self-Study Student",
              phone: last10 || userDoc.phone || decoded.phone || cleanP,
              email: (userDoc.email || decoded.email || "").trim(),
              parentName: "Parent",
              parentPhone: last10 || userDoc.phone || decoded.phone || cleanP,
              parent_name: "Parent",
              parent_phone: last10 || userDoc.phone || decoded.phone || cleanP,
              enrollmentNumber: decoded.enrollmentNumber || `STU-D2C-${Date.now().toString().slice(-6)}`,
            });
            if (newStudent) return [newStudent];
          }
          return [];
        };

        try {
          if (!_studentRecoverLocks.has(lockKey)) {
            _studentRecoverLocks.set(
              lockKey,
              recoverStudent().finally(() => _studentRecoverLocks.delete(lockKey))
            );
          }
          const recovered = await _studentRecoverLocks.get(lockKey);
          if (recovered && recovered.length > 0) {
            students = recovered;
          }
        } catch (recoverErr) {
          console.warn("[protectStudent] Auto-recover student error:", recoverErr.message);
        }
      }
    }

    if (!students || students.length === 0) {
      return res.status(401).json({ message: "Student not found" });
    }

    // Verify student portal is enabled for this institute ONLY if the student is NOT archived
    // and the institute subscription is active (archived/expired students are delinked to AI dashboard)
    const primaryStudent = students[0];
    const isPrimaryArchived =
      primaryStudent.isArchived === true ||
      primaryStudent.is_archived === true ||
      String(primaryStudent.isArchived).toLowerCase() === "true" ||
      String(primaryStudent.is_archived).toLowerCase() === "true";

    let portalDisabled = false;
    if (!cachedAuth && !isPrimaryArchived && primaryStudent.user) {
      const inst = await Institute.findById(primaryStudent.user).select("status subscriptionEnd studentPortalEnabled");
      if (inst && !isSubscriptionExpired(inst) && inst.studentPortalEnabled === false) {
        portalDisabled = true;
      }
    }

    if (!cachedAuth) {
      if (_studentAuthCache.size > 500) _studentAuthCache.clear();
      _studentAuthCache.set(authCacheKey, { students, portalDisabled, ts: Date.now() });
    }

    if (portalDisabled) {
      return res.status(403).json({ message: "Student portal is disabled for this institute" });
    }

    req.students = students;
    req.studentEmail = decoded.email ? String(decoded.email).toLowerCase().trim() : "";

    // Determine active student context for single-record endpoints
    const targetStudentId =
      req.headers?.["x-student-id"] ||
      req.query?.studentId ||
      req.body?.studentId ||
      decoded.studentId;

    if (targetStudentId) {
      req.student = students.find((s) => String(s._id || s.id) === String(targetStudentId));
    }

    if (!req.student && decoded.enrollmentNumber) {
      req.student = students.find((s) => String(s.enrollmentNumber) === String(decoded.enrollmentNumber));
    }

    if (!req.student) {
      req.student = students[0]; // fallback to first student record
    }

    // Clone array before reordering so shared _studentAuthCache entries are never mutated in-place
    const orderedStudents = Array.isArray(students) ? [...students] : [];
    if (req.student) {
      const activeIdx = orderedStudents.findIndex((s) => String(s._id || s.id) === String(req.student._id || req.student.id));
      if (activeIdx > 0) {
        orderedStudents.splice(activeIdx, 1);
        orderedStudents.unshift(req.student);
      }
    }
    req.students = orderedStudents;

    const isSuperAdminAccess =
      Boolean(decoded?.isSuperAdmin) ||
      decoded?.role === "super_admin" ||
      decoded?.role === "tech_admin" ||
      Boolean(decoded?.superAdminEmail);
    if (isSuperAdminAccess) {
      req.isSuperAdminAccess = true;
    }

    return next();
  } catch (error) {
    console.error("[protectStudent error]:", error);
    return res.status(401).json({ message: "Invalid token" });
  }
};

export default protectStudent;
