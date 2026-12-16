import { inflateRawSync } from "node:zlib";
import { AppError } from "../utils/app-error.js";
import {
  classifyExclusionReason,
  decodeRepositoryFileContent,
  isPathIgnoredByGitignore,
  normalizeRepositoryPath,
  parseGitignoreRules,
  type DiscoveredRepositoryEntry,
  type GitignoreRule,
  type RepositoryDiscoveryResult,
  type RepositoryFileInput
} from "../utils/repository-input.js";

const END_OF_CENTRAL_DIR_SIG = 0x06054b50;
const CENTRAL_DIR_SIG = 0x02014b50;
const LOCAL_FILE_SIG = 0x04034b50;

const MAX_ZIP_ARCHIVE_BYTES = 25_000_000;
const MAX_ZIP_ENTRIES = 5_000;
const MAX_INDEXABLE_FILES = 1_000;
const MAX_FILE_BYTES = 1_000_000;
const MAX_TOTAL_UNCOMPRESSED_BYTES = 20_000_000;

interface ZipCentralEntry {
  fileName: string;
  compressionMethod: number;
  flags: number;
  compressedSize: number;
  uncompressedSize: number;
  externalAttributes: number;
  localHeaderOffset: number;
}

const findEndOfCentralDirectory = (buffer: Buffer): number => {
  const minOffset = Math.max(0, buffer.length - 65_557);
  for (let offset = buffer.length - 22; offset >= minOffset; offset -= 1) {
    if (buffer.readUInt32LE(offset) === END_OF_CENTRAL_DIR_SIG) {
      const commentLength = buffer.readUInt16LE(offset + 20);
      if (offset + 22 + commentLength === buffer.length) {
        return offset;
      }
    }
  }
  return -1;
};

const parseCentralDirectory = (buffer: Buffer): ZipCentralEntry[] => {
  if (buffer.length < 22) {
    throw new AppError(400, "The uploaded file is not a valid ZIP archive", "INVALID_ZIP_ARCHIVE");
  }
  const eocdOffset = findEndOfCentralDirectory(buffer);
  if (eocdOffset < 0) {
    throw new AppError(400, "The ZIP archive central directory is missing or corrupted", "CORRUPTED_ZIP_ARCHIVE");
  }
  const diskNumber = buffer.readUInt16LE(eocdOffset + 4);
  const startDisk = buffer.readUInt16LE(eocdOffset + 6);
  const totalEntries = buffer.readUInt16LE(eocdOffset + 10);
  const centralDirSize = buffer.readUInt32LE(eocdOffset + 12);
  const centralDirOffset = buffer.readUInt32LE(eocdOffset + 16);

  if (diskNumber !== 0 || startDisk !== 0 || totalEntries === 0xffff || centralDirOffset === 0xffffffff) {
    throw new AppError(400, "Multi-disk or ZIP64 archives are not supported", "UNSUPPORTED_ZIP_FORMAT");
  }
  if (totalEntries > MAX_ZIP_ENTRIES) {
    throw new AppError(413, `ZIP archive exceeds the ${MAX_ZIP_ENTRIES}-entry inspection limit`, "ZIP_ENTRY_LIMIT");
  }
  if (centralDirOffset + centralDirSize > eocdOffset) {
    throw new AppError(400, "The ZIP archive central directory bounds are corrupted", "CORRUPTED_ZIP_ARCHIVE");
  }

  const entries: ZipCentralEntry[] = [];
  let cursor = centralDirOffset;
  for (let i = 0; i < totalEntries; i += 1) {
    if (cursor + 46 > centralDirOffset + centralDirSize || buffer.readUInt32LE(cursor) !== CENTRAL_DIR_SIG) {
      throw new AppError(400, "The ZIP archive contains a corrupted central directory header", "CORRUPTED_ZIP_ARCHIVE");
    }
    const flags = buffer.readUInt16LE(cursor + 8);
    const compressionMethod = buffer.readUInt16LE(cursor + 10);
    const compressedSize = buffer.readUInt32LE(cursor + 20);
    const uncompressedSize = buffer.readUInt32LE(cursor + 24);
    const nameLen = buffer.readUInt16LE(cursor + 28);
    const extraLen = buffer.readUInt16LE(cursor + 30);
    const commentLen = buffer.readUInt16LE(cursor + 32);
    const externalAttributes = buffer.readUInt32LE(cursor + 38);
    const localHeaderOffset = buffer.readUInt32LE(cursor + 42);
    const headerEnd = cursor + 46 + nameLen + extraLen + commentLen;
    if (headerEnd > centralDirOffset + centralDirSize) {
      throw new AppError(400, "The ZIP archive entry metadata is truncated", "CORRUPTED_ZIP_ARCHIVE");
    }
    const utf8 = (flags & 0x0800) !== 0;
    const fileName = buffer.subarray(cursor + 46, cursor + 46 + nameLen).toString(utf8 ? "utf8" : "latin1");
    entries.push({
      fileName,
      compressionMethod,
      flags,
      compressedSize,
      uncompressedSize,
      externalAttributes,
      localHeaderOffset
    });
    cursor = headerEnd;
  }
  return entries;
};

const extractEntryBytes = (buffer: Buffer, entry: ZipCentralEntry): Buffer => {
  const offset = entry.localHeaderOffset;
  if (offset + 30 > buffer.length || buffer.readUInt32LE(offset) !== LOCAL_FILE_SIG) {
    throw new AppError(400, `Corrupted ZIP entry header for ${entry.fileName}`, "CORRUPTED_ZIP_ARCHIVE");
  }
  if ((entry.flags & 0x0001) !== 0) {
    throw new AppError(400, `Encrypted ZIP entries are not supported: ${entry.fileName}`, "ENCRYPTED_ZIP_UNSUPPORTED");
  }
  const nameLen = buffer.readUInt16LE(offset + 26);
  const extraLen = buffer.readUInt16LE(offset + 28);
  const dataStart = offset + 30 + nameLen + extraLen;
  const dataEnd = dataStart + entry.compressedSize;
  if (dataEnd > buffer.length) {
    throw new AppError(400, `Truncated ZIP entry data for ${entry.fileName}`, "CORRUPTED_ZIP_ARCHIVE");
  }
  const compressed = buffer.subarray(dataStart, dataEnd);
  if (entry.compressionMethod === 0) {
    return compressed;
  }
  if (entry.compressionMethod === 8) {
    let inflated: Buffer;
    try {
      inflated = inflateRawSync(compressed, { maxOutputLength: MAX_FILE_BYTES + 1 });
    } catch (error) {
      if (error instanceof Error && /maxOutputLength|buffer length/i.test(error.message)) {
        throw new AppError(413, `ZIP entry ${entry.fileName} exceeds the 1 MB per-file limit`, "ZIP_FILE_TOO_LARGE");
      }
      throw new AppError(400, `Failed to decompress ZIP entry ${entry.fileName}`, "CORRUPTED_ZIP_ARCHIVE");
    }
    if (inflated.length > MAX_FILE_BYTES) {
      throw new AppError(413, `ZIP entry ${entry.fileName} exceeds the 1 MB per-file limit`, "ZIP_FILE_TOO_LARGE");
    }
    return inflated;
  }
  throw new AppError(400, `Unsupported ZIP compression method for ${entry.fileName}`, "UNSUPPORTED_ZIP_FORMAT");
};

const preserveTopLevelDirs = new Set([
  "src", "app", "apps", "packages", "services", "lib", "libs", "test", "tests",
  "__tests__", "public", "assets", "docs", "backend", "frontend", "server",
  "client", "api", "web", "cmd", "pkg", "internal", "components", "pages", "routes"
]);

const detectCommonRootPrefix = (paths: string[]): string | null => {
  if (paths.length === 0) return null;
  const topSegments = new Set(
    paths.map((filePath) => {
      const idx = filePath.indexOf("/");
      return idx > 0 ? filePath.slice(0, idx) : "";
    })
  );
  if (topSegments.size !== 1) return null;
  const [onlyTop] = [...topSegments];
  if (!onlyTop || onlyTop === "__MACOSX" || preserveTopLevelDirs.has(onlyTop.toLowerCase())) return null;
  return `${onlyTop}/`;
};

export const extractZipArchiveFiles = (archiveBuffer: Buffer): RepositoryDiscoveryResult => {
  if (!Buffer.isBuffer(archiveBuffer) || archiveBuffer.length === 0) {
    throw new AppError(400, "Upload a non-empty ZIP archive", "INVALID_ZIP_ARCHIVE");
  }
  if (archiveBuffer.length > MAX_ZIP_ARCHIVE_BYTES) {
    throw new AppError(413, "ZIP archive exceeds the 25 MB upload limit", "ZIP_ARCHIVE_TOO_LARGE");
  }

  const centralEntries = parseCentralDirectory(archiveBuffer);
  const rawFileEntries: { entry: ZipCentralEntry; safePath: string }[] = [];

  for (const entry of centralEntries) {
    const cleaned = entry.fileName.replace(/\\/g, "/");
    if (!cleaned || cleaned.endsWith("/")) continue;
    if (cleaned.startsWith("__MACOSX/") || cleaned.includes("/__MACOSX/")) continue;

    // Validate against ZIP Slip / traversal before any extraction
    const safePath = normalizeRepositoryPath(cleaned);
    const unixMode = (entry.externalAttributes >>> 16) & 0o170000;
    if (unixMode === 0o120000) continue; // Skip symlinks safely
    rawFileEntries.push({ entry, safePath });
  }

  const rootPrefix = detectCommonRootPrefix(rawFileEntries.map((item) => item.safePath));
  let gitignoreRules: GitignoreRule[] = [];
  for (const { entry, safePath } of rawFileEntries) {
    const relativePath = rootPrefix && safePath.startsWith(rootPrefix)
      ? safePath.slice(rootPrefix.length)
      : safePath;
    if (relativePath === ".gitignore" && entry.uncompressedSize <= MAX_FILE_BYTES) {
      try {
        const text = decodeRepositoryFileContent(extractEntryBytes(archiveBuffer, entry));
        if (text) gitignoreRules = parseGitignoreRules(text);
      } catch {
        // Ignore malformed .gitignore
      }
      break;
    }
  }
  const seenPaths = new Set<string>();
  const files: RepositoryFileInput[] = [];
  const manifestEntries: DiscoveredRepositoryEntry[] = [];
  let totalUncompressedBytes = 0;

  for (const { entry, safePath } of rawFileEntries) {
    const relativePath = rootPrefix && safePath.startsWith(rootPrefix)
      ? safePath.slice(rootPrefix.length)
      : safePath;
    if (!relativePath) continue;
    if (seenPaths.has(relativePath)) {
      manifestEntries.push({
        filePath: relativePath,
        sizeBytes: entry.uncompressedSize,
        status: "failed",
        reason: "Duplicate path in ZIP archive"
      });
      continue;
    }
    seenPaths.add(relativePath);

    const exclusionReason = classifyExclusionReason(relativePath) ??
      (isPathIgnoredByGitignore(relativePath, gitignoreRules) ? "Excluded by .gitignore rule" : null);
    if (exclusionReason) {
      manifestEntries.push({
        filePath: relativePath,
        sizeBytes: entry.uncompressedSize,
        status: "excluded",
        reason: exclusionReason
      });
      continue;
    }

    if (entry.uncompressedSize > MAX_FILE_BYTES) {
      throw new AppError(413, `Source file ${relativePath} exceeds the 1 MB per-file limit`, "ZIP_FILE_TOO_LARGE");
    }
    totalUncompressedBytes += entry.uncompressedSize;
    if (totalUncompressedBytes > MAX_TOTAL_UNCOMPRESSED_BYTES) {
      throw new AppError(413, "ZIP archive source contents exceed the 20 MB limit", "ZIP_SIZE_LIMIT");
    }
    if (files.length >= MAX_INDEXABLE_FILES) {
      throw new AppError(413, `ZIP archive contains more than ${MAX_INDEXABLE_FILES} indexable files`, "ZIP_FILE_LIMIT");
    }

    const bytes = extractEntryBytes(archiveBuffer, entry);
    if (bytes.length > MAX_FILE_BYTES) {
      throw new AppError(413, `Source file ${relativePath} exceeds the 1 MB per-file limit`, "ZIP_FILE_TOO_LARGE");
    }
    const content = decodeRepositoryFileContent(bytes);
    if (content === null) {
      manifestEntries.push({
        filePath: relativePath,
        sizeBytes: bytes.length,
        status: "excluded",
        reason: "Binary or non-text content"
      });
      continue;
    }

    files.push({ path: relativePath, content });
    manifestEntries.push({
      filePath: relativePath,
      sizeBytes: bytes.length,
      status: "indexed"
    });
  }

  if (files.length === 0) {
    throw new AppError(400, "No supported source or documentation files were found in this ZIP archive", "NO_INDEXABLE_FILES");
  }

  return {
    files,
    manifestEntries,
    totalDiscovered: rawFileEntries.length
  };
};
