import Batch from "../models/Batch.js";
import Student from "../models/Student.js";
import Note from "../models/Note.js";
import TestResult from "../models/TestResult.js";
import Institute from "../models/Institute.js";
import User from "../models/User.js";
import { readUserMetadata, toValidUUID } from "../utils/supabaseModel.js";
import { isTeacherOfBatch, getTeacherAssignedBatchIds } from "../utils/batchTeacherHelper.js";
import { getCache, setCache, deleteCache, clearCachePattern } from "../utils/cache.js";
import { isReceptionist, isReceptionistFeatureAllowed, isHiredTeacher } from "../utils/staffPermissionHelper.js";

export const getBatches = async (req, res) => {
  try {
    const ownerId = req.user.role === "teacher" 
      ? (req.user.institute?.adminUser || req.user.institute?._id || req.user.institute)
      : (req.user.institute?._id || req.user.institute || req.user._id);

    const userIds = [
      ownerId,
      req.user._id,
      req.user.institute?._id,
      req.user.institute,
      req.user.institute?.adminUser,
    ].filter(Boolean);

    const isRefresh = req.query.nocache === "true" || req.query.refresh === "true" || req.query.skipCache === "true";
    const cacheUserKey = req.user?._id || req.user?.id || ownerId;
    const cacheKey = `teacher:batches:${cacheUserKey}:${req.user.role}:${req.query.includeArchived}:${req.query.status}`;
    if (!isRefresh) {
      const cached = await getCache(cacheKey);
      if (cached) {
        return res.json(cached);
      }
    } else {
      await clearCachePattern("teacher:batches:*");
    }

    const query = { user: { $in: userIds } };
    let batches = [];
    let students = [];

    if (isReceptionist(req.user)) {
      if (!isReceptionistFeatureAllowed(req.user, "batches")) {
        return res.status(403).json({ message: "Access denied. Batches feature is not enabled for your account." });
      }
      if (req.query.status) {
        query.status = req.query.status;
      }
      [batches, students] = await Promise.all([
        Batch.find(query).sort({ createdAt: -1 }).populate("teacher", "name email"),
        Student.find({ user: { $in: userIds }, isArchived: { $ne: true } }).skipRecords(),
      ]);
    } else if (isHiredTeacher(req.user)) {
      const assignedIds = await getTeacherAssignedBatchIds(req.user, ownerId);
      const assignedSet = new Set(assignedIds.map((id) => String(id).toLowerCase().trim()));
      const [allInstBatches, instStudents] = await Promise.all([
        Batch.find({ user: { $in: userIds } }).sort({ createdAt: -1 }).populate("teacher", "name email"),
        Student.find({ user: { $in: userIds }, isArchived: { $ne: true } }).skipRecords(),
      ]);

      batches = allInstBatches.filter((b) => {
        const bId = String(b._id || b.id || "").toLowerCase().trim();
        return assignedSet.has(bId) || isTeacherOfBatch(b, req.user);
      });

      const foundBatchIds = new Set(batches.map((b) => String(b._id || b.id)));
      const missingIds = assignedIds.filter((id) => !foundBatchIds.has(String(id)));
      if (missingIds.length > 0) {
        try {
          const extraBatches = await Batch.find({ _id: { $in: missingIds } }).populate("teacher", "name email");
          batches.push(...extraBatches);
        } catch (_) {}
      }

      if (req.query.status) {
        batches = batches.filter((b) => b.status === req.query.status);
      }

      students = instStudents;
    } else {
      if (req.query.status) {
        query.status = req.query.status;
      }
      [batches, students] = await Promise.all([
        Batch.find(query).sort({ createdAt: -1 }).populate("teacher", "name email"),
        Student.find({ user: { $in: userIds }, isArchived: { $ne: true } }).skipRecords(),
      ]);
    }

    const processedBatches = batches.map((batch) => {
      const bIdStr = String(batch._id || batch.id || "").trim();
      const bUuid = toValidUUID(bIdStr);
      const count = students.filter((s) => {
        if (s.isArchived === true || s.is_archived === true) return false;
        const studentBatchIds = [];
        if (s.batch) studentBatchIds.push(String(s.batch._id || s.batch.id || s.batch));
        if (Array.isArray(s.batches)) s.batches.forEach((b) => studentBatchIds.push(String(b._id || b.id || b)));
        if (Array.isArray(s.enrolledBatchIds)) s.enrolledBatchIds.forEach((b) => studentBatchIds.push(String(b)));
        if (Array.isArray(s.enrolled_batch_ids)) s.enrolled_batch_ids.forEach((b) => studentBatchIds.push(String(b)));
        return studentBatchIds.some((id) => {
          const clean = String(id || "").trim();
          return clean === bIdStr || (bUuid && clean === bUuid);
        });
      }).length;
      const bObj = batch.toJSON ? batch.toJSON() : (batch.toObject ? batch.toObject() : { ...batch });
      return {
        ...bObj,
        studentCount: count,
      };
    });

    await setCache(cacheKey, processedBatches, 86400);
    return res.json(processedBatches);
  } catch (error) {
    return res.status(500).json({ message: "Could not fetch batches" });
  }
};

export const createBatch = async (req, res) => {
  try {
    if (req.user.role === "teacher" || isReceptionist(req.user)) {
      return res.status(403).json({ message: "Access denied. Only institute administrators can create batches." });
    }

    const { name, scheduleDays, startTime, endTime, teacher, teacherId, session } = req.body;

    if (!name || !startTime || !endTime) {
      return res.status(400).json({ message: "Batch name and schedule time are required" });
    }

    const resolvedTeacher = (teacher || teacherId) && (teacher || teacherId) !== "" ? (teacher || teacherId) : null;
    const resolvedTeachers = Array.isArray(req.body.teachers || req.body.teacherIds) ? (req.body.teachers || req.body.teacherIds).filter(Boolean) : (resolvedTeacher ? [resolvedTeacher] : []);

    // Use institute ID (not user ID) to satisfy the institute_id FK constraint in Supabase
    const instituteId = req.user.institute?._id || req.user.institute || req.user._id;
    const batch = await Batch.create({
      user: instituteId,
      name,
      scheduleDays: Array.isArray(scheduleDays) ? scheduleDays : [],
      startTime,
      endTime,
      teacher: resolvedTeacher || (resolvedTeachers.length > 0 ? resolvedTeachers[0] : null),
      teachers: resolvedTeachers,
      session: session ? String(session).trim() : "",
    });

    const populated = await Batch.findById(batch._id).populate("teacher", "name email");
    await clearCachePattern("teacher:dashboard:*");
    await clearCachePattern("student:dashboard:*");
    await clearCachePattern("teacher:batches:*");
    return res.status(201).json(populated || batch);
  } catch (error) {
    console.error("createBatch error:", error);
    return res.status(500).json({ message: error.message || "Could not create batch" });
  }
};

export const updateBatch = async (req, res) => {
  try {
    if (req.user.role === "teacher" || isReceptionist(req.user)) {
      return res.status(403).json({ message: "Access denied. Only institute administrators can modify batches." });
    }

    const { name, scheduleDays, startTime, endTime, teacher, teacherId, status, session } = req.body;
    const resolvedTeacher = (teacher !== undefined ? teacher : teacherId);
    
    const updateData = {};
    if (name !== undefined) updateData.name = name;
    if (scheduleDays !== undefined) updateData.scheduleDays = Array.isArray(scheduleDays) ? scheduleDays : [];
    if (startTime !== undefined) updateData.startTime = startTime;
    if (endTime !== undefined) updateData.endTime = endTime;
    if (resolvedTeacher !== undefined) {
      const isTeacherValidUuid = resolvedTeacher && typeof resolvedTeacher === "string" && /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/.test(resolvedTeacher);
      updateData.teacher = isTeacherValidUuid ? resolvedTeacher : null;
    }
    if (req.body.teachers !== undefined || req.body.teacherIds !== undefined) {
      const rawTeachers = req.body.teachers || req.body.teacherIds;
      updateData.teachers = Array.isArray(rawTeachers) ? rawTeachers.filter(Boolean) : [];
      if (!updateData.teacher && updateData.teachers.length > 0) {
        updateData.teacher = updateData.teachers[0];
      }
    }
    
    if (status !== undefined) {
      updateData.status = status;
    }
    if (session !== undefined) {
      updateData.session = String(session).trim();
    }

    const ownerId = req.user.institute?._id || req.user.institute || req.user._id;
    const userIds = [
      ownerId,
      req.user._id,
      req.user.institute?._id,
      req.user.institute,
      req.user.institute?.adminUser,
    ].filter(Boolean);

    const existingBatch = await Batch.findById(req.params.id);
    if (!existingBatch) {
      return res.status(404).json({ message: "Batch not found" });
    }
    const previousStatus = String(existingBatch.status || "active").toLowerCase();

    let batch = await Batch.findOneAndUpdate(
      { _id: req.params.id, user: { $in: userIds } },
      updateData,
      { new: true, runValidators: true }
    );

    if (!batch) {
      batch = await Batch.findOneAndUpdate(
        { _id: req.params.id },
        updateData,
        { new: true, runValidators: true }
      );
    }

    if (!batch) {
      return res.status(404).json({ message: "Batch not found" });
    }

    const newStatus = status ? String(status).toLowerCase() : previousStatus;

    if (newStatus === "archived" && previousStatus !== "archived") {
      // Find all students enrolled in this batch
      const studentsInBatch = await Student.find({
        user: { $in: userIds },
        $or: [{ batch: req.params.id }, { batches: req.params.id }, { enrolledBatchIds: req.params.id }],
      });

      // Find all other active batches for this institute
      const allActiveBatches = await Batch.find({
        user: { $in: userIds },
        status: { $ne: "archived" },
        _id: { $ne: req.params.id },
      }).select("_id");
      const activeBatchIds = new Set(allActiveBatches.map((b) => String(b._id)));

      for (const student of studentsInBatch) {
        const studentBatchIds = (student.batches && student.batches.length > 0)
          ? student.batches.map((b) => String(b._id || b))
          : [String(student.batch)];

        const hasOtherActiveBatch = studentBatchIds.some(
          (bId) => bId !== String(req.params.id) && activeBatchIds.has(bId)
        );

        if (!hasOtherActiveBatch) {
          student.isArchived = true;
          student.is_archived = true;
          student.archivedByBatch = String(req.params.id);
          await student.save();
        }
      }
    } else if (newStatus === "active" && previousStatus === "archived") {
      const studentsInBatch = await Student.find({
        user: { $in: userIds },
        $or: [{ batch: req.params.id }, { batches: req.params.id }, { enrolledBatchIds: req.params.id }],
      });
      for (const student of studentsInBatch) {
        if (student.archivedIndividually === true) {
          continue; // Keep explicitly archived student archived
        }
        if (student.isArchived || student.is_archived) {
          student.isArchived = false;
          student.is_archived = false;
          student.archivedByBatch = null;
          await student.save();
        }
      }
    }

    await clearCachePattern("teacher:dashboard:*");
    await clearCachePattern("student:dashboard:*");
    await clearCachePattern("teacher:batches:*");
    await clearCachePattern("teacher:students:*");
    await clearCachePattern("attendance:batch:*");
    await clearCachePattern("attendance:batch:statusmap:*");

    const populatedBatch = await Batch.findById(batch._id).populate("teacher", "name email");
    return res.json(populatedBatch || batch);
  } catch (error) {
    console.error("updateBatch error:", error);
    return res.status(500).json({ message: error.message || "Could not update batch" });
  }
};

export const deleteBatch = async (req, res) => {
  try {
    if (req.user.role === "teacher" || isReceptionist(req.user)) {
      return res.status(403).json({ message: "Access denied. Only institute administrators can delete batches." });
    }

    const batchId = req.params.id;
    const ownerId = req.user.institute?._id || req.user.institute || req.user._id;
    const userIds = [
      ownerId,
      req.user._id,
      req.user.institute?._id,
      req.user.institute,
      req.user.institute?.adminUser,
    ].filter(Boolean);

    // Find the batch first to confirm it belongs to the user
    const batch = await Batch.findOne({
      _id: batchId,
      user: { $in: userIds },
    });

    if (!batch) {
      return res.status(404).json({ message: "Batch not found" });
    }

    // Find all student records in this batch
    const studentsInBatch = await Student.find({
      user: ownerId,
      $or: [
        { batch: batchId },
        { batches: batchId },
        { enrolledBatchIds: batchId },
      ],
    });

    for (const student of studentsInBatch) {
      const email = student.email ? student.email.toLowerCase().trim() : "";
      const phone = student.phone ? student.phone.trim() : "";

      const orConditions = [
        ...(email ? [{ email }] : []),
        ...(phone ? [{ phone }] : []),
      ].filter(Boolean);

      let allStudentRecords = [];
      if (orConditions.length > 0) {
        allStudentRecords = await Student.find({
          user: ownerId,
          $or: orConditions,
        });
      }

      const otherRecords = allStudentRecords.filter((r) => String(r._id) !== String(student._id));

      if (otherRecords.length > 0) {
        const holdsFees = Number(student.totalFees || 0) > 0 || (student.paymentHistory && student.paymentHistory.length > 0);
        if (holdsFees) {
          const recipient = otherRecords[0];
          recipient.totalFees = student.totalFees;
          recipient.feePlanType = student.feePlanType;
          recipient.dueDate = student.dueDate;
          recipient.paymentHistory = student.paymentHistory;
          await recipient.save();
        }
        
        await Student.deleteOne({ _id: student._id });
        try { await TestResult.deleteMany({ student: student._id }); } catch (_) {}
      } else {
        await Student.deleteOne({ _id: student._id });
        try { await TestResult.deleteMany({ student: student._id }); } catch (_) {}
      }
    }

    // Clean up notes for this batch and update institute storage
    try {
      const notesToDelete = await Note.find({ batch: batchId });
      let totalFreedNotesBytes = 0;
      notesToDelete.forEach((n) => {
        totalFreedNotesBytes += Number(n.fileSizeBytes || n.file_size_bytes || 0);
      });
      await Note.deleteMany({ batch: batchId });

      if (totalFreedNotesBytes > 0 && batch.institute) {
        const inst = await Institute.findById(batch.institute);
        if (inst) {
          inst.usedVideoStorageBytes = Math.max(0, (Number(inst.usedVideoStorageBytes) || 0) - totalFreedNotesBytes);
          await inst.save();
        }
      }
    } catch (nDelErr) {
      console.error("Error updating institute storage on batch note deletion:", nDelErr.message);
      await Note.deleteMany({ batch: batchId });
    }

    // Finally delete the batch
    await Batch.deleteOne({ _id: batchId });

    await clearCachePattern("teacher:dashboard:*");
    await clearCachePattern("student:dashboard:*");
    await clearCachePattern("teacher:batches:*");
    await clearCachePattern("teacher:students:*");

    return res.json({ message: "Batch and associated student records deleted successfully" });
  } catch (error) {
    console.error("deleteBatch error:", error);
    return res.status(500).json({ message: "Could not delete batch" });
  }
};
