import { AsyncLocalStorage } from "node:async_hooks";
import { createHash, randomUUID } from "node:crypto";
import { performance } from "node:perf_hooks";
import { createClient } from "@supabase/supabase-js";
import { z } from "zod";
import {
  SALES_TRACKING_PHOTO_EXPORT_MAX_BYTES,
  SALES_TRACKING_PHOTO_EXPORT_MAX_PHOTOS,
  SALES_TRACKING_PHOTO_EXPORT_MAX_SINGLE_FILE_BYTES,
  SalesTrackingPhotoExportLimitError,
  type SalesTrackingExportAttachmentMetadata,
  type SalesTrackingExportMetadataResult,
  type SalesTrackingExportObjectDownloadResult,
} from "./sales-tracking-photo-export";
import { managementSalesTrackingMonthlySummarySchema } from "../lib/contracts/management-sales-tracking-monthly";
import {
  managementSalesTrackingEvidencePageSchema,
  managementSalesTrackingEvidenceRenewalSchema,
  managementSalesTrackingPeriodSummarySchema,
  type ManagementSalesTrackingPeriodSummary,
} from "../lib/contracts/management-sales-tracking-period";
import {
  dailyBusinessReportRecordSchema,
  type DailyBusinessReportRecord,
  type DailyBusinessReportPayload,
} from "../lib/contracts/daily-business-report";
import {
  encodeSalesTrackingPeriodCursor,
  type SalesTrackingPeriodCursor,
} from "./sales-tracking-period-cursor";

const dailyReportStaffHygieneApplicabilityRow = z.object({
  branch_id: z.uuid(),
  operational_team_id: z.uuid(),
  eligible_staff_count: z.coerce.number().int().nonnegative(),
  required: z.boolean(),
}).strict();

export class ChecklistConflictError extends Error {
  constructor(readonly sqlstate?: string) {
    super("Checklist conflict.");
    this.name = "ChecklistConflictError";
  }
}
export class ChecklistAlreadySubmittedError extends Error {
  constructor() {
    super("Checklist already submitted.");
    this.name = "ChecklistAlreadySubmittedError";
  }
}
export class ChecklistInputError extends Error {}
export class SalesTrackingOnlineProviderBreakdownRequiredError extends ChecklistInputError {}
export class ChecklistAccessError extends Error {}
export class ChecklistNotFoundError extends Error {}
export class ManagementOverviewUnavailableError extends Error {}
export class CatalogMappedIngredientError extends Error {
  constructor(readonly products: Array<{ id: string; name: string }>) {
    super("Catalog ingredient is still mapped to active products.");
    this.name = "CatalogMappedIngredientError";
  }
}

export type ColdStorageDraftEventSource = "temperature_blur" | "remarks_blur" | "equipment_fallback";
export type ColdStorageDraftDiagnosticContext = {
  backendRequestId: string;
  correlationId: string | null;
  clientInstanceId: string | null;
  eventSource: ColdStorageDraftEventSource | null;
  actorUserId: string | null;
  branchId: string | null;
  expectedRevision: number | null;
  frontendRelease: string | null;
  backendRelease: string | null;
  userAgent: string | null;
  origin: string | null;
  referer: string | null;
  containerId: string | null;
  processId: number;
};
export type ColdStorageDraftDiagnosticEvent = ColdStorageDraftDiagnosticContext & {
  event: "cold_storage_draft_received" | "cold_storage_draft_rpc_start" | "cold_storage_draft_rpc_end" | "cold_storage_request_aborted" | "cold_storage_response_closed" | "cold_storage_response_finished";
  timestamp: string;
  status?: number | null;
  durationMs?: number;
  outcome?: "success" | "error";
  errorCode?: string | null;
};
export type ColdStorageDraftDiagnostics = {
  context: ColdStorageDraftDiagnosticContext;
  log: (event: ColdStorageDraftDiagnosticEvent) => void;
};

export function classifyChecklistRpcError(code:string|undefined,openingMutation=false,message?:string):never{
 if(code==="55000"&&openingMutation)throw new ChecklistAlreadySubmittedError();
 if(code==="23505"||code==="23514"||code==="40001"||code==="PT409"||code==="55000")throw new ChecklistConflictError(code);
 if(code==="22023"&&message==="online provider breakdown required")throw new SalesTrackingOnlineProviderBreakdownRequiredError();
 if(code==="22023")throw new ChecklistInputError();
 if(code==="42501")throw new ChecklistAccessError();
 if(code==="P0002")throw new ChecklistNotFoundError();
 throw new Error("Checklist persistence unavailable.");
}
function throwChecklistRpcError(code:string|undefined,message?:string):never{return classifyChecklistRpcError(code,false,message);}

export type SalesTrackingCorrectionSaveDiagnosticCategory="stale_revision"|"validation_check"|"lifecycle_conflict"|"unique_conflict"|"authorization"|"unknown";
export type SalesTrackingCorrectionSaveDiagnosticReason="online_provider_total_mismatch"|"online_amount_row_validation"|"online_amount_scope_validation"|"online_provider_scope_validation"|"online_amount_validation"|"refund_validation"|"sales_validation"|"cash_validation"|"period_validation"|"report_validation"|"validation_check_unknown";
export type SalesTrackingCorrectionSaveDiagnosticEvent={
 requestId:string;
 action:"save_sales_tracking_correction";
 expectedRevision:number;
 sqlstate:string|null;
 category:SalesTrackingCorrectionSaveDiagnosticCategory;
 reason:SalesTrackingCorrectionSaveDiagnosticReason|null;
};
export type SalesTrackingCorrectionSaveDiagnostics={
 requestId:string;
 log?:(event:SalesTrackingCorrectionSaveDiagnosticEvent)=>void;
};

const salesTrackingCorrectionSafeSqlstates=new Set(["23505","23514","40001","PT409","55000","22023","42501"]);
const salesTrackingCorrection23514Reasons=new Map<string,SalesTrackingCorrectionSaveDiagnosticReason>([
 ["sales tracking online provider total mismatch","online_provider_total_mismatch"],
 ["invalid sales tracking online amount row","online_amount_row_validation"],
 ["invalid sales tracking online amount scope","online_amount_scope_validation"],
 ["invalid sales tracking online provider scope","online_provider_scope_validation"],
 ["new row for relation \"sales_tracking_online_amounts\" violates check constraint \"sales_tracking_online_amounts_amount_check\"","online_amount_validation"],
 ["new row for relation \"sales_tracking_sales_rows\" violates check constraint \"sales_tracking_sales_rows_refund_nonnegative_check\"","refund_validation"],
 ["new row for relation \"sales_tracking_sales_rows\" violates check constraint \"sales_tracking_sales_rows_refund_not_over_gross_check\"","refund_validation"],
 ...["actual_cash","actual_credit","pos_cash","pos_credit","online_delivery","remarks"].map((field)=>[
  `new row for relation \"sales_tracking_sales_rows\" violates check constraint \"sales_tracking_sales_rows_${field}_check\"`,
  "sales_validation" as const,
 ] as const),
 ...["denom_1","denom_2","denom_5","denom_10","denom_20","denom_50","denom_100","denom_200","denom_500","remaining_cash","remarks"].map((field)=>[
  `new row for relation \"sales_tracking_cash_rows\" violates check constraint \"sales_tracking_cash_rows_${field}_check\"`,
  "cash_validation" as const,
 ] as const),
 ["new row for relation \"sales_tracking_period_entries\" violates check constraint \"sales_tracking_period_entries_entry_period_check\"","period_validation"],
 ["new row for relation \"sales_tracking_period_entries\" violates check constraint \"sales_tracking_period_entries_name_check\"","period_validation"],
 ...["branch_revision","snapshots","state","submitted_by_name_snapshot","currency_code","review_status","review_revision","review_actor","draft_review","version_positive","correction_provenance"].map((constraint)=>[
  `new row for relation \"sales_tracking_reports\" violates check constraint \"sales_tracking_reports_${constraint}_check\"`,
  "report_validation" as const,
 ] as const),
]);

function safeSalesTrackingCorrectionRequestId(value:string){return /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/iu.test(value)?value:"invalid";}
function safeSalesTrackingCorrectionSqlstate(value:unknown){return typeof value==="string"&&salesTrackingCorrectionSafeSqlstates.has(value)?value:null;}
export function salesTrackingCorrectionSaveDiagnosticCategory(sqlstate:unknown):SalesTrackingCorrectionSaveDiagnosticCategory{
 if(sqlstate==="PT409"||sqlstate==="40001")return"stale_revision";
 if(sqlstate==="23514"||sqlstate==="22023")return"validation_check";
 if(sqlstate==="55000")return"lifecycle_conflict";
 if(sqlstate==="23505")return"unique_conflict";
 if(sqlstate==="42501")return"authorization";
 return"unknown";
}
export function salesTrackingCorrectionSaveDiagnosticReason(sqlstate:unknown,message:unknown):SalesTrackingCorrectionSaveDiagnosticReason|null{
 if(sqlstate!=="23514")return null;
 if(typeof message!=="string")return"validation_check_unknown";
 return salesTrackingCorrection23514Reasons.get(message)??"validation_check_unknown";
}
export function logSalesTrackingCorrectionSaveDiagnostic(event:SalesTrackingCorrectionSaveDiagnosticEvent){
 try{console.info(`SALES_TRACKING_CORRECTION_SAVE ${JSON.stringify(event)}`);}catch{/* Diagnostics must never affect persistence. */}
}
export async function runSalesTrackingCorrectionSaveRpc<T>(call:()=>PromiseLike<{data:T;error:{code?:string;message?:string}|null}>,expectedRevision:number,diagnostics?:SalesTrackingCorrectionSaveDiagnostics){
 let logged=false;
 const log=(sqlstate:unknown,message?:unknown)=>{
  if(!diagnostics||logged)return;
  logged=true;
  const safeSqlstate=safeSalesTrackingCorrectionSqlstate(sqlstate),event:SalesTrackingCorrectionSaveDiagnosticEvent={requestId:safeSalesTrackingCorrectionRequestId(diagnostics.requestId),action:"save_sales_tracking_correction",expectedRevision,sqlstate:safeSqlstate,category:salesTrackingCorrectionSaveDiagnosticCategory(safeSqlstate),reason:salesTrackingCorrectionSaveDiagnosticReason(safeSqlstate,message)};
  try{(diagnostics.log??logSalesTrackingCorrectionSaveDiagnostic)(event);}catch{/* Diagnostics must never affect persistence. */}
 };
 try{
  const result=await call();
  if(result.error){log(result.error.code,result.error.message);classifyChecklistRpcError(result.error.code,false,result.error.message);}
  return result.data;
 }catch(error){
  if(!logged)log(error instanceof ChecklistConflictError?error.sqlstate:error instanceof ChecklistAccessError?"42501":null);
  throw error;
 }
}

export type CatalogRecipeSaveErrorDiagnostic = {
  requestId: string | null;
  branchId: string;
  productId: string;
  rpc: "save_branch_product_usage_mappings";
  postgresCode: string | null;
  postgrestCode: string | null;
  safeMessage: string | null;
  detailsPresent: boolean;
};

export function logCatalogRecipeSaveError(diagnostic: CatalogRecipeSaveErrorDiagnostic): void {
  try {
    console.error(`CATALOG_RECIPE_SAVE_ERROR ${JSON.stringify(diagnostic)}`);
  } catch {
    /* Diagnostics must never affect request execution. */
  }
}

function sanitizeSafeDiagnosticMessage(message: unknown): string | null {
  if (typeof message !== "string") return null;
  const trimmed = message.trim();
  if (!trimmed) return null;
  return trimmed
    .replace(/bearer\s+[^&\s]+/gi, "Bearer [REDACTED]")
    .replace(/(key=|secret=|password=|token=)[^&\s]+/gi, "$1[REDACTED]")
    .replace(/eyJ[a-zA-Z0-9_-]+\.[a-zA-Z0-9_-]+\.[a-zA-Z0-9_-]+/g, "[JWT_REDACTED]")
    .slice(0, 200);
}

function extractPostgresAndPostgrestCodes(code: unknown): { postgresCode: string | null; postgrestCode: string | null } {
  if (typeof code !== "string" || !code.trim()) {
    return { postgresCode: null, postgrestCode: null };
  }
  const cleanCode = code.trim();
  if (/^PGRST\d+$/i.test(cleanCode)) {
    return { postgresCode: null, postgrestCode: cleanCode };
  }
  if (/^[0-9A-Z]{5}$/i.test(cleanCode)) {
    return { postgresCode: cleanCode, postgrestCode: null };
  }
  return { postgresCode: null, postgrestCode: cleanCode };
}

function throwProductSalesRpcError(code:string|undefined):never{
 if(code==="40001"||code==="PT409"||code==="23505")throw new ChecklistConflictError(code);
 if(code==="22023"||code==="22004")throw new ChecklistInputError();
 if(code==="42501")throw new ChecklistAccessError();
 if(code==="P0002")throw new ChecklistNotFoundError();
 throw new Error("Checklist persistence unavailable.");
}

function throwDailyWasteRpcError(code:string|undefined):never{
 if(code==="40001"||code==="PT409"||code==="23505")throw new ChecklistConflictError(code);
 if(code==="22023"||code==="22004")throw new ChecklistInputError();
 if(code==="42501")throw new ChecklistAccessError();
 throw new Error("Checklist persistence unavailable.");
}

function throwDailyInventoryRpcError(code:string|undefined):never{
 if(code==="40001"||code==="PT409"||code==="23505")throw new ChecklistConflictError(code);
 if(code==="22023"||code==="22004")throw new ChecklistInputError();
 if(code==="42501")throw new ChecklistAccessError();
 throw new Error("Checklist persistence unavailable.");
}

function safeColdStorageErrorCode(value:unknown){
 return typeof value==="string"&&/^[A-Za-z0-9_-]{1,32}$/.test(value)?value:null;
}

export async function runColdStorageDraftRpc<T>(call:()=>PromiseLike<{data:T;error:{code?:string}|null}>,diagnostics?:ColdStorageDraftDiagnostics){
 const startedAt=performance.now();
 const log=(event:Omit<ColdStorageDraftDiagnosticEvent,keyof ColdStorageDraftDiagnosticContext>)=>{if(!diagnostics)return;try{diagnostics.log({...diagnostics.context,...event});}catch{/* Diagnostics must never affect persistence. */}};
 log({event:"cold_storage_draft_rpc_start",timestamp:new Date().toISOString()});
 let ended=false;
 try{
  const result=await call(),durationMs=Math.round((performance.now()-startedAt)*100)/100;
  if(result.error){
   ended=true;
   log({event:"cold_storage_draft_rpc_end",timestamp:new Date().toISOString(),durationMs,outcome:"error",errorCode:safeColdStorageErrorCode(result.error.code)});
   classifyChecklistRpcError(result.error.code);
  }
  ended=true;
  log({event:"cold_storage_draft_rpc_end",timestamp:new Date().toISOString(),durationMs,outcome:"success",errorCode:null});
  return result.data;
 }catch(error){
  if(!ended){
   const errorCode=typeof error==="object"&&error!==null&&"code" in error?safeColdStorageErrorCode(error.code):null;
   log({event:"cold_storage_draft_rpc_end",timestamp:new Date().toISOString(),durationMs:Math.round((performance.now()-startedAt)*100)/100,outcome:"error",errorCode});
  }
  throw error;
 }
}

export type ChecklistPersistence = {
  getOverview(actorUserId:string,branchId:string):Promise<unknown>;
  getSupervisorBranchDayOffStatus?(input:{actorUserId:string;branchId:string}):Promise<unknown>;
  getManagementOverview?(actorUserId:string,organizationId:string):Promise<unknown>;
  getCurrentState(actorUserId:string,branchId:string,type:string):Promise<unknown>;
  getHygieneCurrentState?(actorUserId:string,branchId:string,operationalTeamId:string):Promise<unknown>;
  saveDraft(input:{actorUserId:string;branchId:string;type:string;expectedRevision:number;answers:unknown[]}):Promise<unknown>;
  saveHygieneDraft(input:{actorUserId:string;branchId:string;operationalTeamId:string;expectedRevision:number;staff:unknown[]}):Promise<unknown>;
  submitOpening(input:{actorUserId:string;branchId:string;type:string;expectedRevision:number;idempotencyKey:string;answers:unknown[]}):Promise<unknown>;
  submitHygiene(input:{actorUserId:string;branchId:string;operationalTeamId:string;idempotencyKey:string;staff:unknown[]}):Promise<unknown>;
  getOilTrackingCurrentState?(actorUserId:string,branchId:string):Promise<unknown>;
  saveOilTrackingDraft?(input:{actorUserId:string;branchId:string;expectedRevision:number;rows:unknown[];diagnostics?:{requestId:string;correlationId:string|null}}):Promise<unknown>;
  submitOilTrackingOpening?(input:{actorUserId:string;branchId:string;expectedRevision:number;idempotencyKey:string;rows:unknown[]}):Promise<unknown>;
  submitOilTrackingClosing?(input:{actorUserId:string;branchId:string;expectedRevision:number;idempotencyKey:string;rows:unknown[]}):Promise<unknown>;
  getColdStorageCurrentState?(actorUserId:string,branchId:string):Promise<unknown>;
  saveColdStorageDraft?(input:{actorUserId:string;branchId:string;expectedRevision:number;equipment:unknown[];readings:unknown[];diagnostics?:ColdStorageDraftDiagnostics}):Promise<unknown>;
  submitColdStorageSlot?(input:{actorUserId:string;branchId:string;expectedRevision:number;slot:string;idempotencyKey:string;equipment:unknown[];readings:unknown[]}):Promise<unknown>;
  getSalesTrackingCurrentState?(actorUserId:string,branchId:string,businessDate?:string|null):Promise<unknown>;
  startSalesTrackingCorrection?(input:{actorUserId:string;branchId:string;reportId:string;expectedReviewRevision:number}):Promise<unknown>;
  saveSalesTrackingCorrection?(input:{actorUserId:string;branchId:string;reportId:string;expectedRevision:number;entryPeriod:"middle_shift"|"closing_shift";payload:SalesTrackingDraftPayload;diagnostics?:SalesTrackingCorrectionSaveDiagnostics}):Promise<unknown>;
  submitSalesTrackingCorrection?(input:{actorUserId:string;branchId:string;reportId:string;expectedRevision:number;idempotencyKey:string}):Promise<unknown>;
  listSalesTrackingOnlineOrderProviders?(actorUserId:string,branchId:string):Promise<unknown>;
  createSalesTrackingOnlineOrderProvider?(input:{actorUserId:string;branchId:string;name:string}):Promise<unknown>;
  saveSalesTrackingDraft?(input:{actorUserId:string;branchId:string;businessDate?:string|null;expectedRevision:number;entryPeriod:"middle_shift"|"closing_shift";payload:SalesTrackingDraftPayload}):Promise<unknown>;
  submitSalesTracking?(input:{actorUserId:string;branchId:string;businessDate?:string|null;expectedRevision:number;idempotencyKey:string}):Promise<unknown>;
  uploadSalesTrackingPhoto?(input:{actorUserId:string;branchId:string;businessDate:string;reportId?:string|null;expectedRevision:number;bytes:Buffer;mimeType:string;originalFilename:string}):Promise<unknown>;
  prepareSalesTrackingPhotoUpload?(input:{actorUserId:string;branchId:string;businessDate:string;reportId?:string|null;expectedRevision:number;mimeType:string;originalFilename:string;sizeBytes:number;replacementAttachmentId?:string|null}):Promise<unknown>;
  finalizeSalesTrackingPhotoUpload?(input:{actorUserId:string;branchId:string;businessDate:string;reportId:string;expectedRevision:number;attachmentId:string;mimeType:string;originalFilename:string;sizeBytes:number;replacementAttachmentId?:string|null}):Promise<unknown>;
  removeSalesTrackingPhoto?(input:{actorUserId:string;branchId:string;reportId:string;attachmentId:string;expectedRevision:number}):Promise<unknown>;
  getSalesTrackingUnsubmittedDates?(actorUserId:string,branchId:string,lookbackDays?:number):Promise<unknown>;
  getFinancialClosingCurrentState?(actorUserId:string,branchId:string):Promise<unknown>;
  saveFinancialClosingDraft?(input:{actorUserId:string;branchId:string;expectedRevision:number;items:unknown[]}):Promise<unknown>;
  submitFinancialClosing?(input:{actorUserId:string;branchId:string;expectedRevision:number;items:unknown[]}):Promise<unknown>;
  listSupervisorNotifications?(actorUserId:string):Promise<unknown>;
  markSupervisorNotificationRead?(actorUserId:string,notificationId:string):Promise<unknown>;
  getInventoryItemsCurrentState?(actorUserId:string,branchId:string,inventoryMonth?:string|null):Promise<unknown>;
  updateInventoryBeefProductionFieldLabels?(input:{actorUserId:string;branchId:string;labels:{russian_label:string|null;australian_label:string|null;hunch_sauce_label:string|null}}):Promise<unknown>;
  createInventoryBeefProductionRow?(input:{actorUserId:string;branchId:string;productionDate:string;rowValues:InventoryBeefProductionRowValues}):Promise<unknown>;
  updateInventoryBeefProductionRow?(input:{actorUserId:string;branchId:string;rowId:string;expectedUpdatedAt:string;rowValues:InventoryBeefProductionRowValues}):Promise<unknown>;
  saveInventoryItemsDraft?(input:{actorUserId:string;branchId:string;payload:InventoryItemsDraftPayload}):Promise<unknown>;
  submitInventoryItems?(input:{actorUserId:string;branchId:string;idempotencyKey:string;payload:InventoryItemsDraftPayload}):Promise<unknown>;
  deleteInventoryItemUsageItem?(input:{actorUserId:string;branchId:string;itemUsageId:string;expectedUsage:Record<string,string|number>}):Promise<unknown>;
  updateInventoryItemUsageEntry?(input:{actorUserId:string;branchId:string;itemUsageId:string;expectedReportUpdatedAt:string;expectedUsage:Record<string,string|number>;newUsage:Record<string,string|number>;idempotencyKey:string}):Promise<unknown>;
  listBranchCatalog?(actorUserId:string,branchId:string):Promise<unknown>;
  createBranchCatalogProduct?(input:{actorUserId:string;branchId:string;payload:BranchCatalogProductInput}):Promise<unknown>;
  archiveBranchCatalogProduct?(input:{actorUserId:string;branchId:string;productId:string;expectedUpdatedAt:string}):Promise<unknown>;
  createBranchCatalogInventoryItem?(input:{actorUserId:string;branchId:string;payload:BranchCatalogInventoryItemInput}):Promise<unknown>;
  updateBranchCatalogInventoryItem?(input:{actorUserId:string;branchId:string;inventoryItemId:string;payload:BranchCatalogInventoryItemInput}):Promise<unknown>;
  mergeBranchCatalogInventoryItem?(input:{actorUserId:string;branchId:string;duplicateInventoryItemId:string;targetInventoryItemId:string}):Promise<unknown>;
  archiveBranchCatalogInventoryItem?(input:{actorUserId:string;branchId:string;inventoryItemId:string}):Promise<unknown>;
  reorderBranchCatalogProducts?(input:{actorUserId:string;branchId:string;productIds:string[]}):Promise<unknown>;
  saveBranchProductUsageMappings?(input:{actorUserId:string;branchId:string;productId:string;recipeRows:BranchCatalogRecipeInput;requestId?:string|null}):Promise<unknown>;
  getBranchProductSales?(actorUserId:string,branchId:string,businessDate:string):Promise<unknown>;
  saveBranchProductSales?(input:SaveBranchProductSalesInput):Promise<unknown>;
  deleteBranchProductSale?(input:DeleteBranchProductSaleInput):Promise<unknown>;
  getBranchDailyWaste?(actorUserId:string,branchId:string,startDate:string,endDate:string):Promise<unknown>;
  saveBranchDailyWaste?(input:SaveBranchDailyWasteInput):Promise<unknown>;
  getBranchDailyInventory?(input:GetBranchDailyInventoryInput):Promise<unknown>;
  saveBranchDailyInventory?(input:SaveBranchDailyInventoryInput):Promise<unknown>;
  listManagedSalesTrackingReports?(input:{actorUserId:string;organizationId:string;dateFrom?:string|null;dateTo?:string|null;branchId?:string|null;branchIds?:string[]|null}):Promise<unknown>;
  setManagedSalesTrackingReviewStatus?(input:{actorUserId:string;organizationId:string;reportId:string;expectedReviewRevision:number;reviewStatus:"needs_review"}):Promise<unknown>;
  getManagedSalesTrackingAttachments?(input:{actorUserId:string;organizationId:string;reportId:string}):Promise<unknown>;
  getManagedSalesTrackingMonthlySummary?(input:{actorUserId:string;organizationId:string;month:string;branchId?:string|null;branchIds?:string[]|null}):Promise<unknown>;
  getManagedSalesTrackingPeriodSummary?(input:{actorUserId:string;organizationId:string;dateFrom:string;dateTo:string;branchId?:string|null;branchIds?:string[]|null}):Promise<ManagementSalesTrackingPeriodSummary>;
  listManagedSalesTrackingPeriodEvidence?(input:{actorUserId:string;organizationId:string;dateFrom:string;dateTo:string;branchId?:string|null;branchIds?:string[]|null;pageSize:number;cursor:SalesTrackingPeriodCursor|null}):Promise<unknown>;
  renewManagedSalesTrackingPeriodEvidence?(input:{actorUserId:string;organizationId:string;dateFrom:string;dateTo:string;branchId?:string|null;branchIds?:string[]|null;attachmentIds:string[]}):Promise<unknown>;
  listManagedSalesTrackingPeriodEvidenceExportMetadata?(input:{actorUserId:string;organizationId:string;dateFrom:string;dateTo:string;branchId?:string|null;branchIds?:string[]|null;maxPhotos?:number;maxBytes?:number}):Promise<SalesTrackingExportMetadataResult>;
  downloadSalesTrackingEvidenceObject?(storagePath:string,signal?:AbortSignal,maxBytes?:number):Promise<SalesTrackingExportObjectDownloadResult>;
  listManagedDailyInventoryReconciliation?(input:{actorUserId:string;organizationId:string;fromDate:string;toDate:string;branchId?:string|null;inventoryItemId?:string|null;page?:number;pageSize?:number}):Promise<unknown>;
  listManagedDailyInventoryBranchOverview?(input:{actorUserId:string;organizationId:string;businessDate:string;branchId?:string|null;attentionFilter?:string|null}):Promise<unknown>;
  listManagedProductSalesUsage?(input:{actorUserId:string;organizationId:string;fromDate:string;toDate:string;branchId?:string|null;inventoryItemId?:string|null;page?:number;pageSize?:number}):Promise<unknown>;
  listManagedDailyWaste?(input:{actorUserId:string;organizationId:string;fromDate:string;toDate:string;branchId?:string|null;inventoryItemId?:string|null;page?:number;pageSize?:number}):Promise<unknown>;
  listManagedInventoryItemsReports?(input:{actorUserId:string;organizationId:string;inventoryMonth:string;branchId?:string|null}):Promise<unknown>;
  listSupervisor(input:{actorUserId:string;branchId:string;page:number;pageSize:number;type?:string}):Promise<unknown>;
  listOilTrackingSupervisor?(input:{actorUserId:string;branchId:string;page:number;pageSize:number}):Promise<unknown>;
  listColdStorageSupervisor?(input:{actorUserId:string;branchId:string;page:number;pageSize:number}):Promise<unknown>;
  prepareColdStoragePhotoUpload?(input:{actorUserId:string;branchId:string;slot:string;equipmentId:string;mimeType:"image/jpeg"|"image/png"|"image/webp";sizeBytes:number;originalFilename:string}):Promise<{submission_id:string;attachment_id:string;signed_upload_url:string;original_filename:string}>;
  finalizeColdStoragePhotoUpload?(input:{actorUserId:string;branchId:string;submissionId:string;slot:string;equipmentId:string;attachmentId:string;mimeType:"image/jpeg"|"image/png"|"image/webp";sizeBytes:number;originalFilename:string}):Promise<{attachment:ColdStorageSignedAttachment}>;
  removeColdStoragePhoto?(input:{actorUserId:string;branchId:string;submissionId:string;slot:string;equipmentId:string}):Promise<{removed:boolean}>;
  listColdStorageCurrentPhotos?(input:{actorUserId:string;branchId:string}):Promise<ColdStorageSignedAttachment[]>;
  listColdStorageSubmissionPhotos?(input:{actorUserId:string;submissionId:string;organizationId?:string|null}):Promise<ColdStorageSignedAttachment[]>;
  createColdStoragePhotoReadUrl?(input:{actorUserId:string;attachmentId:string;organizationId?:string|null}):Promise<{signed_url:string;expires_in:number;original_name:string}>;
  getReport(actorUserId:string,reportId:string,managerMode:boolean):Promise<unknown>;
  getOilTrackingReport?(actorUserId:string,reportId:string):Promise<unknown>;
  getColdStorageReport?(actorUserId:string,reportId:string):Promise<unknown>;
  listManagedReports(input:Record<string,unknown>):Promise<unknown>;
  listManagedOilTrackingReports?(input:Record<string,unknown>):Promise<unknown>;
  listManagedColdStorageReports?(input:Record<string,unknown>):Promise<unknown>;
  listManagedDailyAuditReports?(input:Record<string,unknown>):Promise<unknown>;
  listManagedFinancialClosingReports?(input:Record<string,unknown>):Promise<unknown>;
  getManagedOilTrackingReport?(actorUserId:string,organizationId:string,reportId:string):Promise<unknown>;
  getManagedColdStorageReport?(actorUserId:string,organizationId:string,reportId:string):Promise<unknown>;
  getManagedDailyAuditReport?(actorUserId:string,organizationId:string,reportId:string):Promise<unknown>;
  getManagedFinancialClosingReport?(actorUserId:string,organizationId:string,reportId:string):Promise<unknown>;
  listManagedIssues(input:Record<string,unknown>):Promise<unknown>;
  listManagedOilTrackingIssues?(input:Record<string,unknown>):Promise<unknown>;
  listManagedColdStorageIssues?(input:Record<string,unknown>):Promise<unknown>;
  listManagedSalesTrackingIssues?(input:Record<string,unknown>):Promise<unknown>;
  getManagedIssue(actorUserId:string,organizationId:string,issueId:string):Promise<unknown>;
  getManagedOilTrackingIssue?(actorUserId:string,organizationId:string,issueId:string):Promise<unknown>;
  getManagedColdStorageIssue?(actorUserId:string,organizationId:string,issueId:string):Promise<unknown>;
  getManagedSalesTrackingIssue?(actorUserId:string,organizationId:string,issueId:string):Promise<unknown>;
  getDailyBusinessReport?(input:{actorUserId:string;organizationId:string;businessDate:string;revision?:number|null}):Promise<DailyBusinessReportRecord|null>;
  claimDailyBusinessReportJobs?(input:{workerId:string;limit?:number;leaseSeconds?:number}):Promise<Array<{job_id:string;lease_token:string;organization_id:string;business_date:string;due_at:string;source_watermark:string;attempt_count:number;lease_expires_at:string}>>;
  finalizeDailyBusinessReportJob?(input:{jobId:string;leaseToken:string;organizationId:string;businessDate:string;schemaVersion:number;sourceCutoffAt:string;payload:DailyBusinessReportPayload;sourceWatermark:string;generationReason:string}):Promise<{report_id:string;revision_id:string;revision:number;created:boolean}>;
  releaseDailyBusinessReportJob?(input:{jobId:string;leaseToken:string;result:"retry"|"failed";errorCode:string}):Promise<{job_id:string;state:string;next_attempt_at:string}>;
  enqueueDailyBusinessReportJob?(input:{organizationId:string;businessDate:string;sourceWatermark:string}):Promise<{job_id:string;state:string;due_at:string}>;
  requeueDailyBusinessReportJob?(input:{actorUserId:string;jobId:string;expectedWatermark:string;recoveryReason:string}):Promise<{job_id:string;state:string;requeue_count:number}>;
  configureDailyReportModuleApplicability?(input:{actorUserId:string;organizationId:string;branchId:string;moduleKey:string;required:boolean;effectiveFromBusinessDate:string}):Promise<boolean>;
  getDailyReportAuthoritativeApplicability?(input:{actorUserId?:string|null;organizationId:string;businessDate:string;jobId?:string|null;leaseToken?:string|null}):Promise<Array<{branch_id:string;timezone:string;close_at:string;module_key:string;required:boolean;requirement_basis:string}>>;
  getDailyReportStaffHygieneApplicability?(input:{actorUserId?:string|null;organizationId:string;businessDate:string;jobId?:string|null;leaseToken?:string|null}):Promise<Array<{branch_id:string;operational_team_id:string;eligible_staff_count:number;required:boolean}>>;
  getSupervisorStaffHygieneApplicability?(input:{actorUserId:string;branchId:string;businessDate?:string|null}):Promise<Array<{branch_id:string;business_date:string;operational_team_id:string|null;eligible_staff_count:number;required:boolean;applicability:"required"|"not_applicable"}>>;
  getManagerStaffHygieneApplicabilityRange?(input:{actorUserId:string;organizationId:string;dateFrom:string;dateTo:string}):Promise<Array<{branch_id:string;business_date:string;operational_team_id:string|null;eligible_staff_count:number;required:boolean;applicability:"required"|"not_applicable"}>>;
  getDailyBusinessReportSalesCases?(input:{actorUserId?:string|null;organizationId:string;businessDate:string;branchIds:string[];jobId?:string|null;leaseToken?:string|null}):Promise<unknown>;
};

export type SalesTrackingDraftPayload = {
  sales_rows:Array<{
    entry_date:string;
    actual_cash:string|number;
    actual_credit:string|number;
    pos_cash:string|number;
    pos_credit:string|number;
    online_delivery:string|number;
    refund_total?:string|number;
    online_amounts?:Array<{provider_id:string;amount:string|number}>;
    remarks:string;
  }>;
  cash_rows:Array<{
    entry_date:string;
    denominations:{
      "1":number;
      "2":number;
      "5":number;
      "10":number;
      "20":number;
      "50":number;
      "100":number;
      "200":number;
      "500":number;
    };
    remaining_cash:string|number;
    remarks:string;
  }>;
};


export type BranchCatalogProductInput = {
  name:string;
  inventoryBehavior:"recipe"|"standalone_stock"|"non_stock";
  unit?:"pcs"|"kg"|"g"|"L"|"ml";
  recipeRows?:Array<{ingredient:string;quantity:number|string;unit:"pcs"|"kg"|"g"|"L"|"ml"}>;
};
export type BranchCatalogInventoryItemInput = {name:string;unit:"pcs"|"kg"|"g"|"L"|"ml";is_active?:boolean};
export type BranchCatalogRecipeInput = Array<{inventory_item_id?:string;ingredient:string;quantity:number|string;unit:"pcs"|"kg"|"g"|"L"|"ml"}>;
export type BranchProductSaleItem = {product_id:string;quantity:number};
export type SaveBranchProductSalesInput = {actorUserId:string;branchId:string;businessDate:string;expectedRevision:number;sales:BranchProductSaleItem[]};
export type DeleteBranchProductSaleInput = {actorUserId:string;branchId:string;businessDate:string;productSaleId:string;expectedRevision:number};
export type BranchDailyWasteItem = {inventory_item_id:string;quantity:number;note?:string|null};
export type SaveBranchDailyWasteInput = {actorUserId:string;branchId:string;businessDate:string;expectedRevision:number;waste:BranchDailyWasteItem[]};
export type GetBranchDailyInventoryInput = {actorUserId:string;branchId:string;businessDate?:string|null;startDate?:string|null;endDate?:string|null};
export type BranchDailyInventoryEntryItem = {inventory_item_id:string;manual_opening_quantity:number|null;receiving_quantity:number;transfer_in_quantity:number;transfer_out_quantity:number;actual_closing_quantity:number|null};
export type SaveBranchDailyInventoryInput = {actorUserId:string;branchId:string;businessDate:string;expectedRevision:number;entries:BranchDailyInventoryEntryItem[]};

export type InventoryItemsDraftPayload = {
  beef_rows:Array<{
    production_date:string;
    russian_kg:string|number;
    australian_kg:string|number;
    fat_kg:string|number;
    ready_patty:string|number;
    hunch_sauce_kg:string|number;
    wastage_grams:string|number;
    russian_label_snapshot?:string|null;
    australian_label_snapshot?:string|null;
    hunch_sauce_label_snapshot?:string|null;
  }>;
  item_usage:{
    usage_month:string;
    items:Array<{
      item_id?:string;
      group_name:string;
      item_name:string;
      usage:Record<string,string|number>;
    }>;
  };
};

export type InventoryBeefProductionRowValues = {
  russian_kg:string|number;
  australian_kg:string|number;
  fat_kg:string|number;
  ready_patty:string|number;
  hunch_sauce_kg:string|number;
  wastage_grams:string|number;
};

const nonPersistentAuth={autoRefreshToken:false,detectSessionInUrl:false,persistSession:false} as const;
const mutation=z.array(z.object({id:z.uuid(),business_date:z.string(),checklist_type:z.string(),state:z.string(),created_at:z.string().optional(),updated_at:z.string().optional(),submitted_at:z.string().optional(),issue_count:z.number().int().nonnegative().optional()}).passthrough()).length(1);
const dateOnly=z.string().regex(/^\d{4}-\d{2}-\d{2}$/);
const numericJson=z.union([z.number(),z.string()]);
const salesTrackingPeriod=z.enum(["middle_shift","closing_shift"]);
const salesTrackingTotals=z.object({
  actual_cash:numericJson,
  actual_credit:numericJson,
  pos_cash:numericJson,
  pos_credit:numericJson,
  online_delivery:numericJson,
  actual_total:numericJson,
  gross_sales:numericJson,
  refund_total:numericJson,
  net_sales:numericJson,
  pos_total:numericJson,
  variance:numericJson,
  cash_total:numericJson,
  remaining_cash:numericJson,
}).strict();
const salesTrackingAttachmentInternal=z.object({
  id:z.uuid(),storage_path:z.string().min(1),original_filename:z.string().min(1),
  mime_type:z.enum(["image/jpeg","image/png","image/webp"]),size_bytes:z.union([z.number(),z.string()]),created_at:z.string(),display_order:z.union([z.number(),z.string()]).optional(),
}).strict();
const salesTrackingPeriodEvidenceInternal=z.object({
  attachment_id:z.uuid(),report_id:z.uuid(),business_date:z.iso.date(),branch_id:z.uuid(),
  branch_name:z.string().min(1).max(160),branch_name_ar:z.string().min(1).max(160).nullable(),branch_code:z.string().min(1).max(120),
  display_order:z.coerce.number().int().min(1).max(3),original_filename:z.string().min(1).max(180),
  mime_type:z.enum(["image/jpeg","image/png","image/webp"]),size_bytes:z.coerce.number().int().positive().max(5*1024*1024),
  created_at:z.iso.datetime({offset:true}),storage_path:z.string().min(1),
}).strict();
const salesTrackingPeriodEvidenceRpc=z.object({
  authority_revision:z.string().regex(/^[0-9a-f]{32}$/u),
  items:z.array(salesTrackingPeriodEvidenceInternal).max(51),
}).strict();
const salesTrackingPeriodRenewalRpc=z.object({items:z.array(z.object({attachment_id:z.uuid(),storage_path:z.string().min(1)}).strict()).max(50)}).strict();
const salesTrackingCurrent=z.object({
  report_id:z.uuid().nullable(),
  business_date:dateOnly,
  currency_code:z.enum(["SAR","AED"]),
  state:z.enum(["draft","submitted"]),
  revision:z.number().int().nonnegative().default(0),
  submitted_at:z.string().nullable(),
  submitted_by_user_id:z.uuid().nullable(),
  submitted_by_name_snapshot:z.string().nullable(),
  review_status:z.enum(["none","needs_review","reviewed"]),
  review_revision:z.number().int().nonnegative(),
  reviewed_at:z.string().nullable(),
  reviewed_by_user_id:z.uuid().nullable(),
  reviewed_by:z.string().nullable(),
  case_id:z.uuid().optional(),
  version_number:z.number().int().positive().optional(),
  is_correction_draft:z.boolean().optional(),
  supersedes_report_id:z.uuid().nullable().optional(),
  attachment:salesTrackingAttachmentInternal.nullable(),
  attachments:z.array(salesTrackingAttachmentInternal).max(3).optional(),
  source_attachments:z.array(salesTrackingAttachmentInternal).max(3).optional(),
  periods:z.array(z.object({id:z.uuid(),entry_period:salesTrackingPeriod,entered_by_user_id:z.uuid(),entered_by_name:z.string(),entered_at:z.string()}).strict()).max(2),
  sales_rows:z.array(z.object({
    id:z.uuid().optional(),
    entry_date:dateOnly,
    entry_period:salesTrackingPeriod.nullable(),
    entered_by_user_id:z.uuid().nullable(),
    entered_by_name:z.string().nullable(),
    entered_at:z.string().nullable(),
    actual_cash:numericJson,
    actual_credit:numericJson,
    pos_cash:numericJson,
    pos_credit:numericJson,
    online_delivery:numericJson,
    refund_total:numericJson,
    online_amounts:z.array(z.object({id:z.uuid().optional(),provider_id:z.uuid(),provider_name:z.string(),amount:numericJson}).strict()).optional().default([]),
    remarks:z.string().max(2000).nullable().optional(),
    actual_total:numericJson.optional(),
    gross_sales:numericJson.optional(),
    net_sales:numericJson.optional(),
    pos_total:numericJson.optional(),
    variance:numericJson.optional(),
  }).strict()).max(31),
  cash_rows:z.array(z.object({
    id:z.uuid().optional(),
    entry_date:dateOnly,
    entry_period:salesTrackingPeriod.nullable(),
    entered_by_user_id:z.uuid().nullable(),
    entered_by_name:z.string().nullable(),
    entered_at:z.string().nullable(),
    denom_1:z.number().int().nonnegative(),
    denom_2:z.number().int().nonnegative(),
    denom_5:z.number().int().nonnegative(),
    denom_10:z.number().int().nonnegative(),
    denom_20:z.number().int().nonnegative(),
    denom_50:z.number().int().nonnegative(),
    denom_100:z.number().int().nonnegative(),
    denom_200:z.number().int().nonnegative(),
    denom_500:z.number().int().nonnegative(),
    remaining_cash:numericJson,
    remarks:z.string().max(2000).nullable().optional(),
    cash_total:numericJson.optional(),
  }).strict()).max(31),
  totals:salesTrackingTotals,
}).strict();
const salesTrackingOnlineOrderProvider=z.object({
  id:z.uuid(),
  organization_id:z.uuid(),
  branch_id:z.uuid(),
  name:z.string().min(1).max(120),
  normalized_name:z.string().min(1).max(120),
  default_provider_key:z.string().nullable(),
  is_default:z.boolean(),
  active:z.boolean(),
  created_by:z.uuid().nullable(),
  created_at:z.string(),
  updated_at:z.string(),
}).strict();
const salesTrackingOnlineOrderProviders=z.object({
  providers:z.array(salesTrackingOnlineOrderProvider).max(200),
}).strict();
const salesTrackingOnlineOrderProviderMutation=z.object({
  provider:salesTrackingOnlineOrderProvider,
}).strict();
const managedSalesTrackingOnlineProviderAmount=z.object({
  provider_id:z.uuid().nullable().optional(),
  provider_key:z.string().nullable().optional(),
  default_provider_key:z.string().nullable().optional(),
  provider_name:z.string().min(1).max(120).optional(),
  name:z.string().min(1).max(120).optional(),
  amount:numericJson,
}).strict().transform(({default_provider_key,name,...amount})=>({
  provider_id:amount.provider_id,
  provider_key:amount.provider_key??default_provider_key??null,
  provider_name:amount.provider_name??name??"Unknown",
  amount:amount.amount,
}));
const inventoryItemsCurrent=z.object({
  report_id:z.uuid().nullable().optional(),
  business_date:dateOnly,
  inventory_month:dateOnly.optional(),
  state:z.enum(["draft","submitted"]),
  updated_at:z.string().nullable().optional(),
  submitted_at:z.string().nullable().optional(),
  beef_production_labels:z.object({
    russian_label:z.string().nullable().optional().default(null),
    australian_label:z.string().nullable().optional().default(null),
    hunch_sauce_label:z.string().nullable().optional().default(null),
  }).strict().optional().default({russian_label:null,australian_label:null,hunch_sauce_label:null}),
  beef_rows:z.array(z.object({
    id:z.uuid().optional(),
    production_date:dateOnly,
    russian_kg:numericJson,
    australian_kg:numericJson,
    fat_kg:numericJson,
    total_kg:numericJson.optional(),
    ready_patty:numericJson,
    hunch_sauce_kg:numericJson,
    wastage_grams:numericJson,
    russian_label_snapshot:z.string().nullable().optional().default(null),
    australian_label_snapshot:z.string().nullable().optional().default(null),
    hunch_sauce_label_snapshot:z.string().nullable().optional().default(null),
    updated_at:z.string().nullable().optional(),
    updated_by_user_id:z.uuid().nullable().optional(),
  }).strict()).max(62),
  item_usage:z.object({
    usage_month:dateOnly,
    items:z.array(z.object({
      id:z.uuid().optional(),
      group_name:z.string().min(1).max(120),
      item_name:z.string().min(1).max(160),
      usage:z.record(z.string(),numericJson),
    }).strict()).max(200),
  }).strict(),
}).strict();
const managedSalesTrackingReports=z.object({
  sales_rows:z.array(z.object({
    report_id:z.uuid(),
    row_id:z.uuid(),
    currency_code:z.enum(["SAR","AED"]).default("SAR"),
    business_date:dateOnly,
    entry_date:dateOnly,
    entry_period:salesTrackingPeriod.nullable(),
    entered_by:z.string().nullable(),
    entered_at:z.string().nullable(),
    branch_id:z.uuid(),
    branch_name:z.string(),
    supervisor_user_id:z.uuid(),
    submitted_by:z.string().nullable(),
    supervisor_team_id:z.uuid().nullable().optional(),
    supervisor_team_name:z.string(),
    submitted_at:z.string(),
    review_status:z.enum(["none","needs_review","reviewed"]),review_revision:z.number().int().nonnegative(),reviewed_at:z.string().nullable(),reviewed_by_user_id:z.uuid().nullable(),reviewed_by:z.string().nullable(),
    actual_cash:numericJson,
    actual_credit:numericJson,
    pos_cash:numericJson,
    pos_credit:numericJson,
    online_delivery:numericJson,
    refund_total:numericJson,
    online_provider_breakdown:z.array(managedSalesTrackingOnlineProviderAmount).optional().default([]),
    actual_total:numericJson,
    gross_sales:numericJson,
    net_sales:numericJson,
	    evidence_filename:z.string().nullable(),
	    evidence_filenames:z.array(z.string()).max(3).optional().default([]),
	    evidence_count:z.union([z.number(),z.string()]),
	    evidence_available:z.boolean(),
    pos_total:numericJson,
    variance:numericJson,
    remarks:z.string().max(2000).nullable().optional(),
  }).strict()).max(1000),
  cash_rows:z.array(z.object({
    report_id:z.uuid(),
    row_id:z.uuid(),
    currency_code:z.enum(["SAR","AED"]).default("SAR"),
    business_date:dateOnly,
    entry_date:dateOnly,
    entry_period:salesTrackingPeriod.nullable(),
    entered_by:z.string().nullable(),
    entered_at:z.string().nullable(),
    branch_id:z.uuid(),
    branch_name:z.string(),
    supervisor_user_id:z.uuid(),
    submitted_by:z.string().nullable(),
    supervisor_team_id:z.uuid().nullable().optional(),
    supervisor_team_name:z.string(),
    submitted_at:z.string(),
    review_status:z.enum(["none","needs_review","reviewed"]),review_revision:z.number().int().nonnegative(),reviewed_at:z.string().nullable(),reviewed_by_user_id:z.uuid().nullable(),reviewed_by:z.string().nullable(),
    denom_1:z.number().int().nonnegative(),
    denom_2:z.number().int().nonnegative(),
    denom_5:z.number().int().nonnegative(),
    denom_10:z.number().int().nonnegative(),
    denom_20:z.number().int().nonnegative(),
    denom_50:z.number().int().nonnegative(),
    denom_100:z.number().int().nonnegative(),
    denom_200:z.number().int().nonnegative(),
    denom_500:z.number().int().nonnegative(),
    cash_total:numericJson,
    remaining_cash:numericJson,
    remarks:z.string().max(2000).nullable().optional(),
  }).strict()).max(1000),
}).strict();
const managedInventoryItemsReports=z.object({
  inventory_month:dateOnly,
  reports:z.array(z.object({
    branch_id:z.uuid(),
    branch_name:z.string(),
    branch_code:z.string(),
    inventory_month:dateOnly,
    status:z.enum(["submitted","draft","not_submitted"]),
    report_id:z.uuid().nullable(),
    business_date:dateOnly.nullable(),
    supervisor_user_id:z.uuid().nullable(),
    submitted_by:z.string().nullable(),
    supervisor_team_id:z.uuid().nullable(),
    supervisor_team_name:z.string().nullable(),
    updated_at:z.string().nullable(),
    submitted_at:z.string().nullable(),
    summary:z.object({
      russian_kg_total:numericJson,
      australian_kg_total:numericJson,
      total_kg:numericJson,
      ready_patty_total:numericJson,
      hunch_sauce_total:numericJson,
      wastage_total:numericJson,
      item_usage_total:numericJson,
    }).strict(),
    beef_rows:z.array(z.object({
      row_id:z.uuid(),
      production_date:dateOnly,
      russian_kg:numericJson,
      australian_kg:numericJson,
      fat_kg:numericJson,
      total_kg:numericJson,
      ready_patty:numericJson,
      hunch_sauce_kg:numericJson,
      wastage_grams:numericJson,
    }).strict()).max(62),
    item_usage_rows:z.array(z.object({
      item_id:z.uuid(),
      group_name:z.string().min(1).max(120),
      item_name:z.string().min(1).max(160),
      usage:z.record(z.string(),numericJson),
      total_usage:numericJson,
    }).strict()).max(200),
  }).strict()).max(250),
}).strict();
function canonical(value:unknown):string {
  if(Array.isArray(value))return `[${value.map(canonical).join(",")}]`;
  if(value&&typeof value==="object")return `{${Object.entries(value).sort(([a],[b])=>a.localeCompare(b)).map(([k,v])=>`${JSON.stringify(k)}:${canonical(v)}`).join(",")}}`;
  return JSON.stringify(value);
}
export function checklistRequestHash(value:unknown){return createHash("sha256").update(canonical(value)).digest("hex");}

export function inventoryItemsDraftRpcArgs(actorUserId:string,branchId:string,payload:InventoryItemsDraftPayload){
 return {p_actor_user_id:actorUserId,p_target_branch_id:branchId,beef_rows:payload.beef_rows,item_usage:payload.item_usage};
}

export function inventoryItemsSubmitRpcArgs(actorUserId:string,branchId:string,idempotencyKey:string,payload:InventoryItemsDraftPayload){
 return {p_actor_user_id:actorUserId,p_target_branch_id:branchId,p_idempotency_key:idempotencyKey,p_request_hash:checklistRequestHash({type:"inventory_items",branch_id:branchId,inventory_month:payload.item_usage.usage_month,beef_rows:payload.beef_rows,item_usage:payload.item_usage}),beef_rows:payload.beef_rows,item_usage:payload.item_usage};
}

function salesTrackingRpcPayload(payload:SalesTrackingDraftPayload){
  return {
    sales_rows:payload.sales_rows.map((row)=>({
      entry_date:row.entry_date,
      actual_cash:row.actual_cash,
      actual_credit:row.actual_credit,
      pos_cash:row.pos_cash,
      pos_credit:row.pos_credit,
      online_delivery:row.online_delivery,
      refund_total:row.refund_total??"0",
      ...(row.online_amounts?{online_amounts:row.online_amounts}:{}),
      remarks:row.remarks,
    })),
    cash_rows:payload.cash_rows.map((row)=>({
      entry_date:row.entry_date,
      denom_1:row.denominations["1"],
      denom_2:row.denominations["2"],
      denom_5:row.denominations["5"],
      denom_10:row.denominations["10"],
      denom_20:row.denominations["20"],
      denom_50:row.denominations["50"],
      denom_100:row.denominations["100"],
      denom_200:row.denominations["200"],
      denom_500:row.denominations["500"],
      remaining_cash:row.remaining_cash,
      remarks:row.remarks,
    })),
  };
}

export function salesTrackingDraftRpcArgs(actorUserId:string,branchId:string,expectedRevision:number,entryPeriod:"middle_shift"|"closing_shift",payload:SalesTrackingDraftPayload,businessDate?:string|null){
 const rows=salesTrackingRpcPayload(payload);
 return businessDate?{actor_user_id:actorUserId,target_branch_id:branchId,target_business_date:businessDate,expected_revision:expectedRevision,entry_period:entryPeriod,sales_rows:rows.sales_rows,cash_rows:rows.cash_rows}:{actor_user_id:actorUserId,target_branch_id:branchId,expected_revision:expectedRevision,entry_period:entryPeriod,sales_rows:rows.sales_rows,cash_rows:rows.cash_rows};
}

export function salesTrackingCorrectionRpcArgs(actorUserId:string,branchId:string,reportId:string,expectedRevision:number,entryPeriod:"middle_shift"|"closing_shift",payload:SalesTrackingDraftPayload){
 const rows=salesTrackingRpcPayload(payload);
 return{actor_user_id:actorUserId,target_branch_id:branchId,target_report_id:reportId,expected_revision:expectedRevision,entry_period:entryPeriod,sales_rows:rows.sales_rows,cash_rows:rows.cash_rows};
}

export function salesTrackingSubmitRpcArgs(actorUserId:string,branchId:string,expectedRevision:number,idempotencyKey:string,businessDate?:string|null){
 const requestHash=businessDate?checklistRequestHash({type:"sales_tracking",branch_id:branchId,business_date:businessDate,expected_revision:expectedRevision}):checklistRequestHash({type:"sales_tracking",branch_id:branchId,expected_revision:expectedRevision});
 return businessDate?{actor_user_id:actorUserId,target_branch_id:branchId,target_business_date:businessDate,expected_revision:expectedRevision,idempotency_key:idempotencyKey,request_hash:requestHash}:{actor_user_id:actorUserId,target_branch_id:branchId,expected_revision:expectedRevision,idempotency_key:idempotencyKey,request_hash:requestHash};
}

export const MAX_SALES_TRACKING_PHOTO_BYTES=5*1024*1024;
export const MAX_COLD_STORAGE_PHOTO_BYTES=1024*1024; // 1 MiB compressed limit
const SALES_TRACKING_EVIDENCE_BUCKET="sales-tracking-evidence";
const COLD_STORAGE_EVIDENCE_BUCKET="cold-storage-evidence";
const COLD_STORAGE_PHOTO_URL_SECONDS=5*60;

export type ColdStorageSignedAttachment={
  id:string;
  submission_id:string;
  equipment_id:string;
  slot:string;
  original_filename:string;
  mime_type:"image/jpeg"|"image/png"|"image/webp";
  size_bytes:number;
  created_at:string;
  availability:"available"|"missing_object"|"signing_unavailable";
  url:string|null;
};

const coldStoragePreparedSchema=z.object({
  submission_id:z.uuid(),
  organization_id:z.uuid(),
  branch_id:z.uuid(),
  business_date:z.string(),
  slot:z.string(),
  equipment_id:z.string().min(1).max(80),
}).strict();

const coldStorageAttachmentRowSchema=z.object({
  id:z.uuid(),
  submission_id:z.uuid(),
  equipment_id:z.string(),
  slot:z.string(),
  storage_path:z.string(),
  original_filename:z.string(),
  mime_type:z.enum(["image/jpeg","image/png","image/webp"]),
  size_bytes:z.union([z.number(),z.string()]),
  created_at:z.string().optional().default(""),
}).strict();

const coldStorageFinalizeRpcSchema=z.object({
  old_storage_path:z.string().nullable(),
  attachment:coldStorageAttachmentRowSchema.omit({storage_path:true}),
}).strict();
const SALES_TRACKING_PHOTO_URL_SECONDS=5*60;

export async function mapWithBoundedConcurrency<T,R>(items:readonly T[],limit:number,work:(item:T,index:number)=>Promise<R>):Promise<R[]>{
 if(!Number.isInteger(limit)||limit<1)throw new Error("Invalid concurrency limit.");
 const results=new Array<R>(items.length);
 let nextIndex=0;
 const worker=async()=>{
  while(true){
   const index=nextIndex++;
   if(index>=items.length)return;
   results[index]=await work(items[index]!,index);
  }
 };
 await Promise.all(Array.from({length:Math.min(limit,items.length)},()=>worker()));
 return results;
}

export function salesTrackingEvidenceStorageFailureAvailability(error:unknown):"missing_object"|"signing_unavailable"{
 let current=error;
 for(let depth=0;depth<3&&current&&typeof current==="object";depth++){
  const candidate=current as {status?:unknown;statusCode?:unknown;originalError?:unknown};
  if(String(candidate.status??"")==="404"||String(candidate.statusCode??"")==="404")return"missing_object";
  current=candidate.originalError;
 }
 return"signing_unavailable";
}
const ensuredSalesTrackingReport=z.object({report_id:z.uuid(),organization_id:z.uuid(),branch_id:z.uuid(),business_date:dateOnly,revision:z.union([z.number(),z.string()])}).strict();
const salesTrackingAttachmentMutation=z.object({attachment:salesTrackingAttachmentInternal.nullable(),old_storage_path:z.string().nullable()}).strict();
const salesTrackingAttachmentsMutation=z.object({attachments:z.array(salesTrackingAttachmentInternal).max(3),old_storage_path:z.string().nullable()}).strict();
const preparedSalesTrackingAttachment=z.object({report_id:z.uuid(),organization_id:z.uuid(),branch_id:z.uuid(),business_date:dateOnly,revision:z.union([z.number(),z.string()]),attachment_id:z.uuid()}).strict();

export function salesTrackingPhotoMime(bytes:Buffer,declaredMime:string){
 if(bytes.length===0||bytes.length>MAX_SALES_TRACKING_PHOTO_BYTES)throw new ChecklistInputError();
 const jpeg=bytes.length>=3&&bytes[0]===0xff&&bytes[1]===0xd8&&bytes[2]===0xff;
 const png=bytes.length>=8&&bytes.subarray(0,8).equals(Buffer.from([0x89,0x50,0x4e,0x47,0x0d,0x0a,0x1a,0x0a]));
 const webp=bytes.length>=12&&bytes.subarray(0,4).toString("ascii")==="RIFF"&&bytes.subarray(8,12).toString("ascii")==="WEBP";
 const detected=jpeg?"image/jpeg":png?"image/png":webp?"image/webp":null;
 if(!detected||detected!==declaredMime)throw new ChecklistInputError();
 return {mimeType:detected,extension:detected==="image/jpeg"?"jpg":detected==="image/png"?"png":"webp"} as const;
}

function salesTrackingPhotoFilename(value:string){
 const clean=value.trim().replace(/[\\/\u0000-\u001f\u007f]/gu,"_").slice(0,180);
 if(!clean)throw new ChecklistInputError();
 return clean;
}

export const DEFAULT_SALES_TRACKING_STORAGE_DEADLINE_MS = 5000;
export const MAX_PROCESS_STORAGE_CONCURRENCY = 18;
export const MAX_PROCESS_STORAGE_QUEUE_SIZE = 100;

export class ProcessStorageLimiter {
  private active = 0;
  private queue: Array<{ resolve: () => void; reject: (err: Error) => void }> = [];

  constructor(
    readonly maxConcurrency: number = MAX_PROCESS_STORAGE_CONCURRENCY,
    readonly maxQueueSize: number = MAX_PROCESS_STORAGE_QUEUE_SIZE,
  ) {}

  async acquire(signal?: AbortSignal): Promise<() => void> {
    if (signal?.aborted) {
      throw signal.reason ?? new Error("Storage operation aborted prior to acquiring concurrency slot.");
    }

    if (this.active < this.maxConcurrency) {
      this.active++;
      let released = false;
      return () => {
        if (released) return;
        released = true;
        this.release();
      };
    }
    if (this.queue.length >= this.maxQueueSize) {
      throw new Error("Storage operation rejected: process concurrency queue saturated.");
    }
    return new Promise((resolve, reject) => {
      let queueEntry: { resolve: () => void; reject: (err: Error) => void };
      let onAbort: (() => void) | null = null;

      if (signal) {
        onAbort = () => {
          const index = this.queue.indexOf(queueEntry);
          if (index !== -1) {
            this.queue.splice(index, 1);
          }
          reject(signal.reason ?? new Error("Storage operation aborted while waiting in concurrency queue."));
        };
        signal.addEventListener("abort", onAbort, { once: true });
      }

      queueEntry = {
        resolve: () => {
          if (onAbort && signal) {
            signal.removeEventListener("abort", onAbort);
          }
          this.active++;
          let released = false;
          resolve(() => {
            if (released) return;
            released = true;
            this.release();
          });
        },
        reject: (err: Error) => {
          if (onAbort && signal) {
            signal.removeEventListener("abort", onAbort);
          }
          reject(err);
        },
      };

      this.queue.push(queueEntry);
    });
  }

  private release() {
    this.active--;
    const next = this.queue.shift();
    if (next) {
      next.resolve();
    }
  }

  get stats() {
    return { active: this.active, queued: this.queue.length };
  }
}

export const processStorageLimiter = new ProcessStorageLimiter();

export const storageSignalContext = new AsyncLocalStorage<{ signal?: AbortSignal }>();

export function runWithStorageSignal<T>(signal: AbortSignal | undefined, fn: () => Promise<T>): Promise<T> {
  if (!signal) return fn();
  return storageSignalContext.run({ signal }, fn);
}

export function createStorageFetchWithDeadline(options?: {
  baseFetch?: typeof fetch;
  limiter?: ProcessStorageLimiter;
  deadlineMs?: number;
}): typeof fetch {
  const baseFetch = options?.baseFetch ?? globalThis.fetch;
  const limiter = options?.limiter ?? processStorageLimiter;
  const deadlineMs = options?.deadlineMs ?? DEFAULT_SALES_TRACKING_STORAGE_DEADLINE_MS;

  return async (input, init) => {
    const urlStr = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    if (!urlStr.includes("/storage/v1/")) {
      return baseFetch(input, init);
    }

    const contextSignal = storageSignalContext.getStore()?.signal;
    const callerSignal = init?.signal ?? contextSignal;
    const release = await limiter.acquire(callerSignal);
    const controller = new AbortController();
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      controller.abort(new Error("Storage operation deadline exceeded."));
    }, deadlineMs);

    let abortListener: (() => void) | null = null;
    if (callerSignal) {
      if (callerSignal.aborted) {
        clearTimeout(timer);
        release();
        controller.abort(callerSignal.reason);
        throw callerSignal.reason;
      }
      abortListener = () => {
        controller.abort(callerSignal.reason);
      };
      callerSignal.addEventListener("abort", abortListener, { once: true });
    }

    try {
      return await baseFetch(input, { ...init, signal: controller.signal });
    } finally {
      clearTimeout(timer);
      if (callerSignal && abortListener) {
        callerSignal.removeEventListener("abort", abortListener);
      }
      release();
    }
  };
}

export interface ChecklistPersistenceOptions {
  storageFetch?: typeof fetch;
  storageLimiter?: ProcessStorageLimiter;
  storageDeadlineMs?: number;
}

export function createChecklistPersistence(
  url: string,
  secretKey: string,
  options?: ChecklistPersistenceOptions,
): ChecklistPersistence {
  const customStorageFetch = createStorageFetchWithDeadline({
    baseFetch: options?.storageFetch ?? globalThis.fetch,
    limiter: options?.storageLimiter,
    deadlineMs: options?.storageDeadlineMs,
  });
  const client = createClient(url, secretKey, {
    auth: nonPersistentAuth,
    global: { fetch: customStorageFetch },
  });
  const salesTrackingPhotoStorage = client.storage.from(SALES_TRACKING_EVIDENCE_BUCKET);
  const coldStoragePhotoStorage = client.storage.from(COLD_STORAGE_EVIDENCE_BUCKET);
 async function rpc(name:string,args:Record<string,unknown>){
  const result=await client.rpc(name,args);
 if(result.error)classifyChecklistRpcError(result.error.code,name==="save_phase4a_draft"||name==="submit_phase4a_opening",result.error.message);
  return result.data;
 }
 async function productSalesRpc(name:string,args:Record<string,unknown>){
  const result=await client.rpc(name,args);
  if(result.error)throwProductSalesRpcError(result.error.code);
  return result.data;
 }
 async function catalogRpc(name:string,args:Record<string,unknown>){
  const result=await client.rpc(name,args);
  if(result.error){
   if(name==="archive_branch_catalog_inventory_item"&&result.error.code==="23505"){
    let products:Array<{id:string;name:string}>=[];
    try{
     const parsed=JSON.parse(result.error.details??"[]");
     if(Array.isArray(parsed)){
      products=parsed
       .filter((item):item is {id:string;name:string}=>typeof item?.id==="string"&&typeof item?.name==="string")
       .map((item)=>({id:item.id,name:item.name}));
     }
    }catch{
     products=[];
    }
    throw new CatalogMappedIngredientError(products);
   }
   classifyChecklistRpcError(result.error.code);
  }
  return result.data;
 }
 async function dailyWasteRpc(name:string,args:Record<string,unknown>){
  const result=await client.rpc(name,args);
  if(result.error)throwDailyWasteRpcError(result.error.code);
  return result.data;
 }
 async function dailyInventoryRpc(name:string,args:Record<string,unknown>){
  const result=await client.rpc(name,args);
  if(result.error)throwDailyInventoryRpcError(result.error.code);
  return result.data;
 }
 async function coldStorageDraftRpc(input:Parameters<NonNullable<ChecklistPersistence["saveColdStorageDraft"]>>[0]){
  return runColdStorageDraftRpc(()=>client.rpc("save_cold_storage_draft",{actor_user_id:input.actorUserId,target_branch_id:input.branchId,expected_revision:input.expectedRevision,equipment:input.equipment,readings:input.readings}),input.diagnostics);
 }
 async function signColdStorageAttachment(row:z.infer<typeof coldStorageAttachmentRowSchema>):Promise<ColdStorageSignedAttachment>{
  let url:string|null=null;
  let availability:ColdStorageSignedAttachment["availability"]="signing_unavailable";
  try{
   const meta=await coldStoragePhotoStorage.info(row.storage_path);
   if(meta.error||!meta.data){
    availability=salesTrackingEvidenceStorageFailureAvailability(meta.error);
   }else{
    const signed=await coldStoragePhotoStorage.createSignedUrl(row.storage_path,COLD_STORAGE_PHOTO_URL_SECONDS);
    if(!signed.error&&signed.data?.signedUrl){
     url=signed.data.signedUrl;
     availability="available";
    }
   }
  }catch{
   availability="signing_unavailable";
   url=null;
  }
  return{
   id:row.id,
   submission_id:row.submission_id,
   equipment_id:row.equipment_id,
   slot:row.slot,
   original_filename:row.original_filename,
   mime_type:row.mime_type,
   size_bytes:Number(row.size_bytes),
   created_at:row.created_at,
   availability,
   url,
  };
 }
 async function safeSalesTrackingAttachment(attachment:z.infer<typeof salesTrackingAttachmentInternal>|null){
  if(!attachment)return null;
  let signedUrl:string|null=null;
  try{const signed=await salesTrackingPhotoStorage.createSignedUrl(attachment.storage_path,SALES_TRACKING_PHOTO_URL_SECONDS);signedUrl=signed.error?null:signed.data?.signedUrl??null;}catch{signedUrl=null;}
  return{id:attachment.id,original_filename:attachment.original_filename,mime_type:attachment.mime_type,size_bytes:Number(attachment.size_bytes),created_at:attachment.created_at,signed_url:signedUrl,...(attachment.display_order===undefined?{}:{display_order:Number(attachment.display_order)})};
 }
 async function safeSalesTrackingAttachments(attachments:z.infer<typeof salesTrackingAttachmentInternal>[]){return Promise.all(attachments.map((attachment)=>safeSalesTrackingAttachment(attachment))) as Promise<Array<NonNullable<Awaited<ReturnType<typeof safeSalesTrackingAttachment>>>>>;}
 async function signManagedPeriodEvidence(storagePath:string){
  try{
   const metadata=await salesTrackingPhotoStorage.info(storagePath);
   if(metadata.error||!metadata.data){
    return{availability:salesTrackingEvidenceStorageFailureAvailability(metadata.error),signed_url:null};
   }
   const signed=await salesTrackingPhotoStorage.createSignedUrl(storagePath,SALES_TRACKING_PHOTO_URL_SECONDS);
   if(signed.error||!signed.data?.signedUrl)return{availability:"signing_unavailable" as const,signed_url:null};
   return{availability:"available" as const,signed_url:signed.data.signedUrl};
  }catch{
   return{availability:"signing_unavailable" as const,signed_url:null};
  }
 }
 async function authorizeManagedPeriodEvidence(input:{actorUserId:string;organizationId:string;dateFrom:string;dateTo:string;branchId?:string|null;branchIds?:string[]|null;attachmentIds:string[]}){
  if(input.branchIds){
   return salesTrackingPeriodRenewalRpc.parse(await rpc("authorize_managed_sales_tracking_evidence_renewal_v2",{
    actor_user_id:input.actorUserId,
    target_organization_id:input.organizationId,
    from_date:input.dateFrom,
    to_date:input.dateTo,
    branch_filter:input.branchId??null,
    branch_ids_filter:input.branchIds,
    target_attachment_ids:input.attachmentIds,
   }));
  }
  return salesTrackingPeriodRenewalRpc.parse(await rpc("authorize_managed_sales_tracking_evidence_renewal",{
   actor_user_id:input.actorUserId,
   target_organization_id:input.organizationId,
   from_date:input.dateFrom,
   to_date:input.dateTo,
   branch_filter:input.branchId??null,
   target_attachment_ids:input.attachmentIds,
  }));
 }
 async function safeSalesTrackingCurrent(value:unknown){
  const current=salesTrackingCurrent.parse(value);
  const {attachment,attachments,source_attachments,...rest}=current;
  const safeAttachments=await safeSalesTrackingAttachments(attachments??(attachment?[attachment]:[]));
  const safeSourceAttachments=await safeSalesTrackingAttachments(source_attachments??[]);
  return{...rest,attachment:safeAttachments[0]??null,attachments:safeAttachments,source_attachments:safeSourceAttachments};
 }
 return {
  getOverview:(actorUserId,branchId)=>rpc("get_phase4a_supervisor_overview",{actor_user_id:actorUserId,target_branch_id:branchId}),
  getSupervisorBranchDayOffStatus:(input)=>rpc("get_supervisor_branch_day_off_status",{p_actor_user_id:input.actorUserId,p_branch_id:input.branchId}),
  async getManagementOverview(actorUserId,organizationId){
   const result=await client.rpc("get_management_overview_with_daily_audit",{actor_user_id:actorUserId,target_organization_id:organizationId});
   if(result.error){
    if(result.error.code==="42501")throw new ChecklistAccessError();
    throw new ManagementOverviewUnavailableError();
   }
   // Staff Hygiene applicability is fetched through its dedicated read endpoint.
   // Keep this response identical to the established overview RPC contract.
   return result.data;
  },
  getCurrentState:(actorUserId,branchId,type)=>rpc("get_phase4a_current_state",{actor_user_id:actorUserId,target_branch_id:branchId,target_checklist_type:type}),
  getHygieneCurrentState:(actorUserId,branchId,operationalTeamId)=>rpc("get_operational_team_hygiene_current_state",{actor_user_id:actorUserId,target_branch_id:branchId,target_operational_team_id:operationalTeamId}),
  async saveDraft(input){return mutation.parse(await rpc("save_phase4a_draft",{actor_user_id:input.actorUserId,target_branch_id:input.branchId,target_checklist_type:input.type,expected_revision:input.expectedRevision,answers:input.answers}))[0];},
  async saveHygieneDraft(input){return mutation.parse(await rpc("save_operational_team_hygiene_draft",{actor_user_id:input.actorUserId,target_branch_id:input.branchId,target_operational_team_id:input.operationalTeamId,expected_revision:input.expectedRevision,staff_answers:input.staff}))[0];},
  async submitOpening(input){return mutation.parse(await rpc("submit_phase4a_opening",{actor_user_id:input.actorUserId,target_branch_id:input.branchId,target_checklist_type:input.type,expected_revision:input.expectedRevision,idempotency_key:input.idempotencyKey,request_hash:checklistRequestHash({type:input.type,answers:input.answers}),answers:input.answers}))[0];},
  async submitHygiene(input){return mutation.parse(await rpc("submit_operational_team_hygiene",{actor_user_id:input.actorUserId,target_branch_id:input.branchId,target_operational_team_id:input.operationalTeamId,idempotency_key:input.idempotencyKey,request_hash:checklistRequestHash({type:"staff_hygiene",operational_team_id:input.operationalTeamId,staff:input.staff}),staff_answers:input.staff}))[0];},
  getOilTrackingCurrentState:(actorUserId,branchId)=>rpc("get_oil_tracking_current_state",{actor_user_id:actorUserId,target_branch_id:branchId}),
  async saveOilTrackingDraft(input){
   try{return await rpc("save_oil_tracking_draft",{actor_user_id:input.actorUserId,target_branch_id:input.branchId,expected_revision:input.expectedRevision,rows:input.rows});}
   catch(error){
    if(error instanceof ChecklistConflictError)console.info("OIL_TRACKING_CORRELATION",{requestId:input.diagnostics?.requestId??null,correlationId:input.diagnostics?.correlationId??null,stage:"rpc_conflict",expectedRevision:input.expectedRevision,currentRevision:null,sqlstate:error.sqlstate??null});
    throw error;
   }
  },
  submitOilTrackingOpening:(input)=>rpc("submit_oil_tracking_opening",{actor_user_id:input.actorUserId,target_branch_id:input.branchId,expected_revision:input.expectedRevision,idempotency_key:input.idempotencyKey,request_hash:checklistRequestHash({type:"oil_tracking",section:"opening",rows:input.rows}),rows:input.rows}),
  submitOilTrackingClosing:(input)=>rpc("submit_oil_tracking_closing",{actor_user_id:input.actorUserId,target_branch_id:input.branchId,expected_revision:input.expectedRevision,idempotency_key:input.idempotencyKey,request_hash:checklistRequestHash({type:"oil_tracking",section:"closing",rows:input.rows}),rows:input.rows}),
  getColdStorageCurrentState:(actorUserId,branchId)=>rpc("get_cold_storage_current_state",{actor_user_id:actorUserId,target_branch_id:branchId}),
  saveColdStorageDraft:coldStorageDraftRpc,
  submitColdStorageSlot:(input)=>rpc("submit_cold_storage_slot",{actor_user_id:input.actorUserId,target_branch_id:input.branchId,expected_revision:input.expectedRevision,slot:input.slot,idempotency_key:input.idempotencyKey,request_hash:checklistRequestHash({type:"cold_storage",slot:input.slot,equipment:input.equipment,readings:input.readings}),equipment:input.equipment,readings:input.readings}),
  async prepareColdStoragePhotoUpload(input){
   const filename=salesTrackingPhotoFilename(input.originalFilename);
   if(!["image/jpeg","image/png","image/webp"].includes(input.mimeType)||input.sizeBytes<=0||input.sizeBytes>MAX_COLD_STORAGE_PHOTO_BYTES)throw new ChecklistInputError();
   const attachmentId=randomUUID();
   const prepared=coldStoragePreparedSchema.parse(await rpc("prepare_cold_storage_attachment_upload",{
    actor_user_id:input.actorUserId,
    target_branch_id:input.branchId,
    target_slot:input.slot,
    target_equipment_id:input.equipmentId,
    attachment_id:attachmentId,
    attachment_mime_type:input.mimeType,
   }));
   const ext=input.mimeType==="image/jpeg"?"jpg":input.mimeType==="image/png"?"png":"webp";
   const path=`${prepared.organization_id}/${prepared.branch_id}/cold-storage/${prepared.submission_id}/${prepared.slot.replace(":","")}/${attachmentId}.${ext}`;
   const signed=await coldStoragePhotoStorage.createSignedUploadUrl(path,{upsert:false});
   if(signed.error||!signed.data?.signedUrl)throw new Error("Checklist persistence unavailable.");
   return{submission_id:prepared.submission_id,attachment_id:attachmentId,signed_upload_url:signed.data.signedUrl,original_filename:filename};
  },
  async finalizeColdStoragePhotoUpload(input){
   const filename=salesTrackingPhotoFilename(input.originalFilename);
   if(!["image/jpeg","image/png","image/webp"].includes(input.mimeType)||input.sizeBytes<=0||input.sizeBytes>MAX_COLD_STORAGE_PHOTO_BYTES)throw new ChecklistInputError();
   const prepared=coldStoragePreparedSchema.parse(await rpc("prepare_cold_storage_attachment_upload",{
    actor_user_id:input.actorUserId,
    target_branch_id:input.branchId,
    target_slot:input.slot,
    target_equipment_id:input.equipmentId,
    attachment_id:input.attachmentId,
    attachment_mime_type:input.mimeType,
   }));
   if(prepared.submission_id!==input.submissionId)throw new ChecklistConflictError("PT409");
   const ext=input.mimeType==="image/jpeg"?"jpg":input.mimeType==="image/png"?"png":"webp";
   const path=`${prepared.organization_id}/${prepared.branch_id}/cold-storage/${prepared.submission_id}/${prepared.slot.replace(":","")}/${input.attachmentId}.${ext}`;
   let finalized:z.infer<typeof coldStorageFinalizeRpcSchema>;
   try{
    const downloaded=await coldStoragePhotoStorage.download(path);
    if(downloaded.error||!downloaded.data)throw new ChecklistInputError();
    const bytes=Buffer.from(await downloaded.data.arrayBuffer());
    if(bytes.length===0||bytes.length>MAX_COLD_STORAGE_PHOTO_BYTES)throw new ChecklistInputError();
    salesTrackingPhotoMime(bytes,input.mimeType);
    if(bytes.length!==input.sizeBytes)throw new ChecklistInputError();
    finalized=coldStorageFinalizeRpcSchema.parse(await rpc("finalize_cold_storage_attachment",{
     actor_user_id:input.actorUserId,
     target_branch_id:input.branchId,
     target_submission_id:input.submissionId,
     target_slot:input.slot,
     target_equipment_id:input.equipmentId,
     attachment_id:input.attachmentId,
     attachment_metadata:{storage_path:path,original_filename:filename,mime_type:input.mimeType,size_bytes:bytes.length},
    }));
   }catch(error){
    try{await coldStoragePhotoStorage.remove([path]);}catch{}
    throw error;
   }
   if(finalized.old_storage_path){
    try{await coldStoragePhotoStorage.remove([finalized.old_storage_path]);}catch{}
   }
   const signed=await signColdStorageAttachment({...finalized.attachment,storage_path:path});
   return{attachment:signed};
  },
  async removeColdStoragePhoto(input){
   const res=z.object({old_storage_path:z.string().nullable(),removed:z.boolean()}).strict().parse(await rpc("remove_cold_storage_attachment",{
    actor_user_id:input.actorUserId,
    target_branch_id:input.branchId,
    target_submission_id:input.submissionId,
    target_slot:input.slot,
    target_equipment_id:input.equipmentId,
   }));
   if(res.old_storage_path){
    try{await coldStoragePhotoStorage.remove([res.old_storage_path]);}catch{}
   }
   return{removed:res.removed};
  },
  async listColdStorageCurrentPhotos(input){
   const rows=z.array(coldStorageAttachmentRowSchema).parse(await rpc("list_cold_storage_current_attachments",{
    actor_user_id:input.actorUserId,
    target_branch_id:input.branchId,
   }));
   return mapWithBoundedConcurrency(rows,6,signColdStorageAttachment);
  },
  async listColdStorageSubmissionPhotos(input){
   const rows=z.array(coldStorageAttachmentRowSchema).parse(await rpc("list_cold_storage_submission_attachments",{
    actor_user_id:input.actorUserId,
    target_submission_id:input.submissionId,
    target_organization_id:input.organizationId??null,
   }));
   return mapWithBoundedConcurrency(rows,6,signColdStorageAttachment);
  },
  async createColdStoragePhotoReadUrl(input){
   const row=coldStorageAttachmentRowSchema.omit({created_at:true}).parse(await rpc("get_cold_storage_attachment_for_read",{
    actor_user_id:input.actorUserId,
    target_attachment_id:input.attachmentId,
    target_organization_id:input.organizationId??null,
   }));
   const signed=await coldStoragePhotoStorage.createSignedUrl(row.storage_path,COLD_STORAGE_PHOTO_URL_SECONDS);
   if(signed.error||!signed.data?.signedUrl)throw new Error("Unable to sign Cold Storage photo.");
   return{signed_url:signed.data.signedUrl,expires_in:COLD_STORAGE_PHOTO_URL_SECONDS,original_name:row.original_filename};
  },
  async getSalesTrackingCurrentState(actorUserId,branchId,businessDate){const args=businessDate?{actor_user_id:actorUserId,target_branch_id:branchId,target_business_date:businessDate}:{actor_user_id:actorUserId,target_branch_id:branchId};return safeSalesTrackingCurrent(await rpc("get_sales_tracking_current_state",args));},
  async startSalesTrackingCorrection(input){return safeSalesTrackingCurrent(await rpc("start_sales_tracking_correction",{actor_user_id:input.actorUserId,target_branch_id:input.branchId,target_report_id:input.reportId,expected_review_revision:input.expectedReviewRevision}));},
  async saveSalesTrackingCorrection(input){const args=salesTrackingCorrectionRpcArgs(input.actorUserId,input.branchId,input.reportId,input.expectedRevision,input.entryPeriod,input.payload);return safeSalesTrackingCurrent(await runSalesTrackingCorrectionSaveRpc(()=>client.rpc("save_sales_tracking_correction",args),input.expectedRevision,input.diagnostics));},
  async submitSalesTrackingCorrection(input){return safeSalesTrackingCurrent(await rpc("submit_sales_tracking_correction",{actor_user_id:input.actorUserId,target_branch_id:input.branchId,target_report_id:input.reportId,expected_revision:input.expectedRevision,idempotency_key:input.idempotencyKey,request_hash:checklistRequestHash({type:"sales_tracking_correction",branch_id:input.branchId,report_id:input.reportId,expected_revision:input.expectedRevision})}));},
  async listSalesTrackingOnlineOrderProviders(actorUserId,branchId){
   return salesTrackingOnlineOrderProviders.parse(await rpc("list_sales_tracking_online_order_providers",{actor_user_id:actorUserId,target_branch_id:branchId}));
  },
  async createSalesTrackingOnlineOrderProvider(input){
   return salesTrackingOnlineOrderProviderMutation.parse(await rpc("create_sales_tracking_online_order_provider",{actor_user_id:input.actorUserId,target_branch_id:input.branchId,provider_name:input.name}));
  },
  async saveSalesTrackingDraft(input){
   return safeSalesTrackingCurrent(await rpc("save_sales_tracking_draft",salesTrackingDraftRpcArgs(input.actorUserId,input.branchId,input.expectedRevision,input.entryPeriod,input.payload,input.businessDate)));
  },
	  async submitSalesTracking(input){
	   return safeSalesTrackingCurrent(await rpc("submit_sales_tracking",salesTrackingSubmitRpcArgs(input.actorUserId,input.branchId,input.expectedRevision,input.idempotencyKey,input.businessDate)));
	  },
	  async uploadSalesTrackingPhoto(input){
	   const mime=salesTrackingPhotoMime(input.bytes,input.mimeType),filename=salesTrackingPhotoFilename(input.originalFilename);
	   const ensuredRows=z.array(ensuredSalesTrackingReport).length(1).parse(await rpc("ensure_sales_tracking_draft_report",{actor_user_id:input.actorUserId,target_branch_id:input.branchId,target_business_date:input.businessDate}));
	   const ensured=ensuredRows[0];
	   if(input.reportId&&input.reportId!==ensured.report_id)throw new ChecklistConflictError("PT409");
	   if(Number(ensured.revision)!==input.expectedRevision)throw new ChecklistConflictError("PT409");
	   const attachmentId=randomUUID(),path=`${ensured.organization_id}/${ensured.branch_id}/sales-tracking/${ensured.report_id}/${attachmentId}.${mime.extension}`;
	   const uploaded=await salesTrackingPhotoStorage.upload(path,input.bytes,{contentType:mime.mimeType,upsert:false});
	   if(uploaded.error)throw new Error("Checklist persistence unavailable.");
	   let mutation:z.infer<typeof salesTrackingAttachmentMutation>;
	   try{mutation=salesTrackingAttachmentMutation.parse(await rpc("finalize_sales_tracking_attachment",{actor_user_id:input.actorUserId,target_branch_id:input.branchId,target_report_id:ensured.report_id,expected_revision:input.expectedRevision,attachment_id:attachmentId,attachment_metadata:{storage_path:path,original_filename:filename,mime_type:mime.mimeType,size_bytes:input.bytes.length}}));}
	   catch(error){await salesTrackingPhotoStorage.remove([path]);throw error;}
	   if(mutation.old_storage_path)await salesTrackingPhotoStorage.remove([mutation.old_storage_path]);
	   return{report_id:ensured.report_id,revision:Number(ensured.revision),attachment:await safeSalesTrackingAttachment(mutation.attachment)};
	  },
	  async prepareSalesTrackingPhotoUpload(input){
	   const filename=salesTrackingPhotoFilename(input.originalFilename);
	   if(!["image/jpeg","image/png","image/webp"].includes(input.mimeType)||input.sizeBytes<=0||input.sizeBytes>MAX_SALES_TRACKING_PHOTO_BYTES)throw new ChecklistInputError();
	   const attachmentId=randomUUID();
	   const prepared=preparedSalesTrackingAttachment.parse(await rpc("prepare_sales_tracking_attachment_upload",{actor_user_id:input.actorUserId,target_branch_id:input.branchId,target_business_date:input.businessDate,target_report_id:input.reportId??null,expected_revision:input.expectedRevision,attachment_id:attachmentId,attachment_mime_type:input.mimeType,replacement_attachment_id:input.replacementAttachmentId??null}));
	   const extension=input.mimeType==="image/jpeg"?"jpg":input.mimeType==="image/png"?"png":"webp";
	   const path=`${prepared.organization_id}/${prepared.branch_id}/sales-tracking/${prepared.report_id}/${attachmentId}.${extension}`;
	   const signed=await salesTrackingPhotoStorage.createSignedUploadUrl(path,{upsert:false});
	   if(signed.error||!signed.data?.signedUrl)throw new Error("Checklist persistence unavailable.");
	   return{report_id:prepared.report_id,revision:Number(prepared.revision),attachment_id:attachmentId,signed_upload_url:signed.data.signedUrl,original_filename:filename};
	  },
		  async finalizeSalesTrackingPhotoUpload(input){
	   const filename=salesTrackingPhotoFilename(input.originalFilename);
	   if(!["image/jpeg","image/png","image/webp"].includes(input.mimeType)||input.sizeBytes<=0||input.sizeBytes>MAX_SALES_TRACKING_PHOTO_BYTES)throw new ChecklistInputError();
	   const prepared=preparedSalesTrackingAttachment.parse(await rpc("prepare_sales_tracking_attachment_upload",{actor_user_id:input.actorUserId,target_branch_id:input.branchId,target_business_date:input.businessDate,target_report_id:input.reportId,expected_revision:input.expectedRevision,attachment_id:input.attachmentId,attachment_mime_type:input.mimeType,replacement_attachment_id:input.replacementAttachmentId??null}));
	   const extension=input.mimeType==="image/jpeg"?"jpg":input.mimeType==="image/png"?"png":"webp",path=`${prepared.organization_id}/${prepared.branch_id}/sales-tracking/${prepared.report_id}/${input.attachmentId}.${extension}`;
		   let mutation:z.infer<typeof salesTrackingAttachmentsMutation>;
		   try{
		    const downloaded=await salesTrackingPhotoStorage.download(path);
		    if(downloaded.error||!downloaded.data)throw new ChecklistInputError();
		    const bytes=Buffer.from(await downloaded.data.arrayBuffer());
		    salesTrackingPhotoMime(bytes,input.mimeType);
		    if(bytes.length!==input.sizeBytes)throw new ChecklistInputError();
		    mutation=salesTrackingAttachmentsMutation.parse(await rpc("finalize_sales_tracking_attachment_v2",{actor_user_id:input.actorUserId,target_branch_id:input.branchId,target_report_id:prepared.report_id,expected_revision:input.expectedRevision,attachment_id:input.attachmentId,attachment_metadata:{storage_path:path,original_filename:filename,mime_type:input.mimeType,size_bytes:bytes.length},replacement_attachment_id:input.replacementAttachmentId??null}));
		   }catch(error){try{await salesTrackingPhotoStorage.remove([path]);}catch{}throw error;}
		   if(mutation.old_storage_path)try{await salesTrackingPhotoStorage.remove([mutation.old_storage_path]);}catch{}
		   return{report_id:prepared.report_id,revision:Number(prepared.revision),attachments:await safeSalesTrackingAttachments(mutation.attachments)};
		  },
	  async removeSalesTrackingPhoto(input){
	   const mutation=salesTrackingAttachmentsMutation.parse(await rpc("remove_sales_tracking_attachment_v2",{actor_user_id:input.actorUserId,target_branch_id:input.branchId,target_report_id:input.reportId,target_attachment_id:input.attachmentId,expected_revision:input.expectedRevision}));
	   if(mutation.old_storage_path)await salesTrackingPhotoStorage.remove([mutation.old_storage_path]);
	   return{attachments:await safeSalesTrackingAttachments(mutation.attachments)};
	  },
	  async getSalesTrackingUnsubmittedDates(actorUserId,branchId,lookbackDays=30){
	   return z.object({
	    applicable:z.boolean(),
	    current_business_date:z.iso.date(),
	    today_submitted:z.boolean(),
	    lookback_days:z.number().int().positive(),
	    missing_dates:z.array(z.object({business_date:z.iso.date(),has_draft:z.boolean()}).strict()),
	    missing_photo_dates:z.array(z.object({business_date:z.iso.date(),report_id:z.uuid(),state:z.enum(["submitted","draft"]),photo_count:z.number().int().nonnegative()}).strict()).default([]),
	   }).strict().parse(await rpc("list_branch_unsubmitted_sales_tracking_dates",{
	    actor_user_id:actorUserId,
	    target_branch_id:branchId,
	    lookback_days:lookbackDays,
	   }));
	  },
	  getFinancialClosingCurrentState:(actorUserId,branchId)=>rpc("get_financial_closing_current_state",{actor_user_id:actorUserId,target_branch_id:branchId}),
	  saveFinancialClosingDraft:(input)=>rpc("save_financial_closing_draft",{actor_user_id:input.actorUserId,target_branch_id:input.branchId,expected_revision:input.expectedRevision,report_items:input.items}),
	  submitFinancialClosing:(input)=>rpc("submit_financial_closing",{actor_user_id:input.actorUserId,target_branch_id:input.branchId,expected_revision:input.expectedRevision,report_items:input.items}),
	  listSupervisorNotifications:(actorUserId)=>rpc("evaluate_supervisor_notifications",{actor_user_id:actorUserId}),
	  markSupervisorNotificationRead:(actorUserId,notificationId)=>rpc("mark_supervisor_notification_read",{actor_user_id:actorUserId,target_notification_id:notificationId}),
  async getInventoryItemsCurrentState(actorUserId,branchId,inventoryMonth){
   const args=inventoryMonth?{actor_user_id:actorUserId,target_branch_id:branchId,target_inventory_month:inventoryMonth}:{actor_user_id:actorUserId,target_branch_id:branchId};
   return inventoryItemsCurrent.parse(await rpc("get_inventory_items_current_state",args));
  },
  async updateInventoryBeefProductionFieldLabels(input){
   return z.object({beef_production_labels:z.object({russian_label:z.string().nullable(),australian_label:z.string().nullable(),hunch_sauce_label:z.string().nullable()}).strict()}).strict().parse(await rpc("update_inventory_beef_production_field_labels",{actor_user_id:input.actorUserId,target_branch_id:input.branchId,russian_label:input.labels.russian_label,australian_label:input.labels.australian_label,hunch_sauce_label:input.labels.hunch_sauce_label}));
  },
  async createInventoryBeefProductionRow(input){
   return inventoryItemsCurrent.parse(await rpc("create_inventory_beef_production_row",{actor_user_id:input.actorUserId,target_branch_id:input.branchId,production_date:input.productionDate,row_values:input.rowValues}));
  },
  async updateInventoryBeefProductionRow(input){
   return inventoryItemsCurrent.parse(await rpc("update_inventory_beef_production_row",{actor_user_id:input.actorUserId,target_branch_id:input.branchId,target_row_id:input.rowId,expected_updated_at:input.expectedUpdatedAt,row_values:input.rowValues}));
  },
  async saveInventoryItemsDraft(input){
   return inventoryItemsCurrent.parse(await rpc("save_inventory_items_draft",inventoryItemsDraftRpcArgs(input.actorUserId,input.branchId,input.payload)));
  },
  async submitInventoryItems(input){
   return inventoryItemsCurrent.parse(await rpc("submit_inventory_items",inventoryItemsSubmitRpcArgs(input.actorUserId,input.branchId,input.idempotencyKey,input.payload)));
  },
  async deleteInventoryItemUsageItem(input){
   return inventoryItemsCurrent.parse(await rpc("delete_inventory_item_usage_item",{actor_user_id:input.actorUserId,target_branch_id:input.branchId,target_item_usage_id:input.itemUsageId,expected_usage:input.expectedUsage}));
  },
  async updateInventoryItemUsageEntry(input){
   return inventoryItemsCurrent.parse(await rpc("update_inventory_item_usage_entry",{actor_user_id:input.actorUserId,target_branch_id:input.branchId,target_item_usage_id:input.itemUsageId,expected_report_updated_at:input.expectedReportUpdatedAt,expected_usage:input.expectedUsage,new_usage:input.newUsage,idempotency_key:input.idempotencyKey}));
  },
  listBranchCatalog:(actorUserId,branchId)=>rpc("list_branch_catalog",{actor_user_id:actorUserId,target_branch_id:branchId}),
  createBranchCatalogProduct:(input)=>rpc("create_branch_catalog_product",{actor_user_id:input.actorUserId,target_branch_id:input.branchId,payload:{name:input.payload.name,inventory_behavior:input.payload.inventoryBehavior,unit:input.payload.unit??null,recipe_rows:input.payload.recipeRows??[]}}),
  archiveBranchCatalogProduct:(input)=>catalogRpc("archive_branch_catalog_product",{actor_user_id:input.actorUserId,target_branch_id:input.branchId,target_product_id:input.productId,expected_updated_at:input.expectedUpdatedAt}),
  createBranchCatalogInventoryItem:(input)=>rpc("create_branch_catalog_inventory_item",{actor_user_id:input.actorUserId,target_branch_id:input.branchId,payload:input.payload}),
  updateBranchCatalogInventoryItem:(input)=>rpc("update_branch_catalog_inventory_item",{actor_user_id:input.actorUserId,target_branch_id:input.branchId,target_inventory_item_id:input.inventoryItemId,payload:input.payload}),
  mergeBranchCatalogInventoryItem:(input)=>rpc("merge_branch_catalog_inventory_item",{actor_user_id:input.actorUserId,target_branch_id:input.branchId,duplicate_inventory_item_id:input.duplicateInventoryItemId,target_inventory_item_id:input.targetInventoryItemId}),
  archiveBranchCatalogInventoryItem:(input)=>catalogRpc("archive_branch_catalog_inventory_item",{actor_user_id:input.actorUserId,target_branch_id:input.branchId,target_inventory_item_id:input.inventoryItemId}),
  reorderBranchCatalogProducts:(input)=>catalogRpc("reorder_branch_catalog_products",{actor_user_id:input.actorUserId,target_branch_id:input.branchId,ordered_product_ids:input.productIds}),
  saveBranchProductUsageMappings:async(input)=>{
   let result;
   try{
    result=await client.rpc("save_branch_product_usage_mappings",{actor_user_id:input.actorUserId,target_branch_id:input.branchId,target_product_id:input.productId,recipe_rows:input.recipeRows});
   }catch(networkError){
    logCatalogRecipeSaveError({
     requestId:input.requestId??null,
     branchId:input.branchId,
     productId:input.productId,
     rpc:"save_branch_product_usage_mappings",
     postgresCode:null,
     postgrestCode:null,
     safeMessage:sanitizeSafeDiagnosticMessage(networkError instanceof Error?networkError.message:String(networkError)),
     detailsPresent:false,
    });
    throw new Error("Checklist persistence unavailable.");
   }
   if(result.error){
    const code=result.error.code;
    const isKnownClientError=code==="23505"||code==="23514"||code==="40001"||code==="PT409"||code==="55000"||code==="22023"||code==="42501"||code==="P0002";
    if(!isKnownClientError){
     const {postgresCode,postgrestCode}=extractPostgresAndPostgrestCodes(code);
     logCatalogRecipeSaveError({
      requestId:input.requestId??null,
      branchId:input.branchId,
      productId:input.productId,
      rpc:"save_branch_product_usage_mappings",
      postgresCode,
      postgrestCode,
      safeMessage:sanitizeSafeDiagnosticMessage(result.error.message),
      detailsPresent:Boolean(result.error.details&&typeof result.error.details==="string"&&result.error.details.trim().length>0),
     });
    }
    classifyChecklistRpcError(code);
   }
   return result.data;
  },
  getBranchProductSales:(actorUserId,branchId,businessDate)=>productSalesRpc("get_branch_product_sales",{actor_user_id:actorUserId,target_branch_id:branchId,target_business_date:businessDate}),
  saveBranchProductSales:(input)=>productSalesRpc("save_branch_product_sales",{actor_user_id:input.actorUserId,target_branch_id:input.branchId,target_business_date:input.businessDate,expected_revision:input.expectedRevision,sales:input.sales}),
  deleteBranchProductSale:(input)=>productSalesRpc("delete_branch_product_sale",{actor_user_id:input.actorUserId,target_branch_id:input.branchId,target_business_date:input.businessDate,target_product_sale_id:input.productSaleId,expected_revision:input.expectedRevision}),
  getBranchDailyWaste:(actorUserId,branchId,startDate,endDate)=>dailyWasteRpc("get_branch_daily_waste",{actor_user_id:actorUserId,target_branch_id:branchId,start_date:startDate,end_date:endDate}),
  saveBranchDailyWaste:(input)=>dailyWasteRpc("save_branch_daily_waste",{actor_user_id:input.actorUserId,target_branch_id:input.branchId,target_business_date:input.businessDate,expected_revision:input.expectedRevision,waste:input.waste}),
  async getBranchDailyInventory(input:GetBranchDailyInventoryInput){
   if(input.businessDate&&(input.startDate||input.endDate))throw new ChecklistInputError();
   if(input.businessDate){
    return dailyInventoryRpc("get_branch_daily_inventory",{actor_user_id:input.actorUserId,target_branch_id:input.branchId,target_business_date:input.businessDate});
   }
   if(input.startDate&&input.endDate){
    return dailyInventoryRpc("get_branch_daily_inventory",{actor_user_id:input.actorUserId,target_branch_id:input.branchId,start_date:input.startDate,end_date:input.endDate});
   }
   throw new ChecklistInputError();
  },
  saveBranchDailyInventory:(input:SaveBranchDailyInventoryInput)=>dailyInventoryRpc("save_branch_daily_inventory",{actor_user_id:input.actorUserId,target_branch_id:input.branchId,target_business_date:input.businessDate,expected_revision:input.expectedRevision,entries:input.entries}),
	  async listManagedSalesTrackingReports(input){
   const reports=managedSalesTrackingReports.parse(await rpc("list_managed_sales_tracking_reports",{actor_user_id:input.actorUserId,target_organization_id:input.organizationId,from_date:input.dateFrom??null,to_date:input.dateTo??null}));
   const allowedIds=input.branchIds?new Set(input.branchIds):null;
   if(!input.branchId&&!allowedIds)return reports;
   const matches=(branchId:string)=>(!input.branchId||branchId===input.branchId)&&(!allowedIds||allowedIds.has(branchId));
   return {
    sales_rows:reports.sales_rows.filter((row)=>matches(row.branch_id)),
    cash_rows:reports.cash_rows.filter((row)=>matches(row.branch_id)),
   };
	  },
	  async setManagedSalesTrackingReviewStatus(input){
	   return z.object({report_id:z.uuid(),review_status:z.literal("needs_review"),review_revision:z.number().int().nonnegative(),reviewed_at:z.string(),reviewed_by_user_id:z.uuid(),reviewed_by:z.string().nullable()}).strict().parse(await rpc("set_managed_sales_tracking_review_status",{actor_user_id:input.actorUserId,target_organization_id:input.organizationId,target_report_id:input.reportId,expected_review_revision:input.expectedReviewRevision,target_review_status:input.reviewStatus}));
	  },
	  async getManagedSalesTrackingAttachments(input){
	   const detail=z.object({report_id:z.uuid(),attachments:z.array(salesTrackingAttachmentInternal).max(3)}).strict().parse(await rpc("get_managed_sales_tracking_attachments",{actor_user_id:input.actorUserId,target_organization_id:input.organizationId,target_report_id:input.reportId}));
	   return{report_id:detail.report_id,attachments:await safeSalesTrackingAttachments(detail.attachments)};
	  },
  async getManagedSalesTrackingMonthlySummary(input){
   if(input.branchIds){
    return managementSalesTrackingMonthlySummarySchema.parse(await rpc("get_managed_sales_tracking_monthly_summary_v2",{
     actor_user_id:input.actorUserId,
     target_organization_id:input.organizationId,
     target_month:`${input.month}-01`,
     branch_filter:input.branchId??null,
     branch_ids_filter:input.branchIds,
    }));
   }
   return managementSalesTrackingMonthlySummarySchema.parse(await rpc("get_managed_sales_tracking_monthly_summary",{
    actor_user_id:input.actorUserId,
    target_organization_id:input.organizationId,
    target_month:`${input.month}-01`,
    branch_filter:input.branchId??null,
   }));
  },
  async getManagedSalesTrackingPeriodSummary(input){
   if(input.branchIds){
    return managementSalesTrackingPeriodSummarySchema.parse(await rpc("get_managed_sales_tracking_period_summary_v2",{
     actor_user_id:input.actorUserId,
     target_organization_id:input.organizationId,
     from_date:input.dateFrom,
     to_date:input.dateTo,
     branch_filter:input.branchId??null,
     branch_ids_filter:input.branchIds,
    }));
   }
   return managementSalesTrackingPeriodSummarySchema.parse(await rpc("get_managed_sales_tracking_period_summary",{
    actor_user_id:input.actorUserId,
    target_organization_id:input.organizationId,
    from_date:input.dateFrom,
    to_date:input.dateTo,
    branch_filter:input.branchId??null,
   }));
  },
  async listManagedSalesTrackingPeriodEvidence(input){
   const cursor=input.cursor;
   const raw=salesTrackingPeriodEvidenceRpc.parse(input.branchIds
    ? await rpc("list_managed_sales_tracking_period_evidence_v2",{
     actor_user_id:input.actorUserId,
     target_organization_id:input.organizationId,
     from_date:input.dateFrom,
     to_date:input.dateTo,
     branch_filter:input.branchId??null,
     branch_ids_filter:input.branchIds,
     requested_limit:input.pageSize+1,
     cursor_business_date:cursor?.business_date??null,
     cursor_branch_id:cursor?.item_branch_id??null,
     cursor_report_id:cursor?.report_id??null,
     cursor_display_order:cursor?.display_order??null,
     cursor_attachment_id:cursor?.attachment_id??null,
     cursor_authority_revision:cursor?.authority_revision??null,
    })
    : await rpc("list_managed_sales_tracking_period_evidence",{
     actor_user_id:input.actorUserId,
     target_organization_id:input.organizationId,
     from_date:input.dateFrom,
     to_date:input.dateTo,
     branch_filter:input.branchId??null,
     requested_limit:input.pageSize+1,
     cursor_business_date:cursor?.business_date??null,
     cursor_branch_id:cursor?.item_branch_id??null,
     cursor_report_id:cursor?.report_id??null,
     cursor_display_order:cursor?.display_order??null,
     cursor_attachment_id:cursor?.attachment_id??null,
     cursor_authority_revision:cursor?.authority_revision??null,
    }));
   if(cursor&&cursor.authority_revision!==raw.authority_revision){
    throw new ChecklistConflictError("40001");
   }
   const hasMore=raw.items.length>input.pageSize;
   const metadata=raw.items.slice(0,input.pageSize);
   const expiresAt=new Date(Date.now()+SALES_TRACKING_PHOTO_URL_SECONDS*1000).toISOString();
   const photos=await mapWithBoundedConcurrency(metadata,6,async(item)=>{
    const signed=await signManagedPeriodEvidence(item.storage_path);
    const{storage_path:ignoredStoragePath,branch_id:ignoredBranchId,branch_name:ignoredBranchName,branch_name_ar:ignoredBranchNameAr,branch_code:ignoredBranchCode,...photo}=item;
    void ignoredStoragePath;void ignoredBranchId;void ignoredBranchName;void ignoredBranchNameAr;void ignoredBranchCode;
    return{...photo,...signed,signed_url_expires_at:signed.availability==="available"?expiresAt:null};
   });
   const groups:Array<{business_date:string;branches:Array<{branch:{id:string;name:string;name_ar:string|null;code:string};photos:typeof photos}>}>=[];
   for(let index=0;index<metadata.length;index++){
    const item=metadata[index]!,photo=photos[index]!;
    let dateGroup=groups.at(-1);
    if(!dateGroup||dateGroup.business_date!==item.business_date){dateGroup={business_date:item.business_date,branches:[]};groups.push(dateGroup);}
    let branchGroup=dateGroup.branches.at(-1);
    if(!branchGroup||branchGroup.branch.id!==item.branch_id){branchGroup={branch:{id:item.branch_id,name:item.branch_name,name_ar:item.branch_name_ar,code:item.branch_code},photos:[]};dateGroup.branches.push(branchGroup);}
    branchGroup.photos.push(photo);
   }
   const last=metadata.at(-1);
   const missingObjectCount=photos.filter((photo)=>photo.availability==="missing_object").length;
   const signingUnavailableCount=photos.filter((photo)=>photo.availability==="signing_unavailable").length;
   if(metadata.length>0){
    const finalAuthorization=await authorizeManagedPeriodEvidence({...input,attachmentIds:metadata.map((item)=>item.attachment_id)});
    const authorizedIds=new Set(finalAuthorization.items.map((item)=>item.attachment_id));
    if(metadata.some((item)=>!authorizedIds.has(item.attachment_id)))throw new ChecklistConflictError("40001");
   }
   return managementSalesTrackingEvidencePageSchema.parse({
    generated_at:new Date().toISOString(),
    state:metadata.length===0?"empty":missingObjectCount+signingUnavailableCount>0?"partial":"complete",
    empty_reason:metadata.length===0?"no_authoritative_photos":null,
    scope:{organization_id:input.organizationId,branch_id:input.branchId??null,date_from:input.dateFrom,date_to:input.dateTo},
    groups,
    page:{page_size:input.pageSize,returned_items:metadata.length,has_more:hasMore,next_cursor:hasMore&&last?encodeSalesTrackingPeriodCursor({v:1,organization_id:input.organizationId,branch_id:input.branchId??null,date_from:input.dateFrom,date_to:input.dateTo,authority_revision:raw.authority_revision,business_date:last.business_date,item_branch_id:last.branch_id,report_id:last.report_id,display_order:last.display_order,attachment_id:last.attachment_id}):null},
    issues:{missing_object_count:missingObjectCount,signing_unavailable_count:signingUnavailableCount},
   });
  },
  async renewManagedSalesTrackingPeriodEvidence(input){
   const authorized=await authorizeManagedPeriodEvidence(input);
   const byId=new Map(authorized.items.map((item)=>[item.attachment_id,item.storage_path]));
   const expiresAt=new Date(Date.now()+SALES_TRACKING_PHOTO_URL_SECONDS*1000).toISOString();
   const results=await mapWithBoundedConcurrency(input.attachmentIds,6,async(attachmentId)=>{
    const storagePath=byId.get(attachmentId);
    if(!storagePath)return{attachment_id:attachmentId,availability:"not_available" as const,signed_url:null};
    const signed=await signManagedPeriodEvidence(storagePath);
    return{
      attachment_id:attachmentId,
      availability:signed.availability,
      signed_url:signed.availability==="available"?signed.signed_url:null,
    };
   });
   const finalAuthorization=await authorizeManagedPeriodEvidence(input);
   const finalAuthorizedIds=new Set(finalAuthorization.items.map((item)=>item.attachment_id));
   return managementSalesTrackingEvidenceRenewalSchema.parse({
     generated_at:new Date().toISOString(),
     signed_url_expires_at:expiresAt,
     results:results.map((result)=>finalAuthorizedIds.has(result.attachment_id)?result:{attachment_id:result.attachment_id,availability:"not_available" as const,signed_url:null}),
   });
  },
  async listManagedSalesTrackingPeriodEvidenceExportMetadata(input){
   const maxPhotos=input.maxPhotos??SALES_TRACKING_PHOTO_EXPORT_MAX_PHOTOS;
   const maxBytes=input.maxBytes??SALES_TRACKING_PHOTO_EXPORT_MAX_BYTES;
   const pageSize=50;
   const allItems:SalesTrackingExportAttachmentMetadata[]=[];
   let authorityRevision:string|null=null;
   let totalBytes=0;
   let cursor:{business_date:string;branch_id:string;report_id:string;display_order:number;attachment_id:string;authority_revision:string}|null=null;

   for(;;){
    const raw=salesTrackingPeriodEvidenceRpc.parse(input.branchIds
     ? await rpc("list_managed_sales_tracking_period_evidence_v2",{
      actor_user_id:input.actorUserId,
      target_organization_id:input.organizationId,
      from_date:input.dateFrom,
      to_date:input.dateTo,
      branch_filter:input.branchId??null,
      branch_ids_filter:input.branchIds,
      requested_limit:pageSize+1,
      cursor_business_date:cursor?.business_date??null,
      cursor_branch_id:cursor?.branch_id??null,
      cursor_report_id:cursor?.report_id??null,
      cursor_display_order:cursor?.display_order??null,
      cursor_attachment_id:cursor?.attachment_id??null,
      cursor_authority_revision:cursor?.authority_revision??null,
     })
     : await rpc("list_managed_sales_tracking_period_evidence",{
      actor_user_id:input.actorUserId,
      target_organization_id:input.organizationId,
      from_date:input.dateFrom,
      to_date:input.dateTo,
      branch_filter:input.branchId??null,
      requested_limit:pageSize+1,
      cursor_business_date:cursor?.business_date??null,
      cursor_branch_id:cursor?.branch_id??null,
      cursor_report_id:cursor?.report_id??null,
      cursor_display_order:cursor?.display_order??null,
      cursor_attachment_id:cursor?.attachment_id??null,
      cursor_authority_revision:cursor?.authority_revision??null,
     }));

    if(authorityRevision===null){
     authorityRevision=raw.authority_revision;
    }else if(authorityRevision!==raw.authority_revision){
     throw new ChecklistConflictError("40001");
    }

    const hasMore=raw.items.length>pageSize;
    const pageItems=raw.items.slice(0,pageSize);
    for(const item of pageItems){
     allItems.push(item);
     totalBytes+=item.size_bytes;
     if(allItems.length>maxPhotos){
      throw new SalesTrackingPhotoExportLimitError("too_many_photos",`Export exceeds maximum of ${maxPhotos} photos.`);
     }
     if(totalBytes>maxBytes){
      throw new SalesTrackingPhotoExportLimitError("too_many_bytes",`Export exceeds maximum total size of ${Math.floor(maxBytes/(1024*1024))} MiB.`);
     }
    }

    if(!hasMore||pageItems.length===0){
     break;
    }

    const last=pageItems.at(-1)!;
    cursor={
     business_date:last.business_date,
     branch_id:last.branch_id,
     report_id:last.report_id,
     display_order:last.display_order,
     attachment_id:last.attachment_id,
     authority_revision:authorityRevision,
    };
   }

   return{
    authority_revision:authorityRevision??"",
    items:allItems,
    total_bytes:totalBytes,
   };
  },
  async downloadSalesTrackingEvidenceObject(storagePath,signal,maxBytes){
   const byteCap=Math.min(maxBytes??SALES_TRACKING_PHOTO_EXPORT_MAX_SINGLE_FILE_BYTES,SALES_TRACKING_PHOTO_EXPORT_MAX_SINGLE_FILE_BYTES);
   try{
    const encodedPath=storagePath.split("/").map((segment)=>encodeURIComponent(segment)).join("/");
    const objectUrl=`${url.replace(/\/+$/,"")}/storage/v1/object/${SALES_TRACKING_EVIDENCE_BUCKET}/${encodedPath}`;
    const response=await runWithStorageSignal(signal,()=>customStorageFetch(objectUrl,{
     method:"GET",
     headers:{
      Authorization:`Bearer ${secretKey}`,
      apikey:secretKey,
     },
     signal,
    }));
    if(!response.ok){
     if(response.body){try{await response.body.cancel();}catch{}}
     if(response.status===404||response.status===400){
      return{ok:false,reason:"missing_object"};
     }
     return{ok:false,reason:"storage_error"};
    }
    const contentLengthHeader=response.headers.get("content-length");
    if(contentLengthHeader){
     const declaredLength=Number(contentLengthHeader);
     if(Number.isFinite(declaredLength)&&declaredLength>byteCap){
      if(response.body){try{await response.body.cancel();}catch{}}
      return{ok:false,reason:"too_large"};
     }
    }
    if(!response.body){
     return{ok:false,reason:"storage_error"};
    }
    const reader=response.body.getReader();
    const chunks:Uint8Array[]=[];
    let received=0;
    try{
     for(;;){
      if(signal?.aborted){
       await reader.cancel().catch(()=>undefined);
       return{ok:false,reason:"timeout"};
      }
      const{done,value}=await reader.read();
      if(done)break;
      if(!value||value.byteLength===0)continue;
      received+=value.byteLength;
      if(received>byteCap){
       await reader.cancel().catch(()=>undefined);
       return{ok:false,reason:"too_large"};
      }
      chunks.push(value);
     }
    }finally{
     try{reader.releaseLock();}catch{}
    }
    const out=new Uint8Array(received);
    let offset=0;
    for(const chunk of chunks){
     out.set(chunk,offset);
     offset+=chunk.byteLength;
    }
    return{ok:true,bytes:out};
   }catch(error){
    const message=error instanceof Error?error.message.toLowerCase():"";
    if(signal?.aborted||message.includes("timeout")||message.includes("deadline")||message.includes("abort")){
     return{ok:false,reason:"timeout"};
    }
    return{ok:false,reason:"storage_error"};
   }
  },
  async listManagedInventoryItemsReports(input){
   return managedInventoryItemsReports.parse(await rpc("list_managed_inventory_items_reports",{actor_user_id:input.actorUserId,target_organization_id:input.organizationId,target_inventory_month:input.inventoryMonth,optional_branch_id:input.branchId??null}));
  },
  listManagedDailyInventoryReconciliation:(input)=>dailyInventoryRpc("list_managed_daily_inventory_reconciliation",{
    actor_user_id:input.actorUserId,
    target_organization_id:input.organizationId,
    from_date:input.fromDate,
    to_date:input.toDate,
    target_branch_id:input.branchId??null,
    target_inventory_item_id:input.inventoryItemId??null,
    requested_page:input.page??1,
    requested_page_size:input.pageSize??50,
  }),
  listManagedDailyInventoryBranchOverview:(input)=>dailyInventoryRpc("list_managed_daily_inventory_branch_overview",{
    actor_user_id:input.actorUserId,
    target_organization_id:input.organizationId,
    target_business_date:input.businessDate,
    target_branch_id:input.branchId??null,
    attention_filter:input.attentionFilter??null,
  }),
  listManagedProductSalesUsage:(input)=>productSalesRpc("list_managed_product_sales_usage",{
    actor_user_id:input.actorUserId,
    target_organization_id:input.organizationId,
    from_date:input.fromDate,
    to_date:input.toDate,
    target_branch_id:input.branchId??null,
    target_inventory_item_id:input.inventoryItemId??null,
    requested_page:input.page??1,
    requested_page_size:input.pageSize??50,
  }),
  listManagedDailyWaste:(input)=>dailyWasteRpc("list_managed_daily_waste",{
    actor_user_id:input.actorUserId,
    target_organization_id:input.organizationId,
    from_date:input.fromDate,
    to_date:input.toDate,
    target_branch_id:input.branchId??null,
    target_inventory_item_id:input.inventoryItemId??null,
    requested_page:input.page??1,
    requested_page_size:input.pageSize??50,
  }),
  listSupervisor:(input)=>rpc("list_phase2_branch_reports",{actor_user_id:input.actorUserId,target_branch_id:input.branchId,requested_page:input.page,requested_page_size:input.pageSize,target_checklist_type:input.type??null}),
  listOilTrackingSupervisor:(input)=>rpc("list_phase2_branch_reports",{actor_user_id:input.actorUserId,target_branch_id:input.branchId,requested_page:input.page,requested_page_size:input.pageSize,target_checklist_type:"oil_tracking"}),
  listColdStorageSupervisor:(input)=>rpc("list_phase2_branch_reports",{actor_user_id:input.actorUserId,target_branch_id:input.branchId,requested_page:input.page,requested_page_size:input.pageSize,target_checklist_type:"cold_storage"}),
  getReport:(actorUserId,reportId,managerMode)=>managerMode?rpc("get_phase4a_report_detail",{actor_user_id:actorUserId,target_report_id:reportId,manager_mode:true}):rpc("get_phase2_branch_report_detail",{actor_user_id:actorUserId,target_report_id:reportId}),
  getOilTrackingReport:(actorUserId,reportId)=>rpc("get_oil_tracking_report_detail",{actor_user_id:actorUserId,target_report_id:reportId}),
  getColdStorageReport:(actorUserId,reportId)=>rpc("get_cold_storage_report_detail",{actor_user_id:actorUserId,target_report_id:reportId}),
  listManagedReports:(input)=>rpc("list_phase4a_managed_reports",input),
  listManagedOilTrackingReports:(input)=>rpc("list_oil_tracking_managed_reports",input),
	  listManagedColdStorageReports:(input)=>rpc("list_cold_storage_managed_reports",input),
	  listManagedDailyAuditReports:(input)=>rpc("list_managed_daily_audit_reports",input),
	  listManagedFinancialClosingReports:(input)=>rpc("list_managed_financial_closing_reports",input),
	  getManagedOilTrackingReport:(actorUserId,organizationId,reportId)=>rpc("get_oil_tracking_managed_report_detail",{actor_user_id:actorUserId,target_organization_id:organizationId,target_report_id:reportId}),
	  getManagedColdStorageReport:(actorUserId,organizationId,reportId)=>rpc("get_cold_storage_managed_report_detail",{actor_user_id:actorUserId,target_organization_id:organizationId,target_report_id:reportId}),
	  getManagedDailyAuditReport:(actorUserId,organizationId,reportId)=>rpc("get_managed_daily_audit_report_detail",{actor_user_id:actorUserId,target_organization_id:organizationId,target_submission_id:reportId}),
	  getManagedFinancialClosingReport:(actorUserId,organizationId,reportId)=>rpc("get_managed_financial_closing_report_detail",{actor_user_id:actorUserId,target_organization_id:organizationId,target_report_id:reportId}),
  listManagedIssues:(input)=>rpc("list_phase4a_managed_issues",input),
  listManagedOilTrackingIssues:(input)=>rpc("list_oil_tracking_managed_issues",input),
  listManagedColdStorageIssues:(input)=>rpc("list_cold_storage_managed_issues",input),
  listManagedSalesTrackingIssues:(input)=>rpc("list_sales_tracking_managed_issues",input),
  getManagedIssue:(actorUserId,organizationId,issueId)=>rpc("get_phase4a_managed_issue",{actor_user_id:actorUserId,target_organization_id:organizationId,target_issue_id:issueId}),
  getManagedOilTrackingIssue:(actorUserId,organizationId,issueId)=>rpc("get_oil_tracking_managed_issue",{actor_user_id:actorUserId,target_organization_id:organizationId,target_issue_id:issueId}),
  getManagedColdStorageIssue:(actorUserId,organizationId,issueId)=>rpc("get_cold_storage_managed_issue",{actor_user_id:actorUserId,target_organization_id:organizationId,target_issue_id:issueId}),
  getManagedSalesTrackingIssue:(actorUserId,organizationId,issueId)=>rpc("get_sales_tracking_managed_issue",{actor_user_id:actorUserId,target_organization_id:organizationId,target_issue_id:issueId}),
  async getDailyBusinessReport(input) {
    const rows = (await rpc("get_daily_business_report", {
      p_actor_user_id: input.actorUserId,
      p_organization_id: input.organizationId,
      p_business_date: input.businessDate,
      p_revision: input.revision ?? null,
    })) as unknown[];
    if (!Array.isArray(rows) || rows.length === 0) return null;
    return dailyBusinessReportRecordSchema.parse(rows[0]);
  },
  async claimDailyBusinessReportJobs(input) {
    return (await rpc("claim_daily_business_report_generation_jobs", {
      p_worker_id: input.workerId,
      p_limit: input.limit ?? 20,
      p_lease_seconds: input.leaseSeconds ?? 120,
    })) as any;
  },
  async finalizeDailyBusinessReportJob(input) {
    const rows = (await rpc("finalize_daily_business_report_generation_job", {
      p_job_id: input.jobId,
      p_lease_token: input.leaseToken,
      p_organization_id: input.organizationId,
      p_business_date: input.businessDate,
      p_schema_version: input.schemaVersion,
      p_source_cutoff_at: input.sourceCutoffAt,
      p_payload: input.payload,
      p_source_watermark: input.sourceWatermark,
      p_generation_reason: input.generationReason,
    })) as any[];
    return rows[0];
  },
  async releaseDailyBusinessReportJob(input) {
    const rows = (await rpc("release_daily_business_report_generation_job", {
      p_job_id: input.jobId,
      p_lease_token: input.leaseToken,
      p_result: input.result,
      p_error_code: input.errorCode,
    })) as any[];
    return rows[0];
  },
  async enqueueDailyBusinessReportJob(input) {
    const rows = (await rpc("enqueue_daily_business_report_generation_job", {
      p_organization_id: input.organizationId,
      p_business_date: input.businessDate,
      p_source_watermark: input.sourceWatermark,
    })) as any[];
    return rows[0];
  },
  async requeueDailyBusinessReportJob(input) {
    const rows = (await rpc("requeue_failed_daily_business_report_generation_job", {
      p_actor_user_id: input.actorUserId,
      p_job_id: input.jobId,
      p_expected_source_watermark: input.expectedWatermark,
      p_recovery_reason: input.recoveryReason,
    })) as any[];
    return rows[0];
  },
  async configureDailyReportModuleApplicability(input) {
    return (await rpc("configure_daily_report_module_applicability", {
      p_actor_user_id: input.actorUserId,
      p_organization_id: input.organizationId,
      p_branch_id: input.branchId,
      p_module_key: input.moduleKey,
      p_required: input.required,
      p_effective_from_business_date: input.effectiveFromBusinessDate,
    })) as boolean;
  },
  async getDailyReportAuthoritativeApplicability(input) {
    const rows = (await rpc("get_daily_report_authoritative_applicability", {
      p_actor_user_id: input.actorUserId ?? null,
      p_organization_id: input.organizationId,
      p_business_date: input.businessDate,
      p_job_id: input.jobId ?? null,
      p_lease_token: input.leaseToken ?? null,
    })) as any[];
    if (!Array.isArray(rows)) return [];
    return rows;
  },
  async getDailyReportStaffHygieneApplicability(input) {
    const rows = await rpc("get_daily_report_staff_hygiene_applicability", {
      p_actor_user_id: input.actorUserId ?? null,
      p_organization_id: input.organizationId,
      p_business_date: input.businessDate,
      p_job_id: input.jobId ?? null,
      p_lease_token: input.leaseToken ?? null,
    });
    return z.array(dailyReportStaffHygieneApplicabilityRow).parse(rows);
  },
  async getSupervisorStaffHygieneApplicability(input) {
    const rows = await rpc("get_supervisor_staff_hygiene_applicability", {
      p_actor_user_id: input.actorUserId,
      p_branch_id: input.branchId,
      p_business_date: input.businessDate ?? null,
    });
    return z.array(z.object({
      branch_id: z.uuid(), business_date: z.iso.date(), operational_team_id: z.uuid().nullable(),
      eligible_staff_count: z.coerce.number().int().nonnegative(), required: z.boolean(),
      applicability: z.enum(["required", "not_applicable"]),
    }).strict()).parse(rows);
  },
  async getManagerStaffHygieneApplicabilityRange(input) {
    const rows = await rpc("get_manager_staff_hygiene_applicability_range", {
      p_actor_user_id: input.actorUserId,
      p_organization_id: input.organizationId,
      p_date_from: input.dateFrom,
      p_date_to: input.dateTo,
    });
    return z.array(z.object({
      branch_id: z.uuid(), business_date: z.iso.date(), operational_team_id: z.uuid().nullable(),
      eligible_staff_count: z.coerce.number().int().nonnegative(), required: z.boolean(),
      applicability: z.enum(["required", "not_applicable"]),
    }).strict()).parse(rows);
  },
  async getDailyBusinessReportSalesCases(input) {
    return rpc("get_daily_business_report_sales_cases", {
      p_actor_user_id: input.actorUserId,
      p_organization_id: input.organizationId,
      p_business_date: input.businessDate,
      p_branch_ids: input.branchIds,
      p_job_id: input.jobId ?? null,
      p_lease_token: input.leaseToken ?? null,
    });
  },
 };
}
