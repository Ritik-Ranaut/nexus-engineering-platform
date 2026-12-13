import { Schema, model } from "mongoose";

const manifestEntrySchema = new Schema(
  {
    filePath: { type: String, required: true, maxlength: 1_024 },
    sizeBytes: { type: Number, required: true, min: 0 },
    fileType: { type: String, required: true, maxlength: 64 },
    contentHash: { type: String, maxlength: 128 },
    status: {
      type: String,
      enum: ["indexed", "excluded", "failed"],
      required: true
    },
    reason: { type: String, maxlength: 240 }
  },
  { _id: false }
);

const importManifestSchema = new Schema(
  {
    ownerId: { type: String, required: true },
    projectId: { type: String, required: true },
    generation: { type: Number, required: true },
    sourceType: {
      type: String,
      enum: ["github", "zip", "folder", "files"],
      required: true
    },
    repositoryUrl: { type: String, maxlength: 2_048 },
    branch: { type: String, maxlength: 255 },
    subdirectory: { type: String, maxlength: 512 },
    commitSha: { type: String, maxlength: 64 },
    integrityStatus: {
      type: String,
      enum: ["verified", "partial", "failed"],
      required: true,
      default: "verified"
    },
    counts: {
      totalDiscovered: { type: Number, required: true, min: 0 },
      importedCount: { type: Number, required: true, min: 0 },
      parsedCount: { type: Number, required: true, min: 0 },
      indexedCount: { type: Number, required: true, min: 0 },
      excludedCount: { type: Number, required: true, min: 0 },
      failedCount: { type: Number, required: true, min: 0 }
    },
    detectedStack: {
      languages: { type: [String], default: [] },
      frameworks: { type: [String], default: [] },
      services: { type: [String], default: [] },
      workspaces: { type: [String], default: [] },
      hasTests: { type: Boolean, default: false },
      hasDocs: { type: Boolean, default: false }
    },
    entries: { type: [manifestEntrySchema], default: [] },
    importErrors: { type: [String], default: [] }
  },
  { timestamps: true, versionKey: false, collection: "import_manifests" }
);

importManifestSchema.index(
  { ownerId: 1, projectId: 1, generation: 1 },
  { unique: true }
);

export const ImportManifest = model("ImportManifest", importManifestSchema);
