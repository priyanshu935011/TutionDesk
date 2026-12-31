import express from "express";
import {
  createBatch,
  deleteBatch,
  getBatches,
  updateBatch,
} from "../controllers/batchController.js";
import protect from "../middleware/authMiddleware.js";
import requireInstituteStaff from "../middleware/instituteStaffMiddleware.js";

const router = express.Router();

router.use(protect, requireInstituteStaff);
router.route("/").get(getBatches).post(createBatch);
router.route("/:id").put(updateBatch).delete(deleteBatch);

export default router;
