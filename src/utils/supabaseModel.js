import { createClient } from "@supabase/supabase-js";
import ws from "ws";
import fs from "fs";
import path from "path";
import crypto from "crypto";
import { calculatePendingAmount } from "./feeHelper.js";

const supabaseUrl = process.env.SUPABASE_URL || "";
const supabaseKey = process.env.SUPABASE_KEY || "";

export const supabase = createClient(supabaseUrl, supabaseKey, {
  auth: { persistSession: false },
  realtime: { transport: ws },
});

const MISSING_TABLES = new Set([
  "leads", "quizzes", "quiz_attempts", "notices", "lead_forms", "custom_pages", "custompages",
  "activity_logs", "activitylogs", "sms_otp_logs"
]);
const FALLBACK_DIR = process.env.FALLBACK_DIR || path.join(process.cwd(), "scratch", "data");
const METADATA_FILE = path.join(FALLBACK_DIR, "institutes_metadata.json");
const STUDENT_METADATA_FILE = path.join(FALLBACK_DIR, "student_metadata.json");
const BATCHES_METADATA_FILE = path.join(FALLBACK_DIR, "batches_metadata.json");
const USER_METADATA_FILE = path.join(FALLBACK_DIR, "user_metadata.json");
const LEADS_METADATA_FILE = path.join(FALLBACK_DIR, "leads_metadata.json");
const TERRITORY_METADATA_FILE = path.join(FALLBACK_DIR, "territory_metadata.json");

const uploadTimers = new Map();
const pendingUploads = new Map();

const uploadMetadataFile = (filename, contentString) => {
  if (filename && (filename.toLowerCase().includes("video") || filename.toLowerCase().includes("note"))) {
    return; // Video and notes operations execute strictly from database tables (no bucket storage)
  }
  pendingUploads.set(filename, contentString);

  if (uploadTimers.has(filename)) {
    return;
  }

  const timer = setTimeout(async () => {
    uploadTimers.delete(filename);
    const contentToUpload = pendingUploads.get(filename);
    pendingUploads.delete(filename);
    if (!contentToUpload) return;

    try {
      const bucketName = process.env.SUPABASE_BUCKET || "notes";
      const { error } = await supabase.storage
        .from(bucketName)
        .upload(`metadata/${filename}`, Buffer.from(contentToUpload), {
          contentType: "application/json",
          upsert: true
        });
      if (error) {
        console.error(`[Supabase Storage Sync] Error uploading metadata file ${filename}:`, error);
      } else {
        console.debug(`[Supabase Storage Sync] Batched backup completed for ${filename}.`);
      }
    } catch (err) {
      console.error(`[Supabase Storage Sync] Exception during upload of ${filename}:`, err);
    }
  }, 30000);

  if (timer.unref) timer.unref();
  uploadTimers.set(filename, timer);
};

function extractStudentIdsFromFilter(filter) {
  if (!filter || typeof filter !== "object") return [];
  const ids = [];
  if (filter.student) ids.push(filter.student);
  if (filter.student_id) ids.push(filter.student_id);
  if (filter.studentId) ids.push(filter.studentId);
  if (filter.$or && Array.isArray(filter.$or)) {
    for (const item of filter.$or) {
      if (item.student) ids.push(item.student);
      if (item.student_id) ids.push(item.student_id);
      if (item.studentId) ids.push(item.studentId);
    }
  }
  return ids;
}

export const initializeSupabaseStorage = async () => {
  try {
    const bucketName = process.env.SUPABASE_BUCKET || "notes";
    console.log(`[Supabase Storage Sync] Initializing storage sync using bucket "${bucketName}"...`);

    // Ensure FALLBACK_DIR exists
    if (!fs.existsSync(FALLBACK_DIR)) {
      fs.mkdirSync(FALLBACK_DIR, { recursive: true });
    }

    // 1. Ensure bucket exists
    const { data: buckets, error: listBucketsError } = await supabase.storage.listBuckets();
    if (listBucketsError) {
      console.error("[Supabase Storage Sync] Error listing buckets:", listBucketsError);
      return;
    }
    const exists = buckets.some(b => b.id === bucketName);
    if (!exists) {
      console.log(`[Supabase Storage Sync] Bucket "${bucketName}" does not exist. Creating it...`);
      const { error: createError } = await supabase.storage.createBucket(bucketName, { public: true });
      if (createError) {
        console.error("[Supabase Storage Sync] Error creating bucket:", createError);
        return;
      }
      console.log(`[Supabase Storage Sync] Bucket "${bucketName}" created successfully.`);
    }

    // 2. List all files under "metadata/" folder in the bucket
    const { data: files, error: listFilesError } = await supabase.storage
      .from(bucketName)
      .list("metadata");

    if (listFilesError) {
      console.error("[Supabase Storage Sync] Error listing files in metadata folder:", listFilesError);
      return;
    }

    if (files && files.length > 0) {
      console.log(`[Supabase Storage Sync] Found ${files.length} metadata files in Supabase bucket. Syncing to local storage...`);
      for (const file of files) {
        if (file.name.endsWith(".json") && !file.name.toLowerCase().includes("video")) {
          const filePath = path.join(FALLBACK_DIR, file.name);
          console.log(`[Supabase Storage Sync] Downloading ${file.name} to ${filePath}...`);
          const { data: fileData, error: downloadError } = await supabase.storage
            .from(bucketName)
            .download(`metadata/${file.name}`);

          if (downloadError) {
            console.error(`[Supabase Storage Sync] Error downloading ${file.name}:`, downloadError);
            continue;
          }

          const text = await fileData.text();
          fs.writeFileSync(filePath, text);
          console.log(`[Supabase Storage Sync] Successfully synced ${file.name} to disk.`);
        }
      }
    } else {
      console.log("[Supabase Storage Sync] No existing metadata files found in Supabase bucket.");
    }
  } catch (err) {
    console.error("[Supabase Storage Sync] Initialization failed:", err);
  }
};

// In-memory write-through caches for metadata JSON files (avoids blocking fs.readFileSync on every DB query)
let _batchesMetaCache = null;
let _studentMetaCache = null;
let _institutesMetaCache = null;
let _userMetaCache = null;

// Short-lived RAM cache for userId -> institute_id filter resolution (saves 1 DB round-trip per educator query)
const _userInstituteIdCache = new Map();
const _USER_INST_CACHE_TTL_MS = 60 * 1000;

export function readBatchesMetadata() {
  if (_batchesMetaCache !== null) return _batchesMetaCache;
  try {
    if (!fs.existsSync(FALLBACK_DIR)) {
      fs.mkdirSync(FALLBACK_DIR, { recursive: true });
    }
    if (!fs.existsSync(BATCHES_METADATA_FILE)) {
      fs.writeFileSync(BATCHES_METADATA_FILE, JSON.stringify({}, null, 2));
    }
    _batchesMetaCache = JSON.parse(fs.readFileSync(BATCHES_METADATA_FILE, "utf8"));
    return _batchesMetaCache;
  } catch (e) {
    return {};
  }
}

export function writeBatchesMetadata(metadata) {
  try {
    _batchesMetaCache = metadata;
    const content = JSON.stringify(metadata, null, 2);
    fs.writeFileSync(BATCHES_METADATA_FILE, content);
    uploadMetadataFile("batches_metadata.json", content);
  } catch (e) {}
}

export function readStudentMetadata() {
  if (_studentMetaCache !== null) return _studentMetaCache;
  try {
    if (!fs.existsSync(FALLBACK_DIR)) {
      fs.mkdirSync(FALLBACK_DIR, { recursive: true });
    }
    if (!fs.existsSync(STUDENT_METADATA_FILE)) {
      fs.writeFileSync(STUDENT_METADATA_FILE, JSON.stringify({}, null, 2));
    }
    _studentMetaCache = JSON.parse(fs.readFileSync(STUDENT_METADATA_FILE, "utf8"));
    return _studentMetaCache;
  } catch (e) {
    return {};
  }
}

export function writeStudentMetadata(metadata) {
  try {
    _studentMetaCache = metadata;
    const content = JSON.stringify(metadata, null, 2);
    fs.writeFileSync(STUDENT_METADATA_FILE, content);
    uploadMetadataFile("student_metadata.json", content);
  } catch (e) {}
}

export function readInstitutesMetadata() {
  if (_institutesMetaCache !== null) return _institutesMetaCache;
  try {
    if (!fs.existsSync(FALLBACK_DIR)) {
      fs.mkdirSync(FALLBACK_DIR, { recursive: true });
    }
    if (!fs.existsSync(METADATA_FILE)) {
      fs.writeFileSync(METADATA_FILE, JSON.stringify({}, null, 2));
    }
    _institutesMetaCache = JSON.parse(fs.readFileSync(METADATA_FILE, "utf8"));
    return _institutesMetaCache;
  } catch (e) {
    return {};
  }
}

export function writeInstitutesMetadata(metadata) {
  try {
    _institutesMetaCache = metadata;
    const content = JSON.stringify(metadata, null, 2);
    fs.writeFileSync(METADATA_FILE, content);
    uploadMetadataFile("institutes_metadata.json", content);
  } catch (e) {}
}

export function updateInstituteWalletBalanceMetadata(instId, walletBalance) {
  try {
    const cleanId = String(instId || "").trim();
    if (!cleanId) return;
    const metadata = readInstitutesMetadata();
    const newBal = Number(walletBalance || 0);

    for (const key of Object.keys(metadata)) {
      metadata[key] = {
        ...(metadata[key] || {}),
        walletBalance: newBal
      };
    }
    metadata[cleanId] = {
      ...(metadata[cleanId] || {}),
      walletBalance: newBal
    };
    writeInstitutesMetadata(metadata);
  } catch (e) {
    console.error("Error updating institute wallet balance metadata:", e);
  }
}

export function updateInstitutePerMessageChargeMetadata(instId, rate) {
  try {
    const cleanId = String(instId || "").trim();
    if (!cleanId) return;
    const metadata = readInstitutesMetadata();
    const newRate = Number(rate || 0.25);

    for (const key of Object.keys(metadata)) {
      metadata[key] = {
        ...(metadata[key] || {}),
        perMessageCharge: newRate
      };
    }
    metadata[cleanId] = {
      ...(metadata[cleanId] || {}),
      perMessageCharge: newRate
    };
    writeInstitutesMetadata(metadata);
  } catch (e) {
    console.error("Error updating institute per message charge metadata:", e);
  }
}

export function updateInstituteAiWalletBalanceMetadata(instId, walletBalance) {
  try {
    const cleanId = String(instId || "").trim();
    if (!cleanId) return;
    const metadata = readInstitutesMetadata();
    const newBal = Number(walletBalance || 0);

    for (const key of Object.keys(metadata)) {
      metadata[key] = {
        ...(metadata[key] || {}),
        aiWalletBalance: newBal
      };
    }
    metadata[cleanId] = {
      ...(metadata[cleanId] || {}),
      aiWalletBalance: newBal
    };
    writeInstitutesMetadata(metadata);
  } catch (e) {
    console.error("Error updating institute AI wallet balance metadata:", e);
  }
}

export function updateInstituteAiSettingsMetadata(instId, settings = {}) {
  try {
    const cleanId = String(instId || "").trim();
    if (!cleanId) return;
    const metadata = readInstitutesMetadata();

    for (const key of Object.keys(metadata)) {
      metadata[key] = {
        ...(metadata[key] || {}),
        ...settings
      };
    }
    metadata[cleanId] = {
      ...(metadata[cleanId] || {}),
      ...settings
    };
    writeInstitutesMetadata(metadata);
  } catch (e) {
    console.error("Error updating institute AI settings metadata:", e);
  }
}

const TESTS_METADATA_FILE = path.join(FALLBACK_DIR, "tests_metadata.json");

export function readTestsMetadata() {
  try {
    if (!fs.existsSync(FALLBACK_DIR)) {
      fs.mkdirSync(FALLBACK_DIR, { recursive: true });
    }
    if (!fs.existsSync(TESTS_METADATA_FILE)) {
      fs.writeFileSync(TESTS_METADATA_FILE, JSON.stringify({}, null, 2));
    }
    return JSON.parse(fs.readFileSync(TESTS_METADATA_FILE, "utf8"));
  } catch (e) {
    return {};
  }
}

export function writeTestsMetadata(metadata) {
  try {
    const content = JSON.stringify(metadata, null, 2);
    fs.writeFileSync(TESTS_METADATA_FILE, content);
    uploadMetadataFile("tests_metadata.json", content);
  } catch (e) {}
}

function getFallbackFile(tableName) {
  if (!fs.existsSync(FALLBACK_DIR)) {
    fs.mkdirSync(FALLBACK_DIR, { recursive: true });
  }
  const filePath = path.join(FALLBACK_DIR, `${tableName}.json`);
  if (!fs.existsSync(filePath)) {
    fs.writeFileSync(filePath, JSON.stringify([], null, 2));
  }
  return filePath;
}

export function readFallbackData(tableName) {
  try {
    const filePath = getFallbackFile(tableName);
    let data = [];
    if (fs.existsSync(filePath)) {
      const content = fs.readFileSync(filePath, "utf8");
      data = JSON.parse(content);
    }
    if (tableName.includes("_")) {
      const altName = tableName.replace(/_/g, "");
      const altPath = path.join(FALLBACK_DIR, `${altName}.json`);
      if (fs.existsSync(altPath)) {
        try {
          const altContent = fs.readFileSync(altPath, "utf8");
          const altData = JSON.parse(altContent);
          if (Array.isArray(altData)) {
            altData.forEach((item) => {
              const itemId = String(item.id || item._id);
              if (!data.some((d) => String(d.id || d._id) === itemId)) {
                data.push(item);
              }
            });
          }
        } catch (_) {}
      }
    }
    return data;
  } catch (err) {
    console.error(`Error reading fallback data for ${tableName}:`, err);
    return [];
  }
}

export function readUserMetadata() {
  if (_userMetaCache !== null) return _userMetaCache;
  try {
    if (!fs.existsSync(FALLBACK_DIR)) {
      fs.mkdirSync(FALLBACK_DIR, { recursive: true });
    }
    if (!fs.existsSync(USER_METADATA_FILE)) {
      fs.writeFileSync(USER_METADATA_FILE, JSON.stringify({}, null, 2));
    }
    _userMetaCache = JSON.parse(fs.readFileSync(USER_METADATA_FILE, "utf8"));
    return _userMetaCache;
  } catch (e) {
    return {};
  }
}

export function writeUserMetadata(metadata) {
  try {
    _userMetaCache = metadata;
    const content = JSON.stringify(metadata, null, 2);
    fs.writeFileSync(USER_METADATA_FILE, content);
    uploadMetadataFile("user_metadata.json", content);
  } catch (e) {}
}

export function readLeadsMetadata() {
  try {
    if (!fs.existsSync(FALLBACK_DIR)) {
      fs.mkdirSync(FALLBACK_DIR, { recursive: true });
    }
    if (!fs.existsSync(LEADS_METADATA_FILE)) {
      fs.writeFileSync(LEADS_METADATA_FILE, JSON.stringify({}, null, 2));
    }
    return JSON.parse(fs.readFileSync(LEADS_METADATA_FILE, "utf8"));
  } catch (e) {
    return {};
  }
}

export function writeLeadsMetadata(metadata) {
  try {
    const content = JSON.stringify(metadata, null, 2);
    fs.writeFileSync(LEADS_METADATA_FILE, content);
    uploadMetadataFile("leads_metadata.json", content);
  } catch (e) {}
}

export function readTerritoryMetadata() {
  try {
    if (!fs.existsSync(FALLBACK_DIR)) {
      fs.mkdirSync(FALLBACK_DIR, { recursive: true });
    }
    if (!fs.existsSync(TERRITORY_METADATA_FILE)) {
      fs.writeFileSync(TERRITORY_METADATA_FILE, JSON.stringify({}, null, 2));
    }
    return JSON.parse(fs.readFileSync(TERRITORY_METADATA_FILE, "utf8"));
  } catch (e) {
    return {};
  }
}

export function writeTerritoryMetadata(metadata) {
  try {
    const content = JSON.stringify(metadata, null, 2);
    fs.writeFileSync(TERRITORY_METADATA_FILE, content);
    uploadMetadataFile("territory_metadata.json", content);
  } catch (e) {}
}

export function toValidUUID(str) {
  if (!str) return crypto.randomUUID();
  const s = String(str).trim();
  if (/^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/.test(s)) {
    return s;
  }
  const hash = crypto.createHash("md5").update(s).digest("hex");
  return `${hash.substring(0, 8)}-${hash.substring(8, 12)}-4${hash.substring(13, 16)}-a${hash.substring(17, 20)}-${hash.substring(20, 32)}`;
}

export function writeFallbackData(tableName, data) {
  try {
    const filePath = getFallbackFile(tableName);
    const content = JSON.stringify(data, null, 2);
    fs.writeFileSync(filePath, content);
    uploadMetadataFile(`${tableName}.json`, content);
  } catch (err) {
    console.error(`Error writing fallback data for ${tableName}:`, err);
  }
}

export function syncVideoFallback(doc) {
  if (!doc) return;
  const tableName = doc._tableName || doc.tableName;
  if (tableName && ["video_lectures", "video_playlists", "video_uploads"].includes(tableName)) {
    try {
      const fallbackData = readFallbackData(tableName);
      const docObj = typeof doc.toObject === "function" ? doc.toObject() : { ...doc };
      delete docObj._tableName;
      delete docObj._model;
      const docId = String(doc._id || doc.id || docObj.id || docObj._id || "");
      const bunnyId = String(doc.bunnyVideoId || docObj.bunnyVideoId || docObj.bunny_video_id || "");
      if (!docId && !bunnyId) return;

      const existingIdx = fallbackData.findIndex((item) => {
        const itemDocId = String(item.id || item._id || "");
        const itemBunnyId = String(item.bunnyVideoId || item.bunny_video_id || "");
        return (docId && itemDocId === docId) || (bunnyId && itemBunnyId === bunnyId);
      });
      if (existingIdx >= 0) {
        fallbackData[existingIdx] = { ...fallbackData[existingIdx], ...docObj };
      } else {
        fallbackData.push(docObj);
      }
      writeFallbackData(tableName, fallbackData);
    } catch (e) {
      console.warn("syncVideoFallback warning:", e.message);
    }
  }
}

function matchFilter(doc, filter) {
  if (!filter || Object.keys(filter).length === 0) return true;
  
  const cleanValue = (v) => {
    if (v === null || v === undefined) return v;
    if (typeof v === "object" && !(v instanceof Date) && !Array.isArray(v)) {
      if (v._id) return String(v._id);
      if (v.id) return String(v.id);
      return String(v);
    }
    return v;
  };

  for (const [key, rawVal] of Object.entries(filter)) {
    const val = cleanValue(rawVal);

    if (key === "$or" && Array.isArray(val)) {
      let matched = false;
      for (const subFilter of val) {
        if (matchFilter(doc, subFilter)) {
          matched = true;
          break;
        }
      }
      if (!matched) return false;
      continue;
    }

    let docVal = doc[key];
    if (key === "_id" || key === "id") {
      docVal = doc._id || doc.id;
    } else if (key === "createdBy" || key === "created_by") {
      docVal = doc.createdBy || doc.created_by || doc.createdBy?._id || doc.createdBy?.id;
    } else if (key === "playlistId" || key === "playlist_id") {
      docVal = doc.playlistId || doc.playlist_id;
    } else if (docVal === undefined) {
      if (key === "user" || key === "institute") {
        docVal = doc.institute_id || doc.institute || doc.user;
      } else if (key === "batch") {
        docVal = doc.batch_id || doc.batch;
      } else if (key === "student") {
        docVal = doc.student_id || doc.student;
      } else if (key === "batches") {
        docVal = doc.batch_ids || doc.batches;
      } else if (key === "students") {
        docVal = doc.student_ids || doc.students;
      } else if (key === "teacher") {
        docVal = doc.teacher_id || doc.teacher;
      } else if (key === "teachers") {
        docVal = doc.teacher_ids || doc.teachers;
      } else if (key === "assignedBatches" || key === "assigned_batches") {
        docVal = doc.assigned_batches || doc.assignedBatches;
      }
    }

    docVal = cleanValue(docVal);

    if (val === null) {
      if (docVal !== null && docVal !== undefined) return false;
    } else if (val instanceof Date) {
      if (!docVal || new Date(docVal).getTime() !== val.getTime()) return false;
    } else if (typeof val === "object" && val !== null && !Array.isArray(val)) {
      for (const [op, opVal] of Object.entries(val)) {
        const cleanOpVal = cleanValue(opVal);
        if (op === "$in" && Array.isArray(cleanOpVal)) {
          if (Array.isArray(docVal)) {
            const intersected = docVal.some(item => cleanOpVal.map(String).includes(String(cleanValue(item))));
            if (!intersected) return false;
          } else {
            if (!cleanOpVal.map(String).includes(String(docVal))) return false;
          }
        } else if (op === "$nin" && Array.isArray(cleanOpVal)) {
          if (Array.isArray(docVal)) {
            const intersected = docVal.some(item => cleanOpVal.map(String).includes(String(cleanValue(item))));
            if (intersected) return false;
          } else {
            if (cleanOpVal.map(String).includes(String(docVal))) return false;
          }
        } else if (op === "$regex") {
          const opt = val.$options || "i";
          const re = new RegExp(opVal, opt);
          if (!re.test(String(docVal || ""))) return false;
        } else if (op === "$gte") {
          const docTime = new Date(docVal).getTime();
          const cleanTime = new Date(cleanOpVal).getTime();
          if (!isNaN(docTime) && !isNaN(cleanTime)) {
            if (!(docTime >= cleanTime)) return false;
          } else if (!(docVal >= cleanOpVal)) return false;
        } else if (op === "$lte") {
          const docTime = new Date(docVal).getTime();
          const cleanTime = new Date(cleanOpVal).getTime();
          if (!isNaN(docTime) && !isNaN(cleanTime)) {
            if (!(docTime <= cleanTime)) return false;
          } else if (!(docVal <= cleanOpVal)) return false;
        } else if (op === "$gt") {
          const docTime = new Date(docVal).getTime();
          const cleanTime = new Date(cleanOpVal).getTime();
          if (!isNaN(docTime) && !isNaN(cleanTime)) {
            if (!(docTime > cleanTime)) return false;
          } else if (!(docVal > cleanOpVal)) return false;
        } else if (op === "$lt") {
          const docTime = new Date(docVal).getTime();
          const cleanTime = new Date(cleanOpVal).getTime();
          if (!isNaN(docTime) && !isNaN(cleanTime)) {
            if (!(docTime < cleanTime)) return false;
          } else if (!(docVal < cleanOpVal)) return false;
        } else if (op === "$ne") {
          if (String(docVal) === String(cleanOpVal)) return false;
        }
      }
    } else if (Array.isArray(val)) {
      if (Array.isArray(docVal)) {
        const intersected = docVal.some(item => val.map(String).includes(String(cleanValue(item))));
        if (!intersected) return false;
      } else {
        if (!val.map(String).includes(String(docVal))) return false;
      }
    } else {
      if (Array.isArray(docVal)) {
        if (!docVal.map(item => String(cleanValue(item))).includes(String(val))) return false;
      } else {
        if (String(docVal) !== String(val)) {
        if (key === "teacher") {
          const teachersArr = Array.isArray(doc.teacher_ids || doc.teachers) ? (doc.teacher_ids || doc.teachers) : [];
          if (teachersArr.map(item => String(cleanValue(item))).includes(String(val))) {
            continue;
          }
        }
        return false;
      }
      }
    }
  }
  return true;
}

function applyUpdateJson(doc, update) {
  const payload = update.$set ? update.$set : update;
  for (const [key, val] of Object.entries(payload)) {
    if (key.startsWith("$")) continue;
    doc[key] = val;
    if (key === "institute_id") {
      doc.user = val;
      doc.institute = val;
    }
    if (key === "batch_id") doc.batch = val;
    if (key === "teacher_id") doc.teacher = val;
    if (key === "student_id") doc.student = val;
  }
  doc.updatedAt = new Date().toISOString();
  if (doc.updated_at) doc.updated_at = doc.updatedAt;
  return doc;
}

const camelToSnake = (str) => {
  if (str === "_id") return "id";
  if (str === "user") return "institute_id";
  if (str === "institute") return "institute_id";
  if (str === "organization") return "organization_id";
  if (str === "organizationId") return "organization_id";
  if (str === "parentInstitute") return "parent_institute";
  if (str === "isHeadquarters") return "is_headquarters";
  if (str === "branchCode") return "branch_code";
  if (str === "batch") return "batch_id";
  if (str === "teacher") return "teacher_id";
  if (str === "student") return "student_id";
  if (str === "password") return "password_hash";
  if (str === "pdfUrl") return "file_url";
  if (str === "pdfPublicId") return "pdf_public_id";
  if (str === "students") return "student_ids";
  if (str === "batches") return "batch_ids";
  if (str === "teachers") return "teacher_ids";
  if (str === "assignedBatches") return "assigned_batches";
  if (str === "staffRole") return "staff_role";
  if (str === "allowedFeatures") return "allowed_features";
  if (str === "lastActiveDateIST" || str === "lastActiveDateIst") return "last_active_date_ist";
  return str.replace(/[A-Z]/g, letter => `_${letter.toLowerCase()}`);
};

const snakeToCamel = (str) => {
  if (str === "id") return "_id";
  if (str === "file_url") return "pdfUrl";
  if (str === "student_ids") return "students";
  if (str === "batch_ids") return "batches";
  if (str === "teacher_ids") return "teachers";
  if (str === "assigned_batches") return "assignedBatches";
  if (str === "staff_role") return "staffRole";
  if (str === "allowed_features") return "allowedFeatures";
  if (str === "playlist_id") return "playlistId";
  if (str === "video_id") return "video";
  if (str === "organization_id") return "organization";
  if (str === "parent_institute") return "parentInstitute";
  if (str === "is_headquarters") return "isHeadquarters";
  if (str === "branch_code") return "branchCode";
  if (str === "last_active_date_ist") return "lastActiveDateIST";
  return str.replace(/_([a-z])/g, (_, letter) => letter.toUpperCase());
};

const KNOWN_MISSING_COLUMNS = new Map([
  ["notes", new Set(["created_by", "user"])],
  ["test_marks", new Set(["enrollment_number"])],
  ["institutes", new Set(["registration_source", "is_direct_registration"])]
]);

export function recordMissingColumn(tableName, badCol) {
  if (!tableName || !badCol) return;
  if (!KNOWN_MISSING_COLUMNS.has(tableName)) {
    KNOWN_MISSING_COLUMNS.set(tableName, new Set());
  }
  const set = KNOWN_MISSING_COLUMNS.get(tableName);
  if (!set.has(badCol)) {
    set.add(badCol);
    console.debug(`[SupabaseModel] Cached missing column "${badCol}" on table "${tableName}".`);
  }
}

export function stripKnownMissingColumns(tableName, filterOrPayload) {
  if (!filterOrPayload || typeof filterOrPayload !== "object") return filterOrPayload;
  const missingCols = KNOWN_MISSING_COLUMNS.get(tableName);
  if (!missingCols || missingCols.size === 0) return filterOrPayload;

  for (const badCol of missingCols) {
    const matchKey = Object.keys(filterOrPayload).find(k => k === badCol || camelToSnake(k) === badCol);
    if (matchKey) {
      delete filterOrPayload[matchKey];
    }
    if (Array.isArray(filterOrPayload.$or)) {
      filterOrPayload.$or = filterOrPayload.$or.filter(item => {
        return !Object.keys(item).some(k => k === badCol || camelToSnake(k) === badCol);
      });
      if (filterOrPayload.$or.length === 0) {
        delete filterOrPayload.$or;
      }
    }
    if (Array.isArray(filterOrPayload.$and)) {
      filterOrPayload.$and = filterOrPayload.$and.filter(item => {
        return !Object.keys(item).some(k => k === badCol || camelToSnake(k) === badCol);
      });
      if (filterOrPayload.$and.length === 0) {
        delete filterOrPayload.$and;
      }
    }
  }
  return filterOrPayload;
}

const STUDENT_NON_COLUMN_KEYS = [
  "custom_fields", "customFields",
  "archived_individually", "archivedIndividually",
  "archived_by_batch", "archivedByBatch",
  "batch_ids", "batches",
  "paid_amount", "paidAmount",
  "pending_amount", "pendingAmount",
  "payment_history", "paymentHistory",
  "attendance_records", "attendanceRecords",
  "attendance_summary", "attendanceSummary",
  "ai_consent_granted", "aiConsentGranted",
  "whatsapp_consent_granted", "whatsappConsentGranted",
  "date_of_birth", "dateOfBirth",
  "is_minor", "isMinor",
  "parent_consent_status", "parentConsentStatus",
  "parent_consent_phone", "parentConsentPhone",
  "parent_consent_email", "parentConsentEmail",
  "parent_consent_at", "parentConsentAt",
  "parent_consent_method", "parentConsentMethod",
  "parent_consent_version", "parentConsentVersion",
];

function stripStudentNonColumnFields(payload) {
  if (!payload || typeof payload !== "object") return payload;
  for (const key of STUDENT_NON_COLUMN_KEYS) {
    delete payload[key];
  }
  // Guarantee parent_name and parent_phone are never null to satisfy PostgreSQL NOT NULL constraints
  if (!payload.parent_name && !payload.parentName) {
    payload.parent_name = "Parent";
  }
  if (payload.parent_phone === undefined || payload.parent_phone === null) {
    payload.parent_phone = payload.parentPhone || "";
  }
  if (payload.due_date === "" || payload.dueDate === "") {
    payload.due_date = null;
    payload.dueDate = null;
  }
  if (payload.joined_on === "" || payload.joinedOn === "") {
    payload.joined_on = null;
    payload.joinedOn = null;
  }
  return payload;
}

class SupabaseDocument {
  constructor(tableName, data, modelInstance) {
    Object.defineProperty(this, "_tableName", {
      value: tableName,
      enumerable: false,
      writable: true,
      configurable: true,
    });
    Object.defineProperty(this, "_model", {
      value: modelInstance,
      enumerable: false,
      writable: true,
      configurable: true,
    });

    if (!data || typeof data !== "object") {
      this._id = null;
      return;
    }

    // Map database 'id' or primary key 'agent_id' to mongoose '_id'
    if (data.id && !data._id) {
      this._id = data.id;
    } else if (data.agent_id && !data._id) {
      this._id = data.agent_id;
    } else if (data.agentId && !data._id) {
      this._id = data.agentId;
    }

    // Automatically parse dates and expose camelCase aliases for all snake_case properties
    for (const key of Object.keys(data)) {
      let val = data[key];
      // Convert date/timestamp strings to Date objects
      if (
        typeof val === "string" &&
        (key.endsWith("_at") ||
          key.endsWith("_date") ||
          key === "joined_on" ||
          key === "due_date" ||
          /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}/.test(val))
      ) {
        val = new Date(val);
      }

      this[key] = val;
      const camelKey = snakeToCamel(key);
      if (camelKey !== key) {
        this[camelKey] = val;
      }
    }

    // Expose relational compatibility aliases
    if (data.institute_id !== undefined) {
      this.user = data.institute_id;
      this.institute = data.institute_id;
    }
    if (data.batch_id !== undefined) this.batch = data.batch_id;
    if (data.teacher_id !== undefined) this.teacher = data.teacher_id;
    if (data.student_id !== undefined) this.student = data.student_id;
    if (data.password_hash !== undefined) this.password = data.password_hash;
    if (data.file_url !== undefined) this.pdfUrl = data.file_url;
    if (data.student_ids !== undefined) this.students = data.student_ids;
    if (data.batch_ids !== undefined) this.batches = data.batch_ids;
    if (data.ticket_number !== undefined) this.ticketNumber = data.ticket_number;
    if (data.folder_id !== undefined) {
      this.folder = data.folder_id;
      this.folder_id = data.folder_id;
    }
    if (data.test_series_id !== undefined) {
      this.testSeries = data.test_series_id;
      this.test_series_id = data.test_series_id;
    }
    if (data.created_by !== undefined) {
      this.createdBy = data.created_by;
      this.created_by = data.created_by;
    }
    if (data.ai_analysis !== undefined) {
      this.aiAnalysis = data.ai_analysis;
      this.ai_analysis = data.ai_analysis;
    }

    if (data.organization_id !== undefined || data.organization !== undefined) {
      this.organization = data.organization_id || data.organization;
      this.organization_id = data.organization_id || data.organization;
    }
    if (data.parent_institute !== undefined || data.parentInstitute !== undefined) {
      this.parentInstitute = data.parent_institute || data.parentInstitute;
      this.parent_institute = data.parent_institute || data.parentInstitute;
    }
    if (data.is_headquarters !== undefined || data.isHeadquarters !== undefined) {
      this.isHeadquarters = Boolean(data.is_headquarters ?? data.isHeadquarters);
      this.is_headquarters = Boolean(data.is_headquarters ?? data.isHeadquarters);
    }
    if (data.branch_code !== undefined || data.branchCode !== undefined) {
      this.branchCode = data.branch_code || data.branchCode || "";
      this.branch_code = data.branch_code || data.branchCode || "";
    }

    if (tableName === "user_branch_memberships") {
      this.user = data.user_id || data.userId || data.user || this.user;
      this.userId = this.user;
      this.user_id = this.user;
      this.institute = data.institute_id || data.instituteId || data.institute || this.institute;
      this.instituteId = this.institute;
      this.institute_id = this.institute;
      this.organization = data.organization_id || data.organizationId || data.organization || this.organization;
      this.organizationId = this.organization;
      this.organization_id = this.organization;
      this.role = data.role || this.role || "staff";
    }

    if (tableName === "organizations") {
      this.ownerUser = data.owner_user || data.ownerUser || data.owner || this.ownerUser;
      this.owner_user = this.ownerUser;
    }

    if (tableName === "direct_registrations") {
      this.aiEnabled = data.ai_enabled !== undefined ? Boolean(data.ai_enabled) : (data.aiEnabled !== undefined ? Boolean(data.aiEnabled) : true);
      this.aiStudentEnabled = Boolean(data.ai_student_enabled ?? data.aiStudentEnabled);
      this.recordedLecturesFeatureEnabled = data.recorded_lectures_feature_enabled !== undefined ? Boolean(data.recorded_lectures_feature_enabled) : (data.recordedLecturesFeatureEnabled !== undefined ? Boolean(data.recordedLecturesFeatureEnabled) : true);
      this.releaseVideosFeatureEnabled = data.release_videos_feature_enabled !== undefined ? Boolean(data.release_videos_feature_enabled) : (data.releaseVideosFeatureEnabled !== undefined ? Boolean(data.releaseVideosFeatureEnabled) : true);
      this.quizFeatureEnabled = data.quiz_feature_enabled !== undefined ? Boolean(data.quiz_feature_enabled) : (data.quizFeatureEnabled !== undefined ? Boolean(data.quizFeatureEnabled) : true);
      this.testSeriesFeatureEnabled = Boolean(data.test_series_feature_enabled ?? data.testSeriesFeatureEnabled);
      this.brandingEnabled = data.branding_enabled !== undefined ? Boolean(data.branding_enabled) : (data.brandingEnabled !== undefined ? Boolean(data.brandingEnabled) : true);
      this.maxVideoStorageGb = Number(data.max_video_storage_gb ?? data.maxVideoStorageGb ?? 5);
    }

    if (tableName === "whatsapp_logs") {
      this.recipient = data.recipient || data.to || this.to || "";
      this.to = this.recipient;
      this.messageText = data.message_text || data.messageText || data.message || this.messageText || "";
      this.message_text = this.messageText;
      this.msgType = data.msg_type || data.msgType || this.msgType || "custom";
      this.msg_type = this.msgType;
    }

    if (tableName === "institutes" && this._id) {
      const metadata = readInstitutesMetadata();
      const meta = metadata[this._id] || {};
      this.flexibleDueDate = meta.flexibleDueDate ?? this.flexibleDueDate ?? false;
      this.flexible_due_date = this.flexibleDueDate;
      this.leadApiKey = meta.leadApiKey ?? this.leadApiKey ?? "";
      this.lead_api_key = this.leadApiKey;
      this.subscriptionHistory = meta.subscriptionHistory ?? this.subscriptionHistory ?? [];
      this.subscription_history = this.subscriptionHistory;
      this.studentCustomFields = meta.studentCustomFields ?? this.studentCustomFields ?? [];
      this.student_custom_fields = this.studentCustomFields;
      this.studentPortalEnabled = meta.studentPortalEnabled ?? this.studentPortalEnabled ?? true;
      const rawBal = data.wallet_balance ?? data.walletbalance ?? data.walletBalance;
      if (rawBal !== undefined && rawBal !== null && !isNaN(Number(rawBal))) {
        this.walletBalance = Number(rawBal);
      } else if (meta.walletBalance !== undefined && meta.walletBalance !== null && !isNaN(Number(meta.walletBalance))) {
        this.walletBalance = Number(meta.walletBalance);
      } else {
        this.walletBalance = this.walletBalance ?? 0;
      }
      this.wallet_balance = this.walletBalance;

      const rawRate = data.per_message_charge ?? data.permessagecharge ?? data.perMessageCharge;
      if (rawRate !== undefined && rawRate !== null && !isNaN(Number(rawRate))) {
        this.perMessageCharge = Number(rawRate);
      } else if (meta.perMessageCharge !== undefined && meta.perMessageCharge !== null && !isNaN(Number(meta.perMessageCharge))) {
        this.perMessageCharge = Number(meta.perMessageCharge);
      } else {
        this.perMessageCharge = this.perMessageCharge ?? 0.25;
      }
      this.per_message_charge = this.perMessageCharge;

      // AI Fields
      this.aiEnabled = (data.ai_enabled ?? data.aiEnabled ?? meta.aiEnabled) === true;
      this.ai_enabled = this.aiEnabled;
      this.aiStudentEnabled = (data.ai_student_enabled ?? data.aiStudentEnabled ?? meta.aiStudentEnabled) === true;
      this.ai_student_enabled = this.aiStudentEnabled;

      const rawAiBal = data.ai_wallet_balance ?? data.aiwalletbalance ?? data.aiWalletBalance;
      if (rawAiBal !== undefined && rawAiBal !== null && !isNaN(Number(rawAiBal))) {
        this.aiWalletBalance = Number(rawAiBal);
      } else if (meta.aiWalletBalance !== undefined && meta.aiWalletBalance !== null && !isNaN(Number(meta.aiWalletBalance))) {
        this.aiWalletBalance = Number(meta.aiWalletBalance);
      } else {
        this.aiWalletBalance = this.aiWalletBalance ?? 0;
      }
      this.ai_wallet_balance = this.aiWalletBalance;

      this.aiCreditsPerRupee = Number(data.ai_credits_per_rupee ?? data.aiCreditsPerRupee ?? meta.aiCreditsPerRupee ?? this.aiCreditsPerRupee ?? 10);
      this.ai_credits_per_rupee = this.aiCreditsPerRupee;

      this.aiQueryRate = Number(data.ai_query_rate ?? meta.aiQueryRate ?? this.aiQueryRate ?? 0.20);
      this.ai_query_rate = this.aiQueryRate;
      this.aiVisionRate = Number(data.ai_vision_rate ?? meta.aiVisionRate ?? this.aiVisionRate ?? 0.50);
      this.ai_vision_rate = this.aiVisionRate;
      this.aiQuizRate = Number(data.ai_quiz_rate ?? meta.aiQuizRate ?? this.aiQuizRate ?? 0.40);
      this.ai_quiz_rate = this.aiQuizRate;
      this.aiDoubtRate = Number(data.ai_doubt_rate ?? meta.aiDoubtRate ?? this.aiDoubtRate ?? 0.25);
      this.ai_doubt_rate = this.aiDoubtRate;

      this.upiId = data.upi_id ?? data.upiId ?? meta.upiId ?? this.upiId ?? "";
      this.upi_id = this.upiId;
      this.absentContactPhone = data.absent_contact_phone ?? data.absentContactPhone ?? meta.absentContactPhone ?? this.absentContactPhone ?? "";
      this.absent_contact_phone = this.absentContactPhone;
      this.whatsappSettings = meta.whatsappSettings ?? this.whatsappSettings ?? {
        absentAlertsEnabled: false,
        feeRemindersEnabled: false,
        feeReminderDaysBefore: 3,
        customMessageTemplate: "Dear Parent, your child {studentName} was marked absent on {date}.",
        feeReminderTemplate: "Dear {parentName}, this is a friendly reminder that INR {pendingAmount} is outstanding for student {studentName}'s tuition fee. Due date: {dueDate}. Thank you!",
        sendCredentialsEnabled: false
      };
      this.whatsapp_settings = this.whatsappSettings;
      this.createdBy = data.created_by || meta.createdBy || meta.salesPerson || this.createdBy || null;
      this.salesPerson = this.createdBy;
      this.createdByName = data.created_by_name || meta.createdByName || meta.staffName || this.createdByName || "";
      this.staffName = this.createdByName;
      this.brandingEnabled = (data.branding_enabled !== undefined && data.branding_enabled !== null)
        ? Boolean(data.branding_enabled)
        : (meta.brandingEnabled ?? this.brandingEnabled ?? false);
      this.branding_enabled = this.brandingEnabled;
      this.themeColor = (data.theme_color !== undefined && data.theme_color !== null && data.theme_color !== "")
        ? data.theme_color
        : (meta.themeColor ?? this.themeColor ?? "#4C3FBE");
      this.theme_color = this.themeColor;
      this.logoUrl = (data.logo_url !== undefined && data.logo_url !== null)
        ? data.logo_url
        : (meta.logoUrl ?? this.logoUrl ?? null);
      this.logo_url = this.logoUrl;
      this.maxVideoStorageGb = Number(data.max_video_storage_gb ?? meta.maxVideoStorageGb ?? this.maxVideoStorageGb ?? 50);
      this.max_video_storage_gb = this.maxVideoStorageGb;
      this.testSeriesFeatureEnabled = Boolean(data.test_series_feature_enabled ?? meta.testSeriesFeatureEnabled ?? this.testSeriesFeatureEnabled ?? false);
      this.test_series_feature_enabled = this.testSeriesFeatureEnabled;
      this.quizFeatureEnabled = data.quiz_feature_enabled !== undefined
        ? Boolean(data.quiz_feature_enabled)
        : (meta.quizFeatureEnabled !== undefined
            ? Boolean(meta.quizFeatureEnabled)
            : (this.quizFeatureEnabled !== undefined ? Boolean(this.quizFeatureEnabled) : true));
      this.quiz_feature_enabled = this.quizFeatureEnabled;
      const isTrial = (data.subscription_plan || meta.subscriptionPlan || this.subscriptionPlan) === "trial";
      this.subscriptionPaymentStatus = data.subscription_payment_status || meta.subscriptionPaymentStatus || (isTrial ? "paid" : "unpaid");
      this.subscription_payment_status = this.subscriptionPaymentStatus;
      this.subscriptionPaymentLink = data.subscription_payment_link || meta.subscriptionPaymentLink || null;
      this.subscription_payment_link = this.subscriptionPaymentLink;
      this.subscriptionOrderId = data.subscription_order_id || meta.subscriptionOrderId || null;
      this.subscription_order_id = this.subscriptionOrderId;
      this.subscriptionPaidAt = data.subscription_paid_at || meta.subscriptionPaidAt || null;
      this.subscription_paid_at = this.subscriptionPaidAt;
      this.subscriptionPaidAmount = Number(data.subscription_paid_amount ?? meta.subscriptionPaidAmount ?? 0);
      this.subscription_paid_amount = this.subscriptionPaidAmount;
      this.payoutApprovalStatus = data.payout_approval_status || meta.payoutApprovalStatus || "pending";
      this.payout_approval_status = this.payoutApprovalStatus;
      this.payoutApprovedAt = data.payout_approved_at || meta.payoutApprovedAt || null;
      this.payout_approved_at = this.payoutApprovedAt;
      this.payoutApprovedBy = data.payout_approved_by || meta.payoutApprovedBy || null;
      this.payout_approved_by = this.payoutApprovedBy;
      this.registrationSource = data.registration_source || meta.registrationSource || (data.created_by_name === "direct_registration" ? "direct" : (this.registrationSource || "admin"));
      this.registration_source = this.registrationSource;
      this.isDirectRegistration = meta.isDirectRegistration ?? (this.registrationSource === "direct");
      this.is_direct_registration = this.isDirectRegistration;
      this.studentDashboardType = data.student_dashboard_type || data.studentDashboardType || meta.studentDashboardType || meta.student_dashboard_type || "new";
      this.student_dashboard_type = this.studentDashboardType;
    }

    if (tableName === "students" && this._id) {
      const metadata = readStudentMetadata();
      const meta = metadata[this._id] || {};
      this.dashboardType = data.dashboard_type || data.dashboardType || meta.dashboardType || meta.dashboard_type || "new";
      this.dashboard_type = this.dashboardType;
      this.customFields = meta.customFields ?? this.customFields ?? {};
      this.custom_fields = this.customFields;
      // Restore batches from metadata (since batch_ids column may not exist in Supabase)
      if (meta.batches && meta.batches.length > 0) {
        this.batches = meta.batches;
      } else if (!this.batches || this.batches.length === 0) {
        // Fallback: if no batches in metadata, default to [batch_id]
        this.batches = this.batch ? [this.batch] : [];
      }
      if (this.totalFees === undefined || this.totalFees === null) {
        if (meta.totalFees !== undefined) this.totalFees = meta.totalFees;
      }
      if (this.paidAmount === undefined || this.paidAmount === null) {
        if (meta.paidAmount !== undefined) this.paidAmount = meta.paidAmount;
      }
      if (this.pendingAmount === undefined || this.pendingAmount === null) {
        if (meta.pendingAmount !== undefined) this.pendingAmount = meta.pendingAmount;
      }
      if (!this.feePlanType) {
        if (meta.feePlanType !== undefined) this.feePlanType = meta.feePlanType;
      }
      if (this.due_date || this.dueDate) {
        this.dueDate = this.due_date || this.dueDate;
        this.due_date = this.dueDate;
        // Sync metadata with database value
        if (metadata[this._id]) metadata[this._id].dueDate = this.dueDate;
      } else if (meta.dueDate) {
        this.dueDate = meta.dueDate;
        this.due_date = meta.dueDate;
      }
      if (!this.paymentHistory || this.paymentHistory.length === 0) {
        if (meta.paymentHistory !== undefined) this.paymentHistory = meta.paymentHistory;
      }
      if (meta.profilePicture !== undefined) this.profilePicture = meta.profilePicture;
      if (meta.archivedIndividually !== undefined) this.archivedIndividually = meta.archivedIndividually;
      if (meta.archivedByBatch !== undefined) this.archivedByBatch = meta.archivedByBatch;
      if (meta.isArchived !== undefined && (this.isArchived === undefined || this.isArchived === null)) {
        this.isArchived = meta.isArchived;
        this.is_archived = meta.isArchived;
      }
    }

    if (tableName === "batches" && this._id) {
      const metadata = readBatchesMetadata();
      const meta = metadata[this._id] || {};
      this.status = meta.status ?? this.status ?? "active";
      this.session = this.session ?? meta.session ?? "";
      const metaTeachers = Array.isArray(meta.teachers) ? meta.teachers : [];
      const dataTeachers = Array.isArray(data.teacher_ids || data.teachers) ? (data.teacher_ids || data.teachers) : [];
      if (dataTeachers.length > 0) {
        this.teachers = dataTeachers;
      } else if (metaTeachers.length > 0) {
        this.teachers = metaTeachers;
      } else if (this.teacher) {
        this.teachers = [this.teacher];
      } else {
        this.teachers = [];
      }
    }

    if (tableName === "users" && this._id) {
      const metadata = readUserMetadata();
      const meta = metadata[this._id] || {};
      const rawPayout = data.payout_config ?? data.payoutconfig ?? data.payoutConfig ?? meta.payoutConfig;
      if (rawPayout) {
        this.payoutConfig = typeof rawPayout === "string" ? JSON.parse(rawPayout) : rawPayout;
      }
      this.payout_config = this.payoutConfig;

      const rawAiAccess = data.ai_access_enabled ?? data.aiAccessEnabled ?? meta.aiAccessEnabled;
      this.aiAccessEnabled = rawAiAccess !== undefined
        ? (rawAiAccess === true || rawAiAccess === "true" || rawAiAccess === 1)
        : (this.role === "teacher" ? false : true);
      this.ai_access_enabled = this.aiAccessEnabled;
      const rawStudentAi = data.allow_student_ai_doubt_solver ?? data.allowStudentAiDoubtSolver ?? meta.allowStudentAiDoubtSolver;
      this.allowStudentAiDoubtSolver = rawStudentAi !== undefined ? (rawStudentAi === true || rawStudentAi === "true" || rawStudentAi === 1) : true;
      this.allow_student_ai_doubt_solver = this.allowStudentAiDoubtSolver;

      const rawActivity = data.activity ?? meta.activity;
      if (rawActivity) {
        this.activity = typeof rawActivity === "string" ? JSON.parse(rawActivity) : rawActivity;
      } else {
        this.activity = [];
      }
      this.assignedBatches = Array.isArray(data.assigned_batches || data.assignedBatches)
        ? (data.assigned_batches || data.assignedBatches)
        : (Array.isArray(meta.assignedBatches) ? meta.assignedBatches : []);
      this.salary = Number(data.salary ?? meta.salary ?? 0);
      this.staffRole = data.staff_role || data.staffRole || meta.staffRole || (this.role === "receptionist" ? "Receptionist" : "Teacher");
      this.allowedFeatures = Array.isArray(data.allowed_features || data.allowedFeatures)
        ? (data.allowed_features || data.allowedFeatures)
        : (Array.isArray(meta.allowedFeatures) ? meta.allowedFeatures : []);
    }

    if (tableName === "sales_leads" && this._id) {
      const metadata = readLeadsMetadata();
      const meta = metadata[this._id] || {};
      if (this.state === undefined || this.state === null || this.state === "") {
        this.state = data.state || meta.state || "";
      }
      if (this.district === undefined || this.district === null || this.district === "") {
        this.district = data.district || meta.district || this.city || "";
      }
      if (this.address === undefined || this.address === null || this.address === "") {
        this.address = data.address || meta.address || "";
      }
      this.googleBusinessLink = data.google_business_link || meta.googleBusinessLink || this.googleBusinessLink || "";
      this.addedBy = data.added_by || meta.addedBy || this.addedBy || null;
      this.addedByName = data.added_by_name || meta.addedByName || this.addedByName || "";
    }

    if (tableName === "error_logs") {
      const ctx = (typeof data.context === "object" && data.context !== null) ? data.context : {};
      this.level = data.level || ctx.level || "error";
      this.category = data.category || ctx.category || "System Error";
      this.userName = data.userName || ctx.userName || ctx.name || "Unknown";
      this.userEmail = data.userEmail || ctx.userEmail || ctx.email || "N/A";
      this.userPhone = data.userPhone || ctx.userPhone || ctx.phone || "N/A";
      this.userRole = data.userRole || ctx.userRole || ctx.role || "user";
      this.instituteName = data.instituteName || ctx.instituteName || ctx.institute || "General System";
      this.metadata = ctx.metadata || data.metadata || {};
      this.isRead = ctx.isRead !== undefined ? ctx.isRead : (data.isRead !== undefined ? data.isRead : false);
      this.stack = data.stack || ctx.stack || "";
      this.message = data.message || ctx.message || "";
      this.createdAt = data.created_at || data.createdAt || new Date();
      this.context = ctx;
    }
  }

  async save() {
    if (MISSING_TABLES.has(this._tableName)) {
      const fallbackData = readFallbackData(this._tableName);
      const index = fallbackData.findIndex(doc => String(doc.id) === String(this._id) || String(doc._id) === String(this._id));
      const plainObj = this.toObject();
      if (index !== -1) {
        fallbackData[index] = { ...fallbackData[index], ...plainObj };
      } else {
        fallbackData.push(plainObj);
      }
      writeFallbackData(this._tableName, fallbackData);
      return this;
    }

    if (this._tableName === "error_logs") {
      const ctx = {
        level: this.level || "error",
        category: this.category || "System Error",
        userName: this.userName || "Unknown",
        userEmail: this.userEmail || "N/A",
        userPhone: this.userPhone || "N/A",
        userRole: this.userRole || "user",
        instituteName: this.instituteName || "General System",
        metadata: this.metadata || {},
        isRead: this.isRead ?? false,
        ...(typeof this.context === "object" && this.context !== null ? this.context : {})
      };
      const targetId = this._id || this.id;
      const dbPayload = {
        message: String(this.message || "Unknown error"),
        stack: String(this.stack || this.metadata?.stack || ""),
        context: ctx
      };
      if (targetId && /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/.test(String(targetId))) {
        dbPayload.id = targetId;
        const { data, error } = await this._model.supabase
          .from("error_logs")
          .update(dbPayload)
          .eq("id", dbPayload.id)
          .select()
          .maybeSingle();
        if (error && (error.code === "PGRST205" || error.code === "42P01" || (error.message && (error.message.includes("schema cache") || error.message.includes("relation"))))) {
          MISSING_TABLES.add(this._tableName);
          const fallbackData = readFallbackData(this._tableName);
          if (!this._id && !this.id) {
            this._id = crypto.randomUUID();
            this.id = this._id;
          }
          const plainObj = typeof this.toObject === "function" ? this.toObject() : { ...this };
          const idx = fallbackData.findIndex(doc => (doc[pKeyCol] && doc[pKeyCol] === pKeyVal) || doc.id === this._id || doc._id === this._id);
          if (idx !== -1) {
            fallbackData[idx] = { ...fallbackData[idx], ...plainObj };
          } else {
            fallbackData.push(plainObj);
          }
          writeFallbackData(this._tableName, fallbackData);
          return this;
        }

        if (error) throw error;
        if (data) Object.assign(this, data);
        return this;
      } else {
        dbPayload.id = crypto.randomUUID();
        const { data, error } = await this._model.supabase
          .from("error_logs")
          .insert(dbPayload)
          .select()
          .maybeSingle();
        if (error && (error.code === "PGRST205" || error.code === "42P01" || (error.message && (error.message.includes("schema cache") || error.message.includes("relation"))))) {
          MISSING_TABLES.add(this._tableName);
          const fallbackData = readFallbackData(this._tableName);
          if (!this._id && !this.id) {
            this._id = crypto.randomUUID();
            this.id = this._id;
          }
          const plainObj = typeof this.toObject === "function" ? this.toObject() : { ...this };
          const idx = fallbackData.findIndex(doc => (doc[pKeyCol] && doc[pKeyCol] === pKeyVal) || doc.id === this._id || doc._id === this._id);
          if (idx !== -1) {
            fallbackData[idx] = { ...fallbackData[idx], ...plainObj };
          } else {
            fallbackData.push(plainObj);
          }
          writeFallbackData(this._tableName, fallbackData);
          return this;
        }

        if (error) throw error;
        if (data) {
          Object.assign(this, data);
          this._id = data.id;
          this.id = data.id;
        }
        return this;
      }
    }

    if (this._tableName === "test_marks") {
      const realId = String(this.id).split("_")[0];
      const studentUuid = this.student || String(this.id).split("_")[1];
      
      const { data: testRow } = await this._model.supabase
        .from("test_marks")
        .select("*")
        .eq("id", realId)
        .maybeSingle();

      const newMarksMap = { ...(testRow?.marks || {}), [studentUuid]: Number(this.score || 0) };
      
      const dbPayload = {
        test_name: this.title,
        max_marks: Number(this.totalMarks || 100),
        test_date: this.examDate ? new Date(this.examDate).toISOString().substring(0, 10) : new Date().toISOString().substring(0, 10),
        marks: newMarksMap
      };

      const { error } = await this._model.supabase
        .from("test_marks")
        .update(dbPayload)
        .eq("id", realId);

      if (error) throw error;
      return this;
    }

    if (this.batch !== undefined) {
      const bVal = (this.batch?._id || this.batch?.id || (typeof this.batch === "string" ? this.batch : null));
      if (bVal) {
        this.batch_id = toValidUUID(bVal);
      }
    }
    if (this.teacher !== undefined) {
      const tVal = (this.teacher?._id || this.teacher?.id || (typeof this.teacher === "string" ? this.teacher : null));
      if (tVal) {
        this.teacher_id = toValidUUID(tVal);
      }
    }
    if (this.user !== undefined) {
      const uVal = (this.user?._id || this.user?.id || (typeof this.user === "string" ? this.user : null));
      if (uVal) {
        this.institute_id = toValidUUID(uVal);
      }
    }
    if (this.institute !== undefined) {
      const iVal = (this.institute?._id || this.institute?.id || (typeof this.institute === "string" ? this.institute : null));
      if (iVal) {
        this.institute_id = toValidUUID(iVal);
      }
    }

    const payload = {};
    for (const key of Object.keys(this)) {
      if (key.startsWith("_")) continue;
      // Skip fields that are populated objects
      if (typeof this[key] === "object" && this[key] !== null && this[key]._tableName) {
        continue;
      }
      
      const dbKey = camelToSnake(key);
      payload[dbKey] = this[key];
    }

    if (this._tableName === "institutes") {
      delete payload.flexible_due_date;
      delete payload.lead_api_key;
      delete payload.subscription_history;
      delete payload.student_custom_fields;
      delete payload.student_portal_enabled;
      delete payload.whatsapp_settings;
      delete payload.whatsappSettings;
      delete payload.staff_name;
      delete payload.staffName;
      delete payload.registration_source;
      delete payload.registrationSource;
      delete payload.is_direct_registration;
      delete payload.isDirectRegistration;
      if (this.brandingEnabled !== undefined) payload.branding_enabled = Boolean(this.brandingEnabled);
      if (this.logoUrl !== undefined) payload.logo_url = this.logoUrl;
      if (this.themeColor !== undefined) payload.theme_color = this.themeColor;
    }

    if (this._tableName === "users") {
      delete payload.is_trial_registration;
      delete payload.isTrialRegistration;
      delete payload.trial_registration_id;
      delete payload.trialRegistrationId;
      if (payload.institute !== undefined || payload.institute_id !== undefined) {
        const rawInst = payload.institute_id || payload.institute;
        payload.institute_id = rawInst ? toValidUUID(rawInst) : null;
        delete payload.institute;
      }
    }

    if (this._tableName === "students") {
      stripStudentNonColumnFields(payload);
    }

    if (this._tableName === "batches") {
      delete payload.status;
    }

    if (this._tableName === "test_series") {
      if (payload.institute !== undefined || payload.institute_id !== undefined) {
        const rawInst = payload.institute_id || payload.institute;
        payload.institute_id = rawInst ? toValidUUID(rawInst) : null;
        delete payload.institute;
      }
      if (payload.folder !== undefined || payload.folder_id !== undefined) {
        const f = payload.folder_id || payload.folder;
        payload.folder_id = f ? toValidUUID(f) : null;
        delete payload.folder;
      }
      if (payload.created_by !== undefined || payload.createdBy !== undefined) {
        const cb = payload.created_by || payload.createdBy;
        payload.created_by = cb ? toValidUUID(cb) : null;
        delete payload.createdBy;
      }
    }

    if (this._tableName === "test_series_folders") {
      if (payload.institute !== undefined || payload.institute_id !== undefined) {
        payload.institute_id = toValidUUID(payload.institute_id || payload.institute);
        delete payload.institute;
      }
      if (payload.created_by !== undefined || payload.createdBy !== undefined) {
        const cb = payload.created_by || payload.createdBy;
        payload.created_by = cb ? toValidUUID(cb) : null;
        delete payload.createdBy;
      }
      if (payload.parent_folder !== undefined || payload.parentFolder !== undefined) {
        const pf = payload.parent_folder || payload.parentFolder;
        payload.parent_folder = pf ? toValidUUID(pf) : null;
        delete payload.parentFolder;
      }
    }

    if (this._tableName === "institute_test_series") {
      if (payload.institute !== undefined || payload.institute_id !== undefined) {
        payload.institute_id = toValidUUID(payload.institute_id || payload.institute);
        delete payload.institute;
      }
      if (payload.test_series !== undefined || payload.test_series_id !== undefined || payload.testSeries !== undefined) {
        const ts = payload.test_series_id || payload.test_series || payload.testSeries;
        payload.test_series_id = toValidUUID(ts);
        delete payload.test_series;
        delete payload.testSeries;
      }
      if (payload.assigned_by !== undefined || payload.assignedBy !== undefined) {
        const ab = payload.assigned_by || payload.assignedBy;
        payload.assigned_by = ab ? toValidUUID(ab) : null;
        delete payload.assignedBy;
      }
    }

    if (this._tableName === "test_series_attempts") {
      if (payload.institute !== undefined || payload.institute_id !== undefined) {
        payload.institute_id = toValidUUID(payload.institute_id || payload.institute);
        delete payload.institute;
      }
      if (payload.test_series !== undefined || payload.test_series_id !== undefined || payload.testSeries !== undefined) {
        const ts = payload.test_series_id || payload.test_series || payload.testSeries;
        payload.test_series_id = toValidUUID(ts);
        delete payload.test_series;
        delete payload.testSeries;
      }
      if (payload.student !== undefined || payload.student_id !== undefined) {
        payload.student_id = toValidUUID(payload.student_id || payload.student);
        delete payload.student;
      }
      if (payload.batch !== undefined || payload.batch_id !== undefined) {
        const b = payload.batch_id || payload.batch;
        payload.batch_id = b ? toValidUUID(b) : null;
        delete payload.batch;
      }
    }

    if (this._tableName === "support_tickets") {
      if (typeof payload.ticket_number === "string") {
        const numOnly = parseInt(payload.ticket_number.replace(/\D/g, ""), 10);
        if (!isNaN(numOnly)) {
          payload.ticket_number = numOnly;
        } else {
          delete payload.ticket_number;
        }
      }
      if (payload.ticket_number === undefined || payload.ticket_number === null) {
        delete payload.ticket_number;
      }
      if (payload.institute_id === "" || payload.institute_id === undefined) {
        payload.institute_id = null;
      } else if (payload.institute_id) {
        payload.institute_id = toValidUUID(payload.institute_id);
      }
      if (!payload.user_id || payload.user_id === "anonymous") {
        payload.user_id = toValidUUID("anonymous");
      } else {
        payload.user_id = toValidUUID(payload.user_id);
      }
    }

    if (this._tableName === "direct_registrations") {
      if (this.aiEnabled !== undefined) payload.ai_enabled = Boolean(this.aiEnabled);
      if (this.aiStudentEnabled !== undefined) payload.ai_student_enabled = Boolean(this.aiStudentEnabled);
      if (this.recordedLecturesFeatureEnabled !== undefined) payload.recorded_lectures_feature_enabled = Boolean(this.recordedLecturesFeatureEnabled);
      if (this.releaseVideosFeatureEnabled !== undefined) payload.release_videos_feature_enabled = Boolean(this.releaseVideosFeatureEnabled);
      if (this.quizFeatureEnabled !== undefined) payload.quiz_feature_enabled = Boolean(this.quizFeatureEnabled);
      if (this.testSeriesFeatureEnabled !== undefined) payload.test_series_feature_enabled = Boolean(this.testSeriesFeatureEnabled);
      if (this.brandingEnabled !== undefined) payload.branding_enabled = Boolean(this.brandingEnabled);
      if (this.maxVideoStorageGb !== undefined) payload.max_video_storage_gb = Number(this.maxVideoStorageGb);
    }

    if (this._tableName === "user_branch_memberships") {
      const uId = this.user || this.userId || this.user_id;
      const instId = this.institute || this.instituteId || this.institute_id;
      const orgId = this.organization || this.organizationId || this.organization_id;
      if (uId) payload.user_id = toValidUUID(uId);
      if (instId) payload.institute_id = toValidUUID(instId);
      if (orgId) payload.organization_id = toValidUUID(orgId);
    }

    if (this._tableName === "organizations") {
      const oUser = this.ownerUser || this.owner_user || this.owner;
      if (oUser) payload.owner_user = toValidUUID(oUser);
    }

    const isAgentStateTable = this._tableName === "agent_state_configs";
    const pKeyCol = isAgentStateTable ? "agent_id" : "id";
    const pKeyVal = isAgentStateTable
      ? (this.agent_id || this.agentId || this._id)
      : (this._id || payload.id);

    if (pKeyVal) {
      if (isAgentStateTable) {
        payload.agent_id = pKeyVal;
        delete payload.id;
      } else {
        payload.id = pKeyVal;
      }
    }

    if (pKeyVal) {
      // Update
      stripKnownMissingColumns(this._tableName, payload);
      let attempt = 0;
      while (attempt < 5) {
        const { data, error } = await this._model.supabase
          .from(this._tableName)
          .update(payload)
          .eq(pKeyCol, pKeyVal)
          .select()
          .maybeSingle();

        if (error && error.message) {
          let badCol = null;
          if (error.message.includes("does not exist")) {
            const match = error.message.match(/column "([^"]+)"/);
            if (match) badCol = match[1];
          } else if (error.code === "PGRST204" || error.message.includes("Could not find the") || error.message.includes("schema cache")) {
            const match = error.message.match(/Could not find the '([^']+)' column/);
            if (match) badCol = match[1];
          }

          if (badCol) {
            recordMissingColumn(this._tableName, badCol);
            delete payload[badCol];
            attempt++;
            continue;
          }

          if (this._tableName === "users" && (error.code === "23503" || (error.message && error.message.includes("users_institute_id_fkey")))) {
            console.warn("[SupabaseModel] users_institute_id_fkey on update. Setting institute_id to null and retrying...");
            payload.institute_id = null;
            delete payload.institute;
            attempt++;
            continue;
          }
        }

        if (error && (error.code === "PGRST205" || error.code === "42P01" || (error.message && (error.message.includes("schema cache") || error.message.includes("relation"))))) {
          MISSING_TABLES.add(this._tableName);
          const fallbackData = readFallbackData(this._tableName);
          if (!this._id && !this.id) {
            this._id = crypto.randomUUID();
            this.id = this._id;
          }
          const plainObj = typeof this.toObject === "function" ? this.toObject() : { ...this };
          const idx = fallbackData.findIndex(doc => (doc[pKeyCol] && doc[pKeyCol] === pKeyVal) || doc.id === this._id || doc._id === this._id);
          if (idx !== -1) {
            fallbackData[idx] = { ...fallbackData[idx], ...plainObj };
          } else {
            fallbackData.push(plainObj);
          }
          writeFallbackData(this._tableName, fallbackData);
          return this;
        }

        if (error) throw error;
        if (data) Object.assign(this, data);
        break;
      }
      if (this._tableName === "institutes" && this._id) {
        const metadata = readInstitutesMetadata();
        metadata[this._id] = {
          ...(metadata[this._id] || {}),
          flexibleDueDate: this.flexibleDueDate ?? false,
          leadApiKey: this.leadApiKey ?? "",
          subscriptionHistory: this.subscriptionHistory ?? [],
          studentCustomFields: this.studentCustomFields ?? [],
          studentPortalEnabled: this.studentPortalEnabled ?? true,
          walletBalance: this.walletBalance ?? 0,
          perMessageCharge: this.perMessageCharge ?? 0.25,
          aiEnabled: this.aiEnabled ?? false,
          aiStudentEnabled: this.aiStudentEnabled ?? false,
          aiWalletBalance: this.aiWalletBalance ?? 0,
          aiCreditsPerRupee: this.aiCreditsPerRupee ?? 10,
          aiQueryRate: this.aiQueryRate ?? 0.20,
          aiVisionRate: this.aiVisionRate ?? 0.50,
          aiQuizRate: this.aiQuizRate ?? 0.40,
          aiDoubtRate: this.aiDoubtRate ?? 0.25,
          upiId: this.upiId ?? "",
          whatsappSettings: this.whatsappSettings ?? {},
          createdBy: this.createdBy ?? metadata[this._id]?.createdBy ?? null,
          createdByName: this.createdByName ?? metadata[this._id]?.createdByName ?? "",
          salesPerson: this.salesPerson ?? metadata[this._id]?.salesPerson ?? null,
          staffName: this.staffName ?? metadata[this._id]?.staffName ?? "",
          brandingEnabled: this.brandingEnabled ?? metadata[this._id]?.brandingEnabled ?? false,
          themeColor: this.themeColor ?? metadata[this._id]?.themeColor ?? "#6366f1",
          logoUrl: this.logoUrl ?? metadata[this._id]?.logoUrl ?? null,
          maxVideoStorageGb: this.maxVideoStorageGb ?? metadata[this._id]?.maxVideoStorageGb ?? 50,
          testSeriesFeatureEnabled: this.testSeriesFeatureEnabled ?? metadata[this._id]?.testSeriesFeatureEnabled ?? false,
          quizFeatureEnabled: this.quizFeatureEnabled !== undefined ? Boolean(this.quizFeatureEnabled) : (metadata[this._id]?.quizFeatureEnabled ?? true),
          subscriptionPaymentStatus: this.subscriptionPaymentStatus ?? metadata[this._id]?.subscriptionPaymentStatus ?? "unpaid",
          subscriptionPaymentLink: this.subscriptionPaymentLink ?? metadata[this._id]?.subscriptionPaymentLink ?? null,
          subscriptionOrderId: this.subscriptionOrderId ?? metadata[this._id]?.subscriptionOrderId ?? null,
          subscriptionPaidAt: this.subscriptionPaidAt ?? metadata[this._id]?.subscriptionPaidAt ?? null,
          subscriptionPaidAmount: this.subscriptionPaidAmount ?? metadata[this._id]?.subscriptionPaidAmount ?? 0,
          payoutApprovalStatus: this.payoutApprovalStatus ?? metadata[this._id]?.payoutApprovalStatus ?? "pending",
          payoutApprovedAt: this.payoutApprovedAt ?? metadata[this._id]?.payoutApprovedAt ?? null,
          payoutApprovedBy: this.payoutApprovedBy ?? metadata[this._id]?.payoutApprovedBy ?? null,
          absentContactPhone: this.absentContactPhone ?? metadata[this._id]?.absentContactPhone ?? "",
          registrationSource: this.registrationSource ?? metadata[this._id]?.registrationSource ?? "admin",
          isDirectRegistration: this.isDirectRegistration ?? metadata[this._id]?.isDirectRegistration ?? false,
          studentDashboardType: this.studentDashboardType ?? metadata[this._id]?.studentDashboardType ?? "new",
        };
        writeInstitutesMetadata(metadata);
      }
      if (this._tableName === "students" && this._id) {
        const metadata = readStudentMetadata();
        metadata[this._id] = {
          ...(metadata[this._id] || {}),
          customFields: this.customFields ?? metadata[this._id]?.customFields ?? {},
          batches: this.batches ?? metadata[this._id]?.batches ?? [],
          profilePicture: this.profilePicture ?? metadata[this._id]?.profilePicture ?? "",
          totalFees: this.totalFees ?? metadata[this._id]?.totalFees ?? 0,
          paidAmount: this.paidAmount ?? metadata[this._id]?.paidAmount ?? 0,
          pendingAmount: this.pendingAmount ?? metadata[this._id]?.pendingAmount ?? 0,
          feePlanType: this.feePlanType ?? metadata[this._id]?.feePlanType ?? "monthly",
          dueDate: this.dueDate ?? metadata[this._id]?.dueDate ?? "",
          paymentHistory: this.paymentHistory ?? metadata[this._id]?.paymentHistory ?? [],
          archivedIndividually: this.archivedIndividually ?? metadata[this._id]?.archivedIndividually ?? false,
          archivedByBatch: this.archivedByBatch !== undefined ? this.archivedByBatch : (metadata[this._id]?.archivedByBatch ?? null),
          isArchived: this.isArchived !== undefined ? Boolean(this.isArchived) : (metadata[this._id]?.isArchived ?? false),
          dashboardType: this.dashboardType ?? metadata[this._id]?.dashboardType ?? "new",
        };
        writeStudentMetadata(metadata);
      }
      if (this._tableName === "batches" && this._id) {
        const metadata = readBatchesMetadata();
        metadata[this._id] = {
          ...(metadata[this._id] || {}),
          status: this.status ?? "active",
          session: this.session ?? metadata[this._id]?.session ?? "",
          teachers: Array.isArray(this.teachers) ? this.teachers : (this.teacher ? [this.teacher] : [])
        };
        writeBatchesMetadata(metadata);
      }

      if (this._tableName === "test_marks" && this._id) {
        const metadata = readTestsMetadata();
        const realId = String(this._id).split("_")[0];
        metadata[realId] = {
          ...(metadata[realId] || {}),
          subject: this.subject ?? metadata[realId]?.subject ?? "",
          testType: this.testType ?? metadata[realId]?.testType ?? "",
          chapter: this.chapter ?? metadata[realId]?.chapter ?? ""
        };
        writeTestsMetadata(metadata);
      }
      if (this._tableName === "users" && this._id) {
        const metadata = readUserMetadata();
        metadata[this._id] = {
          ...(metadata[this._id] || {}),
          payoutConfig: this.payoutConfig ?? metadata[this._id]?.payoutConfig ?? null,
          aiAccessEnabled: this.aiAccessEnabled ?? metadata[this._id]?.aiAccessEnabled ?? (this.role === "teacher" ? false : true),
          activity: this.activity ?? metadata[this._id]?.activity ?? [],
          assignedBatches: Array.isArray(this.assignedBatches) ? this.assignedBatches : (metadata[this._id]?.assignedBatches || []),
          salary: this.salary !== undefined ? Number(this.salary) : (metadata[this._id]?.salary ?? 0),
          staffRole: this.staffRole || metadata[this._id]?.staffRole || (this.role === "receptionist" ? "Receptionist" : "Teacher"),
          allowedFeatures: Array.isArray(this.allowedFeatures) ? this.allowedFeatures : (metadata[this._id]?.allowedFeatures || []),
        };
        writeUserMetadata(metadata);
      }
      if (this._tableName === "sales_leads" && this._id) {
        const metadata = readLeadsMetadata();
        metadata[this._id] = {
          ...(metadata[this._id] || {}),
          state: this.state ?? metadata[this._id]?.state ?? "",
          district: this.district ?? metadata[this._id]?.district ?? "",
          address: this.address ?? metadata[this._id]?.address ?? "",
          googleBusinessLink: this.googleBusinessLink ?? metadata[this._id]?.googleBusinessLink ?? "",
          addedBy: this.addedBy ?? metadata[this._id]?.addedBy ?? null,
          addedByName: this.addedByName ?? metadata[this._id]?.addedByName ?? "",
        };
        writeLeadsMetadata(metadata);
      }
      syncVideoFallback(this);
      return this;
    } else {
      // Insert
      if (this._tableName === "agent_state_configs") {
        payload.agent_id = this.agent_id || this.agentId || this._id;
        delete payload.id;
      }
      stripKnownMissingColumns(this._tableName, payload);
      let attempt = 0;
      while (attempt < 5) {
        const { data, error } = await this._model.supabase
          .from(this._tableName)
          .insert(payload)
          .select()
          .maybeSingle();

        if (error && error.message) {
          let badCol = null;
          if (error.message.includes("does not exist")) {
            const match = error.message.match(/column "([^"]+)"/);
            if (match) badCol = match[1];
          } else if (error.code === "PGRST204" || error.message.includes("Could not find the") || error.message.includes("schema cache")) {
            const match = error.message.match(/Could not find the '([^']+)' column/);
            if (match) badCol = match[1];
          }

          if (badCol) {
            recordMissingColumn(this._tableName, badCol);
            delete payload[badCol];
            attempt++;
            continue;
          }

          if (this._tableName === "users" && (error.code === "23503" || (error.message && error.message.includes("users_institute_id_fkey")))) {
            console.warn("[SupabaseModel] users_institute_id_fkey on update. Setting institute_id to null and retrying...");
            payload.institute_id = null;
            delete payload.institute;
            attempt++;
            continue;
          }
        }

        if (error && (error.code === "PGRST205" || error.code === "42P01" || (error.message && (error.message.includes("schema cache") || error.message.includes("relation"))))) {
          MISSING_TABLES.add(this._tableName);
          const fallbackData = readFallbackData(this._tableName);
          if (!this._id && !this.id) {
            this._id = crypto.randomUUID();
            this.id = this._id;
          }
          const plainObj = typeof this.toObject === "function" ? this.toObject() : { ...this };
          const idx = fallbackData.findIndex(doc => (doc[pKeyCol] && doc[pKeyCol] === pKeyVal) || doc.id === this._id || doc._id === this._id);
          if (idx !== -1) {
            fallbackData[idx] = { ...fallbackData[idx], ...plainObj };
          } else {
            fallbackData.push(plainObj);
          }
          writeFallbackData(this._tableName, fallbackData);
          return this;
        }

        if (error) throw error;
        if (data) {
          Object.assign(this, data);
          this._id = data.id;
        }
        break;
      }
      if (this._tableName === "institutes" && this._id) {
        const metadata = readInstitutesMetadata();
        metadata[this._id] = {
          ...(metadata[this._id] || {}),
          flexibleDueDate: this.flexibleDueDate ?? false,
          leadApiKey: this.leadApiKey ?? "",
          subscriptionHistory: this.subscriptionHistory ?? [],
          studentCustomFields: this.studentCustomFields ?? [],
          studentPortalEnabled: this.studentPortalEnabled ?? true,
          walletBalance: this.walletBalance ?? 0,
          perMessageCharge: this.perMessageCharge ?? 0.25,
          aiEnabled: this.aiEnabled ?? false,
          aiStudentEnabled: this.aiStudentEnabled ?? false,
          aiWalletBalance: this.aiWalletBalance ?? 0,
          aiCreditsPerRupee: this.aiCreditsPerRupee ?? 10,
          aiQueryRate: this.aiQueryRate ?? 0.20,
          aiVisionRate: this.aiVisionRate ?? 0.50,
          aiQuizRate: this.aiQuizRate ?? 0.40,
          aiDoubtRate: this.aiDoubtRate ?? 0.25,
          whatsappSettings: this.whatsappSettings ?? {},
          createdBy: this.createdBy ?? metadata[this._id]?.createdBy ?? null,
          createdByName: this.createdByName ?? metadata[this._id]?.createdByName ?? "",
          salesPerson: this.salesPerson ?? metadata[this._id]?.salesPerson ?? null,
          staffName: this.staffName ?? metadata[this._id]?.staffName ?? "",
          brandingEnabled: this.brandingEnabled ?? metadata[this._id]?.brandingEnabled ?? false,
          themeColor: this.themeColor ?? metadata[this._id]?.themeColor ?? "#6366f1",
          logoUrl: this.logoUrl ?? metadata[this._id]?.logoUrl ?? null,
          maxVideoStorageGb: this.maxVideoStorageGb ?? metadata[this._id]?.maxVideoStorageGb ?? 50,
          testSeriesFeatureEnabled: this.testSeriesFeatureEnabled ?? metadata[this._id]?.testSeriesFeatureEnabled ?? false,
          quizFeatureEnabled: this.quizFeatureEnabled !== undefined ? Boolean(this.quizFeatureEnabled) : (metadata[this._id]?.quizFeatureEnabled ?? true),
          subscriptionPaymentStatus: this.subscriptionPaymentStatus ?? metadata[this._id]?.subscriptionPaymentStatus ?? "unpaid",
          subscriptionPaymentLink: this.subscriptionPaymentLink ?? metadata[this._id]?.subscriptionPaymentLink ?? null,
          subscriptionOrderId: this.subscriptionOrderId ?? metadata[this._id]?.subscriptionOrderId ?? null,
          subscriptionPaidAt: this.subscriptionPaidAt ?? metadata[this._id]?.subscriptionPaidAt ?? null,
          subscriptionPaidAmount: this.subscriptionPaidAmount ?? metadata[this._id]?.subscriptionPaidAmount ?? 0,
          payoutApprovalStatus: this.payoutApprovalStatus ?? metadata[this._id]?.payoutApprovalStatus ?? "pending",
          payoutApprovedAt: this.payoutApprovedAt ?? metadata[this._id]?.payoutApprovedAt ?? null,
          payoutApprovedBy: this.payoutApprovedBy ?? metadata[this._id]?.payoutApprovedBy ?? null,
          absentContactPhone: this.absentContactPhone ?? metadata[this._id]?.absentContactPhone ?? "",
          registrationSource: this.registrationSource ?? metadata[this._id]?.registrationSource ?? "admin",
          isDirectRegistration: this.isDirectRegistration ?? metadata[this._id]?.isDirectRegistration ?? false,
          studentDashboardType: this.studentDashboardType ?? metadata[this._id]?.studentDashboardType ?? "new",
        };
        writeInstitutesMetadata(metadata);
      }
      if (this._tableName === "students" && this._id) {
        const metadata = readStudentMetadata();
        metadata[this._id] = {
          ...(metadata[this._id] || {}),
          customFields: this.customFields ?? {},
          batches: this.batches ?? [],
          dashboardType: this.dashboardType ?? metadata[this._id]?.dashboardType ?? "new",
        };
        writeStudentMetadata(metadata);
      }
      if (this._tableName === "batches" && this._id) {
        const metadata = readBatchesMetadata();
        metadata[this._id] = {
          ...(metadata[this._id] || {}),
          status: this.status ?? "active",
          session: this.session ?? metadata[this._id]?.session ?? ""
        };
        writeBatchesMetadata(metadata);
      }
      if (this._tableName === "users" && this._id) {
        const metadata = readUserMetadata();
        metadata[this._id] = {
          ...(metadata[this._id] || {}),
          payoutConfig: this.payoutConfig ?? metadata[this._id]?.payoutConfig ?? null,
          aiAccessEnabled: this.aiAccessEnabled ?? metadata[this._id]?.aiAccessEnabled ?? (this.role === "teacher" ? false : true),
          activity: this.activity ?? metadata[this._id]?.activity ?? [],
        };
        writeUserMetadata(metadata);
      }
      if (this._tableName === "sales_leads" && this._id) {
        const metadata = readLeadsMetadata();
        metadata[this._id] = {
          ...(metadata[this._id] || {}),
          state: this.state ?? metadata[this._id]?.state ?? "",
          district: this.district ?? metadata[this._id]?.district ?? "",
          address: this.address ?? metadata[this._id]?.address ?? "",
          googleBusinessLink: this.googleBusinessLink ?? metadata[this._id]?.googleBusinessLink ?? "",
          addedBy: this.addedBy ?? metadata[this._id]?.addedBy ?? null,
          addedByName: this.addedByName ?? metadata[this._id]?.addedByName ?? "",
        };
        writeLeadsMetadata(metadata);
      }
      syncVideoFallback(this);
      return this;
    }
  }

  get _doc() {
    return this.toObject();
  }

  toObject() {
    const obj = {};
    for (const key of Object.keys(this)) {
      if (key.startsWith("_")) continue;
      obj[key] = this[key];
    }
    if (this._id && !obj._id) obj._id = this._id;
    if (this._id && !obj.id) obj.id = this._id;
    return obj;
  }

  toJSON() {
    return this.toObject();
  }
}

class SupabaseQuery {
  constructor(modelInstance, queryType, args) {
    this.model = modelInstance;
    this.queryType = queryType;
    this.args = args;
    this.selectFields = null;
    this.sortFields = null;
    this.limitVal = null;
    this.skipVal = null;
    this.populateFields = [];
    this._skipStudentRecords = false;
  }

  skipRecords() {
    this._skipStudentRecords = true;
    return this;
  }

  select(fields) {
    this.selectFields = fields;
    return this;
  }

  sort(fields) {
    this.sortFields = fields;
    return this;
  }

  limit(val) {
    this.limitVal = val;
    return this;
  }

  skip(val) {
    this.skipVal = val;
    return this;
  }

  populate(fields, selectFields) {
    this.populateFields.push({ fields, selectFields });
    return this;
  }

  lean() {
    return this;
  }

  async exec() {
    const tableName = this.model.tableName;

    // Security guard: findById with invalid or missing ID must immediately return null
    if (this.queryType === "findById") {
      const rawArg = this.args[0];
      const targetId = (typeof rawArg === "object" && rawArg !== null) ? (rawArg._id ?? rawArg.id) : rawArg;
      if (
        targetId === null ||
        targetId === undefined ||
        targetId === "" ||
        targetId === "[object Object]" ||
        targetId === "null" ||
        targetId === "undefined"
      ) {
        return null;
      }
    }

    if (this.queryType === "findOneAndUpdate") {
      const filter = this.args[0] || {};
      const update = this.args[1] || {};
      const options = this.args[2] || {};

      if (MISSING_TABLES.has(tableName)) {
        const fallbackData = readFallbackData(tableName);
        const index = fallbackData.findIndex(doc => matchFilter(doc, filter));
        if (index === -1) return null;

        const updated = applyUpdateJson(fallbackData[index], update);
        writeFallbackData(tableName, fallbackData);
        const doc = new SupabaseDocument(tableName, updated, this.model);
        await this.resolvePopulations([doc]);
        return doc;
      }

      const payload = update.$set ? update.$set : update;
      const dbPayload = {};
      for (const [key, val] of Object.entries(payload)) {
        if (key.startsWith("$")) continue;
        const dbKey = camelToSnake(key);
        dbPayload[dbKey] = val;
      }

      if (tableName === "students") {
        stripStudentNonColumnFields(dbPayload);
      }

      if (tableName === "user_branch_memberships") {
        const uId = payload.user || payload.userId || payload.user_id || dbPayload.user_id;
        const instId = payload.institute || payload.instituteId || payload.institute_id || dbPayload.institute_id;
        const orgId = payload.organization || payload.organizationId || payload.organization_id || dbPayload.organization_id;
        if (uId) dbPayload.user_id = toValidUUID(uId);
        if (instId) dbPayload.institute_id = toValidUUID(instId);
        if (orgId) dbPayload.organization_id = toValidUUID(orgId);
      }

      if (tableName === "organizations") {
        const oUser = payload.ownerUser || payload.owner_user || payload.owner || dbPayload.owner_user;
        if (oUser) dbPayload.owner_user = toValidUUID(oUser);
      }

      const uuidPayloadKeys = ["id", "institute_id", "created_by", "batch_id", "teacher_id", "student_id", "user_id", "parent_admin", "admin_user", "test_series_id", "organization_id", "organization", "parent_institute", "owner_user"];
      for (const key of uuidPayloadKeys) {
        if (key in dbPayload) {
          if (dbPayload[key] === "" || dbPayload[key] === undefined || dbPayload[key] === "null") {
            dbPayload[key] = null;
          } else if (dbPayload[key] && typeof dbPayload[key] === "string") {
            const isUuid = /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/.test(dbPayload[key]);
            if (!isUuid) {
              dbPayload[key] = toValidUUID(dbPayload[key]);
            }
          }
        }
      }

      let updateQuery = this.model.supabase.from(tableName).update(dbPayload);
      updateQuery = this.model.applyFilters(updateQuery, filter);
      const { data, error } = await updateQuery.select();

      if (error && (error.code === "PGRST205" || error.code === "42P01" || (error.message && (error.message.includes("schema cache") || error.message.includes("relation"))))) {
        console.warn(`Table "${tableName}" does not exist in DB, ignoring findOneAndUpdate.`);
        return null;
      }
      if (error) throw error;

      const row = data?.[0];
      if (!row) return null;

      if (tableName === "batches" && row && row.id) {
        const metadata = readBatchesMetadata();
        metadata[row.id] = {
          ...(metadata[row.id] || {}),
          status: row.status ?? "active",
          session: row.session ?? metadata[row.id]?.session ?? ""
        };
        writeBatchesMetadata(metadata);
      }

      const doc = new SupabaseDocument(tableName, row, this.model);
      await this.resolvePopulations([doc]);
      return doc;
    }

    if (MISSING_TABLES.has(tableName)) {
      const fallbackData = readFallbackData(tableName);
      const currentFilter = { ...(this.args[0] || {}) };
      let filtered = fallbackData.filter(doc => matchFilter(doc, currentFilter));

      // Sort
      if (this.sortFields) {
        let field = typeof this.sortFields === "string" ? this.sortFields.replace(/^-/, "") : Object.keys(this.sortFields)[0];
        if (field === "createdAt") field = "created_at";
        if (field === "updatedAt") field = "updated_at";
        
        const desc = typeof this.sortFields === "string" ? this.sortFields.startsWith("-") : this.sortFields[field] === -1;
        filtered.sort((a, b) => {
          const valA = a[field] !== undefined ? a[field] : a._id;
          const valB = b[field] !== undefined ? b[field] : b._id;
          if (valA < valB) return desc ? 1 : -1;
          if (valA > valB) return desc ? -1 : 1;
          return 0;
        });
      }

      // Skip
      if (this.skipVal !== null && this.skipVal > 0) {
        filtered = filtered.slice(this.skipVal);
      }

      // Limit
      if (this.limitVal !== null) {
        filtered = filtered.slice(0, this.limitVal);
      }

      const docs = filtered.map(row => new SupabaseDocument(tableName, row, this.model));
      await this.resolvePopulations(docs);

      if (this.queryType === "findOne" || this.queryType === "findById") {
        return docs[0] || null;
      }
      return docs;
    }

    let attempt = 0;
    const initialFilter = JSON.parse(JSON.stringify(this.args[0] || {}));
    const currentFilter = { ...(this.args[0] || {}) };

    if (tableName === "institutes" && (currentFilter.leadApiKey || currentFilter.lead_api_key)) {
      const keyToFind = currentFilter.leadApiKey || currentFilter.lead_api_key;
      const metadata = readInstitutesMetadata();
      const instId = Object.keys(metadata).find(id => metadata[id].leadApiKey === keyToFind);
      if (instId) {
        currentFilter.id = instId;
        delete currentFilter.leadApiKey;
        delete currentFilter.lead_api_key;
      }
    }

    if (tableName === "institutes") {
      // Strip metadata-backed institute fields from SQL filter so first cold query never short-circuits to []
      delete currentFilter.registrationSource;
      delete currentFilter.registration_source;
      delete currentFilter.isDirectRegistration;
      delete currentFilter.is_direct_registration;
    }

    for (const key of ["user", "institute", "institute_id", "instituteId"]) {
      if (currentFilter[key] && typeof currentFilter[key] === "string" && /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/.test(currentFilter[key])) {
        const lookupId = currentFilter[key];
        const cachedEntry = _userInstituteIdCache.get(lookupId);
        if (cachedEntry && Date.now() - cachedEntry.ts < _USER_INST_CACHE_TTL_MS) {
          if (cachedEntry.instituteId) {
            currentFilter[key] = cachedEntry.instituteId;
          }
        } else {
          const { data: userData } = await this.model.supabase
            .from("users")
            .select("institute_id")
            .eq("id", lookupId)
            .maybeSingle();
          const resolvedInstId = userData?.institute_id || null;
          if (_userInstituteIdCache.size > 1000) _userInstituteIdCache.clear();
          _userInstituteIdCache.set(lookupId, { instituteId: resolvedInstId, ts: Date.now() });
          if (resolvedInstId) {
            currentFilter[key] = resolvedInstId;
          }
        }
      }
    }
    stripKnownMissingColumns(tableName, currentFilter);
    // Determine safe SQL column projection when caller provided explicit inclusion .select(...)
    let selectClause = "*";
    let selectExcludesRecords = false;
    if (this.selectFields && tableName !== "test_marks") {
      try {
        let tokens = [];
        let hasExclusion = false;
        if (typeof this.selectFields === "string") {
          tokens = this.selectFields.trim().split(/\s+/).filter(Boolean);
          hasExclusion = tokens.some((t) => t.startsWith("-"));
        } else if (typeof this.selectFields === "object") {
          for (const [k, v] of Object.entries(this.selectFields)) {
            if (v === 0 || v === false) hasExclusion = true;
            else if (v) tokens.push(k);
          }
        }
        if (!hasExclusion && tokens.length > 0) {
          const lowerSet = new Set(tokens.map((t) => t.replace(/^\+/, "").toLowerCase()));
          if (
            !lowerSet.has("paymenthistory") &&
            !lowerSet.has("payments") &&
            !lowerSet.has("attendancerecords") &&
            !lowerSet.has("attendance")
          ) {
            selectExcludesRecords = true;
          }
          const hasDotOrVirtual = tokens.some((t) => t.includes(".") || t === "paymentHistory" || t === "attendanceRecords");
          if (!hasDotOrVirtual && (!this.populateFields || this.populateFields.length === 0)) {
            const missingCols = KNOWN_MISSING_COLUMNS.get(tableName);
            const cols = new Set(["id"]);
            for (const rawTok of tokens) {
              const clean = rawTok.replace(/^\+/, "");
              if (clean === "_id" || clean === "id") continue;
              const snake = camelToSnake(clean);
              if (missingCols && (missingCols.has(snake) || missingCols.has(clean))) continue;
              cols.add(snake);
            }
            if (cols.size > 0) {
              selectClause = Array.from(cols).join(",");
            }
          }
        }
      } catch (_) {
        selectClause = "*";
      }
    }

    while (attempt < 5) {
      let query = this.model.supabase.from(tableName).select(selectClause);
      query = this.model.applyFilters(query, currentFilter);

      if (this.sortFields) {
        const missingCols = KNOWN_MISSING_COLUMNS.get(tableName);
        if (typeof this.sortFields === "string") {
          const parts = this.sortFields.split(" ");
          for (const part of parts) {
            const descending = part.startsWith("-");
            const field = descending ? part.substring(1) : part;
            const dbSortField = camelToSnake(field);
            if (missingCols && (missingCols.has(dbSortField) || missingCols.has(field))) continue;
            query = query.order(dbSortField, { ascending: !descending });
          }
        } else if (typeof this.sortFields === "object") {
          for (const [key, val] of Object.entries(this.sortFields)) {
            const dbSortField = camelToSnake(key);
            if (missingCols && (missingCols.has(dbSortField) || missingCols.has(key))) continue;
            query = query.order(dbSortField, { ascending: val !== -1 });
          }
        }
      }

      if (this.skipVal !== null && this.skipVal > 0) {
        const from = this.skipVal;
        const to = this.limitVal !== null ? (from + this.limitVal - 1) : 50000;
        query = query.range(from, to);
      } else if (this.limitVal !== null) {
        query = query.limit(this.limitVal);
      }

      if (this.queryType === "findOne" || this.queryType === "findById") {
        let finalQuery = query;
        if (tableName === "test_marks" && currentFilter._id && String(currentFilter._id).includes("_")) {
          const [realId] = String(currentFilter._id).split("_");
          finalQuery = this.model.supabase.from(tableName).select("*").eq("id", realId);
        }

        const { data, error } = await finalQuery.limit(1);
        if (error && (error.code === "PGRST205" || error.code === "42P01" || (error.message && (error.message.includes("schema cache") || error.message.includes("relation"))))) {
          MISSING_TABLES.add(tableName);
          console.warn(`Table "${tableName}" does not exist in DB, falling back to local storage.`);
          const fallbackData = readFallbackData(tableName);
          const found = fallbackData.find(row => matchFilter(row, currentFilter));
          return found ? new SupabaseDocument(tableName, found, this.model) : null;
        }
        if (error && error.message && error.message.includes("does not exist")) {
          if (selectClause !== "*") {
            selectClause = "*";
            attempt++;
            continue;
          }
          const match = error.message.match(/column "?([^"\s]+)"?/i);
          if (match && match[1]) {
            let badCol = match[1];
            if (badCol.includes(".")) {
              badCol = badCol.split(".")[1];
            }
            recordMissingColumn(tableName, badCol);
            let removedFromSort = false;
            if (this.sortFields) {
              if (typeof this.sortFields === "object") {
                for (const key of Object.keys(this.sortFields)) {
                  if (camelToSnake(key) === badCol || key === badCol) {
                    delete this.sortFields[key];
                    removedFromSort = true;
                  }
                }
              } else if (typeof this.sortFields === "string") {
                const parts = this.sortFields.split(" ").filter(p => {
                  const f = p.startsWith("-") ? p.substring(1) : p;
                  return camelToSnake(f) !== badCol && f !== badCol;
                });
                this.sortFields = parts.join(" ");
                removedFromSort = true;
              }
            }

            let filterKey = Object.keys(currentFilter).find(k => camelToSnake(k) === badCol);
            if (filterKey) {
              delete currentFilter[filterKey];
              if (Object.keys(currentFilter).length === 0 && Object.keys(initialFilter).length > 0) {
                return null;
              }
              attempt++;
              continue;
            }
            if (currentFilter.$or && Array.isArray(currentFilter.$or)) {
              currentFilter.$or = currentFilter.$or.filter(item => {
                return !Object.keys(item).some(k => camelToSnake(k) === badCol);
              });
              if (currentFilter.$or.length === 0) {
                delete currentFilter.$or;
                return null;
              }
              attempt++;
              continue;
            }
            if (removedFromSort) {
              attempt++;
              continue;
            }
          }
        }
        if (error && (error.code === "PGRST205" || error.code === "42P01" || (error.message && (error.message.includes("schema cache") || error.message.includes("relation"))))) {
          MISSING_TABLES.add(this._tableName);
          const fallbackData = readFallbackData(this._tableName);
          if (!this._id && !this.id) {
            this._id = crypto.randomUUID();
            this.id = this._id;
          }
          const plainObj = typeof this.toObject === "function" ? this.toObject() : { ...this };
          const idx = fallbackData.findIndex(doc => (doc[pKeyCol] && doc[pKeyCol] === pKeyVal) || doc.id === this._id || doc._id === this._id);
          if (idx !== -1) {
            fallbackData[idx] = { ...fallbackData[idx], ...plainObj };
          } else {
            fallbackData.push(plainObj);
          }
          writeFallbackData(this._tableName, fallbackData);
          return this;
        }

        if (error) throw error;
        const row = data?.[0];
        if (!row) return null;

        let targetRow = row;
        if (tableName === "test_marks") {
          const studentUuid = currentFilter.student || (currentFilter._id && String(currentFilter._id).includes("_") ? String(currentFilter._id).split("_")[1] : Object.keys(row.marks || {})[0]);
          if (!studentUuid) return null;
          const testMeta = readTestsMetadata()[row.id] || {};
          const bracketSubject = row.test_name && row.test_name.includes("(") && row.test_name.includes(")") ? row.test_name.split("(").pop().replace(")", "").trim() : "";
          const rawStScore = row.marks?.[studentUuid];
          const isStAbsent = rawStScore === -1 || Number(rawStScore) === -1 || String(rawStScore).toLowerCase() === "absent";
          targetRow = {
            id: `${row.id}_${studentUuid}`,
            student: studentUuid,
            student_id: studentUuid,
            title: row.test_name,
            subject: row.subject || testMeta.subject || bracketSubject || "General",
            testType: row.test_type || testMeta.testType || "Unit Test",
            chapter: row.chapter || testMeta.chapter || "",
            score: isStAbsent ? "Absent" : Number(rawStScore || 0),
            totalMarks: Number(row.max_marks || 100),
            examDate: row.test_date || row.created_at,
            createdAt: row.created_at,
            institute_id: row.institute_id,
            batch_id: row.batch_id
          };
        }

        const doc = new SupabaseDocument(tableName, targetRow, this.model);
        if (tableName === "students" && !this._skipStudentRecords && !selectExcludesRecords) {
          await this.populateStudentRecords([doc]);
        }
        await this.resolvePopulations([doc]);
        return doc;
      } else {
        const { data, error } = await query;
        if (error && (error.code === "PGRST205" || error.code === "42P01" || (error.message && (error.message.includes("schema cache") || error.message.includes("relation"))))) {
          MISSING_TABLES.add(tableName);
          console.warn(`Table "${tableName}" does not exist in DB, falling back to local storage.`);
          const fallbackData = readFallbackData(tableName);
          let filtered = fallbackData.filter(row => matchFilter(row, currentFilter));
          if (this.sortFields) {
            let field = typeof this.sortFields === "string" ? this.sortFields.replace(/^-/, "") : Object.keys(this.sortFields)[0];
            if (field === "createdAt") field = "created_at";
            if (field === "updatedAt") field = "updated_at";
            const desc = typeof this.sortFields === "string" ? this.sortFields.startsWith("-") : this.sortFields[field] === -1;
            filtered.sort((a, b) => {
              const valA = a[field] !== undefined ? a[field] : a._id;
              const valB = b[field] !== undefined ? b[field] : b._id;
              if (valA < valB) return desc ? 1 : -1;
              if (valA > valB) return desc ? -1 : 1;
              return 0;
            });
          }
          if (this.skipVal !== null && this.skipVal > 0) {
            filtered = filtered.slice(this.skipVal);
          }
          if (this.limitVal !== null) {
            filtered = filtered.slice(0, this.limitVal);
          }
          return filtered.map(row => new SupabaseDocument(tableName, row, this.model));
        }
        if (error && error.message && error.message.includes("does not exist")) {
          if (selectClause !== "*") {
            selectClause = "*";
            attempt++;
            continue;
          }
          const match = error.message.match(/column "?([^"\s]+)"?/i);
          if (match && match[1]) {
            let badCol = match[1];
            if (badCol.includes(".")) {
              badCol = badCol.split(".")[1];
            }
            recordMissingColumn(tableName, badCol);
            let removedFromSort = false;
            if (this.sortFields) {
              if (typeof this.sortFields === "object") {
                for (const key of Object.keys(this.sortFields)) {
                  if (camelToSnake(key) === badCol || key === badCol) {
                    delete this.sortFields[key];
                    removedFromSort = true;
                  }
                }
              } else if (typeof this.sortFields === "string") {
                const parts = this.sortFields.split(" ").filter(p => {
                  const f = p.startsWith("-") ? p.substring(1) : p;
                  return camelToSnake(f) !== badCol && f !== badCol;
                });
                this.sortFields = parts.join(" ");
                removedFromSort = true;
              }
            }

            let filterKey = Object.keys(currentFilter).find(k => camelToSnake(k) === badCol);
            if (filterKey) {
              delete currentFilter[filterKey];
              if (Object.keys(currentFilter).length === 0 && Object.keys(initialFilter).length > 0) {
                return [];
              }
              attempt++;
              continue;
            }
            if (currentFilter.$or && Array.isArray(currentFilter.$or)) {
              currentFilter.$or = currentFilter.$or.filter(item => {
                return !Object.keys(item).some(k => camelToSnake(k) === badCol);
              });
              if (currentFilter.$or.length === 0) {
                delete currentFilter.$or;
                return [];
              }
              attempt++;
              continue;
            }
            if (removedFromSort) {
              attempt++;
              continue;
            }
          }
        }
        if (error && (error.code === "PGRST205" || error.code === "42P01" || (error.message && (error.message.includes("schema cache") || error.message.includes("relation"))))) {
          MISSING_TABLES.add(this._tableName);
          const fallbackData = readFallbackData(this._tableName);
          if (!this._id && !this.id) {
            this._id = crypto.randomUUID();
            this.id = this._id;
          }
          const plainObj = typeof this.toObject === "function" ? this.toObject() : { ...this };
          const idx = fallbackData.findIndex(doc => (doc[pKeyCol] && doc[pKeyCol] === pKeyVal) || doc.id === this._id || doc._id === this._id);
          if (idx !== -1) {
            fallbackData[idx] = { ...fallbackData[idx], ...plainObj };
          } else {
            fallbackData.push(plainObj);
          }
          writeFallbackData(this._tableName, fallbackData);
          return this;
        }

        if (error) throw error;

        let rows = data || [];
        if (tableName === "test_marks") {
          const testMetadata = readTestsMetadata();
          const flattened = [];
          for (const row of rows) {
            const testMeta = testMetadata[row.id] || {};
            const marksMap = row.marks || {};
            const bracketSubject = row.test_name && row.test_name.includes("(") && row.test_name.includes(")") ? row.test_name.split("(").pop().replace(")", "").trim() : "";
            const resolvedSubject = row.subject || testMeta.subject || bracketSubject || "General";
            for (const [studentUuid, score] of Object.entries(marksMap)) {
              const isAbsent = score === -1 || Number(score) === -1 || String(score).toLowerCase() === "absent";
              flattened.push({
                id: `${row.id}_${studentUuid}`,
                student: studentUuid,
                student_id: studentUuid,
                title: row.test_name,
                subject: resolvedSubject,
                testType: row.test_type || testMeta.testType || "Unit Test",
                chapter: row.chapter || testMeta.chapter || "",
                score: isAbsent ? "Absent" : Number(score || 0),
                totalMarks: Number(row.max_marks || 100),
                examDate: row.test_date || row.created_at,
                createdAt: row.created_at,
                institute_id: row.institute_id,
                batch_id: row.batch_id
              });
            }
          }
          // Filter the flattened array according to target student filter
          const rawTargetStudentIds = [
            ...extractStudentIdsFromFilter(initialFilter),
            ...extractStudentIdsFromFilter(currentFilter)
          ];
          const targetStudentIdStrs = [];
          for (const item of rawTargetStudentIds) {
            if (item && typeof item === "object" && item.$in && Array.isArray(item.$in)) {
              for (const v of item.$in) {
                if (v) targetStudentIdStrs.push(String(v?._id || v?.id || v).toLowerCase());
              }
            } else if (item) {
              targetStudentIdStrs.push(String(item?._id || item?.id || item).toLowerCase());
            }
          }

          if (targetStudentIdStrs.length > 0) {
            const targetSet = new Set(targetStudentIdStrs);
            rows = flattened.filter(doc => {
              const docStStr = String(doc.student || doc.student_id || "").toLowerCase();
              return targetSet.has(docStStr);
            });
          } else {
            rows = flattened;
          }
        }

        let docs = rows.map(row => new SupabaseDocument(tableName, row, this.model));
        if (tableName === "institutes" && docs.length > 0) {
          if (initialFilter.registrationSource !== undefined) {
            const targetSource = initialFilter.registrationSource;
            if (typeof targetSource === "string") {
              docs = docs.filter(d => (d.registrationSource || "admin") === targetSource);
            } else if (targetSource && typeof targetSource === "object" && targetSource.$ne !== undefined) {
              docs = docs.filter(d => (d.registrationSource || "admin") !== targetSource.$ne);
            }
          }
          if (initialFilter.isDirectRegistration !== undefined) {
            const rawFlag = initialFilter.isDirectRegistration;
            if (typeof rawFlag === "boolean") {
              docs = docs.filter(d => Boolean(d.isDirectRegistration) === rawFlag);
            } else if (rawFlag && typeof rawFlag === "object" && rawFlag.$ne !== undefined) {
              const excludedBool = Boolean(rawFlag.$ne);
              docs = docs.filter(d => Boolean(d.isDirectRegistration) !== excludedBool);
            }
          }
        }
        if (tableName === "students" && docs.length > 0 && !this._skipStudentRecords && !selectExcludesRecords) {
          await this.populateStudentRecords(docs);
        }
        await this.resolvePopulations(docs);
        return docs;
      }
    }
    return this.queryType === "findOne" || this.queryType === "findById" ? null : [];
  }

  then(onFulfilled, onRejected) {
    return this.exec().then(onFulfilled, onRejected);
  }

  catch(onRejected) {
    return this.exec().catch(onRejected);
  }

  finally(onFinally) {
    return this.exec().finally(onFinally);
  }

  async resolvePopulations(docs) {
    if (docs.length === 0 || this.populateFields.length === 0) return;

    for (const pop of this.populateFields) {
      let path = typeof pop.fields === "string" ? pop.fields : pop.fields.path;
      let select = typeof pop.fields === "object" ? pop.fields.select : pop.selectFields;

      const idKey = path === "teacher" ? "teacher_id" :
                    path === "teachers" ? "teacher_ids" : 
                    (path === "batch" || path === "batches") ? "batch_id" : 
                    path === "institute" ? "institute_id" : 
                    (path === "student" || path === "students") ? "student_id" :
                    path === "parentAdmin" ? "parent_admin" : path;
      
      let refTable = "";
      if (path === "teacher" || path === "teachers" || path === "user" || path === "parentAdmin") refTable = "users";
      else if (path === "batch" || path === "batches") refTable = "batches";
      else if (path === "institute") refTable = "institutes";
      else if (path === "student" || path === "students") refTable = "students";
      else continue;

      let selectStr = "*";
      if (select && typeof select === "string") {
        const fieldsArray = select.trim().split(/\s+/).map(f => camelToSnake(f));
        if (!fieldsArray.includes("id")) {
          fieldsArray.push("id");
        }
        selectStr = fieldsArray.join(", ");
      }

      const allRefIds = new Set();
      for (const doc of docs) {
        const rawRef = doc[path] || doc[idKey];
        if (!rawRef) continue;
        if (Array.isArray(rawRef)) {
          for (const item of rawRef) {
            const idStr = item?._id || item?.id || (typeof item === "string" ? item : null);
            if (idStr) allRefIds.add(String(idStr));
          }
        } else {
          const idStr = rawRef?._id || rawRef?.id || (typeof rawRef === "string" ? rawRef : null);
          if (idStr) allRefIds.add(String(idStr));
        }
      }

      if (allRefIds.size > 0) {
        const isUUIDStr = (s) => typeof s === "string" && /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/.test(s);
        const cleanRefIds = Array.from(allRefIds).map((id) => {
          const str = String(id);
          return isUUIDStr(str) ? str : toValidUUID(str);
        });

        const { data, error } = await this.model.supabase
          .from(refTable)
          .select(selectStr)
          .in("id", cleanRefIds);

        if (!error && data) {
          const mapById = new Map();
          for (const row of data) {
            mapById.set(String(row.id), new SupabaseDocument(refTable, row, { tableName: refTable, supabase: this.model.supabase }));
          }

          for (const doc of docs) {
            const rawRef = doc[path] || doc[idKey];
            if (!rawRef) continue;
            if (Array.isArray(rawRef)) {
              doc[path] = rawRef
                .map(item => {
                  const idStr = item?._id || item?.id || (typeof item === "string" ? item : null);
                  const uuidKey = idStr ? (isUUIDStr(idStr) ? idStr : toValidUUID(idStr)) : null;
                  return uuidKey ? mapById.get(uuidKey) : null;
                })
                .filter(Boolean);
            } else {
              const idStr = rawRef?._id || rawRef?.id || (typeof rawRef === "string" ? rawRef : null);
              const uuidKey = idStr ? (isUUIDStr(idStr) ? idStr : toValidUUID(idStr)) : null;
              doc[path] = uuidKey ? mapById.get(uuidKey) : null;
            }
          }
        }
      }
    }
  }

  async populateStudentRecords(docs, options = {}) {
    const studentIds = docs.map(d => d.id).filter(Boolean);
    if (studentIds.length === 0) return;
    
    const includeAttendance = options.includeAttendance !== false;

    const promises = [
      this.model.supabase
        .from("payments")
        .select("id, student_id, amount, payment_date, payment_type, note")
        .in("student_id", studentIds)
        .order("payment_date", { ascending: true })
        .limit(50000)
    ];

    if (includeAttendance) {
      promises.push(
        this.model.supabase
          .from("attendance")
          .select("id, student_id, date, status, batch_id")
          .in("student_id", studentIds)
          .order("date", { ascending: false })
          .limit(50000)
      );
    }

    const results = await Promise.all(promises);
    const paymentsData = results[0]?.data || [];
    const attendanceData = includeAttendance ? (results[1]?.data || []) : [];

    const paymentsByStudent = {};
    const attendanceByStudent = {};
    
    for (const id of studentIds) {
      paymentsByStudent[id] = [];
      attendanceByStudent[id] = [];
    }

    for (const p of paymentsData) {
      if (!paymentsByStudent[p.student_id]) paymentsByStudent[p.student_id] = [];
      paymentsByStudent[p.student_id].push({
        _id: p.id,
        amount: Number(p.amount || 0),
        paymentDate: p.payment_date,
        paymentType: p.payment_type,
        note: p.note || ""
      });
    }

    for (const a of attendanceData) {
      if (!attendanceByStudent[a.student_id]) attendanceByStudent[a.student_id] = [];
      attendanceByStudent[a.student_id].push({
        _id: a.id,
        date: a.date,
        status: a.status,
        batchId: a.batch_id
      });
    }

    const studentMetadata = readStudentMetadata();
    let metadataChanged = false;
    for (const doc of docs) {
      const meta = studentMetadata[doc.id] || {};
      if (meta.profilePicture) {
        doc.profilePicture = meta.profilePicture;
        doc.profile_picture = meta.profilePicture;
      }
      if (meta.customFields && (!doc.customFields || Object.keys(doc.customFields).length === 0)) {
        doc.customFields = meta.customFields;
        doc.custom_fields = meta.customFields;
      }
      const dbDueDate = doc.due_date || doc.dueDate;
      if (dbDueDate) {
        doc.dueDate = dbDueDate;
        doc.due_date = dbDueDate;
        if (studentMetadata[doc.id] && studentMetadata[doc.id].dueDate !== dbDueDate) {
          studentMetadata[doc.id].dueDate = dbDueDate;
          metadataChanged = true;
        }
      } else if (meta.dueDate) {
        doc.dueDate = meta.dueDate;
        doc.due_date = meta.dueDate;
      }
      const dbPayments = paymentsByStudent[doc.id] || [];
      const hasDbPaymentsQueryRun = !results[0]?.error;

      let finalPayments = [];
      if (hasDbPaymentsQueryRun) {
        // DB payments table is the single source of truth
        finalPayments = dbPayments;
      } else {
        // Fallback to metadata only if DB query failed
        finalPayments = meta.paymentHistory || [];
      }

      doc.paymentHistory = finalPayments;
      doc.payment_history = finalPayments;
      doc.attendanceRecords = attendanceByStudent[doc.id] || [];
      doc.attendance_records = doc.attendanceRecords;
      
      const paid = doc.paymentHistory.reduce((sum, p) => sum + Number(p.amount || 0), 0);
      doc.paidAmount = paid;
      doc.pendingAmount = calculatePendingAmount(doc);

      // Keep student metadata in sync with actual DB payments to purge deleted payment records
      if (studentMetadata[doc.id]) {
        studentMetadata[doc.id].paymentHistory = finalPayments;
        studentMetadata[doc.id].paidAmount = paid;
        studentMetadata[doc.id].pendingAmount = doc.pendingAmount;
        metadataChanged = true;
      }
    }
    if (metadataChanged) {
      writeStudentMetadata(studentMetadata);
    }
  }
}

class SupabaseModel {
  constructor(tableName) {
    this.tableName = tableName;
    this.supabase = supabase;
  }

  applyFilters(queryBuilder, filter = {}) {
    let q = queryBuilder;
    const cleanValue = (v) => {
      if (v === null || v === undefined) return v;
      if (typeof v === "object" && !(v instanceof Date) && !(v instanceof RegExp) && !Array.isArray(v) && v.$in === undefined && v.$gte === undefined && v.$lte === undefined && v.$gt === undefined && v.$lt === undefined && v.$ne === undefined && v.$nin === undefined && v.$regex === undefined && v.$size === undefined) {
        if (v._id) return String(v._id);
        if (v.id) return String(v.id);
        return String(v);
      }
      return v;
    };

    for (const [key, rawVal] of Object.entries(filter)) {
      const val = cleanValue(rawVal);

      if (key === "$or" && Array.isArray(val)) {
        const orParts = [];
        for (const subFilter of val) {
          for (const [subKey, rawSubVal] of Object.entries(subFilter)) {
            let dbSubKey = camelToSnake(subKey);
            if (this.tableName === "test_marks") {
              if (dbSubKey === "title") dbSubKey = "test_name";
              else if (dbSubKey === "exam_date") dbSubKey = "test_date";
              else if (dbSubKey === "total_marks") dbSubKey = "max_marks";
              else if (dbSubKey === "batch") dbSubKey = "batch_id";
              else if (dbSubKey === "institute") dbSubKey = "institute_id";
            }

            if (this.tableName === "video_playlist_items") {
              if (dbSubKey === "playlist") dbSubKey = "playlist_id";
              else if (dbSubKey === "video") dbSubKey = "video_id";
            }

            if (this.tableName === "test_series") {
              if (dbSubKey === "institute") dbSubKey = "institute_id";
              else if (dbSubKey === "folder") dbSubKey = "folder_id";
              else if (dbSubKey === "created_by" || dbSubKey === "createdBy") dbSubKey = "created_by";
            }

            if (this.tableName === "test_series_folders") {
              if (dbSubKey === "institute") dbSubKey = "institute_id";
              else if (dbSubKey === "parent_folder" || dbSubKey === "parentFolder") dbSubKey = "parent_folder";
            }

            if (this.tableName === "institute_test_series") {
              if (dbSubKey === "institute") dbSubKey = "institute_id";
              else if (dbSubKey === "test_series" || dbSubKey === "testSeries") dbSubKey = "test_series_id";
            }

            if (this.tableName === "test_series_attempts") {
              if (dbSubKey === "student") dbSubKey = "student_id";
              else if (dbSubKey === "institute") dbSubKey = "institute_id";
              else if (dbSubKey === "batch") dbSubKey = "batch_id";
              else if (dbSubKey === "test_series" || dbSubKey === "testSeries") dbSubKey = "test_series_id";
            }

            if (this.tableName === "user_branch_memberships") {
              if (dbSubKey === "user" || dbSubKey === "user_id" || dbSubKey === "userId" || subKey === "user" || subKey === "userId") dbSubKey = "user_id";
              else if (dbSubKey === "institute" || dbSubKey === "institute_id" || dbSubKey === "instituteId" || subKey === "institute" || subKey === "instituteId") dbSubKey = "institute_id";
              else if (dbSubKey === "organization" || dbSubKey === "organization_id" || dbSubKey === "organizationId" || subKey === "organization" || subKey === "organizationId") dbSubKey = "organization_id";
            }

            if (this.tableName === "organizations") {
              if (dbSubKey === "owner_user" || dbSubKey === "ownerUser" || dbSubKey === "owner" || subKey === "ownerUser" || subKey === "owner") dbSubKey = "owner_user";
            }

            let subVal = cleanValue(rawSubVal);
            if (subVal && typeof subVal === "object" && subVal.$regex !== undefined) {
              const raw = subVal.$regex instanceof RegExp ? subVal.$regex.source : String(subVal.$regex || "");
              const isAnchored = raw.startsWith("^") && raw.endsWith("$");
              const cleanPattern = raw.replace(/^[\^/]+|[$/i]+$/g, "").trim();
              if (isAnchored) {
                orParts.push(`${dbSubKey}.ilike.${cleanPattern}`);
              } else {
                orParts.push(`${dbSubKey}.ilike.*${cleanPattern}*`);
              }
              continue;
            }
            if (subVal && typeof subVal === "object" && subVal.$in !== undefined) {
              subVal = subVal.$in;
            }

            const isIdArray = ["student_ids", "batch_ids", "enrolled_batch_ids", "batches", "schedule_days", "allowed_features", "teacher_ids", "teachers", "assigned_batches", "assignedBatches"].includes(dbSubKey);

            if (subVal !== undefined) {
              if (subVal === null) {
                orParts.push(`${dbSubKey}.is.null`);
              } else if (isIdArray) {
                if (Array.isArray(subVal)) {
                  subVal.forEach(item => {
                    const cleanItem = cleanValue(item);
                    if (cleanItem && String(cleanItem) !== "[object Object]") {
                      orParts.push(`${dbSubKey}.cs.{${cleanItem}}`);
                    }
                  });
                } else if (typeof subVal === "object" && subVal.$size === 0) {
                  orParts.push(`${dbSubKey}.eq.{}`);
                } else {
                  const cleanItem = cleanValue(subVal);
                  if (cleanItem && String(cleanItem) !== "[object Object]") {
                    orParts.push(`${dbSubKey}.cs.{${cleanItem}}`);
                  }
                }
              } else if (Array.isArray(subVal)) {
                subVal.forEach(item => {
                  const cleanItem = cleanValue(item);
                  if (cleanItem && String(cleanItem) !== "[object Object]") {
                    const isUuid = /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/.test(String(cleanItem));
                    const isUuidCol = ["id", "institute_id", "created_by", "batch_id", "teacher_id", "student_id", "release_id", "video_id", "admin_user", "organization_id", "organization", "parent_institute", "owner_user", "user_id"].includes(dbSubKey);
                    const isTextIdCol = ["test_series", "test_series_folders", "institute_test_series", "test_series_attempts"].includes(this.tableName) && (dbSubKey === "institute_id" || dbSubKey === "created_by");
                    if (isUuidCol && !isUuid && !isTextIdCol) {
                      const targetSubVal = toValidUUID(String(cleanItem));
                      orParts.push(`${dbSubKey}.eq.${targetSubVal}`);
                    } else {
                      orParts.push(`${dbSubKey}.eq.${cleanItem}`);
                    }
                  }
                });
              } else if (subVal instanceof Date) {
                orParts.push(`${dbSubKey}.eq.${subVal.toISOString()}`);
              } else {
                const cleanItem = cleanValue(subVal);
                if (cleanItem !== undefined && cleanItem !== null && String(cleanItem) !== "[object Object]") {
                  const isUuid = /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/.test(String(cleanItem));
                  const isUuidCol = ["id", "institute_id", "created_by", "batch_id", "teacher_id", "student_id", "release_id", "video_id", "admin_user", "organization_id", "organization", "parent_institute", "owner_user", "user_id"].includes(dbSubKey);
                  const isTextIdCol = ["test_series", "test_series_folders", "institute_test_series", "test_series_attempts"].includes(this.tableName) && (dbSubKey === "institute_id" || dbSubKey === "created_by");
                  if (isUuidCol && !isUuid && !isTextIdCol) {
                    const targetSubVal = toValidUUID(String(cleanItem));
                    orParts.push(`${dbSubKey}.eq.${targetSubVal}`);
                  } else {
                    orParts.push(`${dbSubKey}.eq.${cleanItem}`);
                  }
                }
              }
            }
          }
        }
        if (Array.isArray(val) && val.length > 0 && orParts.length === 0) {
          // If caller provided $or conditions but none could be matched, must match 0 rows
          q = q.eq("id", "00000000-0000-0000-0000-000000000000");
        } else if (orParts.length > 0) {
          q = q.or(orParts.join(","));
        }
        continue;
      }

      let dbKey = camelToSnake(key);
      if (this.tableName === "test_marks") {
        if (dbKey === "title") dbKey = "test_name";
        else if (dbKey === "exam_date") dbKey = "test_date";
        else if (dbKey === "total_marks") dbKey = "max_marks";
        else if (dbKey === "batch") dbKey = "batch_id";
        else if (dbKey === "institute") dbKey = "institute_id";
      }
      if (this.tableName === "video_release_students") {
        if (dbKey === "release") dbKey = "release_id";
        else if (dbKey === "student") dbKey = "student_id";
        else if (dbKey === "video") dbKey = "video_id";
      }
      if (this.tableName === "video_releases") {
        if (dbKey === "release") dbKey = "id";
        else if (dbKey === "video") dbKey = "video_id";
        else if (dbKey === "teacher") dbKey = "teacher_id";
        else if (dbKey === "institute") dbKey = "institute_id";
      }
      if (this.tableName === "video_playlist_items") {
        if (dbKey === "playlist") dbKey = "playlist_id";
        else if (dbKey === "video") dbKey = "video_id";
      }
      if (this.tableName === "test_series") {
        if (dbKey === "institute") dbKey = "institute_id";
        else if (dbKey === "folder") dbKey = "folder_id";
        else if (dbKey === "created_by" || dbKey === "createdBy") dbKey = "created_by";
      }
      if (this.tableName === "test_series_folders") {
        if (dbKey === "institute") dbKey = "institute_id";
        else if (dbKey === "parent_folder" || dbKey === "parentFolder") dbKey = "parent_folder";
      }
      if (this.tableName === "institute_test_series") {
        if (dbKey === "institute") dbKey = "institute_id";
        else if (dbKey === "test_series" || dbKey === "testSeries") dbKey = "test_series_id";
      }
      if (this.tableName === "test_series_attempts") {
        if (dbKey === "student") dbKey = "student_id";
        else if (dbKey === "institute") dbKey = "institute_id";
        else if (dbKey === "batch") dbKey = "batch_id";
        else if (dbKey === "test_series" || dbKey === "testSeries") dbKey = "test_series_id";
      }
      if (this.tableName === "staff_attendances") {
        if (dbKey === "institute") dbKey = "institute_id";
        else if (dbKey === "staff") dbKey = "staff_id";
      }
      if (this.tableName === "institute_expenses" || this.tableName === "institute_incomes") {
        if (dbKey === "institute") dbKey = "institute_id";
        else if (dbKey === "created_by" || dbKey === "createdBy") dbKey = "created_by";
      }
      if (this.tableName === "staff_salaries") {
        if (dbKey === "institute") dbKey = "institute_id";
        else if (dbKey === "staff") dbKey = "staff_id";
      }

      if (this.tableName === "user_branch_memberships") {
        if (dbKey === "user" || dbKey === "user_id" || dbKey === "userId" || key === "user" || key === "userId") dbKey = "user_id";
        else if (dbKey === "institute" || dbKey === "institute_id" || dbKey === "instituteId" || key === "institute" || key === "instituteId") dbKey = "institute_id";
        else if (dbKey === "organization" || dbKey === "organization_id" || dbKey === "organizationId" || key === "organization" || key === "organizationId") dbKey = "organization_id";
      }

      if (this.tableName === "organizations") {
        if (dbKey === "owner_user" || dbKey === "ownerUser" || dbKey === "owner" || key === "ownerUser" || key === "owner") dbKey = "owner_user";
      }

      if (val === null) {
        q = q.is(dbKey, null);
      } else if (val instanceof Date) {
        q = q.eq(dbKey, val.toISOString());
      } else if (["student_ids", "batch_ids", "enrolled_batch_ids", "batches", "schedule_days", "allowed_features", "teacher_ids", "teachers", "assigned_batches", "assignedBatches"].includes(dbKey) && typeof val === "string") {
        q = q.contains(dbKey, [val]);
      } else if (typeof val === "object" && val !== null && val.$size === undefined && val._id === undefined && val.id === undefined) {
        for (const [op, opVal] of Object.entries(val)) {
          let formattedVal = opVal instanceof Date ? opVal.toISOString() : opVal;
          if (Array.isArray(formattedVal)) {
            formattedVal = formattedVal.map(v => cleanValue(v));
          } else {
            formattedVal = cleanValue(formattedVal);
          }
          const isUuidCol = ["id", "institute_id", "created_by", "batch_id", "teacher_id", "student_id", "release_id", "video_id", "admin_user", "organization_id", "organization", "parent_institute", "owner_user", "user_id"].includes(dbKey);
          if (op === "$in") {
            const cleanInVal = Array.isArray(formattedVal)
              ? (isUuidCol
                  ? formattedVal.map((v) => {
                      const str = String(v);
                      return /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/.test(str) ? str : toValidUUID(str);
                    })
                  : formattedVal)
              : formattedVal;
            q = q.in(dbKey, cleanInVal);
          } else if (op === "$gte") {
            q = q.gte(dbKey, formattedVal);
          } else if (op === "$lte") {
            q = q.lte(dbKey, formattedVal);
          } else if (op === "$gt") {
            q = q.gt(dbKey, formattedVal);
          } else if (op === "$lt") {
            q = q.lt(dbKey, formattedVal);
          } else if (op === "$ne") {
            if (formattedVal === true) {
              q = q.or(`${dbKey}.eq.false,${dbKey}.is.null`);
            } else if (formattedVal === false) {
              q = q.eq(dbKey, true);
            } else {
              q = q.neq(dbKey, formattedVal);
            }
          } else if (op === "$nin") {
            q = q.not(dbKey, "in", `(${formattedVal.map(v => String(v)).join(",")})`);
          } else if (op === "$regex") {
            const raw = formattedVal instanceof RegExp ? formattedVal.source : String(formattedVal || "");
            const isAnchored = raw.startsWith("^") && raw.endsWith("$");
            const cleanPattern = raw.replace(/^[\^/]+|[$/i]+$/g, "").trim();
            if (isAnchored) {
              q = q.ilike(dbKey, cleanPattern);
            } else {
              q = q.ilike(dbKey, `%${cleanPattern}%`);
            }
          }
        }
      } else {
        if (["student_ids", "batch_ids", "enrolled_batch_ids", "batches", "schedule_days", "allowed_features", "teacher_ids", "teachers", "assigned_batches", "assignedBatches"].includes(dbKey)) {
          if (val && typeof val === "object" && val.$size === 0) {
            q = q.eq(dbKey, "{}");
          } else {
            const arr = Array.isArray(val) ? val.map(v => cleanValue(v)) : [cleanValue(val)];
            q = q.contains(dbKey, arr);
          }
        } else {
          const cleanItem = cleanValue(val);
          const isInvalidValue = cleanItem === undefined || cleanItem === null || cleanItem === "" || String(cleanItem) === "[object Object]" || String(cleanItem) === "null" || String(cleanItem) === "undefined";
          const isUuidCol = ["id", "institute_id", "created_by", "batch_id", "teacher_id", "student_id", "release_id", "video_id", "admin_user", "organization_id", "organization", "parent_institute", "owner_user", "user_id"].includes(dbKey);
          const isTextIdCol = ["test_series", "test_series_folders", "institute_test_series", "test_series_attempts"].includes(this.tableName) && (dbKey === "institute_id" || dbKey === "created_by");

          if (isInvalidValue) {
            if (key === "_id" || key === "id" || isUuidCol) {
              // Invalid ID passed (e.g. empty or [object Object]); MUST match 0 rows
              q = q.eq("id", "00000000-0000-0000-0000-000000000000");
            }
          } else {
            const isUuid = /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/.test(String(cleanItem));
            if (isUuidCol && !isUuid && !isTextIdCol) {
              // Convert non-UUID string to valid UUID so it queries safely without Postgres 22P02 error.
              // NEVER skip the filter!
              q = q.eq(dbKey, toValidUUID(String(cleanItem)));
            } else {
              q = q.eq(dbKey, cleanItem);
            }
          }
        }
      }
    }
    return q;
  }

  find(filter = {}) {
    return new SupabaseQuery(this, "find", [filter]);
  }

  findOne(filter = {}) {
    return new SupabaseQuery(this, "findOne", [filter]);
  }

  findById(id) {
    return new SupabaseQuery(this, "findById", [{ _id: id }]);
  }

  findOneAndUpdate(filter = {}, update = {}, options = {}) {
    return new SupabaseQuery(this, "findOneAndUpdate", [filter, update, options]);
  }

  async countDocuments(filter = {}) {
    if (MISSING_TABLES.has(this.tableName)) {
      const fallbackData = readFallbackData(this.tableName);
      return fallbackData.filter((doc) => matchFilter(doc, filter)).length;
    }
    try {
      let query = this.supabase.from(this.tableName).select("id", { count: "exact", head: true });
      query = this.applyFilters(query, filter);
      const { count, error } = await query;
      if (!error && count !== null) return count;
    } catch (_) {}
    const fallbackData = readFallbackData(this.tableName);
    return fallbackData.filter((doc) => matchFilter(doc, filter)).length;
  }

  async deleteOne(filter = {}) {
    return this.deleteMany(filter);
  }

  async findByIdAndDelete(id) {
    return this.deleteMany({ _id: id });
  }

  async findOneAndDelete(filter = {}) {
    return this.deleteMany(filter);
  }

  async deleteMany(filter = {}) {
    if (MISSING_TABLES.has(this.tableName)) {
      const fallbackData = readFallbackData(this.tableName);
      const filtered = fallbackData.filter((doc) => !matchFilter(doc, filter));
      writeFallbackData(this.tableName, filtered);
      return { acknowledged: true, deletedCount: fallbackData.length - filtered.length };
    }

    let deletedRowsCount = 0;
    try {
      let query = this.supabase.from(this.tableName).delete();
      query = this.applyFilters(query, filter);
      const { data, error } = await query.select();
      if (data && Array.isArray(data)) {
        deletedRowsCount = data.length;
      }
      if (error && (error.code === "PGRST205" || error.code === "42P01" || (error.message && (error.message.includes("schema cache") || error.message.includes("relation"))))) {
        MISSING_TABLES.add(this.tableName);
        const fallbackData = readFallbackData(this.tableName);
        const filtered = fallbackData.filter((doc) => !matchFilter(doc, filter));
        writeFallbackData(this.tableName, filtered);
        return { acknowledged: true, deletedCount: fallbackData.length - filtered.length };
      }
      if (error) {
        console.warn(`deleteMany error on ${this.tableName}:`, error.message);
      }
    } catch (err) {
      console.warn(`deleteMany exception on ${this.tableName}:`, err.message);
    }

    // Always remove from fallback data store as well
    try {
      const fallbackData = readFallbackData(this.tableName);
      const filtered = fallbackData.filter((doc) => !matchFilter(doc, filter));
      writeFallbackData(this.tableName, filtered);
      if (!deletedRowsCount) {
        deletedRowsCount = fallbackData.length - filtered.length;
      }
    } catch (_) {}

    return { acknowledged: true, deletedCount: deletedRowsCount };
  }

  async create(doc) {
    if (this.tableName === "error_logs") {
      const items = Array.isArray(doc) ? doc : [doc];
      const createdDocs = [];
      for (const item of items) {
        const ctx = {
          level: item.level || "error",
          category: item.category || "System Error",
          userName: item.userName || item.name || "Unknown",
          userEmail: item.userEmail || item.email || "N/A",
          userPhone: item.userPhone || item.phone || "N/A",
          userRole: item.userRole || item.role || "user",
          instituteName: item.instituteName || item.institute || "General System",
          metadata: item.metadata || {},
          isRead: item.isRead ?? false,
          ...(typeof item.context === "object" && item.context !== null ? item.context : {})
        };
        const rawId = item.id || item._id;
        const validId = (rawId && /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/.test(String(rawId)))
          ? String(rawId)
          : crypto.randomUUID();

        const rowPayload = {
          id: validId,
          message: String(item.message || "Unknown error"),
          stack: String(item.stack || item.metadata?.stack || ""),
          context: ctx,
          created_at: item.createdAt || item.created_at || new Date().toISOString()
        };
        const { data, error } = await this.supabase
          .from("error_logs")
          .insert(rowPayload)
          .select()
          .maybeSingle();
        if (error) {
          console.error("[SupabaseModel] Error inserting into error_logs:", error);
          throw error;
        }
        createdDocs.push(new SupabaseDocument("error_logs", data || rowPayload, this));
      }
      return Array.isArray(doc) ? createdDocs : createdDocs[0];
    }

    if (MISSING_TABLES.has(this.tableName)) {
      const data = Array.isArray(doc) ? doc : [doc];
      const fallbackData = readFallbackData(this.tableName);
      const createdDocs = [];

      for (const item of data) {
        const docId = crypto.randomUUID();
        const newItem = {
          id: docId,
          _id: docId,
          created_at: new Date().toISOString(),
          updated_at: new Date().toISOString(),
          createdAt: new Date(),
          updatedAt: new Date(),
          ...item
        };
        if (newItem.institute_id) {
          newItem.user = newItem.institute_id;
          newItem.institute = newItem.institute_id;
        }
        if (newItem.user) {
          newItem.institute_id = newItem.user;
          newItem.institute = newItem.user;
        }
        fallbackData.push(newItem);
        createdDocs.push(new SupabaseDocument(this.tableName, newItem, this));
      }

      writeFallbackData(this.tableName, fallbackData);
      return Array.isArray(doc) ? createdDocs : createdDocs[0];
    }

    if (Array.isArray(doc)) {
      const results = [];
      for (const item of doc) {
        const res = await this.create(item);
        results.push(res);
      }
      return results;
    }

    const payload = {};
    for (const [key, val] of Object.entries(doc)) {
      if (key.startsWith("_")) continue;
      const dbKey = camelToSnake(key);
      payload[dbKey] = val;
    }

    if (this.tableName === "institutes") {
      delete payload.flexible_due_date;
      delete payload.lead_api_key;
      delete payload.subscription_history;
      delete payload.student_custom_fields;
      delete payload.student_portal_enabled;
      delete payload.whatsapp_settings;
      delete payload.whatsappSettings;
      delete payload.absent_contact_phone;
      delete payload.absentContactPhone;
      delete payload.registration_source;
      delete payload.registrationSource;
      delete payload.is_direct_registration;
      delete payload.isDirectRegistration;
      if (this.brandingEnabled !== undefined) payload.branding_enabled = Boolean(this.brandingEnabled);
      if (this.logoUrl !== undefined) payload.logo_url = this.logoUrl;
      if (this.themeColor !== undefined) payload.theme_color = this.themeColor;
    }

    if (this.tableName === "users") {
      delete payload.is_trial_registration;
      delete payload.isTrialRegistration;
      delete payload.trial_registration_id;
      delete payload.trialRegistrationId;
      if (payload.institute !== undefined || payload.institute_id !== undefined) {
        const rawInst = payload.institute_id || payload.institute;
        payload.institute_id = rawInst ? toValidUUID(rawInst) : null;
        delete payload.institute;
      }
    }

    if (this.tableName === "students") {
      stripStudentNonColumnFields(payload);
    }

    if (this.tableName === "video_playlist_items") {
      if (payload.playlist && !payload.playlist_id) payload.playlist_id = payload.playlist;
      if (payload.video && !payload.video_id) payload.video_id = payload.video;
    }

    if (this.tableName === "video_release_students") {
      const rawRel = payload.release_id || payload.release;
      if (rawRel) {
        payload.release_id = toValidUUID(rawRel);
      }
      payload.video_id = String(payload.video_id || payload.video || "").trim();
      payload.student_id = String(payload.student_id || payload.student || "").trim();
      delete payload.release;
      delete payload.student;
      delete payload.video;
    }

    if (this.tableName === "video_releases") {
      if (payload.institute || payload.institute_id) {
        payload.institute_id = toValidUUID(payload.institute_id || payload.institute);
      }
      if (payload.teacher || payload.teacher_id) {
        payload.teacher_id = toValidUUID(payload.teacher_id || payload.teacher);
      }
      if (payload.video || payload.video_id) {
        payload.video_id = String(payload.video_id || payload.video || "").trim();
      }
      delete payload.institute;
      delete payload.teacher;
      delete payload.video;
    }

    if (this.tableName === "video_lectures") {
      const audienceType = String(
        payload.target_audience_type ||
        payload.targetAudienceType ||
        payload.target_type ||
        payload.targetType ||
        "none"
      ).toLowerCase().trim();
      payload.target_audience_type = audienceType;
      payload.target_type = audienceType;
    }

    if (this.tableName === "notes") {
      if (payload.pdf_url && !payload.file_url) payload.file_url = payload.pdf_url;
      if (payload.pdfUrl && !payload.file_url) payload.file_url = payload.pdfUrl;
      if (payload.institute || payload.institute_id) {
        payload.institute_id = toValidUUID(payload.institute_id || payload.institute);
      }
      if (payload.batch || payload.batch_id) {
        const b = payload.batch_id || payload.batch;
        payload.batch_id = b ? toValidUUID(b) : null;
      }
      if (Array.isArray(payload.student_ids || payload.students)) {
        const stList = payload.student_ids || payload.students;
        payload.student_ids = stList.map((s) => toValidUUID(typeof s === "object" ? s._id || s.id || s : s));
      }
      if (Array.isArray(payload.batch_ids || payload.batches)) {
        const bList = payload.batch_ids || payload.batches;
        payload.batch_ids = bList.map((b) => toValidUUID(typeof b === "object" ? b._id || b.id || b : b));
      }
      delete payload.pdf_url;
      delete payload.pdfUrl;
      delete payload.institute;
      delete payload.batch;
      delete payload.batches;
      delete payload.students;
      delete payload.created_by;
      delete payload.createdBy;
      delete payload.category;
      delete payload.type;
      delete payload.isPurchased;
      delete payload.is_purchased;
    }

    if (this.tableName === "test_series") {
      if (payload.institute !== undefined || payload.institute_id !== undefined) {
        const rawInst = payload.institute_id || payload.institute;
        payload.institute_id = rawInst ? toValidUUID(rawInst) : null;
        delete payload.institute;
      }
      if (payload.folder || payload.folder_id) {
        const f = payload.folder_id || payload.folder;
        payload.folder_id = f ? toValidUUID(f) : null;
        delete payload.folder;
      }
      if (payload.created_by || payload.createdBy) {
        const cb = payload.created_by || payload.createdBy;
        payload.created_by = cb ? toValidUUID(cb) : null;
        delete payload.createdBy;
      }
    }

    if (this.tableName === "test_series_folders") {
      if (payload.institute || payload.institute_id) {
        payload.institute_id = toValidUUID(payload.institute_id || payload.institute);
        delete payload.institute;
      }
      if (payload.created_by || payload.createdBy) {
        const cb = payload.created_by || payload.createdBy;
        payload.created_by = cb ? toValidUUID(cb) : null;
        delete payload.createdBy;
      }
      if (payload.parent_folder || payload.parentFolder) {
        const pf = payload.parent_folder || payload.parentFolder;
        payload.parent_folder = pf ? toValidUUID(pf) : null;
        delete payload.parentFolder;
      }
    }

    if (this.tableName === "institute_test_series") {
      if (payload.institute || payload.institute_id) {
        payload.institute_id = toValidUUID(payload.institute_id || payload.institute);
        delete payload.institute;
      }
      if (payload.test_series || payload.test_series_id || payload.testSeries) {
        const ts = payload.test_series_id || payload.test_series || payload.testSeries;
        payload.test_series_id = toValidUUID(ts);
        delete payload.test_series;
        delete payload.testSeries;
      }
      if (payload.assigned_by || payload.assignedBy) {
        const ab = payload.assigned_by || payload.assignedBy;
        payload.assigned_by = ab ? toValidUUID(ab) : null;
        delete payload.assignedBy;
      }
    }

    if (this.tableName === "test_series_attempts") {
      if (payload.institute || payload.institute_id) {
        payload.institute_id = toValidUUID(payload.institute_id || payload.institute);
        delete payload.institute;
      }
      if (payload.test_series || payload.test_series_id || payload.testSeries) {
        const ts = payload.test_series_id || payload.test_series || payload.testSeries;
        payload.test_series_id = toValidUUID(ts);
        delete payload.test_series;
        delete payload.testSeries;
      }
      if (payload.student || payload.student_id) {
        payload.student_id = toValidUUID(payload.student_id || payload.student);
        delete payload.student;
      }
      if (payload.batch || payload.batch_id) {
        const b = payload.batch_id || payload.batch;
        payload.batch_id = b ? toValidUUID(b) : null;
        delete payload.batch;
      }
    }

    if (this.tableName === "support_tickets") {
      if (typeof payload.ticket_number === "string") {
        const numOnly = parseInt(payload.ticket_number.replace(/\D/g, ""), 10);
        if (!isNaN(numOnly)) {
          payload.ticket_number = numOnly;
        } else {
          delete payload.ticket_number;
        }
      }
      if (payload.ticket_number === undefined || payload.ticket_number === null) {
        delete payload.ticket_number;
      }
      if (payload.institute_id === "" || payload.institute_id === undefined) {
        payload.institute_id = null;
      } else if (payload.institute_id) {
        payload.institute_id = toValidUUID(payload.institute_id);
      }
      if (!payload.user_id || payload.user_id === "anonymous") {
        payload.user_id = toValidUUID("anonymous");
      } else {
        payload.user_id = toValidUUID(payload.user_id);
      }
      delete payload.id;
    }

    if (this.tableName === "direct_registrations") {
      if (payload.ai_enabled === undefined && doc.aiEnabled !== undefined) payload.ai_enabled = Boolean(doc.aiEnabled);
      if (payload.ai_student_enabled === undefined && doc.aiStudentEnabled !== undefined) payload.ai_student_enabled = Boolean(doc.aiStudentEnabled);
      if (payload.recorded_lectures_feature_enabled === undefined && doc.recordedLecturesFeatureEnabled !== undefined) payload.recorded_lectures_feature_enabled = Boolean(doc.recordedLecturesFeatureEnabled);
      if (payload.release_videos_feature_enabled === undefined && doc.releaseVideosFeatureEnabled !== undefined) payload.release_videos_feature_enabled = Boolean(doc.releaseVideosFeatureEnabled);
      if (payload.quiz_feature_enabled === undefined && doc.quizFeatureEnabled !== undefined) payload.quiz_feature_enabled = Boolean(doc.quizFeatureEnabled);
      if (payload.test_series_feature_enabled === undefined && doc.testSeriesFeatureEnabled !== undefined) payload.test_series_feature_enabled = Boolean(doc.testSeriesFeatureEnabled);
      if (payload.branding_enabled === undefined && doc.brandingEnabled !== undefined) payload.branding_enabled = Boolean(doc.brandingEnabled);
      if (payload.max_video_storage_gb === undefined && doc.maxVideoStorageGb !== undefined) payload.max_video_storage_gb = Number(doc.maxVideoStorageGb);
    }

    if (this.tableName === "institute_expenses" || this.tableName === "institute_incomes") {
      if (payload.institute || payload.institute_id) {
        payload.institute_id = toValidUUID(payload.institute_id || payload.institute);
        delete payload.institute;
      }
      if (payload.created_by || payload.createdBy) {
        const cb = payload.created_by || payload.createdBy;
        payload.created_by = cb ? toValidUUID(cb) : null;
        delete payload.createdBy;
      }
    }

    if (this.tableName === "staff_salaries" || this.tableName === "staff_attendances") {
      if (payload.institute || payload.institute_id) {
        payload.institute_id = toValidUUID(payload.institute_id || payload.institute);
        delete payload.institute;
      }
      if (payload.staff || payload.staff_id) {
        payload.staff_id = toValidUUID(payload.staff_id || payload.staff);
        delete payload.staff;
      }
    }

    if (this.tableName === "marketing_templates") {
      if (payload.is_active !== undefined) payload.is_active = payload.is_active === true || payload.is_active === "true";
      if (payload.priority !== undefined) payload.priority = parseInt(payload.priority, 10) || 0;
      if (typeof payload.branding_positions === "string") {
        try { payload.branding_positions = JSON.parse(payload.branding_positions); } catch (_) {}
      }
      if (typeof payload.branding_config === "string") {
        try { payload.branding_config = JSON.parse(payload.branding_config); } catch (_) {}
      }
      if (typeof payload.canvas_data === "string") {
        try { payload.canvas_data = JSON.parse(payload.canvas_data); } catch (_) {}
      }
      if (typeof payload.stats === "string") {
        try { payload.stats = JSON.parse(payload.stats); } catch (_) {}
      }
      if (typeof payload.target_tiers === "string") {
        try { payload.target_tiers = JSON.parse(payload.target_tiers); } catch (_) {}
      }
      if (!payload.id) delete payload.id;
    }

    if (this.tableName === "user_branch_memberships") {
      const uId = doc.user || doc.userId || doc.user_id || payload.user_id;
      const instId = doc.institute || doc.instituteId || doc.institute_id || payload.institute_id;
      const orgId = doc.organization || doc.organizationId || doc.organization_id || payload.organization_id;
      if (uId) payload.user_id = toValidUUID(uId);
      if (instId) payload.institute_id = toValidUUID(instId);
      if (orgId) payload.organization_id = toValidUUID(orgId);
    }

    if (this.tableName === "organizations") {
      const oUser = doc.ownerUser || doc.owner_user || doc.owner || payload.owner_user;
      if (oUser) payload.owner_user = toValidUUID(oUser);
    }

    const uuidPayloadKeys = ["id", "institute_id", "batch_id", "teacher_id", "student_id", "user_id", "parent_admin", "admin_user", "test_series_id", "organization_id", "organization", "parent_institute", "owner_user"];
    if (this.tableName !== "marketing_templates" && this.tableName !== "marketing_media") {
      uuidPayloadKeys.push("created_by");
    }
    for (const key of uuidPayloadKeys) {
      if (key in payload) {
        if (payload[key] === "" || payload[key] === undefined) {
          if (key !== "id") {
            payload[key] = null;
          } else {
            delete payload.id;
          }
        } else if (payload[key] && typeof payload[key] === "string") {
          const isUuid = /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/.test(payload[key]);
          if (!isUuid) {
            payload[key] = toValidUUID(payload[key]);
          }
        }
      }
    }

    let attempt = 0;
    let data = null;
    stripKnownMissingColumns(this.tableName, payload);

    while (attempt < 5) {
      const { data: insertedData, error } = await this.supabase
        .from(this.tableName)
        .insert(payload)
        .select()
        .maybeSingle();

      if (error && error.message) {
        const strictTables = [
          "notes", "institutes", "students", "batches", "test_series",
          "test_series_folders", "institute_test_series", "test_series_categories",
          "test_series_attempts", "support_tickets", "support_faqs", "support_tutorials",
          "institute_expenses", "institute_incomes", "staff_salaries", "staff_attendances",
          "marketing_templates", "marketing_media",
          "marketing_templates_v2", "marketing_template_versions", "marketing_categories",
          "marketing_assets", "institute_marketing_designs", "marketing_exports", "marketing_template_usage",
          "cashfree_payments", "orders", "student_classtech_passes", "student_entitlements", "payments"
        ];
        const isStrictTable = strictTables.includes(this.tableName) || this.tableName.startsWith("video_");

        // Only blacklist a table into MISSING_TABLES when the table genuinely does not exist.
        // Never poison MISSING_TABLES on row-level constraint errors (23502 NOT NULL / 22P02 UUID).
        if (!isStrictTable && (
          error.code === "42P01" ||
          error.code === "PGRST205" ||
          error.message.includes("Could not find the table") ||
          (error.message.includes("relation") && error.message.includes("does not exist"))
        )) {
          console.warn(`Table "${this.tableName}" missing (${error.code || error.message}). Dynamically switching to local fallback store.`);
          MISSING_TABLES.add(this.tableName);
          return this.create(doc);
        }

        let badCol = null;
        if (error.message.includes("does not exist")) {
          const match = error.message.match(/column "([^"]+)"/);
          if (match) badCol = match[1];
        } else if (error.code === "PGRST204" || error.message.includes("Could not find the") || error.message.includes("schema cache")) {
          const match = error.message.match(/Could not find the '([^']+)' column/);
          if (match) badCol = match[1];
        }

        if (badCol) {
          recordMissingColumn(this.tableName, badCol);
          delete payload[badCol];
          attempt++;
          continue;
        }

        if (this.tableName === "users" && (error.code === "23503" || (error.message && error.message.includes("users_institute_id_fkey")))) {
          console.warn("[SupabaseModel] users_institute_id_fkey on insert. Setting institute_id to null and retrying...");
          payload.institute_id = null;
          delete payload.institute;
          attempt++;
          continue;
        }
      }

      if (error) throw error;
      data = insertedData;
      break;
    }

    // Save initial payment history or attendance records if creating student
    if (data && this.tableName === "students") {
      const studentId = data.id;
      if (Array.isArray(doc.paymentHistory) && doc.paymentHistory.length > 0) {
        for (const p of doc.paymentHistory) {
          try {
            await this.supabase.from("payments").insert({
              student_id: studentId,
              amount: p.amount,
              payment_date: p.paymentDate || new Date(),
              payment_type: p.paymentType || "monthly",
              note: p.note || ""
            });
          } catch (e) {}
        }
      }
      if (Array.isArray(doc.attendanceRecords) && doc.attendanceRecords.length > 0) {
        for (const a of doc.attendanceRecords) {
          try {
            await this.supabase.from("attendance").insert({
              student_id: studentId,
              date: a.date || new Date(),
              status: a.status || "present"
            });
          } catch (e) {}
        }
      }
    }

    if (this.tableName === "institutes" && data && data.id) {
      const metadata = readInstitutesMetadata();
      metadata[data.id] = {
        flexibleDueDate: doc.flexibleDueDate ?? false,
        leadApiKey: doc.leadApiKey ?? "",
        subscriptionHistory: doc.subscriptionHistory ?? [],
        studentCustomFields: doc.studentCustomFields ?? [],
        studentPortalEnabled: doc.studentPortalEnabled ?? true,
        walletBalance: doc.walletBalance ?? 0,
        perMessageCharge: doc.perMessageCharge ?? 0.25,
        whatsappSettings: doc.whatsappSettings ?? {},
        createdBy: doc.createdBy || doc.salesPerson || null,
        createdByName: doc.createdByName || doc.staffName || "",
        salesPerson: doc.salesPerson || doc.createdBy || null,
        staffName: doc.staffName || doc.createdByName || "",
        brandingEnabled: doc.brandingEnabled ?? false,
        themeColor: doc.themeColor ?? "#6366f1",
        logoUrl: doc.logoUrl ?? null,
        maxVideoStorageGb: doc.maxVideoStorageGb ?? 50,
        testSeriesFeatureEnabled: Boolean(doc.testSeriesFeatureEnabled),
        quizFeatureEnabled: doc.quizFeatureEnabled !== undefined ? Boolean(doc.quizFeatureEnabled) : false,
        subscriptionPaymentStatus: doc.subscriptionPaymentStatus || (doc.subscriptionPlan === "trial" ? "paid" : "unpaid"),
        subscriptionPaymentLink: doc.subscriptionPaymentLink || null,
        subscriptionOrderId: doc.subscriptionOrderId || null,
        subscriptionPaidAt: doc.subscriptionPaidAt || null,
        subscriptionPaidAmount: doc.subscriptionPaidAmount || 0,
        payoutApprovalStatus: doc.payoutApprovalStatus || "pending",
        payoutApprovedAt: doc.payoutApprovedAt || null,
        payoutApprovedBy: doc.payoutApprovedBy || null,
        registrationSource: doc.registrationSource || (doc.createdByName === "direct_registration" ? "direct" : "admin"),
        isDirectRegistration: doc.isDirectRegistration ?? (doc.registrationSource === "direct" || doc.createdByName === "direct_registration"),
        studentDashboardType: doc.studentDashboardType || doc.student_dashboard_type || "new",
      };
      writeInstitutesMetadata(metadata);
    }

    if (this.tableName === "students" && data && data.id) {
      const metadata = readStudentMetadata();
      metadata[data.id] = {
        customFields: doc.customFields ?? {},
        batches: doc.batches ?? (doc.batch ? [doc.batch] : []),
        totalFees: doc.totalFees ?? 0,
        paidAmount: doc.paidAmount ?? 0,
        pendingAmount: doc.pendingAmount ?? 0,
        feePlanType: doc.feePlanType ?? "monthly",
        dueDate: doc.dueDate ?? "",
        paymentHistory: doc.paymentHistory ?? [],
        dashboardType: doc.dashboardType || doc.dashboard_type || "new",
      };
      writeStudentMetadata(metadata);
    }

    if (this.tableName === "users" && data && data.id) {
      const metadata = readUserMetadata();
      metadata[data.id] = {
        payoutConfig: doc.payoutConfig ?? null,
      };
      writeUserMetadata(metadata);
    }

    if (this.tableName === "sales_leads" && data && data.id) {
      const metadata = readLeadsMetadata();
      metadata[data.id] = {
        state: doc.state ?? "",
        district: doc.district ?? "",
        address: doc.address ?? "",
        googleBusinessLink: doc.googleBusinessLink ?? "",
        addedBy: doc.addedBy ?? null,
        addedByName: doc.addedByName ?? "",
      };
      writeLeadsMetadata(metadata);
    }

    if (data && ["video_lectures", "video_playlists", "video_uploads"].includes(this.tableName)) {
      try {
        const mergedObj = { ...data };
        if (doc && typeof doc === "object") {
          for (const [k, v] of Object.entries(doc)) {
            if (v !== undefined && v !== null && v !== "") {
              mergedObj[k] = v;
            }
          }
        }
        const createdDoc = new SupabaseDocument(this.tableName, mergedObj, this);
        syncVideoFallback(createdDoc);
      } catch (_) {}
    }

    return new SupabaseDocument(this.tableName, data || payload, this);
  }

  async insertMany(docs) {
    return this.create(docs);
  }

  async updateOne(filter = {}, update = {}) {
    if (this.tableName === "error_logs") {
      const payload = update.$set ? update.$set : update;
      const isReadVal = payload.isRead !== undefined ? payload.isRead : payload.is_read;
      if (isReadVal !== undefined) {
        let query = this.supabase.from("error_logs").select("id, context");
        query = this.applyFilters(query, filter);
        const { data: rows, error: selectErr } = await query.limit(200);
        if (selectErr) throw selectErr;
        let modifiedCount = 0;
        if (rows && rows.length > 0) {
          for (const row of rows) {
            const ctx = (typeof row.context === "object" && row.context !== null) ? row.context : {};
            const { error: updErr } = await this.supabase
              .from("error_logs")
              .update({
                context: {
                  ...ctx,
                  isRead: isReadVal
                }
              })
              .eq("id", row.id);
            if (!updErr) modifiedCount++;
          }
        }
        return { matchedCount: rows?.length || 0, modifiedCount };
      }
    }

    if (MISSING_TABLES.has(this.tableName)) {
      const fallbackData = readFallbackData(this.tableName);
      let matchedCount = 0;
      let modifiedCount = 0;

      for (const doc of fallbackData) {
        if (matchFilter(doc, filter)) {
          applyUpdateJson(doc, update);
          matchedCount++;
          modifiedCount++;
        }
      }

      if (modifiedCount > 0) {
        writeFallbackData(this.tableName, fallbackData);
      }
      return { matchedCount, modifiedCount };
    }

    const payload = update.$set ? update.$set : update;
    const dbPayload = {};
    const uuidPayloadKeys = ["id", "institute_id", "created_by", "batch_id", "teacher_id", "student_id", "user_id", "parent_admin", "admin_user", "test_series_id", "organization_id", "organization", "parent_institute", "owner_user"];
    for (const [key, val] of Object.entries(payload)) {
      if (key.startsWith("$")) continue;
      const dbKey = camelToSnake(key);
      if (uuidPayloadKeys.includes(dbKey) && typeof val === "string") {
        const isUuid = /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/.test(val);
        dbPayload[dbKey] = isUuid ? val : toValidUUID(val);
      } else {
        dbPayload[dbKey] = val;
      }
    }

    let query = this.supabase.from(this.tableName).update(dbPayload);
    query = this.applyFilters(query, filter);

    const { data, error } = await query.select();
    if (error && (error.code === "PGRST205" || error.code === "42P01" || (error.message && (error.message.includes("schema cache") || error.message.includes("relation"))))) {
      console.warn(`Table "${this.tableName}" does not exist in DB, ignoring updateOne.`);
      return { matchedCount: 0, modifiedCount: 0 };
    }
    if (error) throw error;
    return { matchedCount: data?.length || 0, modifiedCount: data?.length || 0 };
  }

  async deleteOne(filter = {}) {
    if (this.tableName === "error_logs") {
      let query = this.supabase.from("error_logs").delete();
      if (!filter || Object.keys(filter).length === 0) {
        query = query.neq("id", "00000000-0000-0000-0000-000000000000");
      } else if (filter._id || filter.id) {
        query = query.eq("id", filter._id || filter.id);
      } else {
        query = this.applyFilters(query, filter);
      }
      const { data, error } = await query.select();
      if (error) throw error;
      return { deletedCount: data?.length || 0 };
    }

    if (MISSING_TABLES.has(this.tableName)) {
      const fallbackData = readFallbackData(this.tableName);
      const remaining = [];
      let deletedCount = 0;

      for (const doc of fallbackData) {
        if (matchFilter(doc, filter)) {
          deletedCount++;
        } else {
          remaining.push(doc);
        }
      }

      if (deletedCount > 0) {
        writeFallbackData(this.tableName, remaining);
      }
      return { deletedCount };
    }

    if (this.tableName === "test_marks" && filter._id && String(filter._id).includes("_")) {
      const [realId, studentUuid] = String(filter._id).split("_");
      
      const { data: testRow } = await this.supabase
        .from("test_marks")
        .select("*")
        .eq("id", realId)
        .maybeSingle();
        
      if (testRow) {
        const newMarksMap = { ...(testRow.marks || {}) };
        delete newMarksMap[studentUuid];
        
        if (Object.keys(newMarksMap).length === 0) {
          const { error } = await this.supabase
            .from("test_marks")
            .delete()
            .eq("id", realId);
          if (error && (error.code === "PGRST205" || error.code === "42P01" || (error.message && (error.message.includes("schema cache") || error.message.includes("relation"))))) {
          MISSING_TABLES.add(this._tableName);
          const fallbackData = readFallbackData(this._tableName);
          if (!this._id && !this.id) {
            this._id = crypto.randomUUID();
            this.id = this._id;
          }
          const plainObj = typeof this.toObject === "function" ? this.toObject() : { ...this };
          const idx = fallbackData.findIndex(doc => (doc[pKeyCol] && doc[pKeyCol] === pKeyVal) || doc.id === this._id || doc._id === this._id);
          if (idx !== -1) {
            fallbackData[idx] = { ...fallbackData[idx], ...plainObj };
          } else {
            fallbackData.push(plainObj);
          }
          writeFallbackData(this._tableName, fallbackData);
          return this;
        }

        if (error) throw error;
        } else {
          const { error } = await this.supabase
            .from("test_marks")
            .update({ marks: newMarksMap })
            .eq("id", realId);
          if (error && (error.code === "PGRST205" || error.code === "42P01" || (error.message && (error.message.includes("schema cache") || error.message.includes("relation"))))) {
          MISSING_TABLES.add(this._tableName);
          const fallbackData = readFallbackData(this._tableName);
          if (!this._id && !this.id) {
            this._id = crypto.randomUUID();
            this.id = this._id;
          }
          const plainObj = typeof this.toObject === "function" ? this.toObject() : { ...this };
          const idx = fallbackData.findIndex(doc => (doc[pKeyCol] && doc[pKeyCol] === pKeyVal) || doc.id === this._id || doc._id === this._id);
          if (idx !== -1) {
            fallbackData[idx] = { ...fallbackData[idx], ...plainObj };
          } else {
            fallbackData.push(plainObj);
          }
          writeFallbackData(this._tableName, fallbackData);
          return this;
        }

        if (error) throw error;
        }
      }
      return { deletedCount: 1 };
    }

    let query = this.supabase.from(this.tableName).delete();
    query = this.applyFilters(query, filter);

    const { data, error } = await query.select();
    if (error && (error.code === "PGRST205" || error.code === "42P01" || (error.message && (error.message.includes("schema cache") || error.message.includes("relation"))))) {
      console.warn(`Table "${this.tableName}" does not exist in DB, ignoring deleteOne.`);
      return { deletedCount: 0 };
    }
    if (error) throw error;
    return { deletedCount: data?.length || 0 };
  }

  async deleteMany(filter = {}) {
    return this.deleteOne(filter);
  }

  async updateMany(filter = {}, update = {}) {
    return this.updateOne(filter, update);
  }

  async findByIdAndUpdate(id, update = {}, options = {}) {
    if (this.tableName === "error_logs") {
      const { data: existing, error: findErr } = await this.supabase
        .from("error_logs")
        .select("*")
        .eq("id", id)
        .maybeSingle();

      if (findErr) throw findErr;
      if (!existing) return null;

      const existingContext = (typeof existing.context === "object" && existing.context !== null) ? existing.context : {};
      const payload = update.$set ? update.$set : update;
      const updatedContext = { ...existingContext };

      for (const [k, v] of Object.entries(payload)) {
        if (k === "isRead" || k === "is_read") {
          updatedContext.isRead = v;
        } else if (k === "message") {
          existing.message = v;
        } else if (k === "stack") {
          existing.stack = v;
        } else {
          updatedContext[k] = v;
        }
      }

      const { data: updated, error } = await this.supabase
        .from("error_logs")
        .update({
          message: existing.message,
          stack: existing.stack,
          context: updatedContext
        })
        .eq("id", id)
        .select()
        .maybeSingle();

      if (error) throw error;
      return updated ? new SupabaseDocument("error_logs", updated, this) : null;
    }

    if (MISSING_TABLES.has(this.tableName)) {
      const fallbackData = readFallbackData(this.tableName);
      const index = fallbackData.findIndex(doc => String(doc.id) === String(id) || String(doc._id) === String(id));
      if (index === -1) return null;

      const updated = applyUpdateJson(fallbackData[index], update);
      writeFallbackData(this.tableName, fallbackData);
      return new SupabaseDocument(this.tableName, updated, this);
    }

    const payload = update.$set ? { ...update, ...update.$set } : { ...update };
    delete payload.$set;
    const dbPayload = {};
    for (const [key, val] of Object.entries(payload)) {
      if (key.startsWith("$")) continue;
      const dbKey = camelToSnake(key);
      dbPayload[dbKey] = val;
    }

    const { data, error } = await this.supabase
      .from(this.tableName)
      .update(dbPayload)
      .eq("id", id)
      .select()
      .maybeSingle();

    if (error && (error.code === "PGRST205" || error.code === "42P01" || (error.message && (error.message.includes("schema cache") || error.message.includes("relation"))))) {
      console.warn(`Table "${this.tableName}" does not exist in DB, ignoring findByIdAndUpdate.`);
      return null;
    }
    if (error) throw error;
    return data ? new SupabaseDocument(this.tableName, data, this) : null;
  }

  async findByIdAndDelete(id) {
    if (MISSING_TABLES.has(this.tableName)) {
      const fallbackData = readFallbackData(this.tableName);
      const index = fallbackData.findIndex(doc => String(doc.id) === String(id) || String(doc._id) === String(id));
      if (index === -1) return null;

      const [deleted] = fallbackData.splice(index, 1);
      writeFallbackData(this.tableName, fallbackData);
      return new SupabaseDocument(this.tableName, deleted, this);
    }

    const { data, error } = await this.supabase
      .from(this.tableName)
      .delete()
      .eq("id", id)
      .select()
      .maybeSingle();

    if (error && (error.code === "PGRST205" || error.code === "42P01" || (error.message && (error.message.includes("schema cache") || error.message.includes("relation"))))) {
      console.warn(`Table "${this.tableName}" does not exist in DB, ignoring findByIdAndDelete.`);
      return null;
    }
    if (error) throw error;
    return data ? new SupabaseDocument(this.tableName, data, this) : null;
  }

  async findOneAndDelete(filter = {}) {
    if (MISSING_TABLES.has(this.tableName)) {
      const fallbackData = readFallbackData(this.tableName);
      const index = fallbackData.findIndex(doc => matchFilter(doc, filter));
      if (index === -1) return null;

      const [deleted] = fallbackData.splice(index, 1);
      writeFallbackData(this.tableName, fallbackData);
      return new SupabaseDocument(this.tableName, deleted, this);
    }

    let query = this.supabase.from(this.tableName).delete();
    query = this.applyFilters(query, filter);
    const { data, error } = await query.select().maybeSingle();

    if (error && (error.code === "PGRST205" || error.code === "42P01" || (error.message && (error.message.includes("schema cache") || error.message.includes("relation"))))) {
      console.warn(`Table "${this.tableName}" does not exist in DB, ignoring findOneAndDelete.`);
      return null;
    }
    if (error) throw error;
    return data ? new SupabaseDocument(this.tableName, data, this) : null;
  }

  async findOneAndUpdate(filter = {}, update = {}, options = {}) {
    if (MISSING_TABLES.has(this.tableName)) {
      const fallbackData = readFallbackData(this.tableName);
      let index = fallbackData.findIndex(doc => matchFilter(doc, filter));

      if (index === -1) {
        if (options.upsert) {
          const newDoc = {
            id: crypto.randomUUID(),
            _id: crypto.randomUUID(),
            createdAt: new Date().toISOString(),
            updatedAt: new Date().toISOString(),
          };
          applyUpdateJson(newDoc, update);
          if (filter.key && !newDoc.key) newDoc.key = filter.key;
          fallbackData.push(newDoc);
          writeFallbackData(this.tableName, fallbackData);
          return new SupabaseDocument(this.tableName, newDoc, this);
        }
        return null;
      }

      const updated = applyUpdateJson(fallbackData[index], update);
      fallbackData[index] = updated;
      writeFallbackData(this.tableName, fallbackData);
      return new SupabaseDocument(this.tableName, updated, this);
    }

    let existing = await this.findOne(filter);
    if (!existing) {
      if (options.upsert) {
        const payload = update.$set ? update.$set : update;
        return await this.create({ ...filter, ...payload });
      }
      return null;
    }

    const payload = update.$set ? update.$set : update;
    const dbPayload = {};
    for (const [key, val] of Object.entries(payload)) {
      if (key.startsWith("$")) continue;
      const dbKey = camelToSnake(key);
      dbPayload[dbKey] = val;
    }

    if (this.tableName === "students") {
      stripStudentNonColumnFields(dbPayload);
    }

    const uuidPayloadKeys = ["id", "institute_id", "created_by", "batch_id", "teacher_id", "student_id", "user_id", "parent_admin", "admin_user", "test_series_id", "organization_id", "organization", "parent_institute", "owner_user"];
    for (const key of uuidPayloadKeys) {
      if (key in dbPayload) {
        if (dbPayload[key] === "" || dbPayload[key] === undefined || dbPayload[key] === "null") {
          dbPayload[key] = null;
        } else if (dbPayload[key] && typeof dbPayload[key] === "string") {
          const isUuid = /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/.test(dbPayload[key]);
          if (!isUuid) {
            dbPayload[key] = toValidUUID(dbPayload[key]);
          }
        }
      }
    }

    const { data, error } = await this.supabase
      .from(this.tableName)
      .update(dbPayload)
      .eq("id", existing.id || existing._id)
      .select()
      .maybeSingle();

    if (error) throw error;

    if (this.tableName === "batches" && data && data.id) {
      const metadata = readBatchesMetadata();
      metadata[data.id] = {
        ...(metadata[data.id] || {}),
        status: data.status ?? "active",
        session: data.session ?? metadata[data.id]?.session ?? ""
      };
      writeBatchesMetadata(metadata);
    }
    return data ? new SupabaseDocument(this.tableName, data, this) : null;
  }

  async countDocuments(filter = {}) {
    if (MISSING_TABLES.has(this.tableName)) {
      const fallbackData = readFallbackData(this.tableName);
      const filtered = fallbackData.filter(doc => matchFilter(doc, filter));
      return filtered.length;
    }

    let attempt = 0;
    const currentFilter = { ...filter };

    if (this.tableName === "institutes" && (currentFilter.leadApiKey || currentFilter.lead_api_key)) {
      const keyToFind = currentFilter.leadApiKey || currentFilter.lead_api_key;
      const metadata = readInstitutesMetadata();
      const instId = Object.keys(metadata).find(id => metadata[id].leadApiKey === keyToFind);
      if (instId) {
        currentFilter.id = instId;
        delete currentFilter.leadApiKey;
        delete currentFilter.lead_api_key;
      }
    }

    if (this.tableName === "institutes" && (currentFilter.registrationSource !== undefined || currentFilter.isDirectRegistration !== undefined)) {
      const allInsts = await this.find(filter);
      return allInsts.length;
    }

    for (const key of ["user", "institute", "institute_id", "instituteId"]) {
      if (currentFilter[key] && typeof currentFilter[key] === "string" && /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/.test(currentFilter[key])) {
        const { data: userData } = await this.supabase
          .from("users")
          .select("institute_id")
          .eq("id", currentFilter[key])
          .maybeSingle();
        if (userData && userData.institute_id) {
          currentFilter[key] = userData.institute_id;
        }
      }
    }
    stripKnownMissingColumns(this.tableName, currentFilter);
    while (attempt < 5) {
      let query = this.supabase.from(this.tableName).select("*", { count: "exact" }).limit(0);
      query = this.applyFilters(query, currentFilter);

      const { count, error } = await query;
      if (error && error.message && error.message.includes("does not exist")) {
        const match = error.message.match(/column "?([^"\s]+)"?/i);
        if (match && match[1]) {
          let badCol = match[1];
          if (badCol.includes(".")) {
            badCol = badCol.split(".")[1];
          }
          recordMissingColumn(this.tableName, badCol);
          stripKnownMissingColumns(this.tableName, currentFilter);
          attempt++;
          continue;
        }
      }
      if (error && (error.code === "PGRST205" || error.code === "42P01" || (error.message && (error.message.includes("schema cache") || error.message.includes("relation"))))) {
        console.warn(`Table "${this.tableName}" does not exist in DB, returning count 0.`);
        return 0;
      }
      if (error) {
        console.error(`countDocuments DB Error details on table "${this.tableName}":`, JSON.stringify(error, null, 2));
        throw error;
      }
      return count || 0;
    }
    return 0;
  }

  async aggregate(pipeline = []) {
    let matchStage = (pipeline || []).find(stage => stage.$match);
    let filter = matchStage?.$match || {};
    
    const { data: allInsts } = await this.supabase.from("institutes").select("id, admin_email");
    const demoIds = (allInsts || [])
      .filter(i => (i.admin_email && i.admin_email.toLowerCase().includes("demo")))
      .map(i => i.id);

    let query = this.supabase.from("students").select("enrollment_number, institute_id");

    if (filter.user && typeof filter.user === "string") {
      const matchId = filter.user;
      const isUuidStr = /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/.test(matchId);
      const queryUuid = isUuidStr ? matchId : toValidUUID(matchId);

      let userData = null;
      try {
        const { data } = await this.supabase.from("users").select("institute_id").eq("id", queryUuid).maybeSingle();
        userData = data;
      } catch (_) {}

      if (userData && userData.institute_id) {
        query = query.eq("institute_id", userData.institute_id);
      } else {
        query = query.eq("institute_id", queryUuid);
      }
    }

    if (filter.isDemoAccount === false || filter.isDemoAccount?.$ne === true) {
      if (demoIds.length > 0) {
        query = query.not("institute_id", "in", `(${demoIds.join(",")})`);
      }
    }

    if (filter.lastActiveAt) {
      let minTime = filter.lastActiveAt.$gte || filter.lastActiveAt;
      if (minTime) {
        query = query.gte("last_active_at", minTime instanceof Date ? minTime.toISOString() : minTime);
      }
    }

    let { data, error } = await query;
      
    if (error && error.message && error.message.includes("last_active_at")) {
      let retryQuery = this.supabase.from("students").select("enrollment_number, institute_id");
      if (filter.user && typeof filter.user === "string") {
        const matchId = filter.user;
        const isUuidStr = /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/.test(matchId);
        const queryUuid = isUuidStr ? matchId : toValidUUID(matchId);

        let userData = null;
        try {
          const { data } = await this.supabase.from("users").select("institute_id").eq("id", queryUuid).maybeSingle();
          userData = data;
        } catch (_) {}

        if (userData && userData.institute_id) {
          retryQuery = retryQuery.eq("institute_id", userData.institute_id);
        } else {
          retryQuery = retryQuery.eq("institute_id", queryUuid);
        }
      }
      if (filter.isDemoAccount === false || filter.isDemoAccount?.$ne === true) {
        if (demoIds.length > 0) {
          retryQuery = retryQuery.not("institute_id", "in", `(${demoIds.join(",")})`);
        }
      }
      const retry = await retryQuery;
      data = retry.data;
      error = retry.error;
    }
      
    if (error) throw error;
    
    const uniqueEnrollments = new Set(
      (data || [])
        .filter(row => {
          if (filter.isDemoAccount === false || filter.isDemoAccount?.$ne === true) {
            if (demoIds.includes(row.institute_id)) return false;
          }
          return true;
        })
        .map(row => row.enrollment_number)
    );
    return [{ count: uniqueEnrollments.size }];
  }
}

const mockMongoose = {
  Schema: class Schema {
    constructor(definition, options) {
      this.definition = definition;
      this.options = options;
    }
    virtual(name, options) {
      return {
        get(fn) {
          return this;
        },
        set(fn) {
          return this;
        }
      };
    }
    index(fields, options) {
      return this;
    }
    pre(hookName, fn) {
      return this;
    }
    post(hookName, fn) {
      return this;
    }
  },
  models: {},
  model(modelName, schema, collectionName) {
    if (this.models && this.models[modelName]) {
      return this.models[modelName];
    }
    let tableName = collectionName || "";
    if (!tableName) {
      if (modelName === "User") tableName = "users";
      else if (modelName === "Student") tableName = "students";
      else if (modelName === "Batch") tableName = "batches";
      else if (modelName === "Institute") tableName = "institutes";
      else if (modelName === "Note") tableName = "notes";
      else if (modelName === "Quiz") tableName = "quizzes";
      else if (modelName === "QuizAttempt") tableName = "quiz_attempts";
      else if (modelName === "TestResult") tableName = "test_marks";
      else if (modelName === "UptimeEvent") tableName = "uptime_events";
      else if (modelName === "SystemMetric") tableName = "system_metrics";
      else if (modelName === "SystemSetting") tableName = "system_settings";
      else if (modelName === "VideoLecture") tableName = "video_lectures";
      else if (modelName === "VideoPlaylist") tableName = "video_playlists";
      else if (modelName === "VideoPlaylistItem") tableName = "video_playlist_items";
      else if (modelName === "VideoRelease") tableName = "video_releases";
      else if (modelName === "VideoReleaseStudent") tableName = "video_release_students";
      else if (modelName === "VideoUpload") tableName = "video_uploads";
      else if (modelName === "InstituteVideoStorage") tableName = "institute_video_storage";
      else if (modelName === "VideoWatchLog") tableName = "video_watch_logs";
      else if (modelName === "Notice") tableName = "notices";
      else if (modelName === "SystemLog" || modelName === "SystemLogs") tableName = "error_logs";
      else if (modelName === "Lead") tableName = "leads";
      else if (modelName === "LeadForm") tableName = "lead_forms";
      else if (modelName === "TestSeriesFolder") tableName = "test_series_folders";
      else if (modelName === "TestSeries") tableName = "test_series";
      else if (modelName === "InstituteTestSeriesAccess") tableName = "institute_test_series";
      else if (modelName === "TestSeriesAttempt") tableName = "test_series_attempts";
      else if (modelName === "TestSeriesCategory") tableName = "test_series_categories";
      else if (modelName === "WhatsappLog") tableName = "whatsapp_logs";
      else if (modelName === "ActivityLog") tableName = "activity_logs";
      else if (modelName === "CashfreePayment") tableName = "cashfree_payments";
      else if (modelName === "ContactMessage" || modelName === "ContactMessages") tableName = "contactmessages";
      else if (modelName === "SalesLead" || modelName === "SalesLeads") tableName = "sales_leads";
      else if (modelName === "SalesTerritory" || modelName === "SalesTerritories") tableName = "sales_territory_assignments";
      else if (modelName === "CustomPage") tableName = "custom_pages";
      else if (modelName === "Notification") tableName = "notifications";
      else if (modelName === "SupportFaq" || modelName === "SupportFaqs") tableName = "support_faqs";
      else if (modelName === "SupportTicket" || modelName === "SupportTickets") tableName = "support_tickets";
      else if (modelName === "SupportTutorial" || modelName === "SupportTutorials") tableName = "support_tutorials";
      else if (modelName === "AiHarvestLog" || modelName === "AiHarvestLogs") tableName = "ai_harvest_logs";
      else if (modelName === "AiUsageLog" || modelName === "AiUsageLogs") tableName = "ai_usage_logs";
      else if (modelName === "Product" || modelName === "Products") tableName = "products";
      else if (modelName === "Order" || modelName === "Orders") tableName = "orders";
      else if (modelName === "StudentAddress" || modelName === "StudentAddresses") tableName = "student_addresses";
      else if (modelName === "StaffAttendance" || modelName === "StaffAttendances") tableName = "staff_attendances";
      else if (modelName === "InstituteExpense" || modelName === "InstituteExpenses") tableName = "institute_expenses";
      else if (modelName === "InstituteIncome" || modelName === "InstituteIncomes") tableName = "institute_incomes";
      else if (modelName === "StaffSalary" || modelName === "StaffSalaries") tableName = "staff_salaries";
      else if (modelName === "DirectRegistration" || modelName === "DirectRegistrations") tableName = "direct_registrations";
      else if (modelName === "PushNotificationLog" || modelName === "PushNotificationLogs") tableName = "push_notification_logs";
      else if (modelName === "ConsentRecord" || modelName === "ConsentRecords") tableName = "consent_records";
      else if (modelName === "GrievanceTicket" || modelName === "GrievanceTickets") tableName = "grievance_tickets";
      else if (modelName === "DataAccessLog" || modelName === "DataAccessLogs") tableName = "data_access_logs";
      else if (modelName === "DpdpRetentionNotice" || modelName === "DpdpRetentionNotices") tableName = "dpdp_retention_notices";
      else if (modelName === "SmsOtpLog" || modelName === "SmsOtpLogs") tableName = "sms_otp_logs";
      else if (modelName === "MarketingTemplate" || modelName === "MarketingTemplates") tableName = "marketing_templates";
      else if (modelName === "MarketingMedia" || modelName === "MarketingMedias") tableName = "marketing_media";
      else if (modelName === "MarketingCategory" || modelName === "MarketingCategories") tableName = "marketing_categories";
      else if (modelName === "MarketingTemplateV2" || modelName === "MarketingTemplatesV2") tableName = "marketing_templates_v2";
      else if (modelName === "MarketingTemplateVersion" || modelName === "MarketingTemplateVersions") tableName = "marketing_template_versions";
      else if (modelName === "MarketingAsset" || modelName === "MarketingAssets") tableName = "marketing_assets";
      else if (modelName === "InstituteMarketingDesign" || modelName === "InstituteMarketingDesigns") tableName = "institute_marketing_designs";
      else if (modelName === "MarketingExport" || modelName === "MarketingExports") tableName = "marketing_exports";
      else if (modelName === "MarketingTemplateUsage" || modelName === "MarketingTemplateUsages") tableName = "marketing_template_usage";
      else if (modelName === "Organization" || modelName === "Organizations") tableName = "organizations";
      else if (modelName === "UserBranchMembership" || modelName === "UserBranchMemberships") tableName = "user_branch_memberships";
      else if (modelName === "StreakTask" || modelName === "StreakTasks") tableName = "streak_tasks";
      else if (modelName === "Badge" || modelName === "Badges") tableName = "badges";
      else if (modelName === "StudentStreak" || modelName === "StudentStreaks") tableName = "student_streaks";
      else if (modelName === "AgentTestSeries" || modelName === "AgentTestSeriesList") tableName = "agent_test_series";
      else if (modelName === "AgentStateConfig" || modelName === "AgentStateConfigs") tableName = "agent_state_configs";
      else tableName = modelName.toLowerCase() + "s";

      if (tableName === "marketingtemplates" || tableName === "marketingtemplate") tableName = "marketing_templates";
      if (tableName === "marketingmedias" || tableName === "marketingmedia") tableName = "marketing_media";
      if (tableName === "system_logs" || tableName === "systemlogs") tableName = "error_logs";
      if (tableName === "contact_messages") tableName = "contactmessages";
      if (tableName === "cashfreepayments" || tableName === "cashfreepayment") tableName = "cashfree_payments";
      if (tableName === "supportfaqs" || tableName === "supportfaq") tableName = "support_faqs";
      if (tableName === "supporttickets" || tableName === "supportticket") tableName = "support_tickets";
      if (tableName === "supporttutorials" || tableName === "supporttutorial") tableName = "support_tutorials";
      if (tableName === "aiharvestlogs" || tableName === "aiharvestlog") tableName = "ai_harvest_logs";
      if (tableName === "streaktasks" || tableName === "streaktask") tableName = "streak_tasks";
      if (tableName === "studentstreaks" || tableName === "studentstreak") tableName = "student_streaks";
      if (tableName === "studentpasses" || tableName === "studentpass" || tableName === "classtechpasses" || tableName === "classtechpass") tableName = "student_classtech_passes";
    }

    const modelInstance = new SupabaseModel(tableName);

    function ModelConstructor(data = {}) {
      return new SupabaseDocument(tableName, data, modelInstance);
    }

    Object.setPrototypeOf(ModelConstructor, modelInstance);
    for (const key of Object.getOwnPropertyNames(Object.getPrototypeOf(modelInstance))) {
      if (key !== "constructor" && typeof modelInstance[key] === "function") {
        ModelConstructor[key] = modelInstance[key].bind(modelInstance);
      }
    }
    for (const [key, val] of Object.entries(modelInstance)) {
      ModelConstructor[key] = val;
    }

    if (!this.models) this.models = {};
    this.models[modelName] = ModelConstructor;

    return ModelConstructor;
  },
  Types: {
    ObjectId: (function() {
      function ObjectId(val) {
        if (!(this instanceof ObjectId)) {
          return val;
        }
        this.value = val;
      }
      ObjectId.prototype.toString = function() {
        return this.value;
      };
      ObjectId.prototype.valueOf = function() {
        return this.value;
      };
      ObjectId.isValid = function(val) {
        return typeof val === "string" && val.length === 24 && /^[0-9a-fA-F]{24}$/.test(val);
      };
      return ObjectId;
    })()
  }
};

mockMongoose.Schema.Types = {
  ObjectId: "ObjectId",
  Mixed: "Mixed",
};

export default mockMongoose;
