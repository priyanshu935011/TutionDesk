import mongoose from "../utils/supabaseModel.js";

const noteSchema = new mongoose.Schema(
  {
    institute: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "Institute",
      required: false,
      default: null,
    },
    createdBy: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "User",
      required: true,
    },
    title: {
      type: String,
      required: true,
      trim: true,
    },
    pdfUrl: {
      type: String,
      required: true,
      trim: true,
    },
    pdfPublicId: {
      type: String,
      required: true,
      trim: true,
    },
    targetType: {
      type: String,
      enum: ["batch", "student"],
      default: "batch",
    },
    batch: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "Batch",
      default: null,
    },
    batches: [
      {
        type: mongoose.Schema.Types.ObjectId,
        ref: "Batch",
      },
    ],
    students: [
      {
        type: mongoose.Schema.Types.ObjectId,
        ref: "Student",
      },
    ],
    category: {
      type: String,
      default: "Chapter Notes",
      trim: true,
    },
    type: {
      type: String,
      default: "Chapter Notes",
      trim: true,
    },
    notesType: {
      type: String,
      default: "Chapter Notes",
      trim: true,
    },
    subject: {
      type: String,
      default: "",
      trim: true,
    },
    topic: {
      type: String,
      default: "",
      trim: true,
    },
    fileSizeBytes: {
      type: Number,
      default: 0,
    },
    isPurchased: {
      type: Boolean,
      default: false,
    },
  },
  { timestamps: true }

);

const Note = mongoose.model("Note", noteSchema);

export default Note;
