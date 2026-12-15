import type { Response } from "express";
import yazl from "yazl";

export const SALES_TRACKING_PHOTO_EXPORT_MAX_DAYS = 31;
export const SALES_TRACKING_PHOTO_EXPORT_MAX_PHOTOS = 3_000;
export const SALES_TRACKING_PHOTO_EXPORT_MAX_BYTES = 524_288_000; // 500 MiB
export const SALES_TRACKING_PHOTO_EXPORT_MAX_SINGLE_FILE_BYTES = 5_242_880; // 5 MiB (bucket limit)
export const SALES_TRACKING_PHOTO_EXPORT_STORAGE_CONCURRENCY = 4;
export const SALES_TRACKING_PHOTO_EXPORT_PER_FILE_TIMEOUT_MS = 15_000;
export const SALES_TRACKING_PHOTO_EXPORT_MAX_PER_USER_ACTIVE = 1;
export const SALES_TRACKING_PHOTO_EXPORT_MAX_PROCESS_ACTIVE = 3;
export const SALES_TRACKING_PHOTO_EXPORT_OUTPUT_HIGH_WATER_MARK_BYTES = 4 * 1024 * 1024; // 4 MiB backpressure ceiling

export type SalesTrackingExportAttachmentMetadata = {
  attachment_id: string;
  report_id: string;
  business_date: string;
  branch_id: string;
  branch_name: string;
  branch_name_ar: string | null;
  branch_code: string;
  display_order: number;
  original_filename: string;
  mime_type: "image/jpeg" | "image/png" | "image/webp";
  size_bytes: number;
  created_at: string;
  storage_path: string;
};

export type SalesTrackingExportMetadataResult = {
  authority_revision: string;
  items: SalesTrackingExportAttachmentMetadata[];
  total_bytes: number;
};

export type SalesTrackingExportDownloadFailureReason =
  | "missing_object"
  | "timeout"
  | "too_large"
  | "storage_error"
  | "byte_limit_exceeded";

export type SalesTrackingExportObjectDownloadResult =
  | { ok: true; bytes: Uint8Array }
  | { ok: false; reason: Exclude<SalesTrackingExportDownloadFailureReason, "byte_limit_exceeded"> };

export class SalesTrackingPhotoExportLimitError extends Error {
  constructor(
    readonly code: "too_many_days" | "too_many_photos" | "too_many_bytes",
    message: string,
  ) {
    super(message);
    this.name = "SalesTrackingPhotoExportLimitError";
  }
}

export function isSalesTrackingExportDateRangeValid(dateFrom: string, dateTo: string, maxDays = SALES_TRACKING_PHOTO_EXPORT_MAX_DAYS): {
  valid: boolean;
  reason?: "invalid_order" | "too_many_days";
  inclusiveDays?: number;
} {
  const fromMs = Date.parse(`${dateFrom}T00:00:00Z`);
  const toMs = Date.parse(`${dateTo}T00:00:00Z`);
  if (!Number.isFinite(fromMs) || !Number.isFinite(toMs) || fromMs > toMs) {
    return { valid: false, reason: "invalid_order" };
  }
  const inclusiveDays = Math.floor((toMs - fromMs) / 86_400_000) + 1;
  if (inclusiveDays > maxDays) {
    return { valid: false, reason: "too_many_days", inclusiveDays };
  }
  return { valid: true, inclusiveDays };
}

export function buildSalesTrackingExportZipFilename(dateFrom: string, dateTo: string): string {
  return `Sales-Tracking_${dateFrom}_${dateTo}.zip`;
}

const WINDOWS_RESERVED_BASENAMES = new Set([
  "con", "prn", "aux", "nul",
  "com1", "com2", "com3", "com4", "com5", "com6", "com7", "com8", "com9",
  "lpt1", "lpt2", "lpt3", "lpt4", "lpt5", "lpt6", "lpt7", "lpt8", "lpt9",
]);

const MIME_TO_SAFE_EXT: Record<SalesTrackingExportAttachmentMetadata["mime_type"], string> = {
  "image/jpeg": ".jpg",
  "image/png": ".png",
  "image/webp": ".webp",
};

const ALLOWED_EXTENSIONS_BY_MIME: Record<SalesTrackingExportAttachmentMetadata["mime_type"], ReadonlySet<string>> = {
  "image/jpeg": new Set([".jpg", ".jpeg"]),
  "image/png": new Set([".png"]),
  "image/webp": new Set([".webp"]),
};

const CONTROL_AND_BIDI_CHARS = /[\u0000-\u001f\u007f\u202a-\u202e\u2066-\u2069]/g;
const UNSAFE_PATH_CHARS = /[<>:"/\\|?*]/g;

export function sanitizeZipPathSegment(raw: string, fallback: string, maxLength = 80): string {
  let cleaned = raw
    .normalize("NFC")
    .replace(CONTROL_AND_BIDI_CHARS, "")
    .replace(/^[a-zA-Z]:[\\/]+/, "")
    .replace(/(?:^|[\\/])\.\.(?=[\\/]|$)/g, "")
    .replace(/^[\\/]+/, "")
    .replace(/[\\/]+/g, "_")
    .replace(UNSAFE_PATH_CHARS, "_")
    .replace(/\s+/g, " ")
    .trim();

  // Neutralize dot-only segments and leading/trailing dots/spaces/underscores
  cleaned = cleaned.replace(/^[._]+/, "").replace(/[. ]+$/, "").trim();
  if (!cleaned || cleaned === "." || cleaned === "..") {
    cleaned = fallback;
  }

  // Collapse repeated underscores for readability
  cleaned = cleaned.replace(/_+/g, "_");
  if (cleaned.length > maxLength) {
    cleaned = cleaned.slice(0, maxLength).replace(/[. ]+$/, "").trim() || fallback;
  }

  const baseForWindowsCheck = cleaned.split(".")[0]?.toLowerCase() ?? "";
  if (WINDOWS_RESERVED_BASENAMES.has(baseForWindowsCheck)) {
    cleaned = `_${cleaned}`;
  }

  return cleaned;
}

export function sanitizePhotoFilename(
  rawFilename: string | null | undefined,
  mimeType: SalesTrackingExportAttachmentMetadata["mime_type"],
): string {
  const safeDefaultExt = MIME_TO_SAFE_EXT[mimeType] ?? ".jpg";
  const allowedExts = ALLOWED_EXTENSIONS_BY_MIME[mimeType] ?? new Set([safeDefaultExt]);

  const input = (rawFilename ?? "").trim();
  // Take only the trailing basename if a path was ever stored
  const basenameRaw = input.split(/[\\/]/).filter(Boolean).at(-1) ?? "";
  const cleanedRaw = basenameRaw
    .normalize("NFC")
    .replace(CONTROL_AND_BIDI_CHARS, "")
    .replace(UNSAFE_PATH_CHARS, "_")
    .replace(/\s+/g, " ")
    .trim();

  const lastDot = cleanedRaw.lastIndexOf(".");
  let stem = cleanedRaw;
  let ext = "";
  if (lastDot > 0 && lastDot < cleanedRaw.length - 1) {
    stem = cleanedRaw.slice(0, lastDot);
    ext = cleanedRaw.slice(lastDot).toLowerCase();
  }

  const finalExt = allowedExts.has(ext) ? ext : safeDefaultExt;
  const sanitizedStem = sanitizeZipPathSegment(stem, "photo", 72);
  return `${sanitizedStem}${finalExt}`;
}

export type PlannedSalesTrackingZipEntry = {
  item: SalesTrackingExportAttachmentMetadata;
  entryPath: string;
  branchFolder: string;
};

export function planSalesTrackingZipEntries(
  items: readonly SalesTrackingExportAttachmentMetadata[],
): PlannedSalesTrackingZipEntry[] {
  // First resolve unique branch folder names per branch_id
  const branchFolderById = new Map<string, string>();
  const usedBranchFolders = new Set<string>();

  for (const item of items) {
    if (branchFolderById.has(item.branch_id)) continue;
    const safeName = sanitizeZipPathSegment(item.branch_name || "Branch", "Branch", 64);
    const safeCode = item.branch_code ? sanitizeZipPathSegment(item.branch_code, "", 24) : "";
    let candidate = safeCode && !safeName.toLowerCase().includes(safeCode.toLowerCase())
      ? `${safeName} (${safeCode})`
      : safeName;

    let deduped = candidate;
    let suffix = 2;
    while (usedBranchFolders.has(deduped.toLowerCase())) {
      const shortId = item.branch_id.replace(/[^a-zA-Z0-9]/g, "").slice(0, 6) || String(suffix);
      deduped = suffix === 2 ? `${candidate} [${shortId}]` : `${candidate} [${shortId}-${suffix}]`;
      suffix += 1;
    }
    usedBranchFolders.add(deduped.toLowerCase());
    branchFolderById.set(item.branch_id, deduped);
  }

  // Count entries per (branch_id, business_date) for 01_, 02_ prefixing and guarantee unique paths
  const sequencePerBranchDate = new Map<string, number>();
  const usedEntryPaths = new Set<string>();

  return items.map((item) => {
    const branchFolder = branchFolderById.get(item.branch_id) ?? "Branch";
    const dateFolder = /^\d{4}-\d{2}-\d{2}$/.test(item.business_date) ? item.business_date : "unknown-date";
    const groupKey = `${item.branch_id}::${dateFolder}`;
    const seq = (sequencePerBranchDate.get(groupKey) ?? 0) + 1;
    sequencePerBranchDate.set(groupKey, seq);

    const prefix = String(seq).padStart(2, "0");
    const safeFilename = sanitizePhotoFilename(item.original_filename, item.mime_type);

    let entryPath = `${branchFolder}/${dateFolder}/${prefix}_${safeFilename}`;
    if (usedEntryPaths.has(entryPath.toLowerCase())) {
      const dotIndex = safeFilename.lastIndexOf(".");
      const stem = dotIndex > 0 ? safeFilename.slice(0, dotIndex) : safeFilename;
      const ext = dotIndex > 0 ? safeFilename.slice(dotIndex) : "";
      let dup = 2;
      do {
        entryPath = `${branchFolder}/${dateFolder}/${prefix}_${stem}_${dup}${ext}`;
        dup += 1;
      } while (usedEntryPaths.has(entryPath.toLowerCase()));
    }
    usedEntryPaths.add(entryPath.toLowerCase());

    return { item, entryPath, branchFolder };
  });
}

export class SalesTrackingExportConcurrencyGuard {
  private readonly activeByUser = new Map<string, number>();
  private processActive = 0;

  constructor(
    private readonly maxPerUser = SALES_TRACKING_PHOTO_EXPORT_MAX_PER_USER_ACTIVE,
    private readonly maxProcess = SALES_TRACKING_PHOTO_EXPORT_MAX_PROCESS_ACTIVE,
  ) {}

  canAcquire(userId: string): { allowed: boolean; reason?: "user_active" | "process_busy" } {
    if ((this.activeByUser.get(userId) ?? 0) >= this.maxPerUser) {
      return { allowed: false, reason: "user_active" };
    }
    if (this.processActive >= this.maxProcess) {
      return { allowed: false, reason: "process_busy" };
    }
    return { allowed: true };
  }

  acquire(userId: string): { ok: true; release: () => void } | { ok: false; reason: "user_active" | "process_busy" } {
    const check = this.canAcquire(userId);
    if (!check.allowed) {
      return { ok: false, reason: check.reason! };
    }
    this.activeByUser.set(userId, (this.activeByUser.get(userId) ?? 0) + 1);
    this.processActive += 1;

    let released = false;
    return {
      ok: true,
      release: () => {
        if (released) return;
        released = true;
        this.processActive = Math.max(0, this.processActive - 1);
        const remaining = (this.activeByUser.get(userId) ?? 1) - 1;
        if (remaining <= 0) {
          this.activeByUser.delete(userId);
        } else {
          this.activeByUser.set(userId, remaining);
        }
      },
    };
  }

  getActiveCount(userId?: string): number {
    if (userId !== undefined) {
      return this.activeByUser.get(userId) ?? 0;
    }
    return this.processActive;
  }
}

export type SalesTrackingExportManifest = {
  schema_version: 1;
  generated_at: string;
  authority_revision: string;
  scope: {
    organization_id: string;
    branch_id: string | null;
    date_from: string;
    date_to: string;
  };
  expected_photo_count: number;
  included_photo_count: number;
  skipped_photo_count: number;
  included_bytes: number;
  included_photos: Array<{
    attachment_id: string;
    report_id: string;
    business_date: string;
    branch_id: string;
    branch_name: string;
    branch_code: string;
    entry_path: string;
    mime_type: string;
    size_bytes: number;
  }>;
  skipped_photos: Array<{
    attachment_id: string;
    report_id: string;
    business_date: string;
    branch_id: string;
    branch_name: string;
    branch_code: string;
    entry_path: string;
    reason: SalesTrackingExportDownloadFailureReason;
  }>;
};

function formatErrorsTxt(manifest: SalesTrackingExportManifest): string {
  const lines = [
    `Sales Tracking Photo Export — Skipped Files Report`,
    `Generated At: ${manifest.generated_at}`,
    `Date Range: ${manifest.scope.date_from} to ${manifest.scope.date_to}`,
    `Expected Photos: ${manifest.expected_photo_count}`,
    `Included Photos: ${manifest.included_photo_count}`,
    `Skipped Photos: ${manifest.skipped_photo_count}`,
    ``,
    `Skipped Entries:`,
    ...manifest.skipped_photos.map(
      (entry, idx) =>
        `${idx + 1}. ${entry.entry_path} (attachment_id=${entry.attachment_id}, branch=${entry.branch_name}, date=${entry.business_date}) — reason: ${entry.reason}`,
    ),
    ``,
  ];
  return lines.join("\n");
}

function waitForOutputDrain(outputStream: NodeJS.ReadableStream, response: Response, signal: AbortSignal): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    if (signal.aborted) {
      reject(signal.reason ?? new Error("Export aborted."));
      return;
    }
    const isBackpressured = () => {
      const readableLength = (outputStream as unknown as { readableLength?: number }).readableLength ?? 0;
      return (
        readableLength >= SALES_TRACKING_PHOTO_EXPORT_OUTPUT_HIGH_WATER_MARK_BYTES ||
        response.writableNeedDrain ||
        response.writableLength >= SALES_TRACKING_PHOTO_EXPORT_OUTPUT_HIGH_WATER_MARK_BYTES
      );
    };
    if (!isBackpressured()) {
      resolve();
      return;
    }

    let settled = false;
    const cleanup = () => {
      response.removeListener("drain", onResume);
      response.removeListener("close", onClose);
      response.removeListener("error", onError);
      outputStream.removeListener("data", onData);
      signal.removeEventListener("abort", onAbort);
    };
    const finish = (err?: unknown) => {
      if (settled) return;
      settled = true;
      cleanup();
      if (err) reject(err);
      else resolve();
    };
    const checkReady = () => {
      if (!isBackpressured()) {
        finish();
      }
    };
    const onResume = () => checkReady();
    const onData = () => checkReady();
    const onClose = () => finish(new Error("Client closed connection."));
    const onError = (err: Error) => finish(err);
    const onAbort = () => finish(signal.reason ?? new Error("Export aborted."));

    response.on("drain", onResume);
    response.once("close", onClose);
    response.once("error", onError);
    outputStream.on("data", onData);
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

export async function streamSalesTrackingPhotoZip(input: {
  response: Response;
  signal: AbortSignal;
  scope: {
    organization_id: string;
    branch_id: string | null;
    date_from: string;
    date_to: string;
  };
  authorityRevision: string;
  items: readonly SalesTrackingExportAttachmentMetadata[];
  downloadObject: (
    storagePath: string,
    signal: AbortSignal,
    maxObjectBytes: number,
  ) => Promise<SalesTrackingExportObjectDownloadResult>;
  concurrency?: number;
  maxTotalBytes?: number;
  perFileTimeoutMs?: number;
}): Promise<{
  includedCount: number;
  skippedCount: number;
  includedBytes: number;
  aborted: boolean;
}> {
  const concurrency = Math.max(1, input.concurrency ?? SALES_TRACKING_PHOTO_EXPORT_STORAGE_CONCURRENCY);
  const maxTotalBytes = input.maxTotalBytes ?? SALES_TRACKING_PHOTO_EXPORT_MAX_BYTES;
  const perFileTimeoutMs = input.perFileTimeoutMs ?? SALES_TRACKING_PHOTO_EXPORT_PER_FILE_TIMEOUT_MS;
  const plannedEntries = planSalesTrackingZipEntries(input.items);

  const exportAbortController = new AbortController();
  const onCallerAbort = () => {
    exportAbortController.abort(input.signal.reason ?? new Error("Client disconnected."));
  };
  if (input.signal.aborted) {
    exportAbortController.abort(input.signal.reason ?? new Error("Client disconnected."));
  } else {
    input.signal.addEventListener("abort", onCallerAbort, { once: true });
  }

  const filename = buildSalesTrackingExportZipFilename(input.scope.date_from, input.scope.date_to);
  input.response.status(200);
  input.response.setHeader("Content-Type", "application/zip");
  input.response.setHeader("Content-Disposition", `attachment; filename="${filename}"`);
  input.response.setHeader("Cache-Control", "private, no-store");
  input.response.setHeader("X-Content-Type-Options", "nosniff");
  input.response.flushHeaders();

  const zipfile = new yazl.ZipFile();
  let streamError: unknown = null;

  const responseDone = new Promise<void>((resolve, reject) => {
    const onFinish = () => {
      cleanup();
      resolve();
    };
    const onClose = () => {
      cleanup();
      if (!input.response.writableEnded) {
        exportAbortController.abort(new Error("Client closed connection before export completed."));
      }
      resolve();
    };
    const onError = (err: Error) => {
      streamError = err;
      cleanup();
      exportAbortController.abort(err);
      reject(err);
    };
    const cleanup = () => {
      input.response.removeListener("finish", onFinish);
      input.response.removeListener("close", onClose);
      input.response.removeListener("error", onError);
      zipfile.outputStream.removeListener("error", onError);
    };
    input.response.once("finish", onFinish);
    input.response.once("close", onClose);
    input.response.once("error", onError);
    zipfile.outputStream.once("error", onError);
  });

  zipfile.outputStream.pipe(input.response);

  const includedPhotos: SalesTrackingExportManifest["included_photos"] = [];
  const skippedPhotos: SalesTrackingExportManifest["skipped_photos"] = [];
  let includedBytes = 0;

  async function downloadWithTimeout(storagePath: string): Promise<SalesTrackingExportObjectDownloadResult> {
    if (exportAbortController.signal.aborted) {
      return { ok: false, reason: "storage_error" };
    }
    const remainingBudget = Math.max(0, maxTotalBytes - includedBytes);
    const effectiveMaxBytes = Math.min(SALES_TRACKING_PHOTO_EXPORT_MAX_SINGLE_FILE_BYTES, remainingBudget);
    if (effectiveMaxBytes <= 0) {
      return { ok: false, reason: "too_large" };
    }
    const fileController = new AbortController();
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      fileController.abort(new Error("Per-file download timeout exceeded."));
    }, perFileTimeoutMs);

    const onParentAbort = () => {
      fileController.abort(exportAbortController.signal.reason);
    };
    exportAbortController.signal.addEventListener("abort", onParentAbort, { once: true });

    try {
      const result = await input.downloadObject(storagePath, fileController.signal, effectiveMaxBytes);
      if (result.ok) {
        if (result.bytes.byteLength > SALES_TRACKING_PHOTO_EXPORT_MAX_SINGLE_FILE_BYTES) {
          return { ok: false, reason: "too_large" };
        }
        return result;
      }
      return result;
    } catch {
      if (timedOut) {
        return { ok: false, reason: "timeout" };
      }
      return { ok: false, reason: "storage_error" };
    } finally {
      clearTimeout(timer);
      exportAbortController.signal.removeEventListener("abort", onParentAbort);
    }
  }

  try {
    // Bounded sliding window: at most `concurrency` in-flight downloads exist at any time,
    // and entries are committed in deterministic order after respecting output backpressure.
    let nextToStart = 0;
    const inFlight = new Map<number, Promise<SalesTrackingExportObjectDownloadResult>>();

    const fillWindow = () => {
      while (
        !exportAbortController.signal.aborted &&
        inFlight.size < concurrency &&
        nextToStart < plannedEntries.length
      ) {
        const index = nextToStart;
        nextToStart += 1;
        const entry = plannedEntries[index]!;
        inFlight.set(index, downloadWithTimeout(entry.item.storage_path));
      }
    };

    fillWindow();

    for (let index = 0; index < plannedEntries.length; index += 1) {
      if (exportAbortController.signal.aborted || streamError) {
        break;
      }
      const entry = plannedEntries[index]!;
      const downloadPromise = inFlight.get(index);
      if (!downloadPromise) break;

      const downloaded = await downloadPromise;
      inFlight.delete(index);

      if (exportAbortController.signal.aborted || streamError) {
        break;
      }

      if (!downloaded.ok) {
        skippedPhotos.push({
          attachment_id: entry.item.attachment_id,
          report_id: entry.item.report_id,
          business_date: entry.item.business_date,
          branch_id: entry.item.branch_id,
          branch_name: entry.item.branch_name,
          branch_code: entry.item.branch_code,
          entry_path: entry.entryPath,
          reason: downloaded.reason,
        });
      } else if (includedBytes + downloaded.bytes.byteLength > maxTotalBytes) {
        skippedPhotos.push({
          attachment_id: entry.item.attachment_id,
          report_id: entry.item.report_id,
          business_date: entry.item.business_date,
          branch_id: entry.item.branch_id,
          branch_name: entry.item.branch_name,
          branch_code: entry.item.branch_code,
          entry_path: entry.entryPath,
          reason: "byte_limit_exceeded",
        });
      } else {
        const fileBuffer = Buffer.isBuffer(downloaded.bytes)
          ? downloaded.bytes
          : Buffer.from(downloaded.bytes.buffer, downloaded.bytes.byteOffset, downloaded.bytes.byteLength);

        // Wait for backpressure before adding the next buffer to the ZIP output stream
        await waitForOutputDrain(zipfile.outputStream, input.response, exportAbortController.signal);
        if (exportAbortController.signal.aborted || streamError) {
          break;
        }

        // STORE mode (compress: false): preserves original JPEG/PNG/WebP bytes with zero re-encoding
        zipfile.addBuffer(fileBuffer, entry.entryPath, { compress: false });
        includedBytes += fileBuffer.byteLength;
        includedPhotos.push({
          attachment_id: entry.item.attachment_id,
          report_id: entry.item.report_id,
          business_date: entry.item.business_date,
          branch_id: entry.item.branch_id,
          branch_name: entry.item.branch_name,
          branch_code: entry.item.branch_code,
          entry_path: entry.entryPath,
          mime_type: entry.item.mime_type,
          size_bytes: fileBuffer.byteLength,
        });
      }

      // Advance the bounded sliding window only after committing/releasing the current buffer
      fillWindow();
    }

    if (exportAbortController.signal.aborted || streamError) {
      // Explicitly terminate the stream so the client never receives a silently corrupt ZIP
      const destroyable = zipfile.outputStream as unknown as { destroy?: (err?: Error) => void };
      if (typeof destroyable.destroy === "function") {
        destroyable.destroy();
      }
      if (!input.response.writableEnded && !input.response.destroyed) {
        input.response.destroy();
      }
      await responseDone.catch(() => undefined);
      return {
        includedCount: includedPhotos.length,
        skippedCount: skippedPhotos.length,
        includedBytes,
        aborted: true,
      };
    }

    const manifest: SalesTrackingExportManifest = {
      schema_version: 1,
      generated_at: new Date().toISOString(),
      authority_revision: input.authorityRevision,
      scope: input.scope,
      expected_photo_count: plannedEntries.length,
      included_photo_count: includedPhotos.length,
      skipped_photo_count: skippedPhotos.length,
      included_bytes: includedBytes,
      included_photos: includedPhotos,
      skipped_photos: skippedPhotos,
    };

    zipfile.addBuffer(Buffer.from(JSON.stringify(manifest, null, 2), "utf8"), "_manifest.json", {
      compress: false,
    });

    if (skippedPhotos.length > 0) {
      zipfile.addBuffer(Buffer.from(formatErrorsTxt(manifest), "utf8"), "_errors.txt", {
        compress: false,
      });
    }

    zipfile.end();
    await responseDone;

    return {
      includedCount: includedPhotos.length,
      skippedCount: skippedPhotos.length,
      includedBytes,
      aborted: false,
    };
  } catch (error) {
    exportAbortController.abort(error);
    const destroyable = zipfile.outputStream as unknown as { destroy?: (err?: Error) => void };
    if (typeof destroyable.destroy === "function") {
      destroyable.destroy();
    }
    if (!input.response.writableEnded && !input.response.destroyed) {
      input.response.destroy();
    }
    await responseDone.catch(() => undefined);
    return {
      includedCount: includedPhotos.length,
      skippedCount: skippedPhotos.length,
      includedBytes,
      aborted: true,
    };
  } finally {
    input.signal.removeEventListener("abort", onCallerAbort);
  }
}
