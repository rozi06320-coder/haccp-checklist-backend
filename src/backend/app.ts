import { createHash, randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import { performance } from "node:perf_hooks";
import express, { type Express, type NextFunction, type Request, type Response } from "express";
import rateLimit, { ipKeyGenerator } from "express-rate-limit";
import helmet from "helmet";
import { z } from "zod";
import { managementOverviewSchema } from "./management-overview-contract";
import { managementOperationsSummarySchema } from "../lib/contracts/management-operations-summary";
import { managementSalesTrackingMonthlySummarySchema } from "../lib/contracts/management-sales-tracking-monthly";
import {
  managementSalesTrackingEvidencePageSchema,
  managementSalesTrackingEvidenceRenewalSchema,
  managementSalesTrackingPeriodSummarySchema,
} from "../lib/contracts/management-sales-tracking-period";
import { decodeSalesTrackingPeriodCursor } from "./sales-tracking-period-cursor";
import { annualEvaluationDetailSchema, annualEvaluationScoreSchema, annualEvaluationSubjectTypeSchema, annualEvaluationWorkspaceSchema } from "../lib/contracts/annual-evaluation";
import { monthlySupervisorEvaluationDetailSchema, monthlySupervisorEvaluationScoreInputSchema, monthlySupervisorEvaluationWorkspaceSchema } from "../lib/contracts/monthly-supervisor-evaluation";
import { requireAuthentication } from "./auth";
import { createMutationRateLimiter } from "./mutation-rate-limit";
import { AdminAccessError, AdminConflictError, AdminDuplicatePersonCodeError, AdminDuplicateStaffCodeError, AdminInputError, AdminNotFoundError, ProvisioningStageError, type DailyAuditAccessUserCredential, type ManagerPinCredential } from "./admin";
import type { BackendConfig } from "./config";
import {
  createDefaultDependencies,
  type BackendDependencies,
} from "./dependencies";
import { errorHandler, HttpError, notFoundHandler } from "./errors";
import { branchLocalDate, canonicalizeMaintenancePurchasePayload, MAX_MAINTENANCE_ISSUE_PHOTO_BYTES, MAX_MAINTENANCE_ISSUE_PHOTOS, MAX_MAINTENANCE_PURCHASE_PHOTOS, MAX_PURCHASE_INVOICE_BYTES, MAX_PURCHASE_REQUEST_PRODUCT_PHOTO_BYTES, MAX_SUPPLIER_RECEIVING_PHOTO_BYTES, OperationalAccessError, OperationalAttachmentNotFoundError, OperationalConflictError, OperationalDuplicateColdStorageEquipmentCodeError, OperationalDuplicateStaffCodeError, OperationalHygieneSubmittedError, OperationalIdempotencyConflictError, OperationalInputError, OperationalTeamAlreadyAssignedError, OperationalTeamNameConflictError, purchaseInvoiceMime, purchaseRequestProductPhotoMime, supplierReceivingPhotoMime, maintenanceIssuePhotoMime, maintenancePurchaseReceiptMime, SupervisorPromotionConflictDiagnosticError, type MaintenanceIssuesStageTiming, type MaintenanceIssuesTimingDiagnostics } from "./operational";
import { CatalogMappedIngredientError, ChecklistAccessError, ChecklistAlreadySubmittedError, ChecklistConflictError, ChecklistInputError, ChecklistNotFoundError, ManagementOverviewUnavailableError, MAX_COLD_STORAGE_PHOTO_BYTES, MAX_SALES_TRACKING_PHOTO_BYTES, runWithStorageSignal, SalesTrackingOnlineProviderBreakdownRequiredError, type ColdStorageDraftDiagnosticContext, type ColdStorageDraftDiagnosticEvent, type ColdStorageDraftEventSource, type ColdStorageSignedAttachment } from "./checklist-persistence";
import {
  buildSalesTrackingExportZipFilename,
  isSalesTrackingExportDateRangeValid,
  SALES_TRACKING_PHOTO_EXPORT_MAX_BYTES,
  SALES_TRACKING_PHOTO_EXPORT_MAX_DAYS,
  SALES_TRACKING_PHOTO_EXPORT_MAX_PHOTOS,
  SalesTrackingExportConcurrencyGuard,
  SalesTrackingPhotoExportLimitError,
  streamSalesTrackingPhotoZip,
} from "./sales-tracking-photo-export";
import { evidenceMimeSchema, EvidenceAccessError, EvidenceConflictError, EvidenceInputError, EvidenceUnavailableError, MAX_EVIDENCE_BYTES } from "./evidence";
import { CashDepositAccessError, CashDepositConflictError, CashDepositInputError, CashDepositUnavailableError, MAX_CASH_DEPOSIT_PHOTO_BYTES } from "./cash-deposit";
import { BranchGoogleMailError } from "./branch-google-mail";
import { BrandingAccessError, BrandingInputError, BrandingUnavailableError, MAX_BRANDING_BYTES } from "./branding";
import { MaintenancePushAccessError, MaintenancePushConflictError, MaintenancePushInputError, MaintenancePushUnavailableError } from "./maintenance-push";
import { MAX_TRAINING_MEDIA_SOURCE_BYTES, TrainingMediaAccessError, TrainingMediaConflictError, TrainingMediaInputError, TrainingMediaNotFoundError, TrainingMediaUnavailableError, trainingMediaMetadataSchema } from "./training-media";
import {TrainingPublicationAccessError,TrainingPublicationConflictError,TrainingPublicationInputError,TrainingPublicationNotFoundError,TrainingPublicationUnavailableError} from "./training-publication";
import { TrainingProgressAccessError, TrainingProgressConflictError, TrainingProgressNotFoundError, TrainingProgressUnavailableError } from "./training-progress";
import {getTrainingEmployeePreviewDiagnostic,TrainingEmployeePreviewAccessError,TrainingEmployeePreviewConflictError,TrainingEmployeePreviewNotFoundError,TrainingEmployeePreviewUnavailableError,type TrainingEmployeePreviewFailureStage} from "./training-employee-preview";
import {TrainingSupervisorQuizPreviewAccessError,TrainingSupervisorQuizPreviewNotFoundError,TrainingSupervisorQuizPreviewUnavailableError,TrainingSupervisorQuizPreviewAnswerKeyLeakError} from "./training-supervisor-quiz-preview";
import type { UserContext } from "./user-context";
import { validateDailyAuditGrant } from "./daily-audit-grant";
import { decodeUploadFilename } from "../lib/internal-api/upload-filename";
import { employeeCountryCodes } from "../lib/employee-countries";
import {
  dailyBusinessReportQuerySchema,
  dailyBusinessReportPreviewSchema,
  dailyBusinessReportRecordSchema,
} from "../lib/contracts/daily-business-report";
import { historicalDailyBusinessReportPreviewSchema } from "../lib/contracts/daily-business-report-historical";
import {
  DailyBusinessReportError,
  DailyBusinessReportAccessError,
  DailyBusinessReportNotFoundError,
  DailyBusinessReportUnavailableError,
} from "./daily-business-report";
import {
  ManagerPasswordResetAccessError,
  ManagerPasswordResetConflictError,
  ManagerPasswordResetRateLimitError,
  ManagerPasswordResetReauthenticationError,
  ManagerPasswordResetReplayError,
  ManagerPasswordResetSessionRevokedError,
  ManagerPasswordResetUnavailableError,
} from "./organization-manager-password-reset";
import {
  BranchSupervisorPasswordResetAccessError,
  BranchSupervisorPasswordResetConflictError,
  BranchSupervisorPasswordResetRateLimitError,
  BranchSupervisorPasswordResetReauthenticationError,
  BranchSupervisorPasswordResetReplayError,
  BranchSupervisorPasswordResetSessionRevokedError,
  BranchSupervisorPasswordResetUnavailableError,
  emitBranchSupervisorPasswordResetDiagnostic,
} from "./branch-supervisor-password-reset";
import {
  ManagerNotificationAccessError,
  ManagerNotificationConflictError,
  ManagerNotificationInputError,
  ManagerNotificationRateLimitError,
  ManagerNotificationUnavailableError,
} from "./organization-manager-notifications";

const organizationIdSchema = z.uuid();
const trainingQuestionOptionBodySchema = z.object({
  option_key: z.string().regex(/^[a-z0-9]+(?:[a-z0-9_-]*[a-z0-9])?$/).max(40),
  position: z.number().int().positive(),
  label_i18n: z.record(z.string(), z.string()),
}).strict();
const trainingQuestionBodySchema = z.object({
  stable_key: z.string().regex(/^[a-z0-9]+(?:[a-z0-9_-]*[a-z0-9])?$/).max(120),
  position: z.number().int().positive(),
  prompt_i18n: z.record(z.string(), z.string()),
  explanation_i18n: z.record(z.string(), z.string()),
  correct_option_key: z.string().regex(/^[a-z0-9]+(?:[a-z0-9_-]*[a-z0-9])?$/).max(40),
  options: z.array(trainingQuestionOptionBodySchema).min(2).max(20),
}).strict().superRefine((value, ctx) => {
  const keys = value.options.map((option) => option.option_key);
  const positions = value.options.map((option) => option.position);
  if (new Set(keys).size !== keys.length) ctx.addIssue({ code: "custom", path: ["options"], message: "Duplicate option key." });
  if (new Set(positions).size !== positions.length) ctx.addIssue({ code: "custom", path: ["options"], message: "Duplicate option position." });
  if (!keys.includes(value.correct_option_key)) ctx.addIssue({ code: "custom", path: ["correct_option_key"], message: "Correct option must exist." });
});
const trainingQuestionRouteParamsSchema = z.object({ organizationId: z.uuid(), courseId: z.uuid(), courseVersionId: z.uuid(), lessonId: z.uuid() }).strict();
const trainingQuestionIdParamsSchema = trainingQuestionRouteParamsSchema.extend({ questionId: z.uuid() });
const trainingQuestionRevisionSchema = z.object({ expected_revision: z.number().int().nonnegative() }).strict();
const managerPasswordResetStepUpBodySchema = z.object({
  current_password: z.string().min(8).max(1024),
}).strict();
const managerPasswordResetStepUpGrantSchema = z.string().regex(/^[A-Za-z0-9_-]{43}$/);
const supervisorPasswordResetStepUpBodySchema = z.object({ current_password: z.string().min(8).max(1024) }).strict();
const supervisorPasswordResetStepUpGrantSchema = z.string().regex(/^[A-Za-z0-9_-]{43}$/);
const branchIdSchema = z.uuid();
const staffIdSchema = z.uuid();
const operationalRoleSchema = z.enum(["kitchen", "dispatcher", "production", "front_of_house", "cleaner", "cashier"]);
const dateOnlySchema = z.string().regex(/^\d{4}-\d{2}-\d{2}$/).refine((value) => {
  const [year, month, day] = value.split("-").map(Number);
  const date = new Date(Date.UTC(year, month - 1, day));
  return date.getUTCFullYear() === year && date.getUTCMonth() === month - 1 && date.getUTCDate() === day;
});
const normalizedNameSchema = z.string().max(120)
  .transform((value) => value.trim().replace(/\s+/gu, " "))
  .pipe(z.string().min(1).max(120));
const branchCodeSchema = z.string().max(120)
  .transform((value) => value.trim().toUpperCase())
  .pipe(z.string().min(1).max(120).regex(/^[A-Z0-9-]+$/));
const coldStorageEquipmentCodeSchema = z.string()
  .transform((value) => value.trim().toUpperCase())
  .pipe(z.string().min(1).max(24).regex(/^[A-Z0-9-]+$/));
const branchCitySchema = z.string().max(120)
  .transform((value) => value.trim().replace(/\s+/gu, " "))
  .pipe(z.string().min(1).max(120));
const companyNameSchema = z.string().max(160)
  .transform((value) => value.trim().replace(/\s+/gu, " "))
  .pipe(z.string().min(1).max(160));
const staffCodeSchema = z.string().max(80).optional().nullable().transform((value) => {
  const trimmed = (value ?? "").trim();
  return trimmed.length ? trimmed : null;
});
const countryCodeSchema = z.preprocess((value) => {
  if (typeof value !== "string") return value ?? null;
  const trimmed = value.trim();
  return trimmed ? trimmed.toUpperCase() : null;
}, z.enum(employeeCountryCodes).nullable()).optional().transform((value) => value ?? null);
const optionalStaffTextSchema = (max: number) => z.string().max(max).optional().nullable().transform((value) => {
  const trimmed = (value ?? "").trim();
  return trimmed.length ? trimmed : null;
});
const optionalDisplayNameSchema = z.string().max(120).optional().nullable().transform((value) => {
  const trimmed = (value ?? "").trim().replace(/\s+/gu, " ");
  return trimmed.length ? trimmed : null;
});
const optionalDateOnlySchema = dateOnlySchema.optional().nullable().transform((value) => value ?? null);
const optionalStaffEmailSchema = z.string().max(254).optional().nullable().transform((value) => {
  const trimmed = (value ?? "").trim();
  return trimmed.length ? trimmed : null;
}).pipe(z.email().nullable());
const optionalStaffDateSchema = z.union([z.iso.date(), z.literal(""), z.null()]).optional().transform((value) => value || null);
const createOperationalStaffBodySchema = z.object({
  operational_team_id: z.uuid(),
  display_name: normalizedNameSchema,
  company_name: companyNameSchema,
  staff_code: staffCodeSchema,
  country_code: countryCodeSchema,
  iqama_number: optionalStaffTextSchema(80),
  iqama_expiry_date: optionalStaffDateSchema,
  phone_number: optionalStaffTextSchema(40),
  email: optionalStaffEmailSchema,
  primary_role: operationalRoleSchema,
  secondary_role: operationalRoleSchema.optional(),
}).strict().superRefine((value, context) => {
  if (value.secondary_role === value.primary_role) {
    context.addIssue({ code: "custom", path: ["secondary_role"], message: "Roles must be unique." });
  }
});
const createSupervisorOwnedTeamBodySchema = z.object({
  name: z.string().max(80).transform((value) => value.trim().replace(/\s+/gu, " ")).pipe(z.string().min(1).max(80)),
  idempotency_key: z.uuid().nullable().optional(),
}).strict();
const setSupervisorTeamOnboardingWaitBodySchema = z.object({}).strict().optional();
const supervisorTeamOnboardingStateResponseSchema = z.object({
  branch_id: z.uuid(),
  onboarding_choice: z.literal("waiting_for_transfer").nullable(),
  selected_at: z.string().nullable(),
}).strict();
const supervisorOwnedTeamResponseSchema = z.object({
  team: z.object({
    id: z.uuid(),
    organization_id: z.uuid(),
    branch_id: z.uuid(),
    name: z.string(),
    active: z.boolean(),
    legacy_supervisor_team_id: z.uuid(),
    supervisor_user_id: z.uuid(),
    assignment_role: z.literal("primary"),
    can_write: z.literal(true),
  }).strict(),
}).strict();
const operationalStaffImportRowSchema = z.object({
  row_number: z.number().int().min(2).max(10000),
  staff_code: staffCodeSchema,
  display_name: normalizedNameSchema,
  primary_role: operationalRoleSchema,
  secondary_role: operationalRoleSchema.nullable().optional().transform((value) => value ?? null),
  country_code: countryCodeSchema,
  company_name: optionalStaffTextSchema(160),
  iqama_number: optionalStaffTextSchema(80),
  iqama_expiry_date: optionalStaffDateSchema,
  phone_number: optionalStaffTextSchema(40),
  email: optionalStaffEmailSchema,
}).strict().superRefine((value, context) => {
  if (value.secondary_role && value.secondary_role === value.primary_role) {
    context.addIssue({ code: "custom", path: ["secondary_role"], message: "Roles must be unique." });
  }
});
const createOperationalStaffImportPreviewBodySchema = z.object({
  operational_team_id: z.uuid(),
  rows: z.array(operationalStaffImportRowSchema).max(250),
}).strict();
const confirmOperationalStaffImportBodySchema = z.object({
  operational_team_id: z.uuid(),
  preview_token: z.uuid(),
}).strict();
const updateOperationalStaffBodySchema = z.object({
  display_name: normalizedNameSchema,
  company_name: companyNameSchema,
  staff_code: staffCodeSchema,
  country_code: countryCodeSchema,
  iqama_number: optionalStaffTextSchema(80),
  iqama_expiry_date: optionalStaffDateSchema,
  phone_number: optionalStaffTextSchema(40),
  email: optionalStaffEmailSchema,
  employment_status: z.literal("active"),
  primary_role: operationalRoleSchema,
  secondary_role: operationalRoleSchema.optional(),
}).strict().superRefine((value, context) => {
  if (value.secondary_role === value.primary_role) {
    context.addIssue({ code: "custom", path: ["secondary_role"], message: "Roles must be unique." });
  }
});
const dutyStatusBodySchema = z.object({
  duty_status: z.enum(["on_duty", "day_off", "on_vacation"]),
}).strict();
const moveOperationalStaffBodySchema = z.object({
  expected_assignment_id: z.uuid(),
  operational_team_id: z.uuid(),
  scheduled_move_contract: z.literal("phase1").optional(),
}).strict();
const cancelScheduledTeamMoveBodySchema = z.object({
  expected_assignment_id: z.uuid(),
}).strict();
const transferDestinationsQuerySchema = z.object({
  expected_assignment_id: z.uuid(),
}).strict();
const branchTransferBodySchema = z.object({
  expected_assignment_id: z.uuid(),
  destination_branch_id: z.uuid(),
  destination_team_id: z.uuid(),
  scheduled_transfer_contract: z.literal("phase1").optional(),
}).strict();
const leaveOperationalStaffBodySchema = z.object({
  expected_assignment_id: z.uuid(),
  left_company_date: optionalStaffDateSchema.optional(),
}).strict();
const operationalStaffRemovalReasonSchema = z.enum(["duplicate", "added_by_mistake", "wrong_employee_data", "left_company", "other"]);
const removeOperationalStaffBodySchema = z.object({
  expected_assignment_id: z.uuid(),
  reason_code: operationalStaffRemovalReasonSchema,
  reason_note: optionalStaffTextSchema(1000),
  left_company_date: optionalStaffDateSchema.optional(),
}).strict().superRefine((value, context) => {
  if (value.reason_code === "other" && value.reason_note === null) {
    context.addIssue({ code: "custom", path: ["reason_note"], message: "Reason details are required." });
  }
  if (value.left_company_date != null && value.reason_code !== "left_company") {
    context.addIssue({ code: "custom", path: ["left_company_date"], message: "Leaving date is only allowed for left_company." });
  }
});
const promoteSupervisorTrainingBodySchema = z.object({
  branch_id: z.uuid(),
  full_name: normalizedNameSchema,
  full_name_ar: optionalDisplayNameSchema,
  email: z.string().trim().toLowerCase().max(254).pipe(z.email()),
  temporary_password: z.string().min(6).max(128),
}).strict();
const healthCardStatusBodySchema = z.object({
  certificate_number: optionalStaffTextSchema(120),
  status: z.enum(["not_done", "pending", "passed", "done_waiting_id", "failed"]),
  place_of_issue: optionalStaffTextSchema(120),
  expiry_date: optionalStaffDateSchema,
  date_issue: optionalStaffDateSchema,
  occupation: optionalStaffTextSchema(120),
  company: optionalStaffTextSchema(160),
  notes: optionalStaffTextSchema(2000),
}).strict();
const monthOnlySchema = z.string().regex(/^\d{4}-\d{2}$/).refine((value) => {
  const [year, month] = value.split("-").map(Number);
  return year >= 2000 && year <= 2100 && month >= 1 && month <= 12;
});
const monthlyEvaluationQuerySchema = z.object({
  month: monthOnlySchema,
  team_id: z.uuid().optional(),
  teamId: z.uuid().optional(),
}).strict();
const monthlyEvaluationFinalizeBodySchema = z.object({
  team_id: z.uuid(),
  evaluation_month: monthOnlySchema,
}).strict();
const monthlyEvaluationScoreBodySchema = z.object({
  section: z.string().max(80).transform((value) => value.trim().replace(/\s+/gu, " ")).pipe(z.string().min(1).max(80)),
  factor_key: z.string().max(120).transform((value) => value.trim()).pipe(z.string().min(1).max(120)),
  factor_label: z.string().max(160).transform((value) => value.trim().replace(/\s+/gu, " ")).pipe(z.string().min(1).max(160)),
  rating: z.number().int().min(1).max(5).nullable(),
  comment: optionalStaffTextSchema(2000),
}).strict();
const monthlyEvaluationBodySchema = z.object({
  evaluation_month: monthOnlySchema,
  evaluator_name: optionalStaffTextSchema(120),
  status: z.enum(["draft", "completed"]),
  scores: z.array(monthlyEvaluationScoreBodySchema).min(1).max(100),
}).strict();
const purchaseLogCategorySchema = z.enum(["stationery", "kitchen", "equipment", "food_item", "other"]);
const purchaseLogPaymentStatusSchema = z.enum(["unpaid", "reimbursed"]);
const moneyAmountSchema = z.preprocess((value) => {
  if (typeof value === "number") return Number.isFinite(value) ? String(value) : value;
  if (typeof value === "string") return value.trim();
  return value;
}, z.string().regex(/^(0|[1-9][0-9]{0,9})(\.[0-9]{1,2})?$/u));
const maxMoneyCents = 999999999999n;
function moneyCents(value: string) {
  const [whole, fraction = ""] = value.split(".");
  return BigInt(whole) * 100n + BigInt(fraction.padEnd(2, "0"));
}
const purchaseLogBodySchema = z.object({
  category: purchaseLogCategorySchema,
  item_name: normalizedNameSchema,
  quantity: z.union([z.number(), z.string()]).transform(Number).pipe(z.number().positive()),
  amount: moneyAmountSchema.optional(),
  before_tax_amount: moneyAmountSchema.optional(),
  tax_amount: moneyAmountSchema.optional(),
  vendor_name: z.string().max(120).optional().nullable().transform((value) => {
    const trimmed = (value ?? "").trim().replace(/\s+/gu, " ");
    return trimmed.length ? trimmed : "N/A";
  }),
  purchase_date: dateOnlySchema,
  invoice_number: optionalStaffTextSchema(120),
  notes: optionalStaffTextSchema(2000),
  payment_status: z.enum(["unpaid", "reimbursed"]).default("unpaid"),
  reimbursement_note: optionalStaffTextSchema(500),
}).strict().superRefine((value, context) => {
  const hasBreakdown = value.before_tax_amount !== undefined || value.tax_amount !== undefined;
  if (hasBreakdown && (value.before_tax_amount === undefined || value.tax_amount === undefined)) {
    context.addIssue({ code: "custom", path: ["before_tax_amount"], message: "Before tax and tax are required together." });
  }
  if (!hasBreakdown && value.amount === undefined) {
    context.addIssue({ code: "custom", path: ["before_tax_amount"], message: "Before tax and tax are required." });
  }
  const beforeTax = value.before_tax_amount !== undefined ? moneyCents(value.before_tax_amount) : value.amount !== undefined ? moneyCents(value.amount) : null;
  const tax = value.tax_amount !== undefined ? moneyCents(value.tax_amount) : value.amount !== undefined ? 0n : null;
  if (beforeTax !== null && tax !== null) {
    const total = beforeTax + tax;
    if (total > maxMoneyCents) {
      context.addIssue({ code: "custom", path: ["before_tax_amount"], message: "Purchase total is too large." });
    }
    if (value.amount !== undefined && moneyCents(value.amount) !== total) {
      context.addIssue({ code: "custom", path: ["amount"], message: "Amount must match before tax plus tax." });
    }
  }
});
const purchaseLogPaymentStatusBodySchema = z.object({
  payment_status: z.enum(["unpaid", "reimbursed"]),
  reimbursement_note: optionalStaffTextSchema(500),
  reimbursement_paid_by_name: optionalStaffTextSchema(120),
}).strict().superRefine((value, context) => {
  if (value.payment_status === "reimbursed" && !value.reimbursement_paid_by_name) {
    context.addIssue({
      code: "custom",
      path: ["reimbursement_paid_by_name"],
      message: "Reimbursement paid by name is required.",
    });
  }
});
const purchaseLogEditBodySchema = z.object({
  category: purchaseLogCategorySchema,
  item_name: normalizedNameSchema,
  quantity: z.union([z.number(), z.string()]).transform(Number).pipe(z.number().positive()),
  amount: moneyAmountSchema.optional(),
  before_tax_amount: moneyAmountSchema,
  tax_amount: moneyAmountSchema,
  vendor_name: z.string().max(120).optional().nullable().transform((value) => {
    const trimmed = (value ?? "").trim().replace(/\s+/gu, " ");
    return trimmed.length ? trimmed : "N/A";
  }),
  purchase_date: dateOnlySchema,
  invoice_number: optionalStaffTextSchema(120),
  notes: optionalStaffTextSchema(2000),
  expected_revision: z.union([z.number().int(), z.string().regex(/^[1-9][0-9]*$/u).transform(Number)]),
  correction_reason: optionalStaffTextSchema(500).pipe(z.string().min(10).max(500)),
}).strict().superRefine((value, context) => {
  const beforeTax = moneyCents(value.before_tax_amount);
  const tax = moneyCents(value.tax_amount);
  const total = beforeTax + tax;
  if (total > maxMoneyCents) {
    context.addIssue({ code: "custom", path: ["before_tax_amount"], message: "Purchase total is too large." });
  }
  if (value.amount !== undefined && moneyCents(value.amount) !== total) {
    context.addIssue({ code: "custom", path: ["amount"], message: "Amount must match before tax plus tax." });
  }
});
const purchaseLogDeleteBodySchema = z.object({
  expected_revision: z.union([z.number().int(), z.string().regex(/^[1-9][0-9]*$/u).transform(Number)]),
  delete_reason: z.enum(["duplicate", "wrong_entry", "purchase_cancelled", "other"]),
  delete_reason_note: optionalStaffTextSchema(500),
}).strict().superRefine((value, context) => {
  if (value.delete_reason === "other" && (!value.delete_reason_note || value.delete_reason_note.length < 10)) {
    context.addIssue({ code: "custom", path: ["delete_reason_note"], message: "Explain the other deletion reason." });
  }
});
const purchaseLogResponseRowSchema = z.object({
  id: z.uuid(),
  branch_id: z.uuid(),
  branch_name: z.string().optional(),
  category: purchaseLogCategorySchema,
  item_name: z.string(),
  quantity: z.union([z.number(), z.string()]),
  amount: z.union([z.number(), z.string()]),
  before_tax_amount: z.union([z.number(), z.string()]).nullable().optional(),
  tax_amount: z.union([z.number(), z.string()]).nullable().optional(),
  vendor_name: z.string(),
  purchase_date: dateOnlySchema,
  notes: z.string().nullable(),
  payment_status: purchaseLogPaymentStatusSchema,
  reimbursement_note: z.string().nullable(),
  reimbursement_paid_by_name: z.string().nullable().optional().transform((value) => value ?? null),
  reimbursed_at: z.string().nullable(),
  reimbursed_by: z.uuid().nullable(),
  invoice_original_name: z.string().nullable(),
  invoice_number: z.string().nullable(),
  invoice_url: z.string().nullable().optional(),
  source_type: z.enum(["central_purchasing"]).nullable().optional().transform((value) => value ?? null),
  source_purchase_request_id: z.uuid().nullable().optional().transform((value) => value ?? null),
  source_purchase_request_item_id: z.uuid().nullable().optional().transform((value) => value ?? null),
  created_by: z.uuid(),
  created_at: z.string(),
  updated_at: z.string(),
  revision: z.number().int().positive(),
});
const purchaseLogListResponseSchema = z.object({ purchase_logs: z.array(purchaseLogResponseRowSchema) }).strict();
const purchaseLogMutationResponseSchema = z.object({ purchase_log: purchaseLogResponseRowSchema }).strict();
const purchaseRequestCategorySchema = z.enum(["stationary", "kitchen", "other"]);
const purchaseRequestStatusSchema = z.enum(["submitted", "processing", "purchased", "received", "cancelled"]);
const purchaseRequestItemBodySchema = z.object({
  name: normalizedNameSchema,
  quantity: z.union([z.number(), z.string()]).transform(Number).pipe(z.number().positive()),
  unit: optionalStaffTextSchema(40),
  notes: optionalStaffTextSchema(1000),
}).strict();
const purchaseRequestBodySchema = z.object({
  category: purchaseRequestCategorySchema,
  notes: optionalStaffTextSchema(2000),
  items: z.array(purchaseRequestItemBodySchema).min(1).max(50),
}).strict();
const purchaseRequestAttachmentUploadSchema = z.union([z.object({
  id: z.uuid().optional(),
  original_name: z.string().max(180).optional().nullable(),
  mime_type: purchaseInvoiceMime,
  content_base64: z.string().min(1),
}).strict(), z.object({
  id: z.uuid(),
}).strict()]);
const purchaseRequestDetailItemBodySchema = z.object({
    item_id: z.uuid(),
    vendor_name: optionalStaffTextSchema(120),
    invoice_number: optionalStaffTextSchema(120),
    purchased_quantity: z.union([z.number(), z.string()]).transform(Number).pipe(z.number().positive()).optional().nullable().transform((value) => value ?? null),
    purchased_unit: optionalStaffTextSchema(40),
    actual_unit_cost: moneyAmountSchema.optional().nullable(),
    actual_total_cost: moneyAmountSchema.optional().nullable(),
    before_tax_amount: moneyAmountSchema.optional().nullable(),
    tax_amount: moneyAmountSchema.optional().nullable(),
    total_amount: moneyAmountSchema.optional().nullable(),
    purchasing_notes: optionalStaffTextSchema(1000),
    attachments: z.array(purchaseRequestAttachmentUploadSchema).max(3).optional(),
}).strict().superRefine((value, context) => {
  if ((value.purchased_quantity == null) !== (value.purchased_unit == null)) {
    context.addIssue({ code: "custom", path: ["purchased_unit"], message: "Purchased quantity and unit are required together." });
  }
});
const purchaseRequestStatusBodySchema = z.object({
  status: z.enum(["processing", "purchased"]),
  items: z.array(purchaseRequestDetailItemBodySchema).max(50).optional(),
}).strict();
const purchaseRequestCancelBodySchema = z.object({}).strict();
const purchaseRequestDetailSaveBodySchema = z.object({
  items: z.array(purchaseRequestDetailItemBodySchema).min(1).max(50),
}).strict();
const purchaseRequestItemAttachmentResponseSchema = z.object({
  id: z.uuid(),
  original_filename: z.string().nullable(),
  mime_type: z.string().nullable(),
  size_bytes: z.number().nullable(),
  position: z.number().int().positive(),
  url: z.string().nullable().optional().transform((value) => value ?? null),
}).strict();
const purchaseRequestProductPhotoResponseSchema = z.object({
  original_filename: z.string().nullable(),
  mime_type: purchaseRequestProductPhotoMime,
  size_bytes: z.union([z.number(), z.string()]).transform(Number),
  uploaded_at: z.string().nullable().optional().transform((value) => value ?? null),
  url: z.string().nullable().optional().transform((value) => value ?? null),
}).strict();
const purchaseRequestProductPhotoMutationResponseSchema = z.object({
  product_photo: purchaseRequestProductPhotoResponseSchema.nullable(),
}).strict();
const purchaseRequestItemResponseSchema = z.object({
  id: z.uuid(),
  purchase_request_id: z.uuid(),
  item_name: z.string(),
  quantity: z.union([z.number(), z.string()]),
  unit: z.string().nullable(),
  notes: z.string().nullable(),
  sort_order: z.number().int().positive(),
  created_at: z.string(),
  vendor_name: z.string().nullable().optional().transform((value) => value ?? null),
  invoice_number: z.string().nullable().optional().transform((value) => value ?? null),
  purchased_quantity: z.union([z.number(), z.string()]).nullable().optional().transform((value) => value ?? null),
  purchased_unit: z.string().nullable().optional().transform((value) => value ?? null),
  actual_unit_cost: z.union([z.number(), z.string()]).nullable().optional().transform((value) => value ?? null),
  actual_total_cost: z.union([z.number(), z.string()]).nullable().optional().transform((value) => value ?? null),
  before_tax_amount: z.union([z.number(), z.string()]).nullable().optional().transform((value) => value ?? null),
  tax_amount: z.union([z.number(), z.string()]).nullable().optional().transform((value) => value ?? null),
  total_amount: z.union([z.number(), z.string()]).nullable().optional().transform((value) => value ?? null),
  purchasing_notes: z.string().nullable().optional().transform((value) => value ?? null),
  purchase_log_id: z.uuid().nullable().optional().transform((value) => value ?? null),
  purchase_log_payment_status: purchaseLogPaymentStatusSchema.nullable().optional().transform((value) => value ?? null),
  product_photo: purchaseRequestProductPhotoResponseSchema.nullable().optional().transform((value) => value ?? null),
  attachments: z.array(purchaseRequestItemAttachmentResponseSchema).max(3).optional().default([]),
}).strict();
const purchaseRequestResponseRowSchema = z.object({
  id: z.uuid(),
  organization_id: z.uuid(),
  branch_id: z.uuid(),
  branch_name: z.string().nullable(),
  branch_code: z.string().nullable(),
  requested_by: z.uuid(),
  requested_by_name: z.string().nullable(),
  category: purchaseRequestCategorySchema,
  status: purchaseRequestStatusSchema,
  notes: z.string().nullable(),
  created_at: z.string(),
  updated_at: z.string(),
  cancelled_at: z.string().nullable().optional().transform((value) => value ?? null),
  cancelled_by: z.uuid().nullable().optional().transform((value) => value ?? null),
  items: z.array(purchaseRequestItemResponseSchema).min(1).max(50),
}).strict();
const purchaseRequestListResponseSchema = z.object({ purchase_requests: z.array(purchaseRequestResponseRowSchema).max(500) }).strict();
const purchaseRequestMutationResponseSchema = z.object({ purchase_request: purchaseRequestResponseRowSchema }).strict();
const receiptReadUrlResponseSchema = z.object({
  signed_url: z.url(),
  expires_in: z.number().int().min(1).max(5 * 60),
  original_name: z.string().nullable(),
}).strict();
const maintenancePurchaseReceiptReadUrlQuerySchema = z.object({
  attachment_id: z.uuid().optional(),
}).strict();
const managedPurchaseLogRowSchema = purchaseLogResponseRowSchema.extend({ created_by_name: z.string().nullable().optional() }).strict();
const managedPurchaseLogListResponseSchema = z.object({ purchase_logs: z.array(managedPurchaseLogRowSchema).max(500) }).strict();
const purchasingPurchaseLogRowSchema = purchaseLogResponseRowSchema.extend({ created_by_name: z.string().nullable().optional() }).strict();
const purchasingPurchaseLogListResponseSchema = z.object({ purchase_logs: z.array(purchasingPurchaseLogRowSchema).max(500) }).strict();
const supplierReceivingCategorySchema = z.enum(["raw", "frozen", "juice"]);
const supplierReceivingUnits = ["pcs", "bag", "kg", "box"] as const;
const supplierReceivingUnitSchema = z.preprocess(
  (value) => typeof value === "string" ? value.trim() : value,
  z.enum(supplierReceivingUnits),
);
const supplierBodySchema = z.object({
  supplier_name_en: normalizedNameSchema,
  supplier_name_ar: optionalStaffTextSchema(120),
}).strict();
const supplierReceivingBodySchema = z.object({
  category: supplierReceivingCategorySchema,
  supplier_id: z.uuid().optional().nullable(),
  supplier_name_en: normalizedNameSchema.optional(),
  supplier_name_ar: optionalStaffTextSchema(120),
  piv_pos: optionalStaffTextSchema(100),
  quantity: z.union([z.number(), z.string()]).transform(Number).pipe(z.number().positive()),
  unit: supplierReceivingUnitSchema,
  notes: optionalStaffTextSchema(2000),
}).strict().superRefine((value, context) => {
  if (!value.supplier_id && !value.supplier_name_en) {
    context.addIssue({ code: "custom", path: ["supplier_name_en"], message: "Supplier name is required." });
  }
});
const branchSupplierResponseRowSchema = z.object({
  id: z.uuid(),
  branch_id: z.uuid(),
  supplier_name_en: z.string(),
  supplier_name_ar: z.string().nullable(),
  created_at: z.string(),
  updated_at: z.string(),
});
const branchSupplierListResponseSchema = z.object({ suppliers: z.array(branchSupplierResponseRowSchema).max(500) }).strict();
const branchSupplierMutationResponseSchema = z.object({ supplier: branchSupplierResponseRowSchema }).strict();
const supplierReceivingResponseRowSchema = z.object({
  id: z.uuid(),
  branch_id: z.uuid(),
  branch_name: z.string().optional(),
  supplier_id: z.uuid().nullable(),
  category: supplierReceivingCategorySchema,
  supplier_name_en: z.string(),
  supplier_name_ar: z.string().nullable(),
  piv_pos: z.string().nullable().optional().transform((value) => value ?? null),
  quantity: z.union([z.number(), z.string()]),
  unit: z.string(),
  notes: z.string().nullable(),
  photo_original_name: z.string().nullable(),
  photo_url: z.string().nullable().optional(),
  created_by: z.uuid(),
  created_at: z.string(),
  updated_at: z.string(),
});
const supplierReceivingListResponseSchema = z.object({ supplier_receivings: z.array(supplierReceivingResponseRowSchema).max(500) }).strict();
const supplierReceivingMutationResponseSchema = z.object({ supplier_receiving: supplierReceivingResponseRowSchema }).strict();
const managedSupplierReceivingRowSchema = supplierReceivingResponseRowSchema.extend({ created_by_name: z.string().nullable().optional() }).strict();
const managedSupplierReceivingListResponseSchema = z.object({ supplier_receivings: z.array(managedSupplierReceivingRowSchema).max(500) }).strict();
const maintenanceIssueCategorySchema = z.enum(["equipment", "plumbing", "electrical", "refrigeration", "building", "other"]);
const maintenanceIssuePrioritySchema = z.enum(["low", "normal", "high", "urgent"]);
const maintenanceIssueStatusSchema = z.enum(["new", "in_progress", "waiting_parts", "resolved", "closed"]);
const maintenancePurchaseUnitSchema = z.enum(["pcs", "meter", "kg", "box", "bag", "roll", "set", "liter", "other", "service"]);
const maintenancePurchaseReadUnitSchema = z.enum(["pcs", "meter", "kg", "box", "bag", "roll", "set", "liter", "other", "service"]);
const maintenancePurchaseTypeSchema = z.enum(["issue", "general"]);
const maintenancePurchaseScopeSchema = z.enum(["branch", "office", "other"]);
const maintenancePurchaseCategorySchema = z.enum(["spare_parts", "tools_equipment", "electrical", "plumbing", "hvac_refrigeration", "kitchen_equipment", "fuel_petrol", "transportation", "technician_contractor", "building_facility", "safety_equipment", "it_network", "general_supplies", "other", "service"]);
const maintenancePurchaseReadCategorySchema = z.enum(["spare_parts", "tools_equipment", "electrical", "plumbing", "hvac_refrigeration", "kitchen_equipment", "fuel_petrol", "transportation", "technician_contractor", "building_facility", "safety_equipment", "it_network", "general_supplies", "other", "service"]);
const maintenancePaymentMethodSchema = z.enum(["cash", "credit_card", "pay_later"]);
const optionalTrimmedMaintenanceTextSchema = (maxLength: number) =>
  z.union([z.string(), z.null(), z.undefined()])
    .transform((value) => {
      if (typeof value !== "string") return null;
      const trimmed = value.trim();
      return trimmed.length > 0 ? trimmed : null;
    })
    .pipe(z.string().max(maxLength).nullable())
    .optional()
    .transform((value) => value ?? null);
const maintenanceIssueBodySchema = z.object({
  title: normalizedNameSchema,
  category: maintenanceIssueCategorySchema,
  priority: maintenanceIssuePrioritySchema,
  description: optionalStaffTextSchema(2000),
  location: optionalStaffTextSchema(160),
  responsible_person_name: optionalTrimmedMaintenanceTextSchema(100),
}).strict();
const maintenanceIssueLegacyUpdateBodySchema = z.object({
  status: maintenanceIssueStatusSchema,
  note: optionalStaffTextSchema(2000),
  responsible_person_name: optionalTrimmedMaintenanceTextSchema(100),
}).strict();
const maintenanceIssuePhase1UpdateBodySchema = z.object({
  status: maintenanceIssueStatusSchema,
  note: optionalStaffTextSchema(2000),
  responsible_person_name: optionalTrimmedMaintenanceTextSchema(100),
  expected_revision: z.number().int().nonnegative(),
  planned_repair_date: dateOnlySchema.nullable().optional().default(null),
  planned_repair_change_reason: optionalTrimmedMaintenanceTextSchema(500),
}).strict();
const maintenanceIssuePhotoResponseSchema = z.object({
  url: z.string().nullable(),
  mime_type: z.string().nullable(),
  size_bytes: z.number().nullable(),
  original_filename: z.string().nullable(),
}).strict().nullable();
const maintenanceIssuePhotoUploadSchema = z.object({
  original_name: z.string().max(180).optional().nullable(),
  mime_type: maintenanceIssuePhotoMime,
  content_base64: z.string().min(1),
}).strict();
const maintenanceIssueCreateEnvelopeSchema = z.object({
  issue: maintenanceIssueBodySchema,
  before_photo: maintenanceIssuePhotoUploadSchema.nullable().optional(),
  before_photos: z.array(maintenanceIssuePhotoUploadSchema).max(MAX_MAINTENANCE_ISSUE_PHOTOS).optional(),
}).strict();
const maintenanceIssueUpdateEnvelopeSchema = z.object({
  issue: z.unknown(),
  repair_photo: maintenanceIssuePhotoUploadSchema.nullable().optional(),
  repair_photos: z.array(maintenanceIssuePhotoUploadSchema).max(MAX_MAINTENANCE_ISSUE_PHOTOS).optional(),
}).strict();
const maintenanceIssueUpdateResponseRowSchema = z.object({
  id: z.uuid(),
  status: maintenanceIssueStatusSchema,
  note: z.string().nullable(),
  updated_by: z.uuid().nullable(),
  updated_by_access_user_id: z.uuid().nullable().optional(),
  updated_by_name: z.string().nullable(),
  update_kind: z.enum(["status_update", "repair_schedule_change"]).optional().default("status_update"),
  old_planned_repair_date: dateOnlySchema.nullable().optional().default(null),
  new_planned_repair_date: dateOnlySchema.nullable().optional().default(null),
  change_reason: z.string().nullable().optional().default(null),
  created_at: z.string(),
}).strict();
const maintenanceIssueResponseRowSchema = z.object({
  id: z.uuid(),
  branch_id: z.uuid().nullable(),
  branch_name: z.string(),
  title: z.string(),
  category: maintenanceIssueCategorySchema,
  priority: maintenanceIssuePrioritySchema,
  status: maintenanceIssueStatusSchema,
  description: z.string().nullable(),
  location: z.string().nullable(),
  reported_by: z.uuid(),
  reporter_name: z.string().nullable(),
  assigned_to: z.uuid().nullable(),
  responsible_person_name: z.string().nullable().optional().default(null),
  revision: z.number().int().nonnegative(),
  planned_repair_date: dateOnlySchema.nullable(),
  created_at: z.string(),
  updated_at: z.string(),
  updates: z.array(maintenanceIssueUpdateResponseRowSchema).optional(),
  before_photo: maintenanceIssuePhotoResponseSchema.optional(),
  after_photo: maintenanceIssuePhotoResponseSchema.optional(),
  before_photos: z.array(maintenanceIssuePhotoResponseSchema.unwrap()).max(MAX_MAINTENANCE_ISSUE_PHOTOS).optional().default([]),
  after_photos: z.array(maintenanceIssuePhotoResponseSchema.unwrap()).max(MAX_MAINTENANCE_ISSUE_PHOTOS).optional().default([]),
}).strict();
const maintenanceIssueListResponseSchema = z.object({ maintenance_issues: z.array(maintenanceIssueResponseRowSchema).max(1000) }).strict();
const maintenanceIssueMutationResponseSchema = z.object({ maintenance_issue: maintenanceIssueResponseRowSchema }).strict();
const maintenanceIssueLegacyUpdateResponseRowSchema = maintenanceIssueUpdateResponseRowSchema.omit({
  update_kind: true,
  old_planned_repair_date: true,
  new_planned_repair_date: true,
  change_reason: true,
}).strict();
const maintenanceIssueLegacyResponseRowSchema = maintenanceIssueResponseRowSchema.omit({
  revision: true,
  planned_repair_date: true,
  updates: true,
}).extend({
  updates: z.array(maintenanceIssueLegacyUpdateResponseRowSchema).optional(),
}).strict();
const maintenanceIssueLegacyMutationResponseSchema = z.object({ maintenance_issue: maintenanceIssueLegacyResponseRowSchema }).strict();
const maintenanceIssueLegacyListResponseSchema = z.object({ maintenance_issues: z.array(maintenanceIssueLegacyResponseRowSchema).max(1000) }).strict();
const managedMaintenanceIssueRowSchema=maintenanceIssueResponseRowSchema.omit({assigned_to:true}).strict();
const managedMaintenanceIssueListResponseSchema=z.object({maintenance_issues:z.array(managedMaintenanceIssueRowSchema).max(1000)}).strict();
const managedMaintenanceIssueLegacyRowSchema=maintenanceIssueLegacyResponseRowSchema.omit({assigned_to:true}).strict();
const managedMaintenanceIssueLegacyListResponseSchema=z.object({maintenance_issues:z.array(managedMaintenanceIssueLegacyRowSchema).max(1000)}).strict();
const maintenanceIssueLocationScopeSchema = z.enum(["branch", "office"]);
const maintenanceIssueSummaryResponseRowSchema = z.object({
  id: z.uuid(),
  branch_id: z.uuid().nullable(),
  branch_name: z.string(),
  location_scope: maintenanceIssueLocationScopeSchema,
  title: z.string(),
  category: maintenanceIssueCategorySchema,
  priority: maintenanceIssuePrioritySchema,
  status: maintenanceIssueStatusSchema,
  description: z.string().nullable(),
  location: z.string().nullable(),
  reported_by: z.uuid(),
  reporter_name: z.string().nullable(),
  assigned_to: z.uuid().nullable(),
  responsible_person_name: z.string().nullable().optional().default(null),
  revision: z.number().int().nonnegative(),
  planned_repair_date: dateOnlySchema.nullable(),
  created_at: z.string(),
  updated_at: z.string(),
  before_photo_count: z.number().int().nonnegative(),
  after_photo_count: z.number().int().nonnegative(),
  update_count: z.number().int().nonnegative(),
  latest_update_at: z.string().nullable(),
  latest_update_status: maintenanceIssueStatusSchema.nullable(),
}).strict();
const managedMaintenanceIssueSummaryResponseRowSchema = maintenanceIssueSummaryResponseRowSchema.omit({ assigned_to: true }).strict();
const maintenanceIssueStatusCountsResponseSchema = z.object({
  new: z.number().int().nonnegative(),
  in_progress: z.number().int().nonnegative(),
  waiting_parts: z.number().int().nonnegative(),
  resolved: z.number().int().nonnegative(),
  closed: z.number().int().nonnegative(),
  open: z.number().int().nonnegative(),
  completed: z.number().int().nonnegative(),
  all: z.number().int().nonnegative(),
}).strict();
const maintenanceIssueStatusCountsV2ResponseSchema = maintenanceIssueStatusCountsResponseSchema.extend({
  urgent_high: z.number().int().nonnegative(),
}).strict();
const maintenanceIssueDateCountsResponseSchema = z.object({
  reference_date: dateOnlySchema,
  yesterday_date: dateOnlySchema,
  all: z.number().int().nonnegative(),
  today: z.number().int().nonnegative(),
  yesterday: z.number().int().nonnegative(),
}).strict();
const maintenanceIssuePageCursorResponseSchema = z.object({
  created_at: z.string().min(1),
  id: z.uuid(),
}).strict();
const maintenanceIssuePageResponseSchema = z.object({
  maintenance_issues: z.array(maintenanceIssueSummaryResponseRowSchema).max(100),
  page_size: z.number().int().min(1).max(100),
  has_more: z.boolean(),
  next_cursor: maintenanceIssuePageCursorResponseSchema.nullable(),
  total_count: z.number().int().nonnegative().nullable(),
  status_counts: maintenanceIssueStatusCountsResponseSchema.nullable(),
}).strict();
const maintenanceIssuePageV2ResponseSchema = maintenanceIssuePageResponseSchema.extend({
  status_counts: maintenanceIssueStatusCountsV2ResponseSchema.nullable(),
  date_counts: maintenanceIssueDateCountsResponseSchema.nullable(),
}).strict();
const managedMaintenanceIssuePageResponseSchema = maintenanceIssuePageResponseSchema.extend({
  maintenance_issues: z.array(managedMaintenanceIssueSummaryResponseRowSchema).max(100),
  status_counts: maintenanceIssueStatusCountsV2ResponseSchema.nullable(),
}).strict();
const maintenanceIssueDetailPhotoResponseSchema = z.object({
  id: z.uuid(),
  url: z.string().nullable(),
  mime_type: z.string().nullable(),
  size_bytes: z.number().nullable(),
  original_filename: z.string().nullable(),
  attachment_position: z.number().int().min(1).max(MAX_MAINTENANCE_ISSUE_PHOTOS),
  created_at: z.string(),
}).strict();
const maintenanceIssueDetailResponseRowSchema = maintenanceIssueResponseRowSchema.omit({
  before_photos: true,
  after_photos: true,
}).extend({
  location_scope: maintenanceIssueLocationScopeSchema,
  before_photos: z.array(maintenanceIssueDetailPhotoResponseSchema).max(MAX_MAINTENANCE_ISSUE_PHOTOS).default([]),
  after_photos: z.array(maintenanceIssueDetailPhotoResponseSchema).max(MAX_MAINTENANCE_ISSUE_PHOTOS).default([]),
}).strict();
const managedMaintenanceIssueDetailResponseRowSchema = maintenanceIssueDetailResponseRowSchema.omit({ assigned_to: true }).strict();
const maintenanceIssueDetailResponseSchema = z.object({
  maintenance_issue: maintenanceIssueDetailResponseRowSchema,
}).strict();
const managedMaintenanceIssueDetailResponseSchema = z.object({
  maintenance_issue: managedMaintenanceIssueDetailResponseRowSchema,
}).strict();
type MaintenanceContract="legacy"|"phase1"|"phase2";
function maintenanceContract(request:Request):MaintenanceContract{
  const value=request.header("X-Maintenance-Contract");
  if(value===undefined||value==="")return"legacy";
  if(value==="phase1")return"phase1";
  if(value==="phase2")return"phase2";
  throw new HttpError(400,"bad_request","The Maintenance contract is invalid.");
}
function maintenanceMutationContract(request:Request):"legacy"|"phase1"{
  const value=request.header("X-Maintenance-Contract");
  if(value===undefined||value==="")return"legacy";
  if(value==="phase1")return"phase1";
  throw new HttpError(400,"bad_request","The Maintenance contract is invalid.");
}
function maintenanceIssueCreateResultWasCreated(result: unknown) {
  return typeof result === "object" && result !== null && "created" in result
    ? (result as { created?: unknown }).created !== false
    : true;
}
function maintenanceIssueCreateResponsePayload(result: unknown) {
  return typeof result === "object" && result !== null && "maintenance_issue" in result
    ? { maintenance_issue: (result as { maintenance_issue?: unknown }).maintenance_issue }
    : result;
}
function purchaseRequestCreateResultWasCreated(result: unknown) {
  return typeof result === "object" && result !== null && "created" in result
    ? (result as { created?: unknown }).created !== false
    : true;
}
function purchaseRequestCreateResponsePayload(result: unknown) {
  return typeof result === "object" && result !== null && "purchase_request" in result
    ? { purchase_request: (result as { purchase_request?: unknown }).purchase_request }
    : result;
}
type MaintenanceIssueUpdateRequest =
  | { contract: "legacy"; data: z.infer<typeof maintenanceIssueLegacyUpdateBodySchema> }
  | { contract: "phase1"; data: z.infer<typeof maintenanceIssuePhase1UpdateBodySchema> };
function parseMaintenanceIssueUpdateRequest(value: unknown): MaintenanceIssueUpdateRequest | null {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return null;
  const record = value as Record<string, unknown>;
  const hasExpectedRevision = Object.prototype.hasOwnProperty.call(record, "expected_revision");
  const hasPlannedRepairContract = Object.prototype.hasOwnProperty.call(record, "planned_repair_date") ||
    Object.prototype.hasOwnProperty.call(record, "planned_repair_change_reason");
  if (!hasExpectedRevision && !hasPlannedRepairContract) {
    const legacy = maintenanceIssueLegacyUpdateBodySchema.safeParse(value);
    return legacy.success ? { contract: "legacy", data: legacy.data } : null;
  }
  const phase1 = maintenanceIssuePhase1UpdateBodySchema.safeParse(value);
  return phase1.success ? { contract: "phase1", data: phase1.data } : null;
}
const pushSubscriptionBodySchema = z.object({
  endpoint: z.url().max(4096),
  keys: z.object({
    p256dh: z.string().trim().min(16).max(512).regex(/^[A-Za-z0-9_-]+$/),
    auth: z.string().trim().min(8).max(256).regex(/^[A-Za-z0-9_-]+$/),
  }).strict(),
}).strict();
const pushSubscriptionDeleteBodySchema = z.object({
  endpoint: z.url().max(4096),
}).strict();
const pushSubscriptionResponseSchema = z.object({
  subscription: z.object({
    id: z.uuid(),
    user_id: z.uuid(),
    endpoint: z.string(),
    disabled_at: z.string().nullable(),
  }).nullable(),
}).strict();
const managerNotificationQuerySchema = z.object({
  before: z.iso.datetime({ offset: true }).optional(),
  limit: z.coerce.number().int().min(1).max(100).default(50),
}).strict();
const managerNotificationCursorQuerySchema = z.object({
  cursor: z.string().trim().min(1).max(512).optional(),
  limit: z.coerce.number().int().min(1).max(100).default(50),
}).strict();
const managerNotificationSchema = z.object({
  id: z.uuid(),
  organization_id: z.uuid(),
  event_type: z.enum([
    "maintenance_issue_created", "haccp_issue_submitted", "hygiene_issue_submitted",
    "daily_audit_issue_submitted", "cash_monitoring_submitted", "financial_closing_overdue",
  ]),
  source_type: z.enum([
    "maintenance_issue", "checklist_submission", "sales_tracking_report", "financial_closing_report",
  ]).nullable(),
  source_id: z.uuid().nullable(),
  occurrence_key: z.string().min(1).max(200),
  read_at: z.string().nullable(),
  created_at: z.string(),
}).strict();
const managerNotificationListResponseSchema = z.object({
  notifications: z.array(managerNotificationSchema).max(100),
}).strict();
const managerNotificationProjectionSchema = z.object({
  id: z.uuid(),
  organization_id: z.uuid(),
  category: z.enum(["sales_tracking_missing", "maintenance_issue", "incomplete_branch_tasks"]),
  branch_id: z.uuid().nullable(),
  branch_name: z.string().nullable().optional(),
  branch_name_ar: z.string().nullable().optional(),
  business_date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).nullable(),
  source_type: z.string().nullable(),
  source_id: z.uuid().nullable(),
  legacy_notification_id: z.uuid().nullable(),
  occurrence_key: z.string().min(1).max(200),
  category_context: z.record(z.string(), z.unknown()),
  read_at: z.string().nullable(),
  created_at: z.string(),
}).strict();
const managerNotificationDetailResponseSchema = z.object({
  notification: managerNotificationProjectionSchema,
}).strict();
const managerNotificationProjectionResponseSchema = z.object({
  notifications: z.array(managerNotificationProjectionSchema).max(100),
  unread_count: z.number().int().nonnegative(),
}).strict();
const managerNotificationProjectionCursorResponseSchema = managerNotificationProjectionResponseSchema.extend({
  next_cursor: z.string().nullable(),
}).strict();
const managerNotificationReadResponseSchema = z.object({
  notification: z.object({ id: z.uuid(), read_at: z.string() }).strict(),
}).strict();
const supervisorPushRunResponseSchema = z.object({
  evaluated_at: z.string(),
  deliveries_attempted: z.number().int().nonnegative(),
  deliveries_sent: z.number().int().nonnegative(),
}).strict();
const maintenancePurchaseAttachmentSchema=z.object({id:z.uuid(),original_filename:z.string().nullable(),mime_type:z.string().nullable(),size_bytes:z.number().nullable(),position:z.number().int().min(1).max(MAX_MAINTENANCE_PURCHASE_PHOTOS),url:z.string().nullable()}).strict();
const maintenancePurchaseRowSchema=z.object({id:z.uuid(),branch_id:z.uuid().nullable(),purchase_type:maintenancePurchaseTypeSchema,purchase_scope:maintenancePurchaseScopeSchema,destination:z.string().nullable(),category:maintenancePurchaseReadCategorySchema,item_name:z.string(),quantity:z.union([z.number(),z.string()]),unit:maintenancePurchaseReadUnitSchema,amount:z.union([z.number(),z.string()]),invoice_number:z.string().nullable().optional().default(null),before_tax_amount:z.union([z.number(),z.string()]).nullable().optional().default(null),tax_amount:z.union([z.number(),z.string()]).nullable().optional().default(null),total_amount:z.union([z.number(),z.string()]).nullable().optional().default(null),vendor_name:z.string(),purchase_date:z.string(),notes:z.string().nullable(),payment_status:z.enum(["unpaid","reimbursed"]),payment_method:maintenancePaymentMethodSchema.nullable().optional().default(null),reimbursement_note:z.string().nullable(),reimbursed_at:z.string().nullable(),reimbursed_by:z.uuid().nullable().optional().default(null),receipt_original_name:z.string().nullable(),receipt_url:z.string().nullable(),attachments:z.array(maintenancePurchaseAttachmentSchema).max(MAX_MAINTENANCE_PURCHASE_PHOTOS).default([]),created_at:z.string(),updated_at:z.string()}).strict();
const maintenancePurchaseListSchema=z.object({maintenance_purchases:z.array(maintenancePurchaseRowSchema).max(500)}).strict();
const maintenancePurchaseMutationSchema=z.object({maintenance_purchase:maintenancePurchaseRowSchema}).strict();
const maintenancePurchaseLegacyRowSchema=maintenancePurchaseRowSchema.omit({reimbursed_by:true}).strict();
const maintenancePurchaseLegacyListSchema=z.object({maintenance_purchases:z.array(maintenancePurchaseLegacyRowSchema).max(500)}).strict();
const maintenancePurchaseLegacyMutationSchema=z.object({maintenance_purchase:maintenancePurchaseLegacyRowSchema}).strict();
const managedMaintenancePurchaseRowSchema=z.object({id:z.uuid(),branch_id:z.uuid().nullable(),branch_name:z.string(),maintenance_issue_id:z.uuid().nullable(),purchase_type:maintenancePurchaseTypeSchema,issue_title:z.string().nullable(),issue_category:maintenanceIssueCategorySchema.nullable(),issue_status:maintenanceIssueStatusSchema.nullable(),responsible_person_name:z.string().nullable().optional().default(null),purchase_scope:maintenancePurchaseScopeSchema,destination:z.string().nullable(),category:maintenancePurchaseReadCategorySchema,maintenance_user_id:z.uuid(),maintenance_user_name:z.string().nullable(),item_name:z.string(),quantity:z.union([z.number(),z.string()]),unit:maintenancePurchaseReadUnitSchema,amount:z.union([z.number(),z.string()]),invoice_number:z.string().nullable().optional().default(null),before_tax_amount:z.union([z.number(),z.string()]).nullable().optional().default(null),tax_amount:z.union([z.number(),z.string()]).nullable().optional().default(null),total_amount:z.union([z.number(),z.string()]).nullable().optional().default(null),vendor_name:z.string(),purchase_date:z.string(),notes:z.string().nullable(),payment_status:z.enum(["unpaid","reimbursed"]),payment_method:maintenancePaymentMethodSchema.nullable().optional().default(null),reimbursement_note:z.string().nullable(),reimbursed_at:z.string().nullable(),reimbursed_by:z.uuid().nullable().optional().default(null),receipt_original_name:z.string().nullable(),receipt_url:z.string().nullable(),attachments:z.array(maintenancePurchaseAttachmentSchema).max(MAX_MAINTENANCE_PURCHASE_PHOTOS).default([]),created_at:z.string(),updated_at:z.string()}).strict();
const managedMaintenancePurchaseListSchema=z.object({maintenance_purchases:z.array(managedMaintenancePurchaseRowSchema).max(1000)}).strict();
const maintenancePurchaseLegacyHistoryListSchema=z.object({maintenance_purchases:z.array(managedMaintenancePurchaseRowSchema.omit({maintenance_user_id:true,reimbursed_by:true})).max(1000)}).strict();
const maintenancePurchaseBodySchema=z.object({purchase_type:maintenancePurchaseTypeSchema.optional(),purchase_scope:maintenancePurchaseScopeSchema.nullable().optional(),branch_id:z.uuid().nullable().optional(),destination:optionalStaffTextSchema(120),category:maintenancePurchaseCategorySchema,item_name:normalizedNameSchema,quantity:z.union([z.number(),z.string()]).transform(Number).pipe(z.number().positive()),unit:maintenancePurchaseUnitSchema,amount:moneyAmountSchema.optional(),invoice_number:optionalStaffTextSchema(120),before_tax_amount:moneyAmountSchema.optional(),tax_amount:moneyAmountSchema.optional(),total_amount:moneyAmountSchema.optional(),vendor_name:optionalStaffTextSchema(120),purchase_date:dateOnlySchema,notes:optionalStaffTextSchema(2000),payment_method:maintenancePaymentMethodSchema.nullable().optional().default(null)}).strict().superRefine((value,context)=>{const hasBreakdown=value.before_tax_amount!==undefined||value.tax_amount!==undefined||value.total_amount!==undefined;if(hasBreakdown&&(value.before_tax_amount===undefined||value.tax_amount===undefined||value.total_amount===undefined)){context.addIssue({code:"custom",path:["before_tax_amount"],message:"Before tax, tax, and total are required together."});}if(!hasBreakdown&&value.amount===undefined){context.addIssue({code:"custom",path:["total_amount"],message:"Maintenance purchase total is required."});}const beforeTax=value.before_tax_amount!==undefined?moneyCents(value.before_tax_amount):value.amount!==undefined?moneyCents(value.amount):null;const tax=value.tax_amount!==undefined?moneyCents(value.tax_amount):value.amount!==undefined?0n:null;const total=value.total_amount!==undefined?moneyCents(value.total_amount):value.amount!==undefined?moneyCents(value.amount):null;if(beforeTax!==null&&tax!==null&&total!==null){if(beforeTax+tax!==total)context.addIssue({code:"custom",path:["total_amount"],message:"Total must match before tax plus tax."});if(value.amount!==undefined&&moneyCents(value.amount)!==total)context.addIssue({code:"custom",path:["amount"],message:"Amount must match before tax plus tax."});}});
function maintenancePurchaseWriterPayload(value:z.infer<typeof maintenancePurchaseBodySchema>){
  const amount=value.amount??value.total_amount;
  if(amount===undefined)throw new OperationalInputError();
  return{...value,amount};
}
const maintenancePurchaseBranchListSchema=z.object({branches:z.array(z.object({id:z.uuid(),name:z.string(),name_ar:z.string().nullable()}).strict()).max(500)}).strict();
const maintenancePurchaseAttachmentUploadSchema=z.object({original_name:z.string().max(180).optional().nullable(),mime_type:maintenancePurchaseReceiptMime,content_base64:z.string().min(1)}).strict();
const maintenancePurchaseUploadEnvelopeSchema=z.object({purchase:maintenancePurchaseBodySchema,attachments:z.array(maintenancePurchaseAttachmentUploadSchema).max(MAX_MAINTENANCE_PURCHASE_PHOTOS).default([])}).strict();
const maintenancePurchasePaymentBodySchema=z.object({reimbursement_note:optionalStaffTextSchema(500)}).strict();
const maintenancePurchaseHistoryQuerySchema=z.object({purchase_type:z.enum(["issue","general","all"]).default("all"),page:z.coerce.number().int().min(1).default(1),page_size:z.coerce.number().int().min(1).max(200).default(100)}).strict();
const maintenancePurchaseHistoryPageSchema=z.object({maintenance_purchases:z.array(managedMaintenancePurchaseRowSchema.extend({organization_id:z.uuid()}).omit({maintenance_user_id:true})).max(200),page:z.number().int().positive(),page_size:z.number().int().min(1).max(200),total_count:z.number().int().nonnegative(),has_more:z.boolean()}).strict();
function maintenancePurchaseCreateResultWasCreated(result:unknown){return typeof result==="object"&&result!==null&&"created"in result?(result as{created?:unknown}).created!==false:true;}
function maintenancePurchaseCreateResponsePayload(result:unknown){return typeof result==="object"&&result!==null&&"maintenance_purchase"in result?{maintenance_purchase:(result as{maintenance_purchase?:unknown}).maintenance_purchase}:result;}
function maintenancePurchaseLegacyMutationPayload(result:unknown){const parsed=maintenancePurchaseMutationSchema.parse(maintenancePurchaseCreateResponsePayload(result));const{reimbursed_by,...purchase}=parsed.maintenance_purchase;void reimbursed_by;return maintenancePurchaseLegacyMutationSchema.parse({maintenance_purchase:purchase});}
function maintenancePurchaseLegacyListPayload(result:unknown){const parsed=maintenancePurchaseListSchema.parse(result);return maintenancePurchaseLegacyListSchema.parse({maintenance_purchases:parsed.maintenance_purchases.map(({reimbursed_by,...purchase})=>{void reimbursed_by;return purchase;})});}
function maintenancePurchaseLegacyHistoryPayload(result:unknown){const parsed=managedMaintenancePurchaseListSchema.parse(result);return maintenancePurchaseLegacyHistoryListSchema.parse({maintenance_purchases:parsed.maintenance_purchases.map(({maintenance_user_id,reimbursed_by,...purchase})=>{void maintenance_user_id;void reimbursed_by;return purchase;})});}
type MaintenancePurchaseDiagnosticStage="request_parsing"|"auth_context"|"scope_resolution"|"evidence_validation"|"storage_upload"|"purchase_rpc"|"response_parse"|"storage_cleanup";
type MaintenancePurchaseDiagnosticOutcome="start"|"success"|"failure";
type MaintenancePurchaseDiagnosticErrorCategory="validation"|"authentication"|"authorization"|"rpc"|"storage"|"response"|"cleanup"|"unexpected";
type MaintenancePurchaseDiagnosticEvent={requestId?:string|null;stage:MaintenancePurchaseDiagnosticStage;outcome:MaintenancePurchaseDiagnosticOutcome;safeErrorCategory?:MaintenancePurchaseDiagnosticErrorCategory;safeCode?:string|null;undefinedObjectKind?:"function"|"operator"|null;undefinedIdentity?:string|null;durationMs?:number};
const MAINTENANCE_PURCHASE_DIAGNOSTIC_PREFIX="MAINTENANCE_PURCHASE_DIAGNOSTIC";
function safeMaintenanceUndefinedObject(safeCode:string|null,kind:"function"|"operator"|null|undefined,identity:string|null|undefined){
  if(safeCode!=="42883"||(kind!=="function"&&kind!=="operator")||typeof identity!=="string"||identity.length>200||!/^[-A-Za-z0-9_.$(),\[\] +*<>=~!@#%^&|?`/]+$/u.test(identity))return null;
  return{undefinedObjectKind:kind,undefinedIdentity:identity};
}
function logMaintenancePurchaseDiagnostic(event:MaintenancePurchaseDiagnosticEvent){
  const safeCode=event.safeCode&&/^(?:PGRST\d{3}|[0-9A-Z]{5}|[1-5]\d{2})$/.test(event.safeCode)?event.safeCode:null;
  const undefinedObject=safeMaintenanceUndefinedObject(safeCode,event.undefinedObjectKind,event.undefinedIdentity);
  const payload={timestamp:new Date().toISOString(),requestId:event.requestId??null,stage:event.stage,outcome:event.outcome,safeErrorCategory:event.safeErrorCategory??null,safeCode,undefinedObjectKind:undefinedObject?.undefinedObjectKind??null,undefinedIdentity:undefinedObject?.undefinedIdentity??null,durationMs:typeof event.durationMs==="number"&&Number.isFinite(event.durationMs)?event.durationMs:null};
  try{console.info(`${MAINTENANCE_PURCHASE_DIAGNOSTIC_PREFIX} ${JSON.stringify(payload)}`);}catch{/* Diagnostics must never affect a request. */}
}
function startMaintenancePurchaseDiagnosticStage(requestId:string,stage:MaintenancePurchaseDiagnosticStage){
  const startedAt=performance.now();let completed=false;
  logMaintenancePurchaseDiagnostic({requestId,stage,outcome:"start"});
  return(outcome:Exclude<MaintenancePurchaseDiagnosticOutcome,"start">,safeErrorCategory?:MaintenancePurchaseDiagnosticErrorCategory,safeCode?:string|null)=>{
    if(completed)return;completed=true;
    logMaintenancePurchaseDiagnostic({requestId,stage,outcome,safeErrorCategory,safeCode,durationMs:Math.round((performance.now()-startedAt)*100)/100});
  };
}
type MaintenanceIssueDiagnosticEvent={requestId?:string|null;action:"create_issue"|"update_status";expectedRevision?:number;stage:"storage_upload"|"rpc"|"attachment_lookup"|"response_parse"|"storage_cleanup";outcome:MaintenancePurchaseDiagnosticOutcome;safeCategory?:"stale_revision"|"unique_conflict"|"validation_check"|"lifecycle_conflict"|"invalid_transition"|"authorization"|"storage_failure"|"rpc_failure"|"attachment_failure"|"response_schema"|"cleanup_failure"|"unknown";safeCode?:string|null;undefinedObjectKind?:"function"|"operator"|null;undefinedIdentity?:string|null;durationMs?:number};
const MAINTENANCE_ISSUE_DIAGNOSTIC_PREFIX="MAINTENANCE_ISSUE_DIAGNOSTIC";
function logMaintenanceIssueDiagnostic(event:MaintenanceIssueDiagnosticEvent){
  const safeCode=event.safeCode&&/^(?:PGRST\d{3}|[0-9A-Z]{5}|[1-5]\d{2})$/.test(event.safeCode)?event.safeCode:null;
  const undefinedObject=safeMaintenanceUndefinedObject(safeCode,event.undefinedObjectKind,event.undefinedIdentity);
  const payload={timestamp:new Date().toISOString(),requestId:event.requestId??null,stage:event.stage==="rpc"?"create_rpc":event.stage,outcome:event.outcome,safeErrorCategory:event.safeCategory?(event.stage==="rpc"?"rpc":"response"):null,safeCode,undefinedObjectKind:undefinedObject?.undefinedObjectKind??null,undefinedIdentity:undefinedObject?.undefinedIdentity??null,durationMs:typeof event.durationMs==="number"&&Number.isFinite(event.durationMs)?event.durationMs:null};
  const submitPayload={requestId:event.requestId??null,action:event.action,stage:event.stage,status:event.outcome,safeCategory:event.safeCategory??null,...(event.action==="update_status"&&typeof event.expectedRevision==="number"?{expectedRevision:event.expectedRevision}:{})};
  try{
    if(event.action==="create_issue"&&(event.stage==="rpc"||event.stage==="response_parse"))console.info(`${MAINTENANCE_ISSUE_DIAGNOSTIC_PREFIX} ${JSON.stringify(payload)}`);
    console.info(`${event.outcome==="failure"?"MAINTENANCE_SUBMIT_FAILURE":"MAINTENANCE_SUBMIT_STAGE"} ${JSON.stringify(submitPayload)}`);
  }catch{/* Diagnostics must never affect a request. */}
}
const dailyAuditItemApiSchema=z.object({item_id:z.string().min(1).max(80),answer:z.enum(["not_checked","compliant","non_compliant"]),remark:z.string().max(4000)}).strict();
const dailyAuditBodySchema=z.object({business_date:dateOnlySchema,expected_revision:z.number().int().nonnegative().default(0),items:z.array(dailyAuditItemApiSchema).max(13)}).strict();
const dailyAuditResponseSchema=z.object({submission_id:z.uuid().nullable().optional(),branch_id:z.uuid(),business_date:dateOnlySchema,state:z.enum(["empty","draft","submitted"]).nullable(),revision:z.number().int().nonnegative().default(0),auditor_display_name:z.string().nullable().optional(),auditor_kind:z.enum(["manual_access_user","organization_manager_pin"]).nullable().optional(),submitted_at:z.string().nullable().optional(),updated_at:z.string().nullable().optional(),items:z.array(z.object({item_id:z.string(),item_number:z.number().int().optional(),answer:z.enum(["not_checked","compliant","non_compliant"]),remark:z.string()}).strict()).length(13)}).strict();
const emptyQuerySchema = z.object({}).strict();
const trainingMediaScopeQuerySchema=z.object({course:z.uuid(),version:z.uuid()}).strict();
const trainingMediaHeaderSchema=z.string().min(1).max(10000).transform((value)=>{
  try{return JSON.parse(Buffer.from(value,"base64url").toString("utf8")) as unknown;}catch{return null;}
}).pipe(trainingMediaMetadataSchema);
const trainingMediaReviewSchema=z.object({
  revision:z.number().int().positive(),
  decision:z.enum(["approved","rejected"]),
  rejection_reason:z.string().trim().min(1).max(500).nullable().optional(),
}).strict().superRefine((value,context)=>{
  if(value.decision==="rejected"&&!value.rejection_reason)context.addIssue({code:"custom",path:["rejection_reason"],message:"A rejection reason is required."});
  if(value.decision==="approved"&&value.rejection_reason)context.addIssue({code:"custom",path:["rejection_reason"],message:"Approval cannot include a rejection reason."});
});
const internalAdminOperationalTeamNameSchema = z.string().max(80).transform((value) => value.trim().replace(/\s+/gu, " ")).pipe(z.string().min(1).max(80));
const createInternalAdminBranchTeamStaffBodySchema = z.object({
  display_name: normalizedNameSchema,
  company_name: companyNameSchema,
  staff_code: staffCodeSchema,
  country_code: countryCodeSchema,
  primary_role: operationalRoleSchema,
  secondary_role: operationalRoleSchema.optional(),
}).strict().superRefine((value, context) => {
  if (value.secondary_role === value.primary_role) {
    context.addIssue({ code: "custom", path: ["secondary_role"], message: "Roles must be unique." });
  }
});
const changeInternalAdminOperationalTeamPrimarySupervisorBodySchema = z.object({
  destination_supervisor_user_id: z.uuid(),
  expected_current_primary_assignment_id: z.uuid(),
}).strict();
const assignInternalAdminOperationalTeamSupervisorBodySchema = z.object({
  destination_supervisor_user_id: z.uuid(),
  assignment_role: z.enum(["primary", "backup"]),
}).strict();
const trainingPublicationFingerprintSchema=z.string().regex(/^[0-9a-f]{64}$/);
const trainingPublicationSubmitSchema=z.object({expected_revision:z.number().int().nonnegative(),content_fingerprint:trainingPublicationFingerprintSchema,action_request_id:z.uuid()}).strict();
const trainingPublicationReviewSchema=z.object({submission_id:z.uuid(),expected_revision:z.number().int().nonnegative(),content_fingerprint:trainingPublicationFingerprintSchema,review_type:z.enum(["content","translation","internal_regulatory"]),locale:z.enum(["en","ar","id","hi","fil"]).nullable().default(null),decision:z.enum(["approved","rejected"]),reason:z.string().trim().min(1).max(1000).nullable().default(null),action_request_id:z.uuid()}).strict().superRefine((value,context)=>{
  if((value.review_type==="translation")!==Boolean(value.locale))context.addIssue({code:"custom",path:["locale"],message:"Locale does not match review type."});
  if((value.decision==="approved")!== (value.reason===null))context.addIssue({code:"custom",path:["reason"],message:"Reason does not match decision."});
});
const trainingPublicationRevokeSchema=z.object({submission_id:z.uuid(),review_type:z.enum(["content","translation","internal_regulatory"]),locale:z.enum(["en","ar","id","hi","fil"]).nullable().default(null),reason:z.string().trim().min(1).max(1000),action_request_id:z.uuid()}).strict().superRefine((value,context)=>{if((value.review_type==="translation")!==Boolean(value.locale))context.addIssue({code:"custom",path:["locale"],message:"Locale does not match review type."});});
const trainingStorageVerificationSchema=z.object({submission_id:z.uuid(),expected_revision:z.number().int().nonnegative(),content_fingerprint:trainingPublicationFingerprintSchema,action_request_id:z.uuid()}).strict();
const trainingPublicationRequestSchema=trainingStorageVerificationSchema.extend({verification_run_id:z.uuid()}).strict();
const trainingRetirementSchema=z.object({reason:z.string().trim().min(1).max(1000),action_request_id:z.uuid()}).strict();
const trainingProgramActivationSchema=z.object({action_request_id:z.uuid()}).strict();
const createInternalAdminBranchTeamBodySchema = z.object({
  team_name: internalAdminOperationalTeamNameSchema.optional(),
  company_name: companyNameSchema,
  branch_id: z.uuid(),
  supervisor_user_id: z.uuid().optional(),
  primary_supervisor_user_id: z.uuid().optional(),
  backup_supervisor_user_id: z.uuid().nullable().optional(),
  initial_staff: z.array(createInternalAdminBranchTeamStaffBodySchema).max(50).optional(),
}).strict().superRefine((value, context) => {
  const primarySupervisorUserId = value.primary_supervisor_user_id ?? value.supervisor_user_id;
  if (!primarySupervisorUserId) {
    context.addIssue({ code: "custom", path: ["primary_supervisor_user_id"], message: "Choose a primary supervisor." });
  }
  if (value.backup_supervisor_user_id && value.backup_supervisor_user_id === primarySupervisorUserId) {
    context.addIssue({ code: "custom", path: ["backup_supervisor_user_id"], message: "Choose a different backup supervisor." });
  }
});
const managedBranchTimezoneSchema = z.enum(["Asia/Riyadh", "Asia/Dubai", "UTC"]);
const branchCountryCodeSchema = z.enum(["SA", "AE"]);
const createBranchBodySchema = z.object({
  name: normalizedNameSchema,
  name_ar: optionalStaffTextSchema(120),
  code: branchCodeSchema,
  city: branchCitySchema,
  area: optionalDisplayNameSchema,
  address: optionalStaffTextSchema(240),
  timezone: managedBranchTimezoneSchema.default("Asia/Riyadh"),
  country_code: branchCountryCodeSchema.default("SA"),
  active: z.boolean().default(true),
}).strict();
const updateBranchBodySchema = z.object({
  name: normalizedNameSchema,
  name_ar: optionalStaffTextSchema(120),
  code: branchCodeSchema,
  city: branchCitySchema,
  area: optionalDisplayNameSchema,
  address: optionalStaffTextSchema(240),
  timezone: managedBranchTimezoneSchema,
  country_code: branchCountryCodeSchema,
}).strict();
const createOrganizationBodySchema = z.object({
  name: normalizedNameSchema,
  name_ar: optionalStaffTextSchema(120),
}).strict();
const updateOrganizationBodySchema = createOrganizationBodySchema;
const internalAdminLifecycleBodySchema = z.object({}).strict();
const setBranchWeeklyDayOffBodySchema = z.object({
  days_of_week: z.array(z.number().int().min(0).max(6)).max(7).refine(
    (days) => new Set(days).size === days.length,
    { message: "Duplicate weekdays are not allowed." },
  ),
  effective_from_business_date: dateOnlySchema.nullable().optional(),
  reason: optionalStaffTextSchema(240),
}).strict();
const createBranchClosureBodySchema = z.object({
  start_business_date: dateOnlySchema,
  end_business_date: dateOnlySchema,
  reason: optionalStaffTextSchema(240),
}).strict().refine(
  (value) => value.end_business_date >= value.start_business_date,
  { message: "Closure end date must be on or after start date." },
);
const reopenBranchClosureBodySchema = z.object({
  reopen_from_business_date: dateOnlySchema.nullable().optional(),
}).strict();
const operationalStaffListQuerySchema = z.object({
  page: z.coerce.number().int().min(1).max(1000000).default(1),
  page_size: z.coerce.number().int().min(1).max(50).default(20),
  search: z.string().trim().max(120).optional(),
  branch_id: z.uuid().optional(),
  supervisor_user_id: z.uuid().optional(),
  operational_role: operationalRoleSchema.optional(),
  employment_status: z.enum(["active", "inactive"]).optional(),
  date: dateOnlySchema.optional(),
}).strict();
const managedEmployeeTeamQuerySchema=z.object({branch_id:z.uuid().optional(),month:z.string().regex(/^\d{4}-(?:0[1-9]|1[0-2])$/)}).strict();
const managedPeopleDirectoryQuerySchema=z.object({
  branch_id:z.uuid().optional(),
  month:monthOnlySchema.optional(),
  search:z.string().trim().max(120).optional().transform(value=>value||undefined),
  code:z.string().trim().max(64).optional().transform(value=>value||undefined),
  include_supervisor_health_cards:z.enum(["true","false"]).optional().transform(value=>value==="true"),
}).strict();
const managedAnnualEvaluationQuerySchema=z.object({evaluation_year:z.coerce.number().int().min(2000).max(2200),branch_id:z.uuid().optional(),subject_type:annualEvaluationSubjectTypeSchema.optional(),subject_id:z.uuid().optional(),state:z.enum(["draft","submitted"]).optional()}).strict().refine(value=>(value.subject_type===undefined)===(value.subject_id===undefined));
const managedAnnualEvaluationDraftSchema=z.object({branch_id:z.uuid(),evaluation_year:z.number().int().min(2000).max(2200),subject_type:annualEvaluationSubjectTypeSchema,subject_id:z.uuid(),expected_revision:z.number().int().nonnegative(),scores:z.array(annualEvaluationScoreSchema).max(20)}).strict();
const managedAnnualEvaluationSubmitSchema=z.object({expected_revision:z.number().int().nonnegative()}).strict();
const managedMonthlySupervisorEvaluationQuerySchema=z.object({month:monthOnlySchema}).strict();
const managedMonthlySupervisorEvaluationDraftSchema=z.object({
  evaluation_month:monthOnlySchema,expected_revision:z.number().int().nonnegative(),
  scores:z.array(monthlySupervisorEvaluationScoreInputSchema).max(100),
}).strict();
const managedMonthlySupervisorEvaluationSubmitSchema=z.object({expected_revision:z.number().int().nonnegative()}).strict();
const supervisorPurchaseLogQuerySchema=z.object({date_from:dateOnlySchema.optional(),date_to:dateOnlySchema.optional()}).strict().refine((value)=>!value.date_from||!value.date_to||value.date_from<=value.date_to);
const purchasingPurchaseRequestQuerySchema = z.object({
  status: z.enum(["submitted", "processing", "purchased"]).optional(),
}).strict();
const purchasingPurchaseLogQuerySchema = z.object({
  branch_id: z.uuid().optional(),
  payment_status: purchaseLogPaymentStatusSchema.optional(),
  date_from: dateOnlySchema.optional(),
  date_to: dateOnlySchema.optional(),
  search: z.string().trim().min(1).max(120).optional(),
}).strict().refine((value) => !value.date_from || !value.date_to || value.date_from <= value.date_to);
const supervisorSupplierReceivingQuerySchema=z.object({date_from:dateOnlySchema.optional(),date_to:dateOnlySchema.optional()}).strict().refine((value)=>!value.date_from||!value.date_to||value.date_from<=value.date_to);
const managedPurchaseLogQuerySchema=z.object({branch_id:z.uuid().optional(),category:z.enum(["stationery","kitchen","equipment","food_item","other"]).optional(),payment_status:purchaseLogPaymentStatusSchema.optional(),date_from:dateOnlySchema.optional(),date_to:dateOnlySchema.optional()}).strict().refine((value)=>!value.date_from||!value.date_to||value.date_from<=value.date_to);
const managedSupplierReceivingQuerySchema=z.object({branch_id:z.uuid().optional(),category:supplierReceivingCategorySchema.optional(),supplier_id:z.uuid().optional(),date_from:dateOnlySchema.optional(),date_to:dateOnlySchema.optional()}).strict().refine((value)=>!value.date_from||!value.date_to||value.date_from<=value.date_to);
const managedMaintenanceIssueQuerySchema=z.object({branch_id:z.uuid().optional(),status:maintenanceIssueStatusSchema.optional(),priority:maintenanceIssuePrioritySchema.optional(),category:maintenanceIssueCategorySchema.optional(),date_from:dateOnlySchema.optional(),date_to:dateOnlySchema.optional()}).strict().refine((value)=>!value.date_from||!value.date_to||value.date_from<=value.date_to);
const maintenanceIssuePageQueryCommonShape = {
  status: maintenanceIssueStatusSchema.optional(),
  priority: maintenanceIssuePrioritySchema.optional(),
  category: maintenanceIssueCategorySchema.optional(),
  search: z.string().trim().min(1).max(120).optional(),
  date_from: dateOnlySchema.optional(),
  date_to: dateOnlySchema.optional(),
  cursor_created_at: z.string().datetime({ offset: true }).optional(),
  cursor_id: z.uuid().optional(),
  page_size: z.coerce.number().int().min(1).max(100).optional().default(25),
  include_counts: z.enum(["true", "false"]).optional().transform((value) => value === undefined ? true : value === "true"),
};
const hasValidDateRangeAndCursorPair = (value: {
  date_from?: string;
  date_to?: string;
  cursor_created_at?: string;
  cursor_id?: string;
  branch_id?: string;
  location_scope?: "branch" | "office";
}) => (!value.date_from || !value.date_to || value.date_from <= value.date_to)
  && ((value.cursor_created_at === undefined) === (value.cursor_id === undefined))
  && !(value.branch_id !== undefined && value.location_scope === "office");
const maintenanceIssuePageQuerySchema = z.object({
  ...maintenanceIssuePageQueryCommonShape,
  organization_id: z.uuid().optional(),
  branch_id: z.uuid().optional(),
  location_scope: maintenanceIssueLocationScopeSchema.optional(),
}).strict().refine(hasValidDateRangeAndCursorPair);
const supervisorMaintenanceIssuePageQuerySchema = z.object({
  ...maintenanceIssuePageQueryCommonShape,
}).strict().refine(hasValidDateRangeAndCursorPair);
const managedMaintenanceIssuePageQuerySchema = z.object({
  ...maintenanceIssuePageQueryCommonShape,
  branch_id: z.uuid().optional(),
  location_scope: maintenanceIssueLocationScopeSchema.optional(),
}).strict().refine(hasValidDateRangeAndCursorPair);
const managedMaintenancePurchaseQuerySchema=z.object({branch_id:z.uuid().optional(),issue_status:maintenanceIssueStatusSchema.optional(),payment_status:z.enum(["unpaid","reimbursed"]).optional(),vendor:z.string().trim().min(1).max(120).optional(),date_from:dateOnlySchema.optional(),date_to:dateOnlySchema.optional(),purchase_type:maintenancePurchaseTypeSchema.optional()}).strict().refine((value)=>!value.date_from||!value.date_to||value.date_from<=value.date_to);
const pinBodySchema = z.object({
  pin: z.string().regex(/^[0-9]{6}$/),
  pin_confirmation: z.string().regex(/^[0-9]{6}$/),
}).strict().refine((value) => value.pin === value.pin_confirmation);
const pinVerifySchema = z.object({
  branch_id: z.uuid(),
  pin: z.string().regex(/^[0-9]{4,8}$/),
}).strict();
const dailyAuditAccessCreateBodySchema = z.object({
  display_name: normalizedNameSchema,
  pin: z.string().regex(/^[0-9]{4,8}$/),
  pin_confirmation: z.string().regex(/^[0-9]{4,8}$/),
}).strict().refine((value) => value.pin === value.pin_confirmation);
const maintenanceAccessCreateBodySchema = z.object({
  display_name: normalizedNameSchema,
  pin: z.string().regex(/^[0-9]{4,8}$/),
  pin_confirmation: z.string().regex(/^[0-9]{4,8}$/),
}).strict().refine((value) => value.pin === value.pin_confirmation);
const maintenanceAccessVerifyBodySchema = z.object({
  organization: z.string().max(120).transform((value) => value.trim().replace(/\s+/gu, " ")).pipe(z.string().min(1).max(120)),
  display_name: normalizedNameSchema,
  pin: z.string().regex(/^[0-9]{4,8}$/),
}).strict();
const trainingOrganizationSlugSchema = z.string()
  .max(120)
  .transform((value) => value.trim().toLowerCase())
  .pipe(z.string().min(1).max(120).regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/));
const trainingPinSchema = z.string().regex(/^[0-9]{4,12}$/);
const trainingBranchAccessUpdateBodySchema = z.object({
  enabled: z.boolean(),
  pin: trainingPinSchema.optional(),
}).strict();
const trainingBranchAccessVerifyBodySchema = z.object({
  branch_id: z.uuid(),
  pin: trainingPinSchema,
}).strict();
const trainingBranchAccessLegacyVerifyBodySchema = trainingBranchAccessVerifyBodySchema.extend({
  organization_slug: trainingOrganizationSlugSchema,
}).strict();
const trainingEmployeeCodeSchema = z.string()
  .max(80)
  .transform((value) => value.trim())
  .pipe(z.string().min(1).max(80));
const trainingEmployeeSelectBodySchema = z.object({
  employee_code: trainingEmployeeCodeSchema,
}).strict();
const trainingEnrollmentIdSchema=z.uuid();
const trainingProgramCourseIdSchema=z.uuid();
const trainingLessonIdSchema=z.uuid();
const trainingAttemptIdSchema=z.uuid();
const trainingProgressEmptyBodySchema=z.object({}).strict();
const trainingQuizStartBodySchema=z.object({locale:z.enum(["en","ar","id","hi","fil"]),idempotency_key:z.uuid()}).strict();
const trainingQuizAnswerBodySchema=z.object({question_key:z.string().min(1).max(120).regex(/^[a-z0-9]+(?:[a-z0-9-]*[a-z0-9])?$/),option_key:z.string().min(1).max(40).regex(/^[a-z0-9]+(?:[a-z0-9_-]*[a-z0-9])?$/)}).strict();
const trainingQuizSubmitBodySchema=z.object({idempotency_key:z.uuid(),answers:z.array(trainingQuizAnswerBodySchema).length(27)}).strict().superRefine((value,context)=>{
  if(new Set(value.answers.map(answer=>answer.question_key)).size!==27)context.addIssue({code:"custom",path:["answers"],message:"Question answers must be unique."});
});
const trainingLearnerLoginBodySchema = z.object({
  employee_code: trainingEmployeeCodeSchema,
  personal_pin: trainingPinSchema,
}).strict();
const trainingCredentialScopeQuerySchema = z.object({
  branch_id: z.uuid(),
}).strict();
const trainingCredentialStoreBodySchema = z.object({
  branch_id: z.uuid(),
  pin: trainingPinSchema,
  pin_confirmation: trainingPinSchema,
}).strict().refine((value) => value.pin === value.pin_confirmation, {
  path: ["pin_confirmation"],
  message: "PIN values must match.",
});
const trainingCredentialRevokeBodySchema = z.object({
  branch_id: z.uuid(),
}).strict();
const DAILY_AUDIT_COOKIE_PATH = "/api/daily-audit";
const MAINTENANCE_ACCESS_COOKIE_PATH = "/maintenance";
const TRAINING_ACCESS_COOKIE_PATH = "/";
const LEGACY_TRAINING_ACCESS_COOKIE_PATH = "/training";
const TRAINING_LEARNER_SESSION_COOKIE = "training_learner_session";
export function serializeDailyAuditGrantCookie(
  value: string,
  nodeEnv: BackendConfig["nodeEnv"],
  maxAge: number,
) {
  return `audit_access=${value}; Max-Age=${maxAge}; Path=${DAILY_AUDIT_COOKIE_PATH}; HttpOnly; SameSite=Strict${nodeEnv === "production" ? "; Secure" : ""}`;
}
export function serializeMaintenanceAccessCookie(
  value: string,
  nodeEnv: BackendConfig["nodeEnv"],
  maxAge: number,
) {
  return `maintenance_access=${value}; Max-Age=${maxAge}; Path=${MAINTENANCE_ACCESS_COOKIE_PATH}; HttpOnly; SameSite=Strict${nodeEnv === "production" ? "; Secure" : ""}`;
}
function serializeTrainingAccessCookieForPath(
  value: string,
  nodeEnv: BackendConfig["nodeEnv"],
  maxAge: number,
  path: string,
) {
  return `training_access=${value}; Max-Age=${maxAge}; Path=${path}; HttpOnly; SameSite=Strict${nodeEnv === "production" ? "; Secure" : ""}`;
}
export function serializeTrainingAccessCookie(
  value: string,
  nodeEnv: BackendConfig["nodeEnv"],
  maxAge: number,
) {
  return serializeTrainingAccessCookieForPath(value, nodeEnv, maxAge, TRAINING_ACCESS_COOKIE_PATH);
}
function serializeTrainingAccessCookieHeaders(
  value: string,
  nodeEnv: BackendConfig["nodeEnv"],
  maxAge: number,
) {
  return [
    serializeTrainingAccessCookie(value, nodeEnv, maxAge),
    serializeTrainingAccessCookieForPath("", nodeEnv, 0, LEGACY_TRAINING_ACCESS_COOKIE_PATH),
  ];
}
function setTrainingAccessCookie(response: Response, value: string, nodeEnv: BackendConfig["nodeEnv"], maxAge: number) {
  response.setHeader("Set-Cookie", serializeTrainingAccessCookieHeaders(value, nodeEnv, maxAge));
}
export function serializeTrainingLearnerSessionCookie(
  value: string,
  nodeEnv: BackendConfig["nodeEnv"],
  maxAge: number,
) {
  return `${TRAINING_LEARNER_SESSION_COOKIE}=${value}; Max-Age=${maxAge}; Path=/; HttpOnly; SameSite=Strict; Priority=High${nodeEnv === "production" ? "; Secure" : ""}`;
}
function setTrainingLearnerSessionCookie(response: Response, value: string, nodeEnv: BackendConfig["nodeEnv"], maxAge: number) {
  response.setHeader("Set-Cookie", serializeTrainingLearnerSessionCookie(value, nodeEnv, maxAge));
}
function readCookie(header: string | undefined, name: string) {
  if (!header) return null;
  for (const part of header.split(";")) {
    const [rawKey, ...rawValue] = part.trim().split("=");
    if (rawKey === name) return rawValue.join("=") || "";
  }
  return null;
}
function trainingLearnerTokenDigest(token: string) {
  return createHash("sha256").update(token, "utf8").digest("hex");
}
const userListQuerySchema = z.object({
  page: z.coerce.number().int().min(1).max(1000000).default(1),
  page_size: z.coerce.number().int().min(1).max(50).default(20),
  search: z.string().trim().max(120).optional(),
  role: z.enum(["staff", "branch_manager"]).optional(),
  branch_id: z.uuid().optional(),
  lifecycle: z.enum(["active", "password_change_required", "disabled"]).optional(),
}).strict();
const passwordChangeBodySchema = z
  .object({
    current_password: z.string().min(1).max(128),
    new_password: z.string().min(6).max(128),
  })
  .strict()
  .refine((value) => value.current_password !== value.new_password);
const supervisorTeamAssignmentBodySchema = z.object({
  operational_team_id: z.uuid(),
  assignment_role: z.enum(["primary", "backup"]),
}).strict();
function rejectDuplicateSupervisorTeamAssignments(
  value: { supervisor_team_assignments: Array<{ operational_team_id: string }> },
  context: z.RefinementCtx,
) {
  const ids = value.supervisor_team_assignments.map((assignment) => assignment.operational_team_id);
  if (new Set(ids).size !== ids.length) {
    context.addIssue({
      code: "custom",
      path: ["supervisor_team_assignments"],
      message: "Duplicate operational team assignments are not allowed.",
    });
  }
}
function rejectDuplicateBranchIds(value: { branch_ids: string[] }, context: z.RefinementCtx) {
  if (new Set(value.branch_ids).size !== value.branch_ids.length) {
    context.addIssue({
      code: "custom",
      path: ["branch_ids"],
      message: "Duplicate branch IDs are not allowed.",
    });
  }
}
const baseProvisioningFields = {
  full_name: z
    .string()
    .max(120)
    .transform((value) => value.trim().replace(/\s+/g, " "))
    .pipe(z.string().min(1).max(120)),
  full_name_ar: optionalDisplayNameSchema,
  email: z
    .string()
    .trim()
    .toLowerCase()
    .max(254)
    .pipe(z.email()),
  temporary_password: z.string().min(6).max(128),
  branch_ids: z.array(z.uuid()).min(1).max(50),
} as const;
const baseProvisioningBodySchema = z.object(baseProvisioningFields).strict().superRefine(rejectDuplicateBranchIds);
const provisioningBodySchema = z.object({
  ...baseProvisioningFields,
  person_code: optionalStaffTextSchema(80),
  phone_number: optionalStaffTextSchema(40),
  country_code: countryCodeSchema,
  iqama_number: optionalStaffTextSchema(80),
  iqama_expiry_date: optionalDateOnlySchema,
  supervisor_team_assignments: z.array(supervisorTeamAssignmentBodySchema).max(50).default([]),
}).strict().superRefine((value, context) => {
  rejectDuplicateBranchIds(value, context);
  rejectDuplicateSupervisorTeamAssignments(value, context);
});
const supervisorProfileBodySchema = z.object({
  full_name: normalizedNameSchema,
  full_name_ar: optionalDisplayNameSchema,
  person_code: optionalStaffTextSchema(80),
  phone_number: optionalStaffTextSchema(40),
  country_code: countryCodeSchema,
  iqama_number: optionalStaffTextSchema(80),
  iqama_expiry_date: optionalDateOnlySchema,
}).strict();
const supervisorAccessTransferBodySchema = z.object({
  expected_branch_id: z.uuid(),
  target_branch_id: z.uuid(),
}).strict();
const maintenanceUserBodySchema = z
  .object({
    full_name: normalizedNameSchema,
    full_name_ar: optionalDisplayNameSchema,
    email: z
      .string()
      .trim()
      .toLowerCase()
      .max(254)
      .pipe(z.email()),
    temporary_password: z.string().min(6).max(128),
  })
  .strict();
const purchasingUserBodySchema = maintenanceUserBodySchema;
const trainingAccountBodySchema = z.object({
  account_name: normalizedNameSchema,
  email: z.string().trim().toLowerCase().max(254).pipe(z.email()),
  temporary_password: z.string().min(6).max(128),
  branch_ids: z.array(z.uuid()).min(1).max(50),
  active: z.boolean().default(true),
}).strict().superRefine(rejectDuplicateBranchIds);
const trainingAccountUpdateBodySchema = z.object({
  account_name: normalizedNameSchema,
  branch_ids: z.array(z.uuid()).min(1).max(50),
  active: z.boolean(),
}).strict().superRefine(rejectDuplicateBranchIds);
const trainingAccountPasswordResetBodySchema = z.object({
  temporary_password: z.string().min(6).max(128),
}).strict();
const accessAssignmentQuerySchema = z.object({
  branch_id: z.uuid().optional(),
  access_type: z.enum(["supervisor", "training_supervisor"]).optional(),
  status: z.enum(["active", "suspended", "revoked", "unassigned"]).optional(),
}).strict();
const grantTrainingSupervisorBodySchema = z.object({
  user_id: z.uuid(),
  branch_ids: z.array(z.uuid()).min(1).max(50),
}).strict().superRefine(rejectDuplicateBranchIds);
const reassignTrainingSupervisorBodySchema = z.object({
  branch_ids: z.array(z.uuid()).min(1).max(50),
}).strict().superRefine(rejectDuplicateBranchIds);
const reactivateTrainingSupervisorBodySchema = z.object({
  branch_ids: z.array(z.uuid()).min(1).max(50).optional(),
}).strict().superRefine((val, ctx) => {
  if (val.branch_ids) rejectDuplicateBranchIds({ branch_ids: val.branch_ids }, ctx);
});
const transitionAccessRoleBodySchema = z.object({
  user_id: z.uuid(),
  expected_source_role: z.enum(["supervisor", "training_supervisor"]),
  destination_role: z.enum(["supervisor", "training_supervisor"]),
  branch_ids: z.array(z.uuid()).min(1).max(50),
  supervisor_team_assignments: z.array(supervisorTeamAssignmentBodySchema).max(50).optional(),
}).strict().superRefine(rejectDuplicateBranchIds).refine(
  (data) => data.expected_source_role !== data.destination_role,
  {
    message: "expected_source_role and destination_role must be different.",
    path: ["destination_role"],
  },
);
const organizationManagerBodySchema = maintenanceUserBodySchema.extend({
  full_name_ar: optionalDisplayNameSchema,
}).strict();
const existingUserGrantBodySchema = z.object({
  email: z.string().trim().toLowerCase().max(254).pipe(z.email()),
}).strict();
const existingSupervisorGrantBodySchema = existingUserGrantBodySchema.extend({
  branch_ids: z.array(z.uuid()).min(1).max(50),
  supervisor_team_assignments: z.array(supervisorTeamAssignmentBodySchema).max(50).default([]),
}).strict().superRefine((value, context) => {
  if (new Set(value.branch_ids).size !== value.branch_ids.length) {
    context.addIssue({
      code: "custom",
      path: ["branch_ids"],
      message: "Duplicate branch IDs are not allowed.",
    });
  }
  rejectDuplicateSupervisorTeamAssignments(value, context);
});
const reactivateAccessBodySchema = z.object({ active: z.literal(true) }).strict();
const reactivateSupervisorAccessBodySchema = reactivateAccessBodySchema.extend({ branch_id: z.uuid() }).strict();
const supervisorOperationalRecoveryBodySchema = z.object({
  branch_ids: z.array(z.uuid()).min(1).max(50),
  historical_assignment_ids: z.array(z.uuid()).max(100),
}).strict();
const supervisorClassificationBodySchema = z.object({
  classification: z.enum(["supervisor", "training_supervisor"]),
}).strict();
const supervisorDemotionBodySchema = z.object({
  destination_branch_id: z.uuid(),
  destination_team_id: z.uuid(),
  operational_roles: z.array(operationalRoleSchema).min(1).max(2),
  expected_active_branch_ids: z.array(z.uuid()).min(1).max(50),
  expected_active_supervisor_assignment_ids: z.array(z.uuid()).max(100),
  replacement_primary_supervisor_user_id: z.uuid().nullable().optional(),
}).strict().superRefine((value, context) => {
  if (new Set(value.operational_roles).size !== value.operational_roles.length) {
    context.addIssue({ code: "custom", path: ["operational_roles"], message: "Duplicate roles are not allowed." });
  }
  if (new Set(value.expected_active_branch_ids).size !== value.expected_active_branch_ids.length) {
    context.addIssue({ code: "custom", path: ["expected_active_branch_ids"], message: "Duplicate branches are not allowed." });
  }
  if (new Set(value.expected_active_supervisor_assignment_ids).size !== value.expected_active_supervisor_assignment_ids.length) {
    context.addIssue({ code: "custom", path: ["expected_active_supervisor_assignment_ids"], message: "Duplicate assignments are not allowed." });
  }
});

const checklistTypeSchema=z.enum(["kitchen_opening","foh_opening","staff_hygiene"]);
const supervisorChecklistTypeSchema=z.enum(["kitchen_opening","foh_opening","staff_hygiene","oil_tracking","cold_storage","sales_tracking","daily_audit","purchase_log","supplier_receiving","financial_closing"]);
const managementIssueChecklistTypeSchema=z.enum(["kitchen_opening","foh_opening","staff_hygiene","oil_tracking","cold_storage","sales_tracking"]);
const managementReportChecklistTypeSchema=z.enum(["kitchen_opening","foh_opening","staff_hygiene","oil_tracking","cold_storage","sales_tracking","daily_audit","financial_closing"]);
const openingTypeSchema=z.enum(["kitchen_opening","foh_opening"]);
const openingAnswerSchema=z.object({item_id:z.string().min(1).max(80),answer:z.enum(["not_checked","completed","issue_found"]),remark:z.string().max(2000),evidence_id:z.uuid().nullable()}).strict().superRefine((value,context)=>{
  if(value.answer==="issue_found"&&(!value.evidence_id||!value.remark.trim()))context.addIssue({code:"custom",message:"Issue evidence is required."});
  if(value.answer!=="issue_found"&&value.evidence_id)context.addIssue({code:"custom",message:"Evidence is not allowed."});
});
const openingBodySchema=z.object({checklist_type:openingTypeSchema,expected_revision:z.number().int().nonnegative().default(0),answers:z.array(openingAnswerSchema).min(1).max(18)}).strict();
const hygieneRowSchema=z.object({staff_id:z.uuid(),uniform:z.enum(["pass","issue"]),fingernails:z.enum(["pass","issue"]),hair:z.enum(["pass","issue"]),facial_hair:z.enum(["pass","issue"]),remark:z.string().max(2000)}).strict();
const hygieneBodySchema=z.object({checklist_type:z.literal("staff_hygiene"),operational_team_id:z.uuid(),staff:z.array(hygieneRowSchema).max(500)}).strict();
const hygieneDraftRowSchema=hygieneRowSchema.extend({uniform:z.enum(["pending","pass","issue"]),fingernails:z.enum(["pending","pass","issue"]),hair:z.enum(["pending","pass","issue"]),facial_hair:z.enum(["pending","pass","issue"])}).strict();
const hygieneDraftBodySchema=z.object({checklist_type:z.literal("staff_hygiene"),operational_team_id:z.uuid(),expected_revision:z.number().int().nonnegative(),staff:z.array(hygieneDraftRowSchema).max(500)}).strict();
const oilStatusInputSchema=z.enum(["pending","new_oil","filtered_oil","new-oil","filtered-oil"]).transform(value=>value.replace(/-/g,"_") as "pending"|"new_oil"|"filtered_oil");
const oilCheckInputSchema=z.enum(["pending","pass","fail"]);
const oilNumberInputSchema=z.union([z.number(),z.string().trim().max(40),z.null()]).optional();
const oilTextInputSchema=z.string().max(2000).optional().nullable().transform(value=>value??"");
const oilRowInputSchema=z.object({
  id:z.string().min(1).max(80).optional(),
  fryerId:z.string().min(1).max(80).optional(),
  fryer_id:z.string().min(1).max(80).optional(),
  label:z.string().min(1).max(120).optional(),
  fryerLabelSnapshot:z.string().min(1).max(120).optional(),
  fryer_label_snapshot:z.string().min(1).max(120).optional(),
  shortLabel:z.string().min(1).max(40).optional(),
  fryerShortLabelSnapshot:z.string().min(1).max(40).optional(),
  fryer_short_label_snapshot:z.string().min(1).max(40).optional(),
  inUseToday:z.boolean().optional(),
  in_use_today:z.boolean().optional(),
  oilStatus:oilStatusInputSchema.optional(),
  oil_status:oilStatusInputSchema.optional(),
  openingTemperatureC:oilNumberInputSchema,
  opening_temperature_c:oilNumberInputSchema,
  temperature:oilNumberInputSchema,
  openingStatus:oilCheckInputSchema.optional(),
  opening_status:oilCheckInputSchema.optional(),
  openingNote:oilTextInputSchema,
  opening_note:oilTextInputSchema,
  closingTpmPercent:oilNumberInputSchema,
  closing_tpm_percent:oilNumberInputSchema,
  closingTpm:oilNumberInputSchema,
  closingNote:oilTextInputSchema,
  closing_note:oilTextInputSchema,
}).strict().transform((value,context)=>{
  const fryerId=value.fryer_id??value.fryerId??value.id;
  const label=value.fryer_label_snapshot??value.fryerLabelSnapshot??value.label;
  const shortLabel=value.fryer_short_label_snapshot??value.fryerShortLabelSnapshot??value.shortLabel;
  if(!fryerId)context.addIssue({code:"custom",path:["fryerId"],message:"Fryer ID is required."});
  if(!label)context.addIssue({code:"custom",path:["label"],message:"Fryer label is required."});
  if(!shortLabel)context.addIssue({code:"custom",path:["shortLabel"],message:"Fryer short label is required."});
  return {
    fryer_id:fryerId??"",
    fryer_label_snapshot:label??"",
    fryer_short_label_snapshot:shortLabel??"",
    in_use_today:value.in_use_today??value.inUseToday??false,
    oil_status:value.oil_status??value.oilStatus??"pending",
    opening_temperature_c:value.opening_temperature_c??value.openingTemperatureC??value.temperature??null,
    opening_status:value.opening_status??value.openingStatus??"pending",
    opening_note:value.opening_note??value.openingNote??"",
    closing_tpm_percent:value.closing_tpm_percent??value.closingTpmPercent??value.closingTpm??null,
    closing_note:value.closing_note??value.closingNote??"",
  };
});
const oilTrackingBodySchema=z.object({expected_revision:z.number().int().nonnegative().default(0),rows:z.array(oilRowInputSchema).max(50)}).strict();
const coldSlotSchema=z.string().regex(/^(?:(?:[01][0-9]|2[0-3])(?::[0-5][0-9])?)$/).transform(value=>value.includes(":")?value:`${value}:00`);
const coldPersistedSlotSchema=z.union([z.string().regex(/^(?:[01][0-9]|2[0-3]):[0-5][0-9]$/),z.enum(["3:00","8:00"])]);
const coldNumberInputSchema=z.union([z.number(),z.string().trim().max(40),z.null()]).optional();
const coldTextInputSchema=z.string().max(2000).optional().nullable().transform(value=>value??"");
const coldEquipmentInputSchema=z.object({
  id:z.string().min(1).max(80).optional(),
  equipmentId:z.string().min(1).max(80).optional(),
  equipment_id:z.string().min(1).max(80).optional(),
  equipmentCode:z.union([coldStorageEquipmentCodeSchema,z.null()]).optional(),
  equipment_code:z.union([coldStorageEquipmentCodeSchema,z.null()]).optional(),
  name:z.string().min(1).max(120).optional(),
  equipmentName:z.string().min(1).max(120).optional(),
  equipment_name:z.string().min(1).max(120).optional(),
  type:z.enum(["refrigerator","freezer"]).optional(),
  equipmentType:z.enum(["refrigerator","freezer"]).optional(),
  equipment_type:z.enum(["refrigerator","freezer"]).optional(),
  active:z.boolean().optional(),
}).strict().transform((value,context)=>{
  const equipmentId=value.equipment_id??value.equipmentId??value.id;
  const equipmentCode=value.equipment_code??value.equipmentCode??null;
  const equipmentName=value.equipment_name??value.equipmentName??value.name;
  const equipmentType=value.equipment_type??value.equipmentType??value.type;
  if(!equipmentId)context.addIssue({code:"custom",path:["equipmentId"],message:"Equipment ID is required."});
  if(!equipmentName)context.addIssue({code:"custom",path:["equipmentName"],message:"Equipment name is required."});
  if(!equipmentType)context.addIssue({code:"custom",path:["equipmentType"],message:"Equipment type is required."});
  return {equipment_id:equipmentId??"",equipment_code:equipmentCode,equipment_name:equipmentName??"",equipment_type:equipmentType??"refrigerator",active:value.active??true};
});
const coldReadingInputSchema=z.object({
  equipmentId:z.string().min(1).max(80).optional(),
  equipment_id:z.string().min(1).max(80).optional(),
  slot:coldSlotSchema.optional(),
  temperatureC:coldNumberInputSchema,
  temperature_c:coldNumberInputSchema,
  status:z.enum(["pending","pass","fail"]).optional(),
  correctiveAction:coldTextInputSchema,
  corrective_action:coldTextInputSchema,
}).strict().transform((value,context)=>{
  const equipmentId=value.equipment_id??value.equipmentId;
  if(!equipmentId)context.addIssue({code:"custom",path:["equipmentId"],message:"Equipment ID is required."});
  if(!value.slot)context.addIssue({code:"custom",path:["slot"],message:"Slot is required."});
  return {
    equipment_id:equipmentId??"",
    slot:value.slot??"12:00",
    temperature_c:value.temperature_c??value.temperatureC??null,
    status:value.status??"pending",
    corrective_action:value.corrective_action??value.correctiveAction??"",
  };
});
const coldStorageBodySchema=z.object({expected_revision:z.number().int().nonnegative().default(0),equipment:z.array(coldEquipmentInputSchema).max(100),readings:z.array(coldReadingInputSchema).max(4800)}).strict();
const financialClosingItemKeySchema=z.enum(["sales_closing","collections","exceptions","purchases","transfers","production","waste","petty_cash","pending_documents","exception_escalation"]);
const financialClosingStatusSchema=z.enum(["completed","not_completed","not_applicable"]);
const financialClosingItemInputSchema=z.object({
  item_key:financialClosingItemKeySchema,
  status:financialClosingStatusSchema.nullable().optional(),
  reason:z.string().max(2000).optional().nullable().transform(value=>value??""),
  follow_up:z.string().max(2000).optional().nullable().transform(value=>value??""),
}).strict();
const financialClosingBodySchema=z.object({expected_revision:z.number().int().nonnegative().default(0),items:z.array(financialClosingItemInputSchema).max(10)}).strict();
const coldStorageEquipmentMasterTypeSchema=z.enum(["refrigerator","freezer"]);
const coldStorageEquipmentMasterBodySchema=z.object({
  equipment_code:coldStorageEquipmentCodeSchema,
  name:normalizedNameSchema,
  equipment_type:coldStorageEquipmentMasterTypeSchema,
}).strict();
const coldStorageEquipmentMasterUpdateBodySchema=z.object({equipment_code:coldStorageEquipmentCodeSchema,name:normalizedNameSchema,equipment_type:coldStorageEquipmentMasterTypeSchema}).strict();
const coldStorageEquipmentMasterSchema=z.object({
  id:z.uuid(),
  branch_id:z.uuid(),
  equipment_code:z.string().min(1).max(24).nullable(),
  name:z.string().min(1).max(120),
  equipment_type:coldStorageEquipmentMasterTypeSchema,
  active:z.boolean(),
  updated_at:z.string(),
}).strict();
const coldStorageEquipmentMasterListSchema=z.object({
  equipment:z.array(coldStorageEquipmentMasterSchema).max(100),
}).strict();
const coldStorageEquipmentMasterMutationSchema=z.object({
  equipment:coldStorageEquipmentMasterSchema,
}).strict();
const salesTrackingDecimalInputSchema=z.union([
  z.number().finite().nonnegative(),
  z.string().trim().max(40).regex(/^(?:0|[1-9][0-9]*)(?:\.[0-9]+)?$/),
]).transform(value=>typeof value==="number"?String(value):value);
const salesTrackingRefundInputSchema=z.union([
  z.number().finite().nonnegative().multipleOf(0.01),
  z.string().trim().max(40).regex(/^(?:0|[1-9][0-9]*)(?:\.[0-9]{1,2})?$/),
]).optional().default("0").transform(value=>typeof value==="number"?value.toFixed(2):value);
const salesTrackingTextSchema=z.string().max(2000).optional().nullable().transform(value=>value??"");
const salesTrackingSalesRowInputSchema=z.object({
  entry_date:dateOnlySchema,
  actual_cash:salesTrackingDecimalInputSchema,
  actual_credit:salesTrackingDecimalInputSchema,
  pos_cash:salesTrackingDecimalInputSchema,
  pos_credit:salesTrackingDecimalInputSchema,
  online_delivery:salesTrackingDecimalInputSchema,
  refund_total:salesTrackingRefundInputSchema,
  online_amounts:z.array(z.object({
    provider_id:z.uuid(),
    amount:salesTrackingDecimalInputSchema,
  }).strict()).max(200).optional().default([]),
  remarks:salesTrackingTextSchema,
}).strict().superRefine((value,context)=>{
  const providerIds=value.online_amounts.map((amount)=>amount.provider_id);
  if(new Set(providerIds).size!==providerIds.length)context.addIssue({code:"custom",path:["online_amounts"],message:"Duplicate provider IDs are not allowed."});
  const online=value.online_amounts.length?value.online_amounts.reduce((total,amount)=>total+Number(amount.amount),0):Number(value.online_delivery);
  const gross=Number(value.actual_cash)+Number(value.actual_credit)+online;
  if(Number(value.refund_total)>gross)context.addIssue({code:"custom",path:["refund_total"],message:"Refund cannot exceed gross sales."});
}).transform((value)=>value.online_amounts.length?{
  ...value,
  online_delivery:String(Math.round(value.online_amounts.reduce((total,amount)=>total+Number(amount.amount),0)*100)/100),
}:value);
const salesTrackingDenominationsSchema=z.object({
  "1":z.number().int().nonnegative(),
  "2":z.number().int().nonnegative(),
  "5":z.number().int().nonnegative(),
  "10":z.number().int().nonnegative(),
  "20":z.number().int().nonnegative(),
  "50":z.number().int().nonnegative(),
  "100":z.number().int().nonnegative(),
  "200":z.number().int().nonnegative(),
  "500":z.number().int().nonnegative(),
}).strict();
const salesTrackingCashRowInputSchema=z.object({
  entry_date:dateOnlySchema,
  denominations:salesTrackingDenominationsSchema,
  remaining_cash:salesTrackingDecimalInputSchema,
  remarks:salesTrackingTextSchema,
}).strict();
const salesTrackingPeriodSchema=z.enum(["middle_shift","closing_shift"]);
const salesTrackingTotalsSchema=z.object({actual_cash:z.union([z.number(),z.string()]),actual_credit:z.union([z.number(),z.string()]),pos_cash:z.union([z.number(),z.string()]),pos_credit:z.union([z.number(),z.string()]),online_delivery:z.union([z.number(),z.string()]),actual_total:z.union([z.number(),z.string()]),gross_sales:z.union([z.number(),z.string()]),refund_total:z.union([z.number(),z.string()]),net_sales:z.union([z.number(),z.string()]),pos_total:z.union([z.number(),z.string()]),variance:z.union([z.number(),z.string()]),cash_total:z.union([z.number(),z.string()]),remaining_cash:z.union([z.number(),z.string()])}).strict();
const salesTrackingPhotoResponseSchema=z.object({id:z.uuid(),original_filename:z.string(),mime_type:z.enum(["image/jpeg","image/png","image/webp"]),size_bytes:z.number().int().positive().max(MAX_SALES_TRACKING_PHOTO_BYTES),created_at:z.string(),signed_url:z.string().nullable(),display_order:z.number().int().min(1).max(3).optional()}).strict();
const salesTrackingPhotoQuerySchema=z.object({business_date:dateOnlySchema,expected_revision:z.coerce.number().int().nonnegative()}).strict();
const salesTrackingPhotoDeleteBodySchema=z.object({expected_revision:z.number().int().nonnegative()}).strict();
const salesTrackingPhotoIntentBodySchema=z.object({business_date:dateOnlySchema,report_id:z.uuid().nullable(),expected_revision:z.number().int().nonnegative(),mime_type:z.enum(["image/jpeg","image/png","image/webp"]),original_filename:z.string().min(1).max(180),size_bytes:z.number().int().positive().max(MAX_SALES_TRACKING_PHOTO_BYTES),replacement_attachment_id:z.uuid().nullable().optional()}).strict();
const salesTrackingPhotoFinalizeBodySchema=z.object({business_date:dateOnlySchema,expected_revision:z.number().int().nonnegative(),mime_type:z.enum(["image/jpeg","image/png","image/webp"]),original_filename:z.string().min(1).max(180),size_bytes:z.number().int().positive().max(MAX_SALES_TRACKING_PHOTO_BYTES),replacement_attachment_id:z.uuid().nullable().optional()}).strict();
const salesTrackingCurrentQuerySchema=z.object({business_date:dateOnlySchema.optional()}).strict();
const salesTrackingBodySchema=z.object({
  business_date:dateOnlySchema.optional(),
  expected_revision:z.number().int().nonnegative().default(0),
  entry_period:salesTrackingPeriodSchema,
  sales_rows:z.array(salesTrackingSalesRowInputSchema).length(1),
  cash_rows:z.array(salesTrackingCashRowInputSchema).length(1),
}).strict();
const salesTrackingSubmitBodySchema=z.object({business_date:dateOnlySchema.optional(),expected_revision:z.number().int().nonnegative()}).strict();
const salesTrackingOnlineProviderBodySchema=z.object({name:normalizedNameSchema}).strict();
const salesTrackingOnlineProviderSchema=z.object({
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
const salesTrackingOnlineProviderListSchema=z.object({
  providers:z.array(salesTrackingOnlineProviderSchema).max(200),
}).strict();
const salesTrackingOnlineProviderMutationSchema=z.object({
  provider:salesTrackingOnlineProviderSchema,
}).strict();
const salesTrackingOnlineAmountSchema=z.object({id:z.uuid().optional(),provider_id:z.uuid(),provider_name:z.string(),amount:z.union([z.number(),z.string()])}).strict();
const inventoryDecimalInputSchema=z.union([
  z.number().finite().nonnegative(),
  z.string().trim().max(40).regex(/^(?:0|[1-9][0-9]*)(?:\.[0-9]+)?$/),
]).transform(value=>typeof value==="number"?String(value):value);
const inventoryLabelSnapshotInputSchema=z.string().trim().max(120).optional().nullable().transform((value)=>value?.trim()||null);
const inventoryBeefRowInputSchema=z.object({
  production_date:dateOnlySchema,
  russian_kg:inventoryDecimalInputSchema,
  australian_kg:inventoryDecimalInputSchema,
  fat_kg:inventoryDecimalInputSchema,
  ready_patty:inventoryDecimalInputSchema,
  hunch_sauce_kg:inventoryDecimalInputSchema,
  wastage_grams:inventoryDecimalInputSchema,
  russian_label_snapshot:inventoryLabelSnapshotInputSchema,
  australian_label_snapshot:inventoryLabelSnapshotInputSchema,
  hunch_sauce_label_snapshot:inventoryLabelSnapshotInputSchema,
}).strict();
const inventoryUsageValueSchema=z.record(z.string().regex(/^(?:[1-9]|[12][0-9]|3[01])$/),inventoryDecimalInputSchema);
const inventoryItemUsageInputSchema=z.object({
  usage_month:dateOnlySchema.refine(value=>value.endsWith("-01"),"Month must be first day of the month."),
  items:z.array(z.object({
    item_id:z.uuid().optional(),
    group_name:z.string().trim().max(120).optional().nullable().transform(value=>value?.trim()||"Liwa"),
    item_name:z.string().trim().min(1).max(160),
    usage:inventoryUsageValueSchema,
  }).strict()).max(200),
}).strict().superRefine((value,context)=>{
  const days=gregorianMonthDayCount(value.usage_month);
  if(!days){context.addIssue({code:"custom",path:["usage_month"],message:"Invalid usage month."});return;}
  value.items.forEach((item,itemIndex)=>Object.keys(item.usage).forEach((day)=>{
    if(Number(day)>days)context.addIssue({code:"custom",path:["items",itemIndex,"usage",day],message:"Day is outside the selected Gregorian month."});
  }));
});
const inventoryItemsBodySchema=z.object({
  beef_rows:z.array(inventoryBeefRowInputSchema).max(62),
  item_usage:inventoryItemUsageInputSchema,
}).strict();
const inventoryItemUsageDeleteBodySchema=z.object({
  expected_usage:inventoryUsageValueSchema.refine(value=>Object.keys(value).length<=31),
}).strict();
const inventoryItemUsageEditBodySchema=z.object({
  expected_report_updated_at:z.iso.datetime({offset:true}),
  expected_usage:inventoryUsageValueSchema.refine(value=>Object.keys(value).length<=31),
  new_usage:inventoryUsageValueSchema.refine(value=>Object.keys(value).length<=31),
}).strict();
const inventoryBeefProductionFieldLabelsBodySchema=z.object({
  russian_label:z.string().max(120).nullable().optional(),
  australian_label:z.string().max(120).nullable().optional(),
  hunch_sauce_label:z.string().max(120).nullable().optional(),
}).strict();
const inventoryBeefProductionRowValuesSchema=z.object({
  russian_kg:inventoryDecimalInputSchema,
  australian_kg:inventoryDecimalInputSchema,
  fat_kg:inventoryDecimalInputSchema,
  ready_patty:inventoryDecimalInputSchema,
  hunch_sauce_kg:inventoryDecimalInputSchema,
  wastage_grams:inventoryDecimalInputSchema,
}).strict();
const inventoryBeefProductionRowCreateBodySchema=inventoryBeefProductionRowValuesSchema.extend({
  production_date:dateOnlySchema,
}).strict();
const inventoryBeefProductionRowUpdateBodySchema=z.object({
  expected_updated_at:z.iso.datetime({offset:true}),
  row_values:inventoryBeefProductionRowValuesSchema,
}).strict();
const inventoryItemsQuerySchema=z.object({
  inventory_month:dateOnlySchema.refine(value=>value.endsWith("-01"),"Month must be first day of the month.").optional(),
}).strict();
const catalogUnitSchema=z.enum(["pcs","kg","g","L","ml"]);
const catalogProductBehaviorSchema=z.enum(["recipe","standalone_stock","non_stock"]);
const catalogRecipeRowBodySchema=z.object({inventory_item_id:z.uuid().optional(),ingredient:normalizedNameSchema,quantity:z.union([z.number(),z.string()]).transform(Number).pipe(z.number().positive()),unit:catalogUnitSchema}).strict();
const catalogProductRecipeBodySchema=z.object({name:normalizedNameSchema,inventory_behavior:z.literal("recipe"),unit:z.null().optional().transform(()=>undefined),recipe_rows:z.array(catalogRecipeRowBodySchema).max(200).optional().default([])}).strict();
const catalogProductStandaloneStockBodySchema=z.object({name:normalizedNameSchema,inventory_behavior:z.literal("standalone_stock"),unit:catalogUnitSchema,recipe_rows:z.array(catalogRecipeRowBodySchema).max(0).optional().default([])}).strict();
const catalogProductNonStockBodySchema=z.object({name:normalizedNameSchema,inventory_behavior:z.literal("non_stock"),unit:z.null().optional().transform(()=>undefined),recipe_rows:z.array(catalogRecipeRowBodySchema).max(0).optional().default([])}).strict();
const catalogProductBodySchema=z.discriminatedUnion("inventory_behavior",[catalogProductRecipeBodySchema,catalogProductStandaloneStockBodySchema,catalogProductNonStockBodySchema]);
const catalogInventoryItemBodySchema=z.object({name:normalizedNameSchema,unit:catalogUnitSchema}).strict();
const catalogUpdateInventoryItemBodySchema=z.object({name:normalizedNameSchema,unit:catalogUnitSchema,is_active:z.boolean().optional()}).strict();
const catalogRecipeBodySchema=z.object({recipe_rows:z.array(catalogRecipeRowBodySchema).max(200)}).strict();
const catalogMergeInventoryItemBodySchema=z.object({target_inventory_item_id:z.uuid()}).strict();
const catalogProductOrderBodySchema=z.object({product_ids:z.array(z.uuid()).max(1000)}).strict();
const catalogProductArchiveBodySchema=z.object({expected_updated_at:z.iso.datetime({offset:true})}).strict();
const branchCatalogSchema=z.object({
  products:z.array(z.object({id:z.uuid(),branch_id:z.uuid(),name:z.string(),inventory_behavior:catalogProductBehaviorSchema,unit:catalogUnitSchema.nullable(),standalone_inventory_item_id:z.uuid().nullable(),display_order:z.number().int().positive().nullable().optional(),is_active:z.boolean(),created_at:z.string(),updated_at:z.string()}).strict()).max(1000),
  inventory_items:z.array(z.object({id:z.uuid(),branch_id:z.uuid(),name:z.string(),unit:catalogUnitSchema,kind:z.enum(["ingredient","standalone_stock"]),is_active:z.boolean(),created_at:z.string(),updated_at:z.string()}).strict()).max(2000),
  product_usage_mappings:z.array(z.object({id:z.uuid(),product_id:z.uuid(),inventory_item_id:z.uuid(),quantity:z.union([z.number(),z.string()]),created_at:z.string(),updated_at:z.string()}).strict()).max(5000),
}).strict();
const productSalesQuerySchema=z.object({
  business_date:dateOnlySchema,
}).strict();
const productSaleItemBodySchema=z.object({
  product_id:z.uuid(),
  quantity:z.number().min(0),
}).strict();
const productSalesBodySchema=z.object({
  business_date:dateOnlySchema,
  expected_revision:z.number().int().min(0),
  sales:z.array(productSaleItemBodySchema).max(1000).refine((items)=>{
    const ids=new Set<string>();
    for(const item of items){
      if(ids.has(item.product_id))return false;
      ids.add(item.product_id);
    }
    return true;
  },{message:"Duplicate product_id in sales payload."}),
}).strict();
const productSalesDeleteBodySchema=z.object({
  business_date:dateOnlySchema,
  expected_revision:z.number().int().min(0),
}).strict();
const productSalesQuantityResponseSchema=z.union([z.number(),z.string()]).transform(Number).pipe(z.number());
const productSalesSaleItemResponseSchema=z.object({
  id:z.uuid(),
  product_id:z.uuid(),
  product_display_order:z.number().int().positive().nullable().optional(),
  product_name_snapshot:z.string(),
  inventory_behavior_snapshot:z.enum(["recipe","standalone_stock","non_stock"]),
  product_unit_snapshot:z.string().nullable(),
  quantity:productSalesQuantityResponseSchema,
  created_at:z.string(),
  updated_at:z.string(),
}).strict();
const productSalesUsageSnapshotResponseSchema=z.object({
  id:z.uuid(),
  product_sale_id:z.uuid(),
  product_id:z.uuid(),
  product_name_snapshot:z.string(),
  inventory_behavior_snapshot:z.enum(["recipe","standalone_stock","non_stock"]),
  inventory_item_id:z.uuid(),
  inventory_item_name_snapshot:z.string(),
  inventory_item_unit_snapshot:z.string(),
  quantity_per_sale_snapshot:productSalesQuantityResponseSchema,
  sales_quantity_snapshot:productSalesQuantityResponseSchema,
  total_usage_quantity:productSalesQuantityResponseSchema,
  recipe_mapping_id:z.uuid().nullable(),
  created_at:z.string(),
}).strict();
const productSalesResponseSchema=z.object({
  report_id:z.uuid().nullable(),
  organization_id:z.uuid(),
  branch_id:z.uuid(),
  business_date:dateOnlySchema,
  current_business_date:dateOnlySchema,
  revision:z.number().int().nonnegative(),
  created_at:z.string().nullable(),
  updated_at:z.string().nullable(),
  sales:z.array(productSalesSaleItemResponseSchema),
  usage_snapshots:z.array(productSalesUsageSnapshotResponseSchema),
}).strict();
const dailyWasteQuerySchema=z.object({
  start_date:dateOnlySchema,
  end_date:dateOnlySchema,
}).strict().refine((data)=>data.start_date<=data.end_date,{
  message:"start_date must be less than or equal to end_date",
});
const dailyWasteItemBodySchema=z.object({
  inventory_item_id:z.uuid(),
  quantity:z.number().min(0),
  note:z.string().nullable().optional(),
}).strict();
const dailyWasteBodySchema=z.object({
  business_date:dateOnlySchema,
  expected_revision:z.number().int().min(0),
  waste:z.array(dailyWasteItemBodySchema).max(1000).refine((items)=>{
    const ids=new Set<string>();
    for(const item of items){
      if(ids.has(item.inventory_item_id))return false;
      ids.add(item.inventory_item_id);
    }
    return true;
  },{message:"Duplicate inventory_item_id in waste payload."}),
}).strict();
const dailyWasteQuantityResponseSchema=z.union([z.number(),z.string()]).transform(Number).pipe(z.number());
const dailyWasteEntryResponseSchema=z.object({
  entry_id:z.uuid(),
  inventory_item_id:z.uuid(),
  inventory_item_name_snapshot:z.string(),
  inventory_item_unit_snapshot:z.string(),
  quantity:dailyWasteQuantityResponseSchema,
  note:z.string().nullable(),
  created_at:z.string(),
  updated_at:z.string(),
}).strict();
const dailyWasteReportResponseSchema=z.object({
  report_id:z.uuid(),
  business_date:dateOnlySchema,
  revision:z.number().int().nonnegative(),
  created_at:z.string(),
  updated_at:z.string(),
  entries:z.array(dailyWasteEntryResponseSchema),
}).strict();
const dailyWasteGetResponseSchema=z.object({
  organization_id:z.uuid(),
  branch_id:z.uuid(),
  start_date:dateOnlySchema,
  end_date:dateOnlySchema,
  current_business_date:dateOnlySchema,
  reports:z.array(dailyWasteReportResponseSchema),
}).strict();
const dailyWasteSaveResponseSchema=z.object({
  report_id:z.uuid().nullable(),
  organization_id:z.uuid(),
  branch_id:z.uuid(),
  business_date:dateOnlySchema,
  current_business_date:dateOnlySchema,
  revision:z.number().int().nonnegative(),
  created_at:z.string().nullable(),
  updated_at:z.string().nullable(),
  entries:z.array(dailyWasteEntryResponseSchema),
}).strict();
const dailyInventorySingleDateQuerySchema=z.object({
  business_date:dateOnlySchema,
}).strict();
const dailyInventoryRangeQuerySchema=z.object({
  start_date:dateOnlySchema,
  end_date:dateOnlySchema,
}).strict().refine((data)=>data.start_date<=data.end_date,{
  message:"start_date must be less than or equal to end_date",
});
const dailyInventoryQuerySchema=z.union([
  dailyInventorySingleDateQuerySchema,
  dailyInventoryRangeQuerySchema,
]);
const dailyInventoryEntryBodySchema=z.object({
  inventory_item_id:z.uuid(),
  manual_opening_quantity:z.number().min(0).nullable().optional(),
  receiving_quantity:z.number().min(0),
  transfer_in_quantity:z.number().min(0),
  transfer_out_quantity:z.number().min(0),
  actual_closing_quantity:z.number().min(0).nullable().optional(),
}).strict();
const dailyInventoryBodySchema=z.object({
  business_date:dateOnlySchema,
  expected_revision:z.number().int().min(0),
  entries:z.array(dailyInventoryEntryBodySchema).max(1000).refine((items)=>{
    const ids=new Set<string>();
    for(const item of items){
      if(ids.has(item.inventory_item_id))return false;
      ids.add(item.inventory_item_id);
    }
    return true;
  },{message:"Duplicate inventory_item_id in daily inventory payload."}),
}).strict();
const dailyInventoryQuantityResponseSchema=z.union([z.number(),z.string()]).transform(Number).pipe(z.number());
const dailyInventoryNullableQuantityResponseSchema=z.union([z.number(),z.string()]).transform(Number).pipe(z.number()).nullable();
const dailyInventoryEntryResponseSchema=z.object({
  id:z.uuid().nullable(),
  inventory_item_id:z.uuid(),
  inventory_item_name_snapshot:z.string(),
  inventory_item_unit_snapshot:z.string(),
  baseline_effective_date:dateOnlySchema.nullable().optional(),
  manual_opening_quantity:dailyInventoryNullableQuantityResponseSchema,
  opening_quantity:dailyInventoryNullableQuantityResponseSchema,
  is_opening_manual:z.boolean(),
  receiving_quantity:dailyInventoryQuantityResponseSchema,
  transfer_in_quantity:dailyInventoryQuantityResponseSchema,
  transfer_out_quantity:dailyInventoryQuantityResponseSchema,
  sales_usage_quantity:dailyInventoryQuantityResponseSchema.optional(),
  wastage_quantity:dailyInventoryQuantityResponseSchema.optional(),
  expected_closing_quantity:dailyInventoryNullableQuantityResponseSchema.optional(),
  actual_closing_quantity:dailyInventoryNullableQuantityResponseSchema,
  variance_quantity:dailyInventoryNullableQuantityResponseSchema.optional(),
  created_at:z.string().nullable(),
  updated_at:z.string().nullable(),
}).strict();
const dailyInventorySingleReportResponseSchema=z.object({
  report_id:z.uuid().nullable(),
  organization_id:z.uuid(),
  branch_id:z.uuid(),
  business_date:dateOnlySchema,
  current_business_date:dateOnlySchema,
  revision:z.number().int().nonnegative(),
  created_at:z.string().nullable(),
  updated_at:z.string().nullable(),
  entries:z.array(dailyInventoryEntryResponseSchema),
}).strict();
const dailyInventoryRangeReportItemResponseSchema=z.object({
  report_id:z.uuid().nullable(),
  organization_id:z.uuid(),
  branch_id:z.uuid(),
  business_date:dateOnlySchema,
  revision:z.number().int().nonnegative(),
  created_at:z.string().nullable(),
  updated_at:z.string().nullable(),
  entries:z.array(dailyInventoryEntryResponseSchema),
}).strict();
const dailyInventoryRangeResponseSchema=z.object({
  organization_id:z.uuid(),
  branch_id:z.uuid(),
  start_date:dateOnlySchema,
  end_date:dateOnlySchema,
  current_business_date:dateOnlySchema,
  reports:z.array(dailyInventoryRangeReportItemResponseSchema),
}).strict();
const idempotencySchema=z.uuid();
const cashDepositRangeQuerySchema=z.object({from_date:dateOnlySchema,to_date:dateOnlySchema}).strict();
const cashDepositHistoryQuerySchema=cashDepositRangeQuerySchema.extend({limit:z.coerce.number().int().min(1).max(100).default(50),offset:z.coerce.number().int().min(0).max(10000).default(0)}).strict();
const cashDepositManagerHistoryQuerySchema=cashDepositHistoryQuerySchema.extend({branch_id:z.uuid().optional()}).strict();
const cashDepositMonthQuerySchema=z.object({month:dateOnlySchema,branch_id:z.uuid().optional()}).strict();
const cashDepositManagerDateRangeQuerySchema=z.object({
  from_date:dateOnlySchema,
  to_date:dateOnlySchema,
  branch_id:z.uuid().optional(),
  status:z.enum(["all","unpaid","deposited","discrepancy"]).default("all"),
  limit:z.coerce.number().int().min(1).max(500).default(50),
  offset:z.coerce.number().int().min(0).max(50000).default(0),
}).strict().refine((value)=>{
  const diffDays=(Date.parse(`${value.to_date}T00:00:00Z`)-Date.parse(`${value.from_date}T00:00:00Z`))/86_400_000;
  return diffDays>=0&&diffDays<=366;
});
const cashDepositSubmissionHeadersSchema=z.object({from:dateOnlySchema,to:dateOnlySchema,actualDate:dateOnlySchema,previewToken:z.string().regex(/^[0-9a-f]{32}$/),idempotencyKey:z.uuid(),mime:z.enum(["image/jpeg","image/png","image/webp"]),filename:z.string().min(1).max(180)}).strict();
function validCashDepositRange(from:string,to:string){const days=(Date.parse(`${to}T00:00:00Z`)-Date.parse(`${from}T00:00:00Z`))/86_400_000;return Number.isInteger(days)&&days>=0&&days<=30;}
function cashDepositHttpError(error:unknown){
 if(error instanceof CashDepositAccessError)return new HttpError(403,"forbidden","Access is denied.");
 if(error instanceof CashDepositConflictError)return new HttpError(409,"conflict","Cash deposit changed or already exists. Refresh and try again.");
 if(error instanceof CashDepositInputError)return new HttpError(422,"unprocessable_entity","The cash deposit request is invalid.");
 if(error instanceof CashDepositUnavailableError)return new HttpError(503,"service_unavailable","Cash deposits are temporarily unavailable.");
 return new HttpError(503,"service_unavailable","Cash deposits are temporarily unavailable.");
}
const uuidLikeSchema=z.string().regex(/^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/);
const pageQuerySchema=z.object({page:z.coerce.number().int().min(1).max(1000000).default(1),page_size:z.coerce.number().int().min(1).max(50).default(20),checklist_type:supervisorChecklistTypeSchema.optional()}).strict();
const managerReportQuerySchema=z.object({page:z.coerce.number().int().min(1).default(1),page_size:z.coerce.number().int().min(1).max(50).default(20),date_from:dateOnlySchema.optional(),date_to:dateOnlySchema.optional(),branch_id:z.uuid().optional(),supervisor_user_id:z.uuid().optional(),checklist_type:managementReportChecklistTypeSchema.optional(),status:z.enum(["compliant","issues_found","in_progress","not_checked"]).optional(),search:z.string().trim().max(120).optional()}).strict();
const branchIdsQuerySchema=z.preprocess((value)=>{
  if(value===undefined||value==="")return undefined;
  const parts=Array.isArray(value)
    ? value.flatMap((item)=>typeof item==="string"?item.split(","):[item])
    : typeof value==="string"
      ? value.split(",")
      : [value];
  return [...new Set(parts.map((item)=>typeof item==="string"?item.trim():item).filter((item)=>item!==""))];
},z.array(z.uuid()).max(100));
const managerSalesTrackingQuerySchema=z.object({date_from:dateOnlySchema.optional(),date_to:dateOnlySchema.optional(),branch_id:z.uuid().optional(),branch_ids:branchIdsQuerySchema.optional()}).strict();
function isSalesTrackingPeriodRangeValid(value:{date_from:string;date_to:string}){
  const fromMs=Date.parse(`${value.date_from}T00:00:00Z`),toMs=Date.parse(`${value.date_to}T00:00:00Z`);
  return fromMs<=toMs&&(toMs-fromMs)/86400000<=365;
}
const managerSalesTrackingPeriodQuerySchema=z.object({date_from:dateOnlySchema,date_to:dateOnlySchema,branch_id:z.uuid().optional(),branch_ids:branchIdsQuerySchema.optional()}).strict().refine(isSalesTrackingPeriodRangeValid);
const managerSalesTrackingPeriodEvidenceQuerySchema=z.object({
  date_from:dateOnlySchema,date_to:dateOnlySchema,branch_id:z.uuid().optional(),branch_ids:branchIdsQuerySchema.optional(),
  page_size:z.coerce.number().int().min(1).max(50).default(24),cursor:z.string().min(1).max(1024).optional(),
}).strict().refine(isSalesTrackingPeriodRangeValid);
const managerSalesTrackingPeriodEvidenceExportQuerySchema=z.object({
  date_from:dateOnlySchema,
  date_to:dateOnlySchema,
  branch_id:z.uuid().optional(),
  branch_ids:branchIdsQuerySchema.optional(),
  preflight:z.literal("1").optional(),
}).strict();
const managerSalesTrackingPeriodEvidenceRenewalBodySchema=z.object({
  date_from:dateOnlySchema,date_to:dateOnlySchema,branch_id:z.uuid().optional(),branch_ids:z.array(z.uuid()).max(100).optional(),
  attachment_ids:z.array(z.uuid()).min(1).max(50),
}).strict().superRefine((value,context)=>{
  if(!isSalesTrackingPeriodRangeValid(value))context.addIssue({code:"custom",message:"Invalid date range."});
  if(new Set(value.attachment_ids).size!==value.attachment_ids.length)context.addIssue({code:"custom",message:"Duplicate attachment."});
});
const managerSalesTrackingReviewBodySchema=z.object({expected_review_revision:z.number().int().nonnegative(),review_status:z.literal("needs_review")}).strict();
const managerSalesTrackingMonthlyQuerySchema=z.object({month:monthOnlySchema,branch_id:z.uuid().optional(),branch_ids:branchIdsQuerySchema.optional()}).strict();
const managerInventoryMonthSchema=z.string().regex(/^\d{4}-(?:0[1-9]|1[0-2])$/).transform(value=>`${value}-01`);
const managerInventoryItemsQuerySchema=z.object({month:managerInventoryMonthSchema.optional(),branch_id:z.uuid().optional()}).strict();
const managerDailyTrackingQuerySchema=z.object({
  from_date:dateOnlySchema,
  to_date:dateOnlySchema,
  branch_id:z.uuid().optional(),
  inventory_item_id:z.uuid().optional(),
  page:z.coerce.number().int().min(1).default(1),
  page_size:z.coerce.number().int().min(1).max(100).default(50),
}).strict().refine((data)=>data.from_date<=data.to_date,{
  message:"from_date must be less than or equal to to_date",
}).refine((data)=>{
  const fromMs=new Date(`${data.from_date}T00:00:00Z`).getTime();
  const toMs=new Date(`${data.to_date}T00:00:00Z`).getTime();
  return (toMs-fromMs)/(1000*60*60*24)<=90;
},{
  message:"date range must not exceed 90 days",
});
const managerDailyInventoryBranchOverviewQuerySchema=z.object({
  business_date:dateOnlySchema,
  branch_id:z.uuid().optional(),
  attention:z.enum(["all","needs_attention","no_submission"]).optional(),
}).strict();
const managerDailyInventoryBranchOverviewRowSchema=z.object({
  branch_id:z.uuid(),
  branch_name:z.string(),
  branch_code:z.string().nullable(),
  business_date:dateOnlySchema,
  has_submission:z.boolean(),
  total_entries_count:z.number().int().nonnegative(),
  items_checked_count:z.number().int().nonnegative(),
  variance_items_count:z.number().int().nonnegative(),
  missing_closing_count:z.number().int().nonnegative(),
  unreconciled_items_count:z.number().int().nonnegative(),
  attention_status:z.enum(["clear","needs_attention","no_submission"]),
});
const managerDailyInventoryBranchOverviewResponseSchema=z.object({
  business_date:dateOnlySchema,
  rows:z.array(managerDailyInventoryBranchOverviewRowSchema),
  total_branches:z.number().int().nonnegative(),
  needs_attention_count:z.number().int().nonnegative(),
  no_submission_count:z.number().int().nonnegative(),
  clear_count:z.number().int().nonnegative(),
});
const managerDailyInventoryReconciliationRowSchema=z.object({
  business_date:dateOnlySchema,
  branch_id:z.uuid(),
  branch_name:z.string(),
  inventory_item_id:z.uuid(),
  inventory_item_name:z.string(),
  inventory_item_unit:z.string(),
  opening_quantity:dailyInventoryNullableQuantityResponseSchema,
  receiving_quantity:dailyInventoryQuantityResponseSchema,
  transfer_in_quantity:dailyInventoryQuantityResponseSchema,
  transfer_out_quantity:dailyInventoryQuantityResponseSchema,
  sales_usage_quantity:dailyInventoryQuantityResponseSchema,
  wastage_quantity:dailyInventoryQuantityResponseSchema,
  expected_closing_quantity:dailyInventoryNullableQuantityResponseSchema,
  actual_closing_quantity:dailyInventoryNullableQuantityResponseSchema,
  variance_quantity:dailyInventoryNullableQuantityResponseSchema,
  report_revision:z.number().int().nonnegative(),
  report_created_at:z.string().nullable(),
  report_updated_at:z.string().nullable(),
  created_by_user_id:z.uuid().nullable().optional(),
});
const managerDailyInventoryReconciliationResponseSchema=z.object({
  rows:z.array(managerDailyInventoryReconciliationRowSchema),
  page:z.number().int().positive(),
  page_size:z.number().int().positive(),
  total_rows:z.number().int().nonnegative(),
  total_pages:z.number().int().nonnegative(),
  from_date:dateOnlySchema,
  to_date:dateOnlySchema,
});
const managerProductSalesUsageRowSchema=z.object({
  business_date:dateOnlySchema,
  branch_id:z.uuid(),
  branch_name:z.string(),
  product_id:z.uuid(),
  product_name_snapshot:z.string(),
  product_unit_snapshot:z.string().nullable(),
  inventory_behavior_snapshot:z.enum(["recipe","standalone_stock","non_stock"]),
  inventory_item_id:z.uuid(),
  inventory_item_name_snapshot:z.string(),
  inventory_item_unit_snapshot:z.string(),
  sales_quantity:dailyInventoryQuantityResponseSchema,
  quantity_per_sale_snapshot:dailyInventoryQuantityResponseSchema,
  total_usage_quantity:dailyInventoryQuantityResponseSchema,
  report_revision:z.number().int().nonnegative(),
  report_created_at:z.string(),
  report_updated_at:z.string(),
});
const managerProductSalesUsageResponseSchema=z.object({
  rows:z.array(managerProductSalesUsageRowSchema),
  page:z.number().int().positive(),
  page_size:z.number().int().positive(),
  total_rows:z.number().int().nonnegative(),
  total_pages:z.number().int().nonnegative(),
  from_date:dateOnlySchema,
  to_date:dateOnlySchema,
});
const managerDailyWasteRowSchema=z.object({
  business_date:dateOnlySchema,
  branch_id:z.uuid(),
  branch_name:z.string(),
  inventory_item_id:z.uuid(),
  inventory_item_name_snapshot:z.string(),
  inventory_item_unit_snapshot:z.string(),
  quantity:dailyInventoryQuantityResponseSchema,
  note:z.string().nullable(),
  report_revision:z.number().int().nonnegative(),
  report_created_at:z.string(),
  report_updated_at:z.string(),
});
const managerDailyWasteResponseSchema=z.object({
  rows:z.array(managerDailyWasteRowSchema),
  page:z.number().int().positive(),
  page_size:z.number().int().positive(),
  total_rows:z.number().int().nonnegative(),
  total_pages:z.number().int().nonnegative(),
  from_date:dateOnlySchema,
  to_date:dateOnlySchema,
});
const operationsSummaryQuerySchema=z.object({month:monthOnlySchema.optional(),branch_id:z.uuid().optional()}).strict();
const managerIssueQuerySchema=z.object({page:z.coerce.number().int().min(1).default(1),page_size:z.coerce.number().int().min(1).max(50).default(20),date_from:dateOnlySchema.optional(),date_to:dateOnlySchema.optional(),branch_id:z.uuid().optional(),supervisor_user_id:z.uuid().optional(),staff_id:z.uuid().optional(),checklist_type:managementIssueChecklistTypeSchema.optional(),status:z.literal("new").optional(),search:z.string().trim().max(120).optional()}).strict();
const phase4aEvidenceMetadataSchema=z.object({id:z.uuid(),status:z.enum(["pending","draft","finalized"]),mime_type:evidenceMimeSchema,byte_size:z.number().int().positive().max(MAX_EVIDENCE_BYTES),available:z.boolean()});
const phase4aAnswerSchema=z.object({item_id:z.string().max(120),item_text:z.string().optional(),answer:z.string().max(40),remark:z.string().max(2000),follow_up:z.string().max(2000).optional(),evidence:phase4aEvidenceMetadataSchema.nullable().optional()});
const phase4aStaffSnapshotSchema=z.object({staff_id:z.uuid(),display_name:z.string().max(120),operational_roles:z.array(z.string().max(40)).max(2),uniform:z.string().max(20),fingernails:z.string().max(20),hair:z.string().max(20),facial_hair:z.string().max(20),remark:z.string().max(2000)});
const phase4aCurrentSchema=z.object({state:z.enum(["none","draft","submitted"]),business_date:z.string(),checklist_type:checklistTypeSchema,id:z.uuid().nullable().optional(),created_at:z.string().nullable().optional(),updated_at:z.string().nullable().optional(),submitted_at:z.string().nullable().optional(),operational_team_id:z.uuid().optional(),team_name:z.string().optional(),can_write:z.boolean().optional(),revision:z.number().int().nonnegative().optional(),answers:z.array(phase4aAnswerSchema).max(50).optional(),staff:z.array(phase4aStaffSnapshotSchema).max(500).optional()});
const overviewCompletionPercentage=(answered:number,expected:number)=>expected===0?null:answered>=expected?100:Math.min(99,Math.round(answered*100/expected));
const overviewCountsSchema=z.object({expected_checks:z.number().int().nonnegative(),answered_checks:z.number().int().nonnegative(),compliant_checks:z.number().int().nonnegative(),issue_checks:z.number().int().nonnegative(),pending_checks:z.number().int().nonnegative(),completion_percentage:z.number().int().min(0).max(100).nullable(),compliance_percentage:z.number().int().min(0).max(100).nullable()}).strict().superRefine((value,context)=>{if(value.answered_checks!==value.compliant_checks+value.issue_checks)context.addIssue({code:"custom",message:"Invalid answered count."});if(value.pending_checks!==value.expected_checks-value.answered_checks)context.addIssue({code:"custom",message:"Invalid pending count."});if(value.expected_checks===0&&value.completion_percentage!==null)context.addIssue({code:"custom",message:"Invalid completion percentage."});if(value.expected_checks>0&&value.completion_percentage===null)context.addIssue({code:"custom",message:"Invalid completion percentage."});if(value.compliance_percentage!==(value.answered_checks===0?null:Math.round(value.compliant_checks*100/value.answered_checks)))context.addIssue({code:"custom",message:"Invalid compliance percentage."});});
const supervisorProductionOverviewChecklistTypeSchema=z.enum(["kitchen_opening","foh_opening","staff_hygiene","oil_tracking","cold_storage"]);
const overviewCompletionAnswered=(value:{checklist_type:z.infer<typeof supervisorProductionOverviewChecklistTypeSchema>;state:"not_started"|"draft"|"submitted";expected_checks:number;answered_checks:number})=>!["oil_tracking","cold_storage"].includes(value.checklist_type)||value.state==="submitted"||value.expected_checks===0?value.answered_checks:Math.min(value.answered_checks,Math.max(value.expected_checks-1,0));
const phase4aOverviewChecklistSchema=overviewCountsSchema.extend({checklist_type:supervisorProductionOverviewChecklistTypeSchema,state:z.enum(["not_started","draft","submitted"])}).strict().superRefine((value,context)=>{if(value.completion_percentage!==overviewCompletionPercentage(overviewCompletionAnswered(value),value.expected_checks))context.addIssue({code:"custom",message:"Invalid completion percentage."});});
const phase4aOverviewSchema=z.object({business_date:dateOnlySchema,is_day_off:z.boolean().optional(),day_off_reason:z.string().nullable().optional(),totals:overviewCountsSchema,checklists:z.array(phase4aOverviewChecklistSchema).length(5)}).strict().superRefine((value,context)=>{const types=value.checklists.map(x=>x.checklist_type);if(new Set(types).size!==5||!["kitchen_opening","foh_opening","staff_hygiene","oil_tracking","cold_storage"].every(type=>types.includes(type as never)))context.addIssue({code:"custom",message:"Invalid checklist set."});for(const key of ["expected_checks","answered_checks","compliant_checks","issue_checks","pending_checks"] as const)if(value.totals[key]!==value.checklists.reduce((sum,row)=>sum+row[key],0))context.addIssue({code:"custom",message:`Invalid ${key} total.`});const completionAnswered=value.checklists.reduce((sum,row)=>sum+overviewCompletionAnswered(row),0);if(value.totals.completion_percentage!==overviewCompletionPercentage(completionAnswered,value.totals.expected_checks))context.addIssue({code:"custom",message:"Invalid completion percentage total."});});
const supervisorBranchDayOffStatusSchema=z.object({branch_id:z.uuid(),business_date:dateOnlySchema,timezone:z.string().trim().min(1).max(120),is_day_off:z.boolean(),day_off_reason:z.string().nullable()}).strict();
const phase4aMutationSchema=z.object({id:z.uuid(),business_date:z.string(),checklist_type:checklistTypeSchema,state:z.enum(["draft","submitted"]),created_at:z.string().optional(),updated_at:z.string().optional(),submitted_at:z.string().optional(),issue_count:z.number().int().nonnegative().optional(),revision:z.number().int().nonnegative().optional()});
const staffHygieneApplicabilityRowSchema=z.object({branch_id:z.uuid(),business_date:dateOnlySchema,operational_team_id:z.uuid().nullable(),eligible_staff_count:z.number().int().nonnegative(),required:z.boolean(),applicability:z.enum(["required","not_applicable"])}).strict();
const staffHygieneApplicabilityResponseSchema=z.object({branch_id:z.uuid(),business_date:dateOnlySchema,teams:z.array(staffHygieneApplicabilityRowSchema).min(1).max(200)}).strict();
const managerStaffHygieneApplicabilityResponseSchema=z.object({organization_id:z.uuid(),business_date:dateOnlySchema,teams:z.array(staffHygieneApplicabilityRowSchema).max(500)}).strict();
const managerStaffHygieneApplicabilityRangeQuerySchema=z.object({date_from:dateOnlySchema,date_to:dateOnlySchema}).strict().superRefine((value,context)=>{const from=Date.parse(`${value.date_from}T00:00:00Z`),to=Date.parse(`${value.date_to}T00:00:00Z`);if(from>to)context.addIssue({code:"custom",message:"Invalid date range."});if(Number.isFinite(from)&&Number.isFinite(to)&&Math.floor((to-from)/86400000)+1>31)context.addIssue({code:"custom",message:"Date range exceeds 31 business dates."});});
const managerStaffHygieneApplicabilityRangeResponseSchema=z.object({organization_id:z.uuid(),date_from:dateOnlySchema,date_to:dateOnlySchema,dates:z.array(z.object({business_date:dateOnlySchema,teams:z.array(staffHygieneApplicabilityRowSchema).max(500)}).strict()).max(31)}).strict();
const coldStorageMissedMetadataSchema={missed_check_count:z.number().int().nonnegative().optional(),missed_slots:z.array(coldPersistedSlotSchema).max(48).optional()};
const recordKindSchema=z.enum(["submission","derived_missing"]);
const phase4aListSchema=z.object({reports:z.array(z.object({id:z.uuid(),branch_id:z.uuid(),branch_name:z.string().optional(),branch_code:z.string().optional(),checklist_type:supervisorChecklistTypeSchema,business_date:z.string(),submitted_at:z.string().nullable(),submitted_by:z.string().nullable(),auditor_kind:z.enum(["manual_access_user","organization_manager_pin"]).nullable().optional(),completion:z.number().optional(),issue_count:z.number().int().nonnegative(),status:z.string(),review_status:z.enum(["none","needs_review","reviewed"]).optional(),review_revision:z.number().int().nonnegative().optional(),reviewed_at:z.string().nullable().optional(),reviewed_by_user_id:z.uuid().nullable().optional(),reviewed_by:z.string().nullable().optional(),record_kind:recordKindSchema.optional(),source_submission_id:z.uuid().nullable().optional(),submitted_slots:z.array(coldPersistedSlotSchema).max(48).optional(),...coldStorageMissedMetadataSchema})).max(50),page:z.number().int().positive(),page_size:z.number().int().positive().max(50),total:z.number().int().nonnegative()});
const oilReportRowSchema=z.object({fryer_id:z.string(),fryer_label:z.string(),fryer_short_label:z.string(),in_use_today:z.boolean(),oil_status:z.enum(["pending","new_oil","filtered_oil"]),opening_temperature_c:z.union([z.number(),z.string()]).nullable().optional(),opening_status:z.enum(["pending","pass","fail"]),opening_note:z.string(),closing_tpm_percent:z.union([z.number(),z.string()]).nullable().optional(),closing_note:z.string(),tpm_classification:z.enum(["good","nearing_end","filtering_required","change_discard"]).nullable().optional()}).strict();
const oilReportIssueSchema=z.object({id:z.uuid(),section:z.enum(["opening","closing"]),fryer_id:z.string(),fryer_label:z.string(),title:z.string(),remark:z.string(),tpm_status:z.enum(["good","nearing_end","filtering_required","change_discard"]).nullable().optional()}).strict();
const coldStoragePhotoMetadataSchema=z.object({
  id:z.uuid(),
  url:z.url().nullable(),
  mime_type:z.enum(["image/jpeg","image/png","image/webp"]),
  size_bytes:z.number().int().positive(),
  original_filename:z.string(),
  availability:z.enum(["available","missing_object","signing_unavailable"]),
}).strict();
const coldStorageReportRowSchema=z.object({equipment_id:z.string(),equipment_code:z.string().min(1).max(24).nullable().optional(),equipment_name:z.string(),equipment_type:z.enum(["refrigerator","freezer"]),active:z.boolean(),slot:coldPersistedSlotSchema,temperature_c:z.union([z.number(),z.string()]).nullable().optional(),status:z.enum(["pending","pass","fail"]),corrective_action:z.string(),submitted_at:z.string().nullable().optional(),photo:coldStoragePhotoMetadataSchema.nullable().optional()}).strict();
const coldStoragePhotoPrepareBodySchema=z.object({
  equipment_id:z.string().trim().min(1).max(80),
  mime_type:z.enum(["image/jpeg","image/png","image/webp"]),
  size_bytes:z.number().int().positive().max(MAX_COLD_STORAGE_PHOTO_BYTES),
  original_filename:z.string().trim().min(1).max(180),
}).strict();
const coldStoragePhotoFinalizeBodySchema=z.object({
  submission_id:z.uuid(),
  attachment_id:z.uuid(),
  equipment_id:z.string().trim().min(1).max(80),
  mime_type:z.enum(["image/jpeg","image/png","image/webp"]),
  size_bytes:z.number().int().positive().max(MAX_COLD_STORAGE_PHOTO_BYTES),
  original_filename:z.string().trim().min(1).max(180),
}).strict();
const coldStoragePhotoDeleteQuerySchema=z.object({
  submission_id:z.uuid(),
}).strict();
const coldStorageReportIssueSchema=z.object({id:z.uuid(),equipment_id:z.string(),equipment_code:z.string().min(1).max(24).nullable().optional(),equipment_name:z.string(),slot:coldPersistedSlotSchema,temperature_c:z.union([z.number(),z.string()]),title:z.string(),remark:z.string()}).strict();
const phase4aDetailSchema=z.object({id:z.uuid(),branch_id:z.uuid(),branch_name:z.string(),branch_code:z.string().optional(),business_date:z.string(),checklist_type:supervisorChecklistTypeSchema,definition_id:z.string(),submitted_at:z.string().nullable(),submitted_by:z.string().nullable(),auditor_kind:z.enum(["manual_access_user","organization_manager_pin"]).nullable().optional(),completion:z.number(),issue_count:z.number().int().nonnegative(),status:z.string(),review_status:z.enum(["none","needs_review","reviewed"]).optional(),review_revision:z.number().int().nonnegative().optional(),reviewed_at:z.string().nullable().optional(),reviewed_by_user_id:z.uuid().nullable().optional(),reviewed_by:z.string().nullable().optional(),record_kind:recordKindSchema.optional(),source_submission_id:z.uuid().nullable().optional(),items:z.array(z.object({item_id:z.string(),item_text:z.string(),answer:z.string(),remark:z.string(),follow_up:z.string().optional(),entry_period:salesTrackingPeriodSchema.nullable().optional(),entered_by:z.string().nullable().optional(),entered_at:z.string().nullable().optional(),evidence:phase4aEvidenceMetadataSchema.nullable().optional()})).max(300).optional(),staff:z.array(phase4aStaffSnapshotSchema).max(500).optional(),opening_submitted_at:z.string().nullable().optional(),closing_submitted_at:z.string().nullable().optional(),submitted_slots:z.array(coldPersistedSlotSchema).max(48).optional(),...coldStorageMissedMetadataSchema,rows:z.array(z.union([oilReportRowSchema,coldStorageReportRowSchema])).max(4800).optional(),issues:z.array(z.union([oilReportIssueSchema,coldStorageReportIssueSchema])).max(300).optional()});
const phase4aIssueListSchema=z.object({issues:z.array(z.object({id:uuidLikeSchema,report_id:uuidLikeSchema.nullable(),branch_id:z.uuid(),branch_name:z.string(),business_date:z.string(),submitted_by:z.string().nullable(),checklist_type:managementIssueChecklistTypeSchema,title:z.string(),description:z.string(),status:z.string(),created_at:z.string(),item_id:z.string().nullable().optional(),item_text:z.string().nullable().optional(),affected_staff_id:z.uuid().nullable().optional(),affected_staff_name:z.string().nullable().optional(),record_kind:recordKindSchema.optional(),source_submission_id:uuidLikeSchema.nullable().optional()})).max(50),page:z.number().int().positive(),page_size:z.number().int().positive().max(50),total:z.number().int().nonnegative()});
const managedSalesTrackingOnlineProviderAmountSchema=z.object({provider_id:z.uuid().nullable().optional(),provider_key:z.string().nullable().optional(),default_provider_key:z.string().nullable().optional(),provider_name:z.string().min(1).max(120).optional(),name:z.string().min(1).max(120).optional(),amount:z.union([z.number(),z.string()])}).strict().transform(({default_provider_key,name,...amount})=>({provider_id:amount.provider_id,provider_key:amount.provider_key??default_provider_key??null,provider_name:amount.provider_name??name??"Unknown",amount:amount.amount}));
const managedSalesTrackingSchema=z.object({
  sales_rows:z.array(z.object({
    report_id:z.uuid(),row_id:z.uuid(),currency_code:z.enum(["SAR","AED"]).default("SAR"),business_date:dateOnlySchema,entry_date:dateOnlySchema,entry_period:salesTrackingPeriodSchema.nullable(),entered_by:z.string().nullable(),entered_at:z.string().nullable(),branch_id:z.uuid(),branch_name:z.string(),supervisor_user_id:z.uuid(),submitted_by:z.string().nullable(),supervisor_team_id:z.uuid().nullable().optional(),supervisor_team_name:z.string(),submitted_at:z.string(),review_status:z.enum(["none","needs_review","reviewed"]),review_revision:z.number().int().nonnegative(),reviewed_at:z.string().nullable(),reviewed_by_user_id:z.uuid().nullable(),reviewed_by:z.string().nullable(),
	    actual_cash:z.union([z.number(),z.string()]),actual_credit:z.union([z.number(),z.string()]),pos_cash:z.union([z.number(),z.string()]),pos_credit:z.union([z.number(),z.string()]),online_delivery:z.union([z.number(),z.string()]),refund_total:z.union([z.number(),z.string()]),online_provider_breakdown:z.array(managedSalesTrackingOnlineProviderAmountSchema).optional().default([]),actual_total:z.union([z.number(),z.string()]),gross_sales:z.union([z.number(),z.string()]),net_sales:z.union([z.number(),z.string()]),evidence_filename:z.string().nullable(),evidence_filenames:z.array(z.string()).max(3).optional().default([]),evidence_count:z.coerce.number().int().min(0).max(3),evidence_available:z.boolean(),pos_total:z.union([z.number(),z.string()]),variance:z.union([z.number(),z.string()]),remarks:z.string().nullable().optional(),
  }).strict()).max(1000),
  cash_rows:z.array(z.object({
    report_id:z.uuid(),row_id:z.uuid(),currency_code:z.enum(["SAR","AED"]).default("SAR"),business_date:dateOnlySchema,entry_date:dateOnlySchema,entry_period:salesTrackingPeriodSchema.nullable(),entered_by:z.string().nullable(),entered_at:z.string().nullable(),branch_id:z.uuid(),branch_name:z.string(),supervisor_user_id:z.uuid(),submitted_by:z.string().nullable(),supervisor_team_id:z.uuid().nullable().optional(),supervisor_team_name:z.string(),submitted_at:z.string(),review_status:z.enum(["none","needs_review","reviewed"]),review_revision:z.number().int().nonnegative(),reviewed_at:z.string().nullable(),reviewed_by_user_id:z.uuid().nullable(),reviewed_by:z.string().nullable(),
    denom_1:z.number().int().nonnegative(),denom_2:z.number().int().nonnegative(),denom_5:z.number().int().nonnegative(),denom_10:z.number().int().nonnegative(),denom_20:z.number().int().nonnegative(),denom_50:z.number().int().nonnegative(),denom_100:z.number().int().nonnegative(),denom_200:z.number().int().nonnegative(),denom_500:z.number().int().nonnegative(),cash_total:z.union([z.number(),z.string()]),remaining_cash:z.union([z.number(),z.string()]),remarks:z.string().nullable().optional(),
  }).strict()).max(1000),
}).strict().transform((result)=>({
  sales_rows:result.sales_rows,
  cash_rows:result.cash_rows.map((row)=>({
    report_id:row.report_id,row_id:row.row_id,currency_code:row.currency_code,business_date:row.business_date,entry_date:row.entry_date,entry_period:row.entry_period,entered_by:row.entered_by,entered_at:row.entered_at,branch_id:row.branch_id,branch_name:row.branch_name,supervisor_user_id:row.supervisor_user_id,submitted_by:row.submitted_by,supervisor_team_id:row.supervisor_team_id,supervisor_team_name:row.supervisor_team_name,submitted_at:row.submitted_at,review_status:row.review_status,review_revision:row.review_revision,reviewed_at:row.reviewed_at,reviewed_by_user_id:row.reviewed_by_user_id,reviewed_by:row.reviewed_by,
    denominations:{"1":row.denom_1,"2":row.denom_2,"5":row.denom_5,"10":row.denom_10,"20":row.denom_20,"50":row.denom_50,"100":row.denom_100,"200":row.denom_200,"500":row.denom_500},
    cash_total:row.cash_total,remaining_cash:row.remaining_cash,remarks:row.remarks,
  })),
}));
const managedInventoryItemsSchema=z.object({
  inventory_month:dateOnlySchema,
  reports:z.array(z.object({
    branch_id:z.uuid(),branch_name:z.string(),branch_code:z.string(),inventory_month:dateOnlySchema,status:z.enum(["submitted","draft","not_submitted"]),
    report_id:z.uuid().nullable(),business_date:dateOnlySchema.nullable(),supervisor_user_id:z.uuid().nullable(),submitted_by:z.string().nullable(),supervisor_team_id:z.uuid().nullable(),supervisor_team_name:z.string().nullable(),updated_at:z.string().nullable(),submitted_at:z.string().nullable(),
    summary:z.object({russian_kg_total:z.union([z.number(),z.string()]),australian_kg_total:z.union([z.number(),z.string()]),total_kg:z.union([z.number(),z.string()]),ready_patty_total:z.union([z.number(),z.string()]),hunch_sauce_total:z.union([z.number(),z.string()]),wastage_total:z.union([z.number(),z.string()]),item_usage_total:z.union([z.number(),z.string()])}).strict(),
    beef_rows:z.array(z.object({row_id:z.uuid(),production_date:dateOnlySchema,russian_kg:z.union([z.number(),z.string()]),australian_kg:z.union([z.number(),z.string()]),fat_kg:z.union([z.number(),z.string()]),total_kg:z.union([z.number(),z.string()]),ready_patty:z.union([z.number(),z.string()]),hunch_sauce_kg:z.union([z.number(),z.string()]),wastage_grams:z.union([z.number(),z.string()])}).strict()).max(62),
    item_usage_rows:z.array(z.object({item_id:z.uuid(),group_name:z.string().min(1).max(120),item_name:z.string().min(1).max(160),usage:z.record(z.string(),z.union([z.number(),z.string()])),total_usage:z.union([z.number(),z.string()])}).strict()).max(200),
  }).strict()).max(250),
}).strict();
const phase4aIssueDetailSchema=z.object({id:uuidLikeSchema,report_id:uuidLikeSchema.nullable(),branch_id:z.uuid(),branch_name:z.string(),business_date:z.string(),submitted_by:z.string().nullable(),checklist_type:managementIssueChecklistTypeSchema,item_id:z.string().nullable().optional(),item_text:z.string().nullable().optional(),affected_staff_id:z.uuid().nullable().optional(),affected_staff_name:z.string().nullable().optional(),remark:z.string(),status:z.string(),created_at:z.string(),record_kind:recordKindSchema.optional(),source_submission_id:uuidLikeSchema.nullable().optional(),evidence:phase4aEvidenceMetadataSchema.nullable().optional()});
function gregorianMonthDayCount(monthStart:string){
  const match=/^(\d{4})-(\d{2})-01$/.exec(monthStart);
  if(!match)return null;
  const year=Number(match[1]),monthIndex=Number(match[2])-1;
  if(monthIndex<0||monthIndex>11)return null;
  return new Date(Date.UTC(year,monthIndex+1,0)).getUTCDate();
}
function managerInventoryCurrentMonth(){
  const parts=new Intl.DateTimeFormat("en-US-u-ca-gregory",{calendar:"gregory",timeZone:"Asia/Riyadh",year:"numeric",month:"2-digit"}).formatToParts(new Date());
  const value=(type:string)=>parts.find((part)=>part.type===type)?.value;
  return `${value("year")}-${value("month")}-01`;
}
const oilCurrentSchema=z.object({
  submission_id:z.uuid().nullable().optional(),
  business_date:dateOnlySchema,
  revision:z.number().int().nonnegative().default(0),
  opening_submitted_at:z.string().nullable().optional(),
  closing_submitted_at:z.string().nullable().optional(),
  opening_submitted:z.boolean(),
  closing_submitted:z.boolean(),
  issue_count:z.number().int().nonnegative().optional(),
  rows:z.array(z.object({
    id:z.uuid().optional(),
    fryer_id:z.string().max(80),
    fryer_label_snapshot:z.string().max(120),
    fryer_short_label_snapshot:z.string().max(40),
    in_use_today:z.boolean(),
    oil_status:z.enum(["pending","new_oil","filtered_oil"]),
    opening_temperature_c:z.union([z.number(),z.string()]).nullable().optional(),
    opening_status:z.enum(["pending","pass","fail"]),
    opening_note:z.string().max(2000),
    closing_tpm_percent:z.union([z.number(),z.string()]).nullable().optional(),
    closing_note:z.string().max(2000),
  }).strict()).max(50),
}).strict();
const coldStorageCurrentSchema=z.object({
  submission_id:z.uuid().nullable().optional(),
  business_date:dateOnlySchema,
  revision:z.number().int().nonnegative().default(0),
  state:z.enum(["none","draft","submitted"]),
  schedule:z.object({schedule_version_id:z.uuid(),schedule_code:z.string().min(1).max(40),schedule_name:z.string().min(1).max(120),slots:z.array(z.object({slot:coldSlotSchema,ordinal:z.number().int().positive().max(48)}).strict()).max(48)}).strict().optional(),
  active_slot:coldSlotSchema.nullable().optional(),next_slot:coldSlotSchema.nullable().optional(),next_transition_at:z.string().nullable().optional(),management_locked:z.boolean().optional(),
  issue_count:z.number().int().nonnegative().optional(),
  equipment:z.array(z.object({
    id:z.uuid().optional(),
    equipment_id:z.string().max(80),
    equipment_code:z.string().min(1).max(24).nullable().optional(),
    equipment_name:z.string().max(120),
    equipment_type:z.enum(["refrigerator","freezer"]),
    active:z.boolean(),
    created_at:z.string().nullable().optional(),
    first_eligible_business_date:dateOnlySchema.nullable().optional(),
    first_eligible_slot:coldSlotSchema.nullable().optional(),
    eligible_for_active_slot:z.boolean().optional(),
  }).strict()).max(100),
  readings:z.array(z.object({
    id:z.uuid().optional(),
    equipment_id:z.string().max(80),
    slot:coldPersistedSlotSchema,
    temperature_c:z.union([z.number(),z.string()]).nullable().optional(),
    status:z.enum(["pending","pass","fail"]),
    corrective_action:z.string().max(2000),
    submitted_at:z.string().nullable().optional(),
    snapshot_equipment_code:z.string().min(1).max(24).nullable().optional(),snapshot_equipment_name:z.string().min(1).max(120).nullable().optional(),snapshot_equipment_type:z.enum(["refrigerator","freezer"]).nullable().optional(),
  }).strict()).max(4800),
}).strict();
const salesTrackingCurrentSchema=z.object({
  report_id:z.uuid().nullable(),
  business_date:dateOnlySchema,
  currency_code:z.enum(["SAR","AED"]),
  state:z.enum(["draft","submitted"]),
  revision:z.number().int().nonnegative().default(0),
  submitted_at:z.string().nullable(),
  submitted_by_user_id:z.uuid().nullable(),
  submitted_by_name_snapshot:z.string().nullable(),
  review_status:z.enum(["none","needs_review","reviewed"]),review_revision:z.number().int().nonnegative(),reviewed_at:z.string().nullable(),reviewed_by_user_id:z.uuid().nullable(),reviewed_by:z.string().nullable(),
  case_id:z.uuid().optional(),version_number:z.number().int().positive().optional(),is_correction_draft:z.boolean().optional(),supersedes_report_id:z.uuid().nullable().optional(),
  attachment:salesTrackingPhotoResponseSchema.nullable(),
  attachments:z.array(salesTrackingPhotoResponseSchema).max(3).optional(),
  source_attachments:z.array(salesTrackingPhotoResponseSchema).max(3).optional(),
  periods:z.array(z.object({id:z.uuid(),entry_period:salesTrackingPeriodSchema,entered_by_user_id:z.uuid(),entered_by_name:z.string(),entered_at:z.string()}).strict()).max(2),
  sales_rows:z.array(z.object({
    id:z.uuid().optional(),
    entry_date:dateOnlySchema,
    entry_period:salesTrackingPeriodSchema.nullable(),entered_by_user_id:z.uuid().nullable(),entered_by_name:z.string().nullable(),entered_at:z.string().nullable(),
    actual_cash:z.union([z.number(),z.string()]),
    actual_credit:z.union([z.number(),z.string()]),
    pos_cash:z.union([z.number(),z.string()]),
    pos_credit:z.union([z.number(),z.string()]),
    online_delivery:z.union([z.number(),z.string()]),
    refund_total:z.union([z.number(),z.string()]),
    online_amounts:z.array(salesTrackingOnlineAmountSchema).optional().default([]),
    remarks:z.string().max(2000).nullable().optional(),
    actual_total:z.union([z.number(),z.string()]).optional(),
    gross_sales:z.union([z.number(),z.string()]).optional(),
    net_sales:z.union([z.number(),z.string()]).optional(),
    pos_total:z.union([z.number(),z.string()]).optional(),
    variance:z.union([z.number(),z.string()]).optional(),
  }).strict()).max(31),
  cash_rows:z.array(z.object({
    id:z.uuid().optional(),
    entry_date:dateOnlySchema,
    entry_period:salesTrackingPeriodSchema.nullable(),entered_by_user_id:z.uuid().nullable(),entered_by_name:z.string().nullable(),entered_at:z.string().nullable(),
    denom_1:z.number().int().nonnegative(),
    denom_2:z.number().int().nonnegative(),
    denom_5:z.number().int().nonnegative(),
    denom_10:z.number().int().nonnegative(),
    denom_20:z.number().int().nonnegative(),
    denom_50:z.number().int().nonnegative(),
    denom_100:z.number().int().nonnegative(),
    denom_200:z.number().int().nonnegative(),
    denom_500:z.number().int().nonnegative(),
    remaining_cash:z.union([z.number(),z.string()]),
    remarks:z.string().max(2000).nullable().optional(),
    cash_total:z.union([z.number(),z.string()]).optional(),
  }).strict()).max(31),
  totals:salesTrackingTotalsSchema,
}).strict().transform((current)=>({
  ...current,
  cash_rows:current.cash_rows.map((row)=>({
    id:row.id,
    entry_date:row.entry_date,
    entry_period:row.entry_period,
    entered_by_user_id:row.entered_by_user_id,
    entered_by_name:row.entered_by_name,
    entered_at:row.entered_at,
    denominations:{
      "1":row.denom_1,
      "2":row.denom_2,
      "5":row.denom_5,
      "10":row.denom_10,
      "20":row.denom_20,
      "50":row.denom_50,
      "100":row.denom_100,
      "200":row.denom_200,
      "500":row.denom_500,
    },
    remaining_cash:row.remaining_cash,
    remarks:row.remarks,
    cash_total:row.cash_total,
  })),
	}));
const financialClosingCurrentSchema=z.object({
  report_id:z.uuid().nullable(),
  branch_id:z.uuid(),
  business_date:dateOnlySchema,
  state:z.enum(["empty","draft","submitted"]),
  revision:z.number().int().nonnegative().default(0),
  branch_name:z.string(),
  branch_code:z.string(),
  branch_city:z.string().nullable(),
  submitted_at:z.string().nullable(),
  submitted_by_user_id:z.uuid().nullable(),
  submitted_by_name_snapshot:z.string().nullable(),
  updated_at:z.string().nullable(),
  completion:z.union([z.number(),z.string()]).transform(Number),
  not_completed_count:z.union([z.number(),z.string()]).transform(Number),
  items:z.array(z.object({
    item_key:financialClosingItemKeySchema,
    status:financialClosingStatusSchema.nullable(),
    reason:z.string(),
    follow_up:z.string(),
  }).strict()).length(10),
}).strict();
const supervisorNotificationSchema=z.object({
  id:z.uuid(),
  organization_id:z.uuid(),
  branch_id:z.uuid(),
  business_date:dateOnlySchema,
  notification_type:z.enum(["oil_tracking_reminder","cold_storage_reminder","financial_closing_reminder","financial_closing_overdue"]),
  checklist_type:z.enum(["oil_tracking","cold_storage","financial_closing"]),
  rule_key:z.enum(["oil_tracking_1800","cold_storage_2000","financial_closing_2200","financial_closing_2300","financial_closing_0200_overdue"]),
  severity:z.enum(["warning","urgent"]),
  read_at:z.string().nullable(),
  resolved_at:z.string().nullable(),
  created_at:z.string(),
  payload:z.record(z.string(),z.unknown()),
}).strict();
const supervisorNotificationListSchema=z.array(supervisorNotificationSchema).max(50);
const supervisorNotificationResponseSchema=z.object({notifications:supervisorNotificationListSchema,unread_count:z.number().int().nonnegative()}).strict();
const inventoryItemsCurrentSchema=z.object({
  report_id:z.uuid().nullable().optional(),
  business_date:dateOnlySchema,
  inventory_month:dateOnlySchema.optional(),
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
    production_date:dateOnlySchema,
    russian_kg:z.union([z.number(),z.string()]),
    australian_kg:z.union([z.number(),z.string()]),
    fat_kg:z.union([z.number(),z.string()]),
    total_kg:z.union([z.number(),z.string()]).optional(),
    ready_patty:z.union([z.number(),z.string()]),
    hunch_sauce_kg:z.union([z.number(),z.string()]),
    wastage_grams:z.union([z.number(),z.string()]),
    russian_label_snapshot:z.string().nullable().optional().default(null),
    australian_label_snapshot:z.string().nullable().optional().default(null),
    hunch_sauce_label_snapshot:z.string().nullable().optional().default(null),
    updated_at:z.string().nullable().optional(),
    updated_by_user_id:z.uuid().nullable().optional(),
  }).strict()).max(62),
  item_usage:z.object({
    usage_month:dateOnlySchema,
    items:z.array(z.object({
      id:z.uuid().optional(),
      group_name:z.string().min(1).max(120),
      item_name:z.string().min(1).max(160),
      usage:z.record(z.string(),z.union([z.number(),z.string()])),
    }).strict()).max(200),
  }).strict(),
}).strict();
type SupervisorReportList=z.infer<typeof phase4aListSchema>;
type ManagementIssueList=z.infer<typeof phase4aIssueListSchema>;

function sortSupervisorReports(reports:SupervisorReportList["reports"]){
  return [...reports].sort((a,b)=>{
    const date=b.business_date.localeCompare(a.business_date);
    return date!==0?date:(b.submitted_at??"").localeCompare(a.submitted_at??"");
  });
}

function supervisorReportIdentity(report:SupervisorReportList["reports"][number]){
  return `${report.record_kind??"submission"}:${report.checklist_type}:${report.id}:${report.business_date}`;
}

function mergeSupervisorReportLists(page:number,pageSize:number,...lists:SupervisorReportList[]):SupervisorReportList{
  const merged=lists.flatMap((list)=>list.reports);
  const uniqueByIdentity=new Map<string,SupervisorReportList["reports"][number]>();
  for(const report of merged)uniqueByIdentity.set(supervisorReportIdentity(report),report);
  const reports=sortSupervisorReports([...uniqueByIdentity.values()]).slice((page-1)*pageSize,page*pageSize);
  const duplicateCount=merged.length-uniqueByIdentity.size;
  return {reports,page,page_size:pageSize,total:Math.max(0,lists.reduce((sum,list)=>sum+list.total,0)-duplicateCount)};
}

function emptySupervisorReportList(page:number,pageSize:number):SupervisorReportList{
  return {reports:[],page,page_size:pageSize,total:0};
}

function compareManagementIssues(a:ManagementIssueList["issues"][number],b:ManagementIssueList["issues"][number]){
  const created=b.created_at.localeCompare(a.created_at);
  return created!==0?created:a.id.localeCompare(b.id);
}

function sortManagementIssues(issues:ManagementIssueList["issues"]){
  return [...issues].sort(compareManagementIssues);
}

function mergeManagementIssueLists(page:number,pageSize:number,...lists:ManagementIssueList[]):ManagementIssueList{
  const issues=sortManagementIssues(lists.flatMap((list)=>list.issues)).slice((page-1)*pageSize,page*pageSize);
  return {issues,page,page_size:pageSize,total:lists.reduce((sum,list)=>sum+list.total,0)};
}

const defaultManagementIssueMergedWindowLimit=2000;

function getManagementIssueMergedWindowLimit():number{
  const raw=process.env.MANAGEMENT_ISSUE_MERGED_WINDOW_LIMIT;
  if(!raw)return defaultManagementIssueMergedWindowLimit;
  const parsed=Number.parseInt(raw,10);
  return Number.isFinite(parsed)&&parsed>0?parsed:defaultManagementIssueMergedWindowLimit;
}

async function collectManagementIssueSourceWindow(
  requestedWindow:number,
  load:(page:number,pageSize:number)=>Promise<unknown>,
):Promise<ManagementIssueList>{
  const issues:ManagementIssueList["issues"]=[];
  const seenIds=new Set<string>();
  let sourcePage=1,total:number|undefined,previous:ManagementIssueList["issues"][number]|undefined;
  do{
    const pageSize=50;
    const page=phase4aIssueListSchema.parse(await load(sourcePage,pageSize));
    if(page.page!==sourcePage||page.page_size!==pageSize||(total!==undefined&&page.total!==total)){
      throw new HttpError(409,"conflict","The issue list changed. Refresh and try again.");
    }
    total=page.total;
    for(const issue of page.issues){
      if(seenIds.has(issue.id)||(previous!==undefined&&compareManagementIssues(previous,issue)>0)){
        throw new HttpError(409,"conflict","The issue list changed. Refresh and try again.");
      }
      seenIds.add(issue.id);
      issues.push(issue);
      previous=issue;
    }
    if(page.issues.length<pageSize)break;
    sourcePage+=1;
  }while(issues.length<Math.min(total,requestedWindow));
  if(issues.length<Math.min(total,requestedWindow)){
    throw new HttpError(409,"conflict","The issue list changed. Refresh and try again.");
  }
  return {issues:issues.slice(0,requestedWindow),page:1,page_size:Math.min(50,requestedWindow),total};
}

function emptyManagementIssueList(page:number,pageSize:number):ManagementIssueList{
  return {issues:[],page,page_size:pageSize,total:0};
}

function issueDetailWithSourceMetadata(detail:unknown){
  if(typeof detail!=="object"||detail===null)return detail;
  const record=detail as Record<string,unknown>;
  const itemId=typeof record.item_id==="string"?record.item_id:"";
  const derived=itemId==="not_checked"||itemId.startsWith("missed:");
  return {
    ...record,
    record_kind:typeof record.record_kind==="string"?record.record_kind:derived?"derived_missing":"submission",
    source_submission_id:typeof record.source_submission_id==="string"?record.source_submission_id:derived?null:record.report_id,
  };
}

function oilReportLabel(value:string|null|undefined){
  return value?value.replaceAll("_"," ").replace(/\b\w/g,(letter)=>letter.toUpperCase()):"Not recorded";
}

function coldStorageEquipmentLabel(row:{equipment_code?:string|null;equipment_name:string}){
  return row.equipment_code?`${row.equipment_code} - ${row.equipment_name}`:row.equipment_name;
}

function oilReportDetailWithItems(detail:z.infer<typeof phase4aDetailSchema>){
  if(detail.checklist_type!=="oil_tracking"||!detail.rows)return detail;
  const rows=detail.rows as z.infer<typeof oilReportRowSchema>[];
  return {
    ...detail,
    items:rows.map((row)=>({
      item_id:row.fryer_id,
      item_text:[
        row.fryer_label,
        row.in_use_today?"In use":"Inactive",
        `Oil ${oilReportLabel(row.oil_status)}`,
        `Opening ${row.opening_temperature_c==null?"not recorded":`${row.opening_temperature_c}C`} ${oilReportLabel(row.opening_status)}`,
        `Closing TPM ${row.closing_tpm_percent==null?"not recorded":`${row.closing_tpm_percent}%`} ${oilReportLabel(row.tpm_classification)}`,
      ].join(" · "),
      answer:!row.in_use_today?"inactive":row.opening_status==="fail"||(["nearing_end","filtering_required","change_discard"] as Array<string|null|undefined>).includes(row.tpm_classification)?"issue_found":"completed",
      remark:[row.opening_note&&`Opening note: ${row.opening_note}`,row.closing_note&&`Closing note: ${row.closing_note}`].filter(Boolean).join("\n"),
    })),
  };
}

function coldStorageReportDetailWithItems(
  detail:z.infer<typeof phase4aDetailSchema>,
  attachments: readonly ColdStorageSignedAttachment[] = [],
){
  if(detail.record_kind==="derived_missing")return detail;
  if(detail.checklist_type!=="cold_storage"||!detail.rows)return detail;
  const rows=detail.rows as z.infer<typeof coldStorageReportRowSchema>[];
  const photoByKey=new Map<string,ColdStorageSignedAttachment>();
  for(const att of attachments){
    photoByKey.set(`${att.equipment_id}::${att.slot}`,att);
  }
  const enrichedRows=rows.map((row)=>{
    const att=photoByKey.get(`${row.equipment_id}::${row.slot}`);
    if(!att)return row;
    return {
      ...row,
      photo:{
        id:att.id,
        url:att.url,
        mime_type:att.mime_type,
        size_bytes:att.size_bytes,
        original_filename:att.original_filename,
        availability:att.availability,
      },
    };
  });
  return {
    ...detail,
    rows:enrichedRows,
    items:enrichedRows.map((row)=>({
      item_id:`${row.equipment_id}-${row.slot}`,
      item_text:[
        coldStorageEquipmentLabel(row),
        oilReportLabel(row.equipment_type),
        row.active?"Active":"Inactive",
        row.slot,
        row.temperature_c==null?"Temperature not recorded":`${row.temperature_c}C`,
      ].join(" · "),
      answer:!row.active?"inactive":row.status==="fail"?"issue_found":"completed",
      remark:row.corrective_action,
    })),
  };
}

function checklistError(error:unknown){
 if(error instanceof ChecklistAlreadySubmittedError)return new HttpError(409,"already_submitted","This checklist has already been submitted and is read-only.");
 if(error instanceof ChecklistConflictError)return new HttpError(409,"conflict","A final report already exists or the replay key conflicts.");
 if(error instanceof SalesTrackingOnlineProviderBreakdownRequiredError)return new HttpError(422,"unprocessable_entity","Enter the online order breakdown before saving.");
 if(error instanceof ChecklistInputError)return new HttpError(422,"unprocessable_entity","Checklist answers are incomplete or no longer eligible.");
 if(error instanceof ChecklistAccessError)return new HttpError(403,"forbidden","Access is denied.");
 return new HttpError(503,"service_unavailable","The service is unavailable.");
}

function salesTrackingPeriodError(error:unknown){
 if(error instanceof ChecklistConflictError)return new HttpError(409,"conflict","The Sales Tracking report changed. Refresh and try again.");
 if(error instanceof ChecklistInputError)return new HttpError(400,"bad_request","The request is invalid.");
 if(error instanceof ChecklistAccessError)return new HttpError(403,"forbidden","Access is denied.");
 return new HttpError(503,"service_unavailable","The service is unavailable.");
}

function dailyBusinessReportError(error:unknown){
 if(error instanceof ChecklistConflictError)return new HttpError(409,"conflict","Daily business report conflict.");
 if(error instanceof ChecklistInputError)return new HttpError(400,"bad_request","The request is invalid.");
 if(error instanceof ChecklistAccessError||error instanceof DailyBusinessReportAccessError)return new HttpError(403,"forbidden","Access is denied.");
 if(error instanceof ChecklistNotFoundError||error instanceof DailyBusinessReportNotFoundError)return new HttpError(404,"not_found","Daily business report not found.");
 if(error instanceof DailyBusinessReportError)return new HttpError(error.status,error.code,error.message);
 return new HttpError(503,"service_unavailable","The service is unavailable.");
}

function inventoryBeefProductionRowUpdateError(error:unknown){
 if(error instanceof ChecklistConflictError)return new HttpError(409,"conflict","This Beef Production row changed or the month is already closed. Refresh and try again.");
 if(error instanceof ChecklistInputError)return new HttpError(422,"unprocessable_entity","The Beef Production values are invalid.");
 if(error instanceof ChecklistAccessError)return new HttpError(403,"forbidden","Access is denied.");
 if(error instanceof ChecklistNotFoundError)return new HttpError(404,"not_found","The Beef Production row was not found.");
 return new HttpError(500,"service_unavailable","Unable to update Beef Production right now.");
}

function inventoryBeefProductionRowCreateError(error:unknown){
 if(error instanceof ChecklistConflictError)return new HttpError(409,"conflict","A Beef Production entry already exists for this date.");
 if(error instanceof ChecklistInputError)return new HttpError(422,"unprocessable_entity","The Beef Production values or date are invalid.");
 if(error instanceof ChecklistAccessError)return new HttpError(403,"forbidden","Access is denied.");
 if(error instanceof ChecklistNotFoundError)return new HttpError(404,"not_found","The Inventory Items scope was not found.");
 return new HttpError(500,"service_unavailable","Unable to create Beef Production right now.");
}

function inventoryItemUsageEditError(error:unknown){
 if(error instanceof ChecklistConflictError)return new HttpError(409,"conflict","This Item Usage entry changed or the month is already closed. Refresh and try again.");
 if(error instanceof ChecklistInputError)return new HttpError(422,"unprocessable_entity","The Item Usage values are invalid.");
 if(error instanceof ChecklistAccessError||error instanceof ChecklistNotFoundError)return new HttpError(403,"forbidden","Access is denied.");
 return new HttpError(503,"service_unavailable","Unable to update Item Usage right now.");
}

function catalogError(error:unknown){
 if(error instanceof ChecklistConflictError)return new HttpError(409,"conflict","Catalog data conflicts with an existing product or inventory item.");
 if(error instanceof ChecklistInputError)return new HttpError(422,"unprocessable_entity","The catalog request is invalid or violates a business rule.");
 if(error instanceof ChecklistAccessError)return new HttpError(403,"forbidden","Access is denied.");
 if(error instanceof ChecklistNotFoundError)return new HttpError(404,"not_found","The catalog resource was not found.");
 return new HttpError(503,"service_unavailable","The service is unavailable.");
}

function productSalesError(error:unknown){
 if(error instanceof ChecklistConflictError)return new HttpError(409,"conflict","Product sales data has been modified by another request.");
 if(error instanceof ChecklistInputError)return new HttpError(422,"unprocessable_entity","The product sales request is invalid or violates a business rule.");
 if(error instanceof ChecklistAccessError)return new HttpError(403,"forbidden","Access is denied.");
 return new HttpError(503,"service_unavailable","The service is unavailable.");
}

function productSalesDeleteError(error:unknown){
 if(error instanceof ChecklistConflictError)return new HttpError(409,"conflict","Product sales data has been modified by another request.");
 if(error instanceof ChecklistInputError)return new HttpError(422,"unprocessable_entity","The product sales delete request is invalid or violates a business rule.");
 if(error instanceof ChecklistAccessError)return new HttpError(403,"forbidden","Access is denied.");
 if(error instanceof ChecklistNotFoundError)return new HttpError(404,"not_found","The saved product sale was not found.");
 return new HttpError(500,"service_unavailable","Unable to delete the saved product right now.");
}

function dailyWasteError(error:unknown){
 if(error instanceof ChecklistConflictError)return new HttpError(409,"conflict","Daily waste data has been modified by another request.");
 if(error instanceof ChecklistInputError)return new HttpError(422,"unprocessable_entity","The daily waste request is invalid or violates a business rule.");
 if(error instanceof ChecklistAccessError)return new HttpError(403,"forbidden","Access is denied.");
 return new HttpError(503,"service_unavailable","The service is unavailable.");
}

function dailyInventoryError(error:unknown){
 if(error instanceof ChecklistConflictError)return new HttpError(409,"conflict","Daily inventory data has been modified by another request.");
 if(error instanceof ChecklistInputError)return new HttpError(422,"unprocessable_entity","The daily inventory request is invalid or violates a business rule.");
 if(error instanceof ChecklistAccessError)return new HttpError(403,"forbidden","Access is denied.");
 return new HttpError(503,"service_unavailable","The service is unavailable.");
}

function hasTargetBranchManagerAccess(context:{branches:Array<{id:string;role:string}>},branchId:string){
 return context.branches.some((branch)=>branch.id===branchId&&branch.role==="branch_manager");
}

const oilTrackingCorrelationPrefix = "OIL_TRACKING_CORRELATION";
function safeHeader(value: string | undefined) {
 if(!value)return null;
 const trimmed=value.trim();
 return trimmed.length?trimmed.slice(0,240):null;
}
function oilTrackingCorrelationId(request: Request) {
 const parsed=z.uuid().safeParse(request.header("X-Oil-Tracking-Correlation-Id"));
 return parsed.success?parsed.data:null;
}
function logOilTrackingCorrelation(request:Request,details:Record<string,unknown>){
 console.info(oilTrackingCorrelationPrefix,{
  requestId:request.id,
  timestamp:new Date().toISOString(),
  correlationId:oilTrackingCorrelationId(request),
  branchId:request.params.branchId,
  userAgent:safeHeader(request.get("user-agent")),
  host:safeHeader(request.get("host")),
  origin:safeHeader(request.get("origin")),
  referer:safeHeader(request.get("referer")),
  ...details,
 });
}

const coldStorageDraftDiagnosticPrefix="COLD_STORAGE_DRAFT_DIAGNOSTIC";
const coldStorageDraftCircuitBreakerPrefix="COLD_STORAGE_DRAFT_CIRCUIT_BREAKER";
const coldStorageDraftEventSource=z.enum(["temperature_blur","remarks_blur","equipment_fallback"]);
function safeDiagnosticRuntimeValue(value:string|undefined){
 const normalized=value?.trim();
 return normalized&&/^[A-Za-z0-9._-]{1,120}$/.test(normalized)?normalized:null;
}
function deploymentReleaseSha(){
 for(const value of [process.env.RELEASE_SHA,process.env.GIT_COMMIT_SHA,process.env.SOURCE_VERSION,process.env.RAILWAY_GIT_COMMIT_SHA,process.env.VERCEL_GIT_COMMIT_SHA]){
  const normalized=safeDiagnosticRuntimeValue(value);
  if(normalized)return normalized;
 }
 return null;
}
function coldStorageUuidHeader(request:Request,name:string){
 const parsed=z.uuid().safeParse(request.header(name));
 return parsed.success?parsed.data:null;
}
function coldStorageEventSourceHeader(request:Request):ColdStorageDraftEventSource|null{
 const parsed=coldStorageDraftEventSource.safeParse(request.header("X-Cold-Storage-Event-Source"));
 return parsed.success?parsed.data:null;
}
function coldStorageReleaseHeader(request:Request){
 return safeDiagnosticRuntimeValue(request.header("X-Frontend-Release"));
}
function createColdStorageDraftDiagnosticContext(request:Request):ColdStorageDraftDiagnosticContext{
 return{
  backendRequestId:request.id,
  correlationId:coldStorageUuidHeader(request,"X-Cold-Storage-Correlation-Id"),
  clientInstanceId:coldStorageUuidHeader(request,"X-Cold-Storage-Client-Instance-Id"),
  eventSource:coldStorageEventSourceHeader(request),
  actorUserId:null,
  branchId:null,
  expectedRevision:null,
  frontendRelease:coldStorageReleaseHeader(request),
  backendRelease:deploymentReleaseSha(),
  userAgent:safeHeader(request.header("X-Cold-Storage-Client-User-Agent"))??safeHeader(request.get("user-agent")),
  origin:safeHeader(request.header("X-Cold-Storage-Client-Origin"))??safeHeader(request.get("origin")),
  referer:safeHeader(request.header("X-Cold-Storage-Client-Referer"))??safeHeader(request.get("referer")),
  containerId:safeDiagnosticRuntimeValue(process.env.HOSTNAME),
  processId:process.pid,
 };
}
function logColdStorageDraftDiagnostic(event:ColdStorageDraftDiagnosticEvent){
 try{console.info(`${coldStorageDraftDiagnosticPrefix} ${JSON.stringify(event)}`);}catch{/* Diagnostics must never affect a request. */}
}
function logColdStorageDraftCircuitBreaker(input:{requestId:string;correlationId:string|null;actorUserId:string;branchId:string;expectedRevision:number;timestamp:string}){
 try{console.info(`${coldStorageDraftCircuitBreakerPrefix} ${JSON.stringify(input)}`);}catch{/* Diagnostics must never affect a request. */}
}
export function attachColdStorageDraftRequestLifecycle(request:Request,response:Response,context:ColdStorageDraftDiagnosticContext,log:(event:ColdStorageDraftDiagnosticEvent)=>void=logColdStorageDraftDiagnostic){
 const emit=(event:ColdStorageDraftDiagnosticEvent["event"],status:number|null)=>{try{log({...context,event,timestamp:new Date().toISOString(),status});}catch{/* Diagnostics must never affect a request. */}};
 request.once("aborted",()=>emit("cold_storage_request_aborted",null));
 response.once("finish",()=>emit("cold_storage_response_finished",response.statusCode));
 response.once("close",()=>{if(!response.writableFinished)emit("cold_storage_response_closed",response.statusCode);});
}

function dailyAuditPersistenceError(error:unknown){
 if(error instanceof OperationalConflictError)return new HttpError(409,"conflict","This Daily Audit changed or has already been submitted. Refresh and try again.");
 if(error instanceof OperationalInputError)return new HttpError(422,"unprocessable_entity","The Daily Audit is invalid or incomplete.");
 if(error instanceof OperationalAccessError)return new HttpError(403,"forbidden","Access is denied.");
 return new HttpError(503,"service_unavailable","The service is unavailable.");
}

function evidenceError(error:unknown){
 if(error instanceof EvidenceConflictError)return new HttpError(409,"conflict","Evidence cannot be changed after submission.");
 if(error instanceof EvidenceInputError)return new HttpError(422,"unprocessable_entity","The evidence photo is invalid or unavailable.");
 if(error instanceof EvidenceAccessError)return new HttpError(403,"forbidden","Access is denied.");
 if(error instanceof EvidenceUnavailableError)return new HttpError(503,"service_unavailable","Evidence storage is temporarily unavailable.");
 return new HttpError(503,"service_unavailable","Evidence storage is temporarily unavailable.");
}

type OpeningSubmit403Reason = "password_change_required" | "checklist_persistence_missing" | "user_context_forbidden" | "evidence_access_denied" | "checklist_access_denied";

class OpeningSubmitForbiddenError extends HttpError {
 readonly openingSubmit403Reason: OpeningSubmit403Reason;
 constructor(reason: OpeningSubmit403Reason) {
  super(403, "forbidden", "Access is denied.");
  this.openingSubmit403Reason = reason;
 }
}

function logOpeningSubmit403Diagnostic(request: Request, reason: OpeningSubmit403Reason) {
 console.warn("OPENING_SUBMIT_403_DIAGNOSTIC " + JSON.stringify({
  operation: "submit_opening_checklist",
  requestId: request.id ?? null,
  status: 403,
  code: "forbidden",
  reason,
 }));
}

function openingSubmitRouteError(error: unknown, request: Request, openingRequest: boolean) {
 const mapped = error instanceof HttpError
  ? error
  : error instanceof EvidenceAccessError || error instanceof EvidenceInputError || error instanceof EvidenceUnavailableError
    ? evidenceError(error)
    : checklistError(error);
 if (openingRequest && mapped.status === 403) {
  const reason: OpeningSubmit403Reason = error instanceof OpeningSubmitForbiddenError
   ? error.openingSubmit403Reason
   : error instanceof EvidenceAccessError
     ? "evidence_access_denied"
     : error instanceof ChecklistAccessError
       ? "checklist_access_denied"
       : "user_context_forbidden";
  logOpeningSubmit403Diagnostic(request, reason);
 }
 return mapped;
}

function brandingError(error: unknown) {
  if (error instanceof BrandingInputError) return new HttpError(422, "unprocessable_entity", "The branding image is invalid or unavailable.");
  if (error instanceof BrandingAccessError) return new HttpError(403, "forbidden", "Access is denied.");
  if (error instanceof BrandingUnavailableError) return new HttpError(503, "service_unavailable", "Branding storage is temporarily unavailable.");
  return new HttpError(503, "service_unavailable", "Branding storage is temporarily unavailable.");
}

function trainingMediaError(error:unknown){
 if(error instanceof TrainingMediaInputError)return new HttpError(422,"unprocessable_entity","The Training image is invalid or unavailable.");
 if(error instanceof TrainingMediaAccessError)return new HttpError(403,"forbidden","Access is denied.");
 if(error instanceof TrainingMediaNotFoundError)return new HttpError(404,"not_found","The Training image is unavailable.");
 if(error instanceof TrainingMediaConflictError)return new HttpError(409,"conflict","The Training draft changed or is no longer editable.");
 if(error instanceof TrainingMediaUnavailableError)return new HttpError(503,"service_unavailable","Training image storage is temporarily unavailable.");
 return new HttpError(503,"service_unavailable","Training image storage is temporarily unavailable.");
}
function trainingPublicationError(error:unknown){
 if(error instanceof TrainingPublicationInputError)return new HttpError(400,"bad_request","The Training publication request is invalid.");
 if(error instanceof TrainingPublicationAccessError)return new HttpError(403,"forbidden","Access is denied.");
 if(error instanceof TrainingPublicationConflictError)return new HttpError(409,"conflict","The Training publication state has changed or is not ready.");
 if(error instanceof TrainingPublicationNotFoundError)return new HttpError(404,"not_found","The requested Training publication record was not found.");
 if(error instanceof TrainingPublicationUnavailableError)return new HttpError(503,"service_unavailable","Training publication is temporarily unavailable.");
 return new HttpError(503,"service_unavailable","Training publication is temporarily unavailable.");
}
function trainingQuestionAuthoringError(error: unknown) {
  if (error instanceof AdminInputError) return new HttpError(422, "unprocessable_entity", "The question draft is invalid.");
  if (error instanceof AdminConflictError) return new HttpError(409, "conflict", "The question draft changed or conflicts with another edit.");
  if (error instanceof AdminNotFoundError) return new HttpError(404, "not_found", "The requested question draft was not found.");
  if (error instanceof AdminAccessError) return new HttpError(403, "forbidden", "Access is denied.");
  return new HttpError(503, "service_unavailable", "Question authoring is temporarily unavailable.");
}

function operationalPurchaseError(error: unknown) {
  if (error instanceof OperationalInputError) return new HttpError(422, "unprocessable_entity", "The purchase log is invalid.");
  if (error instanceof OperationalConflictError) return new HttpError(409, "conflict", "The purchase log conflicts with current team data.");
  if (error instanceof OperationalAttachmentNotFoundError) return new HttpError(404, "not_found", "The receipt is unavailable.");
  if (error instanceof OperationalAccessError) return new HttpError(403, "forbidden", "Access is denied.");
  return new HttpError(503, "service_unavailable", "Purchase Log is temporarily unavailable.");
}

function operationalPurchaseRequestError(error: unknown) {
  if (error instanceof OperationalInputError) return new HttpError(422, "unprocessable_entity", "The purchase request is invalid.");
  if (error instanceof OperationalConflictError) return new HttpError(409, "conflict", "The purchase request conflicts with current workflow state.");
  if (error instanceof OperationalAccessError) return new HttpError(403, "forbidden", "Access is denied.");
  return new HttpError(503, "service_unavailable", "Purchase Requests are temporarily unavailable.");
}

function operationalPurchasingAttachmentError(error: unknown) {
  if (error instanceof OperationalAttachmentNotFoundError) return new HttpError(404, "not_found", "The attachment is unavailable.");
  if (error instanceof OperationalAccessError) return new HttpError(403, "forbidden", "Access is denied.");
  return new HttpError(503, "service_unavailable", "The attachment preview is temporarily unavailable.");
}

function purchaseRequestDetailsForOperation(items: z.infer<typeof purchaseRequestDetailItemBodySchema>[]) {
  return items.map((item) => {
    const { attachments: rawAttachments, ...detail } = item;
    return {
    ...detail,
    ...(rawAttachments ? { attachments: rawAttachments.map((attachment) => {
      if (!("content_base64" in attachment)) return { id: attachment.id };
      let bytes: Buffer;
      try {
        bytes = Buffer.from(attachment.content_base64, "base64");
      } catch {
        throw new HttpError(400, "bad_request", "The request is invalid.");
      }
      if (bytes.length === 0 || bytes.length > MAX_PURCHASE_INVOICE_BYTES) {
        throw new HttpError(413, "payload_too_large", "The attachment must be 5 MB or smaller.");
      }
      return {
        id: attachment.id,
        bytes,
        mimeType: attachment.mime_type,
        originalName: attachment.original_name?.trim() || "receipt",
      };
    }) } : {}),
  };
  });
}

const purchaseRequestProductPhotoRawBody = express.raw({
  type: (request) => String(request.headers["content-type"] ?? "").toLowerCase().startsWith("multipart/form-data"),
  limit: MAX_PURCHASE_REQUEST_PRODUCT_PHOTO_BYTES + 64 * 1024,
});

function parseMultipartProductPhoto(request: Request) {
  const contentType = String(request.header("content-type") ?? "");
  const boundaryMatch = /boundary=(?:"([^"]+)"|([^;]+))/iu.exec(contentType);
  if (!boundaryMatch) throw new HttpError(400, "bad_request", "The request is invalid.");
  const boundaryValue = (boundaryMatch[1] ?? boundaryMatch[2] ?? "").trim();
  if (!boundaryValue) throw new HttpError(400, "bad_request", "The request is invalid.");
  if (!Buffer.isBuffer(request.body)) throw new HttpError(400, "bad_request", "The request is invalid.");
  const body = request.body as Buffer;
  const boundary = Buffer.from(`--${boundaryValue}`, "utf8");
  let cursor = 0;
  let file: { bytes: Buffer; mimeType: z.infer<typeof purchaseRequestProductPhotoMime>; originalName: string } | null = null;
  while (cursor < body.length) {
    const boundaryStart = body.indexOf(boundary, cursor);
    if (boundaryStart < 0) break;
    const afterBoundary = boundaryStart + boundary.length;
    if (body.subarray(afterBoundary, afterBoundary + 2).toString("ascii") === "--") break;
    let partStart = afterBoundary;
    if (body.subarray(partStart, partStart + 2).toString("ascii") === "\r\n") partStart += 2;
    const headerEnd = body.indexOf(Buffer.from("\r\n\r\n", "ascii"), partStart);
    if (headerEnd < 0) break;
    const headers = body.subarray(partStart, headerEnd).toString("latin1");
    const contentStart = headerEnd + 4;
    const nextBoundary = body.indexOf(boundary, contentStart);
    if (nextBoundary < 0) break;
    let contentEnd = nextBoundary;
    if (contentEnd >= 2 && body.subarray(contentEnd - 2, contentEnd).toString("ascii") === "\r\n") contentEnd -= 2;
    const disposition = /content-disposition:\s*form-data;[^\r\n]*/iu.exec(headers)?.[0] ?? "";
    const filenameMatch = /filename="([^"]*)"/iu.exec(disposition);
    if (filenameMatch) {
      if (file) throw new HttpError(400, "bad_request", "Only one product photo is allowed.");
      const mimeTypeRaw = /content-type:\s*([^\r\n]+)/iu.exec(headers)?.[1]?.trim().toLowerCase() ?? "";
      const mimeType = purchaseRequestProductPhotoMime.safeParse(mimeTypeRaw);
      if (!mimeType.success) throw new HttpError(415, "unprocessable_entity", "Unsupported image type.");
      const bytes = Buffer.from(body.subarray(contentStart, contentEnd));
      if (bytes.length === 0 || bytes.length > MAX_PURCHASE_REQUEST_PRODUCT_PHOTO_BYTES) throw new HttpError(413, "payload_too_large", "Image must be 5 MB or smaller.");
      file = {
        bytes,
        mimeType: mimeType.data,
        originalName: decodeUploadFilename(filenameMatch[1]) ?? (filenameMatch[1]?.trim() || "product-photo"),
      };
    }
    cursor = nextBoundary + boundary.length;
  }
  if (!file) throw new HttpError(400, "bad_request", "A product photo is required.");
  return file;
}

function operationalSupplierReceivingError(error: unknown) {
  if (error instanceof OperationalInputError) return new HttpError(422, "unprocessable_entity", "The supplier receiving entry is invalid.");
  if (error instanceof OperationalConflictError) return new HttpError(409, "conflict", "The supplier receiving entry conflicts with current team data.");
  if (error instanceof OperationalAttachmentNotFoundError) return new HttpError(404, "not_found", "The receiving photo is unavailable.");
  if (error instanceof OperationalAccessError) return new HttpError(403, "forbidden", "Access is denied.");
  return new HttpError(503, "service_unavailable", "Supplier Receiving is temporarily unavailable.");
}

function operationalColdStorageEquipmentError(error: unknown) {
  if (error instanceof OperationalInputError) return new HttpError(400, "bad_request", "The Cold Storage equipment is invalid.");
  if (error instanceof OperationalDuplicateColdStorageEquipmentCodeError) return new HttpError(409, "duplicate_equipment_code", "Equipment code already exists.");
  if (error instanceof OperationalConflictError) return new HttpError(409, "conflict", "An active equipment name already exists for this branch.");
  if (error instanceof OperationalAccessError) return new HttpError(403, "forbidden", "Access is denied.");
  return new HttpError(503, "service_unavailable", "Cold Storage equipment is temporarily unavailable.");
}

function operationalMaintenanceIssueError(error: unknown) {
  if (error instanceof OperationalInputError) return new HttpError(422, "unprocessable_entity", "The maintenance issue is invalid.");
  if (error instanceof OperationalConflictError) return new HttpError(409, "conflict", "The maintenance issue conflicts with current workflow state.");
  if (error instanceof OperationalAccessError) return new HttpError(403, "forbidden", "Access is denied.");
  return new HttpError(503, "service_unavailable", "Maintenance issues are temporarily unavailable.");
}

function maintenancePushError(error: unknown) {
  if (error instanceof MaintenancePushInputError) return new HttpError(422, "unprocessable_entity", "The push subscription is invalid.");
  if (error instanceof MaintenancePushConflictError) return new HttpError(409, "conflict", "This browser subscription belongs to another account.");
  if (error instanceof MaintenancePushAccessError) return new HttpError(403, "forbidden", "Access is denied.");
  if (error instanceof MaintenancePushUnavailableError) return new HttpError(503, "service_unavailable", "Maintenance notifications are temporarily unavailable.");
  return new HttpError(503, "service_unavailable", "Maintenance notifications are temporarily unavailable.");
}

function browserPushError(error: unknown) {
  if (error instanceof MaintenancePushInputError) return new HttpError(422, "unprocessable_entity", "The push subscription is invalid.");
  if (error instanceof MaintenancePushConflictError) return new HttpError(409, "conflict", "This browser subscription belongs to another account.");
  if (error instanceof MaintenancePushAccessError) return new HttpError(403, "forbidden", "Access is denied.");
  if (error instanceof MaintenancePushUnavailableError) return new HttpError(503, "service_unavailable", "Notifications are temporarily unavailable.");
  return new HttpError(503, "service_unavailable", "Notifications are temporarily unavailable.");
}

function managerNotificationError(error: unknown) {
  if (error instanceof ManagerNotificationInputError) return new HttpError(422, "unprocessable_entity", "The notification request is invalid.");
  if (error instanceof ManagerNotificationConflictError) return new HttpError(409, "conflict", "This browser subscription belongs to another account.");
  if (error instanceof ManagerNotificationRateLimitError) return new HttpError(429, "rate_limited", "Too many notification requests. Try again later.");
  if (error instanceof ManagerNotificationAccessError) return new HttpError(403, "forbidden", "Access is denied.");
  if (error instanceof ManagerNotificationUnavailableError) return new HttpError(503, "service_unavailable", "Notifications are temporarily unavailable.");
  return new HttpError(503, "service_unavailable", "Notifications are temporarily unavailable.");
}

function schedulerSecretIsValid(request: Request, configuredSecret: string | undefined) {
  if (!configuredSecret) return false;
  const supplied = request.header("X-Scheduler-Secret") ?? "";
  const expected = Buffer.from(configuredSecret, "utf8");
  const actual = Buffer.from(supplied, "utf8");
  return actual.length === expected.length && timingSafeEqual(actual, expected);
}

function logSupervisorProvisioningFailure(
  request: Request,
  error: unknown,
  fallbackStage: "auth_create" | "database_finalize",
) {
  request.safeFailureLogged = true;
  if (request.app.get("env") === "test") return;

  const details: {
    requestId: string;
    stage: "auth_create" | "database_finalize";
    reason: string;
    upstreamStatus?: number;
    databaseCode?: string;
  } = {
    requestId: request.id,
    stage: fallbackStage,
    reason: "unexpected_error",
  };

  if (error instanceof ProvisioningStageError) {
    details.stage = error.stage === "auth_create" ? "auth_create" : "database_finalize";
    details.reason = error.category;
    if (typeof error.status === "number") details.upstreamStatus = error.status;
    if (error.stage === "database_finalize" && error.databaseCode) details.databaseCode = error.databaseCode;
  }

  console.error("[supervisor-provisioning] failed", details);
}

function evidenceLengthGuard(request:Request,_response:Response,next:NextFunction){
 const raw=request.headers["content-length"];
 if(typeof raw!=="string"||!/^\d+$/.test(raw)||request.headers["transfer-encoding"]){next(new HttpError(411,"bad_request","A valid content length is required."));return;}
 const length=Number(raw);
 if(!Number.isSafeInteger(length)||length<=0){next(new HttpError(400,"bad_request","The evidence photo is invalid."));return;}
 if(length>MAX_EVIDENCE_BYTES){next(new HttpError(413,"payload_too_large","The evidence photo is too large."));return;}
 if(Object.keys(request.headers).some(key=>key.startsWith("x-evidence-"))){next(new HttpError(400,"bad_request","The request is invalid."));return;}
 next();
}

function brandingLengthGuard(request: Request, _response: Response, next: NextFunction) {
  const raw = request.headers["content-length"];
  if (typeof raw !== "string" || !/^\d+$/.test(raw) || request.headers["transfer-encoding"]) {
    next(new HttpError(411, "bad_request", "A valid content length is required."));
    return;
  }
  const length = Number(raw);
  if (!Number.isSafeInteger(length) || length <= 0) {
    next(new HttpError(400, "bad_request", "The branding image is invalid."));
    return;
  }
  if (length > MAX_BRANDING_BYTES) {
    next(new HttpError(413, "payload_too_large", "The branding image is too large."));
    return;
  }
  next();
}

function requireAuthContext(request: Request) {
  if (!request.auth) {
    throw new HttpError(401, "unauthorized", "Authentication is required.");
  }
  return request.auth;
}

function normalizedRequestRoute(request: Request): string {
  const routePath = request.route?.path;
  if (typeof routePath === "string") return routePath;

  const path = request.path;
  if (path.startsWith("/api/")) return "/api/*";
  if (path.startsWith("/health/")) return "/health/*";
  if (/\/[^/]+\.[A-Za-z0-9]{1,8}$/u.test(path)) return "/static/*";
  return "/non-api/*";
}

function requestRateDiagnostic(request: Request, response: Response, next: NextFunction) {
  if (request.app.get("env") === "test") {
    next();
    return;
  }

  const startedAt = performance.now();
  const managementList = request.path.endsWith("/reports") ? "reports" : request.path.endsWith("/issues") ? "issues" : null;
  let lifecycleLogged = false;
  const logLifecycle = (outcome: "finished" | "aborted") => {
    if (!managementList || lifecycleLogged) return;
    lifecycleLogged = true;
    try {
      console.info(`MANAGEMENT_LIST_REQUEST_DIAGNOSTIC ${JSON.stringify({ requestId: request.id, route: normalizedRequestRoute(request), status: response.statusCode, durationMs: Math.round((performance.now() - startedAt) * 100) / 100, outcome })}`);
    } catch {
      // Diagnostics must never affect a request.
    }
  };
  response.once("finish", () => {
    logLifecycle("finished");
    const event = {
      timestamp: new Date().toISOString(),
      route: normalizedRequestRoute(request),
      method: request.method,
      status: response.statusCode,
      requestId: request.id,
      durationMs: Math.round((performance.now() - startedAt) * 100) / 100,
      releaseSha: deploymentReleaseSha(),
    };
    console.info(`API_ROUTE_RATE_DIAGNOSTIC ${JSON.stringify(event)}`);
  });
  response.once("close", () => {
    if (!response.writableFinished) logLifecycle("aborted");
  });
  next();
}

type ManagementListKind = "reports" | "issues";
type ManagementListSource = "base" | "oil_tracking" | "cold_storage" | "daily_audit" | "financial_closing" | "sales_tracking";

function managementListErrorCategory(error: unknown): string {
  if (error instanceof ChecklistAccessError) return "access_denied";
  if (error instanceof ChecklistInputError) return "invalid_input";
  if (error instanceof ChecklistConflictError) return "conflict";
  if (error instanceof HttpError) return "http_error";
  return "upstream_error";
}

function logManagementListSourceDiagnostic(event: {
  requestId: string;
  list: ManagementListKind;
  source: ManagementListSource;
  outcome: "success" | "failure";
  durationMs: number;
  category: string;
}) {
  try {
    console.info(`MANAGEMENT_LIST_SOURCE_DIAGNOSTIC ${JSON.stringify(event)}`);
  } catch {
    // Diagnostics must never affect the response.
  }
}

async function runManagementListSource<T>(input: {
  requestId: string;
  list: ManagementListKind;
  source: ManagementListSource;
  load: () => Promise<T>;
}): Promise<T> {
  const startedAt = performance.now();
  try {
    const result = await input.load();
    logManagementListSourceDiagnostic({ requestId: input.requestId, list: input.list, source: input.source, outcome: "success", durationMs: Math.round((performance.now() - startedAt) * 100) / 100, category: "none" });
    return result;
  } catch (error) {
    logManagementListSourceDiagnostic({ requestId: input.requestId, list: input.list, source: input.source, outcome: "failure", durationMs: Math.round((performance.now() - startedAt) * 100) / 100, category: managementListErrorCategory(error) });
    throw error;
  }
}

async function loadActiveUser(request: Request): Promise<UserContext> {
  const auth = requireAuthContext(request);

  try {
    const context = await auth.userContext.getUserContext(auth.userId);
    if (!context || context.disabled) {
      throw new HttpError(403, "forbidden", "Access is denied.");
    }
    return context;
  } catch (error) {
    if (error instanceof HttpError) throw error;
    throw new HttpError(
      503,
      "service_unavailable",
      "The service is unavailable.",
    );
  }
}

function hasSupervisorBrowserPushAccess(context: UserContext) {
  return !context.must_change_password
    && context.managed_organizations.length === 0
    && context.branches.some((branch) => branch.role === "branch_manager");
}

async function requireInternalAdmin(request: Request): Promise<void> {
  const auth = requireAuthContext(request);
  try {
    if (!(await auth.userContext.isInternalAdmin?.(auth.userId))) {
      throw new HttpError(403, "forbidden", "Access is denied.");
    }
  } catch (error) {
    if (error instanceof HttpError) throw error;
    throw new HttpError(503, "service_unavailable", "The service is unavailable.");
  }
}

export function createApp(
  config: BackendConfig,
  dependencies: BackendDependencies = createDefaultDependencies(config),
): Express {
  const app = express();

  app.set("env", config.nodeEnv);
  app.disable("x-powered-by");
  app.set("trust proxy", config.trustProxy);

  app.use((request, response, next) => {
    request.id = randomUUID();
    response.setHeader("X-Request-Id", request.id);
    if (/^\/api\/v1\/internal-admin\/organizations\/[^/]+\/managers\/[^/]+\/reset-password(?:\/step-up)?$/.test(request.path)) {
      response.setHeader("Cache-Control", "private, no-store");
    }
    if (/^\/api\/v1\/management\/organizations\/[^/]+\/sales-tracking\/(?:period-summary|period-evidence(?:\/(?:renew|export))?)$/.test(request.path)) {
      response.setHeader("Cache-Control", "private, no-store");
    }
    next();
  });
  app.use(requestRateDiagnostic);
  app.use(helmet());

  // Liveness deliberately precedes body parsing and all dependency/rate limits.
  app.get("/health/live", (_request, response) => {
    response.setHeader("Cache-Control", "no-store");
    response.status(200).json({ status: "live" });
  });

  app.get("/health/ready", async (_request, response) => {
    let ready = false;
    try {
      ready = await dependencies.checkReadiness();
    } catch {
      ready = false;
    }

    response.setHeader("Cache-Control", "no-store");
    response
      .status(ready ? 200 : 503)
      .json({ status: ready ? "ready" : "unavailable" });
  });

  const defaultJsonParser=express.json({ limit: "100kb", strict: true });
  const coldStorageJsonParser=express.json({ limit: "1mb", strict: true });
  const mailSendJsonParser=express.json({ limit: "15mb", strict: true });
  app.use((request, response, next) => {
    if (
      (request.method === "PUT" && /^\/api\/v1\/supervisor\/branches\/[^/]+\/checklists\/cold_storage\/draft$/.test(request.path)) ||
      (request.method === "POST" && /^\/api\/v1\/supervisor\/branches\/[^/]+\/checklists\/cold_storage\/slots\/[^/]+\/submit$/.test(request.path))
    ) {
      return coldStorageJsonParser(request, response, next);
    }
    if (
      request.method === "POST" && (
        /^\/api\/v1\/supervisor\/branches\/[^/]+\/mail\/send$/.test(request.path) ||
        /^\/api\/v1\/management\/organizations\/[^/]+\/mail\/send$/.test(request.path)
      )
    ) {
      return mailSendJsonParser(request, response, next);
    }
    return defaultJsonParser(request, response, next);
  });

  const mutationRateLimiter = createMutationRateLimiter({
    enabled: config.supervisorMutationRateLimitEnabled === true,
    onRejected: ({ route, retryAfterSeconds, requestId }) => {
      console.warn("SUPERVISOR_MUTATION_RATE_LIMIT " + JSON.stringify({ route, status: 429, retryAfterSeconds, requestId, releaseSha: deploymentReleaseSha() }));
    },
  });

  const protectedRateLimit = rateLimit({
    windowMs: 60_000,
    // Keep the test and Production contract identical so forwarded-IP
    // coverage cannot accidentally exercise a weaker test-only limit.
    limit: 100,
    standardHeaders: "draft-8",
    legacyHeaders: false,
    validate: {
      // Express trust is constrained by validated config. Avoid the library's
      // generic boolean-trust warning because boolean true is never accepted.
      trustProxy: false,
      xForwardedForHeader: false,
    },
    handler(_request, _response, next) {
      next(
        new HttpError(
          429,
          "rate_limited",
          "Too many requests. Try again later.",
        ),
      );
    },
  });
  // The Branch Supervisor shell needs this one read-only request before it can
  // render anything. Internal Next-to-API traffic otherwise shares one IP
  // bucket across users and dashboard requests, which can rate-limit a valid
  // supervisor bootstrap. Authenticate first, then rate-limit per user.
  const supervisorTeamBootstrapRateLimit = rateLimit({
    windowMs: 60_000,
    limit: 60,
    standardHeaders: "draft-8",
    legacyHeaders: false,
    validate: { trustProxy: false, xForwardedForHeader: false },
    keyGenerator(request) {
      return request.auth?.userId ?? ipKeyGenerator(request.ip ?? "unknown");
    },
    handler(_request, _response, next) {
      next(
        new HttpError(
          429,
          "rate_limited",
          "Too many requests. Try again later.",
        ),
      );
    },
  });
  const internalAdminBootstrapRateLimit = rateLimit({
    windowMs: 60_000,
    limit: 60,
    standardHeaders: "draft-8",
    legacyHeaders: false,
    validate: { trustProxy: false, xForwardedForHeader: false },
    keyGenerator(request) {
      return request.auth?.userId ?? ipKeyGenerator(request.ip ?? "unknown");
    },
    handler(_request, _response, next) {
      next(
        new HttpError(
          429,
          "rate_limited",
          "Too many requests. Try again later.",
        ),
      );
    },
  });
  const passwordChangeRateLimit = rateLimit({
    windowMs: 15 * 60_000,
    limit: 5,
    standardHeaders: "draft-8",
    legacyHeaders: false,
    validate: { trustProxy: false, xForwardedForHeader: false },
    handler(_request, _response, next) {
      next(
        new HttpError(
          429,
          "rate_limited",
          "Too many requests. Try again later.",
        ),
      );
    },
  });
  const pinVerificationRateLimit = rateLimit({
    windowMs: 15 * 60_000,
    limit: 5,
    standardHeaders: "draft-8",
    legacyHeaders: false,
    validate: { trustProxy: false, xForwardedForHeader: false },
    keyGenerator(request) {
      const branchId = branchIdSchema.safeParse(request.body?.branch_id);
      return request.auth && branchId.success
        ? `${request.auth.userId}:${branchId.data}`
        : `${request.auth?.userId ?? "unauthenticated"}:invalid`;
    },
    handler(_request, response, next) {
      response.setHeader(
        "Set-Cookie",
        serializeDailyAuditGrantCookie("", config.nodeEnv, 0),
      );
      next(new HttpError(429, "rate_limited", "Unable to verify Daily Audit access."));
    },
  });
  const trainingBranchDiscoveryRateLimit = rateLimit({
    windowMs: 60_000,
    limit: 60,
    standardHeaders: "draft-8",
    legacyHeaders: false,
    validate: { trustProxy: false, xForwardedForHeader: false },
    handler(_request, _response, next) {
      next(new HttpError(429, "rate_limited", "Unable to load Training access."));
    },
  });
  const trainingPinVerificationRateLimit = rateLimit({
    windowMs: 15 * 60_000,
    limit: 10,
    standardHeaders: "draft-8",
    legacyHeaders: false,
    validate: { trustProxy: false, xForwardedForHeader: false },
    keyGenerator(request) {
      const branchId = branchIdSchema.safeParse(request.body?.branch_id);
      return `${ipKeyGenerator(request.ip ?? "unknown")}:${config.trainingOrganizationSlug ?? "unconfigured"}:${branchId.success ? branchId.data : "invalid"}`;
    },
    handler(_request, response, next) {
      setTrainingAccessCookie(response, "", config.nodeEnv, 0);
      next(new HttpError(429, "rate_limited", "Unable to verify Training access."));
    },
  });
  const trainingLearnerLoginRateLimit = rateLimit({
    windowMs: 15 * 60_000,
    limit: config.nodeEnv === "test" ? 1_000 : 20,
    standardHeaders: "draft-8",
    legacyHeaders: false,
    validate: { trustProxy: false, xForwardedForHeader: false },
    keyGenerator(request) {
      return ipKeyGenerator(request.ip ?? "unknown");
    },
    handler(_request, response, next) {
      setTrainingLearnerSessionCookie(response, "", config.nodeEnv, 0);
      next(new HttpError(429, "rate_limited", "Unable to authenticate Training learner."));
    },
  });
  const trainingCredentialMutationRateLimit = rateLimit({
    windowMs: 15 * 60_000,
    limit: config.nodeEnv === "test" ? 1_000 : 20,
    standardHeaders: "draft-8",
    legacyHeaders: false,
    validate: { trustProxy: false, xForwardedForHeader: false },
    keyGenerator(request) {
      return ipKeyGenerator(request.ip ?? "unknown");
    },
    handler(_request, _response, next) {
      next(new HttpError(429, "rate_limited", "Unable to update the Personal Training PIN."));
    },
  });
  const trainingProgressMutationRateLimit = rateLimit({
    windowMs:60_000,limit:config.nodeEnv==="test"?1_000:60,standardHeaders:"draft-8",legacyHeaders:false,
    validate:{trustProxy:false,xForwardedForHeader:false},keyGenerator(request){return ipKeyGenerator(request.ip??"unknown");},
    handler(_request,_response,next){next(new HttpError(429,"rate_limited","Unable to update Training progress."));},
  });
  function requireTrainingLearnerMutationOrigin(request: Request) {
    const expected = config.trainingLearnerAllowedOrigin;
    const supplied = request.header("Origin");
    if (!expected || !supplied) {
      throw new HttpError(403, "forbidden", "Unable to authenticate Training learner.");
    }
    let normalized: string;
    try {
      normalized = new URL(supplied).origin;
    } catch {
      throw new HttpError(403, "forbidden", "Unable to authenticate Training learner.");
    }
    if (normalized !== expected || supplied !== normalized) {
      throw new HttpError(403, "forbidden", "Unable to authenticate Training learner.");
    }
  }
  const evidenceUploadRateLimit = rateLimit({
    windowMs:60_000,limit:12,standardHeaders:"draft-8",legacyHeaders:false,
    validate:{trustProxy:false,xForwardedForHeader:false},
    keyGenerator(request){return`${request.auth?.userId??"unauthenticated"}:${request.params.branchId??"invalid"}`;},
    handler(_request,_response,next){next(new HttpError(429,"rate_limited","Too many evidence uploads. Try again later."));},
  });
  const activeEvidenceUploads=new Map<string,number>();
  const evidenceConcurrency=(request:Request,response:Response,next:NextFunction)=>{
    const key=request.auth?.userId??"unauthenticated";const current=activeEvidenceUploads.get(key)??0;
    if(current>=2){next(new HttpError(429,"rate_limited","Too many evidence uploads are active."));return;}
    activeEvidenceUploads.set(key,current+1);let released=false;const release=()=>{if(released)return;released=true;const remaining=(activeEvidenceUploads.get(key)??1)-1;if(remaining<=0)activeEvidenceUploads.delete(key);else activeEvidenceUploads.set(key,remaining);};
    response.once("finish",release);response.once("close",release);next();
  };
  const evidencePeriodRateLimit = rateLimit({
    windowMs: 60_000,
    limit: 30,
    standardHeaders: "draft-8",
    legacyHeaders: false,
    validate: { trustProxy: false, xForwardedForHeader: false },
    keyGenerator(request) {
      return request.auth?.userId ?? ipKeyGenerator(request.ip ?? "unknown");
    },
    handler(_request, _response, next) {
      next(
        new HttpError(
          429,
          "rate_limited",
          "Too many evidence requests. Try again later.",
        ),
      );
    },
  });
  const salesTrackingPhotoExportConcurrencyGuard = new SalesTrackingExportConcurrencyGuard();
  const salesTrackingPhotoExportRateLimit = rateLimit({
    windowMs: 60_000,
    limit: 10,
    standardHeaders: "draft-8",
    legacyHeaders: false,
    validate: { trustProxy: false, xForwardedForHeader: false },
    keyGenerator(request) {
      return request.auth?.userId ?? ipKeyGenerator(request.ip ?? "unknown");
    },
    handler(_request, _response, next) {
      next(
        new HttpError(
          429,
          "rate_limited",
          "Too many photo export requests. Please wait a moment and try again.",
        ),
      );
    },
  });
  const evidenceRawBody=express.raw({type:()=>true,limit:MAX_EVIDENCE_BYTES});
  const salesTrackingPhotoRawBody=express.raw({type:()=>true,limit:MAX_SALES_TRACKING_PHOTO_BYTES});
  const cashDepositPhotoRawBody=express.raw({type:()=>true,limit:MAX_CASH_DEPOSIT_PHOTO_BYTES});
  const brandingRawBody=express.raw({type:()=>true,limit:MAX_BRANDING_BYTES});
  const trainingMediaRawBody=express.raw({type:()=>true,limit:MAX_TRAINING_MEDIA_SOURCE_BYTES});
  const purchaseInvoiceRawBody=express.raw({type:()=>true,limit:MAX_PURCHASE_INVOICE_BYTES});
  const maintenanceReceiptRawBody=express.raw({type:()=>true,limit:MAX_PURCHASE_INVOICE_BYTES*MAX_MAINTENANCE_PURCHASE_PHOTOS*2});
  const maintenanceIssuePhotoRawBody=express.raw({
    type:(req)=>String(req.headers["content-type"]??"").split(";")[0]?.trim().toLowerCase()==="application/vnd.maintenance-issue+json",
    limit:MAX_MAINTENANCE_ISSUE_PHOTO_BYTES*MAX_MAINTENANCE_ISSUE_PHOTOS*2,
  });
  const supplierReceivingPhotoRawBody=express.raw({type:()=>true,limit:MAX_SUPPLIER_RECEIVING_PHOTO_BYTES});
  const baseAuthenticate = requireAuthentication(
    dependencies.authVerifier,
    dependencies.createUserContext,
  );
  const authenticate = (request: Request, response: Response, next: NextFunction) => {
    baseAuthenticate(request, response, (authenticationError?: unknown) => {
      if (authenticationError) {
        next(authenticationError);
        return;
      }
      if (!request.path.startsWith("/api/v1/management/")) {
        next();
        return;
      }
      if (!dependencies.organizationManagerPasswordReset) {
        // The production dependency factory always supplies this service.
        // Preserve existing behavior for deliberately partial injected/test dependencies.
        next();
        return;
      }
      const auth = request.auth;
      if (!auth?.sessionId || !z.uuid().safeParse(auth.sessionId).success) {
        next(new HttpError(401, "unauthorized", "Authentication is required."));
        return;
      }
      dependencies.organizationManagerPasswordReset.validateProtectedSession({
        actorUserId: auth.userId,
        actorSessionId: auth.sessionId,
      }).then((status) => {
        if (status === "revoked") {
          next(new HttpError(401, "unauthorized", "Authentication is required."));
        } else {
          next();
        }
      }).catch(() => {
        next(new HttpError(503, "service_unavailable", "The service is unavailable."));
      });
    });
  };
  async function loadMaintenanceIssueActor(request: Request) {
    const authHeader = request.header("authorization") ?? "";
    const bearer = /^Bearer\s+(.+)$/i.exec(authHeader)?.[1]?.trim();
    if (bearer) {
      const verified = await dependencies.authVerifier.verify(bearer);
      if (!verified) throw new HttpError(401, "unauthorized", "Authentication is required.");
      const context = await dependencies.createUserContext(bearer).getUserContext(verified.userId);
      if (!context || context.disabled || context.must_change_password) {
        throw new HttpError(403, "forbidden", "Access is denied.");
      }
      if (context.managed_organizations.length > 0 || context.branches.some((branch) => branch.role === "branch_manager")) {
        throw new HttpError(403, "forbidden", "Access is denied.");
      }
      return { actorUserId: verified.userId, accessUserId: null as string | null, organizationId: null as string | null };
    }
    const grant = readCookie(request.headers.cookie, "maintenance_access");
    const parsed = grant && dependencies.pinCrypto.verifyMaintenanceGrant?.(grant);
    const maintenanceAdmin = dependencies.maintenanceAccessAdmin;
    if (!parsed || !maintenanceAdmin) throw new HttpError(401, "unauthorized", "Maintenance access is required.");
    const session = await maintenanceAdmin.validateAccessGrant(parsed);
    if (!session) throw new HttpError(401, "unauthorized", "Maintenance access is required.");
    return { actorUserId: null as string | null, accessUserId: session.access_user_id, organizationId: session.organization_id };
  }

  async function requireMaintenancePaginationReady() {
    if (config.maintenancePaginationEnabled !== true) {
      throw new HttpError(503, "service_unavailable", "Maintenance pagination is disabled.");
    }
    if (dependencies.operationalAdmin?.checkMaintenancePaginationReadiness) {
      const readiness = await dependencies.operationalAdmin.checkMaintenancePaginationReadiness();
      if (!readiness.ready) {
        throw new HttpError(503, "service_unavailable", "Maintenance pagination is temporarily unavailable.");
      }
    }
  }

  function operationalMaintenanceAttachmentReadError(error: unknown) {
    if (error instanceof OperationalAttachmentNotFoundError) return new HttpError(404, "not_found", "The attachment is unavailable.");
    if (error instanceof OperationalInputError) return new HttpError(422, "unprocessable_entity", "The attachment lookup is invalid.");
    if (error instanceof OperationalAccessError) return new HttpError(403, "forbidden", "Access is denied.");
    return new HttpError(503, "service_unavailable", "The attachment is unavailable.");
  }

  async function loadAuthenticatedMaintenanceUser(request: Request) {
    const auth = requireAuthContext(request);
    const context = await loadActiveUser(request);
    if (
      context.must_change_password ||
      context.managed_organizations.length > 0 ||
      context.branches.length > 0
    ) {
      throw new HttpError(403, "forbidden", "Access is denied.");
    }
    return auth.userId;
  }

  async function loadTrainingBranchSession(request: Request,onPreviewStage?:(stage:TrainingEmployeePreviewFailureStage)=>void) {
    onPreviewStage?.("session_validation");
    const grant = readCookie(request.headers.cookie, "training_access");
    const parsed = grant && dependencies.pinCrypto.verifyTrainingGrant?.(grant);
    const trainingAdmin = dependencies.trainingBranchAccessAdmin;
    if (!parsed || !trainingAdmin) {
      throw new HttpError(401, "unauthorized", "Training access is required.");
    }
    const session = await trainingAdmin.validateSession({
      organizationId: parsed.organizationId,
      branchId: parsed.branchId,
      credentialVersion: parsed.credentialVersion,
    });
    if (!session) throw new HttpError(401, "unauthorized", "Training access is required.");
    onPreviewStage?.("employee_validation");
    const employee = parsed.employeeId
      ? await trainingAdmin.validateEmployee({
        organizationId: parsed.organizationId,
        branchId: parsed.branchId,
        employeeId: parsed.employeeId,
      })
      : null;
    return {
      ...session,
      credential_version: parsed.credentialVersion,
      employee,
      employee_invalidated: Boolean(parsed.employeeId && !employee),
      issued_at: new Date(parsed.issuedAt).toISOString(),
      expires_at: new Date(parsed.expiresAt).toISOString(),
      expires_at_ms: parsed.expiresAt,
    };
  }

  async function loadLegacyTrainingProgressIdentity(request:Request){
    if(!config.trainingDbCurriculumEnabled)throw new HttpError(404,"not_found","The requested resource was not found.");
    const session=await loadTrainingBranchSession(request);
    if(session.employee_invalidated||!session.employee)throw new HttpError(401,"unauthorized","Training employee access is required.");
    return{organizationId:session.organization_id,branchId:session.branch_id,employeeId:session.employee.employee_id};
  }

  async function loadTrainingEmployeePreviewIdentity(request:Request,onStage?:(stage:TrainingEmployeePreviewFailureStage)=>void){
    if(!config.trainingEmployeeDraftPreviewEnabled)throw new HttpError(404,"not_found","The requested resource was not found.");
    const session=await loadTrainingBranchSession(request,onStage);
    if(session.employee_invalidated||!session.employee)throw new HttpError(401,"unauthorized","Training employee access is required.");
    return{organizationId:session.organization_id,branchId:session.branch_id,employeeId:session.employee.employee_id};
  }

  function trainingEmployeePreviewError(error:unknown){
    if(error instanceof TrainingEmployeePreviewAccessError)return new HttpError(403,"forbidden","Training preview access is denied.");
    if(error instanceof TrainingEmployeePreviewNotFoundError)return new HttpError(404,"not_found","Training preview is unavailable.");
    if(error instanceof TrainingEmployeePreviewConflictError)return new HttpError(409,"conflict","Training preview is unavailable.");
    return new HttpError(503,"service_unavailable","Training preview is temporarily unavailable.");
  }

  function logTrainingEmployeePreviewFailure(request:Request,error:unknown,fallbackStage:TrainingEmployeePreviewFailureStage){
    const diagnostic=getTrainingEmployeePreviewDiagnostic(error,fallbackStage);
    console.error("TRAINING_EMPLOYEE_PREVIEW",{requestId:request.id,...diagnostic});
    request.safeFailureLogged=true;
  }

  function trainingProgressError(error:unknown){
    if(error instanceof TrainingProgressAccessError)return new HttpError(403,"forbidden","Training access is denied.");
    if(error instanceof TrainingProgressNotFoundError)return new HttpError(404,"not_found","Training content is unavailable.");
    if(error instanceof TrainingProgressConflictError)return new HttpError(409,"conflict","Training content is unavailable.");
    return new HttpError(503,"service_unavailable","Training progress is temporarily unavailable.");
  }

  async function resolveInternalAdminTrainingEmployee(
    actorUserId: string,
    organizationId: string,
    branchId: string,
    employeeId: string,
  ) {
    const listTeams = dependencies.managementAdmin.listBranchTeamsForInternalAdmin;
    if (!listTeams) throw new HttpError(503, "service_unavailable", "Personal Training PIN management is unavailable.");
    const teams = await listTeams(actorUserId, organizationId);
    const matches = teams.flatMap((team) => {
      if (!team.active || team.organization_id !== organizationId || team.branch_id !== branchId) return [];
      return team.staff
        .filter((staff) => staff.staff_id === employeeId && staff.operational_team_id === team.team_id)
        .map((staff) => ({
          employee_id: staff.staff_id,
          display_name: staff.display_name,
          employee_code: staff.staff_code,
          employment_status: staff.employment_status,
          branch_id: team.branch_id,
          branch_name: team.branch_name,
          branch_name_ar: team.branch_name_ar ?? null,
          team_id: team.team_id,
          team_name: team.team_name,
          operational_roles: staff.operational_roles,
        }));
    });
    if (matches.length !== 1) throw new AdminNotFoundError();
    const employee = matches[0];
    if (employee.employment_status !== "active" || !employee.employee_code) {
      throw new AdminConflictError();
    }
    return employee;
  }

  app.get(
    "/api/v1/branch-manager/branches",
    protectedRateLimit,
    authenticate,
    async (request, response, next) => {
      try {
        const auth = requireAuthContext(request);
        const context = await loadActiveUser(request);
        if (context.must_change_password) throw new HttpError(403, "forbidden", "Access is denied.");
        const branches = await dependencies.branchManagementAdmin.listBranches(auth.userId);
        if (branches.length === 0) throw new HttpError(403, "forbidden", "Access is denied.");
        response.setHeader("Cache-Control", "private, no-store");
        response.status(200).json({ branches });
      } catch (error) {
        next(error instanceof HttpError ? error : new HttpError(503, "service_unavailable", "The service is unavailable."));
      }
    },
  );
  app.get(
    "/api/v1/supervisor/branches/:branchId/branding",
    protectedRateLimit, authenticate, async (request, response, next) => {
      try {
        const branchId = branchIdSchema.safeParse(request.params.branchId);
        if (!branchId.success || !emptyQuerySchema.safeParse(request.query).success) {
          throw new HttpError(400, "bad_request", "The request is invalid.");
        }
        const auth = requireAuthContext(request);
        const context = await loadActiveUser(request);
        if (context.must_change_password) {
          throw new HttpError(403, "forbidden", "Access is denied.");
        }
        if (!dependencies.brandingService) throw new HttpError(503, "service_unavailable", "Branding storage is temporarily unavailable.");
        const branding = await dependencies.brandingService.getSupervisorBranchBranding(auth.userId, branchId.data);
        response.setHeader("Cache-Control", "private, no-store");
        response.setHeader("X-Content-Type-Options", "nosniff");
        response.status(200).json({ branding });
      } catch (error) {
        next(error instanceof HttpError ? error : brandingError(error));
      }
    },
  );
  app.get(
    "/api/v1/branch-manager/branches/:branchId/staff",
    protectedRateLimit, authenticate, async (request, response, next) => {
      try {
        const branchId = branchIdSchema.safeParse(request.params.branchId);
        if (!branchId.success) throw new HttpError(400, "bad_request", "The request is invalid.");
        const auth = requireAuthContext(request);
        const context = await loadActiveUser(request);
        if (context.must_change_password) throw new HttpError(403, "forbidden", "Access is denied.");
        response.setHeader("Cache-Control", "private, no-store");
        response.status(200).json({ staff: await dependencies.branchManagementAdmin.listStaff(auth.userId, branchId.data) });
      } catch (error) {
        next(error instanceof HttpError ? error : new HttpError(403, "forbidden", "Access is denied."));
      }
    },
  );
  app.get(
    "/api/v1/management/organizations/:organizationId/daily-audit-pins",
    protectedRateLimit, authenticate, async (request, response, next) => {
      try {
        const organizationId = organizationIdSchema.safeParse(request.params.organizationId);
        if (!organizationId.success) throw new HttpError(400, "bad_request", "The request is invalid.");
        await loadActiveUser(request);
        throw new HttpError(403, "forbidden", "Access is denied.");
      } catch (error) {
        if (error instanceof HttpError) next(error);
        else if (error instanceof AdminAccessError) next(new HttpError(403, "forbidden", "Access is denied."));
        else next(new HttpError(503, "service_unavailable", "Daily Audit settings are unavailable."));
      }
    },
  );
  app.put(
    "/api/v1/management/organizations/:organizationId/daily-audit-pins/:managerId",
    protectedRateLimit, authenticate, async (request, response, next) => {
      try {
        const organizationId = organizationIdSchema.safeParse(request.params.organizationId);
        const managerId = z.uuid().safeParse(request.params.managerId);
        const body = pinBodySchema.safeParse(request.body);
        if (!organizationId.success || !managerId.success || !body.success) {
          throw new HttpError(400, "bad_request", "Unable to configure Daily Audit PIN.");
        }
        await loadActiveUser(request);
        throw new HttpError(403, "forbidden", "Access is denied.");
      } catch (error) {
        if (error instanceof HttpError) next(error);
        else if (error instanceof AdminConflictError) next(new HttpError(409, "conflict", "This Daily Audit PIN cannot be used."));
        else if (error instanceof AdminAccessError) next(new HttpError(403, "forbidden", "Access is denied."));
        else next(new HttpError(503, "service_unavailable", "Daily Audit settings are unavailable."));
      }
    },
  );
  app.get(
    "/api/v1/management/organizations/:organizationId/daily-audit-access",
    protectedRateLimit, authenticate, async (request, response, next) => {
      try {
        const organizationId = organizationIdSchema.safeParse(request.params.organizationId);
        if (!organizationId.success || !emptyQuerySchema.safeParse(request.query).success) {
          throw new HttpError(400, "bad_request", "The request is invalid.");
        }
        await loadActiveUser(request);
        throw new HttpError(403, "forbidden", "Access is denied.");
      } catch (error) {
        if (error instanceof HttpError) next(error);
        else if (error instanceof AdminAccessError) next(new HttpError(403, "forbidden", "Access is denied."));
        else next(new HttpError(503, "service_unavailable", "Daily Audit settings are unavailable."));
      }
    },
  );
  app.post(
    "/api/v1/management/organizations/:organizationId/daily-audit-access",
    protectedRateLimit, authenticate, async (request, response, next) => {
      try {
        const organizationId = organizationIdSchema.safeParse(request.params.organizationId);
        const body = dailyAuditAccessCreateBodySchema.safeParse(request.body);
        if (!organizationId.success || !body.success || !emptyQuerySchema.safeParse(request.query).success) {
          throw new HttpError(400, "bad_request", "The request is invalid.");
        }
        await loadActiveUser(request);
        throw new HttpError(403, "forbidden", "Access is denied.");
      } catch (error) {
        if (error instanceof HttpError) next(error);
        else if (error instanceof AdminConflictError) next(new HttpError(409, "conflict", "This Daily Audit access user already exists."));
        else if (error instanceof AdminAccessError) next(new HttpError(403, "forbidden", "Access is denied."));
        else next(new HttpError(503, "service_unavailable", "Daily Audit settings are unavailable."));
      }
    },
  );
  app.delete(
    "/api/v1/management/organizations/:organizationId/daily-audit-access/:accessUserId",
    protectedRateLimit, authenticate, async (request, response, next) => {
      try {
        const organizationId = organizationIdSchema.safeParse(request.params.organizationId);
        const accessUserId = z.uuid().safeParse(request.params.accessUserId);
        if (!organizationId.success || !accessUserId.success || !emptyQuerySchema.safeParse(request.query).success) {
          throw new HttpError(400, "bad_request", "The request is invalid.");
        }
        await loadActiveUser(request);
        throw new HttpError(403, "forbidden", "Access is denied.");
      } catch (error) {
        if (error instanceof HttpError) next(error);
        else if (error instanceof AdminAccessError) next(new HttpError(403, "forbidden", "Access is denied."));
        else next(new HttpError(503, "service_unavailable", "Daily Audit settings are unavailable."));
      }
    },
  );
  app.get(
    "/api/v1/management/organizations/:organizationId/maintenance-access-users",
    protectedRateLimit, authenticate, async (request, response, next) => {
      try {
        const organizationId = organizationIdSchema.safeParse(request.params.organizationId);
        if (!organizationId.success || !emptyQuerySchema.safeParse(request.query).success) {
          throw new HttpError(400, "bad_request", "The request is invalid.");
        }
        const auth = requireAuthContext(request);
        const context = await loadActiveUser(request);
        if (context.must_change_password ||
          !(await auth.userContext.hasOrganizationManagerAccess(auth.userId, organizationId.data))) {
          throw new HttpError(403, "forbidden", "Access is denied.");
        }
        const maintenanceAdmin = dependencies.maintenanceAccessAdmin;
        if (!maintenanceAdmin) throw new HttpError(503, "service_unavailable", "Maintenance access is unavailable.");
        const users = await maintenanceAdmin.listAccessUsers(auth.userId, organizationId.data);
        response.setHeader("Cache-Control", "private, no-store");
        response.status(200).json({ users });
      } catch (error) {
        if (error instanceof HttpError) next(error);
        else if (error instanceof AdminAccessError) next(new HttpError(403, "forbidden", "Access is denied."));
        else next(new HttpError(503, "service_unavailable", "Maintenance access is unavailable."));
      }
    },
  );
  app.post(
    "/api/v1/management/organizations/:organizationId/maintenance-access-users",
    protectedRateLimit, authenticate, async (request, response, next) => {
      try {
        const organizationId = organizationIdSchema.safeParse(request.params.organizationId);
        const body = maintenanceAccessCreateBodySchema.safeParse(request.body);
        if (!organizationId.success || !body.success || !emptyQuerySchema.safeParse(request.query).success) {
          throw new HttpError(400, "bad_request", "The request is invalid.");
        }
        const auth = requireAuthContext(request);
        const context = await loadActiveUser(request);
        if (context.must_change_password ||
          !(await auth.userContext.hasOrganizationManagerAccess(auth.userId, organizationId.data))) {
          throw new HttpError(403, "forbidden", "Access is denied.");
        }
        const maintenanceAdmin = dependencies.maintenanceAccessAdmin;
        if (!maintenanceAdmin) throw new HttpError(503, "service_unavailable", "Maintenance access is unavailable.");
        const credential = await dependencies.pinCrypto.hash(body.data.pin);
        await maintenanceAdmin.createAccessUser({
          actorUserId: auth.userId, organizationId: organizationId.data,
          displayName: body.data.display_name, credential,
        });
        response.setHeader("Cache-Control", "private, no-store");
        response.status(204).end();
      } catch (error) {
        if (error instanceof HttpError) next(error);
        else if (error instanceof AdminConflictError) next(new HttpError(409, "conflict", "This Maintenance access user already exists."));
        else if (error instanceof AdminAccessError) next(new HttpError(403, "forbidden", "Access is denied."));
        else next(new HttpError(503, "service_unavailable", "Maintenance access is unavailable."));
      }
    },
  );
  app.delete(
    "/api/v1/management/organizations/:organizationId/maintenance-access-users/:accessUserId",
    protectedRateLimit, authenticate, async (request, response, next) => {
      try {
        const organizationId = organizationIdSchema.safeParse(request.params.organizationId);
        const accessUserId = z.uuid().safeParse(request.params.accessUserId);
        if (!organizationId.success || !accessUserId.success || !emptyQuerySchema.safeParse(request.query).success) {
          throw new HttpError(400, "bad_request", "The request is invalid.");
        }
        const auth = requireAuthContext(request);
        const context = await loadActiveUser(request);
        if (context.must_change_password ||
          !(await auth.userContext.hasOrganizationManagerAccess(auth.userId, organizationId.data))) {
          throw new HttpError(403, "forbidden", "Access is denied.");
        }
        const maintenanceAdmin = dependencies.maintenanceAccessAdmin;
        if (!maintenanceAdmin) throw new HttpError(503, "service_unavailable", "Maintenance access is unavailable.");
        await maintenanceAdmin.deactivateAccessUser({ actorUserId: auth.userId, organizationId: organizationId.data, accessUserId: accessUserId.data });
        response.setHeader("Cache-Control", "private, no-store");
        response.status(204).end();
      } catch (error) {
        if (error instanceof HttpError) next(error);
        else if (error instanceof AdminAccessError) next(new HttpError(403, "forbidden", "Access is denied."));
        else next(new HttpError(503, "service_unavailable", "Maintenance access is unavailable."));
      }
    },
  );
  app.get(
    "/api/v1/management/organizations/:organizationId/maintenance-users",
    protectedRateLimit, authenticate, async (request, response, next) => {
      try {
        const organizationId = organizationIdSchema.safeParse(request.params.organizationId);
        if (!organizationId.success || !emptyQuerySchema.safeParse(request.query).success) {
          throw new HttpError(400, "bad_request", "The request is invalid.");
        }
        await loadActiveUser(request);
        throw new HttpError(403, "forbidden", "Access is denied.");
      } catch (error) {
        if (error instanceof HttpError) next(error);
        else if (error instanceof AdminAccessError) next(new HttpError(403, "forbidden", "Access is denied."));
        else next(new HttpError(503, "service_unavailable", "Maintenance users are unavailable."));
      }
    },
  );
  app.post(
    "/api/v1/management/organizations/:organizationId/maintenance-users",
    protectedRateLimit, authenticate, async (request, response, next) => {
      try {
        const organizationId = organizationIdSchema.safeParse(request.params.organizationId);
        const body = maintenanceUserBodySchema.safeParse(request.body);
        if (!organizationId.success || !body.success || !emptyQuerySchema.safeParse(request.query).success) {
          throw new HttpError(400, "bad_request", "The request is invalid.");
        }
        await loadActiveUser(request);
        throw new HttpError(403, "forbidden", "Access is denied.");
      } catch (error) {
        if (error instanceof HttpError) next(error);
        else next(new HttpError(503, "service_unavailable", "Maintenance users are unavailable."));
      }
    },
  );
  app.delete(
    "/api/v1/management/organizations/:organizationId/maintenance-users/:userId",
    protectedRateLimit, authenticate, async (request, response, next) => {
      try {
        const organizationId = organizationIdSchema.safeParse(request.params.organizationId);
        const userId = z.uuid().safeParse(request.params.userId);
        if (!organizationId.success || !userId.success || !emptyQuerySchema.safeParse(request.query).success) {
          throw new HttpError(400, "bad_request", "The request is invalid.");
        }
        await loadActiveUser(request);
        throw new HttpError(403, "forbidden", "Access is denied.");
      } catch (error) {
        if (error instanceof HttpError) next(error);
        else if (error instanceof AdminAccessError) next(new HttpError(403, "forbidden", "Access is denied."));
        else next(new HttpError(503, "service_unavailable", "Maintenance users are unavailable."));
      }
    },
  );
  app.get(
    "/api/v1/internal-admin/organizations",
    authenticate, internalAdminBootstrapRateLimit, async (request, response, next) => {
      try {
        if (!emptyQuerySchema.safeParse(request.query).success) {
          throw new HttpError(400, "bad_request", "The request is invalid.");
        }
        const auth = requireAuthContext(request);
        await requireInternalAdmin(request);
        if (!dependencies.managementAdmin.listOrganizationsForInternalAdmin) {
          throw new HttpError(503, "service_unavailable", "Organizations are unavailable.");
        }
        const rows = await dependencies.managementAdmin.listOrganizationsForInternalAdmin(auth.userId);
        const organizations = await Promise.all(rows.map(async (organization) => ({
          id: organization.id,
          name: organization.name,
          name_ar: organization.name_ar ?? null,
          active: organization.active,
          logo_url: dependencies.brandingService
            ? await dependencies.brandingService.signLogoPath(organization.logo_path ?? null).catch(() => null)
            : null,
        })));
        response.setHeader("Cache-Control", "private, no-store");
        response.status(200).json({ organizations });
      } catch (error) {
        if (error instanceof HttpError) next(error);
        else if (error instanceof AdminAccessError) next(new HttpError(403, "forbidden", "Access is denied."));
        else next(new HttpError(503, "service_unavailable", "Organizations are unavailable."));
      }
    },
  );
  app.post(
    "/api/v1/internal-admin/organizations",
    protectedRateLimit, authenticate, async (request, response, next) => {
      try {
        const body = createOrganizationBodySchema.safeParse(request.body);
        if (!body.success || !emptyQuerySchema.safeParse(request.query).success) {
          throw new HttpError(400, "bad_request", "The request is invalid.");
        }
        const auth = requireAuthContext(request);
        await requireInternalAdmin(request);
        if (!dependencies.managementAdmin.createOrganizationForInternalAdmin) {
          throw new HttpError(503, "service_unavailable", "Organizations are unavailable.");
        }
        const organization = await dependencies.managementAdmin.createOrganizationForInternalAdmin({
          actorUserId: auth.userId,
          name: body.data.name,
          nameAr: body.data.name_ar,
        });
        response.setHeader("Cache-Control", "private, no-store");
        response.status(201).json({ organization: { ...organization, name_ar: organization.name_ar ?? null } });
      } catch (error) {
        if (error instanceof HttpError) next(error);
        else if (error instanceof AdminConflictError) next(new HttpError(409, "conflict", "Organization already exists."));
        else if (error instanceof AdminAccessError) next(new HttpError(403, "forbidden", "Access is denied."));
        else next(new HttpError(503, "service_unavailable", "Organizations are unavailable."));
      }
    },
  );
  app.patch(
    "/api/v1/internal-admin/organizations/:organizationId",
    protectedRateLimit, authenticate, async (request, response, next) => {
      try {
        const organizationId = organizationIdSchema.safeParse(request.params.organizationId);
        const body = updateOrganizationBodySchema.safeParse(request.body);
        if (!organizationId.success || !body.success || !emptyQuerySchema.safeParse(request.query).success) {
          throw new HttpError(400, "bad_request", "The request is invalid.");
        }
        const auth = requireAuthContext(request);
        await requireInternalAdmin(request);
        if (!dependencies.managementAdmin.updateOrganizationForInternalAdmin) {
          throw new HttpError(503, "service_unavailable", "Unable to update organization right now.");
        }
        const organization = await dependencies.managementAdmin.updateOrganizationForInternalAdmin({
          actorUserId: auth.userId,
          organizationId: organizationId.data,
          name: body.data.name,
          nameAr: body.data.name_ar,
        });
        response.setHeader("Cache-Control", "private, no-store");
        response.status(200).json({ organization: { ...organization, name_ar: organization.name_ar ?? null } });
      } catch (error) {
        if (error instanceof HttpError) next(error);
        else if (error instanceof AdminConflictError) next(new HttpError(409, "conflict", "Organization already exists."));
        else if (error instanceof AdminNotFoundError) next(new HttpError(404, "not_found", "Organization is unavailable."));
        else if (error instanceof AdminInputError) next(new HttpError(422, "unprocessable_entity", "The organization is invalid."));
        else if (error instanceof AdminAccessError) next(new HttpError(403, "forbidden", "Access is denied."));
        else next(new HttpError(503, "service_unavailable", "Unable to update organization right now."));
      }
    },
  );
  app.post(
    "/api/v1/internal-admin/organizations/:organizationId/deactivate",
    protectedRateLimit, authenticate, async (request, response, next) => {
      try {
        const organizationId = organizationIdSchema.safeParse(request.params.organizationId);
        const body = internalAdminLifecycleBodySchema.safeParse(request.body);
        if (!organizationId.success || !body.success || !emptyQuerySchema.safeParse(request.query).success) {
          throw new HttpError(400, "bad_request", "The request is invalid.");
        }
        const auth = requireAuthContext(request);
        await requireInternalAdmin(request);
        if (!dependencies.managementAdmin.deactivateOrganizationForInternalAdmin) {
          throw new HttpError(503, "service_unavailable", "Unable to update organization right now.");
        }
        const organization = await dependencies.managementAdmin.deactivateOrganizationForInternalAdmin({
          actorUserId: auth.userId,
          organizationId: organizationId.data,
        });
        response.setHeader("Cache-Control", "private, no-store");
        response.status(200).json({ organization: { ...organization, name_ar: organization.name_ar ?? null } });
      } catch (error) {
        if (error instanceof HttpError) next(error);
        else if (error instanceof AdminNotFoundError) next(new HttpError(404, "not_found", "Organization is unavailable."));
        else if (error instanceof AdminAccessError) next(new HttpError(403, "forbidden", "Access is denied."));
        else next(new HttpError(503, "service_unavailable", "Unable to update organization right now."));
      }
    },
  );
  app.post(
    "/api/v1/internal-admin/organizations/:organizationId/reactivate",
    protectedRateLimit, authenticate, async (request, response, next) => {
      try {
        const organizationId = organizationIdSchema.safeParse(request.params.organizationId);
        const body = internalAdminLifecycleBodySchema.safeParse(request.body);
        if (!organizationId.success || !body.success || !emptyQuerySchema.safeParse(request.query).success) {
          throw new HttpError(400, "bad_request", "The request is invalid.");
        }
        const auth = requireAuthContext(request);
        await requireInternalAdmin(request);
        if (!dependencies.managementAdmin.reactivateOrganizationForInternalAdmin) {
          throw new HttpError(503, "service_unavailable", "Unable to update organization right now.");
        }
        const organization = await dependencies.managementAdmin.reactivateOrganizationForInternalAdmin({
          actorUserId: auth.userId,
          organizationId: organizationId.data,
        });
        response.setHeader("Cache-Control", "private, no-store");
        response.status(200).json({ organization: { ...organization, name_ar: organization.name_ar ?? null } });
      } catch (error) {
        if (error instanceof HttpError) next(error);
        else if (error instanceof AdminNotFoundError) next(new HttpError(404, "not_found", "Organization is unavailable."));
        else if (error instanceof AdminAccessError) next(new HttpError(403, "forbidden", "Access is denied."));
        else next(new HttpError(503, "service_unavailable", "Unable to update organization right now."));
      }
    },
  );
  app.post(
    "/api/v1/internal-admin/organizations/:organizationId/logo",
    protectedRateLimit, authenticate, brandingLengthGuard, brandingRawBody, async (request, response, next) => {
      try {
        const organizationId = organizationIdSchema.safeParse(request.params.organizationId);
        if (!organizationId.success || !emptyQuerySchema.safeParse(request.query).success) {
          throw new HttpError(400, "bad_request", "The request is invalid.");
        }
        const auth = requireAuthContext(request);
        await requireInternalAdmin(request);
        if (!dependencies.brandingService) {
          throw new HttpError(503, "service_unavailable", "Branding storage is temporarily unavailable.");
        }
        const declaredMime = String(request.get("content-type") ?? "").split(";")[0]?.trim().toLowerCase() ?? "";
        if (!Buffer.isBuffer(request.body) || request.body.length !== Number(request.header("content-length"))) {
          throw new HttpError(400, "bad_request", "The branding image is invalid.");
        }
        const branding = await dependencies.brandingService.uploadOrganizationLogo({
          actorUserId: auth.userId,
          organizationId: organizationId.data,
          bytes: request.body,
          declaredMime,
          requestId: request.id,
        });
        response.setHeader("Cache-Control", "private, no-store");
        response.setHeader("X-Content-Type-Options", "nosniff");
        response.status(200).json({ branding });
      } catch (error) {
        next(error instanceof HttpError ? error : brandingError(error));
      }
    },
  );
  app.get(
    "/api/v1/internal-admin/organizations/:organizationId/training/draft-versions",
    protectedRateLimit,authenticate,async(request,response,next)=>{try{
      const organizationId=organizationIdSchema.safeParse(request.params.organizationId);
      if(!organizationId.success||!emptyQuerySchema.safeParse(request.query).success)throw new HttpError(400,"bad_request","The request is invalid.");
      const auth=requireAuthContext(request);await requireInternalAdmin(request);
      if(!dependencies.trainingMediaService)throw new TrainingMediaUnavailableError();
      const versions=await dependencies.trainingMediaService.listDraftVersions(auth.userId,organizationId.data);
      response.setHeader("Cache-Control","private, no-store");response.status(200).json({versions});
    }catch(error){next(error instanceof HttpError?error:trainingMediaError(error));}},
  );
  app.get(
    "/api/v1/internal-admin/organizations/:organizationId/training/media",
    protectedRateLimit,authenticate,async(request,response,next)=>{try{
      const organizationId=organizationIdSchema.safeParse(request.params.organizationId),query=trainingMediaScopeQuerySchema.safeParse(request.query);
      if(!organizationId.success||!query.success)throw new HttpError(400,"bad_request","The request is invalid.");
      const auth=requireAuthContext(request);await requireInternalAdmin(request);
      if(!dependencies.trainingMediaService)throw new TrainingMediaUnavailableError();
      const media=await dependencies.trainingMediaService.list({actorUserId:auth.userId,organizationId:organizationId.data,courseId:query.data.course,courseVersionId:query.data.version});
      response.setHeader("Cache-Control","private, no-store");response.status(200).json({media});
    }catch(error){next(error instanceof HttpError?error:trainingMediaError(error));}},
  );
  app.get(
    "/api/v1/internal-admin/organizations/:organizationId/training/image-slots",
    protectedRateLimit,authenticate,async(request,response,next)=>{try{
      const organizationId=organizationIdSchema.safeParse(request.params.organizationId),query=trainingMediaScopeQuerySchema.safeParse(request.query);
      if(!organizationId.success||!query.success)throw new HttpError(400,"bad_request","The request is invalid.");
      const auth=requireAuthContext(request);await requireInternalAdmin(request);
      if(!dependencies.trainingMediaService)throw new TrainingMediaUnavailableError();
      const slots=await dependencies.trainingMediaService.listSlots({actorUserId:auth.userId,organizationId:organizationId.data,courseId:query.data.course,courseVersionId:query.data.version});
      response.setHeader("Cache-Control","private, no-store");response.status(200).json({slots});
    }catch(error){next(error instanceof HttpError?error:trainingMediaError(error));}},
  );
  app.get(
    "/api/v1/internal-admin/organizations/:organizationId/training/courses/:courseId/versions/:versionId/preview",
    protectedRateLimit,authenticate,async(request,response,next)=>{try{
      const organizationId=organizationIdSchema.safeParse(request.params.organizationId),courseId=z.uuid().safeParse(request.params.courseId),versionId=z.uuid().safeParse(request.params.versionId);
      if(!organizationId.success||!courseId.success||!versionId.success||!emptyQuerySchema.safeParse(request.query).success)throw new HttpError(400,"bad_request","The request is invalid.");
      const auth=requireAuthContext(request);await requireInternalAdmin(request);
      if(!dependencies.trainingMediaService)throw new TrainingMediaUnavailableError();
      const preview=await dependencies.trainingMediaService.getDraftPreview({actorUserId:auth.userId,organizationId:organizationId.data,courseId:courseId.data,courseVersionId:versionId.data});
      response.setHeader("Cache-Control","private, no-store");response.status(200).json({preview});
    }catch(error){next(error instanceof HttpError?error:trainingMediaError(error));}},
  );
  app.get(
    "/api/v1/internal-admin/organizations/:organizationId/training/courses/:courseId/versions/:versionId/publication-readiness",
    protectedRateLimit,authenticate,async(request,response,next)=>{try{
      const organizationId=organizationIdSchema.safeParse(request.params.organizationId),courseId=z.uuid().safeParse(request.params.courseId),versionId=z.uuid().safeParse(request.params.versionId);
      if(!organizationId.success||!courseId.success||!versionId.success||!emptyQuerySchema.safeParse(request.query).success)throw new HttpError(400,"bad_request","The request is invalid.");
      const auth=requireAuthContext(request);await requireInternalAdmin(request);
      if(!dependencies.trainingMediaService)throw new TrainingMediaUnavailableError();
      const readiness=await dependencies.trainingMediaService.getPublicationReadiness({actorUserId:auth.userId,organizationId:organizationId.data,courseId:courseId.data,courseVersionId:versionId.data});
      response.setHeader("Cache-Control","private, no-store");response.status(200).json({readiness});
    }catch(error){next(error instanceof HttpError?error:trainingMediaError(error));}},
  );
  app.post(
    "/api/v1/internal-admin/organizations/:organizationId/training/courses/:courseId/versions/:versionId/review-submissions",
    protectedRateLimit,authenticate,async(request,response,next)=>{try{
      const organizationId=organizationIdSchema.safeParse(request.params.organizationId),courseId=z.uuid().safeParse(request.params.courseId),versionId=z.uuid().safeParse(request.params.versionId),body=trainingPublicationSubmitSchema.safeParse(request.body);
      if(!organizationId.success||!courseId.success||!versionId.success||!body.success||!emptyQuerySchema.safeParse(request.query).success)throw new HttpError(400,"bad_request","The request is invalid.");
      const auth=requireAuthContext(request);await requireInternalAdmin(request);const service=dependencies.trainingPublicationService;if(!service)throw new TrainingPublicationUnavailableError();
      const submission=await service.submit({actorUserId:auth.userId,organizationId:organizationId.data,courseId:courseId.data,courseVersionId:versionId.data},{expectedRevision:body.data.expected_revision,contentFingerprint:body.data.content_fingerprint,requestId:body.data.action_request_id});
      response.setHeader("Cache-Control","private, no-store");response.status(201).json({submission});
    }catch(error){next(error instanceof HttpError?error:trainingPublicationError(error));}},
  );
  app.post(
    "/api/v1/internal-admin/organizations/:organizationId/training/courses/:courseId/versions/:versionId/reviews",
    protectedRateLimit,authenticate,async(request,response,next)=>{try{
      const organizationId=organizationIdSchema.safeParse(request.params.organizationId),courseId=z.uuid().safeParse(request.params.courseId),versionId=z.uuid().safeParse(request.params.versionId),body=trainingPublicationReviewSchema.safeParse(request.body);
      if(!organizationId.success||!courseId.success||!versionId.success||!body.success||!emptyQuerySchema.safeParse(request.query).success)throw new HttpError(400,"bad_request","The request is invalid.");
      const auth=requireAuthContext(request);await requireInternalAdmin(request);const service=dependencies.trainingPublicationService;if(!service)throw new TrainingPublicationUnavailableError();
      const review=await service.review({actorUserId:auth.userId,organizationId:organizationId.data,courseId:courseId.data,courseVersionId:versionId.data},{submissionId:body.data.submission_id,expectedRevision:body.data.expected_revision,contentFingerprint:body.data.content_fingerprint,reviewType:body.data.review_type,locale:body.data.locale,decision:body.data.decision,reason:body.data.reason,requestId:body.data.action_request_id});
      response.setHeader("Cache-Control","private, no-store");response.status(201).json({review});
    }catch(error){next(error instanceof HttpError?error:trainingPublicationError(error));}},
  );
  app.post(
    "/api/v1/internal-admin/organizations/:organizationId/training/courses/:courseId/versions/:versionId/review-revocations",
    protectedRateLimit,authenticate,async(request,response,next)=>{try{
      const organizationId=organizationIdSchema.safeParse(request.params.organizationId),courseId=z.uuid().safeParse(request.params.courseId),versionId=z.uuid().safeParse(request.params.versionId),body=trainingPublicationRevokeSchema.safeParse(request.body);
      if(!organizationId.success||!courseId.success||!versionId.success||!body.success||!emptyQuerySchema.safeParse(request.query).success)throw new HttpError(400,"bad_request","The request is invalid.");
      const auth=requireAuthContext(request);await requireInternalAdmin(request);const service=dependencies.trainingPublicationService;if(!service)throw new TrainingPublicationUnavailableError();
      const review=await service.revoke({actorUserId:auth.userId,organizationId:organizationId.data,courseId:courseId.data,courseVersionId:versionId.data},{submissionId:body.data.submission_id,reviewType:body.data.review_type,locale:body.data.locale,reason:body.data.reason,requestId:body.data.action_request_id});
      response.setHeader("Cache-Control","private, no-store");response.status(201).json({review});
    }catch(error){next(error instanceof HttpError?error:trainingPublicationError(error));}},
  );
  app.get(
    "/api/v1/internal-admin/organizations/:organizationId/training/courses/:courseId/versions/:versionId/publication-history",
    protectedRateLimit,authenticate,async(request,response,next)=>{try{
      const organizationId=organizationIdSchema.safeParse(request.params.organizationId),courseId=z.uuid().safeParse(request.params.courseId),versionId=z.uuid().safeParse(request.params.versionId);
      if(!organizationId.success||!courseId.success||!versionId.success||!emptyQuerySchema.safeParse(request.query).success)throw new HttpError(400,"bad_request","The request is invalid.");
      const auth=requireAuthContext(request);await requireInternalAdmin(request);const service=dependencies.trainingPublicationService;if(!service)throw new TrainingPublicationUnavailableError();
      const history=await service.history({actorUserId:auth.userId,organizationId:organizationId.data,courseId:courseId.data,courseVersionId:versionId.data});
      response.setHeader("Cache-Control","private, no-store");response.status(200).json({history});
    }catch(error){next(error instanceof HttpError?error:trainingPublicationError(error));}},
  );
  app.post(
    "/api/v1/internal-admin/organizations/:organizationId/training/courses/:courseId/versions/:versionId/storage-verifications",
    protectedRateLimit,authenticate,async(request,response,next)=>{try{
      const organizationId=organizationIdSchema.safeParse(request.params.organizationId),courseId=z.uuid().safeParse(request.params.courseId),versionId=z.uuid().safeParse(request.params.versionId),body=trainingStorageVerificationSchema.safeParse(request.body);
      if(!organizationId.success||!courseId.success||!versionId.success||!body.success||!emptyQuerySchema.safeParse(request.query).success)throw new HttpError(400,"bad_request","The request is invalid.");
      const auth=requireAuthContext(request);await requireInternalAdmin(request);const service=dependencies.trainingPublicationService;if(!service)throw new TrainingPublicationUnavailableError();
      const verification=await service.beginVerification({actorUserId:auth.userId,organizationId:organizationId.data,courseId:courseId.data,courseVersionId:versionId.data},{submissionId:body.data.submission_id,expectedRevision:body.data.expected_revision,contentFingerprint:body.data.content_fingerprint,requestId:body.data.action_request_id});
      response.setHeader("Cache-Control","private, no-store");response.status(202).json({verification});
    }catch(error){next(error instanceof HttpError?error:trainingPublicationError(error));}},
  );
  app.post(
    "/api/v1/internal-admin/organizations/:organizationId/training/courses/:courseId/versions/:versionId/publish",
    protectedRateLimit,authenticate,async(request,response,next)=>{try{
      const organizationId=organizationIdSchema.safeParse(request.params.organizationId),courseId=z.uuid().safeParse(request.params.courseId),versionId=z.uuid().safeParse(request.params.versionId),body=trainingPublicationRequestSchema.safeParse(request.body);
      if(!organizationId.success||!courseId.success||!versionId.success||!body.success||!emptyQuerySchema.safeParse(request.query).success)throw new HttpError(400,"bad_request","The request is invalid.");
      const auth=requireAuthContext(request);await requireInternalAdmin(request);const service=dependencies.trainingPublicationService;if(!service)throw new TrainingPublicationUnavailableError();
      const publication=await service.requestPublication({actorUserId:auth.userId,organizationId:organizationId.data,courseId:courseId.data,courseVersionId:versionId.data},{submissionId:body.data.submission_id,verificationRunId:body.data.verification_run_id,expectedRevision:body.data.expected_revision,contentFingerprint:body.data.content_fingerprint,requestId:body.data.action_request_id});
      response.setHeader("Cache-Control","private, no-store");response.status(202).json({publication});
    }catch(error){next(error instanceof HttpError?error:trainingPublicationError(error));}},
  );
  app.post(
    "/api/v1/internal-admin/organizations/:organizationId/training/courses/:courseId/versions/:versionId/retirement",
    protectedRateLimit,authenticate,async(request,response,next)=>{try{
      const organizationId=organizationIdSchema.safeParse(request.params.organizationId),courseId=z.uuid().safeParse(request.params.courseId),versionId=z.uuid().safeParse(request.params.versionId),body=trainingRetirementSchema.safeParse(request.body);
      if(!organizationId.success||!courseId.success||!versionId.success||!body.success||!emptyQuerySchema.safeParse(request.query).success)throw new HttpError(400,"bad_request","The request is invalid.");
      const auth=requireAuthContext(request);await requireInternalAdmin(request);const service=dependencies.trainingPublicationService;if(!service)throw new TrainingPublicationUnavailableError();
      await service.retireCourse({actorUserId:auth.userId,organizationId:organizationId.data,courseId:courseId.data,courseVersionId:versionId.data},{reason:body.data.reason,requestId:body.data.action_request_id});
      response.setHeader("Cache-Control","private, no-store");response.status(200).json({status:"retired"});
    }catch(error){next(error instanceof HttpError?error:trainingPublicationError(error));}},
  );
  app.post(
    "/api/v1/internal-admin/organizations/:organizationId/training/programs/:programId/activation",
    protectedRateLimit,authenticate,async(request,response,next)=>{try{
      const organizationId=organizationIdSchema.safeParse(request.params.organizationId),programId=z.uuid().safeParse(request.params.programId),body=trainingProgramActivationSchema.safeParse(request.body);
      if(!organizationId.success||!programId.success||!body.success||!emptyQuerySchema.safeParse(request.query).success)throw new HttpError(400,"bad_request","The request is invalid.");
      const auth=requireAuthContext(request);await requireInternalAdmin(request);const service=dependencies.trainingPublicationService;if(!service)throw new TrainingPublicationUnavailableError();
      await service.activateProgram(auth.userId,organizationId.data,programId.data,body.data.action_request_id);
      response.setHeader("Cache-Control","private, no-store");response.status(200).json({status:"active"});
    }catch(error){next(error instanceof HttpError?error:trainingPublicationError(error));}},
  );
  app.post(
    "/api/v1/internal-admin/organizations/:organizationId/training/programs/:programId/retirement",
    protectedRateLimit,authenticate,async(request,response,next)=>{try{
      const organizationId=organizationIdSchema.safeParse(request.params.organizationId),programId=z.uuid().safeParse(request.params.programId),body=trainingRetirementSchema.safeParse(request.body);
      if(!organizationId.success||!programId.success||!body.success||!emptyQuerySchema.safeParse(request.query).success)throw new HttpError(400,"bad_request","The request is invalid.");
      const auth=requireAuthContext(request);await requireInternalAdmin(request);const service=dependencies.trainingPublicationService;if(!service)throw new TrainingPublicationUnavailableError();
      await service.retireProgram(auth.userId,organizationId.data,programId.data,body.data.reason,body.data.action_request_id);
      response.setHeader("Cache-Control","private, no-store");response.status(200).json({status:"retired"});
    }catch(error){next(error instanceof HttpError?error:trainingPublicationError(error));}},
  );
  app.post(
    "/api/v1/internal-admin/organizations/:organizationId/training/courses/:courseId/versions/:versionId/media",
    protectedRateLimit,authenticate,trainingMediaRawBody,async(request,response,next)=>{try{
      const organizationId=organizationIdSchema.safeParse(request.params.organizationId),courseId=z.uuid().safeParse(request.params.courseId),versionId=z.uuid().safeParse(request.params.versionId),metadata=trainingMediaHeaderSchema.safeParse(request.header("x-training-media-metadata"));
      if(!organizationId.success||!courseId.success||!versionId.success||!metadata.success||!emptyQuerySchema.safeParse(request.query).success)throw new HttpError(400,"bad_request","The request is invalid.");
      const auth=requireAuthContext(request);await requireInternalAdmin(request);
      if(!dependencies.trainingMediaService)throw new TrainingMediaUnavailableError();
      const declaredMime=String(request.get("content-type")??"").split(";")[0]?.trim().toLowerCase()??"";
      if(!Buffer.isBuffer(request.body)||request.body.length!==Number(request.header("content-length")))throw new TrainingMediaInputError();
      const media=await dependencies.trainingMediaService.create({actorUserId:auth.userId,organizationId:organizationId.data,courseId:courseId.data,courseVersionId:versionId.data,requestId:request.id},{...metadata.data,bytes:request.body,declaredMime});
      response.setHeader("Cache-Control","private, no-store");response.status(201).json({media});
    }catch(error){next(error instanceof HttpError?error:trainingMediaError(error));}},
  );
  app.put(
    "/api/v1/internal-admin/organizations/:organizationId/training/courses/:courseId/versions/:versionId/media/:assetId",
    protectedRateLimit,authenticate,trainingMediaRawBody,async(request,response,next)=>{try{
      const organizationId=organizationIdSchema.safeParse(request.params.organizationId),courseId=z.uuid().safeParse(request.params.courseId),versionId=z.uuid().safeParse(request.params.versionId),assetId=z.uuid().safeParse(request.params.assetId),metadata=trainingMediaHeaderSchema.safeParse(request.header("x-training-media-metadata"));
      if(!organizationId.success||!courseId.success||!versionId.success||!assetId.success||!metadata.success||!emptyQuerySchema.safeParse(request.query).success)throw new HttpError(400,"bad_request","The request is invalid.");
      const auth=requireAuthContext(request);await requireInternalAdmin(request);if(!dependencies.trainingMediaService)throw new TrainingMediaUnavailableError();
      const declaredMime=String(request.get("content-type")??"").split(";")[0]?.trim().toLowerCase()??"";
      if(!Buffer.isBuffer(request.body)||request.body.length!==Number(request.header("content-length")))throw new TrainingMediaInputError();
      const media=await dependencies.trainingMediaService.replace({actorUserId:auth.userId,organizationId:organizationId.data,courseId:courseId.data,courseVersionId:versionId.data,requestId:request.id},{assetId:assetId.data,...metadata.data,bytes:request.body,declaredMime});
      response.setHeader("Cache-Control","private, no-store");response.status(200).json({media});
    }catch(error){next(error instanceof HttpError?error:trainingMediaError(error));}},
  );
  app.patch(
    "/api/v1/internal-admin/organizations/:organizationId/training/courses/:courseId/versions/:versionId/media/:assetId",
    protectedRateLimit,authenticate,async(request,response,next)=>{try{
      const organizationId=organizationIdSchema.safeParse(request.params.organizationId),courseId=z.uuid().safeParse(request.params.courseId),versionId=z.uuid().safeParse(request.params.versionId),assetId=z.uuid().safeParse(request.params.assetId),metadata=trainingMediaMetadataSchema.safeParse(request.body);
      if(!organizationId.success||!courseId.success||!versionId.success||!assetId.success||!metadata.success||!emptyQuerySchema.safeParse(request.query).success)throw new HttpError(400,"bad_request","The request is invalid.");
      const auth=requireAuthContext(request);await requireInternalAdmin(request);if(!dependencies.trainingMediaService)throw new TrainingMediaUnavailableError();
      const media=await dependencies.trainingMediaService.updateMetadata({actorUserId:auth.userId,organizationId:organizationId.data,courseId:courseId.data,courseVersionId:versionId.data},{assetId:assetId.data,...metadata.data});
      response.setHeader("Cache-Control","private, no-store");response.status(200).json({media});
    }catch(error){next(error instanceof HttpError?error:trainingMediaError(error));}},
  );
  app.post(
    "/api/v1/internal-admin/organizations/:organizationId/training/courses/:courseId/versions/:versionId/media/:assetId/review",
    protectedRateLimit,authenticate,async(request,response,next)=>{try{
      const organizationId=organizationIdSchema.safeParse(request.params.organizationId),courseId=z.uuid().safeParse(request.params.courseId),versionId=z.uuid().safeParse(request.params.versionId),assetId=z.uuid().safeParse(request.params.assetId),review=trainingMediaReviewSchema.safeParse(request.body);
      if(!organizationId.success||!courseId.success||!versionId.success||!assetId.success||!review.success||!emptyQuerySchema.safeParse(request.query).success)throw new HttpError(400,"bad_request","The request is invalid.");
      const auth=requireAuthContext(request);await requireInternalAdmin(request);if(!dependencies.trainingMediaService)throw new TrainingMediaUnavailableError();
      const reviewed=await dependencies.trainingMediaService.review({actorUserId:auth.userId,organizationId:organizationId.data,courseId:courseId.data,courseVersionId:versionId.data},{assetId:assetId.data,revision:review.data.revision,decision:review.data.decision,rejectionReason:review.data.rejection_reason??null});
      response.setHeader("Cache-Control","private, no-store");response.status(200).json({review:reviewed});
    }catch(error){next(error instanceof HttpError?error:trainingMediaError(error));}},
  );
  app.delete(
    "/api/v1/internal-admin/organizations/:organizationId/training/courses/:courseId/versions/:versionId/media/:assetId",
    protectedRateLimit,authenticate,async(request,response,next)=>{try{
      const organizationId=organizationIdSchema.safeParse(request.params.organizationId),courseId=z.uuid().safeParse(request.params.courseId),versionId=z.uuid().safeParse(request.params.versionId),assetId=z.uuid().safeParse(request.params.assetId);
      if(!organizationId.success||!courseId.success||!versionId.success||!assetId.success||!emptyQuerySchema.safeParse(request.query).success)throw new HttpError(400,"bad_request","The request is invalid.");
      const auth=requireAuthContext(request);await requireInternalAdmin(request);if(!dependencies.trainingMediaService)throw new TrainingMediaUnavailableError();
      await dependencies.trainingMediaService.retire({actorUserId:auth.userId,organizationId:organizationId.data,courseId:courseId.data,courseVersionId:versionId.data,requestId:request.id},assetId.data);
      response.status(204).end();
    }catch(error){next(error instanceof HttpError?error:trainingMediaError(error));}},
  );
  app.get(
    "/api/v1/internal-admin/organizations/:organizationId/training/media/:assetId/read",
    protectedRateLimit,authenticate,async(request,response,next)=>{try{
      const organizationId=organizationIdSchema.safeParse(request.params.organizationId),assetId=z.uuid().safeParse(request.params.assetId),query=trainingMediaScopeQuerySchema.safeParse(request.query);
      if(!organizationId.success||!assetId.success||!query.success)throw new HttpError(400,"bad_request","The request is invalid.");
      const auth=requireAuthContext(request);await requireInternalAdmin(request);if(!dependencies.trainingMediaService)throw new TrainingMediaUnavailableError();
      const authorization=await dependencies.trainingMediaService.authorizeAdminRead({actorUserId:auth.userId,organizationId:organizationId.data,courseId:query.data.course,courseVersionId:query.data.version},assetId.data);
      response.setHeader("Cache-Control","private, no-store");response.status(200).json(authorization);
    }catch(error){next(error instanceof HttpError?error:trainingMediaError(error));}},
  );
  app.get(
    "/api/v1/internal-admin/organizations/:organizationId/maintenance-users",
    protectedRateLimit, authenticate, async (request, response, next) => {
      try {
        const organizationId = organizationIdSchema.safeParse(request.params.organizationId);
        if (!organizationId.success || !emptyQuerySchema.safeParse(request.query).success) {
          throw new HttpError(400, "bad_request", "The request is invalid.");
        }
        const auth = requireAuthContext(request);
        await requireInternalAdmin(request);
        if (!dependencies.managementAdmin.listMaintenanceUsers) {
          throw new HttpError(503, "service_unavailable", "Maintenance users are unavailable.");
        }
        const users = await dependencies.managementAdmin.listMaintenanceUsers(auth.userId, organizationId.data);
        response.setHeader("Cache-Control", "private, no-store");
        response.status(200).json({ users });
      } catch (error) {
        if (error instanceof HttpError) next(error);
        else if (error instanceof AdminAccessError) next(new HttpError(403, "forbidden", "Access is denied."));
        else next(new HttpError(503, "service_unavailable", "Maintenance users are unavailable."));
      }
    },
  );
  async function respondWithTrainingBranches(organizationSlug: string | null, response: Response, next: NextFunction) {
    try {
      if (!organizationSlug) throw new HttpError(503, "service_unavailable", "Training access is not configured.");
      const trainingAdmin = dependencies.trainingBranchAccessAdmin;
      if (!trainingAdmin) throw new HttpError(503, "service_unavailable", "Training access is temporarily unavailable.");
      const result = await trainingAdmin.listPublicBranches(organizationSlug);
      if (!result) throw new HttpError(404, "not_found", "Training access is unavailable.");
      response.setHeader("Cache-Control", "private, no-store");
      response.status(200).json(result);
    } catch (error) {
      if (error instanceof HttpError) next(error);
      else next(new HttpError(503, "service_unavailable", "Training access is temporarily unavailable."));
    }
  }

  app.get(
    "/api/v1/training/branches",
    trainingBranchDiscoveryRateLimit,
    async (request, response, next) => {
      if (!emptyQuerySchema.safeParse(request.query).success) {
        next(new HttpError(400, "bad_request", "The request is invalid."));
        return;
      }
      await respondWithTrainingBranches(config.trainingOrganizationSlug ?? null, response, next);
    },
  );
  app.get(
    "/api/v1/training/organizations/:organizationSlug/branches",
    trainingBranchDiscoveryRateLimit,
    async (request, response, next) => {
      const organizationSlug = trainingOrganizationSlugSchema.safeParse(request.params.organizationSlug);
      if (!organizationSlug.success || !emptyQuerySchema.safeParse(request.query).success) {
        next(new HttpError(400, "bad_request", "The request is invalid."));
        return;
      }
      await respondWithTrainingBranches(organizationSlug.data, response, next);
    },
  );
  app.post(
    "/api/v1/training/access/verify",
    trainingPinVerificationRateLimit,
    async (request, response, next) => {
      try {
        const body = trainingBranchAccessVerifyBodySchema.safeParse(request.body);
        const legacyBody = trainingBranchAccessLegacyVerifyBodySchema.safeParse(request.body);
        const parsedBody = body.success ? body.data : legacyBody.success ? legacyBody.data : null;
        const organizationSlug = body.success ? config.trainingOrganizationSlug : legacyBody.success ? legacyBody.data.organization_slug : null;
        if (!parsedBody || !organizationSlug || !emptyQuerySchema.safeParse(request.query).success) {
          throw new HttpError(400, "bad_request", "Unable to verify Training access.");
        }
        const trainingAdmin = dependencies.trainingBranchAccessAdmin;
        const issueGrant = dependencies.pinCrypto.issueTrainingGrant;
        if (!trainingAdmin || !issueGrant) {
          throw new HttpError(503, "service_unavailable", "Unable to verify Training access.");
        }
        const credential = await trainingAdmin.getCredential({
          organizationSlug,
          branchId: parsedBody.branch_id,
        });
        if (!credential || !(await dependencies.pinCrypto.verify(parsedBody.pin, credential))) {
          throw new HttpError(403, "forbidden", "Unable to verify Training access.");
        }
        const issuedAt = Date.now();
        const grant = issueGrant(credential.organization_id, credential.branch_id, credential.credential_version, issuedAt);
        response.setHeader("Cache-Control", "private, no-store");
        setTrainingAccessCookie(response, grant, config.nodeEnv, 12 * 60 * 60);
        response.status(200).json({
          verified: true,
          expires_at: new Date(issuedAt + 12 * 60 * 60_000).toISOString(),
          organization: {
            id: credential.organization_id,
            name: credential.organization_name,
            name_ar: credential.organization_name_ar ?? null,
          },
          branch: {
            id: credential.branch_id,
            name: credential.branch_name,
            name_ar: credential.branch_name_ar ?? null,
          },
        });
      } catch (error) {
        setTrainingAccessCookie(response, "", config.nodeEnv, 0);
        next(error instanceof HttpError ? error : new HttpError(503, "service_unavailable", "Unable to verify Training access."));
      }
    },
  );
  app.get(
    "/api/v1/training/session",
    trainingBranchDiscoveryRateLimit,
    async (request, response, next) => {
      try {
        if (!emptyQuerySchema.safeParse(request.query).success) {
          throw new HttpError(400, "bad_request", "The request is invalid.");
        }
        const session = await loadTrainingBranchSession(request);
        response.setHeader("Cache-Control", "private, no-store");
        if (session.employee_invalidated && dependencies.pinCrypto.issueTrainingGrant) {
          const now = Date.now();
          setTrainingAccessCookie(
            response,
            dependencies.pinCrypto.issueTrainingGrant(session.organization_id, session.branch_id, session.credential_version, now, null, session.expires_at_ms),
            config.nodeEnv,
            Math.max(0, Math.ceil((session.expires_at_ms - now) / 1000)),
          );
        }
        response.status(200).json({
          verified: true,
          expires_at: session.expires_at,
          organization: {
            id: session.organization_id,
            name: session.organization_name,
            name_ar: session.organization_name_ar ?? null,
          },
          branch: {
            id: session.branch_id,
            name: session.branch_name,
            name_ar: session.branch_name_ar ?? null,
          },
          employee: session.employee,
        });
      } catch (error) {
        setTrainingAccessCookie(response, "", config.nodeEnv, 0);
        if (error instanceof HttpError) next(error);
        else next(new HttpError(401, "unauthorized", "Training access is required."));
      }
    },
  );
  app.get(
    "/api/v1/training/employees",
    trainingBranchDiscoveryRateLimit,
    async (request, response, next) => {
      try {
        if (!emptyQuerySchema.safeParse(request.query).success) {
          throw new HttpError(400, "bad_request", "The request is invalid.");
        }
        const session = await loadTrainingBranchSession(request);
        const trainingAdmin = dependencies.trainingBranchAccessAdmin;
        if (!trainingAdmin) throw new HttpError(503, "service_unavailable", "Training employees are unavailable.");
        const employees = await trainingAdmin.listEmployees({
          organizationId: session.organization_id,
          branchId: session.branch_id,
        });
        response.setHeader("Cache-Control", "private, no-store");
        response.status(200).json({ employees });
      } catch (error) {
        if (error instanceof HttpError) next(error);
        else next(new HttpError(503, "service_unavailable", "Training employees are unavailable."));
      }
    },
  );
  app.post(
    "/api/v1/training/employee/select",
    trainingBranchDiscoveryRateLimit,
    async (request, response, next) => {
      try {
        const body = trainingEmployeeSelectBodySchema.safeParse(request.body);
        if (!body.success || !emptyQuerySchema.safeParse(request.query).success) {
          throw new HttpError(400, "bad_request", "The request is invalid.");
        }
        const session = await loadTrainingBranchSession(request);
        const trainingAdmin = dependencies.trainingBranchAccessAdmin;
        const issueGrant = dependencies.pinCrypto.issueTrainingGrant;
        if (!trainingAdmin?.selectEmployeeByCode || !issueGrant) throw new HttpError(503, "service_unavailable", "Training employee selection is unavailable.");
        const employee = await trainingAdmin.selectEmployeeByCode({
          organizationId: session.organization_id,
          branchId: session.branch_id,
          employeeCode: body.data.employee_code,
        });
        if (!employee) throw new HttpError(404, "not_found", "Employee code not found.");
        const now = Date.now();
        response.setHeader("Cache-Control", "private, no-store");
        setTrainingAccessCookie(
          response,
          issueGrant(session.organization_id, session.branch_id, session.credential_version, now, employee.employee_id, session.expires_at_ms),
          config.nodeEnv,
          Math.max(0, Math.ceil((session.expires_at_ms - now) / 1000)),
        );
        response.status(200).json({
          selected: true,
          expires_at: session.expires_at,
          employee,
        });
      } catch (error) {
        if (error instanceof HttpError) next(error);
        else if (error instanceof AdminConflictError) next(new HttpError(409, "conflict", "Employee code is ambiguous."));
        else next(new HttpError(503, "service_unavailable", "Training employee selection is unavailable."));
      }
    },
  );
  app.post(
    "/api/v1/training/employee/clear",
    trainingBranchDiscoveryRateLimit,
    async (request, response, next) => {
      try {
        if (!emptyQuerySchema.safeParse(request.query).success || !emptyQuerySchema.safeParse(request.body ?? {}).success) {
          throw new HttpError(400, "bad_request", "The request is invalid.");
        }
        const session = await loadTrainingBranchSession(request);
        const issueGrant = dependencies.pinCrypto.issueTrainingGrant;
        if (!issueGrant) throw new HttpError(503, "service_unavailable", "Training employee selection is unavailable.");
        const now = Date.now();
        response.setHeader("Cache-Control", "private, no-store");
        setTrainingAccessCookie(
          response,
          issueGrant(session.organization_id, session.branch_id, session.credential_version, now, null, session.expires_at_ms),
          config.nodeEnv,
          Math.max(0, Math.ceil((session.expires_at_ms - now) / 1000)),
        );
        response.status(204).end();
      } catch (error) {
        if (error instanceof HttpError) next(error);
        else next(new HttpError(503, "service_unavailable", "Training employee selection is unavailable."));
      }
    },
  );
  app.post(
    "/api/v1/training/access/logout",
    trainingBranchDiscoveryRateLimit,
    async (request, response, next) => {
      try {
        if (!emptyQuerySchema.safeParse(request.query).success || !emptyQuerySchema.safeParse(request.body ?? {}).success) {
          throw new HttpError(400, "bad_request", "The request is invalid.");
        }
        response.setHeader("Cache-Control", "private, no-store");
        setTrainingAccessCookie(response, "", config.nodeEnv, 0);
        response.status(204).end();
      } catch (error) {
        if (error instanceof HttpError) next(error);
        else next(new HttpError(503, "service_unavailable", "Unable to clear Training access."));
      }
    },
  );
  app.get(
    "/api/v1/training/preview/baladiyah",
    trainingBranchDiscoveryRateLimit,
    async(request,response,next)=>{let failureStage:TrainingEmployeePreviewFailureStage="session_validation";try{
      if(!emptyQuerySchema.safeParse(request.query).success)throw new HttpError(400,"bad_request","The request is invalid.");
      const identity=await loadTrainingEmployeePreviewIdentity(request,stage=>{failureStage=stage;}),service=dependencies.trainingEmployeePreviewService;
      failureStage="preview_rpc";
      if(!service)throw new TrainingEmployeePreviewUnavailableError({failureStage:"preview_rpc",safeCategory:"unexpected_error"});
      const preview=await service.getPreview(identity);
      response.setHeader("Cache-Control","private, no-store");response.status(200).json({preview});
    }catch(error){if(!(error instanceof HttpError))logTrainingEmployeePreviewFailure(request,error,failureStage);next(error instanceof HttpError?error:trainingEmployeePreviewError(error));}},
  );
  app.get(
    "/api/v1/training/preview/media/:mediaId",
    trainingBranchDiscoveryRateLimit,
    async(request,response,next)=>{try{
      const mediaId=z.uuid().safeParse(request.params.mediaId);
      if(!mediaId.success||!emptyQuerySchema.safeParse(request.query).success)throw new HttpError(400,"bad_request","The request is invalid.");
      const identity=await loadTrainingEmployeePreviewIdentity(request),service=dependencies.trainingEmployeePreviewService;
      if(!service)throw new TrainingEmployeePreviewUnavailableError();
      const authorized=await service.authorizeMedia(identity,mediaId.data);
      if(!authorized)throw new HttpError(404,"not_found","Training image is unavailable.");
      response.setHeader("Cache-Control","private, no-store");response.redirect(302,authorized.signed_url);
    }catch(error){next(error instanceof HttpError?error:trainingEmployeePreviewError(error));}},
  );
  app.post(
    "/api/v1/training/program/courses/:programCourseId/enrollment",
    trainingProgressMutationRateLimit,
    async(request,response,next)=>{try{
      if(!config.trainingDbCurriculumEnabled)throw new HttpError(404,"not_found","The requested resource was not found.");
      requireTrainingLearnerMutationOrigin(request);
      const programCourseId=trainingProgramCourseIdSchema.safeParse(request.params.programCourseId);
      if(!programCourseId.success||!emptyQuerySchema.safeParse(request.query).success||!trainingProgressEmptyBodySchema.safeParse(request.body??{}).success)throw new HttpError(400,"bad_request","The request is invalid.");
      const identity=await loadLegacyTrainingProgressIdentity(request),service=dependencies.trainingProgressService;
      if(!service)throw new TrainingProgressUnavailableError();
      const enrollment=await service.initializeProgramCourse(identity,programCourseId.data);
      const progress=await service.getProgress(identity,enrollment.id);
      response.setHeader("Cache-Control","private, no-store");response.status(200).json({enrollment:{id:enrollment.id,program_course_id:enrollment.program_course_id,course_id:enrollment.course_id,course_version_id:enrollment.course_version_id,status:enrollment.status,enrolled_at:enrollment.enrolled_at,identity_assurance:"internal_learning_branch_pin_employee_code"},progress});
    }catch(error){next(error instanceof HttpError?error:trainingProgressError(error));}},
  );
  app.get(
    "/api/v1/training/program",
    trainingBranchDiscoveryRateLimit,
    async(request,response,next)=>{try{
      if(!config.trainingDbCurriculumEnabled)throw new HttpError(404,"not_found","The requested resource was not found.");
      if(!emptyQuerySchema.safeParse(request.query).success)throw new HttpError(400,"bad_request","The request is invalid.");
      const identity=await loadLegacyTrainingProgressIdentity(request),service=dependencies.trainingProgressService;
      if(!service)throw new TrainingProgressUnavailableError();
      const program=await service.getProgram(identity);
      response.setHeader("Cache-Control","private, no-store");response.status(200).json({program});
    }catch(error){next(error instanceof HttpError?error:trainingProgressError(error));}},
  );
  app.post(
    "/api/v1/training/enrollment",
    trainingProgressMutationRateLimit,
    async(request,response,next)=>{try{
      if(!config.trainingDbCurriculumEnabled)throw new HttpError(404,"not_found","The requested resource was not found.");
      requireTrainingLearnerMutationOrigin(request);
      if(!emptyQuerySchema.safeParse(request.query).success||!trainingProgressEmptyBodySchema.safeParse(request.body??{}).success)throw new HttpError(400,"bad_request","The request is invalid.");
      const identity=await loadLegacyTrainingProgressIdentity(request),service=dependencies.trainingProgressService;
      if(!service)throw new TrainingProgressUnavailableError();
      const enrollment=await service.initialize(identity,"baladiyah-food-safety-hygiene");
      const progress=await service.getProgress(identity,enrollment.id);
      response.setHeader("Cache-Control","private, no-store");response.status(200).json({enrollment:{id:enrollment.id,course_id:enrollment.course_id,course_version_id:enrollment.course_version_id,status:enrollment.status,enrolled_at:enrollment.enrolled_at,identity_assurance:"internal_learning_branch_pin_employee_code"},progress});
    }catch(error){next(error instanceof HttpError?error:trainingProgressError(error));}},
  );
  app.get(
    "/api/v1/training/enrollments/:enrollmentId/progress",
    trainingBranchDiscoveryRateLimit,
    async(request,response,next)=>{try{
      const enrollmentId=trainingEnrollmentIdSchema.safeParse(request.params.enrollmentId);
      if(!enrollmentId.success||!emptyQuerySchema.safeParse(request.query).success)throw new HttpError(400,"bad_request","The request is invalid.");
      const identity=await loadLegacyTrainingProgressIdentity(request),service=dependencies.trainingProgressService;
      if(!service)throw new TrainingProgressUnavailableError();
      const progress=await service.getProgress(identity,enrollmentId.data);
      response.setHeader("Cache-Control","private, no-store");response.status(200).json({progress});
    }catch(error){next(error instanceof HttpError?error:trainingProgressError(error));}},
  );
  app.get(
    "/api/v1/training/enrollments/:enrollmentId/curriculum",
    trainingBranchDiscoveryRateLimit,
    async(request,response,next)=>{try{
      const enrollmentId=trainingEnrollmentIdSchema.safeParse(request.params.enrollmentId);
      if(!enrollmentId.success||!emptyQuerySchema.safeParse(request.query).success)throw new HttpError(400,"bad_request","The request is invalid.");
      const identity=await loadLegacyTrainingProgressIdentity(request),service=dependencies.trainingProgressService;
      if(!service)throw new TrainingProgressUnavailableError();
      const curriculum=await service.getCurriculum(identity,enrollmentId.data);
      response.setHeader("Cache-Control","private, no-store");response.status(200).json({curriculum});
    }catch(error){next(error instanceof HttpError?error:trainingProgressError(error));}},
  );
  app.post(
    "/api/v1/training/enrollments/:enrollmentId/lessons/:lessonId/start",
    trainingProgressMutationRateLimit,
    async(request,response,next)=>{try{
      if(!config.trainingDbCurriculumEnabled)throw new HttpError(404,"not_found","The requested resource was not found.");
      requireTrainingLearnerMutationOrigin(request);
      const enrollmentId=trainingEnrollmentIdSchema.safeParse(request.params.enrollmentId),lessonId=trainingLessonIdSchema.safeParse(request.params.lessonId);
      if(!enrollmentId.success||!lessonId.success||!emptyQuerySchema.safeParse(request.query).success||!trainingProgressEmptyBodySchema.safeParse(request.body??{}).success)throw new HttpError(400,"bad_request","The request is invalid.");
      const identity=await loadLegacyTrainingProgressIdentity(request),service=dependencies.trainingProgressService;
      if(!service)throw new TrainingProgressUnavailableError();
      const lesson=await service.startLesson(identity,enrollmentId.data,lessonId.data),progress=await service.getProgress(identity,enrollmentId.data);
      response.setHeader("Cache-Control","private, no-store");response.status(200).json({lesson:{lesson_id:lesson.lesson_id,status:lesson.status,started_at:lesson.started_at,completed_at:lesson.completed_at},progress});
    }catch(error){next(error instanceof HttpError?error:trainingProgressError(error));}},
  );
  app.post(
    "/api/v1/training/enrollments/:enrollmentId/lessons/:lessonId/complete",
    trainingProgressMutationRateLimit,
    async(request,response,next)=>{try{
      if(!config.trainingDbCurriculumEnabled)throw new HttpError(404,"not_found","The requested resource was not found.");
      requireTrainingLearnerMutationOrigin(request);
      const enrollmentId=trainingEnrollmentIdSchema.safeParse(request.params.enrollmentId),lessonId=trainingLessonIdSchema.safeParse(request.params.lessonId);
      if(!enrollmentId.success||!lessonId.success||!emptyQuerySchema.safeParse(request.query).success||!trainingProgressEmptyBodySchema.safeParse(request.body??{}).success)throw new HttpError(400,"bad_request","The request is invalid.");
      const identity=await loadLegacyTrainingProgressIdentity(request),service=dependencies.trainingProgressService;
      if(!service)throw new TrainingProgressUnavailableError();
      const lesson=await service.completeLesson(identity,enrollmentId.data,lessonId.data),progress=await service.getProgress(identity,enrollmentId.data);
      response.setHeader("Cache-Control","private, no-store");response.status(200).json({lesson:{lesson_id:lesson.lesson_id,status:lesson.status,started_at:lesson.started_at,completed_at:lesson.completed_at},progress});
    }catch(error){next(error instanceof HttpError?error:trainingProgressError(error));}},
  );
  app.get(
    "/api/v1/training/enrollments/:enrollmentId/final-assessment",
    trainingBranchDiscoveryRateLimit,
    async(request,response,next)=>{try{
      const enrollmentId=trainingEnrollmentIdSchema.safeParse(request.params.enrollmentId);
      if(!enrollmentId.success||!emptyQuerySchema.safeParse(request.query).success)throw new HttpError(400,"bad_request","The request is invalid.");
      const identity=await loadLegacyTrainingProgressIdentity(request),service=dependencies.trainingProgressService;
      if(!service)throw new TrainingProgressUnavailableError();
      const assessment=await service.getAssessmentStatus(identity,enrollmentId.data);
      response.setHeader("Cache-Control","private, no-store");response.status(200).json({assessment});
    }catch(error){next(error instanceof HttpError?error:trainingProgressError(error));}},
  );
  app.post(
    "/api/v1/training/enrollments/:enrollmentId/final-assessment/attempts",
    trainingProgressMutationRateLimit,
    async(request,response,next)=>{try{
      if(!config.trainingDbCurriculumEnabled)throw new HttpError(404,"not_found","The requested resource was not found.");
      requireTrainingLearnerMutationOrigin(request);
      const enrollmentId=trainingEnrollmentIdSchema.safeParse(request.params.enrollmentId),body=trainingQuizStartBodySchema.safeParse(request.body);
      if(!enrollmentId.success||!body.success||!emptyQuerySchema.safeParse(request.query).success)throw new HttpError(400,"bad_request","The request is invalid.");
      const identity=await loadLegacyTrainingProgressIdentity(request),service=dependencies.trainingProgressService;
      if(!service)throw new TrainingProgressUnavailableError();
      const attempt=await service.startQuizAttempt(identity,enrollmentId.data,body.data.locale,body.data.idempotency_key);
      response.setHeader("Cache-Control","private, no-store");response.status(200).json({attempt});
    }catch(error){next(error instanceof HttpError?error:trainingProgressError(error));}},
  );
  app.get(
    "/api/v1/training/enrollments/:enrollmentId/final-assessment/attempts/:attemptId",
    trainingBranchDiscoveryRateLimit,
    async(request,response,next)=>{try{
      const enrollmentId=trainingEnrollmentIdSchema.safeParse(request.params.enrollmentId),attemptId=trainingAttemptIdSchema.safeParse(request.params.attemptId);
      if(!enrollmentId.success||!attemptId.success||!emptyQuerySchema.safeParse(request.query).success)throw new HttpError(400,"bad_request","The request is invalid.");
      const identity=await loadLegacyTrainingProgressIdentity(request),service=dependencies.trainingProgressService;
      if(!service)throw new TrainingProgressUnavailableError();
      const attempt=await service.getQuizAttempt(identity,enrollmentId.data,attemptId.data);
      response.setHeader("Cache-Control","private, no-store");response.status(200).json({attempt});
    }catch(error){next(error instanceof HttpError?error:trainingProgressError(error));}},
  );
  app.post(
    "/api/v1/training/enrollments/:enrollmentId/final-assessment/attempts/:attemptId/submit",
    trainingProgressMutationRateLimit,
    async(request,response,next)=>{try{
      if(!config.trainingDbCurriculumEnabled)throw new HttpError(404,"not_found","The requested resource was not found.");
      requireTrainingLearnerMutationOrigin(request);
      const enrollmentId=trainingEnrollmentIdSchema.safeParse(request.params.enrollmentId),attemptId=trainingAttemptIdSchema.safeParse(request.params.attemptId),body=trainingQuizSubmitBodySchema.safeParse(request.body);
      if(!enrollmentId.success||!attemptId.success||!body.success||!emptyQuerySchema.safeParse(request.query).success)throw new HttpError(400,"bad_request","The request is invalid.");
      const identity=await loadLegacyTrainingProgressIdentity(request),service=dependencies.trainingProgressService;
      if(!service)throw new TrainingProgressUnavailableError();
      const result=await service.submitQuizAttempt(identity,enrollmentId.data,attemptId.data,body.data.idempotency_key,body.data.answers);
      response.setHeader("Cache-Control","private, no-store");response.status(200).json({result});
    }catch(error){next(error instanceof HttpError?error:trainingProgressError(error));}},
  );
  app.get(
    "/api/v1/training/media/:assetId",
    trainingBranchDiscoveryRateLimit,
    async(request,response,next)=>{try{
      const mediaId=z.uuid().safeParse(request.params.assetId),query=z.object({enrollment:z.uuid()}).strict().safeParse(request.query);
      if(!mediaId.success||!query.success)throw new HttpError(400,"bad_request","The request is invalid.");
      const identity=await loadLegacyTrainingProgressIdentity(request),service=dependencies.trainingProgressService;
      if(!service)throw new TrainingProgressUnavailableError();
      const authorized=await service.authorizeMedia(identity,query.data.enrollment,mediaId.data);
      if(!authorized)throw new HttpError(404,"not_found","Training image is unavailable.");
      response.setHeader("Cache-Control","private, no-store");response.redirect(302,authorized.signed_url);
    }catch(error){next(error instanceof HttpError?error:trainingProgressError(error));}},
  );
  app.post(
    "/api/v1/training/learner/login",
    trainingLearnerLoginRateLimit,
    async (request, response, next) => {
      try {
        if (!config.trainingLearnerAuthEnabled) {
          throw new HttpError(404, "not_found", "The requested resource was not found.");
        }
        requireTrainingLearnerMutationOrigin(request);
        const body = trainingLearnerLoginBodySchema.safeParse(request.body);
        if (!body.success || !emptyQuerySchema.safeParse(request.query).success) {
          throw new HttpError(400, "bad_request", "Unable to authenticate Training learner.");
        }
        const branchSession = await loadTrainingBranchSession(request);
        const learnerAuth = dependencies.trainingLearnerAuthService;
        if (!learnerAuth) {
          throw new HttpError(503, "service_unavailable", "Training learner authentication is temporarily unavailable.");
        }

        const credential = await learnerAuth.getLoginCredential({
          organizationId: branchSession.organization_id,
          branchId: branchSession.branch_id,
          employeeCode: body.data.employee_code,
        });
        let pinMatches = false;
        if (credential) {
          pinMatches = await dependencies.pinCrypto.verify(body.data.personal_pin, credential);
        } else {
          // Keep the scrypt work factor for unknown, inactive, and
          // unconfigured employees so this response is not an identity oracle.
          await dependencies.pinCrypto.hash(body.data.personal_pin);
        }

        const rawToken = randomBytes(32).toString("base64url");
        const session = credential
          ? await learnerAuth.completeLogin({
            organizationId: branchSession.organization_id,
            branchId: branchSession.branch_id,
            employeeId: credential.employee_id,
            credentialVersion: credential.credential_version,
            authenticationSucceeded: pinMatches,
            tokenDigest: trainingLearnerTokenDigest(rawToken),
          })
          : null;

        if (!session) {
          setTrainingLearnerSessionCookie(response, "", config.nodeEnv, 0);
          throw new HttpError(403, "forbidden", "Unable to authenticate Training learner.");
        }

        response.setHeader("Cache-Control", "private, no-store");
        setTrainingLearnerSessionCookie(response, rawToken, config.nodeEnv, 12 * 60 * 60);
        response.status(200).json({
          verified: true,
          auth_mode: "branch_pin_employee_pin",
          expires_at: session.expires_at,
          idle_expires_at: session.idle_expires_at,
          organization: {
            id: session.organization_id,
            name: session.organization_name,
            name_ar: session.organization_name_ar,
          },
          branch: {
            id: session.branch_id,
            name: session.branch_name,
            name_ar: session.branch_name_ar,
          },
          employee: {
            employee_id: session.employee_id,
            display_name: session.display_name,
            employee_code: session.employee_code,
          },
        });
      } catch (error) {
        if (error instanceof HttpError) next(error);
        else next(new HttpError(503, "service_unavailable", "Training learner authentication is temporarily unavailable."));
      }
    },
  );
  app.get(
    "/api/v1/training/learner/session",
    trainingBranchDiscoveryRateLimit,
    async (request, response, next) => {
      try {
        if (!config.trainingLearnerAuthEnabled) {
          throw new HttpError(404, "not_found", "The requested resource was not found.");
        }
        if (!emptyQuerySchema.safeParse(request.query).success) {
          throw new HttpError(400, "bad_request", "The request is invalid.");
        }
        const rawToken = readCookie(request.headers.cookie, TRAINING_LEARNER_SESSION_COOKIE);
        if (!rawToken || !/^[A-Za-z0-9_-]{43}$/.test(rawToken)) {
          setTrainingLearnerSessionCookie(response, "", config.nodeEnv, 0);
          throw new HttpError(401, "unauthorized", "Training learner authentication is required.");
        }
        const learnerAuth = dependencies.trainingLearnerAuthService;
        if (!learnerAuth) {
          throw new HttpError(503, "service_unavailable", "Training learner authentication is temporarily unavailable.");
        }
        const session = await learnerAuth.validateSession(trainingLearnerTokenDigest(rawToken));
        if (!session) {
          setTrainingLearnerSessionCookie(response, "", config.nodeEnv, 0);
          throw new HttpError(401, "unauthorized", "Training learner authentication is required.");
        }
        response.setHeader("Cache-Control", "private, no-store");
        response.status(200).json({
          verified: true,
          auth_mode: "branch_pin_employee_pin",
          expires_at: session.expires_at,
          idle_expires_at: session.idle_expires_at,
          organization: {
            id: session.organization_id,
            name: session.organization_name,
            name_ar: session.organization_name_ar,
          },
          branch: {
            id: session.branch_id,
            name: session.branch_name,
            name_ar: session.branch_name_ar,
          },
          employee: {
            employee_id: session.employee_id,
            display_name: session.display_name,
            employee_code: session.employee_code,
          },
        });
      } catch (error) {
        if (error instanceof HttpError) next(error);
        else next(new HttpError(503, "service_unavailable", "Training learner authentication is temporarily unavailable."));
      }
    },
  );
  app.post(
    "/api/v1/training/learner/logout",
    trainingBranchDiscoveryRateLimit,
    async (request, response, next) => {
      try {
        if (!config.trainingLearnerAuthEnabled) {
          throw new HttpError(404, "not_found", "The requested resource was not found.");
        }
        requireTrainingLearnerMutationOrigin(request);
        if (!emptyQuerySchema.safeParse(request.query).success || !emptyQuerySchema.safeParse(request.body ?? {}).success) {
          throw new HttpError(400, "bad_request", "The request is invalid.");
        }
        const rawToken = readCookie(request.headers.cookie, TRAINING_LEARNER_SESSION_COOKIE);
        const learnerAuth = dependencies.trainingLearnerAuthService;
        if (!learnerAuth) {
          throw new HttpError(503, "service_unavailable", "Training learner authentication is temporarily unavailable.");
        }
        if (rawToken && /^[A-Za-z0-9_-]{43}$/.test(rawToken)) {
          await learnerAuth.revokeSession(trainingLearnerTokenDigest(rawToken));
        }
        response.setHeader("Cache-Control", "private, no-store");
        response.setHeader("Set-Cookie", serializeTrainingLearnerSessionCookie("", config.nodeEnv, 0));
        response.status(204).end();
      } catch (error) {
        if (error instanceof HttpError) next(error);
        else next(new HttpError(503, "service_unavailable", "Unable to end the Training session."));
      }
    },
  );
  app.get(
    "/api/v1/internal-admin/organizations/:organizationId/training/employee-credentials/:employeeId",
    protectedRateLimit,
    authenticate,
    async (request, response, next) => {
      try {
        const organizationId = organizationIdSchema.safeParse(request.params.organizationId);
        const employeeId = staffIdSchema.safeParse(request.params.employeeId);
        const query = trainingCredentialScopeQuerySchema.safeParse(request.query);
        if (!organizationId.success || !employeeId.success || !query.success) {
          throw new HttpError(400, "bad_request", "The request is invalid.");
        }
        const auth = requireAuthContext(request);
        await requireInternalAdmin(request);
        const credentialAdmin = dependencies.trainingCredentialAdmin;
        if (!credentialAdmin) throw new HttpError(503, "service_unavailable", "Personal Training PIN management is unavailable.");
        const employee = await resolveInternalAdminTrainingEmployee(
          auth.userId,
          organizationId.data,
          query.data.branch_id,
          employeeId.data,
        );
        const credential = await credentialAdmin.getStatus({
          actorUserId: auth.userId,
          organizationId: organizationId.data,
          employeeId: employeeId.data,
        });
        response.setHeader("Cache-Control", "private, no-store");
        response.status(200).json({ employee, credential });
      } catch (error) {
        if (error instanceof HttpError) next(error);
        else if (error instanceof AdminAccessError) next(new HttpError(403, "forbidden", "Access is denied."));
        else if (error instanceof AdminNotFoundError) next(new HttpError(404, "not_found", "Employee credential was not found."));
        else if (error instanceof AdminConflictError) next(new HttpError(409, "conflict", "This employee is not eligible for a Personal Training PIN."));
        else next(new HttpError(503, "service_unavailable", "Personal Training PIN management is unavailable."));
      }
    },
  );
  app.put(
    "/api/v1/internal-admin/organizations/:organizationId/training/employee-credentials/:employeeId",
    trainingCredentialMutationRateLimit,
    authenticate,
    async (request, response, next) => {
      try {
        const organizationId = organizationIdSchema.safeParse(request.params.organizationId);
        const employeeId = staffIdSchema.safeParse(request.params.employeeId);
        const body = trainingCredentialStoreBodySchema.safeParse(request.body);
        if (!organizationId.success || !employeeId.success || !body.success || !emptyQuerySchema.safeParse(request.query).success) {
          throw new HttpError(400, "bad_request", "Enter matching 4-12 digit PIN values.");
        }
        const auth = requireAuthContext(request);
        await requireInternalAdmin(request);
        const credentialAdmin = dependencies.trainingCredentialAdmin;
        if (!credentialAdmin) throw new HttpError(503, "service_unavailable", "Personal Training PIN management is unavailable.");
        const employee = await resolveInternalAdminTrainingEmployee(
          auth.userId,
          organizationId.data,
          body.data.branch_id,
          employeeId.data,
        );
        const credential = await credentialAdmin.store({
          actorUserId: auth.userId,
          organizationId: organizationId.data,
          employeeId: employeeId.data,
          credential: await dependencies.pinCrypto.hash(body.data.pin),
        });
        response.setHeader("Cache-Control", "private, no-store");
        response.status(200).json({ employee, credential });
      } catch (error) {
        if (error instanceof HttpError) next(error);
        else if (error instanceof AdminAccessError) next(new HttpError(403, "forbidden", "Access is denied."));
        else if (error instanceof AdminNotFoundError) next(new HttpError(404, "not_found", "Employee credential was not found."));
        else if (error instanceof AdminConflictError) next(new HttpError(409, "conflict", "This employee is not eligible for a Personal Training PIN."));
        else if (error instanceof AdminInputError) next(new HttpError(400, "bad_request", "Unable to update the Personal Training PIN."));
        else next(new HttpError(503, "service_unavailable", "Unable to update the Personal Training PIN."));
      }
    },
  );
  app.delete(
    "/api/v1/internal-admin/organizations/:organizationId/training/employee-credentials/:employeeId",
    trainingCredentialMutationRateLimit,
    authenticate,
    async (request, response, next) => {
      try {
        const organizationId = organizationIdSchema.safeParse(request.params.organizationId);
        const employeeId = staffIdSchema.safeParse(request.params.employeeId);
        const body = trainingCredentialRevokeBodySchema.safeParse(request.body);
        if (!organizationId.success || !employeeId.success || !body.success || !emptyQuerySchema.safeParse(request.query).success) {
          throw new HttpError(400, "bad_request", "The request is invalid.");
        }
        const auth = requireAuthContext(request);
        await requireInternalAdmin(request);
        const credentialAdmin = dependencies.trainingCredentialAdmin;
        if (!credentialAdmin) throw new HttpError(503, "service_unavailable", "Personal Training PIN management is unavailable.");
        const employee = await resolveInternalAdminTrainingEmployee(
          auth.userId,
          organizationId.data,
          body.data.branch_id,
          employeeId.data,
        );
        const credential = await credentialAdmin.revoke({
          actorUserId: auth.userId,
          organizationId: organizationId.data,
          employeeId: employeeId.data,
        });
        response.setHeader("Cache-Control", "private, no-store");
        response.status(200).json({ employee, credential });
      } catch (error) {
        if (error instanceof HttpError) next(error);
        else if (error instanceof AdminAccessError) next(new HttpError(403, "forbidden", "Access is denied."));
        else if (error instanceof AdminNotFoundError) next(new HttpError(404, "not_found", "Employee credential was not found."));
        else if (error instanceof AdminConflictError) next(new HttpError(409, "conflict", "This employee is not eligible for a Personal Training PIN."));
        else next(new HttpError(503, "service_unavailable", "Unable to revoke the Personal Training PIN."));
      }
    },
  );
  app.get(
    "/api/v1/internal-admin/organizations/:organizationId/training-branch-access",
    protectedRateLimit, authenticate, async (request, response, next) => {
      try {
        const organizationId = organizationIdSchema.safeParse(request.params.organizationId);
        if (!organizationId.success || !emptyQuerySchema.safeParse(request.query).success) {
          throw new HttpError(400, "bad_request", "The request is invalid.");
        }
        const auth = requireAuthContext(request);
        await requireInternalAdmin(request);
        const trainingAdmin = dependencies.trainingBranchAccessAdmin;
        if (!trainingAdmin) throw new HttpError(503, "service_unavailable", "Branch Training Access is unavailable.");
        const branchAccess = await trainingAdmin.listForInternalAdmin(auth.userId, organizationId.data);
        response.setHeader("Cache-Control", "private, no-store");
        response.status(200).json({ branch_access: branchAccess });
      } catch (error) {
        if (error instanceof HttpError) next(error);
        else if (error instanceof AdminAccessError) next(new HttpError(403, "forbidden", "Access is denied."));
        else next(new HttpError(503, "service_unavailable", "Branch Training Access is unavailable."));
      }
    },
  );
  app.patch(
    "/api/v1/internal-admin/organizations/:organizationId/training-branch-access/:branchId",
    protectedRateLimit, authenticate, async (request, response, next) => {
      try {
        const organizationId = organizationIdSchema.safeParse(request.params.organizationId);
        const branchId = branchIdSchema.safeParse(request.params.branchId);
        const body = trainingBranchAccessUpdateBodySchema.safeParse(request.body);
        if (!organizationId.success || !branchId.success || !body.success || !emptyQuerySchema.safeParse(request.query).success) {
          throw new HttpError(400, "bad_request", "The request is invalid.");
        }
        const auth = requireAuthContext(request);
        await requireInternalAdmin(request);
        const trainingAdmin = dependencies.trainingBranchAccessAdmin;
        if (!trainingAdmin) throw new HttpError(503, "service_unavailable", "Branch Training Access is unavailable.");
        const credential = body.data.pin ? await dependencies.pinCrypto.hash(body.data.pin) : null;
        const result = await trainingAdmin.storeForInternalAdmin({
          actorUserId: auth.userId,
          organizationId: organizationId.data,
          branchId: branchId.data,
          enabled: body.data.enabled,
          credential,
        });
        response.setHeader("Cache-Control", "private, no-store");
        response.status(200).json(result);
      } catch (error) {
        if (error instanceof HttpError) next(error);
        else if (error instanceof AdminAccessError) next(new HttpError(403, "forbidden", "Access is denied."));
        else if (error instanceof AdminNotFoundError) next(new HttpError(404, "not_found", "Branch is unavailable."));
        else if (error instanceof AdminInputError) next(new HttpError(422, "unprocessable_entity", "Enter valid Branch Training Access details."));
        else next(new HttpError(503, "service_unavailable", "Branch Training Access is unavailable."));
      }
    },
  );
  app.use(
    [
      "/api/v1/training/account",
      "/api/v1/internal-admin/organizations/:organizationId/training-accounts",
    ],
    protectedRateLimit,
    (_request, _response, next) => {
      next(new HttpError(410, "gone", "Training Account email/password access has been retired."));
    },
  );
  app.get(
    "/api/v1/training/account",
    protectedRateLimit, authenticate, async (request, response, next) => {
      try {
        if (!emptyQuerySchema.safeParse(request.query).success) {
          throw new HttpError(400, "bad_request", "The request is invalid.");
        }
        if (!dependencies.managementAdmin.getTrainingAccountContext) {
          throw new HttpError(503, "service_unavailable", "Training access is temporarily unavailable.");
        }
        const auth = requireAuthContext(request);
        const context = await loadActiveUser(request);
        if (context.must_change_password) {
          throw new HttpError(403, "forbidden", "Access is denied.");
        }
        const account = await dependencies.managementAdmin.getTrainingAccountContext(auth.userId);
        response.setHeader("Cache-Control", "private, no-store");
        response.status(200).json({ account });
      } catch (error) {
        if (error instanceof HttpError) next(error);
        else if (error instanceof AdminAccessError) next(new HttpError(403, "forbidden", "Access is denied."));
        else next(new HttpError(503, "service_unavailable", "Training access is temporarily unavailable."));
      }
    },
  );
  app.get(
    "/api/v1/internal-admin/organizations/:organizationId/training-accounts",
    protectedRateLimit, authenticate, async (request, response, next) => {
      try {
        const organizationId = organizationIdSchema.safeParse(request.params.organizationId);
        if (!organizationId.success || !emptyQuerySchema.safeParse(request.query).success) {
          throw new HttpError(400, "bad_request", "The request is invalid.");
        }
        const auth = requireAuthContext(request);
        await requireInternalAdmin(request);
        if (!dependencies.managementAdmin.listTrainingAccountsForInternalAdmin) {
          throw new HttpError(503, "service_unavailable", "Training accounts are unavailable.");
        }
        const accounts = await dependencies.managementAdmin.listTrainingAccountsForInternalAdmin(auth.userId, organizationId.data);
        response.setHeader("Cache-Control", "private, no-store");
        response.status(200).json({ accounts });
      } catch (error) {
        if (error instanceof HttpError) next(error);
        else if (error instanceof AdminAccessError) next(new HttpError(403, "forbidden", "Access is denied."));
        else next(new HttpError(503, "service_unavailable", "Training accounts are unavailable."));
      }
    },
  );
  app.post(
    "/api/v1/internal-admin/organizations/:organizationId/training-accounts",
    protectedRateLimit, authenticate, async (request, response, next) => {
      try {
        const organizationId = organizationIdSchema.safeParse(request.params.organizationId);
        const body = trainingAccountBodySchema.safeParse(request.body);
        if (!organizationId.success || !body.success || !emptyQuerySchema.safeParse(request.query).success) {
          throw new HttpError(400, "bad_request", "The request is invalid.");
        }
        const auth = requireAuthContext(request);
        await requireInternalAdmin(request);
        if (!dependencies.provisioningAdmin.finalizeTrainingAccount) {
          throw new HttpError(503, "service_unavailable", "Training accounts are unavailable.");
        }
        let newUserId: string;
        try {
          newUserId = (await dependencies.provisioningAdmin.createUser({
            email: body.data.email,
            password: body.data.temporary_password,
          })).id;
        } catch (error) {
          if (error instanceof AdminConflictError) {
            throw new HttpError(409, "conflict", "An account with that email already exists.");
          }
          throw new HttpError(503, "service_unavailable", "Training accounts are unavailable.");
        }
        try {
          await dependencies.provisioningAdmin.finalizeTrainingAccount({
            actorUserId: auth.userId,
            organizationId: organizationId.data,
            newUserId,
            accountName: body.data.account_name,
            branchIds: body.data.branch_ids,
            active: body.data.active,
          });
        } catch (error) {
          try {
            await dependencies.provisioningAdmin.deleteUser(newUserId);
          } catch {
            if (config.nodeEnv !== "test") {
              console.error("Training account provisioning compensation failed", { requestId: request.id });
            }
          }
          if (error instanceof AdminAccessError) throw new HttpError(403, "forbidden", "Access is denied.");
          if (error instanceof AdminConflictError || error instanceof AdminInputError) {
            throw new HttpError(422, "unprocessable_entity", "The Training account is invalid.");
          }
          throw new HttpError(503, "service_unavailable", "Training accounts are unavailable.");
        }
        response.setHeader("Cache-Control", "private, no-store");
        response.status(201).json({
          id: newUserId,
          account_name: body.data.account_name,
          email: body.data.email,
          organization_id: organizationId.data,
          active: body.data.active,
          branch_ids: body.data.branch_ids,
          must_change_password: true,
        });
      } catch (error) {
        if (error instanceof HttpError) next(error);
        else next(new HttpError(503, "service_unavailable", "Training accounts are unavailable."));
      }
    },
  );
  app.patch(
    "/api/v1/internal-admin/organizations/:organizationId/training-accounts/:userId",
    protectedRateLimit, authenticate, async (request, response, next) => {
      try {
        const organizationId = organizationIdSchema.safeParse(request.params.organizationId);
        const userId = z.uuid().safeParse(request.params.userId);
        const body = trainingAccountUpdateBodySchema.safeParse(request.body);
        if (!organizationId.success || !userId.success || !body.success || !emptyQuerySchema.safeParse(request.query).success) {
          throw new HttpError(400, "bad_request", "The request is invalid.");
        }
        const auth = requireAuthContext(request);
        await requireInternalAdmin(request);
        if (!dependencies.managementAdmin.updateTrainingAccountForInternalAdmin) {
          throw new HttpError(503, "service_unavailable", "Training accounts are unavailable.");
        }
        await dependencies.managementAdmin.updateTrainingAccountForInternalAdmin({
          actorUserId: auth.userId,
          organizationId: organizationId.data,
          userId: userId.data,
          accountName: body.data.account_name,
          active: body.data.active,
          branchIds: body.data.branch_ids,
        });
        response.setHeader("Cache-Control", "private, no-store");
        response.status(204).end();
      } catch (error) {
        if (error instanceof HttpError) next(error);
        else if (error instanceof AdminAccessError) next(new HttpError(403, "forbidden", "Access is denied."));
        else if (error instanceof AdminNotFoundError) next(new HttpError(404, "not_found", "The Training account was not found."));
        else if (error instanceof AdminConflictError || error instanceof AdminInputError) next(new HttpError(422, "unprocessable_entity", "The Training account is invalid."));
        else next(new HttpError(503, "service_unavailable", "Training accounts are unavailable."));
      }
    },
  );
  app.post(
    "/api/v1/internal-admin/organizations/:organizationId/training-accounts/:userId/reset-password",
    protectedRateLimit, authenticate, async (request, response, next) => {
      try {
        const organizationId = organizationIdSchema.safeParse(request.params.organizationId);
        const userId = z.uuid().safeParse(request.params.userId);
        const body = trainingAccountPasswordResetBodySchema.safeParse(request.body);
        if (!organizationId.success || !userId.success || !body.success || !emptyQuerySchema.safeParse(request.query).success) {
          throw new HttpError(400, "bad_request", "The request is invalid.");
        }
        const auth = requireAuthContext(request);
        await requireInternalAdmin(request);
        if (!dependencies.managementAdmin.authorizeTrainingAccountPasswordReset || !dependencies.managementAdmin.finalizeTrainingAccountPasswordReset) {
          throw new HttpError(503, "service_unavailable", "Training accounts are unavailable.");
        }
        await dependencies.managementAdmin.authorizeTrainingAccountPasswordReset({
          actorUserId: auth.userId,
          organizationId: organizationId.data,
          userId: userId.data,
        });
        await dependencies.passwordChange.updatePassword(userId.data, body.data.temporary_password);
        await dependencies.managementAdmin.finalizeTrainingAccountPasswordReset({
          actorUserId: auth.userId,
          organizationId: organizationId.data,
          userId: userId.data,
        });
        response.setHeader("Cache-Control", "private, no-store");
        response.status(204).end();
      } catch (error) {
        if (error instanceof HttpError) next(error);
        else if (error instanceof AdminAccessError) next(new HttpError(403, "forbidden", "Access is denied."));
        else next(new HttpError(503, "service_unavailable", "Training accounts are unavailable."));
      }
    },
  );
  app.get(
    "/api/v1/internal-admin/organizations/:organizationId/managers",
    protectedRateLimit, authenticate, async (request, response, next) => {
      try {
        const organizationId = organizationIdSchema.safeParse(request.params.organizationId);
        if (!organizationId.success || !emptyQuerySchema.safeParse(request.query).success) {
          throw new HttpError(400, "bad_request", "The request is invalid.");
        }
        const auth = requireAuthContext(request);
        await requireInternalAdmin(request);
        if (!dependencies.managementAdmin.listOrganizationManagersForInternalAdmin) {
          throw new HttpError(503, "service_unavailable", "Organization Managers are unavailable.");
        }
        const managers = await dependencies.managementAdmin.listOrganizationManagersForInternalAdmin(auth.userId, organizationId.data);
        response.setHeader("Cache-Control", "private, no-store");
        response.status(200).json({ managers });
      } catch (error) {
        if (error instanceof HttpError) next(error);
        else if (error instanceof AdminAccessError) next(new HttpError(403, "forbidden", "Access is denied."));
        else next(new HttpError(503, "service_unavailable", "Organization Managers are unavailable."));
      }
    },
  );
  app.post(
    "/api/v1/internal-admin/organizations/:organizationId/managers",
    protectedRateLimit, authenticate, async (request, response, next) => {
      try {
        const organizationId = organizationIdSchema.safeParse(request.params.organizationId);
        const body = organizationManagerBodySchema.safeParse(request.body);
        if (!organizationId.success || !body.success || !emptyQuerySchema.safeParse(request.query).success) {
          throw new HttpError(400, "bad_request", "The request is invalid.");
        }
        const auth = requireAuthContext(request);
        await requireInternalAdmin(request);
        if (!dependencies.provisioningAdmin.finalizeOrganizationManager) {
          throw new HttpError(503, "service_unavailable", "Organization Managers are unavailable.");
        }
        let newUserId: string;
        try {
          newUserId = (await dependencies.provisioningAdmin.createUser({
            email: body.data.email,
            password: body.data.temporary_password,
          })).id;
        } catch (error) {
          if (error instanceof AdminConflictError) {
            throw new HttpError(409, "conflict", "An account with that email already exists.");
          }
          throw new HttpError(503, "service_unavailable", "Organization Managers are unavailable.");
        }
        try {
          await dependencies.provisioningAdmin.finalizeOrganizationManager({
            actorUserId: auth.userId,
            organizationId: organizationId.data,
            newUserId,
            fullName: body.data.full_name,
            fullNameAr: body.data.full_name_ar,
          });
        } catch {
          try {
            await dependencies.provisioningAdmin.deleteUser(newUserId);
          } catch {
            if (config.nodeEnv !== "test") {
              console.error("Organization Manager provisioning compensation failed", { requestId: request.id });
            }
          }
          throw new HttpError(503, "service_unavailable", "Organization Managers are unavailable.");
        }
        response.setHeader("Cache-Control", "private, no-store");
        response.status(201).json({
          id: newUserId,
          full_name: body.data.full_name,
          full_name_ar: body.data.full_name_ar ?? null,
          email: body.data.email,
          role: "organization_manager",
          organization_id: organizationId.data,
          must_change_password: true,
        });
      } catch (error) {
        if (error instanceof HttpError) next(error);
        else next(new HttpError(503, "service_unavailable", "Organization Managers are unavailable."));
      }
    },
  );
  app.post(
    "/api/v1/internal-admin/organizations/:organizationId/managers/existing",
    protectedRateLimit, authenticate, async (request, response, next) => {
      try {
        const organizationId = organizationIdSchema.safeParse(request.params.organizationId);
        const body = existingUserGrantBodySchema.safeParse(request.body);
        if (!organizationId.success || !body.success || !emptyQuerySchema.safeParse(request.query).success) {
          throw new HttpError(400, "bad_request", "The request is invalid.");
        }
        const auth = requireAuthContext(request);
        await requireInternalAdmin(request);
        if (!dependencies.managementAdmin.grantExistingOrganizationManagerForInternalAdmin) {
          throw new HttpError(503, "service_unavailable", "Organization Managers are unavailable.");
        }
        await dependencies.managementAdmin.grantExistingOrganizationManagerForInternalAdmin({
          actorUserId: auth.userId,
          organizationId: organizationId.data,
          email: body.data.email,
        });
        response.setHeader("Cache-Control", "private, no-store");
        response.status(204).end();
      } catch (error) {
        if (error instanceof HttpError) next(error);
        else if (error instanceof AdminNotFoundError) next(new HttpError(404, "not_found", "No existing account was found for that email."));
        else if (error instanceof AdminAccessError) next(new HttpError(403, "forbidden", "Access is denied."));
        else next(new HttpError(503, "service_unavailable", "Organization Managers are unavailable."));
      }
    },
  );
  app.patch(
    "/api/v1/internal-admin/organizations/:organizationId/managers/:userId",
    protectedRateLimit, authenticate, async (request, response, next) => {
      try {
        const organizationId = organizationIdSchema.safeParse(request.params.organizationId);
        const userId = z.uuid().safeParse(request.params.userId);
        const body = reactivateAccessBodySchema.safeParse(request.body);
        if (!organizationId.success || !userId.success || !body.success || !emptyQuerySchema.safeParse(request.query).success) {
          throw new HttpError(400, "bad_request", "The request is invalid.");
        }
        const auth = requireAuthContext(request);
        await requireInternalAdmin(request);
        if (!dependencies.managementAdmin.reactivateOrganizationManagerForInternalAdmin) {
          throw new HttpError(503, "service_unavailable", "Organization Managers are unavailable.");
        }
        await dependencies.managementAdmin.reactivateOrganizationManagerForInternalAdmin({
          actorUserId: auth.userId,
          organizationId: organizationId.data,
          userId: userId.data,
        });
        response.setHeader("Cache-Control", "private, no-store");
        response.status(204).end();
      } catch (error) {
        if (error instanceof HttpError) next(error);
        else if (error instanceof AdminAccessError) next(new HttpError(403, "forbidden", "Access is denied."));
        else next(new HttpError(503, "service_unavailable", "Organization Managers are unavailable."));
      }
    },
  );
  app.post(
    "/api/v1/internal-admin/organizations/:organizationId/managers/:managerId/reset-password/step-up",
    authenticate,
    async (request, response, next) => {
      try {
        const organizationId = organizationIdSchema.safeParse(request.params.organizationId);
        const managerId = z.uuid().safeParse(request.params.managerId);
        const body = managerPasswordResetStepUpBodySchema.safeParse(request.body);
        const query = emptyQuerySchema.safeParse(request.query);
        if (!organizationId.success || !managerId.success || !body.success || !query.success) {
          throw new HttpError(400, "bad_request", "The request is invalid.");
        }

        const auth = requireAuthContext(request);
        await requireInternalAdmin(request);
        if (!auth.sessionId || !z.uuid().safeParse(auth.sessionId).success) {
          throw new HttpError(401, "unauthorized", "Authentication is required.");
        }
        const service = dependencies.organizationManagerPasswordReset;
        if (!service) throw new HttpError(503, "service_unavailable", "Password reset is unavailable.");

        const result = await service.authorize({
          actorUserId: auth.userId,
          actorSessionId: auth.sessionId,
          actorEmail: auth.email,
          organizationId: organizationId.data,
          managerId: managerId.data,
          currentPassword: body.data.current_password,
          clientIp: request.ip ?? request.socket.remoteAddress ?? "unavailable",
        });
        response.status(200).json({
          step_up_grant: result.authorization,
          expires_at: result.expiresAt,
        });
      } catch (error) {
        if (error instanceof HttpError) next(error);
        else if (error instanceof ManagerPasswordResetReauthenticationError) {
          next(new HttpError(403, "forbidden", "Password reauthentication failed."));
        } else if (error instanceof ManagerPasswordResetSessionRevokedError) {
          next(new HttpError(401, "unauthorized", "Authentication is required."));
        } else if (error instanceof ManagerPasswordResetAccessError) {
          next(new HttpError(403, "forbidden", "Access is denied."));
        } else if (error instanceof ManagerPasswordResetRateLimitError) {
          next(new HttpError(429, "rate_limited", "Unable to reset the password."));
        } else {
          next(new HttpError(503, "service_unavailable", "Password reset is unavailable."));
        }
      }
    },
  );
  app.post(
    "/api/v1/internal-admin/organizations/:organizationId/managers/:managerId/reset-password",
    authenticate,
    async (request, response, next) => {
      try {
        const organizationId = organizationIdSchema.safeParse(request.params.organizationId);
        const managerId = z.uuid().safeParse(request.params.managerId);
        const body = emptyQuerySchema.safeParse(request.body ?? {});
        const query = emptyQuerySchema.safeParse(request.query);
        const idempotencyKey = z.uuid().safeParse(request.header("Idempotency-Key"));
        const stepUpGrant = managerPasswordResetStepUpGrantSchema.safeParse(
          request.header("X-Password-Reset-Step-Up"),
        );
        if (!organizationId.success || !managerId.success || !body.success
          || !query.success || !idempotencyKey.success || !stepUpGrant.success) {
          throw new HttpError(400, "bad_request", "The request is invalid.");
        }

        const auth = requireAuthContext(request);
        await requireInternalAdmin(request);
        if (!auth.sessionId || !z.uuid().safeParse(auth.sessionId).success) {
          throw new HttpError(401, "unauthorized", "Authentication is required.");
        }
        if (!dependencies.organizationManagerPasswordReset) {
          throw new HttpError(503, "service_unavailable", "Password reset is unavailable.");
        }

        const result = await dependencies.organizationManagerPasswordReset.reset({
          actorUserId: auth.userId,
          actorSessionId: auth.sessionId,
          organizationId: organizationId.data,
          managerId: managerId.data,
          idempotencyKey: idempotencyKey.data,
          authorization: stepUpGrant.data,
          clientIp: request.ip ?? request.socket.remoteAddress ?? "unavailable",
        });
        response.status(200).json({
          temporary_password: result.temporaryPassword,
          must_change_password: true,
        });
      } catch (error) {
        if (error instanceof HttpError) next(error);
        else if (error instanceof ManagerPasswordResetSessionRevokedError) {
          next(new HttpError(401, "unauthorized", "Authentication is required."));
        } else if (error instanceof ManagerPasswordResetAccessError) {
          next(new HttpError(403, "forbidden", "Access is denied."));
        } else if (error instanceof ManagerPasswordResetConflictError
          || error instanceof ManagerPasswordResetReplayError) {
          next(new HttpError(409, "conflict", "The password reset cannot be repeated."));
        } else if (error instanceof ManagerPasswordResetRateLimitError) {
          next(new HttpError(429, "rate_limited", "Unable to reset the password."));
        } else if (error instanceof ManagerPasswordResetUnavailableError) {
          next(new HttpError(503, "service_unavailable", "Password reset is unavailable."));
        } else {
          next(new HttpError(503, "service_unavailable", "Password reset is unavailable."));
        }
      }
    },
  );
  app.post(
    "/api/v1/internal-admin/organizations/:organizationId/supervisors/:supervisorId/reset-password/step-up",
    protectedRateLimit,
    authenticate,
    async (request, response, next) => {
      try {
        const organizationId = organizationIdSchema.safeParse(request.params.organizationId);
        const supervisorId = z.uuid().safeParse(request.params.supervisorId);
        const body = supervisorPasswordResetStepUpBodySchema.safeParse(request.body);
        const query = emptyQuerySchema.safeParse(request.query);
        if (!organizationId.success || !supervisorId.success || !body.success || !query.success) {
          throw new HttpError(400, "bad_request", "The request is invalid.");
        }
        const auth = requireAuthContext(request);
        await requireInternalAdmin(request);
        if (!auth.sessionId || !z.uuid().safeParse(auth.sessionId).success) {
          throw new HttpError(401, "unauthorized", "Authentication is required.");
        }
        const service = dependencies.branchSupervisorPasswordReset;
        if (!service) {
          emitBranchSupervisorPasswordResetDiagnostic({ requestId: request.id, stage: "dependency_initialization", category: "unavailable", status: 503, errorCode: null, errorHttpStatus: null, durationMs: 0 });
          throw new HttpError(503, "service_unavailable", "Password reset is unavailable.");
        }
        const result = await service.authorize({
          actorUserId: auth.userId,
          actorEmail: auth.email,
          actorSessionId: auth.sessionId,
          organizationId: organizationId.data,
          supervisorId: supervisorId.data,
          currentPassword: body.data.current_password,
          clientIp: request.ip ?? request.socket.remoteAddress ?? "unavailable",
          requestId: request.id,
        });
        response.setHeader("Cache-Control", "private, no-store");
        response.status(200).json({ step_up_grant: result.authorization, expires_at: result.expiresAt });
      } catch (error) {
        if (error instanceof HttpError) next(error);
        else if (error instanceof BranchSupervisorPasswordResetReauthenticationError) next(new HttpError(403, "forbidden", "Password reauthentication failed."));
        else if (error instanceof BranchSupervisorPasswordResetSessionRevokedError) next(new HttpError(401, "unauthorized", "Authentication is required."));
        else if (error instanceof BranchSupervisorPasswordResetAccessError) next(new HttpError(403, "forbidden", "Access is denied."));
        else if (error instanceof BranchSupervisorPasswordResetRateLimitError) next(new HttpError(429, "rate_limited", "Unable to reset the password."));
        else if (error instanceof BranchSupervisorPasswordResetUnavailableError) next(new HttpError(503, "service_unavailable", "Password reset is unavailable."));
        else {
          emitBranchSupervisorPasswordResetDiagnostic({ requestId: request.id, stage: "unexpected_error", category: "unexpected", status: 503, errorCode: null, errorHttpStatus: null, durationMs: 0 });
          next(new HttpError(503, "service_unavailable", "Password reset is unavailable."));
        }
      }
    },
  );
  app.post(
    "/api/v1/internal-admin/organizations/:organizationId/supervisors/:supervisorId/reset-password",
    protectedRateLimit,
    authenticate,
    async (request, response, next) => {
      try {
        const organizationId = organizationIdSchema.safeParse(request.params.organizationId);
        const supervisorId = z.uuid().safeParse(request.params.supervisorId);
        const body = emptyQuerySchema.safeParse(request.body ?? {});
        const query = emptyQuerySchema.safeParse(request.query);
        const idempotencyKey = z.uuid().safeParse(request.header("Idempotency-Key"));
        const stepUpGrant = supervisorPasswordResetStepUpGrantSchema.safeParse(request.header("X-Password-Reset-Step-Up"));
        if (!organizationId.success || !supervisorId.success || !body.success || !query.success || !idempotencyKey.success || !stepUpGrant.success) {
          throw new HttpError(400, "bad_request", "The request is invalid.");
        }
        const auth = requireAuthContext(request);
        await requireInternalAdmin(request);
        if (!auth.sessionId || !z.uuid().safeParse(auth.sessionId).success) throw new HttpError(401, "unauthorized", "Authentication is required.");
        const service = dependencies.branchSupervisorPasswordReset;
        if (!service) throw new HttpError(503, "service_unavailable", "Password reset is unavailable.");
        const result = await service.reset({
          actorUserId: auth.userId,
          actorSessionId: auth.sessionId,
          organizationId: organizationId.data,
          supervisorId: supervisorId.data,
          idempotencyKey: idempotencyKey.data,
          authorization: stepUpGrant.data,
          clientIp: request.ip ?? request.socket.remoteAddress ?? "unavailable",
        });
        response.setHeader("Cache-Control", "private, no-store");
        response.status(200).json({ temporary_password: result.temporaryPassword, must_change_password: true });
      } catch (error) {
        if (error instanceof HttpError) next(error);
        else if (error instanceof BranchSupervisorPasswordResetSessionRevokedError) next(new HttpError(401, "unauthorized", "Authentication is required."));
        else if (error instanceof BranchSupervisorPasswordResetAccessError) next(new HttpError(403, "forbidden", "Access is denied."));
        else if (error instanceof BranchSupervisorPasswordResetConflictError || error instanceof BranchSupervisorPasswordResetReplayError) next(new HttpError(409, "conflict", "The password reset cannot be repeated."));
        else if (error instanceof BranchSupervisorPasswordResetRateLimitError) next(new HttpError(429, "rate_limited", "Unable to reset the password."));
        else if (error instanceof BranchSupervisorPasswordResetUnavailableError) next(new HttpError(503, "service_unavailable", "Password reset is unavailable."));
        else next(new HttpError(503, "service_unavailable", "Password reset is unavailable."));
      }
    },
  );
  app.get("/api/v1/maintenance/issues/:issueId/purchases",protectedRateLimit,authenticate,async(request,response,next)=>{try{const issue=z.uuid().safeParse(request.params.issueId);if(!issue.success||!emptyQuerySchema.safeParse(request.query).success||!dependencies.operationalAdmin)throw new HttpError(issue.success?503:400,issue.success?"service_unavailable":"bad_request",issue.success?"Maintenance purchases are temporarily unavailable.":"The request is invalid.");const actorUserId=await loadAuthenticatedMaintenanceUser(request);const result=maintenancePurchaseLegacyListPayload(await dependencies.operationalAdmin.listMaintenancePurchases(actorUserId,issue.data));response.setHeader("Cache-Control","private, no-store");response.status(200).json(result);}catch(error){next(error instanceof HttpError?error:operationalMaintenanceIssueError(error));}});
  app.post("/api/v1/maintenance/issues/:issueId/purchases",protectedRateLimit,authenticate,maintenanceReceiptRawBody,async(request,response,next)=>{
    const requestId=request.id;
    const finishRequestParsing=startMaintenancePurchaseDiagnosticStage(requestId,"request_parsing");
    try{
      const issue=z.uuid().safeParse(request.params.issueId);
      let raw:unknown=request.body;
      let receipts:Array<{bytes:Buffer;mimeType:z.infer<typeof maintenancePurchaseReceiptMime>;originalName:string}>=[];
      if(Buffer.isBuffer(request.body)){
        const contentType=request.header("Content-Type")?.split(";")[0]?.trim().toLowerCase();
        if(contentType==="application/vnd.maintenance-purchase+json"){
          let decoded:unknown;
          try{
            decoded=JSON.parse(request.body.toString("utf8"));
          }catch{
            finishRequestParsing("failure","validation");
            throw new HttpError(400,"bad_request","The request is invalid.");
          }
          const envelope=maintenancePurchaseUploadEnvelopeSchema.safeParse(decoded);
          if(!envelope.success){
            finishRequestParsing("failure","validation");
            throw new HttpError(400,"bad_request","The request is invalid.");
          }
          raw=envelope.data.purchase;
          receipts=envelope.data.attachments.map((attachment)=>({bytes:Buffer.from(attachment.content_base64,"base64"),mimeType:attachment.mime_type,originalName:attachment.original_name?.trim()||"receipt"}));
        }else{
          const encoded=request.header("X-Maintenance-Purchase-Payload"),name=decodeUploadFilename(request.header("X-Maintenance-Purchase-Filename-B64"))??"receipt";
          if(!encoded){
            finishRequestParsing("failure","validation");
            throw new HttpError(400,"bad_request","The request is invalid.");
          }
          try{
            raw=JSON.parse(Buffer.from(encoded,"base64url").toString("utf8"));
          }catch{
            finishRequestParsing("failure","validation");
            throw new HttpError(400,"bad_request","The request is invalid.");
          }
          const mime=maintenancePurchaseReceiptMime.safeParse(contentType);
          if(!mime.success){
            finishRequestParsing("failure","validation");
            throw new HttpError(400,"bad_request","The request is invalid.");
          }
          receipts=[{bytes:request.body,mimeType:mime.data,originalName:name}];
        }
      }
      const body=maintenancePurchaseBodySchema.safeParse(raw);
      const query=emptyQuerySchema.safeParse(request.query);
      if(!issue.success||!body.success||!query.success||!dependencies.operationalAdmin){
        finishRequestParsing("failure",!dependencies.operationalAdmin?"unexpected":"validation");
        throw new HttpError(400,"bad_request","The request is invalid.");
      }
      const idempotencyHeader=request.header("Idempotency-Key");
      const idempotencyKey=idempotencyHeader?idempotencySchema.safeParse(idempotencyHeader):null;
      if(idempotencyKey&&!idempotencyKey.success){finishRequestParsing("failure","validation");throw new HttpError(400,"bad_request","The request is invalid.");}
      let canonicalPayload:ReturnType<typeof canonicalizeMaintenancePurchasePayload>;
      try{canonicalPayload=canonicalizeMaintenancePurchasePayload({issueId:issue.data,payload:maintenancePurchaseWriterPayload(body.data)});}
      catch(error){finishRequestParsing("failure","validation");throw error;}
      finishRequestParsing("success");
      const finishAuthContext=startMaintenancePurchaseDiagnosticStage(requestId,"auth_context");
      let actorUserId:string;
      try{actorUserId=await loadAuthenticatedMaintenanceUser(request);finishAuthContext("success");}
      catch(error){finishAuthContext("failure","authentication");throw error;}
      const operationalResult=await dependencies.operationalAdmin.createMaintenancePurchase({actorUserId,issueId:issue.data,idempotencyKey:idempotencyKey?.success?idempotencyKey.data:null,payload:canonicalPayload,receipts,diagnostics:{requestId,log:logMaintenancePurchaseDiagnostic}});
      const finishResponseParse=startMaintenancePurchaseDiagnosticStage(requestId,"response_parse");
      let result:z.infer<typeof maintenancePurchaseMutationSchema>|z.infer<typeof maintenancePurchaseLegacyMutationSchema>;
      try{
        result=idempotencyKey?.success
          ? maintenancePurchaseMutationSchema.parse(maintenancePurchaseCreateResponsePayload(operationalResult))
          : maintenancePurchaseLegacyMutationPayload(operationalResult);
        finishResponseParse("success");
      }catch(error){
        finishResponseParse("failure","response");
        throw error;
      }
      response.setHeader("Cache-Control","private, no-store");
      response.status(maintenancePurchaseCreateResultWasCreated(operationalResult)?201:200).json(result);
    }catch(error){
      next(error instanceof HttpError?error:operationalMaintenanceIssueError(error));
    }
  });
  app.get("/api/v1/maintenance/purchase-branches",protectedRateLimit,authenticate,async(request,response,next)=>{try{if(!emptyQuerySchema.safeParse(request.query).success||!dependencies.operationalAdmin?.listMaintenancePurchaseBranches)throw new HttpError(503,"service_unavailable","Maintenance purchase branches are temporarily unavailable.");const actorUserId=await loadAuthenticatedMaintenanceUser(request);const result=maintenancePurchaseBranchListSchema.parse(await dependencies.operationalAdmin.listMaintenancePurchaseBranches({actorUserId}));response.setHeader("Cache-Control","private, no-store");response.status(200).json(result);}catch(error){next(error instanceof HttpError?error:error instanceof OperationalAccessError?new HttpError(403,"forbidden","Access is denied."):new HttpError(503,"service_unavailable","Maintenance purchase branches are temporarily unavailable."));}});
  app.post("/api/v1/maintenance/purchases/general",protectedRateLimit,authenticate,maintenanceReceiptRawBody,async(request,response,next)=>{try{let raw:unknown=request.body;let receipts:Array<{bytes:Buffer;mimeType:z.infer<typeof maintenancePurchaseReceiptMime>;originalName:string}>=[];if(Buffer.isBuffer(request.body)){const contentType=request.header("Content-Type")?.split(";")[0]?.trim().toLowerCase();if(contentType==="application/vnd.maintenance-purchase+json"){let decoded:unknown;try{decoded=JSON.parse(request.body.toString("utf8"));}catch{throw new HttpError(400,"bad_request","The request is invalid.");}const envelope=maintenancePurchaseUploadEnvelopeSchema.safeParse(decoded);if(!envelope.success)throw new HttpError(400,"bad_request","The request is invalid.");raw=envelope.data.purchase;receipts=envelope.data.attachments.map((attachment)=>({bytes:Buffer.from(attachment.content_base64,"base64"),mimeType:attachment.mime_type,originalName:attachment.original_name?.trim()||"receipt"}));}else{const encoded=request.header("X-Maintenance-Purchase-Payload"),name=decodeUploadFilename(request.header("X-Maintenance-Purchase-Filename-B64"))??"receipt";if(!encoded)throw new HttpError(400,"bad_request","The request is invalid.");try{raw=JSON.parse(Buffer.from(encoded,"base64url").toString("utf8"));}catch{throw new HttpError(400,"bad_request","The request is invalid.");}const mime=maintenancePurchaseReceiptMime.safeParse(contentType);if(!mime.success)throw new HttpError(400,"bad_request","The request is invalid.");receipts=[{bytes:request.body,mimeType:mime.data,originalName:name}];}}const body=maintenancePurchaseBodySchema.safeParse(raw);if(!body.success||!emptyQuerySchema.safeParse(request.query).success||!dependencies.operationalAdmin)throw new HttpError(400,"bad_request","The request is invalid.");const canonicalPayload=canonicalizeMaintenancePurchasePayload({issueId:null,payload:maintenancePurchaseWriterPayload(body.data)});const idempotencyHeader=request.header("Idempotency-Key"),idempotencyKey=idempotencyHeader?idempotencySchema.safeParse(idempotencyHeader):null;if(idempotencyKey&&!idempotencyKey.success)throw new HttpError(400,"bad_request","The request is invalid.");const actorUserId=await loadAuthenticatedMaintenanceUser(request);const operationalResult=await dependencies.operationalAdmin.createMaintenancePurchase({actorUserId,issueId:null,idempotencyKey:idempotencyKey?.success?idempotencyKey.data:null,payload:canonicalPayload,receipts});const result=idempotencyKey?.success?maintenancePurchaseMutationSchema.parse(maintenancePurchaseCreateResponsePayload(operationalResult)):maintenancePurchaseLegacyMutationPayload(operationalResult);response.setHeader("Cache-Control","private, no-store");response.status(maintenancePurchaseCreateResultWasCreated(operationalResult)?201:200).json(result);}catch(error){next(error instanceof HttpError?error:operationalMaintenanceIssueError(error));}});
  app.get("/api/v1/maintenance/purchases/issue",protectedRateLimit,authenticate,async(request,response,next)=>{try{if(!emptyQuerySchema.safeParse(request.query).success)throw new HttpError(400,"bad_request","The request is invalid.");if(!dependencies.operationalAdmin?.listMaintenancePurchaseHistory)throw new HttpError(503,"service_unavailable","Maintenance purchase history is temporarily unavailable.");const actorUserId=await loadAuthenticatedMaintenanceUser(request);const safeResult=maintenancePurchaseLegacyHistoryPayload(await dependencies.operationalAdmin.listMaintenancePurchaseHistory({actorUserId,purchaseType:"issue"}));response.setHeader("Cache-Control","private, no-store");response.status(200).json(safeResult);}catch(error){next(error instanceof HttpError?error:error instanceof OperationalAccessError?new HttpError(403,"forbidden","Access is denied."):new HttpError(503,"service_unavailable","Maintenance purchase history is temporarily unavailable."));}});
  app.get("/api/v1/maintenance/purchases/general",protectedRateLimit,authenticate,async(request,response,next)=>{try{if(!emptyQuerySchema.safeParse(request.query).success)throw new HttpError(400,"bad_request","The request is invalid.");if(!dependencies.operationalAdmin?.listMaintenancePurchaseHistory)throw new HttpError(503,"service_unavailable","Maintenance purchase history is temporarily unavailable.");const actorUserId=await loadAuthenticatedMaintenanceUser(request);const safeResult=maintenancePurchaseLegacyHistoryPayload(await dependencies.operationalAdmin.listMaintenancePurchaseHistory({actorUserId,purchaseType:"general"}));response.setHeader("Cache-Control","private, no-store");response.status(200).json(safeResult);}catch(error){next(error instanceof HttpError?error:error instanceof OperationalAccessError?new HttpError(403,"forbidden","Access is denied."):new HttpError(503,"service_unavailable","Maintenance purchase history is temporarily unavailable."));}});
  app.get("/api/v1/maintenance/purchases",protectedRateLimit,authenticate,async(request,response,next)=>{try{const query=maintenancePurchaseHistoryQuerySchema.safeParse(request.query);if(!query.success)throw new HttpError(400,"bad_request","The request is invalid.");if(!dependencies.operationalAdmin?.listMaintenancePurchaseHistoryPage)throw new HttpError(503,"service_unavailable","Maintenance purchase history is temporarily unavailable.");const actorUserId=await loadAuthenticatedMaintenanceUser(request);const result=maintenancePurchaseHistoryPageSchema.parse(await dependencies.operationalAdmin.listMaintenancePurchaseHistoryPage({actorUserId,purchaseType:query.data.purchase_type,page:query.data.page,pageSize:query.data.page_size}));response.setHeader("Cache-Control","private, no-store");response.status(200).json(result);}catch(error){next(error instanceof HttpError?error:operationalMaintenanceIssueError(error));}});
  app.patch("/api/v1/maintenance/purchases/:purchaseId/payment-status",protectedRateLimit,authenticate,async(request,response,next)=>{try{const purchase=z.uuid().safeParse(request.params.purchaseId),body=maintenancePurchasePaymentBodySchema.safeParse(request.body);if(!purchase.success||!body.success||!emptyQuerySchema.safeParse(request.query).success||!dependencies.operationalAdmin)throw new HttpError(400,"bad_request","The request is invalid.");const actorUserId=await loadAuthenticatedMaintenanceUser(request);const result=maintenancePurchaseLegacyMutationPayload(await dependencies.operationalAdmin.reimburseMaintenancePurchase({actorUserId,purchaseId:purchase.data,reimbursementNote:body.data.reimbursement_note}));response.setHeader("Cache-Control","private, no-store");response.status(200).json(result);}catch(error){next(error instanceof HttpError?error:operationalMaintenanceIssueError(error));}});
  app.delete(
    "/api/v1/internal-admin/organizations/:organizationId/managers/:userId",
    protectedRateLimit, authenticate, async (request, response, next) => {
      try {
        const organizationId = organizationIdSchema.safeParse(request.params.organizationId);
        const userId = z.uuid().safeParse(request.params.userId);
        if (!organizationId.success || !userId.success || !emptyQuerySchema.safeParse(request.query).success) {
          throw new HttpError(400, "bad_request", "The request is invalid.");
        }
        const auth = requireAuthContext(request);
        await requireInternalAdmin(request);
        if (!dependencies.managementAdmin.deactivateOrganizationManagerForInternalAdmin) {
          throw new HttpError(503, "service_unavailable", "Organization Managers are unavailable.");
        }
        await dependencies.managementAdmin.deactivateOrganizationManagerForInternalAdmin({
          actorUserId: auth.userId,
          organizationId: organizationId.data,
          userId: userId.data,
        });
        response.setHeader("Cache-Control", "private, no-store");
        response.status(204).end();
      } catch (error) {
        if (error instanceof HttpError) next(error);
        else if (error instanceof AdminAccessError) next(new HttpError(403, "forbidden", "Access is denied."));
        else next(new HttpError(503, "service_unavailable", "Organization Managers are unavailable."));
      }
    },
  );
  app.post(
    "/api/v1/internal-admin/organizations/:organizationId/maintenance-users",
    protectedRateLimit, authenticate, async (request, response, next) => {
      try {
        const organizationId = organizationIdSchema.safeParse(request.params.organizationId);
        const body = maintenanceUserBodySchema.safeParse(request.body);
        if (!organizationId.success || !body.success || !emptyQuerySchema.safeParse(request.query).success) {
          throw new HttpError(400, "bad_request", "The request is invalid.");
        }
        const auth = requireAuthContext(request);
        await requireInternalAdmin(request);
        if (!dependencies.provisioningAdmin.finalizeMaintenance) {
          throw new HttpError(503, "service_unavailable", "Maintenance users are unavailable.");
        }
        let newUserId: string;
        try {
          newUserId = (await dependencies.provisioningAdmin.createUser({
            email: body.data.email,
            password: body.data.temporary_password,
          })).id;
        } catch (error) {
          if (error instanceof AdminConflictError) {
            throw new HttpError(409, "conflict", "An account with that email already exists.");
          }
          throw new HttpError(503, "service_unavailable", "Maintenance users are unavailable.");
        }
        try {
          await dependencies.provisioningAdmin.finalizeMaintenance({
            actorUserId: auth.userId,
            organizationId: organizationId.data,
            newUserId,
            fullName: body.data.full_name,
            fullNameAr: body.data.full_name_ar,
          });
        } catch {
          try {
            await dependencies.provisioningAdmin.deleteUser(newUserId);
          } catch {
            if (config.nodeEnv !== "test") {
              console.error("Maintenance user provisioning compensation failed", { requestId: request.id });
            }
          }
          throw new HttpError(503, "service_unavailable", "Maintenance users are unavailable.");
        }
        response.setHeader("Cache-Control", "private, no-store");
        response.status(201).json({
          id: newUserId,
          full_name: body.data.full_name,
          full_name_ar: body.data.full_name_ar ?? null,
          email: body.data.email,
          role: "maintenance_user",
          organization_id: organizationId.data,
          must_change_password: true,
        });
      } catch (error) {
        if (error instanceof HttpError) next(error);
        else next(new HttpError(503, "service_unavailable", "Maintenance users are unavailable."));
      }
    },
  );
  app.post(
    "/api/v1/internal-admin/organizations/:organizationId/maintenance-users/existing",
    protectedRateLimit, authenticate, async (request, response, next) => {
      try {
        const organizationId = organizationIdSchema.safeParse(request.params.organizationId);
        const body = existingUserGrantBodySchema.safeParse(request.body);
        if (!organizationId.success || !body.success || !emptyQuerySchema.safeParse(request.query).success) {
          throw new HttpError(400, "bad_request", "The request is invalid.");
        }
        const auth = requireAuthContext(request);
        await requireInternalAdmin(request);
        if (!dependencies.managementAdmin.grantExistingMaintenanceUser) {
          throw new HttpError(503, "service_unavailable", "Maintenance users are unavailable.");
        }
        await dependencies.managementAdmin.grantExistingMaintenanceUser({
          actorUserId: auth.userId,
          organizationId: organizationId.data,
          email: body.data.email,
        });
        response.setHeader("Cache-Control", "private, no-store");
        response.status(204).end();
      } catch (error) {
        if (error instanceof HttpError) next(error);
        else if (error instanceof AdminNotFoundError) next(new HttpError(404, "not_found", "No existing account was found for that email."));
        else if (error instanceof AdminAccessError) next(new HttpError(403, "forbidden", "Access is denied."));
        else next(new HttpError(503, "service_unavailable", "Maintenance users are unavailable."));
      }
    },
  );
  app.patch(
    "/api/v1/internal-admin/organizations/:organizationId/maintenance-users/:userId",
    protectedRateLimit, authenticate, async (request, response, next) => {
      try {
        const organizationId = organizationIdSchema.safeParse(request.params.organizationId);
        const userId = z.uuid().safeParse(request.params.userId);
        const body = reactivateAccessBodySchema.safeParse(request.body);
        if (!organizationId.success || !userId.success || !body.success || !emptyQuerySchema.safeParse(request.query).success) {
          throw new HttpError(400, "bad_request", "The request is invalid.");
        }
        const auth = requireAuthContext(request);
        await requireInternalAdmin(request);
        if (!dependencies.managementAdmin.reactivateMaintenanceUser) {
          throw new HttpError(503, "service_unavailable", "Maintenance users are unavailable.");
        }
        await dependencies.managementAdmin.reactivateMaintenanceUser({
          actorUserId: auth.userId,
          organizationId: organizationId.data,
          userId: userId.data,
        });
        response.setHeader("Cache-Control", "private, no-store");
        response.status(204).end();
      } catch (error) {
        if (error instanceof HttpError) next(error);
        else if (error instanceof AdminAccessError) next(new HttpError(403, "forbidden", "Access is denied."));
        else next(new HttpError(503, "service_unavailable", "Maintenance users are unavailable."));
      }
    },
  );
  app.get(
    "/api/v1/internal-admin/organizations/:organizationId/supervisors/:userId/demotion-eligibility",
    protectedRateLimit, authenticate, async (request, response, next) => {
      try {
        const organizationId = organizationIdSchema.safeParse(request.params.organizationId);
        const userId = z.uuid().safeParse(request.params.userId);
        if (!organizationId.success || !userId.success || !emptyQuerySchema.safeParse(request.query).success) {
          throw new HttpError(400, "bad_request", "The request is invalid.");
        }
        const auth = requireAuthContext(request);
        await requireInternalAdmin(request);
        if (!dependencies.managementAdmin.getSupervisorDemotionEligibilityForInternalAdmin) {
          throw new HttpError(503, "service_unavailable", "Supervisor demotion is unavailable.");
        }
        const eligibility = await dependencies.managementAdmin.getSupervisorDemotionEligibilityForInternalAdmin({
          actorUserId: auth.userId,
          organizationId: organizationId.data,
          userId: userId.data,
        });
        response.setHeader("Cache-Control", "private, no-store");
        response.status(200).json({ eligibility });
      } catch (error) {
        if (error instanceof HttpError) next(error);
        else if (error instanceof AdminNotFoundError) next(new HttpError(404, "not_found", "The active Supervisor is unavailable."));
        else if (error instanceof AdminAccessError) next(new HttpError(403, "forbidden", "Access is denied."));
        else next(new HttpError(503, "service_unavailable", "Supervisor demotion is unavailable."));
      }
    },
  );
  app.post(
    "/api/v1/internal-admin/organizations/:organizationId/supervisors/:userId/demote-to-staff",
    protectedRateLimit, authenticate, async (request, response, next) => {
      try {
        const organizationId = organizationIdSchema.safeParse(request.params.organizationId);
        const userId = z.uuid().safeParse(request.params.userId);
        const body = supervisorDemotionBodySchema.safeParse(request.body);
        if (!organizationId.success || !userId.success || !body.success || !emptyQuerySchema.safeParse(request.query).success) {
          throw new HttpError(400, "bad_request", "The demotion request is invalid.");
        }
        const auth = requireAuthContext(request);
        await requireInternalAdmin(request);
        if (!dependencies.managementAdmin.demoteSupervisorToStaffForInternalAdmin) {
          throw new HttpError(503, "service_unavailable", "Supervisor demotion is unavailable.");
        }
        const demotion = await dependencies.managementAdmin.demoteSupervisorToStaffForInternalAdmin({
          actorUserId: auth.userId,
          organizationId: organizationId.data,
          userId: userId.data,
          destinationBranchId: body.data.destination_branch_id,
          destinationTeamId: body.data.destination_team_id,
          operationalRoles: body.data.operational_roles,
          expectedActiveBranchIds: body.data.expected_active_branch_ids,
          expectedActiveSupervisorAssignmentIds: body.data.expected_active_supervisor_assignment_ids,
          replacementPrimarySupervisorUserId: body.data.replacement_primary_supervisor_user_id,
        });
        response.setHeader("Cache-Control", "private, no-store");
        response.status(200).json({ demotion });
      } catch (error) {
        if (error instanceof HttpError) next(error);
        else if (error instanceof AdminInputError) next(new HttpError(422, "unprocessable_entity", "Choose valid demotion details."));
        else if (error instanceof AdminNotFoundError) next(new HttpError(404, "not_found", "The Supervisor or destination is unavailable."));
        else if (error instanceof AdminConflictError) next(new HttpError(409, "conflict", "Supervisor or team data changed. Refresh and try again."));
        else if (error instanceof AdminAccessError) next(new HttpError(403, "forbidden", "Access is denied."));
        else next(new HttpError(503, "service_unavailable", "Supervisor demotion is unavailable."));
      }
    },
  );
  app.delete(
    "/api/v1/internal-admin/organizations/:organizationId/maintenance-users/:userId",
    protectedRateLimit, authenticate, async (request, response, next) => {
      try {
        const organizationId = organizationIdSchema.safeParse(request.params.organizationId);
        const userId = z.uuid().safeParse(request.params.userId);
        if (!organizationId.success || !userId.success || !emptyQuerySchema.safeParse(request.query).success) {
          throw new HttpError(400, "bad_request", "The request is invalid.");
        }
        const auth = requireAuthContext(request);
        await requireInternalAdmin(request);
        if (!dependencies.managementAdmin.deactivateMaintenanceUser) {
          throw new HttpError(503, "service_unavailable", "Maintenance users are unavailable.");
        }
        await dependencies.managementAdmin.deactivateMaintenanceUser({
          actorUserId: auth.userId,
          organizationId: organizationId.data,
          userId: userId.data,
        });
        response.setHeader("Cache-Control", "private, no-store");
        response.status(204).end();
      } catch (error) {
        if (error instanceof HttpError) next(error);
        else if (error instanceof AdminAccessError) next(new HttpError(403, "forbidden", "Access is denied."));
        else next(new HttpError(503, "service_unavailable", "Maintenance users are unavailable."));
      }
    },
  );
  app.get(
    "/api/v1/internal-admin/organizations/:organizationId/purchasing-users",
    protectedRateLimit, authenticate, async (request, response, next) => {
      try {
        const organizationId = organizationIdSchema.safeParse(request.params.organizationId);
        if (!organizationId.success || !emptyQuerySchema.safeParse(request.query).success) {
          throw new HttpError(400, "bad_request", "The request is invalid.");
        }
        const auth = requireAuthContext(request);
        await requireInternalAdmin(request);
        if (!dependencies.managementAdmin.listPurchasingUsers) {
          throw new HttpError(503, "service_unavailable", "Purchasing users are unavailable.");
        }
        const users = await dependencies.managementAdmin.listPurchasingUsers(auth.userId, organizationId.data);
        response.setHeader("Cache-Control", "private, no-store");
        response.status(200).json({ users });
      } catch (error) {
        if (error instanceof HttpError) next(error);
        else if (error instanceof AdminAccessError) next(new HttpError(403, "forbidden", "Access is denied."));
        else next(new HttpError(503, "service_unavailable", "Purchasing users are unavailable."));
      }
    },
  );
  app.post(
    "/api/v1/internal-admin/organizations/:organizationId/purchasing-users",
    protectedRateLimit, authenticate, async (request, response, next) => {
      try {
        const organizationId = organizationIdSchema.safeParse(request.params.organizationId);
        const body = purchasingUserBodySchema.safeParse(request.body);
        if (!organizationId.success || !body.success || !emptyQuerySchema.safeParse(request.query).success) {
          throw new HttpError(400, "bad_request", "The request is invalid.");
        }
        const auth = requireAuthContext(request);
        await requireInternalAdmin(request);
        if (!dependencies.provisioningAdmin.finalizePurchasing) {
          throw new HttpError(503, "service_unavailable", "Purchasing users are unavailable.");
        }
        let newUserId: string;
        try {
          newUserId = (await dependencies.provisioningAdmin.createUser({
            email: body.data.email,
            password: body.data.temporary_password,
          })).id;
        } catch (error) {
          if (error instanceof AdminConflictError) {
            throw new HttpError(409, "conflict", "An account with that email already exists.");
          }
          throw new HttpError(503, "service_unavailable", "Purchasing users are unavailable.");
        }
        try {
          await dependencies.provisioningAdmin.finalizePurchasing({
            actorUserId: auth.userId,
            organizationId: organizationId.data,
            newUserId,
            fullName: body.data.full_name,
            fullNameAr: body.data.full_name_ar,
          });
        } catch {
          try {
            await dependencies.provisioningAdmin.deleteUser(newUserId);
          } catch {
            if (config.nodeEnv !== "test") {
              console.error("Purchasing user provisioning compensation failed", { requestId: request.id });
            }
          }
          throw new HttpError(503, "service_unavailable", "Purchasing users are unavailable.");
        }
        response.setHeader("Cache-Control", "private, no-store");
        response.status(201).json({
          id: newUserId,
          full_name: body.data.full_name,
          full_name_ar: body.data.full_name_ar ?? null,
          email: body.data.email,
          role: "purchasing",
          organization_id: organizationId.data,
          must_change_password: true,
        });
      } catch (error) {
        if (error instanceof HttpError) next(error);
        else next(new HttpError(503, "service_unavailable", "Purchasing users are unavailable."));
      }
    },
  );
  app.post(
    "/api/v1/internal-admin/organizations/:organizationId/purchasing-users/existing",
    protectedRateLimit, authenticate, async (request, response, next) => {
      try {
        const organizationId = organizationIdSchema.safeParse(request.params.organizationId);
        const body = existingUserGrantBodySchema.safeParse(request.body);
        if (!organizationId.success || !body.success || !emptyQuerySchema.safeParse(request.query).success) {
          throw new HttpError(400, "bad_request", "The request is invalid.");
        }
        const auth = requireAuthContext(request);
        await requireInternalAdmin(request);
        if (!dependencies.managementAdmin.grantExistingPurchasingUser) {
          throw new HttpError(503, "service_unavailable", "Purchasing users are unavailable.");
        }
        await dependencies.managementAdmin.grantExistingPurchasingUser({
          actorUserId: auth.userId,
          organizationId: organizationId.data,
          email: body.data.email,
        });
        response.setHeader("Cache-Control", "private, no-store");
        response.status(204).end();
      } catch (error) {
        if (error instanceof HttpError) next(error);
        else if (error instanceof AdminNotFoundError) next(new HttpError(404, "not_found", "No existing account was found for that email."));
        else if (error instanceof AdminAccessError) next(new HttpError(403, "forbidden", "Access is denied."));
        else next(new HttpError(503, "service_unavailable", "Purchasing users are unavailable."));
      }
    },
  );
  app.patch(
    "/api/v1/internal-admin/organizations/:organizationId/purchasing-users/:userId",
    protectedRateLimit, authenticate, async (request, response, next) => {
      try {
        const organizationId = organizationIdSchema.safeParse(request.params.organizationId);
        const userId = z.uuid().safeParse(request.params.userId);
        const body = reactivateAccessBodySchema.safeParse(request.body);
        if (!organizationId.success || !userId.success || !body.success || !emptyQuerySchema.safeParse(request.query).success) {
          throw new HttpError(400, "bad_request", "The request is invalid.");
        }
        const auth = requireAuthContext(request);
        await requireInternalAdmin(request);
        if (!dependencies.managementAdmin.setPurchasingUserActive) {
          throw new HttpError(503, "service_unavailable", "Purchasing users are unavailable.");
        }
        await dependencies.managementAdmin.setPurchasingUserActive({
          actorUserId: auth.userId,
          organizationId: organizationId.data,
          userId: userId.data,
          active: true,
        });
        response.setHeader("Cache-Control", "private, no-store");
        response.status(204).end();
      } catch (error) {
        if (error instanceof HttpError) next(error);
        else if (error instanceof AdminAccessError) next(new HttpError(403, "forbidden", "Access is denied."));
        else next(new HttpError(503, "service_unavailable", "Purchasing users are unavailable."));
      }
    },
  );
  app.delete(
    "/api/v1/internal-admin/organizations/:organizationId/purchasing-users/:userId",
    protectedRateLimit, authenticate, async (request, response, next) => {
      try {
        const organizationId = organizationIdSchema.safeParse(request.params.organizationId);
        const userId = z.uuid().safeParse(request.params.userId);
        if (!organizationId.success || !userId.success || !emptyQuerySchema.safeParse(request.query).success) {
          throw new HttpError(400, "bad_request", "The request is invalid.");
        }
        const auth = requireAuthContext(request);
        await requireInternalAdmin(request);
        if (!dependencies.managementAdmin.setPurchasingUserActive) {
          throw new HttpError(503, "service_unavailable", "Purchasing users are unavailable.");
        }
        await dependencies.managementAdmin.setPurchasingUserActive({
          actorUserId: auth.userId,
          organizationId: organizationId.data,
          userId: userId.data,
          active: false,
        });
        response.setHeader("Cache-Control", "private, no-store");
        response.status(204).end();
      } catch (error) {
        if (error instanceof HttpError) next(error);
        else if (error instanceof AdminAccessError) next(new HttpError(403, "forbidden", "Access is denied."));
        else next(new HttpError(503, "service_unavailable", "Purchasing users are unavailable."));
      }
    },
  );
  app.get("/api/v1/purchasing/organizations/:organizationId/purchase-requests", protectedRateLimit, authenticate,
    async (request, response, next) => {
      try {
        const organizationId = organizationIdSchema.safeParse(request.params.organizationId);
        const query = purchasingPurchaseRequestQuerySchema.safeParse(request.query);
        if (!organizationId.success || !query.success) throw new HttpError(400, "bad_request", "The request is invalid.");
        const auth = requireAuthContext(request);
        const context = await loadActiveUser(request);
        const hasPurchasingAccess = (context.purchasing_organizations ?? []).some((organization) => organization.id === organizationId.data);
        if (context.must_change_password || !hasPurchasingAccess || !dependencies.operationalAdmin?.listPurchasingPurchaseRequests) throw new HttpError(403, "forbidden", "Access is denied.");
        const result = purchaseRequestListResponseSchema.parse(await dependencies.operationalAdmin.listPurchasingPurchaseRequests({
          actorUserId: auth.userId,
          organizationId: organizationId.data,
          status: query.data.status ?? null,
        }));
        response.setHeader("Cache-Control", "private, no-store");
        response.status(200).json(result);
      } catch (error) {
        next(error instanceof HttpError ? error : operationalPurchaseRequestError(error));
      }
    });

  app.get("/api/v1/purchasing/push/public-key", protectedRateLimit, authenticate,
    async (request, response, next) => {
      try {
        if (!emptyQuerySchema.safeParse(request.query).success) throw new HttpError(400, "bad_request", "The request is invalid.");
        const context = await loadActiveUser(request);
        if (context.must_change_password || !(context.purchasing_organizations ?? []).length) throw new HttpError(403, "forbidden", "Access is denied.");
        const publicKey = dependencies.maintenancePush?.getPublicKey() ?? null;
        response.setHeader("Cache-Control", "private, no-store");
        response.status(200).json({ enabled: publicKey !== null, public_key: publicKey });
      } catch (error) {
        next(error instanceof HttpError ? error : browserPushError(error));
      }
    });

  app.post("/api/v1/purchasing/push/subscriptions", protectedRateLimit, authenticate,
    async (request, response, next) => {
      try {
        const body = pushSubscriptionBodySchema.safeParse(request.body);
        if (!body.success || !emptyQuerySchema.safeParse(request.query).success) throw new HttpError(400, "bad_request", "The request is invalid.");
        if (!dependencies.maintenancePush?.registerPurchasingSubscription) throw new HttpError(503, "service_unavailable", "Notifications are temporarily unavailable.");
        const auth = requireAuthContext(request);
        const context = await loadActiveUser(request);
        if (context.must_change_password || !(context.purchasing_organizations ?? []).length) throw new HttpError(403, "forbidden", "Access is denied.");
        const result = pushSubscriptionResponseSchema.parse(await dependencies.maintenancePush.registerPurchasingSubscription({
          actorUserId: auth.userId,
          endpoint: body.data.endpoint,
          p256dh: body.data.keys.p256dh,
          auth: body.data.keys.auth,
          userAgent: request.header("User-Agent") ?? null,
        }));
        response.setHeader("Cache-Control", "private, no-store");
        response.status(200).json(result);
      } catch (error) {
        next(error instanceof HttpError ? error : browserPushError(error));
      }
    });

  app.delete("/api/v1/purchasing/push/subscriptions", protectedRateLimit, authenticate,
    async (request, response, next) => {
      try {
        const body = pushSubscriptionDeleteBodySchema.safeParse(request.body);
        if (!body.success || !emptyQuerySchema.safeParse(request.query).success) throw new HttpError(400, "bad_request", "The request is invalid.");
        if (!dependencies.maintenancePush) throw new HttpError(503, "service_unavailable", "Notifications are temporarily unavailable.");
        const auth = requireAuthContext(request);
        const context = await loadActiveUser(request);
        if (context.must_change_password || !(context.purchasing_organizations ?? []).length) throw new HttpError(403, "forbidden", "Access is denied.");
        const result = pushSubscriptionResponseSchema.parse(await dependencies.maintenancePush.disableSubscription({
          actorUserId: auth.userId,
          endpoint: body.data.endpoint,
        }));
        response.setHeader("Cache-Control", "private, no-store");
        response.status(200).json(result);
      } catch (error) {
        next(error instanceof HttpError ? error : browserPushError(error));
      }
    });

  app.patch("/api/v1/purchasing/organizations/:organizationId/purchase-requests/:requestId/status", protectedRateLimit, authenticate,
    async (request, response, next) => {
      try {
        const organizationId = organizationIdSchema.safeParse(request.params.organizationId);
        const requestId = z.uuid().safeParse(request.params.requestId);
        const body = purchaseRequestStatusBodySchema.safeParse(request.body);
        if (!organizationId.success || !requestId.success || !body.success || !emptyQuerySchema.safeParse(request.query).success) throw new HttpError(400, "bad_request", "The request is invalid.");
        const auth = requireAuthContext(request);
        const context = await loadActiveUser(request);
        const hasPurchasingAccess = (context.purchasing_organizations ?? []).some((organization) => organization.id === organizationId.data);
        if (context.must_change_password || !hasPurchasingAccess || !dependencies.operationalAdmin?.setPurchasingPurchaseRequestStatus) throw new HttpError(403, "forbidden", "Access is denied.");
        const result = purchaseRequestMutationResponseSchema.parse(await dependencies.operationalAdmin.setPurchasingPurchaseRequestStatus({
          actorUserId: auth.userId,
          organizationId: organizationId.data,
          requestId: requestId.data,
          status: body.data.status,
          purchaseDetails: body.data.items ? purchaseRequestDetailsForOperation(body.data.items) : null,
        }));
        response.setHeader("Cache-Control", "private, no-store");
        response.status(200).json(result);
      } catch (error) {
        next(error instanceof HttpError ? error : operationalPurchaseRequestError(error));
      }
    });
  app.post("/api/v1/purchasing/organizations/:organizationId/purchase-requests/:requestId/cancel", protectedRateLimit, authenticate,
    async (request, response, next) => {
      try {
        const organizationId = organizationIdSchema.safeParse(request.params.organizationId);
        const requestId = z.uuid().safeParse(request.params.requestId);
        const body = purchaseRequestCancelBodySchema.safeParse(request.body);
        if (!organizationId.success || !requestId.success || !body.success || !emptyQuerySchema.safeParse(request.query).success) throw new HttpError(400, "bad_request", "The request is invalid.");
        const auth = requireAuthContext(request);
        const context = await loadActiveUser(request);
        const hasPurchasingAccess = (context.purchasing_organizations ?? []).some((organization) => organization.id === organizationId.data);
        if (context.must_change_password || !hasPurchasingAccess || !dependencies.operationalAdmin?.cancelPurchasingPurchaseRequest) throw new HttpError(403, "forbidden", "Access is denied.");
        const result = purchaseRequestMutationResponseSchema.parse(await dependencies.operationalAdmin.cancelPurchasingPurchaseRequest({
          actorUserId: auth.userId,
          organizationId: organizationId.data,
          requestId: requestId.data,
        }));
        response.setHeader("Cache-Control", "private, no-store");
        response.status(200).json(result);
      } catch (error) {
        next(error instanceof HttpError ? error : operationalPurchaseRequestError(error));
      }
    });
  app.patch("/api/v1/purchasing/organizations/:organizationId/purchase-requests/:requestId/items", protectedRateLimit, authenticate,
    async (request, response, next) => {
      try {
        const organizationId = organizationIdSchema.safeParse(request.params.organizationId);
        const requestId = z.uuid().safeParse(request.params.requestId);
        const body = purchaseRequestDetailSaveBodySchema.safeParse(request.body);
        if (!organizationId.success || !requestId.success || !body.success || !emptyQuerySchema.safeParse(request.query).success) throw new HttpError(400, "bad_request", "The request is invalid.");
        const auth = requireAuthContext(request);
        const context = await loadActiveUser(request);
        const hasPurchasingAccess = (context.purchasing_organizations ?? []).some((organization) => organization.id === organizationId.data);
        if (context.must_change_password || !hasPurchasingAccess || !dependencies.operationalAdmin?.savePurchasingPurchaseRequestDetails) throw new HttpError(403, "forbidden", "Access is denied.");
        const result = purchaseRequestMutationResponseSchema.parse(await dependencies.operationalAdmin.savePurchasingPurchaseRequestDetails({
          actorUserId: auth.userId,
          organizationId: organizationId.data,
          requestId: requestId.data,
          purchaseDetails: purchaseRequestDetailsForOperation(body.data.items),
        }));
        response.setHeader("Cache-Control", "private, no-store");
        response.status(200).json(result);
      } catch (error) {
        next(error instanceof HttpError ? error : operationalPurchaseRequestError(error));
      }
    });
  app.get("/api/v1/purchasing/organizations/:organizationId/purchase-logs", protectedRateLimit, authenticate,
    async (request, response, next) => {
      try {
        const organizationId = organizationIdSchema.safeParse(request.params.organizationId);
        const query = purchasingPurchaseLogQuerySchema.safeParse(request.query);
        if (!organizationId.success || !query.success) throw new HttpError(400, "bad_request", "The request is invalid.");
        const auth = requireAuthContext(request);
        const context = await loadActiveUser(request);
        const hasPurchasingAccess = (context.purchasing_organizations ?? []).some((organization) => organization.id === organizationId.data);
        if (context.must_change_password || !hasPurchasingAccess || !dependencies.operationalAdmin?.listPurchasingPurchaseLogs) throw new HttpError(403, "forbidden", "Access is denied.");
        const result = purchasingPurchaseLogListResponseSchema.parse(await dependencies.operationalAdmin.listPurchasingPurchaseLogs({
          actorUserId: auth.userId,
          organizationId: organizationId.data,
          branchId: query.data.branch_id,
          paymentStatus: query.data.payment_status,
          dateFrom: query.data.date_from,
          dateTo: query.data.date_to,
          search: query.data.search,
        }));
        response.setHeader("Cache-Control", "private, no-store");
        response.status(200).json(result);
      } catch (error) {
        next(error instanceof HttpError ? error : error instanceof OperationalAccessError ? new HttpError(403, "forbidden", "Access is denied.") : new HttpError(503, "service_unavailable", "Purchase Logs are temporarily unavailable."));
      }
    });
  app.get("/api/v1/purchasing/organizations/:organizationId/purchase-logs/:purchaseLogId/receipt/read-url", protectedRateLimit, authenticate,
    async (request, response, next) => {
      try {
        const organizationId = organizationIdSchema.safeParse(request.params.organizationId);
        const purchaseLogId = z.uuid().safeParse(request.params.purchaseLogId);
        if (!organizationId.success || !purchaseLogId.success || !emptyQuerySchema.safeParse(request.query).success) throw new HttpError(400, "bad_request", "The request is invalid.");
        const auth = requireAuthContext(request);
        const context = await loadActiveUser(request);
        const hasPurchasingAccess = (context.purchasing_organizations ?? []).some((organization) => organization.id === organizationId.data);
        if (context.must_change_password || !hasPurchasingAccess || !dependencies.operationalAdmin?.createPurchasingPurchaseLogReceiptReadUrl) throw new HttpError(403, "forbidden", "Access is denied.");
        const result = receiptReadUrlResponseSchema.parse(await dependencies.operationalAdmin.createPurchasingPurchaseLogReceiptReadUrl({ actorUserId: auth.userId, organizationId: organizationId.data, purchaseLogId: purchaseLogId.data }));
        response.setHeader("Cache-Control", "private, no-store");
        response.setHeader("X-Content-Type-Options", "nosniff");
        response.status(200).json(result);
      } catch (error) {
        next(error instanceof HttpError ? error : operationalPurchasingAttachmentError(error));
      }
    });
  app.get("/api/v1/purchasing/organizations/:organizationId/purchase-requests/:requestId/items/:itemId/product-photo/read-url", protectedRateLimit, authenticate,
    async (request, response, next) => {
      try {
        const organizationId = organizationIdSchema.safeParse(request.params.organizationId);
        const requestId = z.uuid().safeParse(request.params.requestId);
        const itemId = z.uuid().safeParse(request.params.itemId);
        if (!organizationId.success || !requestId.success || !itemId.success || !emptyQuerySchema.safeParse(request.query).success) throw new HttpError(400, "bad_request", "The request is invalid.");
        const auth = requireAuthContext(request);
        const context = await loadActiveUser(request);
        const hasPurchasingAccess = (context.purchasing_organizations ?? []).some((organization) => organization.id === organizationId.data);
        if (context.must_change_password || !hasPurchasingAccess || !dependencies.operationalAdmin?.createPurchasingPurchaseRequestProductPhotoReadUrl) throw new HttpError(403, "forbidden", "Access is denied.");
        const result = receiptReadUrlResponseSchema.parse(await dependencies.operationalAdmin.createPurchasingPurchaseRequestProductPhotoReadUrl({ actorUserId: auth.userId, organizationId: organizationId.data, requestId: requestId.data, itemId: itemId.data }));
        response.setHeader("Cache-Control", "private, no-store");
        response.setHeader("X-Content-Type-Options", "nosniff");
        response.status(200).json(result);
      } catch (error) {
        next(error instanceof HttpError ? error : operationalPurchasingAttachmentError(error));
      }
    });
  app.get("/api/v1/purchasing/organizations/:organizationId/purchase-requests/:requestId/items/:itemId/attachments/:attachmentId/read-url", protectedRateLimit, authenticate,
    async (request, response, next) => {
      try {
        const organizationId = organizationIdSchema.safeParse(request.params.organizationId);
        const requestId = z.uuid().safeParse(request.params.requestId);
        const itemId = z.uuid().safeParse(request.params.itemId);
        const attachmentId = z.uuid().safeParse(request.params.attachmentId);
        if (!organizationId.success || !requestId.success || !itemId.success || !attachmentId.success || !emptyQuerySchema.safeParse(request.query).success) throw new HttpError(400, "bad_request", "The request is invalid.");
        const auth = requireAuthContext(request);
        const context = await loadActiveUser(request);
        const hasPurchasingAccess = (context.purchasing_organizations ?? []).some((organization) => organization.id === organizationId.data);
        if (context.must_change_password || !hasPurchasingAccess || !dependencies.operationalAdmin?.createPurchasingPurchaseRequestAttachmentReadUrl) throw new HttpError(403, "forbidden", "Access is denied.");
        const result = receiptReadUrlResponseSchema.parse(await dependencies.operationalAdmin.createPurchasingPurchaseRequestAttachmentReadUrl({ actorUserId: auth.userId, organizationId: organizationId.data, requestId: requestId.data, itemId: itemId.data, attachmentId: attachmentId.data }));
        response.setHeader("Cache-Control", "private, no-store");
        response.setHeader("X-Content-Type-Options", "nosniff");
        response.status(200).json(result);
      } catch (error) {
        next(error instanceof HttpError ? error : operationalPurchasingAttachmentError(error));
      }
    });
  app.get(
    "/api/v1/internal-admin/organizations/:organizationId/branches",
    protectedRateLimit, authenticate, async (request, response, next) => {
      try {
        const organizationId = organizationIdSchema.safeParse(request.params.organizationId);
        if (!organizationId.success || !emptyQuerySchema.safeParse(request.query).success) {
          throw new HttpError(400, "bad_request", "The request is invalid.");
        }
        const auth = requireAuthContext(request);
        await requireInternalAdmin(request);
        if (!dependencies.managementAdmin.listBranchesForInternalAdmin) {
          throw new HttpError(503, "service_unavailable", "Branches are unavailable.");
        }
        const rows = await dependencies.managementAdmin.listBranchesForInternalAdmin(auth.userId, organizationId.data);
        const dayOffReady = config.branchDayOffEnabled === true
          && Boolean(dependencies.managementAdmin.isBranchDayOffDatabaseReady)
          && Boolean(dependencies.managementAdmin.getBranchDayOffConfigForInternalAdmin)
          && await dependencies.managementAdmin.isBranchDayOffDatabaseReady!().catch(() => false);
        const dayOffByBranchId = new Map<string, unknown>();
        if (dayOffReady) {
          const concurrency = 6;
          for (let index = 0; index < rows.length; index += concurrency) {
            const batch = rows.slice(index, index + concurrency);
            await Promise.all(batch.map(async (branch) => {
              const dayOff = await dependencies.managementAdmin.getBranchDayOffConfigForInternalAdmin!({
                actorUserId: auth.userId,
                organizationId: organizationId.data,
                branchId: branch.id,
              }).catch(() => null);
              dayOffByBranchId.set(branch.id, dayOff);
            }));
          }
        }
        const branches = await Promise.all(rows.map(async (branch) => ({
          id: branch.id,
          name: branch.name,
          name_ar: branch.name_ar ?? null,
          code: branch.code,
          city: branch.city ?? null,
          area: branch.area ?? null,
          address: branch.address ?? null,
          timezone: branch.timezone,
          country_code: branch.country_code,
          active: branch.active,
          logo_configured: Boolean(branch.logo_path),
          logo_url: dependencies.brandingService
            ? await dependencies.brandingService.signLogoPath(branch.logo_path ?? null).catch(() => null)
            : null,
          day_off: dayOffReady ? (dayOffByBranchId.get(branch.id) ?? null) : null,
        })));
        response.setHeader("Cache-Control", "private, no-store");
        response.status(200).json({ branches });
      } catch (error) {
        if (error instanceof HttpError) next(error);
        else if (error instanceof AdminAccessError) next(new HttpError(403, "forbidden", "Access is denied."));
        else next(new HttpError(503, "service_unavailable", "Branches are unavailable."));
      }
    },
  );
  app.post(
    "/api/v1/internal-admin/organizations/:organizationId/branches/:branchId/logo",
    protectedRateLimit, authenticate, brandingLengthGuard, brandingRawBody, async (request, response, next) => {
      try {
        const organizationId = organizationIdSchema.safeParse(request.params.organizationId);
        const branchId = branchIdSchema.safeParse(request.params.branchId);
        if (!organizationId.success || !branchId.success || !emptyQuerySchema.safeParse(request.query).success) {
          throw new HttpError(400, "bad_request", "The request is invalid.");
        }
        const auth = requireAuthContext(request);
        await requireInternalAdmin(request);
        if (!dependencies.brandingService) {
          throw new HttpError(503, "service_unavailable", "Branding storage is temporarily unavailable.");
        }
        const declaredMime = String(request.get("content-type") ?? "").split(";")[0]?.trim().toLowerCase() ?? "";
        if (!Buffer.isBuffer(request.body) || request.body.length !== Number(request.header("content-length"))) {
          throw new HttpError(400, "bad_request", "The branding image is invalid.");
        }
        const branding = await dependencies.brandingService.uploadBranchLogo({
          actorUserId: auth.userId,
          organizationId: organizationId.data,
          branchId: branchId.data,
          bytes: request.body,
          declaredMime,
          requestId: request.id,
        });
        response.setHeader("Cache-Control", "private, no-store");
        response.setHeader("X-Content-Type-Options", "nosniff");
        response.status(200).json({ branding });
      } catch (error) {
        next(error instanceof HttpError ? error : brandingError(error));
      }
    },
  );
  app.patch(
    "/api/v1/internal-admin/organizations/:organizationId/branches/:branchId",
    protectedRateLimit, authenticate, async (request, response, next) => {
      try {
        const organizationId = organizationIdSchema.safeParse(request.params.organizationId);
        const branchId = branchIdSchema.safeParse(request.params.branchId);
        const body = updateBranchBodySchema.safeParse(request.body);
        if (!organizationId.success || !branchId.success || !body.success || !emptyQuerySchema.safeParse(request.query).success) {
          throw new HttpError(400, "bad_request", "The request is invalid.");
        }
        const auth = requireAuthContext(request);
        await requireInternalAdmin(request);
        if (!dependencies.managementAdmin.updateBranchForInternalAdmin) {
          throw new HttpError(503, "service_unavailable", "Unable to update branch right now.");
        }
        const branch = await dependencies.managementAdmin.updateBranchForInternalAdmin({
          actorUserId: auth.userId,
          organizationId: organizationId.data,
          branchId: branchId.data,
          name: body.data.name,
          nameAr: body.data.name_ar,
          code: body.data.code,
          city: body.data.city,
          area: body.data.area,
          address: body.data.address,
          timezone: body.data.timezone,
          countryCode: body.data.country_code,
        });
        response.setHeader("Cache-Control", "private, no-store");
        response.status(200).json({ branch: { ...branch, name_ar: branch.name_ar ?? null } });
      } catch (error) {
        if (error instanceof HttpError) next(error);
        else if (error instanceof AdminConflictError) next(new HttpError(409, "conflict", "Branch already exists."));
        else if (error instanceof AdminInputError) next(new HttpError(422, "unprocessable_entity", "Enter valid branch details."));
        else if (error instanceof AdminNotFoundError) next(new HttpError(404, "not_found", "Organization is unavailable."));
        else if (error instanceof AdminAccessError) next(new HttpError(403, "forbidden", "Access is denied."));
        else next(new HttpError(503, "service_unavailable", "Unable to update branch right now."));
      }
    },
  );
  app.post(
    "/api/v1/internal-admin/organizations/:organizationId/branches/:branchId/deactivate",
    protectedRateLimit, authenticate, async (request, response, next) => {
      try {
        const organizationId = organizationIdSchema.safeParse(request.params.organizationId);
        const branchId = branchIdSchema.safeParse(request.params.branchId);
        const body = internalAdminLifecycleBodySchema.safeParse(request.body);
        if (!organizationId.success || !branchId.success || !body.success || !emptyQuerySchema.safeParse(request.query).success) {
          throw new HttpError(400, "bad_request", "The request is invalid.");
        }
        const auth = requireAuthContext(request);
        await requireInternalAdmin(request);
        if (!dependencies.managementAdmin.deactivateBranchForInternalAdmin) {
          throw new HttpError(503, "service_unavailable", "Unable to update branch right now.");
        }
        const branch = await dependencies.managementAdmin.deactivateBranchForInternalAdmin({
          actorUserId: auth.userId,
          organizationId: organizationId.data,
          branchId: branchId.data,
        });
        response.setHeader("Cache-Control", "private, no-store");
        response.status(200).json({ branch: { ...branch, name_ar: branch.name_ar ?? null } });
      } catch (error) {
        if (error instanceof HttpError) next(error);
        else if (error instanceof AdminNotFoundError) next(new HttpError(404, "not_found", "Organization is unavailable."));
        else if (error instanceof AdminAccessError) next(new HttpError(403, "forbidden", "Access is denied."));
        else next(new HttpError(503, "service_unavailable", "Unable to update branch right now."));
      }
    },
  );
  app.post(
    "/api/v1/internal-admin/organizations/:organizationId/branches/:branchId/reactivate",
    protectedRateLimit, authenticate, async (request, response, next) => {
      try {
        const organizationId = organizationIdSchema.safeParse(request.params.organizationId);
        const branchId = branchIdSchema.safeParse(request.params.branchId);
        const body = internalAdminLifecycleBodySchema.safeParse(request.body);
        if (!organizationId.success || !branchId.success || !body.success || !emptyQuerySchema.safeParse(request.query).success) {
          throw new HttpError(400, "bad_request", "The request is invalid.");
        }
        const auth = requireAuthContext(request);
        await requireInternalAdmin(request);
        if (!dependencies.managementAdmin.reactivateBranchForInternalAdmin) {
          throw new HttpError(503, "service_unavailable", "Unable to update branch right now.");
        }
        const branch = await dependencies.managementAdmin.reactivateBranchForInternalAdmin({
          actorUserId: auth.userId,
          organizationId: organizationId.data,
          branchId: branchId.data,
        });
        response.setHeader("Cache-Control", "private, no-store");
        response.status(200).json({ branch: { ...branch, name_ar: branch.name_ar ?? null } });
      } catch (error) {
        if (error instanceof HttpError) next(error);
        else if (error instanceof AdminNotFoundError) next(new HttpError(404, "not_found", "Organization is unavailable."));
        else if (error instanceof AdminAccessError) next(new HttpError(403, "forbidden", "Access is denied."));
        else next(new HttpError(503, "service_unavailable", "Unable to update branch right now."));
      }
    },
  );
  app.post(
    "/api/v1/internal-admin/organizations/:organizationId/branches",
    protectedRateLimit, authenticate, async (request, response, next) => {
      try {
        const organizationId = organizationIdSchema.safeParse(request.params.organizationId);
        const body = createBranchBodySchema.safeParse(request.body);
        if (!organizationId.success || !body.success || !emptyQuerySchema.safeParse(request.query).success) {
          throw new HttpError(400, "bad_request", "The request is invalid.");
        }
        const auth = requireAuthContext(request);
        await requireInternalAdmin(request);
        if (!dependencies.managementAdmin.createBranchForInternalAdmin) {
          throw new HttpError(503, "service_unavailable", "Branches are unavailable.");
        }
        const branch = await dependencies.managementAdmin.createBranchForInternalAdmin({
          actorUserId: auth.userId,
          organizationId: organizationId.data,
          name: body.data.name,
          nameAr: body.data.name_ar,
          code: body.data.code,
          city: body.data.city,
          area: body.data.area,
          address: body.data.address,
          timezone: body.data.timezone,
          countryCode: body.data.country_code,
          active: body.data.active,
        });
        response.setHeader("Cache-Control", "private, no-store");
        response.status(201).json({ branch: { ...branch, name_ar: branch.name_ar ?? null } });
      } catch (error) {
        if (error instanceof HttpError) next(error);
        else if (error instanceof AdminConflictError) next(new HttpError(409, "conflict", "Branch already exists."));
        else if (error instanceof AdminInputError) next(new HttpError(422, "unprocessable_entity", "Enter valid branch details."));
        else if (error instanceof AdminNotFoundError) next(new HttpError(404, "not_found", "Organization is unavailable."));
        else if (error instanceof AdminAccessError) next(new HttpError(403, "forbidden", "Access is denied."));
        else next(new HttpError(503, "service_unavailable", "Unable to create branch right now."));
      }
    },
  );
  app.get(
    "/api/v1/internal-admin/organizations/:organizationId/branches/:branchId/day-off",
    protectedRateLimit, authenticate, async (request, response, next) => {
      try {
        const organizationId = organizationIdSchema.safeParse(request.params.organizationId);
        const branchId = branchIdSchema.safeParse(request.params.branchId);
        if (!organizationId.success || !branchId.success || !emptyQuerySchema.safeParse(request.query).success) {
          throw new HttpError(400, "bad_request", "The request is invalid.");
        }
        const auth = requireAuthContext(request);
        await requireInternalAdmin(request);
        const dayOffReady = config.branchDayOffEnabled === true
          && Boolean(dependencies.managementAdmin.isBranchDayOffDatabaseReady)
          && await dependencies.managementAdmin.isBranchDayOffDatabaseReady!().catch(() => false);
        if (!dayOffReady) {
          response.setHeader("Cache-Control", "private, no-store");
          response.status(200).json({ enabled: false, day_off: null });
          return;
        }
        if (!dependencies.managementAdmin.getBranchDayOffConfigForInternalAdmin) {
          throw new HttpError(503, "service_unavailable", "Branch day off configuration is unavailable.");
        }
        const dayOff = await dependencies.managementAdmin.getBranchDayOffConfigForInternalAdmin({
          actorUserId: auth.userId,
          organizationId: organizationId.data,
          branchId: branchId.data,
        });
        response.setHeader("Cache-Control", "private, no-store");
        response.status(200).json({ enabled: true, day_off: dayOff });
      } catch (error) {
        if (error instanceof HttpError) next(error);
        else if (error instanceof AdminInputError) next(new HttpError(422, "unprocessable_entity", "Enter valid branch day off details."));
        else if (error instanceof AdminNotFoundError) next(new HttpError(404, "not_found", "Branch is unavailable."));
        else if (error instanceof AdminAccessError) next(new HttpError(403, "forbidden", "Access is denied."));
        else next(new HttpError(503, "service_unavailable", "Branch day off configuration is unavailable."));
      }
    },
  );
  app.put(
    "/api/v1/internal-admin/organizations/:organizationId/branches/:branchId/day-off/weekly-schedule",
    protectedRateLimit, authenticate, async (request, response, next) => {
      try {
        const organizationId = organizationIdSchema.safeParse(request.params.organizationId);
        const branchId = branchIdSchema.safeParse(request.params.branchId);
        const body = setBranchWeeklyDayOffBodySchema.safeParse(request.body);
        if (!organizationId.success || !branchId.success || !body.success || !emptyQuerySchema.safeParse(request.query).success) {
          throw new HttpError(400, "bad_request", "The request is invalid.");
        }
        const auth = requireAuthContext(request);
        await requireInternalAdmin(request);
        const dayOffReady = config.branchDayOffEnabled === true
          && Boolean(dependencies.managementAdmin.isBranchDayOffDatabaseReady)
          && await dependencies.managementAdmin.isBranchDayOffDatabaseReady!().catch(() => false);
        if (!dayOffReady) {
          throw new HttpError(503, "service_unavailable", "Branch day off configuration is disabled.");
        }
        if (!dependencies.managementAdmin.setBranchWeeklyDayOffForInternalAdmin) {
          throw new HttpError(503, "service_unavailable", "Unable to update weekly day off right now.");
        }
        const schedule = await dependencies.managementAdmin.setBranchWeeklyDayOffForInternalAdmin({
          actorUserId: auth.userId,
          organizationId: organizationId.data,
          branchId: branchId.data,
          daysOfWeek: body.data.days_of_week,
          effectiveFromBusinessDate: body.data.effective_from_business_date ?? null,
          reason: body.data.reason ?? null,
        });
        response.setHeader("Cache-Control", "private, no-store");
        response.status(200).json({ schedule });
      } catch (error) {
        if (error instanceof HttpError) next(error);
        else if (error instanceof AdminConflictError) next(new HttpError(409, "conflict", "Weekly day off schedule conflicts with an existing schedule."));
        else if (error instanceof AdminInputError) next(new HttpError(422, "unprocessable_entity", "Enter a valid weekly day off schedule and effective date."));
        else if (error instanceof AdminNotFoundError) next(new HttpError(404, "not_found", "Branch is unavailable."));
        else if (error instanceof AdminAccessError) next(new HttpError(403, "forbidden", "Access is denied."));
        else next(new HttpError(503, "service_unavailable", "Unable to update weekly day off right now."));
      }
    },
  );
  app.post(
    "/api/v1/internal-admin/organizations/:organizationId/branches/:branchId/day-off/closures",
    protectedRateLimit, authenticate, async (request, response, next) => {
      try {
        const organizationId = organizationIdSchema.safeParse(request.params.organizationId);
        const branchId = branchIdSchema.safeParse(request.params.branchId);
        const body = createBranchClosureBodySchema.safeParse(request.body);
        if (!organizationId.success || !branchId.success || !body.success || !emptyQuerySchema.safeParse(request.query).success) {
          throw new HttpError(400, "bad_request", "The request is invalid.");
        }
        const auth = requireAuthContext(request);
        await requireInternalAdmin(request);
        const dayOffReady = config.branchDayOffEnabled === true
          && Boolean(dependencies.managementAdmin.isBranchDayOffDatabaseReady)
          && await dependencies.managementAdmin.isBranchDayOffDatabaseReady!().catch(() => false);
        if (!dayOffReady) {
          throw new HttpError(503, "service_unavailable", "Branch day off configuration is disabled.");
        }
        if (!dependencies.managementAdmin.createBranchClosureForInternalAdmin) {
          throw new HttpError(503, "service_unavailable", "Unable to create branch closure right now.");
        }
        const closure = await dependencies.managementAdmin.createBranchClosureForInternalAdmin({
          actorUserId: auth.userId,
          organizationId: organizationId.data,
          branchId: branchId.data,
          startBusinessDate: body.data.start_business_date,
          endBusinessDate: body.data.end_business_date,
          reason: body.data.reason ?? null,
        });
        response.setHeader("Cache-Control", "private, no-store");
        response.status(201).json({ closure });
      } catch (error) {
        if (error instanceof HttpError) next(error);
        else if (error instanceof AdminConflictError) next(new HttpError(409, "conflict", "An active closure already overlaps these dates."));
        else if (error instanceof AdminInputError) next(new HttpError(422, "unprocessable_entity", "Enter a valid closure date range and reason."));
        else if (error instanceof AdminNotFoundError) next(new HttpError(404, "not_found", "Branch is unavailable."));
        else if (error instanceof AdminAccessError) next(new HttpError(403, "forbidden", "Access is denied."));
        else next(new HttpError(503, "service_unavailable", "Unable to create branch closure right now."));
      }
    },
  );
  app.post(
    "/api/v1/internal-admin/organizations/:organizationId/branches/:branchId/day-off/closures/:closureId/reopen",
    protectedRateLimit, authenticate, async (request, response, next) => {
      try {
        const organizationId = organizationIdSchema.safeParse(request.params.organizationId);
        const branchId = branchIdSchema.safeParse(request.params.branchId);
        const closureId = z.uuid().safeParse(request.params.closureId);
        const body = reopenBranchClosureBodySchema.safeParse(request.body ?? {});
        if (!organizationId.success || !branchId.success || !closureId.success || !body.success || !emptyQuerySchema.safeParse(request.query).success) {
          throw new HttpError(400, "bad_request", "The request is invalid.");
        }
        const auth = requireAuthContext(request);
        await requireInternalAdmin(request);
        const dayOffReady = config.branchDayOffEnabled === true
          && Boolean(dependencies.managementAdmin.isBranchDayOffDatabaseReady)
          && await dependencies.managementAdmin.isBranchDayOffDatabaseReady!().catch(() => false);
        if (!dayOffReady) {
          throw new HttpError(503, "service_unavailable", "Branch day off configuration is disabled.");
        }
        if (!dependencies.managementAdmin.reopenBranchClosureForInternalAdmin) {
          throw new HttpError(503, "service_unavailable", "Unable to reopen branch closure right now.");
        }
        const closure = await dependencies.managementAdmin.reopenBranchClosureForInternalAdmin({
          actorUserId: auth.userId,
          organizationId: organizationId.data,
          branchId: branchId.data,
          closureId: closureId.data,
          reopenFromBusinessDate: body.data.reopen_from_business_date ?? null,
        });
        response.setHeader("Cache-Control", "private, no-store");
        response.status(200).json({ closure });
      } catch (error) {
        if (error instanceof HttpError) next(error);
        else if (error instanceof AdminConflictError) next(new HttpError(409, "conflict", "Closure conflicts with another active closure."));
        else if (error instanceof AdminInputError) next(new HttpError(422, "unprocessable_entity", "Enter a valid reopen business date."));
        else if (error instanceof AdminNotFoundError) next(new HttpError(404, "not_found", "Branch closure is unavailable."));
        else if (error instanceof AdminAccessError) next(new HttpError(403, "forbidden", "Access is denied."));
        else next(new HttpError(503, "service_unavailable", "Unable to reopen branch closure right now."));
      }
    },
  );
  const canonicalColdSlotTimeSchema = z.string().regex(/^(?:[01][0-9]|2[0-3]):[0-5][0-9]$/);
  const setBranchCustomColdStorageScheduleBodySchema = z.object({
    slot_times: z.array(canonicalColdSlotTimeSchema).min(1).max(48),
    effective_from_business_date: dateOnlySchema,
    schedule_name: z.string().trim().min(1).max(120).nullable().optional(),
  }).strict().superRefine((value, context) => {
    if (new Set(value.slot_times).size !== value.slot_times.length) {
      context.addIssue({
        code: "custom",
        path: ["slot_times"],
        message: "Duplicate check times are not allowed.",
      });
    }
  });
  app.get(
    "/api/v1/internal-admin/organizations/:organizationId/branches/:branchId/cold-storage-schedule",
    protectedRateLimit, authenticate, async (request, response, next) => {
      try {
        const organizationId = organizationIdSchema.safeParse(request.params.organizationId);
        const branchId = branchIdSchema.safeParse(request.params.branchId);
        if (!organizationId.success || !branchId.success || !emptyQuerySchema.safeParse(request.query).success) {
          throw new HttpError(400, "bad_request", "The request is invalid.");
        }
        const auth = requireAuthContext(request);
        await requireInternalAdmin(request);
        const customColdStorageReady = config.customColdStorageScheduleEnabled === true
          && Boolean(dependencies.managementAdmin.isCustomColdStorageScheduleDatabaseReady)
          && await dependencies.managementAdmin.isCustomColdStorageScheduleDatabaseReady!().catch(() => false);
        if (!customColdStorageReady) {
          response.setHeader("Cache-Control", "private, no-store");
          response.status(200).json({
            enabled: false,
            branch_id: branchId.data,
            organization_id: organizationId.data,
            timezone: null,
            business_date: null,
            next_valid_business_date: null,
            current: null,
            pending: null,
            history: [],
            available: [],
          });
          return;
        }
        if (!dependencies.managementAdmin.getBranchColdStorageScheduleForInternalAdmin) {
          throw new HttpError(503, "service_unavailable", "Cold Storage schedule configuration is unavailable.");
        }
        const schedule = await dependencies.managementAdmin.getBranchColdStorageScheduleForInternalAdmin({
          actorUserId: auth.userId,
          organizationId: organizationId.data,
          branchId: branchId.data,
        });
        response.setHeader("Cache-Control", "private, no-store");
        response.status(200).json({ enabled: true, ...schedule });
      } catch (error) {
        if (error instanceof HttpError) next(error);
        else if (error instanceof AdminInputError) next(new HttpError(422, "unprocessable_entity", "Enter valid Cold Storage schedule details."));
        else if (error instanceof AdminNotFoundError) next(new HttpError(404, "not_found", "Branch is unavailable."));
        else if (error instanceof AdminAccessError) next(new HttpError(403, "forbidden", "Access is denied."));
        else next(new HttpError(503, "service_unavailable", "Cold Storage schedule configuration is unavailable."));
      }
    },
  );
  app.put(
    "/api/v1/internal-admin/organizations/:organizationId/branches/:branchId/cold-storage-schedule",
    protectedRateLimit, authenticate, async (request, response, next) => {
      try {
        const organizationId = organizationIdSchema.safeParse(request.params.organizationId);
        const branchId = branchIdSchema.safeParse(request.params.branchId);
        const body = setBranchCustomColdStorageScheduleBodySchema.safeParse(request.body);
        if (!organizationId.success || !branchId.success || !body.success || !emptyQuerySchema.safeParse(request.query).success) {
          throw new HttpError(400, "bad_request", "The request is invalid.");
        }
        const auth = requireAuthContext(request);
        await requireInternalAdmin(request);
        const customColdStorageReady = config.customColdStorageScheduleEnabled === true
          && Boolean(dependencies.managementAdmin.isCustomColdStorageScheduleDatabaseReady)
          && await dependencies.managementAdmin.isCustomColdStorageScheduleDatabaseReady!().catch(() => false);
        if (!customColdStorageReady) {
          throw new HttpError(503, "service_unavailable", "Custom Cold Storage schedule configuration is disabled.");
        }
        if (!dependencies.managementAdmin.setBranchCustomColdStorageScheduleForInternalAdmin) {
          throw new HttpError(503, "service_unavailable", "Unable to update Cold Storage schedule right now.");
        }
        const schedule = await dependencies.managementAdmin.setBranchCustomColdStorageScheduleForInternalAdmin({
          actorUserId: auth.userId,
          organizationId: organizationId.data,
          branchId: branchId.data,
          slotTimes: body.data.slot_times,
          effectiveFromBusinessDate: body.data.effective_from_business_date,
          scheduleName: body.data.schedule_name ?? null,
        });
        response.setHeader("Cache-Control", "private, no-store");
        response.status(200).json({ enabled: true, ...schedule });
      } catch (error) {
        if (error instanceof HttpError) next(error);
        else if (error instanceof AdminConflictError) next(new HttpError(409, "conflict", "A pending future Cold Storage schedule already exists for this branch."));
        else if (error instanceof AdminInputError) next(new HttpError(422, "unprocessable_entity", "Enter valid Cold Storage check times and future business date."));
        else if (error instanceof AdminNotFoundError) next(new HttpError(404, "not_found", "Branch is unavailable."));
        else if (error instanceof AdminAccessError) next(new HttpError(403, "forbidden", "Access is denied."));
        else next(new HttpError(503, "service_unavailable", "Unable to update Cold Storage schedule right now."));
      }
    },
  );
  app.get(
    "/api/v1/internal-admin/organizations/:organizationId/branch-teams",
    protectedRateLimit, authenticate, async (request, response, next) => {
      try {
        const organizationId = organizationIdSchema.safeParse(request.params.organizationId);
        if (!organizationId.success || !emptyQuerySchema.safeParse(request.query).success) {
          throw new HttpError(400, "bad_request", "The request is invalid.");
        }
        const auth = requireAuthContext(request);
        await requireInternalAdmin(request);
        if (!dependencies.managementAdmin.listBranchTeamsForInternalAdmin) {
          throw new HttpError(503, "service_unavailable", "Branch Teams are unavailable.");
        }
        const teams = await dependencies.managementAdmin.listBranchTeamsForInternalAdmin(auth.userId, organizationId.data);
        response.setHeader("Cache-Control", "private, no-store");
        response.status(200).json({ teams });
      } catch (error) {
        if (error instanceof HttpError) next(error);
        else if (error instanceof AdminAccessError) next(new HttpError(403, "forbidden", "Access is denied."));
        else next(new HttpError(503, "service_unavailable", "Branch Teams are unavailable."));
      }
    },
  );
  app.post(
    "/api/v1/internal-admin/organizations/:organizationId/branch-teams",
    protectedRateLimit, authenticate, async (request, response, next) => {
      try {
        const organizationId = organizationIdSchema.safeParse(request.params.organizationId);
        const body = createInternalAdminBranchTeamBodySchema.safeParse(request.body);
        if (!organizationId.success || !body.success || !emptyQuerySchema.safeParse(request.query).success) {
          throw new HttpError(400, "bad_request", "The request is invalid.");
        }
        const auth = requireAuthContext(request);
        await requireInternalAdmin(request);
        if (!dependencies.managementAdmin.createBranchTeamForInternalAdmin) {
          throw new HttpError(503, "service_unavailable", "Branch Teams are unavailable.");
        }
        const primarySupervisorUserId = body.data.primary_supervisor_user_id ?? body.data.supervisor_user_id;
        if (!primarySupervisorUserId) {
          throw new HttpError(400, "bad_request", "The request is invalid.");
        }
        const team = await dependencies.managementAdmin.createBranchTeamForInternalAdmin({
          actorUserId: auth.userId,
          organizationId: organizationId.data,
          teamName: body.data.team_name ?? body.data.company_name,
          companyName: body.data.company_name,
          branchId: body.data.branch_id,
          primarySupervisorUserId,
          backupSupervisorUserId: body.data.backup_supervisor_user_id ?? null,
          initialStaff: (body.data.initial_staff ?? []).map((staff) => ({
            displayName: staff.display_name,
            companyName: staff.company_name,
            staffCode: staff.staff_code,
            countryCode: staff.country_code,
            roles: [staff.primary_role, ...(staff.secondary_role ? [staff.secondary_role] : [])],
          })),
        });
        response.setHeader("Cache-Control", "private, no-store");
        response.status(201).json({ team });
      } catch (error) {
        if (error instanceof HttpError) next(error);
        else if (error instanceof AdminDuplicateStaffCodeError) next(new HttpError(409, "duplicate_employee_code", "Employee code already exists for this organization."));
        else if (error instanceof AdminConflictError) next(new HttpError(409, "conflict", "This Branch Team already exists."));
        else if (error instanceof AdminAccessError) next(new HttpError(403, "forbidden", "Access is denied."));
        else next(new HttpError(400, "bad_request", "Unable to create Branch Team."));
      }
    },
  );
  app.post(
    "/api/v1/internal-admin/organizations/:organizationId/branch-teams/:teamId/staff",
    protectedRateLimit, authenticate, async (request, response, next) => {
      try {
        const organizationId = organizationIdSchema.safeParse(request.params.organizationId);
        const teamId = organizationIdSchema.safeParse(request.params.teamId);
        const body = createInternalAdminBranchTeamStaffBodySchema.safeParse(request.body);
        if (!organizationId.success || !teamId.success || !body.success || !emptyQuerySchema.safeParse(request.query).success) {
          throw new HttpError(400, "bad_request", "The request is invalid.");
        }
        const auth = requireAuthContext(request);
        await requireInternalAdmin(request);
        if (!dependencies.managementAdmin.createBranchTeamStaffForInternalAdmin) {
          throw new HttpError(503, "service_unavailable", "Branch Team staff is unavailable.");
        }
        const roles = [body.data.primary_role, ...(body.data.secondary_role ? [body.data.secondary_role] : [])];
        const staff = await dependencies.managementAdmin.createBranchTeamStaffForInternalAdmin({
          actorUserId: auth.userId,
          organizationId: organizationId.data,
          teamId: teamId.data,
          displayName: body.data.display_name,
          companyName: body.data.company_name,
          staffCode: body.data.staff_code,
          countryCode: body.data.country_code,
          roles,
        });
        response.setHeader("Cache-Control", "private, no-store");
        response.status(201).json({ staff });
      } catch (error) {
        if (error instanceof HttpError) next(error);
        else if (error instanceof AdminDuplicateStaffCodeError) next(new HttpError(409, "duplicate_employee_code", "Employee code already exists for this organization."));
        else if (error instanceof AdminConflictError) next(new HttpError(409, "conflict", "Unable to create Branch Team staff."));
        else if (error instanceof AdminAccessError) next(new HttpError(403, "forbidden", "Access is denied."));
        else next(new HttpError(400, "bad_request", "Unable to create Branch Team staff."));
      }
    },
  );
  app.post(
    "/api/v1/internal-admin/organizations/:organizationId/operational-teams/:teamId/change-primary-supervisor",
    protectedRateLimit, authenticate, async (request, response, next) => {
      try {
        const organizationId = organizationIdSchema.safeParse(request.params.organizationId);
        const teamId = organizationIdSchema.safeParse(request.params.teamId);
        const body = changeInternalAdminOperationalTeamPrimarySupervisorBodySchema.safeParse(request.body);
        if (!organizationId.success || !teamId.success || !body.success || !emptyQuerySchema.safeParse(request.query).success) {
          throw new HttpError(400, "bad_request", "The request is invalid.");
        }
        const auth = requireAuthContext(request);
        await requireInternalAdmin(request);
        if (!dependencies.managementAdmin.changeOperationalTeamPrimarySupervisorForInternalAdmin) {
          throw new HttpError(503, "service_unavailable", "Operational Team supervisor change is unavailable.");
        }
        const change = await dependencies.managementAdmin.changeOperationalTeamPrimarySupervisorForInternalAdmin({
          actorUserId: auth.userId,
          organizationId: organizationId.data,
          teamId: teamId.data,
          destinationSupervisorUserId: body.data.destination_supervisor_user_id,
          expectedCurrentPrimaryAssignmentId: body.data.expected_current_primary_assignment_id,
        });
        response.setHeader("Cache-Control", "private, no-store");
        response.status(200).json(change);
      } catch (error) {
        if (error instanceof HttpError) next(error);
        else if (error instanceof AdminAccessError) next(new HttpError(403, "forbidden", "Access is denied."));
        else if (error instanceof AdminConflictError) next(new HttpError(409, "conflict", "Unable to change Operational Team supervisor."));
        else next(new HttpError(503, "service_unavailable", "Operational Team supervisor change is unavailable."));
      }
    },
  );
  app.post(
    "/api/v1/internal-admin/organizations/:organizationId/operational-teams/:teamId/assign-supervisor",
    protectedRateLimit, authenticate, async (request, response, next) => {
      try {
        const organizationId = organizationIdSchema.safeParse(request.params.organizationId);
        const teamId = organizationIdSchema.safeParse(request.params.teamId);
        const body = assignInternalAdminOperationalTeamSupervisorBodySchema.safeParse(request.body);
        if (!organizationId.success || !teamId.success || !body.success || !emptyQuerySchema.safeParse(request.query).success) {
          throw new HttpError(400, "bad_request", "The request is invalid.");
        }
        const auth = requireAuthContext(request);
        await requireInternalAdmin(request);
        if (!dependencies.managementAdmin.assignOperationalTeamSupervisorForInternalAdmin) {
          throw new HttpError(503, "service_unavailable", "Operational Team supervisor assignment is unavailable.");
        }
        const assigned = await dependencies.managementAdmin.assignOperationalTeamSupervisorForInternalAdmin({
          actorUserId: auth.userId,
          organizationId: organizationId.data,
          teamId: teamId.data,
          destinationSupervisorUserId: body.data.destination_supervisor_user_id,
          assignmentRole: body.data.assignment_role,
        });
        response.setHeader("Cache-Control", "private, no-store");
        response.status(200).json(assigned);
      } catch (error) {
        if (error instanceof HttpError) next(error);
        else if (error instanceof AdminAccessError) next(new HttpError(403, "forbidden", "Access is denied."));
        else if (error instanceof AdminConflictError) next(new HttpError(409, "conflict", "Unable to assign Operational Team supervisor."));
        else next(new HttpError(503, "service_unavailable", "Operational Team supervisor assignment is unavailable."));
      }
    },
  );
  app.post(
    "/api/v1/internal-admin/organizations/:organizationId/operational-staff/:staffId/reassign-team",
    protectedRateLimit, authenticate, async (request, response, next) => {
      try {
        const organizationId = organizationIdSchema.safeParse(request.params.organizationId);
        const staffId = staffIdSchema.safeParse(request.params.staffId);
        if (!organizationId.success || !staffId.success || !emptyQuerySchema.safeParse(request.query).success) {
          throw new HttpError(400, "bad_request", "The request is invalid.");
        }
        await requireInternalAdmin(request);
        response.setHeader("Cache-Control", "private, no-store");
        response.status(410).json({ error: "gone", message: "This staff reassignment endpoint has been retired." });
      } catch (error) {
        if (error instanceof HttpError) next(error);
        else if (error instanceof AdminAccessError) next(new HttpError(403, "forbidden", "Access is denied."));
        else next(new HttpError(410, "gone", "This staff reassignment endpoint has been retired."));
      }
    },
  );
  app.get(
    "/api/v1/internal-admin/organizations/:organizationId/daily-audit-access",
    protectedRateLimit, authenticate, async (request, response, next) => {
      try {
        const organizationId = organizationIdSchema.safeParse(request.params.organizationId);
        if (!organizationId.success || !emptyQuerySchema.safeParse(request.query).success) {
          throw new HttpError(400, "bad_request", "The request is invalid.");
        }
        const auth = requireAuthContext(request);
        await requireInternalAdmin(request);
        const pinAdmin = dependencies.dailyAuditPinAdmin;
        if (!pinAdmin?.listManagersForInternalAdmin || !pinAdmin.listAccessUsersForInternalAdmin) {
          throw new HttpError(503, "service_unavailable", "Daily Audit access is unavailable.");
        }
        const [managers, users] = await Promise.all([
          pinAdmin.listManagersForInternalAdmin(auth.userId, organizationId.data),
          pinAdmin.listAccessUsersForInternalAdmin(auth.userId, organizationId.data),
        ]);
        response.setHeader("Cache-Control", "private, no-store");
        response.status(200).json({ managers, users });
      } catch (error) {
        if (error instanceof HttpError) next(error);
        else if (error instanceof AdminAccessError) next(new HttpError(403, "forbidden", "Access is denied."));
        else next(new HttpError(503, "service_unavailable", "Daily Audit access is unavailable."));
      }
    },
  );
  app.put(
    "/api/v1/internal-admin/organizations/:organizationId/daily-audit-pins/:managerId",
    protectedRateLimit, authenticate, async (request, response, next) => {
      try {
        const organizationId = organizationIdSchema.safeParse(request.params.organizationId);
        const managerId = z.uuid().safeParse(request.params.managerId);
        const body = pinBodySchema.safeParse(request.body);
        if (!organizationId.success || !managerId.success || !body.success || !emptyQuerySchema.safeParse(request.query).success) {
          throw new HttpError(400, "bad_request", "Unable to configure Daily Audit PIN.");
        }
        const auth = requireAuthContext(request);
        await requireInternalAdmin(request);
        const pinAdmin = dependencies.dailyAuditPinAdmin;
        if (!pinAdmin?.storeManagerPinForInternalAdmin || !dependencies.pinCrypto.fingerprint) {
          throw new HttpError(503, "service_unavailable", "Daily Audit access is unavailable.");
        }
        const credential = await dependencies.pinCrypto.hash(body.data.pin);
        const metadata = await pinAdmin.storeManagerPinForInternalAdmin({
          actorUserId: auth.userId, organizationId: organizationId.data,
          managerUserId: managerId.data, credential,
          fingerprint: dependencies.pinCrypto.fingerprint(body.data.pin),
        });
        response.setHeader("Cache-Control", "private, no-store");
        response.status(200).json(metadata);
      } catch (error) {
        if (error instanceof HttpError) next(error);
        else if (error instanceof AdminConflictError) next(new HttpError(409, "conflict", "This Daily Audit PIN cannot be used."));
        else if (error instanceof AdminAccessError) next(new HttpError(403, "forbidden", "Access is denied."));
        else next(new HttpError(503, "service_unavailable", "Daily Audit access is unavailable."));
      }
    },
  );
  app.post(
    "/api/v1/internal-admin/organizations/:organizationId/daily-audit-access",
    protectedRateLimit, authenticate, async (request, response, next) => {
      try {
        const organizationId = organizationIdSchema.safeParse(request.params.organizationId);
        const body = dailyAuditAccessCreateBodySchema.safeParse(request.body);
        if (!organizationId.success || !body.success || !emptyQuerySchema.safeParse(request.query).success) {
          throw new HttpError(400, "bad_request", "The request is invalid.");
        }
        const auth = requireAuthContext(request);
        await requireInternalAdmin(request);
        const pinAdmin = dependencies.dailyAuditPinAdmin;
        if (!pinAdmin?.createAccessUserForInternalAdmin) {
          throw new HttpError(503, "service_unavailable", "Daily Audit access is unavailable.");
        }
        const credential = await dependencies.pinCrypto.hash(body.data.pin);
        await pinAdmin.createAccessUserForInternalAdmin({
          actorUserId: auth.userId, organizationId: organizationId.data,
          displayName: body.data.display_name, credential,
        });
        response.setHeader("Cache-Control", "private, no-store");
        response.status(204).end();
      } catch (error) {
        if (error instanceof HttpError) next(error);
        else if (error instanceof AdminConflictError) next(new HttpError(409, "conflict", "This Daily Audit access user already exists."));
        else if (error instanceof AdminAccessError) next(new HttpError(403, "forbidden", "Access is denied."));
        else next(new HttpError(503, "service_unavailable", "Daily Audit access is unavailable."));
      }
    },
  );
  app.delete(
    "/api/v1/internal-admin/organizations/:organizationId/daily-audit-access/:accessUserId",
    protectedRateLimit, authenticate, async (request, response, next) => {
      try {
        const organizationId = organizationIdSchema.safeParse(request.params.organizationId);
        const accessUserId = z.uuid().safeParse(request.params.accessUserId);
        if (!organizationId.success || !accessUserId.success || !emptyQuerySchema.safeParse(request.query).success) {
          throw new HttpError(400, "bad_request", "The request is invalid.");
        }
        const auth = requireAuthContext(request);
        await requireInternalAdmin(request);
        const pinAdmin = dependencies.dailyAuditPinAdmin;
        if (!pinAdmin?.revokeAccessUserForInternalAdmin) {
          throw new HttpError(503, "service_unavailable", "Daily Audit access is unavailable.");
        }
        await pinAdmin.revokeAccessUserForInternalAdmin({
          actorUserId: auth.userId, organizationId: organizationId.data, accessUserId: accessUserId.data,
        });
        response.setHeader("Cache-Control", "private, no-store");
        response.status(204).end();
      } catch (error) {
        if (error instanceof HttpError) next(error);
        else if (error instanceof AdminAccessError) next(new HttpError(403, "forbidden", "Access is denied."));
        else next(new HttpError(503, "service_unavailable", "Daily Audit access is unavailable."));
      }
    },
  );
  app.get(
    "/api/v1/internal-admin/organizations/:organizationId/supervisors",
    protectedRateLimit, authenticate, async (request, response, next) => {
      try {
        const organizationId = organizationIdSchema.safeParse(request.params.organizationId);
        if (!organizationId.success || !emptyQuerySchema.safeParse(request.query).success) {
          throw new HttpError(400, "bad_request", "The request is invalid.");
        }
        const auth = requireAuthContext(request);
        await requireInternalAdmin(request);
        if (!dependencies.managementAdmin.listSupervisorsForInternalAdmin) {
          throw new HttpError(503, "service_unavailable", "Supervisors are unavailable.");
        }
        const supervisors = await dependencies.managementAdmin.listSupervisorsForInternalAdmin(auth.userId, organizationId.data);
        response.setHeader("Cache-Control", "private, no-store");
        response.status(200).json({ supervisors });
      } catch (error) {
        if (error instanceof HttpError) next(error);
        else if (error instanceof AdminAccessError) next(new HttpError(403, "forbidden", "Access is denied."));
        else next(new HttpError(503, "service_unavailable", "Supervisors are unavailable."));
      }
    },
  );
  app.post(
    "/api/v1/internal-admin/organizations/:organizationId/supervisors",
    protectedRateLimit, authenticate, async (request, response, next) => {
      try {
        const organizationId = organizationIdSchema.safeParse(request.params.organizationId);
        const body = provisioningBodySchema.safeParse(request.body);
        if (!organizationId.success || !emptyQuerySchema.safeParse(request.query).success) {
          throw new HttpError(400, "bad_request", "The request is invalid.");
        }
        if (!body.success) {
          if (body.error.issues.some((issue) => issue.path[0] === "country_code")) {
            throw new HttpError(422, "invalid_country", "Select a valid country.");
          }
          if (body.error.issues.some((issue) => issue.path[0] === "iqama_expiry_date")) {
            throw new HttpError(422, "invalid_iqama_expiry", "Enter a valid Gregorian Iqama expiry date.");
          }
          throw new HttpError(400, "bad_request", "The request is invalid.");
        }
        const auth = requireAuthContext(request);
        await requireInternalAdmin(request);
        if (!dependencies.managementAdmin.listBranchesForInternalAdmin) {
          throw new HttpError(503, "service_unavailable", "The service is unavailable.");
        }
        const branches = await dependencies.managementAdmin.listBranchesForInternalAdmin(auth.userId, organizationId.data);
        const activeBranchIds = new Set(branches.filter((branch) => branch.active).map((branch) => branch.id));
        if (!body.data.branch_ids.every((branchId) => activeBranchIds.has(branchId))) {
          throw new HttpError(404, "not_found", "The requested resource was not found.");
        }

        let newUserId: string;
        try {
          newUserId = (await dependencies.provisioningAdmin.createUser({
            email: body.data.email,
            password: body.data.temporary_password,
          })).id;
        } catch (error) {
          if (error instanceof AdminConflictError) {
            throw new HttpError(409, "conflict", "An account with that email already exists.");
          }
          logSupervisorProvisioningFailure(request, error, "auth_create");
          throw new HttpError(503, "service_unavailable", "The service is unavailable.");
        }

        try {
          await dependencies.provisioningAdmin.finalize({
            actorUserId: auth.userId,
            organizationId: organizationId.data,
            newUserId,
            fullName: body.data.full_name,
            fullNameAr: body.data.full_name_ar,
            personCode: body.data.person_code,
            phoneNumber: body.data.phone_number,
            countryCode: body.data.country_code,
            iqamaNumber: body.data.iqama_number,
            iqamaExpiryDate: body.data.iqama_expiry_date,
            role: "branch_manager",
            branchIds: body.data.branch_ids,
            supervisorTeamAssignments: body.data.supervisor_team_assignments.map((assignment) => ({
              operationalTeamId: assignment.operational_team_id,
              assignmentRole: assignment.assignment_role,
            })),
          });
        } catch (error) {
          try {
            await dependencies.provisioningAdmin.deleteUser(newUserId);
          } catch {
            if (config.nodeEnv !== "test") {
              console.error("Supervisor provisioning compensation failed", { requestId: request.id });
            }
          }
          if (error instanceof AdminConflictError) {
            throw new HttpError(409, "conflict", "Supervisor team assignment conflicts with current team data.");
          }
          if (error instanceof AdminAccessError) {
            throw new HttpError(403, "forbidden", "Access is denied.");
          }
          if (error instanceof AdminDuplicatePersonCodeError) {
            throw new HttpError(409, "duplicate_person_code", "Supervisor code already exists.");
          }
          logSupervisorProvisioningFailure(request, error, "database_finalize");
          throw new HttpError(503, "service_unavailable", "The service is unavailable.");
        }

        response.setHeader("Cache-Control", "private, no-store");
        response.status(201).json({
          id: newUserId,
          full_name: body.data.full_name,
          full_name_ar: body.data.full_name_ar ?? null,
          person_code: body.data.person_code,
          phone_number: body.data.phone_number,
          country_code: body.data.country_code,
          iqama_number: body.data.iqama_number,
          iqama_expiry_date: body.data.iqama_expiry_date,
          role: "branch_manager",
          branch_ids: body.data.branch_ids,
          must_change_password: true,
        });
      } catch (error) {
        if (error instanceof HttpError) next(error);
        else if (error instanceof AdminAccessError) next(new HttpError(403, "forbidden", "Access is denied."));
        else next(new HttpError(503, "service_unavailable", "The service is unavailable."));
      }
    },
  );
  app.post(
    "/api/v1/internal-admin/organizations/:organizationId/supervisors/existing",
    protectedRateLimit, authenticate, async (request, response, next) => {
      try {
        const organizationId = organizationIdSchema.safeParse(request.params.organizationId);
        const body = existingSupervisorGrantBodySchema.safeParse(request.body);
        if (!organizationId.success || !body.success || !emptyQuerySchema.safeParse(request.query).success) {
          throw new HttpError(400, "bad_request", "The request is invalid.");
        }
        const auth = requireAuthContext(request);
        await requireInternalAdmin(request);
        if (!dependencies.managementAdmin.listBranchesForInternalAdmin || !dependencies.managementAdmin.grantExistingSupervisorForInternalAdmin) {
          throw new HttpError(503, "service_unavailable", "Supervisors are unavailable.");
        }
        const branches = await dependencies.managementAdmin.listBranchesForInternalAdmin(auth.userId, organizationId.data);
        const activeBranchIds = new Set(branches.filter((branch) => branch.active).map((branch) => branch.id));
        if (!body.data.branch_ids.every((branchId) => activeBranchIds.has(branchId))) {
          throw new HttpError(404, "not_found", "The requested resource was not found.");
        }
        await dependencies.managementAdmin.grantExistingSupervisorForInternalAdmin({
          actorUserId: auth.userId,
          organizationId: organizationId.data,
          email: body.data.email,
          branchIds: body.data.branch_ids,
          supervisorTeamAssignments: body.data.supervisor_team_assignments.map((assignment) => ({
            operationalTeamId: assignment.operational_team_id,
            assignmentRole: assignment.assignment_role,
          })),
        });
        response.setHeader("Cache-Control", "private, no-store");
        response.status(204).end();
      } catch (error) {
        if (error instanceof HttpError) next(error);
        else if (error instanceof AdminConflictError) next(new HttpError(409, "conflict", "Supervisor team assignment conflicts with current team data."));
        else if (error instanceof AdminNotFoundError) next(new HttpError(404, "not_found", "No existing account was found for that email."));
        else if (error instanceof AdminAccessError) next(new HttpError(403, "forbidden", "Access is denied."));
        else next(new HttpError(503, "service_unavailable", "Supervisors are unavailable."));
      }
    },
  );
  app.patch(
    "/api/v1/internal-admin/organizations/:organizationId/supervisors/:userId/profile",
    protectedRateLimit, authenticate, async (request, response, next) => {
      try {
        const organizationId = organizationIdSchema.safeParse(request.params.organizationId);
        const userId = z.uuid().safeParse(request.params.userId);
        const body = supervisorProfileBodySchema.safeParse(request.body);
        if (!organizationId.success || !userId.success || !emptyQuerySchema.safeParse(request.query).success) {
          throw new HttpError(400, "bad_request", "The request is invalid.");
        }
        if (!body.success) {
          if (body.error.issues.some((issue) => issue.path[0] === "country_code")) {
            throw new HttpError(422, "invalid_country", "Select a valid country.");
          }
          if (body.error.issues.some((issue) => issue.path[0] === "iqama_expiry_date")) {
            throw new HttpError(422, "invalid_iqama_expiry", "Enter a valid Gregorian Iqama expiry date.");
          }
          throw new HttpError(400, "bad_request", "The request is invalid.");
        }
        const auth = requireAuthContext(request);
        await requireInternalAdmin(request);
        if (!dependencies.managementAdmin.updateSupervisorProfileForInternalAdmin) {
          throw new HttpError(503, "service_unavailable", "Supervisors are unavailable.");
        }
        const supervisor = await dependencies.managementAdmin.updateSupervisorProfileForInternalAdmin({
          actorUserId: auth.userId,
          organizationId: organizationId.data,
          userId: userId.data,
          fullName: body.data.full_name,
          fullNameAr: body.data.full_name_ar,
          personCode: body.data.person_code,
          phoneNumber: body.data.phone_number,
          countryCode: body.data.country_code,
          iqamaNumber: body.data.iqama_number,
          iqamaExpiryDate: body.data.iqama_expiry_date,
        });
        response.setHeader("Cache-Control", "private, no-store");
        response.status(200).json({ supervisor });
      } catch (error) {
        if (error instanceof HttpError) next(error);
        else if (error instanceof AdminDuplicatePersonCodeError) next(new HttpError(409, "duplicate_person_code", "Supervisor code already exists."));
        else if (error instanceof AdminConflictError) next(new HttpError(422, "invalid_profile", "The Supervisor profile is invalid."));
        else if (error instanceof AdminAccessError) next(new HttpError(403, "forbidden", "Access is denied."));
        else next(new HttpError(503, "service_unavailable", "Supervisors are unavailable."));
      }
    },
  );
  app.patch(
    "/api/v1/internal-admin/organizations/:organizationId/supervisors/:userId/access",
    protectedRateLimit, authenticate, async (request, response, next) => {
      try {
        const organizationId = organizationIdSchema.safeParse(request.params.organizationId);
        const userId = z.uuid().safeParse(request.params.userId);
        const body = supervisorAccessTransferBodySchema.safeParse(request.body);
        if (!organizationId.success || !userId.success || !emptyQuerySchema.safeParse(request.query).success) {
          throw new HttpError(400, "bad_request", "The request is invalid.");
        }
        if (!body.success) {
          throw new HttpError(422, "unprocessable_entity", "Select a valid target branch.");
        }
        const auth = requireAuthContext(request);
        await requireInternalAdmin(request);
        if (!dependencies.managementAdmin.transferSupervisorAccessForInternalAdmin) {
          throw new HttpError(503, "service_unavailable", "Supervisor access is unavailable.");
        }
        const supervisor = await dependencies.managementAdmin.transferSupervisorAccessForInternalAdmin({
          actorUserId: auth.userId,
          organizationId: organizationId.data,
          supervisorUserId: userId.data,
          expectedFromBranchId: body.data.expected_branch_id,
          targetBranchId: body.data.target_branch_id,
        });
        response.setHeader("Cache-Control", "private, no-store");
        response.status(200).json({ supervisor });
      } catch (error) {
        if (error instanceof HttpError) next(error);
        else if (error instanceof AdminInputError) next(new HttpError(422, "unprocessable_entity", "Select a valid target branch."));
        else if (error instanceof AdminNotFoundError) next(new HttpError(404, "not_found", "The Supervisor or branch is unavailable."));
        else if (error instanceof AdminConflictError) next(new HttpError(409, "conflict", "Supervisor access changed. Refresh and try again."));
        else if (error instanceof AdminAccessError) next(new HttpError(403, "forbidden", "Access is denied."));
        else next(new HttpError(503, "service_unavailable", "Supervisor access is unavailable."));
      }
    },
  );
  app.patch(
    "/api/v1/internal-admin/organizations/:organizationId/supervisors/:userId",
    protectedRateLimit, authenticate, async (request, response, next) => {
      try {
        const organizationId = organizationIdSchema.safeParse(request.params.organizationId);
        const userId = z.uuid().safeParse(request.params.userId);
        const body = reactivateSupervisorAccessBodySchema.safeParse(request.body);
        if (!organizationId.success || !userId.success || !body.success || !emptyQuerySchema.safeParse(request.query).success) {
          throw new HttpError(400, "bad_request", "The request is invalid.");
        }
        const auth = requireAuthContext(request);
        await requireInternalAdmin(request);
        if (!dependencies.managementAdmin.reactivateSupervisorForInternalAdmin) {
          throw new HttpError(503, "service_unavailable", "Supervisors are unavailable.");
        }
        await dependencies.managementAdmin.reactivateSupervisorForInternalAdmin({
          actorUserId: auth.userId,
          organizationId: organizationId.data,
          userId: userId.data,
          branchId: body.data.branch_id,
        });
        response.setHeader("Cache-Control", "private, no-store");
        response.status(204).end();
      } catch (error) {
        if (error instanceof HttpError) next(error);
        else if (error instanceof AdminNotFoundError) next(new HttpError(404, "not_found", "The Supervisor or branch is unavailable."));
        else if (error instanceof AdminInputError) next(new HttpError(422, "unprocessable_entity", "Select a valid branch."));
        else if (error instanceof AdminConflictError) next(new HttpError(409, "conflict", "Supervisor access cannot be restored to that branch."));
        else if (error instanceof AdminAccessError) next(new HttpError(403, "forbidden", "Access is denied."));
        else next(new HttpError(503, "service_unavailable", "Supervisors are unavailable."));
      }
    },
  );
  app.post(
    "/api/v1/internal-admin/organizations/:organizationId/supervisors/:userId/restore-operational-access",
    protectedRateLimit, authenticate, async (request, response, next) => {
      try {
        const organizationId = organizationIdSchema.safeParse(request.params.organizationId);
        const userId = z.uuid().safeParse(request.params.userId);
        const body = supervisorOperationalRecoveryBodySchema.safeParse(request.body);
        if (!organizationId.success || !userId.success || !body.success || !emptyQuerySchema.safeParse(request.query).success) {
          throw new HttpError(400, "bad_request", "The request is invalid.");
        }
        const auth = requireAuthContext(request);
        await requireInternalAdmin(request);
        if (!dependencies.managementAdmin.restoreSupervisorOperationalAccessForInternalAdmin) {
          throw new HttpError(503, "service_unavailable", "Supervisor recovery is unavailable.");
        }
        const recovery = await dependencies.managementAdmin.restoreSupervisorOperationalAccessForInternalAdmin({
          actorUserId: auth.userId,
          organizationId: organizationId.data,
          userId: userId.data,
          branchIds: body.data.branch_ids,
          historicalAssignmentIds: body.data.historical_assignment_ids,
        });
        response.setHeader("Cache-Control", "private, no-store");
        response.status(200).json({ recovery });
      } catch (error) {
        if (error instanceof HttpError) next(error);
        else if (error instanceof AdminInputError) next(new HttpError(422, "unprocessable_entity", "The recovery request is invalid."));
        else if (error instanceof AdminConflictError) next(new HttpError(409, "conflict", "Supervisor recovery could not be completed."));
        else if (error instanceof AdminAccessError) next(new HttpError(403, "forbidden", "Access is denied."));
        else next(new HttpError(503, "service_unavailable", "Supervisor recovery is unavailable."));
      }
    },
  );
  app.patch(
    "/api/v1/internal-admin/organizations/:organizationId/supervisors/:userId/classification",
    protectedRateLimit, authenticate, async (request, response, next) => {
      try {
        const organizationId = organizationIdSchema.safeParse(request.params.organizationId);
        const userId = z.uuid().safeParse(request.params.userId);
        const body = supervisorClassificationBodySchema.safeParse(request.body);
        if (!organizationId.success || !userId.success || !body.success || !emptyQuerySchema.safeParse(request.query).success) {
          throw new HttpError(400, "bad_request", "The request is invalid.");
        }
        const auth = requireAuthContext(request);
        await requireInternalAdmin(request);
        if (!dependencies.managementAdmin.setSupervisorClassificationForInternalAdmin) {
          throw new HttpError(503, "service_unavailable", "Supervisor classification is unavailable.");
        }
        const classification = await dependencies.managementAdmin.setSupervisorClassificationForInternalAdmin({
          actorUserId: auth.userId,
          organizationId: organizationId.data,
          userId: userId.data,
          classification: body.data.classification,
        });
        response.setHeader("Cache-Control", "private, no-store");
        response.status(200).json({ classification });
      } catch (error) {
        if (error instanceof HttpError) next(error);
        else if (error instanceof AdminInputError) next(new HttpError(422, "unprocessable_entity", "The classification is invalid."));
        else if (error instanceof AdminConflictError) next(new HttpError(409, "conflict", "Supervisor classification could not be changed."));
        else if (error instanceof AdminAccessError) next(new HttpError(403, "forbidden", "Access is denied."));
        else next(new HttpError(503, "service_unavailable", "Supervisor classification is unavailable."));
      }
    },
  );
  app.delete(
    "/api/v1/internal-admin/organizations/:organizationId/supervisors/:userId",
    protectedRateLimit, authenticate, async (request, response, next) => {
      try {
        const organizationId = organizationIdSchema.safeParse(request.params.organizationId);
        const userId = z.uuid().safeParse(request.params.userId);
        if (!organizationId.success || !userId.success || !emptyQuerySchema.safeParse(request.query).success) {
          throw new HttpError(400, "bad_request", "The request is invalid.");
        }
        const auth = requireAuthContext(request);
        await requireInternalAdmin(request);
        if (!dependencies.managementAdmin.deactivateSupervisorForInternalAdmin) {
          throw new HttpError(503, "service_unavailable", "Supervisors are unavailable.");
        }
        await dependencies.managementAdmin.deactivateSupervisorForInternalAdmin({
          actorUserId: auth.userId,
          organizationId: organizationId.data,
          userId: userId.data,
        });
        response.setHeader("Cache-Control", "private, no-store");
        response.status(204).end();
      } catch (error) {
        if (error instanceof HttpError) next(error);
        else if (error instanceof AdminAccessError) next(new HttpError(403, "forbidden", "Access is denied."));
        else next(new HttpError(503, "service_unavailable", "Supervisors are unavailable."));
      }
    },
  );
  app.get(
    "/api/v1/internal-admin/organizations/:organizationId/access-assignments",
    protectedRateLimit, authenticate, async (request, response, next) => {
      try {
        const organizationId = organizationIdSchema.safeParse(request.params.organizationId);
        const query = accessAssignmentQuerySchema.safeParse(request.query);
        if (!organizationId.success || !query.success) {
          throw new HttpError(400, "bad_request", "The request is invalid.");
        }
        const auth = requireAuthContext(request);
        await requireInternalAdmin(request);
        if (!dependencies.managementAdmin.listAccessAssignmentsForInternalAdmin) {
          throw new HttpError(503, "service_unavailable", "Access assignments are unavailable.");
        }
        const assignments = await dependencies.managementAdmin.listAccessAssignmentsForInternalAdmin({
          actorUserId: auth.userId,
          organizationId: organizationId.data,
          branchId: query.data.branch_id,
          accessType: query.data.access_type,
          status: query.data.status,
        });
        response.setHeader("Cache-Control", "private, no-store");
        response.status(200).json({ assignments });
      } catch (error) {
        if (error instanceof HttpError) next(error);
        else if (error instanceof AdminAccessError) next(new HttpError(403, "forbidden", "Access is denied."));
        else if (error instanceof AdminInputError) next(new HttpError(400, "bad_request", "The request is invalid."));
        else next(new HttpError(503, "service_unavailable", "Access assignments are unavailable."));
      }
    },
  );
  app.post(
    "/api/v1/internal-admin/organizations/:organizationId/access-assignments/training-supervisors",
    protectedRateLimit, authenticate, async (request, response, next) => {
      try {
        const organizationId = organizationIdSchema.safeParse(request.params.organizationId);
        const body = grantTrainingSupervisorBodySchema.safeParse(request.body);
        if (!organizationId.success || !body.success || !emptyQuerySchema.safeParse(request.query).success) {
          throw new HttpError(400, "bad_request", "The request is invalid.");
        }
        const auth = requireAuthContext(request);
        await requireInternalAdmin(request);
        if (!dependencies.managementAdmin.grantTrainingSupervisorForInternalAdmin) {
          throw new HttpError(503, "service_unavailable", "Training Supervisor access is unavailable.");
        }
        await dependencies.managementAdmin.grantTrainingSupervisorForInternalAdmin({
          actorUserId: auth.userId,
          organizationId: organizationId.data,
          userId: body.data.user_id,
          branchIds: body.data.branch_ids,
        });
        response.setHeader("Cache-Control", "private, no-store");
        response.status(201).json({ success: true });
      } catch (error) {
        if (error instanceof HttpError) next(error);
        else if (error instanceof AdminAccessError) next(new HttpError(403, "forbidden", "Access is denied."));
        else if (error instanceof AdminNotFoundError) next(new HttpError(404, "not_found", "The user or branch was not found."));
        else if (error instanceof AdminConflictError) next(new HttpError(409, "conflict", "Training Supervisor access conflicts with existing roles."));
        else if (error instanceof AdminInputError) next(new HttpError(422, "unprocessable_entity", "Enter valid Training Supervisor parameters."));
        else next(new HttpError(503, "service_unavailable", "Training Supervisor access is unavailable."));
      }
    },
  );
  app.post(
    "/api/v1/internal-admin/organizations/:organizationId/access-assignments/training-supervisors/:userId/suspend",
    protectedRateLimit, authenticate, async (request, response, next) => {
      try {
        const organizationId = organizationIdSchema.safeParse(request.params.organizationId);
        const userId = z.uuid().safeParse(request.params.userId);
        if (!organizationId.success || !userId.success || !emptyQuerySchema.safeParse(request.query).success) {
          throw new HttpError(400, "bad_request", "The request is invalid.");
        }
        const auth = requireAuthContext(request);
        await requireInternalAdmin(request);
        if (!dependencies.managementAdmin.suspendTrainingSupervisorForInternalAdmin) {
          throw new HttpError(503, "service_unavailable", "Training Supervisor access is unavailable.");
        }
        await dependencies.managementAdmin.suspendTrainingSupervisorForInternalAdmin({
          actorUserId: auth.userId,
          organizationId: organizationId.data,
          userId: userId.data,
        });
        response.setHeader("Cache-Control", "private, no-store");
        response.status(204).end();
      } catch (error) {
        if (error instanceof HttpError) next(error);
        else if (error instanceof AdminAccessError) next(new HttpError(403, "forbidden", "Access is denied."));
        else if (error instanceof AdminNotFoundError) next(new HttpError(404, "not_found", "Training Supervisor assignment not found."));
        else next(new HttpError(503, "service_unavailable", "Training Supervisor access is unavailable."));
      }
    },
  );
  app.post(
    "/api/v1/internal-admin/organizations/:organizationId/access-assignments/training-supervisors/:userId/reactivate",
    protectedRateLimit, authenticate, async (request, response, next) => {
      try {
        const organizationId = organizationIdSchema.safeParse(request.params.organizationId);
        const userId = z.uuid().safeParse(request.params.userId);
        const body = reactivateTrainingSupervisorBodySchema.safeParse(request.body);
        if (!organizationId.success || !userId.success || !body.success || !emptyQuerySchema.safeParse(request.query).success) {
          throw new HttpError(400, "bad_request", "The request is invalid.");
        }
        const auth = requireAuthContext(request);
        await requireInternalAdmin(request);
        if (!dependencies.managementAdmin.reactivateTrainingSupervisorForInternalAdmin) {
          throw new HttpError(503, "service_unavailable", "Training Supervisor access is unavailable.");
        }
        await dependencies.managementAdmin.reactivateTrainingSupervisorForInternalAdmin({
          actorUserId: auth.userId,
          organizationId: organizationId.data,
          userId: userId.data,
          branchIds: body.data.branch_ids,
        });
        response.setHeader("Cache-Control", "private, no-store");
        response.status(204).end();
      } catch (error) {
        if (error instanceof HttpError) next(error);
        else if (error instanceof AdminAccessError) next(new HttpError(403, "forbidden", "Access is denied."));
        else if (error instanceof AdminNotFoundError) next(new HttpError(404, "not_found", "Training Supervisor assignment not found."));
        else if (error instanceof AdminConflictError) next(new HttpError(409, "conflict", "Training Supervisor access conflicts with existing roles."));
        else if (error instanceof AdminInputError) next(new HttpError(422, "unprocessable_entity", "Enter valid branch assignments."));
        else next(new HttpError(503, "service_unavailable", "Training Supervisor access is unavailable."));
      }
    },
  );
  app.delete(
    "/api/v1/internal-admin/organizations/:organizationId/access-assignments/training-supervisors/:userId",
    protectedRateLimit, authenticate, async (request, response, next) => {
      try {
        const organizationId = organizationIdSchema.safeParse(request.params.organizationId);
        const userId = z.uuid().safeParse(request.params.userId);
        if (!organizationId.success || !userId.success || !emptyQuerySchema.safeParse(request.query).success) {
          throw new HttpError(400, "bad_request", "The request is invalid.");
        }
        const auth = requireAuthContext(request);
        await requireInternalAdmin(request);
        if (!dependencies.managementAdmin.revokeTrainingSupervisorForInternalAdmin) {
          throw new HttpError(503, "service_unavailable", "Training Supervisor access is unavailable.");
        }
        await dependencies.managementAdmin.revokeTrainingSupervisorForInternalAdmin({
          actorUserId: auth.userId,
          organizationId: organizationId.data,
          userId: userId.data,
        });
        response.setHeader("Cache-Control", "private, no-store");
        response.status(204).end();
      } catch (error) {
        if (error instanceof HttpError) next(error);
        else if (error instanceof AdminAccessError) next(new HttpError(403, "forbidden", "Access is denied."));
        else if (error instanceof AdminNotFoundError) next(new HttpError(404, "not_found", "Training Supervisor assignment not found."));
        else next(new HttpError(503, "service_unavailable", "Training Supervisor access is unavailable."));
      }
    },
  );
  app.patch(
    "/api/v1/internal-admin/organizations/:organizationId/access-assignments/training-supervisors/:userId/reassign",
    protectedRateLimit, authenticate, async (request, response, next) => {
      try {
        const organizationId = organizationIdSchema.safeParse(request.params.organizationId);
        const userId = z.uuid().safeParse(request.params.userId);
        const body = reassignTrainingSupervisorBodySchema.safeParse(request.body);
        if (!organizationId.success || !userId.success || !body.success || !emptyQuerySchema.safeParse(request.query).success) {
          throw new HttpError(400, "bad_request", "The request is invalid.");
        }
        const auth = requireAuthContext(request);
        await requireInternalAdmin(request);
        if (!dependencies.managementAdmin.reassignTrainingSupervisorForInternalAdmin) {
          throw new HttpError(503, "service_unavailable", "Training Supervisor access is unavailable.");
        }
        await dependencies.managementAdmin.reassignTrainingSupervisorForInternalAdmin({
          actorUserId: auth.userId,
          organizationId: organizationId.data,
          userId: userId.data,
          branchIds: body.data.branch_ids,
        });
        response.setHeader("Cache-Control", "private, no-store");
        response.status(204).end();
      } catch (error) {
        if (error instanceof HttpError) next(error);
        else if (error instanceof AdminAccessError) next(new HttpError(403, "forbidden", "Access is denied."));
        else if (error instanceof AdminNotFoundError) next(new HttpError(404, "not_found", "Training Supervisor assignment not found."));
        else if (error instanceof AdminInputError) next(new HttpError(422, "unprocessable_entity", "Enter valid branch assignments."));
        else next(new HttpError(503, "service_unavailable", "Training Supervisor access is unavailable."));
      }
    },
  );
  app.post(
    "/api/v1/internal-admin/organizations/:organizationId/access-assignments/transition",
    protectedRateLimit, authenticate, async (request, response, next) => {
      try {
        const organizationId = organizationIdSchema.safeParse(request.params.organizationId);
        const body = transitionAccessRoleBodySchema.safeParse(request.body);
        if (!organizationId.success || !body.success || !emptyQuerySchema.safeParse(request.query).success) {
          throw new HttpError(400, "bad_request", "The request is invalid.");
        }
        const auth = requireAuthContext(request);
        await requireInternalAdmin(request);
        if (!dependencies.managementAdmin.transitionAccessRoleForInternalAdmin) {
          throw new HttpError(503, "service_unavailable", "Role transition is unavailable.");
        }
        const result = await dependencies.managementAdmin.transitionAccessRoleForInternalAdmin({
          actorUserId: auth.userId,
          organizationId: organizationId.data,
          userId: body.data.user_id,
          expectedSourceRole: body.data.expected_source_role,
          destinationRole: body.data.destination_role,
          branchIds: body.data.branch_ids,
          supervisorTeamAssignments: body.data.supervisor_team_assignments?.map((item) => ({
            operationalTeamId: item.operational_team_id,
            assignmentRole: item.assignment_role,
          })),
        });
        response.setHeader("Cache-Control", "private, no-store");
        response.status(200).json({
          user_id: result.userId,
          previous_role: result.previousRole,
          new_role: result.newRole,
          updated_at: result.updatedAt,
        });
      } catch (error) {
        if (error instanceof HttpError) next(error);
        else if (error instanceof AdminAccessError) next(new HttpError(403, "forbidden", "Access is denied."));
        else if (error instanceof AdminNotFoundError) next(new HttpError(404, "not_found", "The specified user was not found."));
        else if (error instanceof AdminConflictError) next(new HttpError(409, "conflict", "The user role could not be transitioned due to a conflicting assignment state."));
        else if (error instanceof AdminInputError) next(new HttpError(422, "unprocessable_entity", "Enter valid role transition parameters."));
        else next(new HttpError(503, "service_unavailable", "Role transition is unavailable."));
      }
    },
  );
  app.post(
    "/api/v1/training-supervisor/session",
    protectedRateLimit, authenticate, async (request, response, next) => {
      try {
        if (!emptyQuerySchema.safeParse(request.query).success) {
          throw new HttpError(400, "bad_request", "The request is invalid.");
        }
        const auth = requireAuthContext(request);
        if (!dependencies.managementAdmin.establishTrainingSupervisorSession) {
          throw new HttpError(503, "service_unavailable", "Training Supervisor access is temporarily unavailable.");
        }
        const context = await dependencies.managementAdmin.establishTrainingSupervisorSession(auth.userId);
        response.setHeader("Cache-Control", "private, no-store");
        response.status(200).json({ context });
      } catch (error) {
        if (error instanceof HttpError) next(error);
        else if (error instanceof AdminAccessError) next(new HttpError(403, "forbidden", "Access is denied."));
        else next(new HttpError(503, "service_unavailable", "Training Supervisor access is temporarily unavailable."));
      }
    },
  );
  app.get(
    "/api/v1/training-supervisor/context",
    protectedRateLimit, authenticate, async (request, response, next) => {
      try {
        const auth = requireAuthContext(request);
        const query = z.object({
          credential_version: z.string().uuid().optional(),
        }).strict().safeParse(request.query);
        if (!query.success) {
          throw new HttpError(400, "bad_request", "The request is invalid.");
        }
        if (!dependencies.managementAdmin.getTrainingSupervisorContext) {
          throw new HttpError(503, "service_unavailable", "Training Supervisor access is temporarily unavailable.");
        }
        const headerVersion = request.headers["x-credential-version"];
        let expectedVersion: string | null = null;
        if (typeof headerVersion === "string" && headerVersion.trim() !== "") {
          const parsed = z.string().uuid().safeParse(headerVersion.trim());
          if (!parsed.success) {
            throw new HttpError(400, "bad_request", "Invalid credential version header.");
          }
          expectedVersion = parsed.data;
        } else if (query.data.credential_version) {
          expectedVersion = query.data.credential_version;
        }

        if (!expectedVersion) {
          throw new HttpError(403, "forbidden", "Credential version is required.");
        }

        const context = await dependencies.managementAdmin.getTrainingSupervisorContext({
          actorUserId: auth.userId,
          expectedCredentialVersion: expectedVersion,
        });

        response.setHeader("Cache-Control", "private, no-store");
        response.status(200).json({ context });
      } catch (error) {
        if (error instanceof HttpError) next(error);
        else if (error instanceof AdminAccessError) next(new HttpError(403, "forbidden", "Access is denied."));
        else next(new HttpError(503, "service_unavailable", "Training Supervisor access is temporarily unavailable."));
      }
    },
  );
  app.get(
    "/api/v1/training-supervisor/preview/baladiyah/questions",
    protectedRateLimit, authenticate, async (request, response, next) => {
      try {
        if (!emptyQuerySchema.safeParse(request.query).success) {
          throw new HttpError(400, "bad_request", "The request is invalid.");
        }
        const auth = requireAuthContext(request);

        // Credential version must be provided — same pattern as /training-supervisor/context.
        const headerVersion = request.headers["x-credential-version"];
        let credentialVersion: string | null = null;
        if (typeof headerVersion === "string" && headerVersion.trim() !== "") {
          const parsed = z.string().uuid().safeParse(headerVersion.trim());
          if (!parsed.success) {
            throw new HttpError(400, "bad_request", "Invalid credential version header.");
          }
          credentialVersion = parsed.data;
        }
        if (!credentialVersion) {
          throw new HttpError(403, "forbidden", "Credential version is required.");
        }

        // Accept locale from Accept-Language header; fall back to English.
        const validLocales = ["en", "ar", "id", "hi", "fil"] as const;
        type SupportedLocale = typeof validLocales[number];
        const rawLocale = typeof request.headers["accept-language"] === "string"
          ? request.headers["accept-language"].split(",", 1)[0]!.split("-", 1)[0]!.trim().toLowerCase()
          : "en";
        const locale: SupportedLocale = (validLocales as readonly string[]).includes(rawLocale)
          ? rawLocale as SupportedLocale
          : "en";

        const service = dependencies.trainingSupervisorQuizPreviewService;
        if (!service) {
          throw new HttpError(503, "service_unavailable", "Training Supervisor quiz preview is temporarily unavailable.");
        }

        const questions = await service.getQuizPreview(auth.userId, credentialVersion, locale);
        if (questions.length !== 27) {
          throw new TrainingSupervisorQuizPreviewUnavailableError({ failureStage: "response_parse", safeCategory: "contract_conflict" });
        }

        response.setHeader("Cache-Control", "private, no-store");
        response.status(200).json({
          questions,
          question_count: questions.length,
          pass_threshold_bps: 8000,
          minimum_correct_count: 22,
        });
      } catch (error) {
        if (error instanceof HttpError) next(error);
        else if (error instanceof TrainingSupervisorQuizPreviewAccessError) {
          next(new HttpError(403, "forbidden", "Access is denied."));
        } else if (error instanceof TrainingSupervisorQuizPreviewNotFoundError) {
          next(new HttpError(404, "not_found", "Quiz preview is unavailable."));
        } else if (error instanceof TrainingSupervisorQuizPreviewAnswerKeyLeakError) {
          // This must never reach the client. Log it as a critical internal failure.
          console.error("TRAINING_SUPERVISOR_QUIZ_PREVIEW_SECURITY", { kind: "answer_key_leak" });
          next(new HttpError(503, "service_unavailable", "Training Supervisor quiz preview is temporarily unavailable."));
        } else if (error instanceof TrainingSupervisorQuizPreviewUnavailableError) {
          next(new HttpError(503, "service_unavailable", "Training Supervisor quiz preview is temporarily unavailable."));
        } else {
          next(new HttpError(503, "service_unavailable", "Training Supervisor quiz preview is temporarily unavailable."));
        }
      }
    },
  );
  app.post(
    "/api/v1/maintenance/access/verify",
    protectedRateLimit, pinVerificationRateLimit, async (request, response, next) => {
      try {
        const body = maintenanceAccessVerifyBodySchema.safeParse(request.body);
        if (!body.success || !emptyQuerySchema.safeParse(request.query).success) {
          throw new HttpError(400, "bad_request", "Unable to verify Maintenance access.");
        }
        const maintenanceAdmin = dependencies.maintenanceAccessAdmin;
        const issueGrant = dependencies.pinCrypto.issueMaintenanceGrant;
        if (!maintenanceAdmin || !issueGrant) {
          throw new HttpError(503, "service_unavailable", "Unable to verify Maintenance access.");
        }
        const credential = await maintenanceAdmin.getAccessCredential({
          organizationIdentifier: body.data.organization,
          displayName: body.data.display_name,
        });
        if (!credential || !(await dependencies.pinCrypto.verify(body.data.pin, credential))) {
          throw new HttpError(403, "forbidden", "Unable to verify Maintenance access.");
        }
        const grant = issueGrant(credential.organization_id, credential.access_user_id, credential.credential_version);
        response.setHeader("Cache-Control", "private, no-store");
        response.setHeader("Set-Cookie", serializeMaintenanceAccessCookie(grant, config.nodeEnv, 8 * 60 * 60));
        response.status(200).json({
          verified: true,
          expires_in: 8 * 60 * 60,
          organization: { id: credential.organization_id, name: credential.organization_name },
          access_user: { id: credential.access_user_id, display_name: credential.display_name },
        });
      } catch (error) {
        response.setHeader("Set-Cookie", serializeMaintenanceAccessCookie("", config.nodeEnv, 0));
        next(error instanceof HttpError ? error : new HttpError(503, "service_unavailable", "Unable to verify Maintenance access."));
      }
    },
  );
  app.get(
    "/api/v1/maintenance/access/session",
    protectedRateLimit, async (request, response, next) => {
      try {
        if (!emptyQuerySchema.safeParse(request.query).success) {
          throw new HttpError(400, "bad_request", "The request is invalid.");
        }
        const grant = readCookie(request.headers.cookie, "maintenance_access");
        const parsed = grant && dependencies.pinCrypto.verifyMaintenanceGrant?.(grant);
        const maintenanceAdmin = dependencies.maintenanceAccessAdmin;
        if (!parsed || !maintenanceAdmin) {
          throw new HttpError(401, "unauthorized", "Maintenance access is required.");
        }
        const session = await maintenanceAdmin.validateAccessGrant(parsed);
        if (!session) throw new HttpError(401, "unauthorized", "Maintenance access is required.");
        response.setHeader("Cache-Control", "private, no-store");
        response.status(200).json({
          verified: true,
          organization: {
            id: session.organization_id,
            name: session.organization_name,
            logo_url: dependencies.brandingService
              ? await dependencies.brandingService.getMaintenanceAccessOrganizationBranding(session.organization_id)
                .then((branding) => branding.organization_logo_url)
                .catch(() => null)
              : null,
          },
          access_user: { id: session.access_user_id, display_name: session.display_name },
        });
      } catch (error) {
        response.setHeader("Set-Cookie", serializeMaintenanceAccessCookie("", config.nodeEnv, 0));
        if (error instanceof HttpError) next(error);
        else next(new HttpError(401, "unauthorized", "Maintenance access is required."));
      }
    },
  );
  app.get(
    "/api/v1/maintenance/organizations/:organizationId/branding",
    protectedRateLimit,
    authenticate,
    async (request, response, next) => {
      try {
        const organizationId = organizationIdSchema.safeParse(request.params.organizationId);
        if (!organizationId.success || !emptyQuerySchema.safeParse(request.query).success) {
          throw new HttpError(400, "bad_request", "The request is invalid.");
        }
        const auth = requireAuthContext(request);
        const context = await loadActiveUser(request);
        if (context.must_change_password) {
          throw new HttpError(403, "forbidden", "Access is denied.");
        }
        if (!dependencies.brandingService) throw new HttpError(503, "service_unavailable", "Branding storage is temporarily unavailable.");
        const branding = await dependencies.brandingService.getMaintenanceOrganizationBranding(auth.userId, organizationId.data);
        response.setHeader("Cache-Control", "private, no-store");
        response.setHeader("X-Content-Type-Options", "nosniff");
        response.status(200).json({ branding });
      } catch (error) {
        next(error instanceof HttpError ? error : brandingError(error));
      }
    },
  );
  app.post(
    "/api/v1/maintenance/access/logout",
    protectedRateLimit, async (_request, response) => {
      response.setHeader("Cache-Control", "private, no-store");
      response.setHeader("Set-Cookie", serializeMaintenanceAccessCookie("", config.nodeEnv, 0));
      response.status(200).json({ logged_out: true });
    },
  );
  app.get(
    "/api/v1/maintenance/push/public-key",
    protectedRateLimit,
    authenticate,
    async (request, response, next) => {
      try {
        if (!emptyQuerySchema.safeParse(request.query).success) throw new HttpError(400, "bad_request", "The request is invalid.");
        await loadAuthenticatedMaintenanceUser(request);
        const publicKey = dependencies.maintenancePush?.getPublicKey() ?? null;
        response.setHeader("Cache-Control", "private, no-store");
        response.status(200).json({ enabled: publicKey !== null, public_key: publicKey });
      } catch (error) {
        next(error instanceof HttpError ? error : maintenancePushError(error));
      }
    },
  );
  app.post(
    "/api/v1/maintenance/push/subscriptions",
    protectedRateLimit,
    authenticate,
    async (request, response, next) => {
      try {
        const body = pushSubscriptionBodySchema.safeParse(request.body);
        if (!body.success || !emptyQuerySchema.safeParse(request.query).success) throw new HttpError(400, "bad_request", "The request is invalid.");
        if (!dependencies.maintenancePush) throw new HttpError(503, "service_unavailable", "Maintenance notifications are temporarily unavailable.");
        const actorUserId = await loadAuthenticatedMaintenanceUser(request);
        const result = pushSubscriptionResponseSchema.parse(await dependencies.maintenancePush.registerSubscription({
          actorUserId,
          endpoint: body.data.endpoint,
          p256dh: body.data.keys.p256dh,
          auth: body.data.keys.auth,
          userAgent: request.header("User-Agent") ?? null,
        }));
        response.setHeader("Cache-Control", "private, no-store");
        response.status(200).json(result);
      } catch (error) {
        next(error instanceof HttpError ? error : maintenancePushError(error));
      }
    },
  );
  app.delete(
    "/api/v1/maintenance/push/subscriptions",
    protectedRateLimit,
    authenticate,
    async (request, response, next) => {
      try {
        const body = pushSubscriptionDeleteBodySchema.safeParse(request.body);
        if (!body.success || !emptyQuerySchema.safeParse(request.query).success) throw new HttpError(400, "bad_request", "The request is invalid.");
        if (!dependencies.maintenancePush) throw new HttpError(503, "service_unavailable", "Maintenance notifications are temporarily unavailable.");
        const actorUserId = await loadAuthenticatedMaintenanceUser(request);
        const result = pushSubscriptionResponseSchema.parse(await dependencies.maintenancePush.disableSubscription({
          actorUserId,
          endpoint: body.data.endpoint,
        }));
        response.setHeader("Cache-Control", "private, no-store");
        response.status(200).json(result);
      } catch (error) {
        next(error instanceof HttpError ? error : maintenancePushError(error));
      }
    },
  );
  app.get(
    "/api/v1/supervisor/push/public-key",
    protectedRateLimit,
    authenticate,
    async (request, response, next) => {
      try {
        if (!emptyQuerySchema.safeParse(request.query).success) throw new HttpError(400, "bad_request", "The request is invalid.");
        const context = await loadActiveUser(request);
        if (!hasSupervisorBrowserPushAccess(context)) throw new HttpError(403, "forbidden", "Access is denied.");
        const publicKey = dependencies.maintenancePush?.getPublicKey() ?? null;
        response.setHeader("Cache-Control", "private, no-store");
        response.status(200).json({ enabled: publicKey !== null, public_key: publicKey });
      } catch (error) {
        next(error instanceof HttpError ? error : browserPushError(error));
      }
    },
  );
  app.post(
    "/api/v1/supervisor/push/subscriptions",
    protectedRateLimit,
    authenticate,
    async (request, response, next) => {
      try {
        const body = pushSubscriptionBodySchema.safeParse(request.body);
        if (!body.success || !emptyQuerySchema.safeParse(request.query).success) throw new HttpError(400, "bad_request", "The request is invalid.");
        if (!dependencies.maintenancePush) throw new HttpError(503, "service_unavailable", "Notifications are temporarily unavailable.");
        const auth = requireAuthContext(request);
        const context = await loadActiveUser(request);
        if (!hasSupervisorBrowserPushAccess(context)) throw new HttpError(403, "forbidden", "Access is denied.");
        const result = pushSubscriptionResponseSchema.parse(await dependencies.maintenancePush.registerSupervisorSubscription({
          actorUserId: auth.userId,
          endpoint: body.data.endpoint,
          p256dh: body.data.keys.p256dh,
          auth: body.data.keys.auth,
          userAgent: request.header("User-Agent") ?? null,
        }));
        response.setHeader("Cache-Control", "private, no-store");
        response.status(200).json(result);
      } catch (error) {
        next(error instanceof HttpError ? error : browserPushError(error));
      }
    },
  );
  app.delete(
    "/api/v1/supervisor/push/subscriptions",
    protectedRateLimit,
    authenticate,
    async (request, response, next) => {
      try {
        const body = pushSubscriptionDeleteBodySchema.safeParse(request.body);
        if (!body.success || !emptyQuerySchema.safeParse(request.query).success) throw new HttpError(400, "bad_request", "The request is invalid.");
        if (!dependencies.maintenancePush) throw new HttpError(503, "service_unavailable", "Notifications are temporarily unavailable.");
        const auth = requireAuthContext(request);
        const context = await loadActiveUser(request);
        if (!hasSupervisorBrowserPushAccess(context)) throw new HttpError(403, "forbidden", "Access is denied.");
        const result = pushSubscriptionResponseSchema.parse(await dependencies.maintenancePush.disableSubscription({
          actorUserId: auth.userId,
          endpoint: body.data.endpoint,
        }));
        response.setHeader("Cache-Control", "private, no-store");
        response.status(200).json(result);
      } catch (error) {
        next(error instanceof HttpError ? error : browserPushError(error));
      }
    },
  );
  app.post(
    "/api/v1/internal/supervisor-notifications/push/run",
    protectedRateLimit,
    async (request, response, next) => {
      try {
        if (!emptyQuerySchema.safeParse(request.query).success || !emptyQuerySchema.safeParse(request.body ?? {}).success) throw new HttpError(400, "bad_request", "The request is invalid.");
        if (!config.supervisorNotificationSchedulerSecret) throw new HttpError(503, "service_unavailable", "Notification scheduler is not configured.");
        if (!schedulerSecretIsValid(request, config.supervisorNotificationSchedulerSecret)) throw new HttpError(401, "unauthorized", "Access is denied.");
        if (!dependencies.maintenancePush) throw new HttpError(503, "service_unavailable", "Notifications are temporarily unavailable.");
        const result = supervisorPushRunResponseSchema.parse(await dependencies.maintenancePush.notifyDueSupervisorChecklistReminders({
          asOf: dependencies.now?.() ?? new Date(),
        }));
        response.setHeader("Cache-Control", "private, no-store");
        response.status(200).json(result);
      } catch (error) {
        next(error instanceof HttpError ? error : browserPushError(error));
      }
    },
  );
  app.get(
    "/api/v1/maintenance/issues",
    protectedRateLimit,
    async (request, response, next) => {
      const routeStart = performance.now();
      try {
        const contract=maintenanceContract(request);
        if (contract === "phase2") {
          await requireMaintenancePaginationReady();
          const query = maintenanceIssuePageQuerySchema.safeParse(request.query);
          if (!query.success) throw new HttpError(400, "bad_request", "The request is invalid.");
          if (!dependencies.operationalAdmin?.listMaintenanceIssuesPage) {
            throw new HttpError(503, "service_unavailable", "Maintenance pagination is temporarily unavailable.");
          }
          const actor = await loadMaintenanceIssueActor(request);
          if (actor.organizationId && query.data.organization_id && actor.organizationId !== query.data.organization_id) {
            throw new HttpError(403, "forbidden", "Access is denied.");
          }
          const operationalResult = await dependencies.operationalAdmin.listMaintenanceIssuesPage({
            actorUserId: actor.actorUserId,
            accessUserId: actor.accessUserId,
            organizationId: actor.organizationId ?? query.data.organization_id ?? null,
            branchId: query.data.branch_id ?? null,
            locationScope: query.data.location_scope ?? null,
            status: query.data.status ?? null,
            priority: query.data.priority ?? null,
            category: query.data.category ?? null,
            search: query.data.search ?? null,
            dateFrom: query.data.date_from ?? null,
            dateTo: query.data.date_to ?? null,
            cursorCreatedAt: query.data.cursor_created_at ?? null,
            cursorId: query.data.cursor_id ?? null,
            pageSize: query.data.page_size,
            includeCounts: query.data.include_counts,
          });
          const result = maintenanceIssuePageV2ResponseSchema.parse(operationalResult);
          response.setHeader("Cache-Control", "private, no-store");
          response.status(200).json(result);
          return;
        }
        if (!emptyQuerySchema.safeParse(request.query).success) {
          throw new HttpError(400, "bad_request", "The request is invalid.");
        }
        if (!dependencies.operationalAdmin) throw new HttpError(503, "service_unavailable", "Maintenance issues are temporarily unavailable.");
        const actorStart = performance.now();
        const actor = await loadMaintenanceIssueActor(request);
        const actorResolutionMs = Math.round((performance.now() - actorStart) * 100) / 100;
        const timingCollector: MaintenanceIssuesStageTiming = {
          listIssuesRpcMs: 0,
          issueCount: 0,
          attachmentsRpcMs: 0,
          attachmentCount: 0,
          attachmentSigningMs: 0,
          normalizationMs: 0,
        };
        const operationalResult=await dependencies.operationalAdmin.listMaintenanceIssues({
          ...actor,
          contract,
          timingCollector,
        });
        const normStart = performance.now();
        const result = contract==="phase1"
          ? maintenanceIssueListResponseSchema.parse(operationalResult)
          : maintenanceIssueLegacyListResponseSchema.parse(operationalResult);
        timingCollector.normalizationMs += performance.now() - normStart;
        const totalMs = Math.round((performance.now() - routeStart) * 100) / 100;
        const diagnosticPayload: MaintenanceIssuesTimingDiagnostics = {
          requestId: typeof request.id === "string" ? request.id : null,
          actorResolutionMs,
          listIssuesRpcMs: timingCollector.listIssuesRpcMs,
          issueCount: timingCollector.issueCount,
          attachmentsRpcMs: timingCollector.attachmentsRpcMs,
          attachmentCount: timingCollector.attachmentCount,
          attachmentSigningMs: timingCollector.attachmentSigningMs,
          normalizationMs: Math.round(timingCollector.normalizationMs * 100) / 100,
          totalMs,
        };
        try {
          console.info(`MAINTENANCE_ISSUES_TIMING ${JSON.stringify(diagnosticPayload)}`);
        } catch {
          /* Diagnostics must never affect a request. */
        }
        response.setHeader("Cache-Control", "private, no-store");
        response.status(200).json(result);
      } catch (error) {
        next(error instanceof HttpError ? error : operationalMaintenanceIssueError(error));
      }
    },
  );
  app.get(
    "/api/v1/maintenance/issues/:issueId",
    protectedRateLimit,
    async (request, response, next) => {
      try {
        const issueId = z.uuid().safeParse(request.params.issueId);
        const query = z.object({ organization_id: z.uuid().optional() }).strict().safeParse(request.query);
        if (!issueId.success || !query.success) throw new HttpError(400, "bad_request", "The request is invalid.");
        await requireMaintenancePaginationReady();
        if (!dependencies.operationalAdmin?.getMaintenanceIssueDetail) {
          throw new HttpError(503, "service_unavailable", "Maintenance issues are temporarily unavailable.");
        }
        const actor = await loadMaintenanceIssueActor(request);
        if (actor.organizationId && query.data.organization_id && actor.organizationId !== query.data.organization_id) {
          throw new HttpError(403, "forbidden", "Access is denied.");
        }
        const operationalResult = await dependencies.operationalAdmin.getMaintenanceIssueDetail({
          actorUserId: actor.actorUserId,
          accessUserId: actor.accessUserId,
          organizationId: actor.organizationId ?? query.data.organization_id ?? null,
          issueId: issueId.data,
        });
        const result = maintenanceIssueDetailResponseSchema.parse(operationalResult);
        response.setHeader("Cache-Control", "private, no-store");
        response.status(200).json(result);
      } catch (error) {
        next(error instanceof HttpError ? error : operationalMaintenanceIssueError(error));
      }
    },
  );
  app.get(
    "/api/v1/maintenance/issues/:issueId/photos/:attachmentId/read-url",
    protectedRateLimit,
    async (request, response, next) => {
      try {
        const issueId = z.uuid().safeParse(request.params.issueId);
        const attachmentId = z.uuid().safeParse(request.params.attachmentId);
        const query = z.object({ organization_id: z.uuid().optional() }).strict().safeParse(request.query);
        if (!issueId.success || !attachmentId.success || !query.success) throw new HttpError(400, "bad_request", "The request is invalid.");
        await requireMaintenancePaginationReady();
        if (!dependencies.operationalAdmin?.createMaintenanceIssueAttachmentReadUrl) {
          throw new HttpError(503, "service_unavailable", "The attachment is unavailable.");
        }
        const actor = await loadMaintenanceIssueActor(request);
        if (actor.organizationId && query.data.organization_id && actor.organizationId !== query.data.organization_id) {
          throw new HttpError(403, "forbidden", "Access is denied.");
        }
        const result = receiptReadUrlResponseSchema.parse(await dependencies.operationalAdmin.createMaintenanceIssueAttachmentReadUrl({
          actorUserId: actor.actorUserId,
          accessUserId: actor.accessUserId,
          organizationId: actor.organizationId ?? query.data.organization_id ?? null,
          issueId: issueId.data,
          attachmentId: attachmentId.data,
        }));
        response.setHeader("Cache-Control", "private, no-store");
        response.setHeader("X-Content-Type-Options", "nosniff");
        response.status(200).json(result);
      } catch (error) {
        next(error instanceof HttpError ? error : operationalMaintenanceAttachmentReadError(error));
      }
    },
  );
  app.patch(
    "/api/v1/maintenance/issues/:issueId",
    protectedRateLimit,
    maintenanceIssuePhotoRawBody,
    async (request, response, next) => {
      try {
        const issueId = z.uuid().safeParse(request.params.issueId);
        let rawPayload: unknown = request.body;
        let repairPhotos: Array<{ bytes: Buffer; mimeType: z.infer<typeof maintenanceIssuePhotoMime>; originalName: string }> = [];
        if (Buffer.isBuffer(request.body)) {
          if (request.header("Content-Type")?.split(";")[0]?.trim().toLowerCase() !== "application/vnd.maintenance-issue+json") {
            throw new HttpError(400, "bad_request", "The request is invalid.");
          }
          let decoded: unknown;
          try {
            decoded = JSON.parse(request.body.toString("utf8"));
          } catch {
            throw new HttpError(400, "bad_request", "The request is invalid.");
          }
          const envelope = maintenanceIssueUpdateEnvelopeSchema.safeParse(decoded);
          if (!envelope.success) throw new HttpError(400, "bad_request", "The request is invalid.");
          rawPayload = envelope.data.issue;
          const uploadedRepairPhotos = envelope.data.repair_photos ?? (envelope.data.repair_photo ? [envelope.data.repair_photo] : []);
          repairPhotos = uploadedRepairPhotos.map((photo, index) => ({
            bytes: Buffer.from(photo.content_base64, "base64"),
            mimeType: photo.mime_type,
            originalName: photo.original_name?.trim() || `after-repair-photo-${index + 1}`,
          }));
        }
        const updateRequest = parseMaintenanceIssueUpdateRequest(rawPayload);
        if (!issueId.success || !updateRequest || !emptyQuerySchema.safeParse(request.query).success) {
          throw new HttpError(400, "bad_request", "The request is invalid.");
        }
        const responseContract=maintenanceMutationContract(request);
        if(responseContract!==updateRequest.contract)throw new HttpError(400,"bad_request","The Maintenance request contract is inconsistent.");
        if (updateRequest.data.status === "resolved" && repairPhotos.length === 0) {
          throw new HttpError(422, "unprocessable_entity", "Photo required to resolve this issue.");
        }
        if (!dependencies.operationalAdmin) throw new HttpError(503, "service_unavailable", "Maintenance issues are temporarily unavailable.");
        const actor = await loadMaintenanceIssueActor(request);
        const commonInput = {
          actorUserId: actor.actorUserId,
          accessUserId: actor.accessUserId,
          issueId: issueId.data,
          status: updateRequest.data.status,
          note: updateRequest.data.note,
          responsiblePersonName: updateRequest.data.responsible_person_name,
          repairPhotos,
        };
        // Temporary rollout bridge: absence means the old HTTP contract; malformed Phase 1 fields never reach this path.
        const operationalResult = updateRequest.contract === "phase1"
          ? await dependencies.operationalAdmin.updateMaintenanceIssue({
              ...commonInput,
              contract: "phase1",
              expectedRevision: updateRequest.data.expected_revision,
              plannedRepairDate: updateRequest.data.planned_repair_date,
              plannedRepairChangeReason: updateRequest.data.planned_repair_change_reason,
              diagnostics:{requestId:request.id,action:"update_status",expectedRevision:updateRequest.data.expected_revision,log:logMaintenanceIssueDiagnostic},
            })
          : await dependencies.operationalAdmin.updateMaintenanceIssue({ ...commonInput, contract: "legacy", diagnostics:{requestId:request.id,action:"update_status",log:logMaintenanceIssueDiagnostic} });
        const result = updateRequest.contract === "phase1"
          ? maintenanceIssueMutationResponseSchema.parse(operationalResult)
          : maintenanceIssueLegacyMutationResponseSchema.parse(operationalResult);
        response.setHeader("Cache-Control", "private, no-store");
        response.status(200).json(result);
      } catch (error) {
        next(error instanceof HttpError ? error : operationalMaintenanceIssueError(error));
      }
    },
  );
  app.post(
    "/api/v1/checklists/daily-audit/verify",
    protectedRateLimit, authenticate, pinVerificationRateLimit, async (request, response, next) => {
      try {
        const body = pinVerifySchema.safeParse(request.body);
        if (!body.success) throw new HttpError(400, "bad_request", "Unable to verify Daily Audit access.");
        const auth = requireAuthContext(request);
        const context = await loadActiveUser(request);
        if (context.must_change_password) throw new HttpError(403, "forbidden", "Unable to verify Daily Audit access.");
        const pinAdmin = dependencies.dailyAuditPinAdmin;
        const issueGrant = dependencies.pinCrypto.issueGrant;
        const issueManagerGrant = dependencies.pinCrypto.issueManagerGrant;
        if (!pinAdmin || !issueGrant || !issueManagerGrant) throw new HttpError(503, "service_unavailable", "Unable to verify Daily Audit access.");
        if (pinAdmin.listAccessUserCredentials) {
          let manualCredentials: DailyAuditAccessUserCredential[] = [];
          try {
            manualCredentials = await pinAdmin.listAccessUserCredentials(auth.userId, body.data.branch_id);
          } catch {
            throw new HttpError(403, "forbidden", "Unable to verify Daily Audit access.");
          }
          for (const credential of manualCredentials) {
            if (await dependencies.pinCrypto.verify(body.data.pin, credential)) {
              const grant = dependencies.pinCrypto.issueManualDailyAuditGrant
                ? dependencies.pinCrypto.issueManualDailyAuditGrant({actorUserId:auth.userId,organizationId:credential.organization_id,originalBranchId:body.data.branch_id,auditorId:credential.access_user_id,auditorDisplayName:credential.display_name,credentialVersion:credential.credential_version})
                : issueGrant(auth.userId, body.data.branch_id, credential.credential_version);
              response.setHeader("Cache-Control", "private, no-store");
              response.setHeader("Set-Cookie", serializeDailyAuditGrantCookie(grant, config.nodeEnv, 300));
              response.status(200).json({ verified: true, expires_in: 300 });
              return;
            }
          }
        }
        let credentials: ManagerPinCredential[] = [];
        try {
          credentials = await pinAdmin.listCredentials(auth.userId, body.data.branch_id);
        } catch {
          throw new HttpError(403, "forbidden", "Unable to verify Daily Audit access.");
        }
        let matched = null;
        for (const credential of credentials) {
          if (await dependencies.pinCrypto.verify(body.data.pin, credential)) {
            matched = credential;
            break;
          }
        }
        if (!matched) {
          throw new HttpError(403, "forbidden", "Unable to verify Daily Audit access.");
        }
        await pinAdmin.recordGrant({ actorUserId: auth.userId, branchId: body.data.branch_id,
          managerUserId: matched.manager_user_id, credentialVersion: matched.credential_version });
        const grant = dependencies.pinCrypto.issueOrganizationManagerDailyAuditGrant
          ? dependencies.pinCrypto.issueOrganizationManagerDailyAuditGrant({
              actorUserId: auth.userId,
              organizationId: matched.organization_id,
              originalBranchId: body.data.branch_id,
              auditorId: matched.manager_user_id,
              auditorDisplayName: matched.display_name,
              credentialVersion: matched.credential_version,
            })
          : issueManagerGrant(auth.userId, body.data.branch_id, matched.organization_id,
              matched.manager_user_id, matched.credential_version);
        response.setHeader("Cache-Control", "private, no-store");
        response.setHeader("Set-Cookie", serializeDailyAuditGrantCookie(grant, config.nodeEnv, 300));
        response.status(200).json({ verified: true, expires_in: 300 });
      } catch (error) {
        response.setHeader("Set-Cookie", serializeDailyAuditGrantCookie("", config.nodeEnv, 0));
        next(error instanceof HttpError ? error : new HttpError(503, "service_unavailable", "Unable to verify Daily Audit access."));
      }
    },
  );

  app.get(
    "/api/v1/me",
    protectedRateLimit,
    authenticate,
    async (request, response, next) => {
      try {
        response.status(200).json(await loadActiveUser(request));
      } catch (error) {
        next(error);
      }
    },
  );

  app.post(
    "/api/v1/account/change-password",
    passwordChangeRateLimit,
    authenticate,
    async (request, response, next) => {
      try {
        const body = passwordChangeBodySchema.safeParse(request.body);
        if (!body.success) {
          throw new HttpError(400, "bad_request", "The request is invalid.");
        }

        const auth = requireAuthContext(request);
        const context = await loadActiveUser(request);
        if (!context.must_change_password) {
          throw new HttpError(403, "forbidden", "Access is denied.");
        }

        let verified = false;
        try {
          verified = await dependencies.passwordChange.verifyCurrent(
            auth.email,
            body.data.current_password,
          );
        } catch {
          throw new HttpError(
            503,
            "service_unavailable",
            "The service is unavailable.",
          );
        }
        if (!verified) {
          throw new HttpError(
            400,
            "bad_request",
            "Unable to change the password. Check the current password and try again.",
          );
        }

        try {
          await dependencies.passwordChange.updatePassword(
            auth.userId,
            body.data.new_password,
          );
        } catch {
          throw new HttpError(
            503,
            "service_unavailable",
            "The service is unavailable.",
          );
        }

        try {
          await dependencies.passwordChange.finalize(auth.userId);
        } catch {
          if (config.nodeEnv !== "test") {
            console.error("Password change finalization failed", {
              requestId: request.id,
              userId: auth.userId,
              stage: "database_finalization",
            });
            request.safeFailureLogged = true;
          }
          throw new HttpError(
            503,
            "service_unavailable",
            "The password change could not be completed. Retry using your latest password.",
          );
        }

        response.setHeader("Cache-Control", "private, no-store");
        response.status(200).json({ success: true });
      } catch (error) {
        next(error);
      }
    },
  );

  app.get(
    "/api/v1/management/organizations/:organizationId/branding",
    protectedRateLimit,
    authenticate,
    async (request, response, next) => {
      try {
        const organizationId = organizationIdSchema.safeParse(request.params.organizationId);
        if (!organizationId.success || !emptyQuerySchema.safeParse(request.query).success) {
          throw new HttpError(400, "bad_request", "The request is invalid.");
        }
        const auth = requireAuthContext(request);
        const context = await loadActiveUser(request);
        if (context.must_change_password) {
          throw new HttpError(403, "forbidden", "Access is denied.");
        }
        if (!dependencies.brandingService) throw new HttpError(503, "service_unavailable", "Branding storage is temporarily unavailable.");
        const branding = await dependencies.brandingService.getManagementOrganizationBranding(auth.userId, organizationId.data);
        response.setHeader("Cache-Control", "private, no-store");
        response.setHeader("X-Content-Type-Options", "nosniff");
        response.status(200).json({ branding });
      } catch (error) {
        next(error instanceof HttpError ? error : brandingError(error));
      }
    },
  );

  app.get(
    "/api/v1/management/organizations/:organizationId/branches",
    protectedRateLimit,
    authenticate,
    async (request, response, next) => {
      try {
        const organizationId = organizationIdSchema.safeParse(request.params.organizationId);
        if (!organizationId.success) throw new HttpError(400, "bad_request", "The request is invalid.");
        const auth = requireAuthContext(request);
        const context = await loadActiveUser(request);
        if (context.must_change_password) throw new HttpError(403, "forbidden", "Access is denied.");
        const allowed = await auth.userContext.hasOrganizationManagerAccess(auth.userId, organizationId.data);
        if (!allowed) throw new HttpError(403, "forbidden", "Access is denied.");
        const branches = await auth.userContext.listActiveBranches(organizationId.data);
        if (config.nodeEnv !== "test") console.info("Managed active branches returned", {
          requestId: request.id, stage: "express_response", category: "success", status: 200,
          organizationId: organizationId.data, branchCount: branches.length,
        });
        response.setHeader("Cache-Control", "private, no-store");
        response.status(200).json({ branches });
      } catch (error) {
        if (error instanceof HttpError) next(error);
        else next(new HttpError(503, "service_unavailable", "The service is unavailable."));
      }
    },
  );

  app.post(
    "/api/v1/management/organizations/:organizationId/branches",
    protectedRateLimit,
    authenticate,
    async (request, response, next) => {
      try {
        const organizationId = organizationIdSchema.safeParse(request.params.organizationId);
        const body = createBranchBodySchema.safeParse(request.body);
        if (!organizationId.success || !body.success || !emptyQuerySchema.safeParse(request.query).success) {
          throw new HttpError(400, "bad_request", "The request is invalid.");
        }
        const auth = requireAuthContext(request);
        const context = await loadActiveUser(request);
        if (context.must_change_password || !dependencies.managementAdmin.createBranch) throw new HttpError(403, "forbidden", "Access is denied.");
        const allowed = await auth.userContext.hasOrganizationManagerAccess(auth.userId, organizationId.data);
        if (!allowed) throw new HttpError(403, "forbidden", "Access is denied.");
        const branch = await dependencies.managementAdmin.createBranch({
          actorUserId: auth.userId,
          organizationId: organizationId.data,
          name: body.data.name,
          nameAr: body.data.name_ar,
          code: body.data.code,
          city: body.data.city,
          area: body.data.area,
          address: body.data.address,
          timezone: body.data.timezone,
          countryCode: body.data.country_code,
          active: body.data.active,
        });
        response.setHeader("Cache-Control", "private, no-store");
        response.status(201).json({ branch });
      } catch (error) {
        if (error instanceof HttpError) next(error);
        else if (error instanceof AdminConflictError) next(new HttpError(409, "conflict", "A branch with this name already exists."));
        else if (error instanceof AdminInputError) next(new HttpError(422, "unprocessable_entity", "Enter valid branch details."));
        else if (error instanceof AdminAccessError) next(new HttpError(403, "forbidden", "Access is denied."));
        else next(new HttpError(503, "service_unavailable", "The service is unavailable."));
      }
    },
  );

  app.get(
    "/api/v1/management/organizations/:organizationId/users",
    protectedRateLimit,
    authenticate,
    async (request, response, next) => {
      try {
        const organizationId = organizationIdSchema.safeParse(request.params.organizationId);
        const query = userListQuerySchema.safeParse(request.query);
        if (!organizationId.success || !query.success) throw new HttpError(400, "bad_request", "The request is invalid.");
        const auth = requireAuthContext(request);
        const context = await loadActiveUser(request);
        if (context.must_change_password) throw new HttpError(403, "forbidden", "Access is denied.");
        const allowed = await auth.userContext.hasOrganizationManagerAccess(auth.userId, organizationId.data);
        if (!allowed) throw new HttpError(403, "forbidden", "Access is denied.");
        const result = await dependencies.managementAdmin.listUsers({
          actorUserId: auth.userId,
          organizationId: organizationId.data,
          page: query.data.page,
          pageSize: query.data.page_size,
          search: query.data.search || undefined,
          role: query.data.role,
          branchId: query.data.branch_id,
          lifecycle: query.data.lifecycle,
        });
        response.setHeader("Cache-Control", "private, no-store");
        response.status(200).json({
          users: result.users,
          pagination: { page: query.data.page, page_size: query.data.page_size, total: result.total },
        });
      } catch (error) {
        if (error instanceof HttpError) next(error);
        else next(new HttpError(503, "service_unavailable", "The service is unavailable."));
      }
    },
  );

  app.post(
    "/api/v1/management/organizations/:organizationId/users",
    protectedRateLimit,
    authenticate,
    async (request, response, next) => {
      try {
        const organizationId = organizationIdSchema.safeParse(
          request.params.organizationId,
        );
        const body = baseProvisioningBodySchema.safeParse(request.body);
        if (!organizationId.success || !body.success) {
          throw new HttpError(400, "bad_request", "The request is invalid.");
        }
        await loadActiveUser(request);
        throw new HttpError(403, "forbidden", "Access is denied.");
      } catch (error) {
        next(error);
      }
    },
  );

  app.get(
    "/api/v1/management/organizations/:organizationId/access",
    protectedRateLimit,
    authenticate,
    async (request, response, next) => {
      try {
        const organizationId = organizationIdSchema.safeParse(
          request.params.organizationId,
        );
        if (!organizationId.success) {
          throw new HttpError(
            400,
            "bad_request",
            "The request is invalid.",
          );
        }

        const auth = requireAuthContext(request);
        await loadActiveUser(request);

        let allowed = false;
        try {
          allowed = await auth.userContext.hasOrganizationManagerAccess(
            auth.userId,
            organizationId.data,
          );
        } catch {
          throw new HttpError(
            503,
            "service_unavailable",
            "The service is unavailable.",
          );
        }

        if (!allowed) {
          throw new HttpError(403, "forbidden", "Access is denied.");
        }

        response.status(200).json({
          organization_id: organizationId.data,
          role: "organization_manager",
          allowed: true,
        });
      } catch (error) {
        next(error);
      }
    },
  );

  app.get("/api/v1/supervisor/branches/:branchId/team", authenticate, supervisorTeamBootstrapRateLimit,
    async (request, response, next) => {
      try {
        const branchId = branchIdSchema.safeParse(request.params.branchId);
        const query = emptyQuerySchema.safeParse(request.query);
        if (!branchId.success || !query.success) throw new HttpError(400, "bad_request", "The request is invalid.");
        const auth = requireAuthContext(request);
        const context = await loadActiveUser(request);
        if (context.must_change_password) throw new HttpError(403, "forbidden", "Access is denied.");
        if (!dependencies.operationalAdmin) throw new HttpError(503, "service_unavailable", "Branch Team is unavailable.");
        void query;
        const timezone = await dependencies.operationalAdmin.getBranchTimezone(auth.userId, branchId.data);
        const date = branchLocalDate(timezone, dependencies.now?.() ?? new Date());
        const result = await dependencies.operationalAdmin.getSupervisorTeam(auth.userId, branchId.data, date);
        response.setHeader("Cache-Control", "private, no-store");
        response.status(200).json(result);
      } catch (error) {
        if (error instanceof HttpError) next(error);
        else if (error instanceof OperationalAccessError) next(new HttpError(403, "forbidden", "Access is denied."));
        else next(new HttpError(503, "service_unavailable", "Branch Team is unavailable."));
      }
    });

  async function requireSupervisorTeamOnboardingActor(request: Request, branchId: string) {
    const auth = requireAuthContext(request);
    let context: UserContext;
    try {
      context = await loadActiveUser(request);
    } catch (error) {
      if (error instanceof HttpError && error.status === 403) {
        throw new HttpError(403, "ACCESS_DENIED", "Access is denied.");
      }
      throw error;
    }
    if (
      context.disabled
      || context.must_change_password
      || context.managed_organizations.length > 0
      || !context.branches.some((branch) => branch.id === branchId && branch.role === "branch_manager")
    ) {
      throw new HttpError(403, "ACCESS_DENIED", "Access is denied.");
    }
    return { auth, context };
  }

  function mapSupervisorTeamOnboardingError(error: unknown, fallbackMessage: string): HttpError {
    if (error instanceof HttpError) return error;
    if (error instanceof OperationalTeamAlreadyAssignedError) {
      return new HttpError(409, "TEAM_ALREADY_ASSIGNED", "An Employee Team is already assigned to this supervisor for this branch.");
    }
    if (error instanceof OperationalTeamNameConflictError) {
      return new HttpError(409, "TEAM_NAME_CONFLICT", "An active Employee Team with this name already exists in this branch.");
    }
    if (error instanceof OperationalIdempotencyConflictError) {
      return new HttpError(409, "IDEMPOTENCY_CONFLICT", "This team creation request conflicts with a previous request using the same idempotency key.");
    }
    if (error instanceof OperationalConflictError) {
      return new HttpError(409, "TEAM_NAME_CONFLICT", "Employee Team request conflicts with current branch state.");
    }
    if (error instanceof OperationalInputError) {
      return new HttpError(422, "INVALID_INPUT", "Enter a valid Employee Team request.");
    }
    if (error instanceof OperationalAccessError) {
      return new HttpError(403, "ACCESS_DENIED", "Access is denied.");
    }
    return new HttpError(503, "service_unavailable", fallbackMessage);
  }

  app.get("/api/v1/supervisor/branches/:branchId/team-onboarding", protectedRateLimit, authenticate,
    async (request, response, next) => {
      try {
        const branchId = branchIdSchema.safeParse(request.params.branchId);
        const query = emptyQuerySchema.safeParse(request.query);
        if (!branchId.success || !query.success) {
          throw new HttpError(400, "INVALID_INPUT", "The request is invalid.");
        }
        const { auth } = await requireSupervisorTeamOnboardingActor(request, branchId.data);
        if (!dependencies.operationalAdmin?.getSupervisorTeamOnboardingState) {
          throw new HttpError(403, "ACCESS_DENIED", "Access is denied.");
        }
        const stateResult = await dependencies.operationalAdmin.getSupervisorTeamOnboardingState({
          actorUserId: auth.userId,
          branchIds: [branchId.data],
        });
        const match = stateResult.states.find((item) => item.branch_id === branchId.data) ?? null;
        const payload = supervisorTeamOnboardingStateResponseSchema.parse({
          branch_id: branchId.data,
          onboarding_choice: match?.onboarding_choice ?? null,
          selected_at: match?.selected_at ?? null,
        });
        response.setHeader("Cache-Control", "private, no-store");
        response.status(200).json(payload);
      } catch (error) {
        next(mapSupervisorTeamOnboardingError(error, "Unable to load Employee Team onboarding state right now."));
      }
    });

  app.post("/api/v1/supervisor/branches/:branchId/team-onboarding/wait", protectedRateLimit, authenticate,
    async (request, response, next) => {
      try {
        const branchId = branchIdSchema.safeParse(request.params.branchId);
        const body = setSupervisorTeamOnboardingWaitBodySchema.safeParse(request.body);
        if (!branchId.success || !body.success) {
          throw new HttpError(400, "INVALID_INPUT", "The request is invalid.");
        }
        const { auth } = await requireSupervisorTeamOnboardingActor(request, branchId.data);
        if (!dependencies.operationalAdmin?.setSupervisorTeamOnboardingWaiting) {
          throw new HttpError(403, "ACCESS_DENIED", "Access is denied.");
        }
        const payload = supervisorTeamOnboardingStateResponseSchema.parse(
          await dependencies.operationalAdmin.setSupervisorTeamOnboardingWaiting({
            actorUserId: auth.userId,
            branchId: branchId.data,
          }),
        );
        response.setHeader("Cache-Control", "private, no-store");
        response.status(200).json(payload);
      } catch (error) {
        next(mapSupervisorTeamOnboardingError(error, "Unable to save Employee Team waiting state right now."));
      }
    });

  app.post("/api/v1/supervisor/branches/:branchId/operational-teams", protectedRateLimit, authenticate,
    async (request, response, next) => {
      try {
        const branchId = branchIdSchema.safeParse(request.params.branchId);
        const body = createSupervisorOwnedTeamBodySchema.safeParse(request.body);
        if (!branchId.success || !body.success) {
          throw new HttpError(400, "INVALID_INPUT", "The request is invalid.");
        }
        const { auth } = await requireSupervisorTeamOnboardingActor(request, branchId.data);
        const createTeamV2 = dependencies.operationalAdmin?.createSupervisorOwnedOperationalTeamV2;
        const createTeamLegacy = dependencies.operationalAdmin?.createSupervisorOwnedOperationalTeam;
        if (!createTeamV2 && (!createTeamLegacy || body.data.idempotency_key)) {
          throw new HttpError(403, "ACCESS_DENIED", "Access is denied.");
        }
        const created = createTeamV2
          ? await createTeamV2({
            actorUserId: auth.userId,
            branchId: branchId.data,
            name: body.data.name,
            idempotencyKey: body.data.idempotency_key ?? null,
          })
          : await createTeamLegacy!({
            actorUserId: auth.userId,
            branchId: branchId.data,
            name: body.data.name,
          });
        const result = supervisorOwnedTeamResponseSchema.parse(created);
        response.setHeader("Cache-Control", "private, no-store");
        response.status(201).json(result);
      } catch (error) {
        next(mapSupervisorTeamOnboardingError(error, "Unable to create Employee Team right now."));
      }
    });

  app.post("/api/v1/supervisor/branches/:branchId/operational-staff", protectedRateLimit, authenticate,
    async (request, response, next) => {
      try {
        const branchId = branchIdSchema.safeParse(request.params.branchId);
        const body = createOperationalStaffBodySchema.safeParse(request.body);
        if (!branchId.success || !body.success) throw new HttpError(400, "bad_request", "The request is invalid.");
        const auth = requireAuthContext(request);
        const context = await loadActiveUser(request);
        if (context.must_change_password || !dependencies.operationalAdmin) throw new HttpError(403, "forbidden", "Access is denied.");
        const result = await dependencies.operationalAdmin.createStaff({
          actorUserId: auth.userId, branchId: branchId.data, operationalTeamId: body.data.operational_team_id,
          displayName: body.data.display_name,
          companyName: body.data.company_name,
          staffCode: body.data.staff_code,
          countryCode: body.data.country_code,
          iqamaNumber: body.data.iqama_number,
          iqamaExpiryDate: body.data.iqama_expiry_date,
          phoneNumber: body.data.phone_number,
          email: body.data.email,
          roles: [body.data.primary_role, ...(body.data.secondary_role ? [body.data.secondary_role] : [])],
        });
        response.status(201).json(result);
      } catch (error) {
        next(error instanceof HttpError ? error : error instanceof OperationalDuplicateStaffCodeError
          ? new HttpError(409, "duplicate_employee_code", "Employee code already exists for this organization.")
          : error instanceof OperationalConflictError
          ? new HttpError(409, "conflict", "The requested change conflicts with current team data.")
          : new HttpError(403, "forbidden", "Access is denied."));
      }
    });

  app.post("/api/v1/supervisor/branches/:branchId/operational-staff/import-preview", protectedRateLimit, authenticate,
    async (request, response, next) => {
      try {
        const branchId = branchIdSchema.safeParse(request.params.branchId);
        const body = createOperationalStaffImportPreviewBodySchema.safeParse(request.body);
        if (!branchId.success || !body.success) throw new HttpError(400, "bad_request", "The request is invalid.");
        const auth = requireAuthContext(request);
        const context = await loadActiveUser(request);
        if (context.must_change_password || !dependencies.operationalAdmin?.createStaffImportPreview) throw new HttpError(403, "forbidden", "Access is denied.");
        const result = await dependencies.operationalAdmin.createStaffImportPreview({
          actorUserId: auth.userId,
          branchId: branchId.data,
          operationalTeamId: body.data.operational_team_id,
          rows: body.data.rows,
        });
        response.status(201).json(result);
      } catch (error) {
        next(error instanceof HttpError ? error : error instanceof OperationalDuplicateStaffCodeError
          ? new HttpError(409, "duplicate_employee_code", "Employee code already exists for this organization.")
          : error instanceof OperationalInputError
          ? new HttpError(400, "bad_request", "The request is invalid.")
          : new HttpError(403, "forbidden", "Access is denied."));
      }
    });

  app.post("/api/v1/supervisor/branches/:branchId/operational-staff/import-confirm", protectedRateLimit, authenticate,
    async (request, response, next) => {
      try {
        const branchId = branchIdSchema.safeParse(request.params.branchId);
        const body = confirmOperationalStaffImportBodySchema.safeParse(request.body);
        if (!branchId.success || !body.success) throw new HttpError(400, "bad_request", "The request is invalid.");
        const auth = requireAuthContext(request);
        const context = await loadActiveUser(request);
        if (context.must_change_password || !dependencies.operationalAdmin?.confirmStaffImport) throw new HttpError(403, "forbidden", "Access is denied.");
        response.status(200).json(await dependencies.operationalAdmin.confirmStaffImport({
          actorUserId: auth.userId,
          branchId: branchId.data,
          operationalTeamId: body.data.operational_team_id,
          previewToken: body.data.preview_token,
        }));
      } catch (error) {
        next(error instanceof HttpError ? error : error instanceof OperationalDuplicateStaffCodeError
          ? new HttpError(409, "duplicate_employee_code", "Employee code already exists for this organization.")
          : error instanceof OperationalInputError
          ? new HttpError(400, "bad_request", "The request is invalid.")
          : new HttpError(403, "forbidden", "Access is denied."));
      }
    });

  app.patch("/api/v1/supervisor/branches/:branchId/operational-staff/:staffId", protectedRateLimit, authenticate,
    async (request, response, next) => {
      try {
        const branchId = branchIdSchema.safeParse(request.params.branchId);
        const staffId = staffIdSchema.safeParse(request.params.staffId);
        const body = updateOperationalStaffBodySchema.safeParse(request.body);
        if (!branchId.success || !staffId.success || !body.success) throw new HttpError(400, "bad_request", "The request is invalid.");
        const auth = requireAuthContext(request);
        const context = await loadActiveUser(request);
        if (context.must_change_password || !dependencies.operationalAdmin) throw new HttpError(403, "forbidden", "Access is denied.");
        const result = await dependencies.operationalAdmin.updateStaff({
          actorUserId: auth.userId, branchId: branchId.data, staffId: staffId.data,
          displayName: body.data.display_name, companyName: body.data.company_name, staffCode: body.data.staff_code,
          countryCode: body.data.country_code,
          iqamaNumber: body.data.iqama_number,
          iqamaExpiryDate: body.data.iqama_expiry_date,
          phoneNumber: body.data.phone_number,
          email: body.data.email,
          employmentStatus: body.data.employment_status,
          roles: [body.data.primary_role, ...(body.data.secondary_role ? [body.data.secondary_role] : [])],
        });
        response.status(200).json(result);
      } catch (error) {
        next(error instanceof HttpError ? error : error instanceof OperationalDuplicateStaffCodeError
          ? new HttpError(409, "duplicate_employee_code", "Employee code already exists for this organization.")
          : error instanceof OperationalConflictError
          ? new HttpError(409, "conflict", "The requested change conflicts with current team data.")
          : new HttpError(403, "forbidden", "Access is denied."));
      }
    });

  app.put("/api/v1/supervisor/branches/:branchId/operational-staff/:staffId/duty-status", protectedRateLimit, authenticate,
    async (request, response, next) => {
      try {
        const branchId = branchIdSchema.safeParse(request.params.branchId);
        const staffId = staffIdSchema.safeParse(request.params.staffId);
        const body = dutyStatusBodySchema.safeParse(request.body);
        if (!branchId.success || !staffId.success || !body.success) throw new HttpError(400, "bad_request", "The request is invalid.");
        const auth = requireAuthContext(request);
        const context = await loadActiveUser(request);
        if (context.must_change_password || !dependencies.operationalAdmin) throw new HttpError(403, "forbidden", "Access is denied.");
        const timezone = await dependencies.operationalAdmin.getBranchTimezone(auth.userId, branchId.data);
        const date = branchLocalDate(timezone, dependencies.now?.() ?? new Date());
        response.status(200).json(await dependencies.operationalAdmin.setDuty({
          actorUserId: auth.userId, branchId: branchId.data, staffId: staffId.data,
          date, status: body.data.duty_status,
        }));
      } catch (error) {
        next(error instanceof HttpError ? error : new HttpError(403, "forbidden", "Access is denied."));
      }
    });

  app.put("/api/v1/supervisor/branches/:branchId/operational-staff/:staffId/team", protectedRateLimit, authenticate,
    async (request, response, next) => {
      try {
        const branchId = branchIdSchema.safeParse(request.params.branchId);
        const staffId = staffIdSchema.safeParse(request.params.staffId);
        const body = moveOperationalStaffBodySchema.safeParse(request.body);
        if (!branchId.success || !staffId.success || !body.success) throw new HttpError(400, "bad_request", "The request is invalid.");
        const auth = requireAuthContext(request);
        const context = await loadActiveUser(request);
        if (context.must_change_password || !dependencies.operationalAdmin?.moveStaff) throw new HttpError(403, "forbidden", "Access is denied.");
        response.status(200).json(await dependencies.operationalAdmin.moveStaff({
          actorUserId: auth.userId,
          branchId: branchId.data,
          staffId: staffId.data,
          expectedAssignmentId: body.data.expected_assignment_id,
          operationalTeamId: body.data.operational_team_id,
          scheduledMoveContract: body.data.scheduled_move_contract,
        }));
      } catch (error) {
        next(error instanceof HttpError ? error : error instanceof OperationalConflictError
          ? new HttpError(409, "conflict", "The requested change conflicts with current team data.")
          : error instanceof OperationalAccessError
            ? new HttpError(403, "forbidden", "Access is denied.")
            : error instanceof OperationalInputError
              ? new HttpError(422, "unprocessable_entity", "The requested team move is invalid.")
              : new HttpError(503, "service_unavailable", "Unable to move this employee right now."));
      }
    });

  app.post("/api/v1/supervisor/branches/:branchId/operational-staff/:staffId/scheduled-team-moves/:moveId/cancel", protectedRateLimit, authenticate,
    async (request, response, next) => {
      try {
        const branchId = branchIdSchema.safeParse(request.params.branchId);
        const staffId = staffIdSchema.safeParse(request.params.staffId);
        const moveId = z.uuid().safeParse(request.params.moveId);
        const body = cancelScheduledTeamMoveBodySchema.safeParse(request.body);
        if (!branchId.success || !staffId.success || !moveId.success || !body.success) {
          throw new HttpError(400, "bad_request", "The request is invalid.");
        }
        const auth = requireAuthContext(request);
        const context = await loadActiveUser(request);
        if (context.must_change_password || !dependencies.operationalAdmin?.cancelScheduledStaffMove) {
          throw new HttpError(403, "forbidden", "Access is denied.");
        }
        response.status(200).json(await dependencies.operationalAdmin.cancelScheduledStaffMove({
          actorUserId: auth.userId,
          branchId: branchId.data,
          staffId: staffId.data,
          expectedAssignmentId: body.data.expected_assignment_id,
          scheduledMoveId: moveId.data,
        }));
      } catch (error) {
        next(error instanceof HttpError ? error : error instanceof OperationalConflictError
          ? new HttpError(409, "conflict", "This scheduled move is no longer pending.")
          : error instanceof OperationalAccessError
            ? new HttpError(403, "forbidden", "Access is denied.")
            : error instanceof OperationalInputError
              ? new HttpError(422, "unprocessable_entity", "The cancellation request is invalid.")
              : new HttpError(503, "service_unavailable", "Unable to cancel this scheduled move right now."));
      }
    });

  app.get("/api/v1/supervisor/branches/:branchId/operational-staff/:staffId/transfer-destinations", protectedRateLimit, authenticate,
    async (request, response, next) => {
      try {
        const branchId = branchIdSchema.safeParse(request.params.branchId);
        const staffId = staffIdSchema.safeParse(request.params.staffId);
        const query = transferDestinationsQuerySchema.safeParse(request.query);
        if (!branchId.success || !staffId.success || !query.success) throw new HttpError(400, "bad_request", "The request is invalid.");
        const auth = requireAuthContext(request);
        const context = await loadActiveUser(request);
        const sourceBranch = context.branches.find((branch) => branch.id === branchId.data);
        if (context.must_change_password || !sourceBranch || !dependencies.operationalAdmin?.listStaffTransferDestinations) throw new HttpError(403, "forbidden", "Access is denied.");
        response.status(200).json(await dependencies.operationalAdmin.listStaffTransferDestinations({
          actorUserId: auth.userId,
          sourceBranchId: branchId.data,
          staffId: staffId.data,
          expectedAssignmentId: query.data.expected_assignment_id,
        }));
      } catch (error) {
        next(error instanceof HttpError ? error : error instanceof OperationalInputError
          ? new HttpError(400, "bad_request", "The request is invalid.")
          : error instanceof OperationalAccessError
            ? new HttpError(403, "forbidden", "Access is denied.")
            : new HttpError(503, "service_unavailable", "Transfer destinations are temporarily unavailable."));
      }
    });

  app.post("/api/v1/supervisor/branches/:branchId/operational-staff/:staffId/branch-transfer", protectedRateLimit, authenticate,
    async (request, response, next) => {
      try {
        const branchId = branchIdSchema.safeParse(request.params.branchId);
        const staffId = staffIdSchema.safeParse(request.params.staffId);
        const body = branchTransferBodySchema.safeParse(request.body);
        if (!branchId.success || !staffId.success || !body.success) throw new HttpError(400, "bad_request", "The request is invalid.");
        const auth = requireAuthContext(request);
        const context = await loadActiveUser(request);
        const sourceBranch = context.branches.find((branch) => branch.id === branchId.data);
        if (context.must_change_password || !sourceBranch || !dependencies.operationalAdmin?.transferStaffBranch) throw new HttpError(403, "forbidden", "Access is denied.");
        response.status(200).json(await dependencies.operationalAdmin.transferStaffBranch({
          actorUserId: auth.userId,
          organizationId: sourceBranch.organization_id,
          sourceBranchId: branchId.data,
          staffId: staffId.data,
          expectedAssignmentId: body.data.expected_assignment_id,
          destinationBranchId: body.data.destination_branch_id,
          destinationTeamId: body.data.destination_team_id,
          scheduledTransferContract: body.data.scheduled_transfer_contract,
        }));
      } catch (error) {
        next(error instanceof HttpError ? error : error instanceof OperationalHygieneSubmittedError
          ? new HttpError(409, "destination_hygiene_submitted", "Destination team hygiene is already submitted for today.")
          : error instanceof OperationalConflictError
            ? new HttpError(409, "conflict", "Employee assignment changed; refresh and try again.")
            : error instanceof OperationalAccessError
              ? new HttpError(403, "forbidden", "Access is denied.")
              : error instanceof OperationalInputError
                ? new HttpError(400, "bad_request", "The request is invalid.")
                : new HttpError(503, "service_unavailable", "Unable to transfer this employee."));
      }
    });

  app.post("/api/v1/supervisor/branches/:branchId/operational-staff/:staffId/scheduled-branch-transfers/:transferId/cancel", protectedRateLimit, authenticate,
    async (request, response, next) => {
      try {
        const branchId = branchIdSchema.safeParse(request.params.branchId);
        const staffId = staffIdSchema.safeParse(request.params.staffId);
        const transferId = z.uuid().safeParse(request.params.transferId);
        const body = cancelScheduledTeamMoveBodySchema.safeParse(request.body);
        if (!branchId.success || !staffId.success || !transferId.success || !body.success) {
          throw new HttpError(400, "bad_request", "The request is invalid.");
        }
        const auth = requireAuthContext(request);
        const context = await loadActiveUser(request);
        if (context.must_change_password || !dependencies.operationalAdmin?.cancelScheduledStaffBranchTransfer) {
          throw new HttpError(403, "forbidden", "Access is denied.");
        }
        response.status(200).json(await dependencies.operationalAdmin.cancelScheduledStaffBranchTransfer({
          actorUserId: auth.userId,
          sourceBranchId: branchId.data,
          staffId: staffId.data,
          expectedAssignmentId: body.data.expected_assignment_id,
          scheduledTransferId: transferId.data,
        }));
      } catch (error) {
        next(error instanceof HttpError ? error : error instanceof OperationalConflictError
          ? new HttpError(409, "conflict", "This scheduled transfer can no longer be cancelled.")
          : error instanceof OperationalAccessError
            ? new HttpError(403, "forbidden", "Access is denied.")
            : error instanceof OperationalInputError
              ? new HttpError(422, "unprocessable_entity", "The cancellation request is invalid.")
              : new HttpError(503, "service_unavailable", "Unable to cancel this scheduled transfer right now."));
      }
    });

  const isEmployeeLeftCompanyDateReady = async () => (
    config.employeeLeftCompanyDateEnabled === true
    && Boolean(dependencies.operationalAdmin?.isEmployeeLeftCompanyDateDatabaseReady)
    && await dependencies.operationalAdmin!.isEmployeeLeftCompanyDateDatabaseReady!().catch(() => false)
  );

  app.post("/api/v1/supervisor/branches/:branchId/operational-staff/:staffId/leave-company", protectedRateLimit, authenticate,
    async (request, response, next) => {
      try {
        const branchId = branchIdSchema.safeParse(request.params.branchId);
        const staffId = staffIdSchema.safeParse(request.params.staffId);
        const body = leaveOperationalStaffBodySchema.safeParse(request.body);
        if (!branchId.success || !staffId.success || !body.success) throw new HttpError(400, "bad_request", "The request is invalid.");
        const auth = requireAuthContext(request);
        const context = await loadActiveUser(request);
        if (context.must_change_password || !dependencies.operationalAdmin?.leaveStaff) throw new HttpError(403, "forbidden", "Access is denied.");
        if (body.data.left_company_date !== undefined && !(await isEmployeeLeftCompanyDateReady())) {
          throw new HttpError(503, "service_unavailable", "Leaving company date is not enabled.");
        }
        response.status(200).json(await dependencies.operationalAdmin.leaveStaff({
          actorUserId: auth.userId, branchId: branchId.data, staffId: staffId.data,
          expectedAssignmentId: body.data.expected_assignment_id,
          ...(body.data.left_company_date !== undefined ? { leftCompanyDate: body.data.left_company_date } : {}),
        }));
      } catch (error) {
        next(error instanceof HttpError ? error : error instanceof OperationalConflictError
          ? new HttpError(409, "conflict", "The requested change conflicts with current team data.")
          : error instanceof OperationalInputError
            ? new HttpError(400, "bad_request", "The request is invalid.")
            : new HttpError(403, "forbidden", "Access is denied."));
      }
    });

  app.post("/api/v1/supervisor/branches/:branchId/operational-staff/:staffId/remove", protectedRateLimit, authenticate,
    async (request, response, next) => {
      try {
        const branchId = branchIdSchema.safeParse(request.params.branchId);
        const staffId = staffIdSchema.safeParse(request.params.staffId);
        const body = removeOperationalStaffBodySchema.safeParse(request.body);
        if (!branchId.success || !staffId.success || !body.success) throw new HttpError(400, "bad_request", "The request is invalid.");
        const auth = requireAuthContext(request);
        const context = await loadActiveUser(request);
        if (context.must_change_password || !dependencies.operationalAdmin?.removeStaff) throw new HttpError(403, "forbidden", "Access is denied.");
        if (body.data.left_company_date !== undefined && !(await isEmployeeLeftCompanyDateReady())) {
          throw new HttpError(503, "service_unavailable", "Leaving company date is not enabled.");
        }
        response.status(200).json(await dependencies.operationalAdmin.removeStaff({
          actorUserId: auth.userId,
          branchId: branchId.data,
          staffId: staffId.data,
          expectedAssignmentId: body.data.expected_assignment_id,
          reasonCode: body.data.reason_code,
          reasonNote: body.data.reason_note,
          ...(body.data.left_company_date !== undefined ? { leftCompanyDate: body.data.left_company_date } : {}),
        }));
      } catch (error) {
        next(error instanceof HttpError ? error : error instanceof OperationalConflictError
          ? new HttpError(409, "conflict", "The requested change conflicts with current team data.")
          : error instanceof OperationalInputError
            ? new HttpError(400, "bad_request", "The request is invalid.")
            : error instanceof OperationalAccessError
              ? new HttpError(403, "forbidden", "Access is denied.")
              : new HttpError(503, "service_unavailable", "Unable to remove employee."));
      }
    });

  app.get("/api/v1/supervisor/branches/:branchId/team/health-cards", protectedRateLimit, authenticate,
    async (request, response, next) => {
      try {
        const branchId = branchIdSchema.safeParse(request.params.branchId);
        const query = emptyQuerySchema.safeParse(request.query);
        if (!branchId.success || !query.success) throw new HttpError(400, "bad_request", "The request is invalid.");
        const auth = requireAuthContext(request);
        const context = await loadActiveUser(request);
        if (context.must_change_password || !dependencies.operationalAdmin) throw new HttpError(403, "forbidden", "Access is denied.");
        const result = await dependencies.operationalAdmin.listHealthCards(auth.userId, branchId.data);
        response.setHeader("Cache-Control", "private, no-store");
        response.status(200).json(result);
      } catch (error) {
        next(error instanceof HttpError ? error : new HttpError(403, "forbidden", "Access is denied."));
      }
    });

  app.put("/api/v1/supervisor/branches/:branchId/team/health-cards/:staffId", protectedRateLimit, authenticate,
    async (request, response, next) => {
      try {
        const branchId = branchIdSchema.safeParse(request.params.branchId);
        const staffId = staffIdSchema.safeParse(request.params.staffId);
        const body = healthCardStatusBodySchema.safeParse(request.body);
        if (!branchId.success || !staffId.success || !body.success) throw new HttpError(400, "bad_request", "The request is invalid.");
        const auth = requireAuthContext(request);
        const context = await loadActiveUser(request);
        if (context.must_change_password || !dependencies.operationalAdmin) throw new HttpError(403, "forbidden", "Access is denied.");
        response.status(200).json(await dependencies.operationalAdmin.upsertHealthCard({
          actorUserId: auth.userId,
          branchId: branchId.data,
          staffId: staffId.data,
          certificateNumber: body.data.certificate_number,
          status: body.data.status,
          placeOfIssue: body.data.place_of_issue,
          expiryDate: body.data.expiry_date,
          dateIssue: body.data.date_issue,
          occupation: body.data.occupation,
          company: body.data.company,
          notes: body.data.notes,
        }));
      } catch (error) {
        next(error instanceof HttpError ? error : new HttpError(403, "forbidden", "Access is denied."));
      }
    });

  app.get("/api/v1/supervisor/branches/:branchId/team/supervisor-health-cards", protectedRateLimit, authenticate,
    async (request, response, next) => {
      try {
        const branchId = branchIdSchema.safeParse(request.params.branchId);
        const query = emptyQuerySchema.safeParse(request.query);
        if (!branchId.success || !query.success) throw new HttpError(400, "bad_request", "The request is invalid.");
        const auth = requireAuthContext(request);
        const context = await loadActiveUser(request);
        if (context.must_change_password || !dependencies.operationalAdmin?.listSupervisorHealthCards) {
          throw new HttpError(403, "forbidden", "Access is denied.");
        }
        const result = await dependencies.operationalAdmin.listSupervisorHealthCards(auth.userId, branchId.data);
        response.setHeader("Cache-Control", "private, no-store");
        response.status(200).json(result);
      } catch (error) {
        next(error instanceof HttpError ? error : new HttpError(403, "forbidden", "Access is denied."));
      }
    });

  app.put("/api/v1/supervisor/branches/:branchId/team/supervisor-health-cards/:supervisorUserId", protectedRateLimit, authenticate,
    async (request, response, next) => {
      try {
        const branchId = branchIdSchema.safeParse(request.params.branchId);
        const supervisorUserId = z.uuid().safeParse(request.params.supervisorUserId);
        const body = healthCardStatusBodySchema.safeParse(request.body);
        if (!branchId.success || !supervisorUserId.success || !body.success) {
          throw new HttpError(400, "bad_request", "The request is invalid.");
        }
        const auth = requireAuthContext(request);
        const context = await loadActiveUser(request);
        if (
          context.must_change_password ||
          auth.userId !== supervisorUserId.data ||
          !dependencies.operationalAdmin?.upsertSupervisorHealthCard
        ) {
          throw new HttpError(403, "forbidden", "Access is denied.");
        }
        response.status(200).json(await dependencies.operationalAdmin.upsertSupervisorHealthCard({
          actorUserId: auth.userId,
          branchId: branchId.data,
          supervisorUserId: supervisorUserId.data,
          certificateNumber: body.data.certificate_number,
          status: body.data.status,
          placeOfIssue: body.data.place_of_issue,
          expiryDate: body.data.expiry_date,
          dateIssue: body.data.date_issue,
          occupation: body.data.occupation,
          company: body.data.company,
          notes: body.data.notes,
        }));
      } catch (error) {
        next(error instanceof HttpError ? error : new HttpError(403, "forbidden", "Access is denied."));
      }
    });

  app.get("/api/v1/supervisor/branches/:branchId/team/monthly-evaluations", protectedRateLimit, authenticate,
    async (request, response, next) => {
      try {
        const branchId = branchIdSchema.safeParse(request.params.branchId);
        const query = monthlyEvaluationQuerySchema.safeParse(request.query);
        if (!branchId.success || !query.success) throw new HttpError(400, "bad_request", "The request is invalid.");
        const auth = requireAuthContext(request);
        const context = await loadActiveUser(request);
        if (context.must_change_password || !dependencies.operationalAdmin) throw new HttpError(403, "forbidden", "Access is denied.");
        const operationalTeamId = query.data.team_id ?? query.data.teamId ?? null;
        const [listResult, batchResult] = await Promise.all([
          dependencies.operationalAdmin.listMonthlyEvaluations(auth.userId, branchId.data, `${query.data.month}-01`),
          operationalTeamId && dependencies.operationalAdmin.getMonthlyEvaluationBatch
            ? dependencies.operationalAdmin.getMonthlyEvaluationBatch({
                actorUserId: auth.userId,
                branchId: branchId.data,
                operationalTeamId,
                evaluationMonth: query.data.month,
              })
            : Promise.resolve(null),
        ]);
        response.setHeader("Cache-Control", "private, no-store");
        response.status(200).json({
          ...(typeof listResult === "object" && listResult !== null ? listResult : {}),
          batch: batchResult ?? null,
        });
      } catch (error) {
        next(error instanceof HttpError ? error : new HttpError(403, "forbidden", "Access is denied."));
      }
    });

  app.post("/api/v1/supervisor/branches/:branchId/team/monthly-evaluations/finalize", protectedRateLimit, authenticate,
    async (request, response, next) => {
      try {
        const branchId = branchIdSchema.safeParse(request.params.branchId);
        const body = monthlyEvaluationFinalizeBodySchema.safeParse(request.body);
        if (!branchId.success || !body.success) throw new HttpError(400, "bad_request", "The request is invalid.");
        const auth = requireAuthContext(request);
        const context = await loadActiveUser(request);
        if (context.must_change_password || !dependencies.operationalAdmin?.finalizeMonthlyEvaluationBatch) {
          throw new HttpError(403, "forbidden", "Access is denied.");
        }
        const result = await dependencies.operationalAdmin.finalizeMonthlyEvaluationBatch({
          actorUserId: auth.userId,
          branchId: branchId.data,
          operationalTeamId: body.data.team_id,
          evaluationMonth: body.data.evaluation_month,
        });
        response.status(200).json(result);
      } catch (error) {
        if (error instanceof OperationalConflictError) {
          next(new HttpError(409, "conflict", "Monthly evaluation batch already finalized."));
          return;
        }
        if (error instanceof OperationalInputError) {
          next(new HttpError(422, "unprocessable_entity", "Monthly evaluations are incomplete or invalid."));
          return;
        }
        if (error instanceof OperationalAccessError) {
          next(new HttpError(403, "forbidden", "Access is denied."));
          return;
        }
        next(error instanceof HttpError ? error : new HttpError(503, "service_unavailable", "The service is unavailable."));
      }
    });

  app.get("/api/v1/supervisor/monthly-evaluation-factors", protectedRateLimit, authenticate,
    async (request, response, next) => {
      try {
        const auth = requireAuthContext(request);
        const context = await loadActiveUser(request);
        if (
          context.must_change_password ||
          context.managed_organizations.length > 0 ||
          !context.branches.some((b) => b.role === "branch_manager") ||
          !dependencies.operationalAdmin?.listMonthlyEvaluationFactors
        ) {
          throw new HttpError(403, "forbidden", "Access is denied.");
        }
        const result = await dependencies.operationalAdmin.listMonthlyEvaluationFactors();
        response.setHeader("Cache-Control", "private, no-store");
        response.status(200).json(result);
      } catch (error) {
        next(error instanceof HttpError ? error : new HttpError(503, "service_unavailable", "The service is unavailable."));
      }
    });

  app.put("/api/v1/supervisor/branches/:branchId/team/monthly-evaluations/:staffId", protectedRateLimit, authenticate,
    async (request, response, next) => {
      try {
        const branchId = branchIdSchema.safeParse(request.params.branchId);
        const staffId = staffIdSchema.safeParse(request.params.staffId);
        const body = monthlyEvaluationBodySchema.safeParse(request.body);
        if (!branchId.success || !staffId.success || !body.success) throw new HttpError(400, "bad_request", "The request is invalid.");
        if (body.data.status === "completed" && body.data.scores.some((score) => score.rating === null)) {
          throw new HttpError(400, "bad_request", "The request is invalid.");
        }
        const auth = requireAuthContext(request);
        const context = await loadActiveUser(request);
        if (context.must_change_password || !dependencies.operationalAdmin) throw new HttpError(403, "forbidden", "Access is denied.");
        response.status(200).json(await dependencies.operationalAdmin.saveMonthlyEvaluation({
          actorUserId: auth.userId,
          branchId: branchId.data,
          staffId: staffId.data,
          evaluationMonth: `${body.data.evaluation_month}-01`,
          evaluatorName: body.data.evaluator_name,
          status: body.data.status,
          scores: body.data.scores,
        }));
      } catch (error) {
        next(error instanceof HttpError ? error : new HttpError(403, "forbidden", "Access is denied."));
      }
    });

  app.get("/api/v1/supervisor/branches/:branchId/supplier-receivings", protectedRateLimit, authenticate,
    async (request, response, next) => {
      try {
        const branchId = branchIdSchema.safeParse(request.params.branchId);
        const query = supervisorSupplierReceivingQuerySchema.safeParse(request.query);
        if (!branchId.success || !query.success) throw new HttpError(400, "bad_request", "The request is invalid.");
        const auth = requireAuthContext(request);
        const context = await loadActiveUser(request);
        if (context.must_change_password || context.managed_organizations.length > 0 || !dependencies.operationalAdmin) throw new HttpError(403, "forbidden", "Access is denied.");
        const result = supplierReceivingListResponseSchema.parse(await dependencies.operationalAdmin.listSupplierReceivings(auth.userId, branchId.data, { dateFrom: query.data.date_from ?? null, dateTo: query.data.date_to ?? null }));
        response.setHeader("Cache-Control", "private, no-store");
        response.status(200).json(result);
      } catch (error) {
        next(error instanceof HttpError ? error : operationalSupplierReceivingError(error));
      }
    });

  app.get("/api/v1/supervisor/branches/:branchId/suppliers", protectedRateLimit, authenticate,
    async (request, response, next) => {
      try {
        const branchId = branchIdSchema.safeParse(request.params.branchId);
        if (!branchId.success || !emptyQuerySchema.safeParse(request.query).success) throw new HttpError(400, "bad_request", "The request is invalid.");
        const auth = requireAuthContext(request);
        const context = await loadActiveUser(request);
        if (context.must_change_password || context.managed_organizations.length > 0 || !dependencies.operationalAdmin) throw new HttpError(403, "forbidden", "Access is denied.");
        const result = branchSupplierListResponseSchema.parse(await dependencies.operationalAdmin.listBranchSuppliers(auth.userId, branchId.data));
        response.setHeader("Cache-Control", "private, no-store");
        response.status(200).json(result);
      } catch (error) {
        next(error instanceof HttpError ? error : operationalSupplierReceivingError(error));
      }
    });

  app.post("/api/v1/supervisor/branches/:branchId/suppliers", protectedRateLimit, authenticate,
    async (request, response, next) => {
      try {
        const branchId = branchIdSchema.safeParse(request.params.branchId);
        const body = supplierBodySchema.safeParse(request.body);
        if (!branchId.success || !body.success) throw new HttpError(400, "bad_request", "The request is invalid.");
        const auth = requireAuthContext(request);
        const context = await loadActiveUser(request);
        if (context.must_change_password || context.managed_organizations.length > 0 || !dependencies.operationalAdmin) throw new HttpError(403, "forbidden", "Access is denied.");
        const result = branchSupplierMutationResponseSchema.parse(await dependencies.operationalAdmin.createBranchSupplier({
          actorUserId: auth.userId,
          branchId: branchId.data,
          supplierNameEn: body.data.supplier_name_en,
          supplierNameAr: body.data.supplier_name_ar,
        }));
        response.setHeader("Cache-Control", "private, no-store");
        response.status(201).json(result);
      } catch (error) {
        next(error instanceof HttpError ? error : operationalSupplierReceivingError(error));
      }
    });

  app.post("/api/v1/supervisor/branches/:branchId/supplier-receivings", protectedRateLimit, authenticate, supplierReceivingPhotoRawBody,
    async (request, response, next) => {
      try {
        const branchId = branchIdSchema.safeParse(request.params.branchId);
        let rawPayload: unknown = request.body;
        let photo: { bytes: Buffer; mimeType: z.infer<typeof supplierReceivingPhotoMime>; originalName: string } | null = null;
        if (Buffer.isBuffer(request.body)) {
          const metadataHeader = request.header("X-Supplier-Receiving-Payload");
          const fileName = decodeUploadFilename(request.header("X-Supplier-Receiving-Filename-B64"));
          if (!metadataHeader || !fileName) throw new HttpError(400, "bad_request", "The request is invalid.");
          try {
            rawPayload = JSON.parse(Buffer.from(metadataHeader, "base64url").toString("utf8"));
          } catch {
            throw new HttpError(400, "bad_request", "The request is invalid.");
          }
          const mime = supplierReceivingPhotoMime.safeParse(request.header("Content-Type")?.split(";")[0]?.trim().toLowerCase());
          if (!mime.success) throw new HttpError(400, "bad_request", "The request is invalid.");
          photo = { bytes: request.body, mimeType: mime.data, originalName: fileName };
        }
        const body = supplierReceivingBodySchema.safeParse(rawPayload);
        if (!branchId.success || !body.success) throw new HttpError(400, "bad_request", "The request is invalid.");
        const auth = requireAuthContext(request);
        const context = await loadActiveUser(request);
        if (context.must_change_password || context.managed_organizations.length > 0 || !dependencies.operationalAdmin) throw new HttpError(403, "forbidden", "Access is denied.");
        const result = supplierReceivingMutationResponseSchema.parse(await dependencies.operationalAdmin.createSupplierReceiving({
          actorUserId: auth.userId,
          branchId: branchId.data,
          payload: body.data,
          photo,
        }));
        response.setHeader("Cache-Control", "private, no-store");
        response.status(201).json(result);
      } catch (error) {
        next(error instanceof HttpError ? error : operationalSupplierReceivingError(error));
      }
    });

  app.get("/api/v1/supervisor/branches/:branchId/maintenance-issues", protectedRateLimit, authenticate,
    async (request, response, next) => {
      try {
        const branchId = branchIdSchema.safeParse(request.params.branchId);
        if (!branchId.success) throw new HttpError(400, "bad_request", "The request is invalid.");
        const contract=maintenanceContract(request);
        if (contract === "phase2") {
          await requireMaintenancePaginationReady();
          const query = supervisorMaintenanceIssuePageQuerySchema.safeParse(request.query);
          if (!query.success) throw new HttpError(400, "bad_request", "The request is invalid.");
          const auth = requireAuthContext(request);
          const context = await loadActiveUser(request);
          if (context.must_change_password || context.managed_organizations.length > 0 || !dependencies.operationalAdmin?.listSupervisorMaintenanceIssuesPage) {
            throw new HttpError(403, "forbidden", "Access is denied.");
          }
          const operationalResult = await dependencies.operationalAdmin.listSupervisorMaintenanceIssuesPage({
            actorUserId: auth.userId,
            branchId: branchId.data,
            status: query.data.status ?? null,
            priority: query.data.priority ?? null,
            category: query.data.category ?? null,
            search: query.data.search ?? null,
            dateFrom: query.data.date_from ?? null,
            dateTo: query.data.date_to ?? null,
            cursorCreatedAt: query.data.cursor_created_at ?? null,
            cursorId: query.data.cursor_id ?? null,
            pageSize: query.data.page_size,
            includeCounts: query.data.include_counts,
          });
          const result = maintenanceIssuePageResponseSchema.parse(operationalResult);
          response.setHeader("Cache-Control", "private, no-store");
          response.status(200).json(result);
          return;
        }
        if (!emptyQuerySchema.safeParse(request.query).success) throw new HttpError(400, "bad_request", "The request is invalid.");
        const auth = requireAuthContext(request);
        const context = await loadActiveUser(request);
        if (context.must_change_password || context.managed_organizations.length > 0 || !dependencies.operationalAdmin) throw new HttpError(403, "forbidden", "Access is denied.");
        const operationalResult=await dependencies.operationalAdmin.listSupervisorMaintenanceIssues(auth.userId,branchId.data,contract);
        const result=contract==="phase1"
          ? maintenanceIssueListResponseSchema.parse(operationalResult)
          : maintenanceIssueLegacyListResponseSchema.parse(operationalResult);
        response.setHeader("Cache-Control", "private, no-store");
        response.status(200).json(result);
      } catch (error) {
        next(error instanceof HttpError ? error : operationalMaintenanceIssueError(error));
      }
    });

  app.get("/api/v1/supervisor/branches/:branchId/maintenance-issues/:issueId", protectedRateLimit, authenticate,
    async (request, response, next) => {
      try {
        const branchId = branchIdSchema.safeParse(request.params.branchId);
        const issueId = z.uuid().safeParse(request.params.issueId);
        if (!branchId.success || !issueId.success || !emptyQuerySchema.safeParse(request.query).success) {
          throw new HttpError(400, "bad_request", "The request is invalid.");
        }
        await requireMaintenancePaginationReady();
        const auth = requireAuthContext(request);
        const context = await loadActiveUser(request);
        if (context.must_change_password || context.managed_organizations.length > 0 || !dependencies.operationalAdmin?.getSupervisorMaintenanceIssueDetail) {
          throw new HttpError(403, "forbidden", "Access is denied.");
        }
        const operationalResult = await dependencies.operationalAdmin.getSupervisorMaintenanceIssueDetail({
          actorUserId: auth.userId,
          branchId: branchId.data,
          issueId: issueId.data,
        });
        const result = maintenanceIssueDetailResponseSchema.parse(operationalResult);
        response.setHeader("Cache-Control", "private, no-store");
        response.status(200).json(result);
      } catch (error) {
        next(error instanceof HttpError ? error : operationalMaintenanceIssueError(error));
      }
    });

  app.get("/api/v1/supervisor/branches/:branchId/maintenance-issues/:issueId/photos/:attachmentId/read-url", protectedRateLimit, authenticate,
    async (request, response, next) => {
      try {
        const branchId = branchIdSchema.safeParse(request.params.branchId);
        const issueId = z.uuid().safeParse(request.params.issueId);
        const attachmentId = z.uuid().safeParse(request.params.attachmentId);
        if (!branchId.success || !issueId.success || !attachmentId.success || !emptyQuerySchema.safeParse(request.query).success) {
          throw new HttpError(400, "bad_request", "The request is invalid.");
        }
        await requireMaintenancePaginationReady();
        const auth = requireAuthContext(request);
        const context = await loadActiveUser(request);
        if (context.must_change_password || context.managed_organizations.length > 0 || !dependencies.operationalAdmin?.createSupervisorMaintenanceIssueAttachmentReadUrl) {
          throw new HttpError(403, "forbidden", "Access is denied.");
        }
        const result = receiptReadUrlResponseSchema.parse(await dependencies.operationalAdmin.createSupervisorMaintenanceIssueAttachmentReadUrl({
          actorUserId: auth.userId,
          branchId: branchId.data,
          issueId: issueId.data,
          attachmentId: attachmentId.data,
        }));
        response.setHeader("Cache-Control", "private, no-store");
        response.setHeader("X-Content-Type-Options", "nosniff");
        response.status(200).json(result);
      } catch (error) {
        next(error instanceof HttpError ? error : operationalMaintenanceAttachmentReadError(error));
      }
    });

  app.post("/api/v1/supervisor/branches/:branchId/maintenance-issues", protectedRateLimit, authenticate, maintenanceIssuePhotoRawBody,
    async (request, response, next) => {
      try {
        const branchId = branchIdSchema.safeParse(request.params.branchId);
        let rawPayload: unknown = request.body;
        let photos: Array<{ bytes: Buffer; mimeType: z.infer<typeof maintenanceIssuePhotoMime>; originalName: string }> = [];
        if (Buffer.isBuffer(request.body)) {
          if (request.header("Content-Type")?.split(";")[0]?.trim().toLowerCase() !== "application/vnd.maintenance-issue+json") {
            throw new HttpError(400, "bad_request", "The request is invalid.");
          }
          let decoded: unknown;
          try {
            decoded = JSON.parse(request.body.toString("utf8"));
          } catch {
            throw new HttpError(400, "bad_request", "The request is invalid.");
          }
          const envelope = maintenanceIssueCreateEnvelopeSchema.safeParse(decoded);
          if (!envelope.success) throw new HttpError(400, "bad_request", "The request is invalid.");
          rawPayload = envelope.data.issue;
          const uploadedBeforePhotos = envelope.data.before_photos ?? (envelope.data.before_photo ? [envelope.data.before_photo] : []);
          photos = uploadedBeforePhotos.map((photo, index) => ({
            bytes: Buffer.from(photo.content_base64, "base64"),
            mimeType: photo.mime_type,
            originalName: photo.original_name?.trim() || `reported-photo-${index + 1}`,
          }));
        }
        const body = maintenanceIssueBodySchema.safeParse(rawPayload);
        if (!branchId.success || !body.success || !emptyQuerySchema.safeParse(request.query).success) throw new HttpError(400, "bad_request", "The request is invalid.");
        const idempotencyHeader = request.header("Idempotency-Key");
        const idempotencyKey = idempotencyHeader ? idempotencySchema.safeParse(idempotencyHeader) : null;
        if (idempotencyKey && !idempotencyKey.success) throw new HttpError(400, "bad_request", "The request is invalid.");
        const parsedIdempotencyKey = idempotencyKey?.success ? idempotencyKey.data : null;
        const contract=maintenanceMutationContract(request);
        const auth = requireAuthContext(request);
        const context = await loadActiveUser(request);
        if (context.must_change_password || context.managed_organizations.length > 0 || !dependencies.operationalAdmin) throw new HttpError(403, "forbidden", "Access is denied.");
        const serviceResult = await dependencies.operationalAdmin.createSupervisorMaintenanceIssue({
          actorUserId: auth.userId,
          branchId: branchId.data,
          idempotencyKey: parsedIdempotencyKey,
          payload: body.data,
          photos,
          contract,
          diagnostics:{requestId:request.id,action:"create_issue",log:logMaintenanceIssueDiagnostic},
        });
        const created = maintenanceIssueCreateResultWasCreated(serviceResult);
        const responsePayload=maintenanceIssueCreateResponsePayload(serviceResult);
        const result = contract==="phase1"
          ? maintenanceIssueMutationResponseSchema.parse(responsePayload)
          : maintenanceIssueLegacyMutationResponseSchema.parse(responsePayload);
        response.setHeader("Cache-Control", "private, no-store");
        response.status(created ? 201 : 200).json(result);
        if (created) void dependencies.maintenancePush?.notifyMaintenanceIssueCreated({
          issueId: result.maintenance_issue.id,
          branchId: result.maintenance_issue.branch_id,
          branchName: result.maintenance_issue.branch_name,
          priority: result.maintenance_issue.priority,
          title: result.maintenance_issue.title,
        }).catch(() => undefined);
      } catch (error) {
        next(error instanceof HttpError ? error : operationalMaintenanceIssueError(error));
      }
    });

  app.get("/api/v1/supervisor/purchase-logs/:purchaseLogId/receipt/read-url", protectedRateLimit, authenticate,
    async (request, response, next) => {
      try {
        const purchaseLogId = z.uuid().safeParse(request.params.purchaseLogId);
        if (!purchaseLogId.success || !emptyQuerySchema.safeParse(request.query).success) throw new HttpError(400, "bad_request", "The request is invalid.");
        const auth = requireAuthContext(request);
        const context = await loadActiveUser(request);
        if (context.must_change_password || context.managed_organizations.length > 0 || !dependencies.operationalAdmin?.createPurchaseLogReceiptReadUrl) throw new HttpError(403, "forbidden", "Access is denied.");
        const result = receiptReadUrlResponseSchema.parse(await dependencies.operationalAdmin.createPurchaseLogReceiptReadUrl({
          actorUserId: auth.userId,
          purchaseLogId: purchaseLogId.data,
        }));
        response.setHeader("Cache-Control", "private, no-store");
        response.setHeader("X-Content-Type-Options", "nosniff");
        response.status(200).json(result);
      } catch (error) {
        next(error instanceof HttpError ? error : operationalPurchaseError(error));
      }
    });

  app.get("/api/v1/supervisor/branches/:branchId/purchase-requests", protectedRateLimit, authenticate,
    async (request, response, next) => {
      try {
        const branchId = branchIdSchema.safeParse(request.params.branchId);
        if (!branchId.success || !emptyQuerySchema.safeParse(request.query).success) throw new HttpError(400, "bad_request", "The request is invalid.");
        const auth = requireAuthContext(request);
        const context = await loadActiveUser(request);
        if (context.must_change_password || context.managed_organizations.length > 0 || !dependencies.operationalAdmin?.listSupervisorPurchaseRequests) throw new HttpError(403, "forbidden", "Access is denied.");
        const result = purchaseRequestListResponseSchema.parse(await dependencies.operationalAdmin.listSupervisorPurchaseRequests(auth.userId, branchId.data));
        response.setHeader("Cache-Control", "private, no-store");
        response.status(200).json(result);
      } catch (error) {
        next(error instanceof HttpError ? error : operationalPurchaseRequestError(error));
      }
    });

  app.post("/api/v1/supervisor/branches/:branchId/purchase-requests", protectedRateLimit, authenticate,
    async (request, response, next) => {
      try {
        const branchId = branchIdSchema.safeParse(request.params.branchId);
        const body = purchaseRequestBodySchema.safeParse(request.body);
        const idempotencyKey = idempotencySchema.safeParse(request.header("Idempotency-Key"));
        if (!branchId.success || !body.success || !idempotencyKey.success || !emptyQuerySchema.safeParse(request.query).success) throw new HttpError(400, "bad_request", "The request is invalid.");
        const auth = requireAuthContext(request);
        const context = await loadActiveUser(request);
        if (context.must_change_password || context.managed_organizations.length > 0 || !dependencies.operationalAdmin?.createSupervisorPurchaseRequest) throw new HttpError(403, "forbidden", "Access is denied.");
        const serviceResult = await dependencies.operationalAdmin.createSupervisorPurchaseRequest({
          actorUserId: auth.userId,
          branchId: branchId.data,
          idempotencyKey: idempotencyKey.data,
          category: body.data.category,
          notes: body.data.notes,
          items: body.data.items,
        });
        const created = purchaseRequestCreateResultWasCreated(serviceResult);
        const result = purchaseRequestMutationResponseSchema.parse(purchaseRequestCreateResponsePayload(serviceResult));
        response.setHeader("Cache-Control", "private, no-store");
        response.status(created ? 201 : 200).json(result);
        if (created) void dependencies.maintenancePush?.notifyPurchaseRequestCreated?.({
          requestId: result.purchase_request.id,
          organizationId: result.purchase_request.organization_id,
          branchId: result.purchase_request.branch_id,
          branchName: result.purchase_request.branch_name,
          category: result.purchase_request.category,
          createdAt: result.purchase_request.created_at,
        }).catch(() => undefined);
      } catch (error) {
        next(error instanceof HttpError ? error : operationalPurchaseRequestError(error));
      }
    });

  app.post("/api/v1/supervisor/branches/:branchId/purchase-requests/:requestId/items/:itemId/product-photo", protectedRateLimit, authenticate, purchaseRequestProductPhotoRawBody,
    async (request, response, next) => {
      try {
        const branchId = branchIdSchema.safeParse(request.params.branchId);
        const requestId = z.uuid().safeParse(request.params.requestId);
        const itemId = z.uuid().safeParse(request.params.itemId);
        if (!branchId.success || !requestId.success || !itemId.success || !emptyQuerySchema.safeParse(request.query).success) throw new HttpError(400, "bad_request", "The request is invalid.");
        const auth = requireAuthContext(request);
        const context = await loadActiveUser(request);
        if (context.must_change_password || context.managed_organizations.length > 0 || !dependencies.operationalAdmin?.uploadSupervisorPurchaseRequestProductPhoto) throw new HttpError(403, "forbidden", "Access is denied.");
        const photo = parseMultipartProductPhoto(request);
        const result = purchaseRequestProductPhotoMutationResponseSchema.parse(await dependencies.operationalAdmin.uploadSupervisorPurchaseRequestProductPhoto({
          actorUserId: auth.userId,
          branchId: branchId.data,
          requestId: requestId.data,
          itemId: itemId.data,
          photo,
        }));
        response.setHeader("Cache-Control", "private, no-store");
        response.status(200).json(result);
      } catch (error) {
        next(error instanceof HttpError ? error : operationalPurchaseRequestError(error));
      }
    });

  app.delete("/api/v1/supervisor/branches/:branchId/purchase-requests/:requestId/items/:itemId/product-photo", protectedRateLimit, authenticate,
    async (request, response, next) => {
      try {
        const branchId = branchIdSchema.safeParse(request.params.branchId);
        const requestId = z.uuid().safeParse(request.params.requestId);
        const itemId = z.uuid().safeParse(request.params.itemId);
        if (!branchId.success || !requestId.success || !itemId.success || !emptyQuerySchema.safeParse(request.query).success) throw new HttpError(400, "bad_request", "The request is invalid.");
        const auth = requireAuthContext(request);
        const context = await loadActiveUser(request);
        if (context.must_change_password || context.managed_organizations.length > 0 || !dependencies.operationalAdmin?.removeSupervisorPurchaseRequestProductPhoto) throw new HttpError(403, "forbidden", "Access is denied.");
        const result = purchaseRequestProductPhotoMutationResponseSchema.parse(await dependencies.operationalAdmin.removeSupervisorPurchaseRequestProductPhoto({
          actorUserId: auth.userId,
          branchId: branchId.data,
          requestId: requestId.data,
          itemId: itemId.data,
        }));
        response.setHeader("Cache-Control", "private, no-store");
        response.status(200).json(result);
      } catch (error) {
        next(error instanceof HttpError ? error : operationalPurchaseRequestError(error));
      }
    });

  app.get("/api/v1/supervisor/supplier-receivings/:supplierReceivingId/photo/read-url", protectedRateLimit, authenticate,
    async (request, response, next) => {
      try {
        const supplierReceivingId = z.uuid().safeParse(request.params.supplierReceivingId);
        if (!supplierReceivingId.success || !emptyQuerySchema.safeParse(request.query).success) throw new HttpError(400, "bad_request", "The request is invalid.");
        const auth = requireAuthContext(request);
        const context = await loadActiveUser(request);
        if (context.must_change_password || context.managed_organizations.length > 0 || !dependencies.operationalAdmin?.createSupplierReceivingPhotoReadUrl) throw new HttpError(403, "forbidden", "Access is denied.");
        const result = receiptReadUrlResponseSchema.parse(await dependencies.operationalAdmin.createSupplierReceivingPhotoReadUrl({
          actorUserId: auth.userId,
          supplierReceivingId: supplierReceivingId.data,
        }));
        response.setHeader("Cache-Control", "private, no-store");
        response.setHeader("X-Content-Type-Options", "nosniff");
        response.status(200).json(result);
      } catch (error) {
        next(error instanceof HttpError ? error : operationalSupplierReceivingError(error));
      }
    });

  app.get("/api/v1/supervisor/branches/:branchId/purchase-logs", protectedRateLimit, authenticate,
    async (request, response, next) => {
      try {
        const branchId = branchIdSchema.safeParse(request.params.branchId);
        const query = supervisorPurchaseLogQuerySchema.safeParse(request.query);
        if (!branchId.success || !query.success) throw new HttpError(400, "bad_request", "The request is invalid.");
        const auth = requireAuthContext(request);
        const context = await loadActiveUser(request);
        if (context.must_change_password || context.managed_organizations.length > 0 || !dependencies.operationalAdmin) throw new HttpError(403, "forbidden", "Access is denied.");
        const result = purchaseLogListResponseSchema.parse(await dependencies.operationalAdmin.listPurchaseLogs(auth.userId, branchId.data));
        response.setHeader("Cache-Control", "private, no-store");
        response.status(200).json(result);
      } catch (error) {
        next(error instanceof HttpError ? error : operationalPurchaseError(error));
      }
    });

  app.post("/api/v1/supervisor/branches/:branchId/purchase-logs", protectedRateLimit, authenticate, purchaseInvoiceRawBody,
    async (request, response, next) => {
      try {
        const branchId = branchIdSchema.safeParse(request.params.branchId);
        let rawPayload: unknown = request.body;
        let invoice: { bytes: Buffer; mimeType: z.infer<typeof purchaseInvoiceMime>; originalName: string } | null = null;
        if (Buffer.isBuffer(request.body)) {
          const metadataHeader = request.header("X-Purchase-Log-Payload");
          const fileName = decodeUploadFilename(request.header("X-Purchase-Log-Filename-B64"));
          if (!metadataHeader || !fileName) throw new HttpError(400, "bad_request", "The request is invalid.");
          try {
            rawPayload = JSON.parse(Buffer.from(metadataHeader, "base64url").toString("utf8"));
          } catch {
            throw new HttpError(400, "bad_request", "The request is invalid.");
          }
          const mime = purchaseInvoiceMime.safeParse(request.header("Content-Type")?.split(";")[0]?.trim().toLowerCase());
          if (!mime.success) throw new HttpError(400, "bad_request", "The request is invalid.");
          invoice = { bytes: request.body, mimeType: mime.data, originalName: fileName };
        }
        const body = purchaseLogBodySchema.safeParse(rawPayload);
        if (!branchId.success || !body.success) throw new HttpError(400, "bad_request", "The request is invalid.");
        const auth = requireAuthContext(request);
        const context = await loadActiveUser(request);
        if (context.must_change_password || context.managed_organizations.length > 0 || !dependencies.operationalAdmin) throw new HttpError(403, "forbidden", "Access is denied.");
        const result = purchaseLogMutationResponseSchema.parse(await dependencies.operationalAdmin.createPurchaseLog({
          actorUserId: auth.userId,
          branchId: branchId.data,
          payload: body.data,
          invoice,
        }));
        response.setHeader("Cache-Control", "private, no-store");
        response.status(201).json(result);
      } catch (error) {
        next(error instanceof HttpError ? error : operationalPurchaseError(error));
      }
    });

  app.patch("/api/v1/supervisor/branches/:branchId/purchase-logs/:purchaseLogId", protectedRateLimit, authenticate,
    async (request, response, next) => {
      try {
        const branchId = branchIdSchema.safeParse(request.params.branchId);
        const purchaseLogId = z.uuid().safeParse(request.params.purchaseLogId);
        const body = purchaseLogEditBodySchema.safeParse(request.body);
        if (!branchId.success || !purchaseLogId.success || !body.success) throw new HttpError(400, "bad_request", "The request is invalid.");
        const auth = requireAuthContext(request);
        const context = await loadActiveUser(request);
        if (context.must_change_password || context.managed_organizations.length > 0 || !dependencies.operationalAdmin?.updatePurchaseLog) throw new HttpError(403, "forbidden", "Access is denied.");
        const { expected_revision, correction_reason, ...payload } = body.data;
        const result = purchaseLogMutationResponseSchema.parse(await dependencies.operationalAdmin.updatePurchaseLog({
          actorUserId: auth.userId,
          branchId: branchId.data,
          purchaseLogId: purchaseLogId.data,
          expectedRevision: expected_revision,
          correctionReason: correction_reason,
          payload,
        }));
        response.setHeader("Cache-Control", "private, no-store");
        response.status(200).json(result);
      } catch (error) {
        next(error instanceof HttpError ? error : operationalPurchaseError(error));
      }
    });

  app.delete("/api/v1/supervisor/branches/:branchId/purchase-logs/:purchaseLogId", protectedRateLimit, authenticate,
    async (request, response, next) => {
      try {
        const branchId = branchIdSchema.safeParse(request.params.branchId);
        const purchaseLogId = z.uuid().safeParse(request.params.purchaseLogId);
        const body = purchaseLogDeleteBodySchema.safeParse(request.body);
        if (!branchId.success || !purchaseLogId.success || !body.success) throw new HttpError(400, "bad_request", "The request is invalid.");
        const auth = requireAuthContext(request);
        const context = await loadActiveUser(request);
        if (context.must_change_password || context.managed_organizations.length > 0 || !dependencies.operationalAdmin?.softDeletePurchaseLog) throw new HttpError(403, "forbidden", "Access is denied.");
        const result = purchaseLogMutationResponseSchema.parse(await dependencies.operationalAdmin.softDeletePurchaseLog({
          actorUserId: auth.userId,
          branchId: branchId.data,
          purchaseLogId: purchaseLogId.data,
          expectedRevision: body.data.expected_revision,
          deleteReason: body.data.delete_reason,
          deleteReasonNote: body.data.delete_reason_note,
        }));
        response.setHeader("Cache-Control", "private, no-store");
        response.status(200).json(result);
      } catch (error) {
        next(error instanceof HttpError ? error : operationalPurchaseError(error));
      }
    });

  app.patch("/api/v1/supervisor/branches/:branchId/purchase-logs/:purchaseLogId/payment-status", protectedRateLimit, authenticate,
    async (request, response, next) => {
      try {
        const branchId = branchIdSchema.safeParse(request.params.branchId);
        const purchaseLogId = z.uuid().safeParse(request.params.purchaseLogId);
        const body = purchaseLogPaymentStatusBodySchema.safeParse(request.body);
        if (!branchId.success || !purchaseLogId.success || !body.success) throw new HttpError(400, "bad_request", "The request is invalid.");
        const auth = requireAuthContext(request);
        const context = await loadActiveUser(request);
        if (context.must_change_password || context.managed_organizations.length > 0 || !dependencies.operationalAdmin) throw new HttpError(403, "forbidden", "Access is denied.");
        const result = purchaseLogMutationResponseSchema.parse(await dependencies.operationalAdmin.updatePurchaseLogPaymentStatus({
          actorUserId: auth.userId,
          branchId: branchId.data,
          purchaseLogId: purchaseLogId.data,
          paymentStatus: body.data.payment_status,
          reimbursementNote: body.data.reimbursement_note,
          reimbursementPaidByName: body.data.reimbursement_paid_by_name,
        }));
        response.setHeader("Cache-Control", "private, no-store");
        response.status(200).json(result);
      } catch (error) {
        next(error instanceof HttpError ? error : operationalPurchaseError(error));
      }
    });

  app.get("/api/v1/management/organizations/:organizationId/push/public-key", protectedRateLimit, authenticate,
    async (request, response, next) => {
      try {
        const organizationId=organizationIdSchema.safeParse(request.params.organizationId);
        if(!organizationId.success||!emptyQuerySchema.safeParse(request.query).success)throw new HttpError(400,"bad_request","The request is invalid.");
        const auth=requireAuthContext(request),context=await loadActiveUser(request);
        if(context.must_change_password||!context.managed_organizations.some(item=>item.id===organizationId.data))throw new HttpError(403,"forbidden","Access is denied.");
        if(!dependencies.organizationManagerNotifications)throw new HttpError(503,"service_unavailable","Notifications are temporarily unavailable.");
        const publicKey=await dependencies.organizationManagerNotifications.getPublicKey({actorUserId:auth.userId,organizationId:organizationId.data});
        response.setHeader("Cache-Control","private, no-store");
        response.status(200).json({enabled:publicKey!==null,public_key:publicKey});
      }catch(error){next(error instanceof HttpError?error:managerNotificationError(error));}
    });

  app.post("/api/v1/management/organizations/:organizationId/push/subscriptions", protectedRateLimit, authenticate,
    async (request,response,next)=>{
      try{
        const organizationId=organizationIdSchema.safeParse(request.params.organizationId);
        const body=pushSubscriptionBodySchema.safeParse(request.body);
        if(!organizationId.success||!body.success||!emptyQuerySchema.safeParse(request.query).success)throw new HttpError(400,"bad_request","The request is invalid.");
        const auth=requireAuthContext(request),context=await loadActiveUser(request);
        if(context.must_change_password||!context.managed_organizations.some(item=>item.id===organizationId.data))throw new HttpError(403,"forbidden","Access is denied.");
        if(!dependencies.organizationManagerNotifications)throw new HttpError(503,"service_unavailable","Notifications are temporarily unavailable.");
        const result=pushSubscriptionResponseSchema.parse(await dependencies.organizationManagerNotifications.registerSubscription({
          actorUserId:auth.userId,organizationId:organizationId.data,endpoint:body.data.endpoint,
          p256dh:body.data.keys.p256dh,auth:body.data.keys.auth,userAgent:request.header("User-Agent")??null,
          clientIp:request.ip??request.socket.remoteAddress??"unavailable",
        }));
        response.setHeader("Cache-Control","private, no-store");response.status(200).json(result);
      }catch(error){next(error instanceof HttpError?error:managerNotificationError(error));}
    });

  app.delete("/api/v1/management/organizations/:organizationId/push/subscriptions", protectedRateLimit, authenticate,
    async(request,response,next)=>{
      try{
        const organizationId=organizationIdSchema.safeParse(request.params.organizationId);
        const body=pushSubscriptionDeleteBodySchema.safeParse(request.body);
        if(!organizationId.success||!body.success||!emptyQuerySchema.safeParse(request.query).success)throw new HttpError(400,"bad_request","The request is invalid.");
        const auth=requireAuthContext(request),context=await loadActiveUser(request);
        if(context.must_change_password||!context.managed_organizations.some(item=>item.id===organizationId.data))throw new HttpError(403,"forbidden","Access is denied.");
        if(!dependencies.organizationManagerNotifications)throw new HttpError(503,"service_unavailable","Notifications are temporarily unavailable.");
        const result=pushSubscriptionResponseSchema.parse(await dependencies.organizationManagerNotifications.disableSubscription({
          actorUserId:auth.userId,organizationId:organizationId.data,endpoint:body.data.endpoint,
          clientIp:request.ip??request.socket.remoteAddress??"unavailable",
        }));
        response.setHeader("Cache-Control","private, no-store");response.status(200).json(result);
      }catch(error){next(error instanceof HttpError?error:managerNotificationError(error));}
    });

  app.get("/api/v1/management/organizations/:organizationId/notifications", protectedRateLimit, authenticate,
    async(request,response,next)=>{
      try{
        const organizationId=organizationIdSchema.safeParse(request.params.organizationId);
        const query=managerNotificationQuerySchema.safeParse(request.query);
        if(!organizationId.success||!query.success)throw new HttpError(400,"bad_request","The request is invalid.");
        const auth=requireAuthContext(request),context=await loadActiveUser(request);
        if(context.must_change_password||!context.managed_organizations.some(item=>item.id===organizationId.data))throw new HttpError(403,"forbidden","Access is denied.");
        if(!dependencies.organizationManagerNotifications)throw new HttpError(503,"service_unavailable","Notifications are temporarily unavailable.");
        const result=managerNotificationListResponseSchema.parse(await dependencies.organizationManagerNotifications.listNotifications({
          actorUserId:auth.userId,organizationId:organizationId.data,before:query.data.before,limit:query.data.limit,
        }));
        response.setHeader("Cache-Control","private, no-store");response.status(200).json(result);
      }catch(error){next(error instanceof HttpError?error:managerNotificationError(error));}
    });

  app.get("/api/v1/management/organizations/:organizationId/notification-categories-v2", protectedRateLimit, authenticate,
    async(request,response,next)=>{
      try{
        const organizationId=organizationIdSchema.safeParse(request.params.organizationId);
        const query=managerNotificationCursorQuerySchema.safeParse(request.query);
        if(!organizationId.success||!query.success)throw new HttpError(400,"bad_request","The request is invalid.");
        const auth=requireAuthContext(request),context=await loadActiveUser(request);
        if(context.must_change_password||!context.managed_organizations.some(item=>item.id===organizationId.data))throw new HttpError(403,"forbidden","Access is denied.");
        if(!dependencies.organizationManagerNotifications?.listNotificationProjectionCursor)throw new HttpError(503,"service_unavailable","Notifications are temporarily unavailable.");
        const result=managerNotificationProjectionCursorResponseSchema.parse(await dependencies.organizationManagerNotifications.listNotificationProjectionCursor({
          actorUserId:auth.userId,organizationId:organizationId.data,cursor:query.data.cursor??null,limit:query.data.limit,
        }));
        if(result.notifications.some(item=>item.organization_id!==organizationId.data))throw new HttpError(503,"service_unavailable","Notifications are temporarily unavailable.");
        response.setHeader("Cache-Control","private, no-store");response.status(200).json(result);
      }catch(error){next(error instanceof HttpError?error:managerNotificationError(error));}
    });

  app.get("/api/v1/management/organizations/:organizationId/notifications/:notificationId/detail", protectedRateLimit, authenticate,
    async(request,response,next)=>{
      try{
        const organizationId=organizationIdSchema.safeParse(request.params.organizationId);
        const notificationId=z.uuid().safeParse(request.params.notificationId);
        if(!organizationId.success||!notificationId.success)throw new HttpError(400,"bad_request","The request is invalid.");
        const auth=requireAuthContext(request),context=await loadActiveUser(request);
        if(context.must_change_password||!context.managed_organizations.some(item=>item.id===organizationId.data))throw new HttpError(403,"forbidden","Access is denied.");
        if(!dependencies.organizationManagerNotifications?.getNotificationDetail)throw new HttpError(503,"service_unavailable","Notifications are temporarily unavailable.");
        const result=managerNotificationDetailResponseSchema.parse(await dependencies.organizationManagerNotifications.getNotificationDetail({
          actorUserId:auth.userId,organizationId:organizationId.data,notificationId:notificationId.data,
        }));
        if(result.notification.organization_id!==organizationId.data)throw new HttpError(503,"service_unavailable","Notifications are temporarily unavailable.");
        response.setHeader("Cache-Control","private, no-store");response.status(200).json(result);
      }catch(error){next(error instanceof HttpError?error:managerNotificationError(error));}
    });

  app.get("/api/v1/management/organizations/:organizationId/notification-categories", protectedRateLimit, authenticate,
    async(request,response,next)=>{
      try{
        const organizationId=organizationIdSchema.safeParse(request.params.organizationId);
        const query=managerNotificationQuerySchema.safeParse(request.query);
        if(!organizationId.success||!query.success)throw new HttpError(400,"bad_request","The request is invalid.");
        const auth=requireAuthContext(request),context=await loadActiveUser(request);
        if(context.must_change_password||!context.managed_organizations.some(item=>item.id===organizationId.data))throw new HttpError(403,"forbidden","Access is denied.");
        if(!dependencies.organizationManagerNotifications)throw new HttpError(503,"service_unavailable","Notifications are temporarily unavailable.");
        const result=managerNotificationProjectionResponseSchema.parse(await dependencies.organizationManagerNotifications.listNotificationProjection({
          actorUserId:auth.userId,organizationId:organizationId.data,before:query.data.before,limit:query.data.limit,
        }));
        if(result.notifications.some(item=>item.organization_id!==organizationId.data))throw new HttpError(503,"service_unavailable","Notifications are temporarily unavailable.");
        response.setHeader("Cache-Control","private, no-store");response.status(200).json(result);
      }catch(error){next(error instanceof HttpError?error:managerNotificationError(error));}
    });

  app.patch("/api/v1/management/organizations/:organizationId/notifications/:notificationId/read", protectedRateLimit, authenticate,
    async(request,response,next)=>{
      try{
        const organizationId=organizationIdSchema.safeParse(request.params.organizationId);
        const notificationId=z.uuid().safeParse(request.params.notificationId);
        if(!organizationId.success||!notificationId.success||!emptyQuerySchema.safeParse(request.query).success
          ||!emptyQuerySchema.safeParse(request.body??{}).success)throw new HttpError(400,"bad_request","The request is invalid.");
        const auth=requireAuthContext(request),context=await loadActiveUser(request);
        if(context.must_change_password||!context.managed_organizations.some(item=>item.id===organizationId.data))throw new HttpError(403,"forbidden","Access is denied.");
        if(!dependencies.organizationManagerNotifications)throw new HttpError(503,"service_unavailable","Notifications are temporarily unavailable.");
        const result=managerNotificationReadResponseSchema.parse(await dependencies.organizationManagerNotifications.markRead({
          actorUserId:auth.userId,organizationId:organizationId.data,notificationId:notificationId.data,
          clientIp:request.ip??request.socket.remoteAddress??"unavailable",
        }));
        response.setHeader("Cache-Control","private, no-store");response.status(200).json(result);
      }catch(error){next(error instanceof HttpError?error:managerNotificationError(error));}
    });

  app.get("/api/v1/management/organizations/:organizationId/operational-staff", protectedRateLimit, authenticate,
    async (request, response, next) => {
      try {
        const organizationId = organizationIdSchema.safeParse(request.params.organizationId);
        const query = operationalStaffListQuerySchema.safeParse(request.query);
        if (!organizationId.success || !query.success) throw new HttpError(400, "bad_request", "The request is invalid.");
        const auth = requireAuthContext(request);
        const context = await loadActiveUser(request);
        if (context.must_change_password || !dependencies.operationalAdmin) throw new HttpError(403, "forbidden", "Access is denied.");
        const result = await dependencies.operationalAdmin.listManagedStaff({
          actorUserId: auth.userId, organizationId: organizationId.data, page: query.data.page,
          pageSize: query.data.page_size, search: query.data.search, branchId: query.data.branch_id,
          supervisorUserId: query.data.supervisor_user_id,
          role: query.data.operational_role, employmentStatus: query.data.employment_status, date: query.data.date,
        });
        response.setHeader("Cache-Control", "private, no-store");
        response.status(200).json(result);
      } catch (error) {
        next(error instanceof HttpError ? error : new HttpError(403, "forbidden", "Access is denied."));
      }
    });

  app.get("/api/v1/management/organizations/:organizationId/employees", protectedRateLimit, authenticate,
    async (request, response, next) => {
      try {
        const organizationId=organizationIdSchema.safeParse(request.params.organizationId);
        const query=managedEmployeeTeamQuerySchema.safeParse(request.query);
        if(!organizationId.success||!query.success)throw new HttpError(400,"bad_request","The request is invalid.");
        const auth=requireAuthContext(request);const context=await loadActiveUser(request);
        if(context.must_change_password||!context.managed_organizations.some(item=>item.id===organizationId.data)||!dependencies.operationalAdmin?.listManagedEmployeeTeam)throw new HttpError(403,"forbidden","Access is denied.");
        const includeLeftCompanyDate = await isEmployeeLeftCompanyDateReady();
        const result=await dependencies.operationalAdmin.listManagedEmployeeTeam({actorUserId:auth.userId,organizationId:organizationId.data,branchId:query.data.branch_id,month:query.data.month,includeLeftCompanyDate});
        response.setHeader("Cache-Control","private, no-store");response.json(result);
      } catch(error) {
        if(error instanceof HttpError)next(error);
        else if(error instanceof OperationalAccessError)next(new HttpError(403,"forbidden","Access is denied."));
        else next(new HttpError(503,"service_unavailable","Employee team data is temporarily unavailable."));
      }
    });

  app.get("/api/v1/management/organizations/:organizationId/people", protectedRateLimit, authenticate,
    async (request, response, next) => {
      try {
        const organizationId=organizationIdSchema.safeParse(request.params.organizationId);
        const query=managedPeopleDirectoryQuerySchema.safeParse(request.query);
        if(!organizationId.success||!query.success)throw new HttpError(400,"bad_request","The request is invalid.");
        const auth=requireAuthContext(request);const context=await loadActiveUser(request);
        if(context.must_change_password||!context.managed_organizations.some(item=>item.id===organizationId.data)||!dependencies.operationalAdmin?.listManagedPeopleDirectory)throw new HttpError(403,"forbidden","Access is denied.");
        const includeLeftCompanyDate = await isEmployeeLeftCompanyDateReady();
        const result=await dependencies.operationalAdmin.listManagedPeopleDirectory({
          actorUserId:auth.userId,
          organizationId:organizationId.data,
          branchId:query.data.branch_id,
          month:query.data.month??managerInventoryCurrentMonth().slice(0,7),
          search:query.data.search,
          code:query.data.code,
          includeLeftCompanyDate,
          ...(query.data.include_supervisor_health_cards?{includeSupervisorHealthCards:true}:{}),
        });
        response.setHeader("Cache-Control","private, no-store");response.json(result);
      } catch(error) {
        if(error instanceof HttpError)next(error);
        else if(error instanceof OperationalAccessError)next(new HttpError(403,"forbidden","Access is denied."));
        else if(error instanceof OperationalInputError)next(new HttpError(400,"bad_request","The request is invalid."));
        else next(new HttpError(503,"service_unavailable","People directory is temporarily unavailable."));
      }
    });

  app.post("/api/v1/management/organizations/:organizationId/operational-staff/:staffId/supervisor-training", protectedRateLimit, authenticate,
    async (request, response, next) => {
      try {
        const organizationId = organizationIdSchema.safeParse(request.params.organizationId);
        const staffId = staffIdSchema.safeParse(request.params.staffId);
        if (!organizationId.success || !staffId.success) throw new HttpError(400, "bad_request", "The request is invalid.");
        const auth = requireAuthContext(request);
        const context = await loadActiveUser(request);
        if (context.must_change_password || !context.managed_organizations.some((item) => item.id === organizationId.data)
          || !dependencies.operationalAdmin?.startManagedOperationalStaffSupervisorTraining) throw new HttpError(403, "forbidden", "Access is denied.");
        response.status(200).json(await dependencies.operationalAdmin.startManagedOperationalStaffSupervisorTraining({
          actorUserId: auth.userId, organizationId: organizationId.data, staffId: staffId.data,
        }));
      } catch (error) {
        next(error instanceof HttpError ? error : error instanceof OperationalConflictError
          ? new HttpError(409, "conflict", "The employee is already in Supervisor Training.")
          : new HttpError(403, "forbidden", "Access is denied."));
      }
    });

  app.post("/api/v1/management/organizations/:organizationId/operational-staff/:staffId/supervisor-training/cancel", protectedRateLimit, authenticate,
    async (request, response, next) => {
      try {
        const organizationId = organizationIdSchema.safeParse(request.params.organizationId);
        const staffId = staffIdSchema.safeParse(request.params.staffId);
        if (!organizationId.success || !staffId.success) throw new HttpError(400, "bad_request", "The request is invalid.");
        const auth = requireAuthContext(request);
        const context = await loadActiveUser(request);
        if (context.must_change_password || !context.managed_organizations.some((item) => item.id === organizationId.data)
          || !dependencies.operationalAdmin?.cancelManagedOperationalStaffSupervisorTraining) throw new HttpError(403, "forbidden", "Access is denied.");
        response.status(200).json(await dependencies.operationalAdmin.cancelManagedOperationalStaffSupervisorTraining({
          actorUserId: auth.userId, organizationId: organizationId.data, staffId: staffId.data,
        }));
      } catch (error) {
        next(error instanceof HttpError ? error : error instanceof OperationalConflictError
          ? new HttpError(409, "conflict", "The requested change conflicts with current employee data.")
          : new HttpError(403, "forbidden", "Access is denied."));
      }
    });

  app.post("/api/v1/management/organizations/:organizationId/operational-staff/:staffId/supervisor-training/promote", protectedRateLimit, authenticate,
    async (request, response, next) => {
      let newUserId: string | null = null;
      try {
        const organizationId = organizationIdSchema.safeParse(request.params.organizationId);
        const staffId = staffIdSchema.safeParse(request.params.staffId);
        const body = promoteSupervisorTrainingBodySchema.safeParse(request.body);
        if (!organizationId.success || !staffId.success || !body.success) throw new HttpError(400, "bad_request", "The request is invalid.");
        const auth = requireAuthContext(request);
        const context = await loadActiveUser(request);
        if (context.must_change_password || !context.managed_organizations.some((item) => item.id === organizationId.data)
          || !dependencies.operationalAdmin?.getManagedOperationalStaffSupervisorTrainingPromotionState
          || !dependencies.operationalAdmin.promoteManagedOperationalStaffSupervisorTraining) {
          throw new HttpError(403, "forbidden", "Access is denied.");
        }
        const isBranchValid = await auth.userContext.validateActiveBranches(organizationId.data, [body.data.branch_id]);
        if (!isBranchValid) {
          throw new HttpError(403, "forbidden", "Access is denied.");
        }
        const state = await dependencies.operationalAdmin.getManagedOperationalStaffSupervisorTrainingPromotionState({
          actorUserId: auth.userId, organizationId: organizationId.data, staffId: staffId.data,
        });
        const stateRecord = typeof state === "object" && state !== null ? (state as Record<string, unknown>) : null;
        const staffBranchId = typeof stateRecord?.branch_id === "string"
          ? stateRecord.branch_id
          : typeof stateRecord?.branch_id_at_start === "string"
            ? stateRecord.branch_id_at_start
            : null;
        if (!staffBranchId) {
          throw new HttpError(409, "conflict", "Employee branch assignment is unavailable.");
        }
        if (stateRecord && "status" in stateRecord && stateRecord.status === "promoted") {
          response.setHeader("Cache-Control", "private, no-store");
          response.status(200).json(state);
          return;
        }
        try {
          newUserId = (await dependencies.provisioningAdmin.createUser({
            email: body.data.email,
            password: body.data.temporary_password,
          })).id;
        } catch (error) {
          if (error instanceof AdminConflictError) throw new HttpError(409, "conflict", "An account with that email already exists.");
          throw new HttpError(503, "service_unavailable", "Supervisor promotion is temporarily unavailable.");
        }
        const result = await dependencies.operationalAdmin.promoteManagedOperationalStaffSupervisorTraining({
          actorUserId: auth.userId,
          organizationId: organizationId.data,
          staffId: staffId.data,
          newSupervisorUserId: newUserId,
          fullName: body.data.full_name,
          fullNameAr: body.data.full_name_ar,
          branchId: body.data.branch_id,
        });
        response.setHeader("Cache-Control", "private, no-store");
        response.status(201).json(result);
      } catch (error) {
        if (newUserId) {
          try {
            await dependencies.provisioningAdmin.deleteUser(newUserId);
          } catch {
            if (config.nodeEnv !== "test") {
              console.error("Supervisor promotion compensation failed", { requestId: request.id });
            }
          }
        }
        if (error instanceof SupervisorPromotionConflictDiagnosticError) {
          console.error(`SUPERVISOR_PROMOTION_RPC_ERROR ${JSON.stringify({
            requestId: request.id ?? null,
            organizationId: request.params.organizationId,
            staffId: request.params.staffId,
            branchId: (request.body as { branch_id?: string })?.branch_id ?? null,
            rpc: "promote_managed_operational_staff_supervisor_training",
            postgresCode: error.postgresCode,
            constraint: error.constraint,
          })}`);
        }
        next(error instanceof HttpError ? error : error instanceof OperationalConflictError
          ? new HttpError(409, "conflict", "Supervisor promotion conflicts with current employee or team data.")
          : error instanceof OperationalAccessError
            ? new HttpError(403, "forbidden", "Access is denied.")
            : error instanceof OperationalInputError
              ? new HttpError(400, "bad_request", "The request is invalid.")
              : new HttpError(503, "service_unavailable", "Supervisor promotion is temporarily unavailable."));
      }
    });

  app.get("/api/v1/management/organizations/:organizationId/annual-evaluations",protectedRateLimit,authenticate,
    async(request,response,next)=>{try{
      const organizationId=organizationIdSchema.safeParse(request.params.organizationId),query=managedAnnualEvaluationQuerySchema.safeParse(request.query);
      if(!organizationId.success||!query.success)throw new HttpError(400,"bad_request","The request is invalid.");
      const auth=requireAuthContext(request),context=await loadActiveUser(request);
      if(context.must_change_password||!context.managed_organizations.some(item=>item.id===organizationId.data)||!dependencies.operationalAdmin?.getManagedAnnualEvaluationWorkspace)throw new HttpError(403,"forbidden","Access is denied.");
      const result=annualEvaluationWorkspaceSchema.parse(await dependencies.operationalAdmin.getManagedAnnualEvaluationWorkspace({actorUserId:auth.userId,organizationId:organizationId.data,evaluationYear:query.data.evaluation_year,branchId:query.data.branch_id,subjectType:query.data.subject_type,subjectId:query.data.subject_id,state:query.data.state}));
      response.setHeader("Cache-Control","private, no-store");response.status(200).json(result);
    }catch(error){next(error instanceof HttpError?error:error instanceof OperationalAccessError?new HttpError(403,"forbidden","Access is denied."):new HttpError(503,"service_unavailable","Annual Evaluations are temporarily unavailable."));}});

  app.get("/api/v1/management/organizations/:organizationId/annual-evaluations/:evaluationId",protectedRateLimit,authenticate,
    async(request,response,next)=>{try{
      const organizationId=organizationIdSchema.safeParse(request.params.organizationId),evaluationId=z.uuid().safeParse(request.params.evaluationId);
      if(!organizationId.success||!evaluationId.success)throw new HttpError(400,"bad_request","The request is invalid.");
      const auth=requireAuthContext(request),context=await loadActiveUser(request);
      if(context.must_change_password||!context.managed_organizations.some(item=>item.id===organizationId.data)||!dependencies.operationalAdmin?.getManagedAnnualEvaluationDetail)throw new HttpError(403,"forbidden","Access is denied.");
      const result=annualEvaluationDetailSchema.parse(await dependencies.operationalAdmin.getManagedAnnualEvaluationDetail({actorUserId:auth.userId,organizationId:organizationId.data,evaluationId:evaluationId.data}));
      response.setHeader("Cache-Control","private, no-store");response.status(200).json(result);
    }catch(error){next(error instanceof HttpError?error:error instanceof OperationalAccessError?new HttpError(403,"forbidden","Access is denied."):new HttpError(503,"service_unavailable","Annual Evaluation detail is temporarily unavailable."));}});

  app.put("/api/v1/management/organizations/:organizationId/annual-evaluations/draft",protectedRateLimit,authenticate,
    async(request,response,next)=>{try{
      const organizationId=organizationIdSchema.safeParse(request.params.organizationId),body=managedAnnualEvaluationDraftSchema.safeParse(request.body);
      if(!organizationId.success||!body.success)throw new HttpError(400,"bad_request","The request is invalid.");
      const auth=requireAuthContext(request),context=await loadActiveUser(request);
      if(context.must_change_password||!context.managed_organizations.some(item=>item.id===organizationId.data)||!dependencies.operationalAdmin?.saveManagedAnnualEvaluationDraft)throw new HttpError(403,"forbidden","Access is denied.");
      const result=annualEvaluationDetailSchema.parse(await dependencies.operationalAdmin.saveManagedAnnualEvaluationDraft({actorUserId:auth.userId,organizationId:organizationId.data,branchId:body.data.branch_id,evaluationYear:body.data.evaluation_year,subjectType:body.data.subject_type,subjectId:body.data.subject_id,expectedRevision:body.data.expected_revision,scores:body.data.scores}));
      response.setHeader("Cache-Control","private, no-store");response.status(200).json(result);
    }catch(error){next(error instanceof HttpError?error:error instanceof OperationalConflictError?new HttpError(409,"conflict","This evaluation changed. Refresh and try again."):error instanceof OperationalInputError?new HttpError(422,"bad_request","Check the evaluation scores."):error instanceof OperationalAccessError?new HttpError(403,"forbidden","Access is denied."):new HttpError(503,"service_unavailable","Unable to save this Annual Evaluation."));}});

  app.post("/api/v1/management/organizations/:organizationId/annual-evaluations/:evaluationId/submit",protectedRateLimit,authenticate,
    async(request,response,next)=>{try{
      const organizationId=organizationIdSchema.safeParse(request.params.organizationId),evaluationId=z.uuid().safeParse(request.params.evaluationId),body=managedAnnualEvaluationSubmitSchema.safeParse(request.body);
      if(!organizationId.success||!evaluationId.success||!body.success)throw new HttpError(400,"bad_request","The request is invalid.");
      const auth=requireAuthContext(request),context=await loadActiveUser(request);
      if(context.must_change_password||!context.managed_organizations.some(item=>item.id===organizationId.data)||!dependencies.operationalAdmin?.submitManagedAnnualEvaluation)throw new HttpError(403,"forbidden","Access is denied.");
      const result=annualEvaluationDetailSchema.parse(await dependencies.operationalAdmin.submitManagedAnnualEvaluation({actorUserId:auth.userId,organizationId:organizationId.data,evaluationId:evaluationId.data,expectedRevision:body.data.expected_revision}));
      response.setHeader("Cache-Control","private, no-store");response.status(200).json(result);
    }catch(error){next(error instanceof HttpError?error:error instanceof OperationalConflictError?new HttpError(409,"conflict","This evaluation changed or is incomplete."):error instanceof OperationalInputError?new HttpError(422,"bad_request","Rate all 20 criteria before submitting."):error instanceof OperationalAccessError?new HttpError(403,"forbidden","Access is denied."):new HttpError(503,"service_unavailable","Unable to submit this Annual Evaluation."));}});

  app.get("/api/v1/management/organizations/:organizationId/monthly-supervisor-evaluations",protectedRateLimit,authenticate,
    async(request,response,next)=>{try{
      const organizationId=organizationIdSchema.safeParse(request.params.organizationId),query=managedMonthlySupervisorEvaluationQuerySchema.safeParse(request.query);
      if(!organizationId.success||!query.success)throw new HttpError(400,"bad_request","The request is invalid.");
      const auth=requireAuthContext(request),context=await loadActiveUser(request);
      if(context.must_change_password||!context.managed_organizations.some(item=>item.id===organizationId.data)||!dependencies.operationalAdmin?.getManagedMonthlySupervisorEvaluationWorkspace)throw new HttpError(403,"forbidden","Access is denied.");
      const result=monthlySupervisorEvaluationWorkspaceSchema.parse(await dependencies.operationalAdmin.getManagedMonthlySupervisorEvaluationWorkspace({actorUserId:auth.userId,organizationId:organizationId.data,evaluationMonth:query.data.month}));
      response.setHeader("Cache-Control","private, no-store");response.status(200).json(result);
    }catch(error){next(error instanceof HttpError?error:error instanceof OperationalInputError?new HttpError(422,"unprocessable_entity","Monthly Supervisor Evaluation is unavailable for this month."):error instanceof OperationalAccessError?new HttpError(403,"forbidden","Access is denied."):new HttpError(503,"service_unavailable","Monthly Supervisor Evaluations are temporarily unavailable."));}});

  app.get("/api/v1/management/organizations/:organizationId/monthly-supervisor-evaluations/:evaluationId",protectedRateLimit,authenticate,
    async(request,response,next)=>{try{
      const organizationId=organizationIdSchema.safeParse(request.params.organizationId),evaluationId=z.uuid().safeParse(request.params.evaluationId);
      if(!organizationId.success||!evaluationId.success||!emptyQuerySchema.safeParse(request.query).success)throw new HttpError(400,"bad_request","The request is invalid.");
      const auth=requireAuthContext(request),context=await loadActiveUser(request);
      if(context.must_change_password||!context.managed_organizations.some(item=>item.id===organizationId.data)||!dependencies.operationalAdmin?.getManagedMonthlySupervisorEvaluationDetail)throw new HttpError(403,"forbidden","Access is denied.");
      const result=monthlySupervisorEvaluationDetailSchema.parse(await dependencies.operationalAdmin.getManagedMonthlySupervisorEvaluationDetail({actorUserId:auth.userId,organizationId:organizationId.data,evaluationId:evaluationId.data}));
      response.setHeader("Cache-Control","private, no-store");response.status(200).json(result);
    }catch(error){next(error instanceof HttpError?error:error instanceof OperationalAccessError?new HttpError(403,"forbidden","Access is denied."):new HttpError(503,"service_unavailable","Monthly Supervisor Evaluation detail is temporarily unavailable."));}});

  app.put("/api/v1/management/organizations/:organizationId/monthly-supervisor-evaluations/:supervisorUserId/draft",protectedRateLimit,authenticate,
    async(request,response,next)=>{try{
      const organizationId=organizationIdSchema.safeParse(request.params.organizationId),supervisorUserId=z.uuid().safeParse(request.params.supervisorUserId),body=managedMonthlySupervisorEvaluationDraftSchema.safeParse(request.body);
      if(!organizationId.success||!supervisorUserId.success||!body.success||!emptyQuerySchema.safeParse(request.query).success)throw new HttpError(400,"bad_request","The request is invalid.");
      const auth=requireAuthContext(request),context=await loadActiveUser(request);
      if(context.must_change_password||!context.managed_organizations.some(item=>item.id===organizationId.data)||!dependencies.operationalAdmin?.saveManagedMonthlySupervisorEvaluationDraft)throw new HttpError(403,"forbidden","Access is denied.");
      const result=monthlySupervisorEvaluationDetailSchema.parse(await dependencies.operationalAdmin.saveManagedMonthlySupervisorEvaluationDraft({actorUserId:auth.userId,organizationId:organizationId.data,supervisorUserId:supervisorUserId.data,evaluationMonth:body.data.evaluation_month,expectedRevision:body.data.expected_revision,scores:body.data.scores}));
      response.setHeader("Cache-Control","private, no-store");response.status(200).json(result);
    }catch(error){next(error instanceof HttpError?error:error instanceof OperationalConflictError?new HttpError(409,"conflict","This evaluation changed, is immutable, or its Supervisor scope changed."):error instanceof OperationalInputError?new HttpError(422,"unprocessable_entity","Check the evaluation scores."):error instanceof OperationalAccessError?new HttpError(403,"forbidden","Access is denied."):new HttpError(503,"service_unavailable","Unable to save this Monthly Supervisor Evaluation."));}});

  app.post("/api/v1/management/organizations/:organizationId/monthly-supervisor-evaluations/:evaluationId/submit",protectedRateLimit,authenticate,
    async(request,response,next)=>{try{
      const organizationId=organizationIdSchema.safeParse(request.params.organizationId),evaluationId=z.uuid().safeParse(request.params.evaluationId),body=managedMonthlySupervisorEvaluationSubmitSchema.safeParse(request.body);
      if(!organizationId.success||!evaluationId.success||!body.success||!emptyQuerySchema.safeParse(request.query).success)throw new HttpError(400,"bad_request","The request is invalid.");
      const auth=requireAuthContext(request),context=await loadActiveUser(request);
      if(context.must_change_password||!context.managed_organizations.some(item=>item.id===organizationId.data)||!dependencies.operationalAdmin?.submitManagedMonthlySupervisorEvaluation)throw new HttpError(403,"forbidden","Access is denied.");
      const result=monthlySupervisorEvaluationDetailSchema.parse(await dependencies.operationalAdmin.submitManagedMonthlySupervisorEvaluation({actorUserId:auth.userId,organizationId:organizationId.data,evaluationId:evaluationId.data,expectedRevision:body.data.expected_revision}));
      response.setHeader("Cache-Control","private, no-store");response.status(200).json(result);
    }catch(error){next(error instanceof HttpError?error:error instanceof OperationalConflictError?new HttpError(409,"conflict","This evaluation changed or its Supervisor scope changed."):error instanceof OperationalInputError?new HttpError(422,"unprocessable_entity","Rate all 10 criteria before submitting."):error instanceof OperationalAccessError?new HttpError(403,"forbidden","Access is denied."):new HttpError(503,"service_unavailable","Unable to submit this Monthly Supervisor Evaluation."));}});

  app.get("/api/v1/management/organizations/:organizationId/purchase-logs", protectedRateLimit, authenticate,
    async (request, response, next) => {
      try {
        const organizationId=organizationIdSchema.safeParse(request.params.organizationId),query=managedPurchaseLogQuerySchema.safeParse(request.query);
        if(!organizationId.success||!query.success)throw new HttpError(400,"bad_request","The request is invalid.");
        const auth=requireAuthContext(request),context=await loadActiveUser(request);
        if(context.must_change_password||!context.managed_organizations.some(item=>item.id===organizationId.data)||!dependencies.operationalAdmin?.listManagedPurchaseLogs)throw new HttpError(403,"forbidden","Access is denied.");
        const result=managedPurchaseLogListResponseSchema.parse(await dependencies.operationalAdmin.listManagedPurchaseLogs({actorUserId:auth.userId,organizationId:organizationId.data,branchId:query.data.branch_id,category:query.data.category,paymentStatus:query.data.payment_status,dateFrom:query.data.date_from,dateTo:query.data.date_to}));
        response.setHeader("Cache-Control","private, no-store");response.status(200).json(result);
      } catch(error) { next(error instanceof HttpError?error:error instanceof OperationalAccessError?new HttpError(403,"forbidden","Access is denied."):new HttpError(503,"service_unavailable","Purchase Logs are temporarily unavailable.")); }
    });

  app.get("/api/v1/management/organizations/:organizationId/purchase-logs/:purchaseLogId/receipt/read-url", protectedRateLimit, authenticate,
    async (request, response, next) => {
      try {
        const organizationId=organizationIdSchema.safeParse(request.params.organizationId),purchaseLogId=z.uuid().safeParse(request.params.purchaseLogId);
        if(!organizationId.success||!purchaseLogId.success||!emptyQuerySchema.safeParse(request.query).success)throw new HttpError(400,"bad_request","The request is invalid.");
        const auth=requireAuthContext(request),context=await loadActiveUser(request);
        if(context.must_change_password||!context.managed_organizations.some(item=>item.id===organizationId.data)||!dependencies.operationalAdmin?.createManagedPurchaseLogReceiptReadUrl)throw new HttpError(403,"forbidden","Access is denied.");
        const result=receiptReadUrlResponseSchema.parse(await dependencies.operationalAdmin.createManagedPurchaseLogReceiptReadUrl({actorUserId:auth.userId,organizationId:organizationId.data,purchaseLogId:purchaseLogId.data}));
        response.setHeader("Cache-Control","private, no-store");
        response.setHeader("X-Content-Type-Options","nosniff");
        response.status(200).json(result);
      } catch(error) { next(error instanceof HttpError?error:operationalPurchaseError(error)); }
    });

  app.get("/api/v1/management/organizations/:organizationId/supplier-receivings", protectedRateLimit, authenticate,
    async (request, response, next) => {
      try {
        const organizationId=organizationIdSchema.safeParse(request.params.organizationId),query=managedSupplierReceivingQuerySchema.safeParse(request.query);
        if(!organizationId.success||!query.success)throw new HttpError(400,"bad_request","The request is invalid.");
        const auth=requireAuthContext(request),context=await loadActiveUser(request);
        if(context.must_change_password||!context.managed_organizations.some(item=>item.id===organizationId.data)||!dependencies.operationalAdmin?.listManagedSupplierReceivings)throw new HttpError(403,"forbidden","Access is denied.");
        const result=managedSupplierReceivingListResponseSchema.parse(await dependencies.operationalAdmin.listManagedSupplierReceivings({actorUserId:auth.userId,organizationId:organizationId.data,branchId:query.data.branch_id,category:query.data.category,supplierId:query.data.supplier_id,dateFrom:query.data.date_from,dateTo:query.data.date_to}));
        response.setHeader("Cache-Control","private, no-store");response.status(200).json(result);
      } catch(error) { next(error instanceof HttpError?error:error instanceof OperationalAccessError?new HttpError(403,"forbidden","Access is denied."):new HttpError(503,"service_unavailable","Supplier Receiving is temporarily unavailable.")); }
    });

  app.get("/api/v1/management/organizations/:organizationId/supplier-receivings/:supplierReceivingId/photo/read-url", protectedRateLimit, authenticate,
    async (request, response, next) => {
      try {
        const organizationId=organizationIdSchema.safeParse(request.params.organizationId),supplierReceivingId=z.uuid().safeParse(request.params.supplierReceivingId);
        if(!organizationId.success||!supplierReceivingId.success||!emptyQuerySchema.safeParse(request.query).success)throw new HttpError(400,"bad_request","The request is invalid.");
        const auth=requireAuthContext(request),context=await loadActiveUser(request);
        if(context.must_change_password||!context.managed_organizations.some(item=>item.id===organizationId.data)||!dependencies.operationalAdmin?.createManagedSupplierReceivingPhotoReadUrl)throw new HttpError(403,"forbidden","Access is denied.");
        const result=receiptReadUrlResponseSchema.parse(await dependencies.operationalAdmin.createManagedSupplierReceivingPhotoReadUrl({actorUserId:auth.userId,organizationId:organizationId.data,supplierReceivingId:supplierReceivingId.data}));
        response.setHeader("Cache-Control","private, no-store");
        response.setHeader("X-Content-Type-Options","nosniff");
        response.status(200).json(result);
      } catch(error) { next(error instanceof HttpError?error:operationalSupplierReceivingError(error)); }
    });

  app.get("/api/v1/management/organizations/:organizationId/maintenance-issues", protectedRateLimit, authenticate,
    async(request,response,next)=>{
      try{
        const organizationId=organizationIdSchema.safeParse(request.params.organizationId);
        if(!organizationId.success)throw new HttpError(400,"bad_request","The request is invalid.");
        const contract=maintenanceContract(request);
        if(contract==="phase2"){
          await requireMaintenancePaginationReady();
          const query=managedMaintenanceIssuePageQuerySchema.safeParse(request.query);
          if(!query.success)throw new HttpError(400,"bad_request","The request is invalid.");
          const auth=requireAuthContext(request),context=await loadActiveUser(request);
          if(context.must_change_password||!context.managed_organizations.some(item=>item.id===organizationId.data)||!dependencies.operationalAdmin?.listManagedMaintenanceIssuesPage)throw new HttpError(403,"forbidden","Access is denied.");
          const operationalResult=await dependencies.operationalAdmin.listManagedMaintenanceIssuesPage({
            actorUserId:auth.userId,
            organizationId:organizationId.data,
            branchId:query.data.branch_id??null,
            locationScope:query.data.location_scope??null,
            status:query.data.status??null,
            priority:query.data.priority??null,
            category:query.data.category??null,
            search:query.data.search??null,
            dateFrom:query.data.date_from??null,
            dateTo:query.data.date_to??null,
            cursorCreatedAt:query.data.cursor_created_at??null,
            cursorId:query.data.cursor_id??null,
            pageSize:query.data.page_size,
            includeCounts:query.data.include_counts,
          });
          const result=managedMaintenanceIssuePageResponseSchema.parse(operationalResult);
          response.setHeader("Cache-Control","private, no-store");response.status(200).json(result);
          return;
        }
        const query=managedMaintenanceIssueQuerySchema.safeParse(request.query);
        if(!query.success)throw new HttpError(400,"bad_request","The request is invalid.");
        const auth=requireAuthContext(request),context=await loadActiveUser(request);
        if(context.must_change_password||!context.managed_organizations.some(item=>item.id===organizationId.data)||!dependencies.operationalAdmin?.listManagedMaintenanceIssues)throw new HttpError(403,"forbidden","Access is denied.");
        const operationalResult=await dependencies.operationalAdmin.listManagedMaintenanceIssues({actorUserId:auth.userId,organizationId:organizationId.data,branchId:query.data.branch_id,status:query.data.status,priority:query.data.priority,category:query.data.category,dateFrom:query.data.date_from,dateTo:query.data.date_to,contract});
        const result=contract==="phase1"?managedMaintenanceIssueListResponseSchema.parse(operationalResult):managedMaintenanceIssueLegacyListResponseSchema.parse(operationalResult);
        response.setHeader("Cache-Control","private, no-store");response.status(200).json(result);
      }catch(error){next(error instanceof HttpError?error:operationalMaintenanceIssueError(error));}
    });

  app.get("/api/v1/management/organizations/:organizationId/maintenance-issues/:issueId", protectedRateLimit, authenticate,
    async(request,response,next)=>{
      try{
        const organizationId=organizationIdSchema.safeParse(request.params.organizationId),issueId=z.uuid().safeParse(request.params.issueId);
        if(!organizationId.success||!issueId.success||!emptyQuerySchema.safeParse(request.query).success)throw new HttpError(400,"bad_request","The request is invalid.");
        await requireMaintenancePaginationReady();
        const auth=requireAuthContext(request),context=await loadActiveUser(request);
        if(context.must_change_password||!context.managed_organizations.some(item=>item.id===organizationId.data)||!dependencies.operationalAdmin?.getManagedMaintenanceIssueDetail)throw new HttpError(403,"forbidden","Access is denied.");
        const operationalResult=await dependencies.operationalAdmin.getManagedMaintenanceIssueDetail({actorUserId:auth.userId,organizationId:organizationId.data,issueId:issueId.data});
        const result=managedMaintenanceIssueDetailResponseSchema.parse(operationalResult);
        response.setHeader("Cache-Control","private, no-store");response.status(200).json(result);
      }catch(error){next(error instanceof HttpError?error:operationalMaintenanceIssueError(error));}
    });

  app.get("/api/v1/management/organizations/:organizationId/maintenance-issues/:issueId/photos/:attachmentId/read-url", protectedRateLimit, authenticate,
    async(request,response,next)=>{
      try{
        const organizationId=organizationIdSchema.safeParse(request.params.organizationId),issueId=z.uuid().safeParse(request.params.issueId),attachmentId=z.uuid().safeParse(request.params.attachmentId);
        if(!organizationId.success||!issueId.success||!attachmentId.success||!emptyQuerySchema.safeParse(request.query).success)throw new HttpError(400,"bad_request","The request is invalid.");
        await requireMaintenancePaginationReady();
        const auth=requireAuthContext(request),context=await loadActiveUser(request);
        if(context.must_change_password||!context.managed_organizations.some(item=>item.id===organizationId.data)||!dependencies.operationalAdmin?.createManagedMaintenanceIssueAttachmentReadUrl)throw new HttpError(403,"forbidden","Access is denied.");
        const result=receiptReadUrlResponseSchema.parse(await dependencies.operationalAdmin.createManagedMaintenanceIssueAttachmentReadUrl({actorUserId:auth.userId,organizationId:organizationId.data,issueId:issueId.data,attachmentId:attachmentId.data}));
        response.setHeader("Cache-Control","private, no-store");response.setHeader("X-Content-Type-Options","nosniff");response.status(200).json(result);
      }catch(error){next(error instanceof HttpError?error:operationalMaintenanceAttachmentReadError(error));}
    });

  app.post("/api/v1/management/organizations/:organizationId/maintenance-issues", protectedRateLimit, authenticate, maintenanceIssuePhotoRawBody,
    async(request,response,next)=>{
      try{
        const organizationId=organizationIdSchema.safeParse(request.params.organizationId);
        let rawPayload: unknown = request.body;
        let photos: Array<{ bytes: Buffer; mimeType: z.infer<typeof maintenanceIssuePhotoMime>; originalName: string }> = [];
        if (Buffer.isBuffer(request.body)) {
          if (request.header("Content-Type")?.split(";")[0]?.trim().toLowerCase() !== "application/vnd.maintenance-issue+json") {
            throw new HttpError(400, "bad_request", "The request is invalid.");
          }
          let decoded: unknown;
          try {
            decoded = JSON.parse(request.body.toString("utf8"));
          } catch {
            throw new HttpError(400, "bad_request", "The request is invalid.");
          }
          const envelope = maintenanceIssueCreateEnvelopeSchema.safeParse(decoded);
          if (!envelope.success) throw new HttpError(400, "bad_request", "The request is invalid.");
          rawPayload = envelope.data.issue;
          const uploadedBeforePhotos = envelope.data.before_photos ?? (envelope.data.before_photo ? [envelope.data.before_photo] : []);
          photos = uploadedBeforePhotos.map((photo, index) => ({
            bytes: Buffer.from(photo.content_base64, "base64"),
            mimeType: photo.mime_type,
            originalName: photo.original_name?.trim() || `reported-photo-${index + 1}`,
          }));
        }
        const body=maintenanceIssueBodySchema.safeParse(rawPayload);
        if(!organizationId.success||!body.success||!emptyQuerySchema.safeParse(request.query).success)throw new HttpError(400,"bad_request","The request is invalid.");
        const idempotencyHeader=request.header("Idempotency-Key");
        const idempotencyKey=idempotencyHeader?idempotencySchema.safeParse(idempotencyHeader):null;
        if(idempotencyKey&&!idempotencyKey.success)throw new HttpError(400,"bad_request","The request is invalid.");
        const parsedIdempotencyKey=idempotencyKey?.success?idempotencyKey.data:null;
        const contract=maintenanceMutationContract(request);
        const auth=requireAuthContext(request),context=await loadActiveUser(request);
        if(context.must_change_password||!context.managed_organizations.some(item=>item.id===organizationId.data)||!dependencies.operationalAdmin?.createManagerOfficeMaintenanceIssue)throw new HttpError(403,"forbidden","Access is denied.");
        const serviceResult=await dependencies.operationalAdmin.createManagerOfficeMaintenanceIssue({actorUserId:auth.userId,organizationId:organizationId.data,idempotencyKey:parsedIdempotencyKey,payload:body.data,photos,contract});
        const created=maintenanceIssueCreateResultWasCreated(serviceResult);
        const responsePayload=maintenanceIssueCreateResponsePayload(serviceResult);
        const result=contract==="phase1"?maintenanceIssueMutationResponseSchema.parse(responsePayload):maintenanceIssueLegacyMutationResponseSchema.parse(responsePayload);
        response.setHeader("Cache-Control","private, no-store");response.status(created?201:200).json(result);
        if(created)void dependencies.maintenancePush?.notifyMaintenanceIssueCreated({
          issueId: result.maintenance_issue.id,
          branchId: result.maintenance_issue.branch_id,
          branchName: result.maintenance_issue.branch_name,
          priority: result.maintenance_issue.priority,
          title: result.maintenance_issue.title,
        }).catch(()=>undefined);
      }catch(error){next(error instanceof HttpError?error:error instanceof OperationalAccessError?new HttpError(403,"forbidden","Access is denied."):new HttpError(503,"service_unavailable","Maintenance Issues are temporarily unavailable."));}
    });

  app.get("/api/v1/management/organizations/:organizationId/maintenance-purchases", protectedRateLimit, authenticate,
    async(request,response,next)=>{try{const organizationId=organizationIdSchema.safeParse(request.params.organizationId),query=managedMaintenancePurchaseQuerySchema.safeParse(request.query);if(!organizationId.success||!query.success||!dependencies.operationalAdmin?.listManagedMaintenancePurchases)throw new HttpError(400,"bad_request","The request is invalid.");const auth=requireAuthContext(request),context=await loadActiveUser(request);if(context.must_change_password||!context.managed_organizations.some(item=>item.id===organizationId.data))throw new HttpError(403,"forbidden","Access is denied.");const result=managedMaintenancePurchaseListSchema.parse(await dependencies.operationalAdmin.listManagedMaintenancePurchases({actorUserId:auth.userId,organizationId:organizationId.data,branchId:query.data.branch_id,issueStatus:query.data.issue_status,paymentStatus:query.data.payment_status,vendor:query.data.vendor,dateFrom:query.data.date_from,dateTo:query.data.date_to,purchaseType:query.data.purchase_type}));response.setHeader("Cache-Control","private, no-store");response.status(200).json(result);}catch(error){next(error instanceof HttpError?error:error instanceof OperationalAccessError?new HttpError(403,"forbidden","Access is denied."):new HttpError(503,"service_unavailable","Maintenance Purchases are temporarily unavailable."));}});

  app.get("/api/v1/management/organizations/:organizationId/maintenance-purchases/:purchaseId/receipt/read-url", protectedRateLimit, authenticate,
    async(request,response,next)=>{try{const organizationId=organizationIdSchema.safeParse(request.params.organizationId),purchaseId=z.uuid().safeParse(request.params.purchaseId),query=maintenancePurchaseReceiptReadUrlQuerySchema.safeParse(request.query);if(!organizationId.success||!purchaseId.success||!query.success)throw new HttpError(400,"bad_request","The request is invalid.");const auth=requireAuthContext(request),context=await loadActiveUser(request);if(context.must_change_password||!context.managed_organizations.some(item=>item.id===organizationId.data)||!dependencies.operationalAdmin?.createManagedMaintenancePurchaseReceiptReadUrl)throw new HttpError(403,"forbidden","Access is denied.");const result=receiptReadUrlResponseSchema.parse(await dependencies.operationalAdmin.createManagedMaintenancePurchaseReceiptReadUrl({actorUserId:auth.userId,organizationId:organizationId.data,purchaseId:purchaseId.data,attachmentId:query.data.attachment_id??null}));response.setHeader("Cache-Control","private, no-store");response.setHeader("X-Content-Type-Options","nosniff");response.status(200).json(result);}catch(error){next(error instanceof HttpError?error:error instanceof OperationalAttachmentNotFoundError?new HttpError(404,"not_found","The receipt is unavailable."):error instanceof OperationalAccessError?new HttpError(403,"forbidden","Access is denied."):new HttpError(503,"service_unavailable","The receipt is unavailable."));}});

  app.get("/api/v1/management/organizations/:organizationId/supervisor-teams", protectedRateLimit, authenticate,
    async (request, response, next) => {
      try {
        const organizationId = organizationIdSchema.safeParse(request.params.organizationId);
        if (!organizationId.success) throw new HttpError(400, "bad_request", "The request is invalid.");
        const auth = requireAuthContext(request);
        const context = await loadActiveUser(request);
        if (context.must_change_password || !dependencies.operationalAdmin) throw new HttpError(403, "forbidden", "Access is denied.");
        const result = await dependencies.operationalAdmin.listManagedTeams(auth.userId, organizationId.data);
        response.setHeader("Cache-Control", "private, no-store");
        response.status(200).json(result);
      } catch (error) {
        next(error instanceof HttpError ? error : new HttpError(403, "forbidden", "Access is denied."));
      }
    });

  app.get("/api/v1/management/organizations/:organizationId/branches/:branchId/eligible-supervisors", protectedRateLimit, authenticate,
    async (request, response, next) => {
      try {
        const organizationId = organizationIdSchema.safeParse(request.params.organizationId);
        const branchId = branchIdSchema.safeParse(request.params.branchId);
        if (!organizationId.success || !branchId.success || !emptyQuerySchema.safeParse(request.query).success) throw new HttpError(400, "bad_request", "The request is invalid.");
        const auth = requireAuthContext(request); const context = await loadActiveUser(request);
        if (context.must_change_password || !dependencies.operationalAdmin) throw new HttpError(403, "forbidden", "Access is denied.");
        response.setHeader("Cache-Control", "private, no-store");
        response.status(200).json(await dependencies.operationalAdmin.listEligibleSupervisors(auth.userId, organizationId.data, branchId.data));
      } catch (error) { next(error instanceof HttpError ? error : new HttpError(403, "forbidden", "Access is denied.")); }
    });

  app.post("/api/v1/supervisor/branches/:branchId/checklists/:checklistType/items/:itemId/evidence",
    authenticate,evidenceUploadRateLimit,evidenceConcurrency,evidenceLengthGuard,evidenceRawBody,async(request,response,next)=>{try{
      const branch=branchIdSchema.safeParse(request.params.branchId),type=openingTypeSchema.safeParse(request.params.checklistType),item=z.string().min(1).max(80).safeParse(request.params.itemId);
      const mime=request.header("content-type");
      if(!branch.success||!type.success||!item.success||!mime||!Buffer.isBuffer(request.body)||request.body.length!==Number(request.header("content-length")))throw new HttpError(400,"bad_request","The evidence photo is invalid.");
      const auth=requireAuthContext(request),context=await loadActiveUser(request);if(context.must_change_password||!dependencies.evidenceService)throw new HttpError(403,"forbidden","Access is denied.");
      const evidence=await dependencies.evidenceService.upload({actorUserId:auth.userId,branchId:branch.data,checklistType:type.data,itemId:item.data,bytes:request.body,declaredMime:mime,requestId:request.id});
      response.setHeader("Cache-Control","private, no-store");response.setHeader("X-Content-Type-Options","nosniff");response.status(201).json({evidence});
    }catch(error){next(error instanceof HttpError?error:evidenceError(error));}});

  app.delete("/api/v1/evidence/:evidenceId",protectedRateLimit,authenticate,async(request,response,next)=>{try{
    const id=z.uuid().safeParse(request.params.evidenceId);if(!id.success||!emptyQuerySchema.safeParse(request.query).success)throw new HttpError(400,"bad_request","The request is invalid.");
    const auth=requireAuthContext(request),context=await loadActiveUser(request);if(context.must_change_password||!dependencies.evidenceService)throw new HttpError(403,"forbidden","Access is denied.");
    await dependencies.evidenceService.retire(auth.userId,id.data,request.id);response.setHeader("Cache-Control","private, no-store");response.status(204).end();
  }catch(error){next(error instanceof HttpError?error:evidenceError(error));}});

  app.get("/api/v1/evidence/:evidenceId/read-url",protectedRateLimit,authenticate,async(request,response,next)=>{try{
    const id=z.uuid().safeParse(request.params.evidenceId);if(!id.success||!emptyQuerySchema.safeParse(request.query).success)throw new HttpError(400,"bad_request","The request is invalid.");
    const auth=requireAuthContext(request),context=await loadActiveUser(request);if(context.must_change_password||!dependencies.evidenceService)throw new HttpError(403,"forbidden","Access is denied.");
    const result=await dependencies.evidenceService.createReadUrl(auth.userId,id.data);response.setHeader("Cache-Control","private, no-store");response.setHeader("X-Content-Type-Options","nosniff");response.status(200).json(result);
  }catch(error){next(error instanceof HttpError?error:evidenceError(error));}});

	  app.get("/api/v1/supervisor/notifications",protectedRateLimit,authenticate,async(request,response,next)=>{try{
	    if(!emptyQuerySchema.safeParse(request.query).success)throw new HttpError(400,"bad_request","The request is invalid.");
	    const auth=requireAuthContext(request),context=await loadActiveUser(request);
	    if(context.must_change_password||context.managed_organizations.length>0||!dependencies.checklistPersistence?.listSupervisorNotifications)throw new HttpError(403,"forbidden","Access is denied.");
	    const notifications=supervisorNotificationListSchema.parse(await dependencies.checklistPersistence.listSupervisorNotifications(auth.userId));
	    const unreadCount=notifications.filter((item)=>item.read_at===null&&item.resolved_at===null).length;
	    const result=supervisorNotificationResponseSchema.parse({notifications,unread_count:unreadCount});
	    response.setHeader("Cache-Control","private, no-store");response.status(200).json(result);
	  }catch(error){next(error instanceof HttpError?error:checklistError(error));}});

	  app.patch("/api/v1/supervisor/notifications/:notificationId/read",protectedRateLimit,authenticate,async(request,response,next)=>{try{
	    const id=z.uuid().safeParse(request.params.notificationId);
	    if(!id.success||!emptyQuerySchema.safeParse(request.query).success||!emptyQuerySchema.safeParse(request.body??{}).success)throw new HttpError(400,"bad_request","The request is invalid.");
	    const auth=requireAuthContext(request),context=await loadActiveUser(request);
	    if(context.must_change_password||context.managed_organizations.length>0||!dependencies.checklistPersistence?.markSupervisorNotificationRead)throw new HttpError(403,"forbidden","Access is denied.");
	    const rows=supervisorNotificationListSchema.max(1).parse(await dependencies.checklistPersistence.markSupervisorNotificationRead(auth.userId,id.data));
	    const notification=rows[0];
	    if(!notification)throw new HttpError(404,"not_found","Notification not found.");
	    response.setHeader("Cache-Control","private, no-store");response.status(200).json({notification});
	  }catch(error){next(error instanceof HttpError?error:checklistError(error));}});

	  app.get("/api/v1/supervisor/branches/:branchId/daily-audit/current-state",protectedRateLimit,authenticate,async(request,response,next)=>{try{const branch=branchIdSchema.safeParse(request.params.branchId),query=z.object({business_date:dateOnlySchema}).strict().safeParse(request.query);if(!branch.success||!query.success)throw new HttpError(400,"bad_request","The request is invalid.");const auth=requireAuthContext(request),context=await loadActiveUser(request),op=dependencies.operationalAdmin;if(context.must_change_password||context.managed_organizations.length>0||!op?.getSupervisorDailyAuditCurrentState||!op.resolveDailyAuditGrantBranchScope||!op.resolveDailyAuditManualAccessUser)throw new HttpError(403,"forbidden","Access is denied.");const identity=await validateDailyAuditGrant({cookies:request.headers.cookie,actorUserId:auth.userId,targetBranchId:branch.data,pinCrypto:dependencies.pinCrypto,getBranchScope:(targetBranchId)=>op.resolveDailyAuditGrantBranchScope!(auth.userId,targetBranchId),getCredentialScope:async(organizationId,accessUserId)=>{const row=await op.resolveDailyAuditManualAccessUser!(auth.userId,branch.data,accessUserId);return row&&row.organization_id===organizationId?{active:row.active,credential_version:row.credential_version,display_name:row.display_name}:null;},getOrganizationManagerCredentialScope:async(_organizationId,managerUserId,credentialVersion,targetBranchId)=>{const active=await dependencies.dailyAuditPinAdmin?.validateGrant({actorUserId:auth.userId,branchId:targetBranchId,managerUserId,credentialVersion});return active?{active:true,credential_version:credentialVersion,display_name:"Organization Manager"}:null;}});if(!identity)throw new HttpError(403,"forbidden","Daily Audit access is required.");response.setHeader("Cache-Control","private, no-store");response.status(200).json(dailyAuditResponseSchema.parse(await op.getSupervisorDailyAuditCurrentState({actorUserId:auth.userId,branchId:branch.data,businessDate:query.data.business_date})));}catch(error){next(error instanceof HttpError?error:operationalMaintenanceIssueError(error));}});
  app.put("/api/v1/supervisor/branches/:branchId/daily-audit/draft",protectedRateLimit,authenticate,async(request,response,next)=>{try{const branch=branchIdSchema.safeParse(request.params.branchId),body=dailyAuditBodySchema.safeParse(request.body);if(!branch.success||!body.success)throw new HttpError(400,"bad_request","The request is invalid.");const auth=requireAuthContext(request),context=await loadActiveUser(request),op=dependencies.operationalAdmin;if(context.must_change_password||context.managed_organizations.length>0||!op?.saveSupervisorDailyAuditDraft||!op.resolveDailyAuditGrantBranchScope||!op.resolveDailyAuditManualAccessUser)throw new HttpError(403,"forbidden","Access is denied.");const identity=await validateDailyAuditGrant({cookies:request.headers.cookie,actorUserId:auth.userId,targetBranchId:branch.data,pinCrypto:dependencies.pinCrypto,getBranchScope:(targetBranchId)=>op.resolveDailyAuditGrantBranchScope!(auth.userId,targetBranchId),getCredentialScope:async(organizationId,accessUserId)=>{const row=await op.resolveDailyAuditManualAccessUser!(auth.userId,branch.data,accessUserId);return row&&row.organization_id===organizationId?{active:row.active,credential_version:row.credential_version,display_name:row.display_name}:null;},getOrganizationManagerCredentialScope:async(_organizationId,managerUserId,credentialVersion,targetBranchId)=>{const active=await dependencies.dailyAuditPinAdmin?.validateGrant({actorUserId:auth.userId,branchId:targetBranchId,managerUserId,credentialVersion});return active?{active:true,credential_version:credentialVersion,display_name:"Organization Manager"}:null;}});if(!identity)throw new HttpError(403,"forbidden","Daily Audit access is required.");const result=await op.saveSupervisorDailyAuditDraft({actorUserId:auth.userId,branchId:branch.data,businessDate:body.data.business_date,expectedRevision:body.data.expected_revision,auditorKind:identity.auditor_kind,auditorId:identity.auditor_id,auditorDisplayName:identity.auditor_display_name,accessCredentialVersion:identity.access_credential_version,items:body.data.items});response.status(200).json(dailyAuditResponseSchema.parse(result));}catch(error){next(error instanceof HttpError?error:dailyAuditPersistenceError(error));}});
  app.post("/api/v1/supervisor/branches/:branchId/daily-audit/submit",protectedRateLimit,authenticate,async(request,response,next)=>{try{const branch=branchIdSchema.safeParse(request.params.branchId),body=dailyAuditBodySchema.safeParse(request.body);if(!branch.success||!body.success)throw new HttpError(400,"bad_request","The request is invalid.");const auth=requireAuthContext(request),context=await loadActiveUser(request),op=dependencies.operationalAdmin;if(context.must_change_password||context.managed_organizations.length>0||!op?.submitSupervisorDailyAudit||!op.resolveDailyAuditGrantBranchScope||!op.resolveDailyAuditManualAccessUser)throw new HttpError(403,"forbidden","Access is denied.");const identity=await validateDailyAuditGrant({cookies:request.headers.cookie,actorUserId:auth.userId,targetBranchId:branch.data,pinCrypto:dependencies.pinCrypto,getBranchScope:(targetBranchId)=>op.resolveDailyAuditGrantBranchScope!(auth.userId,targetBranchId),getCredentialScope:async(organizationId,accessUserId)=>{const row=await op.resolveDailyAuditManualAccessUser!(auth.userId,branch.data,accessUserId);return row&&row.organization_id===organizationId?{active:row.active,credential_version:row.credential_version,display_name:row.display_name}:null;},getOrganizationManagerCredentialScope:async(_organizationId,managerUserId,credentialVersion,targetBranchId)=>{const active=await dependencies.dailyAuditPinAdmin?.validateGrant({actorUserId:auth.userId,branchId:targetBranchId,managerUserId,credentialVersion});return active?{active:true,credential_version:credentialVersion,display_name:"Organization Manager"}:null;}});if(!identity)throw new HttpError(403,"forbidden","Daily Audit access is required.");const result=await op.submitSupervisorDailyAudit({actorUserId:auth.userId,branchId:branch.data,businessDate:body.data.business_date,expectedRevision:body.data.expected_revision,auditorKind:identity.auditor_kind,auditorId:identity.auditor_id,auditorDisplayName:identity.auditor_display_name,accessCredentialVersion:identity.access_credential_version,items:body.data.items,idempotencyKey:request.header("Idempotency-Key")});response.status(201).json(dailyAuditResponseSchema.parse(result));}catch(error){next(error instanceof HttpError?error:dailyAuditPersistenceError(error));}});
  app.get("/api/v1/supervisor/branches/:branchId/checklists/oil_tracking/current-state",protectedRateLimit,authenticate,async(request,response,next)=>{try{
    const branch=branchIdSchema.safeParse(request.params.branchId);
    if(!branch.success||!emptyQuerySchema.safeParse(request.query).success)throw new HttpError(400,"bad_request","The request is invalid.");
    const auth=requireAuthContext(request),context=await loadActiveUser(request);
    if(context.must_change_password||context.managed_organizations.length>0||!dependencies.checklistPersistence?.getOilTrackingCurrentState)throw new HttpError(403,"forbidden","Access is denied.");
    const current=oilCurrentSchema.parse(await dependencies.checklistPersistence.getOilTrackingCurrentState(auth.userId,branch.data));
    response.setHeader("Cache-Control","private, no-store");response.status(200).json({current});
  }catch(error){next(error instanceof HttpError?error:checklistError(error));}});

  app.put("/api/v1/supervisor/branches/:branchId/checklists/oil_tracking/draft",protectedRateLimit,authenticate,mutationRateLimiter.middleware("oil_draft"),async(request,response,next)=>{let diagnosticActorUserId:string|null=null;try{
    const branch=branchIdSchema.safeParse(request.params.branchId),body=oilTrackingBodySchema.safeParse(request.body);
    if(!branch.success||!body.success){logOilTrackingCorrelation(request,{stage:"route_validation_failed",expectedRevision:body.success?body.data.expected_revision:null,status:400,safeErrorCode:"bad_request"});throw new HttpError(400,"bad_request","The request is invalid.");}
    const auth=requireAuthContext(request),context=await loadActiveUser(request);diagnosticActorUserId=auth.userId;
    logOilTrackingCorrelation(request,{stage:"request_received",actorUserId:auth.userId,expectedRevision:body.data.expected_revision,status:null,safeErrorCode:null});
    logOilTrackingCorrelation(request,{stage:"auth_ok",actorUserId:auth.userId,expectedRevision:body.data.expected_revision,status:null,safeErrorCode:null});
    if(context.must_change_password||context.managed_organizations.length>0||!dependencies.checklistPersistence?.saveOilTrackingDraft){logOilTrackingCorrelation(request,{stage:"route_forbidden",actorUserId:auth.userId,expectedRevision:body.data.expected_revision,status:403,safeErrorCode:"forbidden"});throw new HttpError(403,"forbidden","Access is denied.");}
    logOilTrackingCorrelation(request,{stage:"rpc_invocation",actorUserId:auth.userId,expectedRevision:body.data.expected_revision,status:null,safeErrorCode:null});
    const current=oilCurrentSchema.parse(await dependencies.checklistPersistence.saveOilTrackingDraft({actorUserId:auth.userId,branchId:branch.data,expectedRevision:body.data.expected_revision,rows:body.data.rows,diagnostics:{requestId:request.id,correlationId:oilTrackingCorrelationId(request)}}));
    logOilTrackingCorrelation(request,{stage:"route_response",actorUserId:auth.userId,expectedRevision:body.data.expected_revision,status:200,safeErrorCode:null});
    response.setHeader("Cache-Control","private, no-store");response.status(200).json({current});
  }catch(error){
    const mapped=error instanceof HttpError?error:checklistError(error);
    const parsedBody=oilTrackingBodySchema.safeParse(request.body);
    if(mapped.status!==400)logOilTrackingCorrelation(request,{stage:"route_error",actorUserId:diagnosticActorUserId,expectedRevision:parsedBody.success?parsedBody.data.expected_revision:null,status:mapped.status,safeErrorCode:mapped.code,sqlstate:error instanceof ChecklistConflictError?error.sqlstate:null});
    next(mapped);
  }});

  app.post("/api/v1/supervisor/branches/:branchId/checklists/oil_tracking/opening/submit",protectedRateLimit,authenticate,mutationRateLimiter.middleware("oil_opening_submit"),async(request,response,next)=>{try{
    const branch=branchIdSchema.safeParse(request.params.branchId),key=idempotencySchema.safeParse(request.header("Idempotency-Key")),body=oilTrackingBodySchema.safeParse(request.body);
    if(!branch.success||!key.success||!body.success)throw new HttpError(400,"bad_request","The request is invalid.");
    const auth=requireAuthContext(request),context=await loadActiveUser(request);
    if(context.must_change_password||context.managed_organizations.length>0||!dependencies.checklistPersistence?.submitOilTrackingOpening)throw new HttpError(403,"forbidden","Access is denied.");
    const current=oilCurrentSchema.parse(await dependencies.checklistPersistence.submitOilTrackingOpening({actorUserId:auth.userId,branchId:branch.data,expectedRevision:body.data.expected_revision,idempotencyKey:key.data,rows:body.data.rows}));
    response.setHeader("Cache-Control","private, no-store");response.status(201).json({current});
  }catch(error){next(error instanceof HttpError?error:checklistError(error));}});

  app.post("/api/v1/supervisor/branches/:branchId/checklists/oil_tracking/closing/submit",protectedRateLimit,authenticate,mutationRateLimiter.middleware("oil_closing_submit"),async(request,response,next)=>{try{
    const branch=branchIdSchema.safeParse(request.params.branchId),key=idempotencySchema.safeParse(request.header("Idempotency-Key")),body=oilTrackingBodySchema.safeParse(request.body);
    if(!branch.success||!key.success||!body.success)throw new HttpError(400,"bad_request","The request is invalid.");
    const auth=requireAuthContext(request),context=await loadActiveUser(request);
    if(context.must_change_password||context.managed_organizations.length>0||!dependencies.checklistPersistence?.submitOilTrackingClosing)throw new HttpError(403,"forbidden","Access is denied.");
    const current=oilCurrentSchema.parse(await dependencies.checklistPersistence.submitOilTrackingClosing({actorUserId:auth.userId,branchId:branch.data,expectedRevision:body.data.expected_revision,idempotencyKey:key.data,rows:body.data.rows}));
    response.setHeader("Cache-Control","private, no-store");response.status(201).json({current});
  }catch(error){next(error instanceof HttpError?error:checklistError(error));}});

  app.get("/api/v1/supervisor/branches/:branchId/cold-storage/equipment",protectedRateLimit,authenticate,async(request,response,next)=>{try{
    const branch=branchIdSchema.safeParse(request.params.branchId);
    if(!branch.success||!emptyQuerySchema.safeParse(request.query).success)throw new HttpError(400,"bad_request","The request is invalid.");
    const auth=requireAuthContext(request),context=await loadActiveUser(request),operational=dependencies.operationalAdmin;
    if(context.must_change_password||context.managed_organizations.length>0||!context.branches.some(item=>item.id===branch.data&&item.role==="branch_manager"))throw new HttpError(403,"forbidden","Access is denied.");
    if(!operational?.listSupervisorColdStorageEquipment)throw new HttpError(503,"service_unavailable","Cold Storage equipment is temporarily unavailable.");
    const result=coldStorageEquipmentMasterListSchema.parse(await operational.listSupervisorColdStorageEquipment(auth.userId,branch.data));
    response.setHeader("Cache-Control","private, no-store");response.status(200).json(result);
  }catch(error){next(error instanceof HttpError?error:operationalColdStorageEquipmentError(error));}});

  app.post("/api/v1/supervisor/branches/:branchId/cold-storage/equipment",protectedRateLimit,authenticate,async(request,response,next)=>{try{
    const branch=branchIdSchema.safeParse(request.params.branchId),body=coldStorageEquipmentMasterBodySchema.safeParse(request.body);
    if(!branch.success||!body.success||!emptyQuerySchema.safeParse(request.query).success)throw new HttpError(400,"bad_request","The request is invalid.");
    const auth=requireAuthContext(request),context=await loadActiveUser(request),operational=dependencies.operationalAdmin;
    if(context.must_change_password||context.managed_organizations.length>0||!context.branches.some(item=>item.id===branch.data&&item.role==="branch_manager"))throw new HttpError(403,"forbidden","Access is denied.");
    if(!operational?.createSupervisorColdStorageEquipment)throw new HttpError(503,"service_unavailable","Cold Storage equipment is temporarily unavailable.");
    const result=coldStorageEquipmentMasterMutationSchema.parse(await operational.createSupervisorColdStorageEquipment({actorUserId:auth.userId,branchId:branch.data,equipmentCode:body.data.equipment_code,name:body.data.name,equipmentType:body.data.equipment_type}));
    response.setHeader("Cache-Control","private, no-store");response.status(201).json(result);
  }catch(error){next(error instanceof HttpError?error:operationalColdStorageEquipmentError(error));}});

  app.patch("/api/v1/supervisor/branches/:branchId/cold-storage/equipment/:equipmentId",protectedRateLimit,authenticate,async(request,response,next)=>{try{
    const branch=branchIdSchema.safeParse(request.params.branchId),equipment=z.uuid().safeParse(request.params.equipmentId),body=coldStorageEquipmentMasterUpdateBodySchema.safeParse(request.body);
    if(!branch.success||!equipment.success||!body.success||!emptyQuerySchema.safeParse(request.query).success)throw new HttpError(400,"bad_request","The request is invalid.");
    const auth=requireAuthContext(request),context=await loadActiveUser(request),operational=dependencies.operationalAdmin;
    if(context.must_change_password||context.managed_organizations.length>0||!context.branches.some(item=>item.id===branch.data&&item.role==="branch_manager"))throw new HttpError(403,"forbidden","Access is denied.");
    if(!operational?.updateSupervisorColdStorageEquipment)throw new HttpError(503,"service_unavailable","Cold Storage equipment is temporarily unavailable.");
    const result=coldStorageEquipmentMasterMutationSchema.parse(await operational.updateSupervisorColdStorageEquipment({actorUserId:auth.userId,branchId:branch.data,equipmentId:equipment.data,equipmentCode:body.data.equipment_code,name:body.data.name,equipmentType:body.data.equipment_type}));
    response.setHeader("Cache-Control","private, no-store");response.status(200).json(result);
  }catch(error){next(error instanceof HttpError?error:operationalColdStorageEquipmentError(error));}});

  app.delete("/api/v1/supervisor/branches/:branchId/cold-storage/equipment/:equipmentId",protectedRateLimit,authenticate,async(request,response,next)=>{try{
    const branch=branchIdSchema.safeParse(request.params.branchId),equipment=z.uuid().safeParse(request.params.equipmentId);
    if(!branch.success||!equipment.success||!emptyQuerySchema.safeParse(request.query).success)throw new HttpError(400,"bad_request","The request is invalid.");
    const auth=requireAuthContext(request),context=await loadActiveUser(request),operational=dependencies.operationalAdmin;
    if(context.must_change_password||context.managed_organizations.length>0||!context.branches.some(item=>item.id===branch.data&&item.role==="branch_manager"))throw new HttpError(403,"forbidden","Access is denied.");
    if(!operational?.archiveSupervisorColdStorageEquipment)throw new HttpError(503,"service_unavailable","Cold Storage equipment is temporarily unavailable.");
    const result=coldStorageEquipmentMasterMutationSchema.parse(await operational.archiveSupervisorColdStorageEquipment({actorUserId:auth.userId,branchId:branch.data,equipmentId:equipment.data}));
    response.setHeader("Cache-Control","private, no-store");response.status(200).json(result);
  }catch(error){next(error instanceof HttpError?error:operationalColdStorageEquipmentError(error));}});

  app.get("/api/v1/supervisor/branches/:branchId/checklists/cold_storage/current-state",protectedRateLimit,authenticate,async(request,response,next)=>{try{
    const branch=branchIdSchema.safeParse(request.params.branchId);
    if(!branch.success||!emptyQuerySchema.safeParse(request.query).success)throw new HttpError(400,"bad_request","The request is invalid.");
    const auth=requireAuthContext(request),context=await loadActiveUser(request);
    if(context.must_change_password||context.managed_organizations.length>0||!dependencies.checklistPersistence?.getColdStorageCurrentState)throw new HttpError(403,"forbidden","Access is denied.");
    const current=coldStorageCurrentSchema.parse(await dependencies.checklistPersistence.getColdStorageCurrentState(auth.userId,branch.data));
    response.setHeader("Cache-Control","private, no-store");response.status(200).json({current});
  }catch(error){next(error instanceof HttpError?error:checklistError(error));}});

  app.put("/api/v1/supervisor/branches/:branchId/checklists/cold_storage/draft",protectedRateLimit,authenticate,async(request,response,next)=>{const diagnostics=createColdStorageDraftDiagnosticContext(request);attachColdStorageDraftRequestLifecycle(request,response,diagnostics);try{
    const auth=requireAuthContext(request),branch=branchIdSchema.safeParse(request.params.branchId),body=coldStorageBodySchema.safeParse(request.body);
    diagnostics.actorUserId=auth.userId;
    diagnostics.branchId=branch.success?branch.data:null;
    diagnostics.expectedRevision=body.success?body.data.expected_revision:null;
    logColdStorageDraftDiagnostic({...diagnostics,event:"cold_storage_draft_received",timestamp:new Date().toISOString(),status:null});
    if(!branch.success||!body.success)throw new HttpError(400,"bad_request","The request is invalid.");
    const context=await loadActiveUser(request);
    if(context.must_change_password||context.managed_organizations.length>0||!context.branches.some(item=>item.id===branch.data&&item.role==="branch_manager"))throw new HttpError(403,"forbidden","Access is denied.");
    logColdStorageDraftCircuitBreaker({requestId:request.id,correlationId:diagnostics.correlationId,actorUserId:auth.userId,branchId:branch.data,expectedRevision:body.data.expected_revision,timestamp:new Date().toISOString()});
    throw new HttpError(503,"service_unavailable","Cold Storage draft saving is temporarily unavailable. Please submit the checklist when ready.");
  }catch(error){next(error instanceof HttpError?error:checklistError(error));}});

  app.get("/api/v1/supervisor/branches/:branchId/checklists/sales_tracking/current-state",protectedRateLimit,authenticate,async(request,response,next)=>{try{
    const branch=branchIdSchema.safeParse(request.params.branchId),query=salesTrackingCurrentQuerySchema.safeParse(request.query);
    if(!branch.success||!query.success)throw new HttpError(400,"bad_request","The request is invalid.");
    const auth=requireAuthContext(request),context=await loadActiveUser(request);
    if(context.must_change_password||context.managed_organizations.length>0||!dependencies.checklistPersistence?.getSalesTrackingCurrentState)throw new HttpError(403,"forbidden","Access is denied.");
    const current=salesTrackingCurrentSchema.parse(await dependencies.checklistPersistence.getSalesTrackingCurrentState(auth.userId,branch.data,query.data.business_date??null));
    response.setHeader("Cache-Control","private, no-store");response.status(200).json({current});
  }catch(error){next(error instanceof HttpError?error:checklistError(error));}});

  app.get("/api/v1/supervisor/branches/:branchId/checklists/sales_tracking/unsubmitted-dates",protectedRateLimit,authenticate,async(request,response,next)=>{try{
    const branch=branchIdSchema.safeParse(request.params.branchId);
    const query=z.object({lookback_days:z.coerce.number().int().min(1).max(60).optional()}).strict().safeParse(request.query);
    if(!branch.success||!query.success)throw new HttpError(400,"bad_request","The request is invalid.");
    const auth=requireAuthContext(request),context=await loadActiveUser(request);
    if(context.must_change_password||context.managed_organizations.length>0||!context.branches.some(item=>item.id===branch.data&&item.role==="branch_manager"))throw new HttpError(403,"forbidden","Access is denied.");
    if(!dependencies.checklistPersistence?.getSalesTrackingUnsubmittedDates)throw new HttpError(503,"service_unavailable","The service is unavailable.");
    const result=await dependencies.checklistPersistence.getSalesTrackingUnsubmittedDates(auth.userId,branch.data,query.data.lookback_days??30);
    response.setHeader("Cache-Control","private, no-store");response.status(200).json(result);
  }catch(error){next(error instanceof HttpError?error:checklistError(error));}});

  app.post("/api/v1/supervisor/branches/:branchId/checklists/sales_tracking/:reportId/correction",protectedRateLimit,authenticate,async(request,response,next)=>{try{
    const branch=branchIdSchema.safeParse(request.params.branchId),report=z.uuid().safeParse(request.params.reportId),body=z.object({expected_review_revision:z.number().int().nonnegative()}).strict().safeParse(request.body);
    if(!branch.success||!report.success||!body.success)throw new HttpError(400,"bad_request","The request is invalid.");
    const auth=requireAuthContext(request),context=await loadActiveUser(request);
    if(context.must_change_password||context.managed_organizations.length>0||!dependencies.checklistPersistence?.startSalesTrackingCorrection)throw new HttpError(403,"forbidden","Access is denied.");
    const current=salesTrackingCurrentSchema.parse(await dependencies.checklistPersistence.startSalesTrackingCorrection({actorUserId:auth.userId,branchId:branch.data,reportId:report.data,expectedReviewRevision:body.data.expected_review_revision}));
    response.setHeader("Cache-Control","private, no-store");response.status(201).json({current});
  }catch(error){next(error instanceof HttpError?error:checklistError(error));}});

  app.put("/api/v1/supervisor/branches/:branchId/checklists/sales_tracking/:reportId/correction/draft",protectedRateLimit,authenticate,async(request,response,next)=>{try{
    const branch=branchIdSchema.safeParse(request.params.branchId),report=z.uuid().safeParse(request.params.reportId),body=salesTrackingBodySchema.safeParse(request.body);
    if(!branch.success||!report.success||!body.success)throw new HttpError(400,"bad_request","The request is invalid.");
    const auth=requireAuthContext(request),context=await loadActiveUser(request);
    if(context.must_change_password||context.managed_organizations.length>0||!dependencies.checklistPersistence?.saveSalesTrackingCorrection)throw new HttpError(403,"forbidden","Access is denied.");
    const current=salesTrackingCurrentSchema.parse(await dependencies.checklistPersistence.saveSalesTrackingCorrection({actorUserId:auth.userId,branchId:branch.data,reportId:report.data,expectedRevision:body.data.expected_revision,entryPeriod:body.data.entry_period,payload:body.data,diagnostics:{requestId:request.id}}));
    response.setHeader("Cache-Control","private, no-store");response.status(200).json({current});
  }catch(error){next(error instanceof HttpError?error:checklistError(error));}});

  app.post("/api/v1/supervisor/branches/:branchId/checklists/sales_tracking/:reportId/correction/submit",protectedRateLimit,authenticate,async(request,response,next)=>{try{
    const branch=branchIdSchema.safeParse(request.params.branchId),report=z.uuid().safeParse(request.params.reportId),key=idempotencySchema.safeParse(request.header("Idempotency-Key")),body=z.object({expected_revision:z.number().int().nonnegative()}).strict().safeParse(request.body);
    if(!branch.success||!report.success||!key.success||!body.success)throw new HttpError(400,"bad_request","The request is invalid.");
    const auth=requireAuthContext(request),context=await loadActiveUser(request);
    if(context.must_change_password||context.managed_organizations.length>0||!dependencies.checklistPersistence?.submitSalesTrackingCorrection)throw new HttpError(403,"forbidden","Access is denied.");
    const current=salesTrackingCurrentSchema.parse(await dependencies.checklistPersistence.submitSalesTrackingCorrection({actorUserId:auth.userId,branchId:branch.data,reportId:report.data,expectedRevision:body.data.expected_revision,idempotencyKey:key.data}));
    if(config.branchGoogleWorkspaceEnabled&&dependencies.googleWorkspaceService){
      void dependencies.googleWorkspaceService.syncSalesTrackingReportAuto({branchId:branch.data,businessDate:current.business_date,reportId:current.report_id}).catch((syncErr:unknown)=>{
        console.warn("GOOGLE_DRIVE_AUTO_SYNC_ERROR",{event:"sales_correction",branchId:branch.data,message:syncErr instanceof Error?syncErr.message:"unknown"});
      });
    }
    response.setHeader("Cache-Control","private, no-store");response.status(201).json({current});
  }catch(error){next(error instanceof HttpError?error:checklistError(error));}});

  app.get("/api/v1/supervisor/branches/:branchId/checklists/sales_tracking/online-order-providers",protectedRateLimit,authenticate,async(request,response,next)=>{try{
    const branch=branchIdSchema.safeParse(request.params.branchId);
    if(!branch.success||!emptyQuerySchema.safeParse(request.query).success)throw new HttpError(400,"bad_request","The request is invalid.");
    const auth=requireAuthContext(request),context=await loadActiveUser(request);
    if(context.must_change_password||context.managed_organizations.length>0||!dependencies.checklistPersistence?.listSalesTrackingOnlineOrderProviders)throw new HttpError(403,"forbidden","Access is denied.");
    const providers=salesTrackingOnlineProviderListSchema.parse(await dependencies.checklistPersistence.listSalesTrackingOnlineOrderProviders(auth.userId,branch.data));
    response.setHeader("Cache-Control","private, no-store");response.status(200).json(providers);
  }catch(error){next(error instanceof HttpError?error:checklistError(error));}});

  app.post("/api/v1/supervisor/branches/:branchId/checklists/sales_tracking/online-order-providers",protectedRateLimit,authenticate,async(request,response,next)=>{try{
    const branch=branchIdSchema.safeParse(request.params.branchId),body=salesTrackingOnlineProviderBodySchema.safeParse(request.body);
    if(!branch.success||!body.success||!emptyQuerySchema.safeParse(request.query).success)throw new HttpError(400,"bad_request","The request is invalid.");
    const auth=requireAuthContext(request),context=await loadActiveUser(request);
    if(context.must_change_password||context.managed_organizations.length>0||!dependencies.checklistPersistence?.createSalesTrackingOnlineOrderProvider)throw new HttpError(403,"forbidden","Access is denied.");
    const provider=salesTrackingOnlineProviderMutationSchema.parse(await dependencies.checklistPersistence.createSalesTrackingOnlineOrderProvider({actorUserId:auth.userId,branchId:branch.data,name:body.data.name}));
    response.setHeader("Cache-Control","private, no-store");response.status(201).json(provider);
  }catch(error){next(error instanceof HttpError?error:checklistError(error));}});

  app.put("/api/v1/supervisor/branches/:branchId/checklists/sales_tracking/draft",protectedRateLimit,authenticate,async(request,response,next)=>{try{
    const branch=branchIdSchema.safeParse(request.params.branchId),body=salesTrackingBodySchema.safeParse(request.body);
    if(!branch.success||!body.success)throw new HttpError(400,"bad_request","The request is invalid.");
    const auth=requireAuthContext(request),context=await loadActiveUser(request);
    if(context.must_change_password||context.managed_organizations.length>0||!dependencies.checklistPersistence?.saveSalesTrackingDraft)throw new HttpError(403,"forbidden","Access is denied.");
    const current=salesTrackingCurrentSchema.parse(await dependencies.checklistPersistence.saveSalesTrackingDraft({actorUserId:auth.userId,branchId:branch.data,businessDate:body.data.business_date??null,expectedRevision:body.data.expected_revision,entryPeriod:body.data.entry_period,payload:body.data}));
    response.setHeader("Cache-Control","private, no-store");response.status(200).json({current});
  }catch(error){next(error instanceof HttpError?error:checklistError(error));}});

  const uploadSalesTrackingPhoto=async(request:Request,response:Response,next:NextFunction)=>{try{
    const branch=branchIdSchema.safeParse(request.params.branchId),report=z.uuid().optional().safeParse(request.params.reportId),query=salesTrackingPhotoQuerySchema.safeParse(request.query);
    const mime=z.enum(["image/jpeg","image/png","image/webp"]).safeParse(String(request.header("content-type")??"").split(";")[0]?.trim().toLowerCase());
    const filename=decodeUploadFilename(request.header("x-upload-filename"));
    if(!branch.success||!report.success||!query.success||!mime.success||!filename||!Buffer.isBuffer(request.body))throw new HttpError(400,"bad_request","The photo request is invalid.");
    if(request.body.length===0||request.body.length>MAX_SALES_TRACKING_PHOTO_BYTES)throw new HttpError(413,"payload_too_large","Image must be 5 MB or smaller.");
    const auth=requireAuthContext(request),context=await loadActiveUser(request);
    if(context.must_change_password||context.managed_organizations.length>0||!dependencies.checklistPersistence?.uploadSalesTrackingPhoto)throw new HttpError(403,"forbidden","Access is denied.");
    const result=z.object({report_id:z.uuid(),revision:z.number().int().nonnegative(),attachment:salesTrackingPhotoResponseSchema}).strict().parse(await dependencies.checklistPersistence.uploadSalesTrackingPhoto({actorUserId:auth.userId,branchId:branch.data,businessDate:query.data.business_date,reportId:report.data??null,expectedRevision:query.data.expected_revision,bytes:request.body,mimeType:mime.data,originalFilename:filename}));
    response.setHeader("Cache-Control","private, no-store");response.status(200).json(result);
  }catch(error){next(error instanceof HttpError?error:checklistError(error));}};
  app.post("/api/v1/supervisor/branches/:branchId/checklists/sales_tracking/photo",protectedRateLimit,authenticate,salesTrackingPhotoRawBody,uploadSalesTrackingPhoto);
  app.post("/api/v1/supervisor/branches/:branchId/checklists/sales_tracking/:reportId/photo",protectedRateLimit,authenticate,salesTrackingPhotoRawBody,uploadSalesTrackingPhoto);
  app.post("/api/v1/supervisor/branches/:branchId/checklists/sales_tracking/photos/upload-intent",protectedRateLimit,authenticate,async(request,response,next)=>{try{
    const branch=branchIdSchema.safeParse(request.params.branchId),body=salesTrackingPhotoIntentBodySchema.safeParse(request.body);
    if(!branch.success||!body.success||!dependencies.checklistPersistence?.prepareSalesTrackingPhotoUpload)throw new HttpError(400,"bad_request","The photo request is invalid.");
    const auth=requireAuthContext(request),context=await loadActiveUser(request);
    if(context.must_change_password||context.managed_organizations.length>0)throw new HttpError(403,"forbidden","Access is denied.");
    const result=z.object({report_id:z.uuid(),revision:z.number().int().nonnegative(),attachment_id:z.uuid(),signed_upload_url:z.url(),original_filename:z.string()}).strict().parse(await dependencies.checklistPersistence.prepareSalesTrackingPhotoUpload({actorUserId:auth.userId,branchId:branch.data,businessDate:body.data.business_date,reportId:body.data.report_id,expectedRevision:body.data.expected_revision,mimeType:body.data.mime_type,originalFilename:body.data.original_filename,sizeBytes:body.data.size_bytes,replacementAttachmentId:body.data.replacement_attachment_id??null}));
    response.setHeader("Cache-Control","private, no-store");response.status(200).json(result);
  }catch(error){next(error instanceof HttpError?error:checklistError(error));}});
  app.post("/api/v1/supervisor/branches/:branchId/checklists/sales_tracking/:reportId/photos/:photoId/finalize",protectedRateLimit,authenticate,async(request,response,next)=>{try{
    const branch=branchIdSchema.safeParse(request.params.branchId),report=z.uuid().safeParse(request.params.reportId),photo=z.uuid().safeParse(request.params.photoId),body=salesTrackingPhotoFinalizeBodySchema.safeParse(request.body);
    if(!branch.success||!report.success||!photo.success||!body.success||!dependencies.checklistPersistence?.finalizeSalesTrackingPhotoUpload)throw new HttpError(400,"bad_request","The photo request is invalid.");
    const auth=requireAuthContext(request),context=await loadActiveUser(request);
    if(context.must_change_password||context.managed_organizations.length>0)throw new HttpError(403,"forbidden","Access is denied.");
    const result=z.object({report_id:z.uuid(),revision:z.number().int().nonnegative(),attachments:z.array(salesTrackingPhotoResponseSchema).max(3)}).strict().parse(await dependencies.checklistPersistence.finalizeSalesTrackingPhotoUpload({actorUserId:auth.userId,branchId:branch.data,businessDate:body.data.business_date,reportId:report.data,expectedRevision:body.data.expected_revision,attachmentId:photo.data,mimeType:body.data.mime_type,originalFilename:body.data.original_filename,sizeBytes:body.data.size_bytes,replacementAttachmentId:body.data.replacement_attachment_id??null}));
    response.setHeader("Cache-Control","private, no-store");response.status(200).json(result);
  }catch(error){next(error instanceof HttpError?error:checklistError(error));}});
  app.delete("/api/v1/supervisor/branches/:branchId/checklists/sales_tracking/:reportId/photo/:photoId",protectedRateLimit,authenticate,async(request,response,next)=>{try{
    const branch=branchIdSchema.safeParse(request.params.branchId),report=z.uuid().safeParse(request.params.reportId),photo=z.uuid().safeParse(request.params.photoId),body=salesTrackingPhotoDeleteBodySchema.safeParse(request.body);
    if(!branch.success||!report.success||!photo.success||!body.success)throw new HttpError(400,"bad_request","The photo request is invalid.");
    const auth=requireAuthContext(request),context=await loadActiveUser(request);
    if(context.must_change_password||context.managed_organizations.length>0||!dependencies.checklistPersistence?.removeSalesTrackingPhoto)throw new HttpError(403,"forbidden","Access is denied.");
    const result=z.object({attachments:z.array(salesTrackingPhotoResponseSchema).max(3)}).strict().parse(await dependencies.checklistPersistence.removeSalesTrackingPhoto({actorUserId:auth.userId,branchId:branch.data,reportId:report.data,attachmentId:photo.data,expectedRevision:body.data.expected_revision}));
    response.setHeader("Cache-Control","private, no-store");response.status(200).json(result);
  }catch(error){next(error instanceof HttpError?error:checklistError(error));}});

  app.get("/api/v1/supervisor/branches/:branchId/inventory-items/current-state",protectedRateLimit,authenticate,async(request,response,next)=>{try{
    const branch=branchIdSchema.safeParse(request.params.branchId),query=inventoryItemsQuerySchema.safeParse(request.query);
    if(!branch.success||!query.success)throw new HttpError(400,"bad_request","The request is invalid.");
    const auth=requireAuthContext(request),context=await loadActiveUser(request);
    if(context.must_change_password||context.managed_organizations.length>0||!dependencies.checklistPersistence?.getInventoryItemsCurrentState)throw new HttpError(403,"forbidden","Access is denied.");
    const current=inventoryItemsCurrentSchema.parse(await dependencies.checklistPersistence.getInventoryItemsCurrentState(auth.userId,branch.data,query.data.inventory_month??null));
    response.setHeader("Cache-Control","private, no-store");response.status(200).json({current});
  }catch(error){next(error instanceof HttpError?error:checklistError(error));}});

  app.patch("/api/v1/supervisor/branches/:branchId/inventory-items/beef-production-labels",protectedRateLimit,authenticate,async(request,response,next)=>{try{
    const branch=branchIdSchema.safeParse(request.params.branchId),body=inventoryBeefProductionFieldLabelsBodySchema.safeParse(request.body);
    if(!branch.success||!body.success)throw new HttpError(400,"bad_request","The request is invalid.");
    const auth=requireAuthContext(request),context=await loadActiveUser(request);
    if(context.must_change_password||context.managed_organizations.length>0||!dependencies.checklistPersistence?.updateInventoryBeefProductionFieldLabels)throw new HttpError(403,"forbidden","Access is denied.");
    const normalizeLabel=(value:string|null|undefined)=>{const trimmed=(value??"").trim().replace(/\s+/gu," ");return trimmed===""?null:trimmed;};
    const result=z.object({beef_production_labels:z.object({russian_label:z.string().nullable(),australian_label:z.string().nullable(),hunch_sauce_label:z.string().nullable()}).strict()}).strict().parse(await dependencies.checklistPersistence.updateInventoryBeefProductionFieldLabels({actorUserId:auth.userId,branchId:branch.data,labels:{russian_label:normalizeLabel(body.data.russian_label),australian_label:normalizeLabel(body.data.australian_label),hunch_sauce_label:normalizeLabel(body.data.hunch_sauce_label)}}));
    response.setHeader("Cache-Control","private, no-store");response.status(200).json(result);
  }catch(error){next(error instanceof HttpError?error:checklistError(error));}});

  app.post("/api/v1/supervisor/branches/:branchId/inventory-items/beef-production",protectedRateLimit,authenticate,async(request,response,next)=>{try{
    const branch=branchIdSchema.safeParse(request.params.branchId),body=inventoryBeefProductionRowCreateBodySchema.safeParse(request.body);
    if(!branch.success||!body.success)throw new HttpError(400,"bad_request","The request is invalid.");
    const auth=requireAuthContext(request),context=await loadActiveUser(request);
    if(context.must_change_password||context.managed_organizations.length>0||!dependencies.checklistPersistence?.createInventoryBeefProductionRow)throw new HttpError(403,"forbidden","Access is denied.");
    const {production_date,...rowValues}=body.data;
    const current=inventoryItemsCurrentSchema.parse(await dependencies.checklistPersistence.createInventoryBeefProductionRow({actorUserId:auth.userId,branchId:branch.data,productionDate:production_date,rowValues}));
    response.setHeader("Cache-Control","private, no-store");response.status(201).json({current});
  }catch(error){next(error instanceof HttpError?error:inventoryBeefProductionRowCreateError(error));}});

  app.patch("/api/v1/supervisor/branches/:branchId/inventory-items/beef-production/:rowId",protectedRateLimit,authenticate,async(request,response,next)=>{try{
    const branch=branchIdSchema.safeParse(request.params.branchId),rowId=z.uuid().safeParse(request.params.rowId),body=inventoryBeefProductionRowUpdateBodySchema.safeParse(request.body);
    if(!branch.success||!rowId.success||!body.success)throw new HttpError(400,"bad_request","The request is invalid.");
    const auth=requireAuthContext(request),context=await loadActiveUser(request);
    if(context.must_change_password||context.managed_organizations.length>0||!dependencies.checklistPersistence?.updateInventoryBeefProductionRow)throw new HttpError(403,"forbidden","Access is denied.");
    const current=inventoryItemsCurrentSchema.parse(await dependencies.checklistPersistence.updateInventoryBeefProductionRow({actorUserId:auth.userId,branchId:branch.data,rowId:rowId.data,expectedUpdatedAt:body.data.expected_updated_at,rowValues:body.data.row_values}));
    response.setHeader("Cache-Control","private, no-store");response.status(200).json({current});
  }catch(error){next(error instanceof HttpError?error:inventoryBeefProductionRowUpdateError(error));}});

  app.put("/api/v1/supervisor/branches/:branchId/inventory-items/draft",protectedRateLimit,authenticate,async(request,response,next)=>{try{
    const branch=branchIdSchema.safeParse(request.params.branchId),body=inventoryItemsBodySchema.safeParse(request.body);
    if(!branch.success||!body.success)throw new HttpError(400,"bad_request","The request is invalid.");
    const auth=requireAuthContext(request),context=await loadActiveUser(request);
    if(context.must_change_password||context.managed_organizations.length>0||!dependencies.checklistPersistence?.saveInventoryItemsDraft)throw new HttpError(403,"forbidden","Access is denied.");
    const current=inventoryItemsCurrentSchema.parse(await dependencies.checklistPersistence.saveInventoryItemsDraft({actorUserId:auth.userId,branchId:branch.data,payload:body.data}));
    response.setHeader("Cache-Control","private, no-store");response.status(200).json({current});
  }catch(error){next(error instanceof HttpError?error:checklistError(error));}});

  app.post("/api/v1/supervisor/branches/:branchId/inventory-items/submit",protectedRateLimit,authenticate,async(request,response,next)=>{try{
    const branch=branchIdSchema.safeParse(request.params.branchId),key=idempotencySchema.safeParse(request.header("Idempotency-Key")),body=inventoryItemsBodySchema.safeParse(request.body);
    if(!branch.success||!key.success||!body.success)throw new HttpError(400,"bad_request","The request is invalid.");
    const auth=requireAuthContext(request),context=await loadActiveUser(request);
    if(context.must_change_password||context.managed_organizations.length>0||!dependencies.checklistPersistence?.submitInventoryItems)throw new HttpError(403,"forbidden","Access is denied.");
    const current=inventoryItemsCurrentSchema.parse(await dependencies.checklistPersistence.submitInventoryItems({actorUserId:auth.userId,branchId:branch.data,idempotencyKey:key.data,payload:body.data}));
    response.setHeader("Cache-Control","private, no-store");response.status(201).json({current});
  }catch(error){next(error instanceof HttpError?error:checklistError(error));}});

  app.delete("/api/v1/supervisor/branches/:branchId/inventory-items/item-usage/:itemUsageId",protectedRateLimit,authenticate,async(request,response,next)=>{try{
    const branch=branchIdSchema.safeParse(request.params.branchId),itemUsageId=z.uuid().safeParse(request.params.itemUsageId),body=inventoryItemUsageDeleteBodySchema.safeParse(request.body);
    if(!branch.success||!itemUsageId.success||!body.success)throw new HttpError(400,"bad_request","The request is invalid.");
    const auth=requireAuthContext(request),context=await loadActiveUser(request);
    if(context.must_change_password||context.managed_organizations.length>0||!dependencies.checklistPersistence?.deleteInventoryItemUsageItem)throw new HttpError(403,"forbidden","Access is denied.");
    const current=inventoryItemsCurrentSchema.parse(await dependencies.checklistPersistence.deleteInventoryItemUsageItem({actorUserId:auth.userId,branchId:branch.data,itemUsageId:itemUsageId.data,expectedUsage:body.data.expected_usage}));
    response.setHeader("Cache-Control","private, no-store");response.status(200).json({current});
  }catch(error){next(error instanceof HttpError?error:checklistError(error));}});

  app.patch("/api/v1/supervisor/branches/:branchId/inventory-items/item-usage/:itemUsageId",protectedRateLimit,authenticate,async(request,response,next)=>{try{
    const branch=branchIdSchema.safeParse(request.params.branchId),itemUsageId=z.uuid().safeParse(request.params.itemUsageId),key=idempotencySchema.safeParse(request.header("Idempotency-Key")),body=inventoryItemUsageEditBodySchema.safeParse(request.body);
    if(!branch.success||!itemUsageId.success||!key.success||!body.success)throw new HttpError(400,"bad_request","The request is invalid.");
    const auth=requireAuthContext(request),context=await loadActiveUser(request);
    if(context.must_change_password||context.managed_organizations.length>0||!dependencies.checklistPersistence?.updateInventoryItemUsageEntry)throw new HttpError(403,"forbidden","Access is denied.");
    const current=inventoryItemsCurrentSchema.parse(await dependencies.checklistPersistence.updateInventoryItemUsageEntry({actorUserId:auth.userId,branchId:branch.data,itemUsageId:itemUsageId.data,expectedReportUpdatedAt:body.data.expected_report_updated_at,expectedUsage:body.data.expected_usage,newUsage:body.data.new_usage,idempotencyKey:key.data}));
    response.setHeader("Cache-Control","private, no-store");response.status(200).json({current});
  }catch(error){next(error instanceof HttpError?error:inventoryItemUsageEditError(error));}});

  app.get("/api/v1/supervisor/branches/:branchId/catalog",protectedRateLimit,authenticate,async(request,response,next)=>{try{
    const branch=branchIdSchema.safeParse(request.params.branchId);
    if(!branch.success||!emptyQuerySchema.safeParse(request.query).success)throw new HttpError(400,"bad_request","The request is invalid.");
    const auth=requireAuthContext(request),context=await loadActiveUser(request);
    if(context.must_change_password||!hasTargetBranchManagerAccess(context,branch.data)||!dependencies.checklistPersistence?.listBranchCatalog)throw new HttpError(403,"forbidden","Access is denied.");
    const catalog=branchCatalogSchema.parse(await dependencies.checklistPersistence.listBranchCatalog(auth.userId,branch.data));
    response.setHeader("Cache-Control","private, no-store");response.status(200).json(catalog);
  }catch(error){next(error instanceof HttpError?error:catalogError(error));}});

  app.post("/api/v1/supervisor/branches/:branchId/catalog/products",protectedRateLimit,authenticate,async(request,response,next)=>{try{
    const branch=branchIdSchema.safeParse(request.params.branchId),body=catalogProductBodySchema.safeParse(request.body);
    if(!branch.success||!body.success||!emptyQuerySchema.safeParse(request.query).success)throw new HttpError(400,"bad_request","The request is invalid.");
    const auth=requireAuthContext(request),context=await loadActiveUser(request);
    if(context.must_change_password||!hasTargetBranchManagerAccess(context,branch.data)||!dependencies.checklistPersistence?.createBranchCatalogProduct)throw new HttpError(403,"forbidden","Access is denied.");
    const catalog=branchCatalogSchema.parse(await dependencies.checklistPersistence.createBranchCatalogProduct({actorUserId:auth.userId,branchId:branch.data,payload:{name:body.data.name,inventoryBehavior:body.data.inventory_behavior,unit:body.data.unit,recipeRows:body.data.recipe_rows}}));
    response.setHeader("Cache-Control","private, no-store");response.status(201).json(catalog);
  }catch(error){next(error instanceof HttpError?error:catalogError(error));}});

  app.patch("/api/v1/supervisor/branches/:branchId/catalog/products/:productId/archive",protectedRateLimit,authenticate,async(request,response,next)=>{try{
    const branch=branchIdSchema.safeParse(request.params.branchId),productId=branchIdSchema.safeParse(request.params.productId),body=catalogProductArchiveBodySchema.safeParse(request.body);
    if(!branch.success||!productId.success||!body.success||!emptyQuerySchema.safeParse(request.query).success)throw new HttpError(422,"unprocessable_entity","The request is invalid.");
    const auth=requireAuthContext(request),context=await loadActiveUser(request);
    if(context.must_change_password||!hasTargetBranchManagerAccess(context,branch.data)||!dependencies.checklistPersistence?.archiveBranchCatalogProduct)throw new HttpError(403,"forbidden","Access is denied.");
    const catalog=branchCatalogSchema.parse(await dependencies.checklistPersistence.archiveBranchCatalogProduct({actorUserId:auth.userId,branchId:branch.data,productId:productId.data,expectedUpdatedAt:body.data.expected_updated_at}));
    response.setHeader("Cache-Control","private, no-store");response.status(200).json(catalog);
  }catch(error){next(error instanceof HttpError?error:catalogError(error));}});

  app.post("/api/v1/supervisor/branches/:branchId/catalog/inventory-items",protectedRateLimit,authenticate,async(request,response,next)=>{try{
    const branch=branchIdSchema.safeParse(request.params.branchId),body=catalogInventoryItemBodySchema.safeParse(request.body);
    if(!branch.success||!body.success||!emptyQuerySchema.safeParse(request.query).success)throw new HttpError(400,"bad_request","The request is invalid.");
    const auth=requireAuthContext(request),context=await loadActiveUser(request);
    if(context.must_change_password||!hasTargetBranchManagerAccess(context,branch.data)||!dependencies.checklistPersistence?.createBranchCatalogInventoryItem)throw new HttpError(403,"forbidden","Access is denied.");
    const catalog=branchCatalogSchema.parse(await dependencies.checklistPersistence.createBranchCatalogInventoryItem({actorUserId:auth.userId,branchId:branch.data,payload:body.data}));
    response.setHeader("Cache-Control","private, no-store");response.status(201).json(catalog);
  }catch(error){next(error instanceof HttpError?error:catalogError(error));}});

  app.patch("/api/v1/supervisor/branches/:branchId/catalog/inventory-items/:inventoryItemId",protectedRateLimit,authenticate,async(request,response,next)=>{try{
    const branch=branchIdSchema.safeParse(request.params.branchId),inventoryItemId=branchIdSchema.safeParse(request.params.inventoryItemId),body=catalogUpdateInventoryItemBodySchema.safeParse(request.body);
    if(!branch.success||!inventoryItemId.success||!body.success||!emptyQuerySchema.safeParse(request.query).success)throw new HttpError(400,"bad_request","The request is invalid.");
    const auth=requireAuthContext(request),context=await loadActiveUser(request);
    if(context.must_change_password||!hasTargetBranchManagerAccess(context,branch.data)||!dependencies.checklistPersistence?.updateBranchCatalogInventoryItem)throw new HttpError(403,"forbidden","Access is denied.");
    const catalog=branchCatalogSchema.parse(await dependencies.checklistPersistence.updateBranchCatalogInventoryItem({actorUserId:auth.userId,branchId:branch.data,inventoryItemId:inventoryItemId.data,payload:body.data}));
    response.setHeader("Cache-Control","private, no-store");response.status(200).json(catalog);
  }catch(error){next(error instanceof HttpError?error:catalogError(error));}});

  app.post("/api/v1/supervisor/branches/:branchId/catalog/inventory-items/:duplicateId/merge",protectedRateLimit,authenticate,async(request,response,next)=>{try{
    const branch=branchIdSchema.safeParse(request.params.branchId),duplicateId=branchIdSchema.safeParse(request.params.duplicateId),body=catalogMergeInventoryItemBodySchema.safeParse(request.body);
    if(!branch.success||!duplicateId.success||!body.success||!emptyQuerySchema.safeParse(request.query).success)throw new HttpError(400,"bad_request","The request is invalid.");
    const auth=requireAuthContext(request),context=await loadActiveUser(request);
    if(context.must_change_password||!hasTargetBranchManagerAccess(context,branch.data)||!dependencies.checklistPersistence?.mergeBranchCatalogInventoryItem)throw new HttpError(403,"forbidden","Access is denied.");
    const catalog=branchCatalogSchema.parse(await dependencies.checklistPersistence.mergeBranchCatalogInventoryItem({actorUserId:auth.userId,branchId:branch.data,duplicateInventoryItemId:duplicateId.data,targetInventoryItemId:body.data.target_inventory_item_id}));
    response.setHeader("Cache-Control","private, no-store");response.status(200).json(catalog);
  }catch(error){next(error instanceof HttpError?error:catalogError(error));}});

  app.patch("/api/v1/supervisor/branches/:branchId/catalog/inventory-items/:inventoryItemId/archive",protectedRateLimit,authenticate,async(request,response,next)=>{try{
    const branch=branchIdSchema.safeParse(request.params.branchId),inventoryItemId=branchIdSchema.safeParse(request.params.inventoryItemId);
    if(!branch.success||!inventoryItemId.success||!emptyQuerySchema.safeParse(request.query).success)throw new HttpError(400,"bad_request","The request is invalid.");
    const auth=requireAuthContext(request),context=await loadActiveUser(request);
    if(context.must_change_password||!hasTargetBranchManagerAccess(context,branch.data)||!dependencies.checklistPersistence?.archiveBranchCatalogInventoryItem)throw new HttpError(403,"forbidden","Access is denied.");
    const catalog=branchCatalogSchema.parse(await dependencies.checklistPersistence.archiveBranchCatalogInventoryItem({actorUserId:auth.userId,branchId:branch.data,inventoryItemId:inventoryItemId.data}));
    response.setHeader("Cache-Control","private, no-store");response.status(200).json(catalog);
  }catch(error){
    if(error instanceof CatalogMappedIngredientError){
      response.setHeader("Cache-Control","private, no-store");
      response.status(409).json({error:{code:"ingredient_in_use",message:"This ingredient is still used by active products.",requestId:request.id,products:error.products}});
      return;
    }
    next(error instanceof HttpError?error:catalogError(error));
  }});

  app.put("/api/v1/supervisor/branches/:branchId/catalog/products/order",protectedRateLimit,authenticate,async(request,response,next)=>{try{
    const branch=branchIdSchema.safeParse(request.params.branchId),body=catalogProductOrderBodySchema.safeParse(request.body);
    if(!branch.success||!body.success||!emptyQuerySchema.safeParse(request.query).success)throw new HttpError(400,"bad_request","The request is invalid.");
    const auth=requireAuthContext(request),context=await loadActiveUser(request);
    if(context.must_change_password||!hasTargetBranchManagerAccess(context,branch.data)||!dependencies.checklistPersistence?.reorderBranchCatalogProducts)throw new HttpError(403,"forbidden","Access is denied.");
    const catalog=branchCatalogSchema.parse(await dependencies.checklistPersistence.reorderBranchCatalogProducts({actorUserId:auth.userId,branchId:branch.data,productIds:body.data.product_ids}));
    response.setHeader("Cache-Control","private, no-store");response.status(200).json(catalog);
  }catch(error){next(error instanceof HttpError?error:catalogError(error));}});

  app.put("/api/v1/supervisor/branches/:branchId/catalog/products/:productId/recipe",protectedRateLimit,authenticate,async(request,response,next)=>{try{
    const branch=branchIdSchema.safeParse(request.params.branchId),productId=branchIdSchema.safeParse(request.params.productId),body=catalogRecipeBodySchema.safeParse(request.body);
    if(!branch.success||!productId.success||!body.success||!emptyQuerySchema.safeParse(request.query).success)throw new HttpError(400,"bad_request","The request is invalid.");
    const auth=requireAuthContext(request),context=await loadActiveUser(request);
    if(context.must_change_password||!hasTargetBranchManagerAccess(context,branch.data)||!dependencies.checklistPersistence?.saveBranchProductUsageMappings)throw new HttpError(403,"forbidden","Access is denied.");
    const catalog=branchCatalogSchema.parse(await dependencies.checklistPersistence.saveBranchProductUsageMappings({actorUserId:auth.userId,branchId:branch.data,productId:productId.data,recipeRows:body.data.recipe_rows,requestId:request.id}));
    response.setHeader("Cache-Control","private, no-store");response.status(200).json(catalog);
  }catch(error){next(error instanceof HttpError?error:catalogError(error));}});

  app.get("/api/v1/supervisor/branches/:branchId/inventory/product-sales",protectedRateLimit,authenticate,async(request,response,next)=>{try{
    const branch=branchIdSchema.safeParse(request.params.branchId),query=productSalesQuerySchema.safeParse(request.query);
    if(!branch.success||!query.success)throw new HttpError(400,"bad_request","The request is invalid.");
    const auth=requireAuthContext(request),context=await loadActiveUser(request);
    if(context.must_change_password||!hasTargetBranchManagerAccess(context,branch.data)||!dependencies.checklistPersistence?.getBranchProductSales)throw new HttpError(403,"forbidden","Access is denied.");
    const productSales=productSalesResponseSchema.parse(await dependencies.checklistPersistence.getBranchProductSales(auth.userId,branch.data,query.data.business_date));
    response.setHeader("Cache-Control","private, no-store");response.status(200).json(productSales);
  }catch(error){next(error instanceof HttpError?error:productSalesError(error));}});

  const handleSaveProductSales = async (request: Request, response: Response, next: NextFunction) => {
    try {
      const branch=branchIdSchema.safeParse(request.params.branchId),body=productSalesBodySchema.safeParse(request.body);
      if(!branch.success||!body.success||!emptyQuerySchema.safeParse(request.query).success)throw new HttpError(400,"bad_request","The request is invalid.");
      const auth=requireAuthContext(request),context=await loadActiveUser(request);
      if(context.must_change_password||!hasTargetBranchManagerAccess(context,branch.data)||!dependencies.checklistPersistence?.saveBranchProductSales)throw new HttpError(403,"forbidden","Access is denied.");
      const productSales=productSalesResponseSchema.parse(await dependencies.checklistPersistence.saveBranchProductSales({
        actorUserId:auth.userId,
        branchId:branch.data,
        businessDate:body.data.business_date,
        expectedRevision:body.data.expected_revision,
        sales:body.data.sales,
      }));
      response.setHeader("Cache-Control","private, no-store");response.status(200).json(productSales);
    } catch(error) {
      next(error instanceof HttpError?error:productSalesError(error));
    }
  };

  app.patch("/api/v1/supervisor/branches/:branchId/inventory/product-sales",protectedRateLimit,authenticate,handleSaveProductSales);

  app.delete("/api/v1/supervisor/branches/:branchId/inventory/product-sales/:productSaleId",protectedRateLimit,authenticate,async(request,response,next)=>{try{
    const branch=branchIdSchema.safeParse(request.params.branchId),productSaleId=branchIdSchema.safeParse(request.params.productSaleId),body=productSalesDeleteBodySchema.safeParse(request.body);
    if(!branch.success||!productSaleId.success||!body.success||!emptyQuerySchema.safeParse(request.query).success)throw new HttpError(400,"bad_request","The request is invalid.");
    const auth=requireAuthContext(request),context=await loadActiveUser(request);
    if(context.must_change_password||!hasTargetBranchManagerAccess(context,branch.data)||!dependencies.checklistPersistence?.deleteBranchProductSale)throw new HttpError(403,"forbidden","Access is denied.");
    const productSales=productSalesResponseSchema.parse(await dependencies.checklistPersistence.deleteBranchProductSale({
      actorUserId:auth.userId,
      branchId:branch.data,
      businessDate:body.data.business_date,
      productSaleId:productSaleId.data,
      expectedRevision:body.data.expected_revision,
    }));
    response.setHeader("Cache-Control","private, no-store");response.status(200).json(productSales);
  }catch(error){next(error instanceof HttpError?error:productSalesDeleteError(error));}});

  app.get("/api/v1/supervisor/branches/:branchId/inventory/daily-waste",protectedRateLimit,authenticate,async(request,response,next)=>{try{
    const branch=branchIdSchema.safeParse(request.params.branchId),query=dailyWasteQuerySchema.safeParse(request.query);
    if(!branch.success||!query.success)throw new HttpError(400,"bad_request","The request is invalid.");
    const auth=requireAuthContext(request),context=await loadActiveUser(request);
    if(context.must_change_password||!hasTargetBranchManagerAccess(context,branch.data)||!dependencies.checklistPersistence?.getBranchDailyWaste)throw new HttpError(403,"forbidden","Access is denied.");
    const dailyWaste=dailyWasteGetResponseSchema.parse(await dependencies.checklistPersistence.getBranchDailyWaste(auth.userId,branch.data,query.data.start_date,query.data.end_date));
    response.setHeader("Cache-Control","private, no-store");response.status(200).json(dailyWaste);
  }catch(error){next(error instanceof HttpError?error:dailyWasteError(error));}});

  const handleSaveDailyWaste = async (request: Request, response: Response, next: NextFunction) => {
    try {
      const branch=branchIdSchema.safeParse(request.params.branchId),body=dailyWasteBodySchema.safeParse(request.body);
      if(!branch.success||!body.success||!emptyQuerySchema.safeParse(request.query).success)throw new HttpError(400,"bad_request","The request is invalid.");
      const auth=requireAuthContext(request),context=await loadActiveUser(request);
      if(context.must_change_password||!hasTargetBranchManagerAccess(context,branch.data)||!dependencies.checklistPersistence?.saveBranchDailyWaste)throw new HttpError(403,"forbidden","Access is denied.");
      const dailyWaste=dailyWasteSaveResponseSchema.parse(await dependencies.checklistPersistence.saveBranchDailyWaste({
        actorUserId:auth.userId,
        branchId:branch.data,
        businessDate:body.data.business_date,
        expectedRevision:body.data.expected_revision,
        waste:body.data.waste.map((item) => ({
          inventory_item_id:item.inventory_item_id,
          quantity:item.quantity,
          note:item.note??null,
        })),
      }));
      response.setHeader("Cache-Control","private, no-store");response.status(200).json(dailyWaste);
    } catch(error) {
      next(error instanceof HttpError?error:dailyWasteError(error));
    }
  };

  app.patch("/api/v1/supervisor/branches/:branchId/inventory/daily-waste",protectedRateLimit,authenticate,handleSaveDailyWaste);

  app.get("/api/v1/supervisor/branches/:branchId/inventory/daily-inventory",protectedRateLimit,authenticate,async(request,response,next)=>{try{
    const branch=branchIdSchema.safeParse(request.params.branchId),query=dailyInventoryQuerySchema.safeParse(request.query);
    if(!branch.success||!query.success)throw new HttpError(400,"bad_request","The request is invalid.");
    const auth=requireAuthContext(request),context=await loadActiveUser(request);
    if(context.must_change_password||!hasTargetBranchManagerAccess(context,branch.data)||!dependencies.checklistPersistence?.getBranchDailyInventory)throw new HttpError(403,"forbidden","Access is denied.");
    if("business_date" in query.data){
      const dailyInventory=dailyInventorySingleReportResponseSchema.parse(await dependencies.checklistPersistence.getBranchDailyInventory({
        actorUserId:auth.userId,
        branchId:branch.data,
        businessDate:query.data.business_date,
      }));
      response.setHeader("Cache-Control","private, no-store");response.status(200).json(dailyInventory);
    }else{
      const dailyInventory=dailyInventoryRangeResponseSchema.parse(await dependencies.checklistPersistence.getBranchDailyInventory({
        actorUserId:auth.userId,
        branchId:branch.data,
        startDate:query.data.start_date,
        endDate:query.data.end_date,
      }));
      response.setHeader("Cache-Control","private, no-store");response.status(200).json(dailyInventory);
    }
  }catch(error){next(error instanceof HttpError?error:dailyInventoryError(error));}});

  const handleSaveDailyInventory = async (request: Request, response: Response, next: NextFunction) => {
    try {
      const branch=branchIdSchema.safeParse(request.params.branchId),body=dailyInventoryBodySchema.safeParse(request.body);
      if(!branch.success||!body.success||!emptyQuerySchema.safeParse(request.query).success)throw new HttpError(400,"bad_request","The request is invalid.");
      const auth=requireAuthContext(request),context=await loadActiveUser(request);
      if(context.must_change_password||!hasTargetBranchManagerAccess(context,branch.data)||!dependencies.checklistPersistence?.saveBranchDailyInventory)throw new HttpError(403,"forbidden","Access is denied.");
      const dailyInventory=dailyInventorySingleReportResponseSchema.parse(await dependencies.checklistPersistence.saveBranchDailyInventory({
        actorUserId:auth.userId,
        branchId:branch.data,
        businessDate:body.data.business_date,
        expectedRevision:body.data.expected_revision,
        entries:body.data.entries.map((item) => ({
          inventory_item_id:item.inventory_item_id,
          manual_opening_quantity:item.manual_opening_quantity??null,
          receiving_quantity:item.receiving_quantity,
          transfer_in_quantity:item.transfer_in_quantity,
          transfer_out_quantity:item.transfer_out_quantity,
          actual_closing_quantity:item.actual_closing_quantity??null,
        })),
      }));
      response.setHeader("Cache-Control","private, no-store");response.status(200).json(dailyInventory);
    } catch(error) {
      next(error instanceof HttpError?error:dailyInventoryError(error));
    }
  };

  app.patch("/api/v1/supervisor/branches/:branchId/inventory/daily-inventory",protectedRateLimit,authenticate,handleSaveDailyInventory);

	  app.post("/api/v1/supervisor/branches/:branchId/checklists/sales_tracking/submit",protectedRateLimit,authenticate,async(request,response,next)=>{try{
	    const branch=branchIdSchema.safeParse(request.params.branchId),key=idempotencySchema.safeParse(request.header("Idempotency-Key")),body=salesTrackingSubmitBodySchema.safeParse(request.body);
	    if(!branch.success||!key.success||!body.success)throw new HttpError(400,"bad_request","The request is invalid.");
	    const auth=requireAuthContext(request),context=await loadActiveUser(request);
	    if(context.must_change_password||context.managed_organizations.length>0||!dependencies.checklistPersistence?.submitSalesTracking)throw new HttpError(403,"forbidden","Access is denied.");
	    const current=salesTrackingCurrentSchema.parse(await dependencies.checklistPersistence.submitSalesTracking({actorUserId:auth.userId,branchId:branch.data,businessDate:body.data.business_date??null,expectedRevision:body.data.expected_revision,idempotencyKey:key.data}));
	    if(config.branchGoogleWorkspaceEnabled&&dependencies.googleWorkspaceService){
	      void dependencies.googleWorkspaceService.syncSalesTrackingReportAuto({branchId:branch.data,businessDate:current.business_date,reportId:current.report_id}).catch((syncErr:unknown)=>{
	        console.warn("GOOGLE_DRIVE_AUTO_SYNC_ERROR",{event:"sales_submit",branchId:branch.data,message:syncErr instanceof Error?syncErr.message:"unknown"});
	      });
	    }
	    response.setHeader("Cache-Control","private, no-store");response.status(201).json({current});
	  }catch(error){next(error instanceof HttpError?error:checklistError(error));}});

	  app.get("/api/v1/supervisor/branches/:branchId/checklists/financial_closing/current-state",protectedRateLimit,authenticate,async(request,response,next)=>{try{
	    const branch=branchIdSchema.safeParse(request.params.branchId);
	    if(!branch.success||!emptyQuerySchema.safeParse(request.query).success)throw new HttpError(400,"bad_request","The request is invalid.");
	    const auth=requireAuthContext(request),context=await loadActiveUser(request);
	    if(context.must_change_password||context.managed_organizations.length>0||!dependencies.checklistPersistence?.getFinancialClosingCurrentState)throw new HttpError(403,"forbidden","Access is denied.");
	    const current=financialClosingCurrentSchema.parse(await dependencies.checklistPersistence.getFinancialClosingCurrentState(auth.userId,branch.data));
	    response.setHeader("Cache-Control","private, no-store");response.status(200).json({current});
	  }catch(error){next(error instanceof HttpError?error:checklistError(error));}});

	  app.put("/api/v1/supervisor/branches/:branchId/checklists/financial_closing/draft",protectedRateLimit,authenticate,async(request,response,next)=>{try{
	    const branch=branchIdSchema.safeParse(request.params.branchId),body=financialClosingBodySchema.safeParse(request.body);
	    if(!branch.success||!body.success)throw new HttpError(400,"bad_request","The request is invalid.");
	    const auth=requireAuthContext(request),context=await loadActiveUser(request);
	    if(context.must_change_password||context.managed_organizations.length>0||!dependencies.checklistPersistence?.saveFinancialClosingDraft)throw new HttpError(403,"forbidden","Access is denied.");
	    const current=financialClosingCurrentSchema.parse(await dependencies.checklistPersistence.saveFinancialClosingDraft({actorUserId:auth.userId,branchId:branch.data,expectedRevision:body.data.expected_revision,items:body.data.items}));
	    response.setHeader("Cache-Control","private, no-store");response.status(200).json({current});
	  }catch(error){next(error instanceof HttpError?error:checklistError(error));}});

	  app.post("/api/v1/supervisor/branches/:branchId/checklists/financial_closing/submit",protectedRateLimit,authenticate,async(request,response,next)=>{try{
	    const branch=branchIdSchema.safeParse(request.params.branchId),key=idempotencySchema.safeParse(request.header("Idempotency-Key")),body=financialClosingBodySchema.safeParse(request.body);
	    if(!branch.success||!key.success||!body.success)throw new HttpError(400,"bad_request","The request is invalid.");
	    const auth=requireAuthContext(request),context=await loadActiveUser(request);
	    if(context.must_change_password||context.managed_organizations.length>0||!dependencies.checklistPersistence?.submitFinancialClosing)throw new HttpError(403,"forbidden","Access is denied.");
	    const current=financialClosingCurrentSchema.parse(await dependencies.checklistPersistence.submitFinancialClosing({actorUserId:auth.userId,branchId:branch.data,expectedRevision:body.data.expected_revision,items:body.data.items}));
	    response.setHeader("Cache-Control","private, no-store");response.status(201).json({current});
	  }catch(error){next(error instanceof HttpError?error:checklistError(error));}});

	  app.post("/api/v1/supervisor/branches/:branchId/checklists/cold_storage/slots/:slot/submit",protectedRateLimit,authenticate,async(request,response,next)=>{try{
    const branch=branchIdSchema.safeParse(request.params.branchId),slot=coldSlotSchema.safeParse(request.params.slot),key=idempotencySchema.safeParse(request.header("Idempotency-Key")),body=coldStorageBodySchema.safeParse(request.body);
    if(!branch.success||!slot.success||!key.success||!body.success)throw new HttpError(400,"bad_request","The request is invalid.");
    const auth=requireAuthContext(request),context=await loadActiveUser(request);
    if(context.must_change_password||context.managed_organizations.length>0||!dependencies.checklistPersistence?.submitColdStorageSlot)throw new HttpError(403,"forbidden","Access is denied.");
    const current=coldStorageCurrentSchema.parse(await dependencies.checklistPersistence.submitColdStorageSlot({actorUserId:auth.userId,branchId:branch.data,expectedRevision:body.data.expected_revision,slot:slot.data,idempotencyKey:key.data,equipment:body.data.equipment,readings:body.data.readings}));
    response.setHeader("Cache-Control","private, no-store");response.status(201).json({current});
  }catch(error){next(error instanceof HttpError?error:checklistError(error));}});

  app.get("/api/v1/supervisor/branches/:branchId/checklists/cold_storage/photos",protectedRateLimit,authenticate,async(request,response,next)=>{try{
    if(!config.coldStoragePhotoEvidenceEnabled)throw new HttpError(503,"service_unavailable","Cold Storage photo evidence is currently disabled.");
    const branch=branchIdSchema.safeParse(request.params.branchId);
    if(!branch.success||!emptyQuerySchema.safeParse(request.query).success)throw new HttpError(400,"bad_request","The request is invalid.");
    const auth=requireAuthContext(request),context=await loadActiveUser(request);
    if(context.must_change_password||context.managed_organizations.length>0||!dependencies.checklistPersistence?.listColdStorageCurrentPhotos)throw new HttpError(403,"forbidden","Access is denied.");
    const attachments=await dependencies.checklistPersistence.listColdStorageCurrentPhotos({actorUserId:auth.userId,branchId:branch.data});
    response.setHeader("Cache-Control","private, no-store");
    response.status(200).json({attachments});
  }catch(error){next(error instanceof HttpError?error:checklistError(error));}});

  app.post("/api/v1/supervisor/branches/:branchId/checklists/cold_storage/slots/:slot/photos/prepare",protectedRateLimit,authenticate,async(request,response,next)=>{try{
    if(!config.coldStoragePhotoEvidenceEnabled)throw new HttpError(503,"service_unavailable","Cold Storage photo evidence is currently disabled.");
    const branch=branchIdSchema.safeParse(request.params.branchId),slot=coldSlotSchema.safeParse(request.params.slot),body=coldStoragePhotoPrepareBodySchema.safeParse(request.body);
    if(!branch.success||!slot.success||!body.success||!emptyQuerySchema.safeParse(request.query).success)throw new HttpError(400,"bad_request","The request is invalid.");
    const auth=requireAuthContext(request),context=await loadActiveUser(request);
    if(context.must_change_password||context.managed_organizations.length>0||!dependencies.checklistPersistence?.prepareColdStoragePhotoUpload)throw new HttpError(403,"forbidden","Access is denied.");
    const prepared=await dependencies.checklistPersistence.prepareColdStoragePhotoUpload({actorUserId:auth.userId,branchId:branch.data,slot:slot.data,equipmentId:body.data.equipment_id,mimeType:body.data.mime_type,sizeBytes:body.data.size_bytes,originalFilename:body.data.original_filename});
    response.setHeader("Cache-Control","private, no-store");
    response.status(200).json(prepared);
  }catch(error){next(error instanceof HttpError?error:checklistError(error));}});

  app.post("/api/v1/supervisor/branches/:branchId/checklists/cold_storage/slots/:slot/photos/finalize",protectedRateLimit,authenticate,async(request,response,next)=>{try{
    if(!config.coldStoragePhotoEvidenceEnabled)throw new HttpError(503,"service_unavailable","Cold Storage photo evidence is currently disabled.");
    const branch=branchIdSchema.safeParse(request.params.branchId),slot=coldSlotSchema.safeParse(request.params.slot),body=coldStoragePhotoFinalizeBodySchema.safeParse(request.body);
    if(!branch.success||!slot.success||!body.success||!emptyQuerySchema.safeParse(request.query).success)throw new HttpError(400,"bad_request","The request is invalid.");
    const auth=requireAuthContext(request),context=await loadActiveUser(request);
    if(context.must_change_password||context.managed_organizations.length>0||!dependencies.checklistPersistence?.finalizeColdStoragePhotoUpload)throw new HttpError(403,"forbidden","Access is denied.");
    const result=await dependencies.checklistPersistence.finalizeColdStoragePhotoUpload({actorUserId:auth.userId,branchId:branch.data,submissionId:body.data.submission_id,slot:slot.data,equipmentId:body.data.equipment_id,attachmentId:body.data.attachment_id,mimeType:body.data.mime_type,sizeBytes:body.data.size_bytes,originalFilename:body.data.original_filename});
    response.setHeader("Cache-Control","private, no-store");
    response.status(200).json(result);
  }catch(error){next(error instanceof HttpError?error:checklistError(error));}});

  app.delete("/api/v1/supervisor/branches/:branchId/checklists/cold_storage/slots/:slot/equipment/:equipmentId/photo",protectedRateLimit,authenticate,async(request,response,next)=>{try{
    if(!config.coldStoragePhotoEvidenceEnabled)throw new HttpError(503,"service_unavailable","Cold Storage photo evidence is currently disabled.");
    const branch=branchIdSchema.safeParse(request.params.branchId),slot=coldSlotSchema.safeParse(request.params.slot),equipmentId=z.string().trim().min(1).max(80).safeParse(request.params.equipmentId),query=coldStoragePhotoDeleteQuerySchema.safeParse(request.query);
    if(!branch.success||!slot.success||!equipmentId.success||!query.success)throw new HttpError(400,"bad_request","The request is invalid.");
    const auth=requireAuthContext(request),context=await loadActiveUser(request);
    if(context.must_change_password||context.managed_organizations.length>0||!dependencies.checklistPersistence?.removeColdStoragePhoto)throw new HttpError(403,"forbidden","Access is denied.");
    const result=await dependencies.checklistPersistence.removeColdStoragePhoto({actorUserId:auth.userId,branchId:branch.data,submissionId:query.data.submission_id,slot:slot.data,equipmentId:equipmentId.data});
    response.setHeader("Cache-Control","private, no-store");
    response.status(200).json(result);
  }catch(error){next(error instanceof HttpError?error:checklistError(error));}});

  app.get("/api/v1/supervisor/submissions/:submissionId/cold-storage-photos/:attachmentId/read-url",protectedRateLimit,authenticate,async(request,response,next)=>{try{
    if(!config.coldStoragePhotoEvidenceEnabled)throw new HttpError(503,"service_unavailable","Cold Storage photo evidence is currently disabled.");
    const submissionId=z.uuid().safeParse(request.params.submissionId),attachmentId=z.uuid().safeParse(request.params.attachmentId);
    if(!submissionId.success||!attachmentId.success||!emptyQuerySchema.safeParse(request.query).success)throw new HttpError(400,"bad_request","The request is invalid.");
    const auth=requireAuthContext(request),context=await loadActiveUser(request);
    if(context.must_change_password||context.managed_organizations.length>0||!dependencies.checklistPersistence?.createColdStoragePhotoReadUrl)throw new HttpError(403,"forbidden","Access is denied.");
    const result=await dependencies.checklistPersistence.createColdStoragePhotoReadUrl({actorUserId:auth.userId,attachmentId:attachmentId.data});
    response.setHeader("Cache-Control","private, no-store");
    response.setHeader("X-Content-Type-Options","nosniff");
    response.status(200).json(result);
  }catch(error){next(error instanceof HttpError?error:checklistError(error));}});

  app.get("/api/v1/supervisor/branches/:branchId/checklists/staff_hygiene/teams/:teamId/current-state",protectedRateLimit,authenticate,async(request,response,next)=>{try{
    const branch=branchIdSchema.safeParse(request.params.branchId),team=z.uuid().safeParse(request.params.teamId);
    if(!branch.success||!team.success||!emptyQuerySchema.safeParse(request.query).success)throw new HttpError(400,"bad_request","The request is invalid.");
    const auth=requireAuthContext(request),context=await loadActiveUser(request);
    if(context.must_change_password||!dependencies.checklistPersistence?.getHygieneCurrentState)throw new HttpError(403,"forbidden","Access is denied.");
    const current=phase4aCurrentSchema.parse(await dependencies.checklistPersistence.getHygieneCurrentState(auth.userId,branch.data,team.data));
    response.setHeader("Cache-Control","private, no-store");response.status(200).json({current});
  }catch(error){next(error instanceof HttpError?error:checklistError(error));}});

  app.get("/api/v1/supervisor/branches/:branchId/checklists/:checklistType/draft",protectedRateLimit,authenticate,async(request,response,next)=>{try{
    const branch=branchIdSchema.safeParse(request.params.branchId),type=checklistTypeSchema.safeParse(request.params.checklistType);
    if(!branch.success||!type.success||!emptyQuerySchema.safeParse(request.query).success)throw new HttpError(400,"bad_request","The request is invalid.");
    const auth=requireAuthContext(request),context=await loadActiveUser(request);if(context.must_change_password||!dependencies.checklistPersistence)throw new HttpError(403,"forbidden","Access is denied.");
    const current=phase4aCurrentSchema.parse(await dependencies.checklistPersistence.getCurrentState(auth.userId,branch.data,type.data));response.setHeader("Cache-Control","private, no-store");response.status(200).json({current});
  }catch(error){next(error instanceof HttpError?error:checklistError(error));}});

  app.get("/api/v1/supervisor/branches/:branchId/overview",protectedRateLimit,authenticate,async(request,response,next)=>{try{
    const branch=branchIdSchema.safeParse(request.params.branchId);if(!branch.success||!emptyQuerySchema.safeParse(request.query).success)throw new HttpError(400,"bad_request","The request is invalid.");
    const auth=requireAuthContext(request),context=await loadActiveUser(request);if(context.must_change_password||context.managed_organizations.length>0||!dependencies.checklistPersistence)throw new HttpError(403,"forbidden","Access is denied.");
    const overview=phase4aOverviewSchema.parse(await dependencies.checklistPersistence.getOverview(auth.userId,branch.data));
    response.setHeader("Cache-Control","private, no-store");response.status(200).json(overview);
  }catch(error){next(error instanceof HttpError?error:checklistError(error));}});

  app.get("/api/v1/supervisor/branches/:branchId/day-off",protectedRateLimit,authenticate,async(request,response,next)=>{try{
    const branch=branchIdSchema.safeParse(request.params.branchId);
    if(!branch.success||!emptyQuerySchema.safeParse(request.query).success)throw new HttpError(400,"bad_request","The request is invalid.");
    const auth=requireAuthContext(request),context=await loadActiveUser(request);
    if(context.must_change_password||context.managed_organizations.length>0||!dependencies.checklistPersistence?.getSupervisorBranchDayOffStatus)throw new HttpError(403,"forbidden","Access is denied.");
    const status=supervisorBranchDayOffStatusSchema.parse(await dependencies.checklistPersistence.getSupervisorBranchDayOffStatus({actorUserId:auth.userId,branchId:branch.data}));
    if(status.branch_id!==branch.data)throw new Error("branch day off status scope mismatch");
    response.setHeader("Cache-Control","private, no-store");response.status(200).json(status);
  }catch(error){next(error instanceof HttpError?error:checklistError(error));}});

  app.get("/api/v1/supervisor/branches/:branchId/staff-hygiene/applicability",protectedRateLimit,authenticate,async(request,response,next)=>{try{
    const branch=branchIdSchema.safeParse(request.params.branchId),query=z.object({business_date:dateOnlySchema.optional()}).strict().safeParse(request.query);
    if(!branch.success||!query.success)throw new HttpError(400,"bad_request","The request is invalid.");
    const auth=requireAuthContext(request),context=await loadActiveUser(request);
    if(context.must_change_password||context.managed_organizations.length>0||!dependencies.checklistPersistence?.getSupervisorStaffHygieneApplicability)throw new HttpError(403,"forbidden","Access is denied.");
    const rows=await dependencies.checklistPersistence.getSupervisorStaffHygieneApplicability({actorUserId:auth.userId,branchId:branch.data,businessDate:query.data.business_date??null});
    const parsed=z.array(staffHygieneApplicabilityRowSchema).min(1).max(200).parse(rows);
    if(parsed.some((row)=>row.branch_id!==branch.data))throw new Error("staff hygiene applicability scope mismatch");
    response.setHeader("Cache-Control","private, no-store");response.status(200).json(staffHygieneApplicabilityResponseSchema.parse({branch_id:branch.data,business_date:parsed[0].business_date,teams:parsed}));
  }catch(error){next(error instanceof HttpError?error:checklistError(error));}});

  app.put("/api/v1/supervisor/branches/:branchId/checklists/draft",protectedRateLimit,authenticate,mutationRateLimiter.middleware("opening_draft"),async(request,response,next)=>{try{
    const branch=branchIdSchema.safeParse(request.params.branchId),opening=openingBodySchema.safeParse(request.body),hygiene=hygieneDraftBodySchema.safeParse(request.body);
    if(!branch.success||(!opening.success&&!hygiene.success))throw new HttpError(400,"bad_request","The request is invalid.");
    const auth=requireAuthContext(request),context=await loadActiveUser(request);if(context.must_change_password||!dependencies.checklistPersistence)throw new HttpError(403,"forbidden","Access is denied.");
    if(opening.success){if(!dependencies.evidenceService)throw new HttpError(503,"service_unavailable","Evidence storage is temporarily unavailable.");await dependencies.evidenceService.verifySet(auth.userId,branch.data,opening.data.checklist_type,opening.data.answers.flatMap(answer=>answer.evidence_id?[answer.evidence_id]:[]));}
    const result=opening.success?await dependencies.checklistPersistence.saveDraft({actorUserId:auth.userId,branchId:branch.data,type:opening.data.checklist_type,expectedRevision:opening.data.expected_revision,answers:opening.data.answers}):await dependencies.checklistPersistence.saveHygieneDraft({actorUserId:auth.userId,branchId:branch.data,operationalTeamId:hygiene.success?hygiene.data.operational_team_id:"",expectedRevision:hygiene.success?hygiene.data.expected_revision:0,staff:hygiene.success?hygiene.data.staff:[]});
    response.status(200).json(phase4aMutationSchema.parse(result));
  }catch(error){next(error instanceof HttpError?error:error instanceof EvidenceAccessError||error instanceof EvidenceInputError||error instanceof EvidenceUnavailableError?evidenceError(error):checklistError(error));}});

  app.post("/api/v1/supervisor/branches/:branchId/checklists/submit",protectedRateLimit,authenticate,mutationRateLimiter.middleware("opening_submit"),async(request,response,next)=>{let openingRequest=false;try{
    const branch=branchIdSchema.safeParse(request.params.branchId),key=idempotencySchema.safeParse(request.header("Idempotency-Key"));
    const opening=openingBodySchema.safeParse(request.body),hygiene=hygieneBodySchema.safeParse(request.body);
    openingRequest=opening.success;
    if(!branch.success||!key.success||(!opening.success&&!hygiene.success))throw new HttpError(400,"bad_request","The request is invalid.");
    const auth=requireAuthContext(request),context=await loadActiveUser(request);if(context.must_change_password)throw new OpeningSubmitForbiddenError("password_change_required");if(!dependencies.checklistPersistence)throw new OpeningSubmitForbiddenError("checklist_persistence_missing");
    if(opening.success){if(!dependencies.evidenceService)throw new HttpError(503,"service_unavailable","Evidence storage is temporarily unavailable.");await dependencies.evidenceService.verifySet(auth.userId,branch.data,opening.data.checklist_type,opening.data.answers.flatMap(answer=>answer.evidence_id?[answer.evidence_id]:[]));}
    const result=opening.success
      ? await dependencies.checklistPersistence.submitOpening({actorUserId:auth.userId,branchId:branch.data,type:opening.data.checklist_type,expectedRevision:opening.data.expected_revision,idempotencyKey:key.data,answers:opening.data.answers})
      : await dependencies.checklistPersistence.submitHygiene({actorUserId:auth.userId,branchId:branch.data,operationalTeamId:hygiene.success?hygiene.data.operational_team_id:"",idempotencyKey:key.data,staff:hygiene.success?hygiene.data.staff:[]});
    response.status(201).json(phase4aMutationSchema.parse(result));
  }catch(error){next(openingSubmitRouteError(error, request, openingRequest));}});

  app.get("/api/v1/supervisor/branches/:branchId/submissions",protectedRateLimit,authenticate,async(request,response,next)=>{try{
    const branch=branchIdSchema.safeParse(request.params.branchId),query=pageQuerySchema.safeParse(request.query);if(!branch.success||!query.success)throw new HttpError(400,"bad_request","The request is invalid.");
    const auth=requireAuthContext(request),context=await loadActiveUser(request);if(context.must_change_password||!dependencies.checklistPersistence)throw new HttpError(403,"forbidden","Access is denied.");
    const list=phase4aListSchema.parse(await dependencies.checklistPersistence.listSupervisor({actorUserId:auth.userId,branchId:branch.data,page:query.data.page,pageSize:query.data.page_size,type:query.data.checklist_type}));
    response.setHeader("Cache-Control","private, no-store");response.json(phase4aListSchema.parse(list));
  }catch(error){next(error instanceof HttpError?error:checklistError(error));}});
  app.get("/api/v1/supervisor/submissions/:submissionId",protectedRateLimit,authenticate,async(request,response,next)=>{try{
    const id=z.uuid().safeParse(request.params.submissionId);if(!id.success||!emptyQuerySchema.safeParse(request.query).success)throw new HttpError(400,"bad_request","The request is invalid.");const auth=requireAuthContext(request),context=await loadActiveUser(request);if(context.must_change_password||!dependencies.checklistPersistence)throw new HttpError(403,"forbidden","Access is denied.");
    let detail:unknown;
    try{detail=await dependencies.checklistPersistence.getReport(auth.userId,id.data,false);}
    catch(error){
      if(!(error instanceof ChecklistAccessError))throw error;
      try{
        if(!dependencies.checklistPersistence.getOilTrackingReport)throw error;
        detail=oilReportDetailWithItems(phase4aDetailSchema.parse(await dependencies.checklistPersistence.getOilTrackingReport(auth.userId,id.data)));
      }catch(oilError){
        if(!(oilError instanceof ChecklistAccessError)||!dependencies.checklistPersistence.getColdStorageReport)throw oilError;
        const rawColdDetail=phase4aDetailSchema.parse(await dependencies.checklistPersistence.getColdStorageReport(auth.userId,id.data));
        const coldPhotos=config.coldStoragePhotoEvidenceEnabled&&dependencies.checklistPersistence.listColdStorageSubmissionPhotos
          ? await dependencies.checklistPersistence.listColdStorageSubmissionPhotos({actorUserId:auth.userId,submissionId:id.data})
          : [];
        detail=coldStorageReportDetailWithItems(rawColdDetail,coldPhotos);
      }
    }
    response.setHeader("Cache-Control","private, no-store");response.json(phase4aDetailSchema.parse(detail));
  }catch(error){next(error instanceof HttpError?error:checklistError(error));}});

  app.get("/api/v1/management/organizations/:organizationId/overview",protectedRateLimit,authenticate,async(request,response,next)=>{
    try {
      const organization=organizationIdSchema.safeParse(request.params.organizationId);
      if(!organization.success||!emptyQuerySchema.safeParse(request.query).success)throw new HttpError(400,"bad_request","The request is invalid.");
      const auth=requireAuthContext(request),context=await loadActiveUser(request);
      const allowed=await auth.userContext.hasOrganizationManagerAccess(auth.userId,organization.data);
      if(context.must_change_password||!allowed||!dependencies.checklistPersistence?.getManagementOverview)throw new HttpError(403,"forbidden","Access is denied.");
      const overview=managementOverviewSchema.parse(await dependencies.checklistPersistence.getManagementOverview(auth.userId,organization.data));
      response.setHeader("Cache-Control","private, no-store");
      response.status(200).json(overview);
    } catch(error) {
      const failure=error instanceof HttpError
        ? error
        : error instanceof ChecklistAccessError
          ? new HttpError(403,"forbidden","Access is denied.")
          : new HttpError(503,"service_unavailable","The service is unavailable.");
      if(config.nodeEnv!=="test")console.info("Management overview request completed",{
        requestId:request.id,stage:"management_overview",
        category:failure.status===400?"invalid_request":failure.status===403?"access_denied":error instanceof ManagementOverviewUnavailableError?"dependency_unavailable":"invalid_response",
        status:failure.status,
      });
      next(failure);
    }
  });

  app.get("/api/v1/management/organizations/:organizationId/operations-summary",protectedRateLimit,authenticate,async(request,response,next)=>{
    try {
      const organization=organizationIdSchema.safeParse(request.params.organizationId);
      const query=operationsSummaryQuerySchema.safeParse(request.query);
      if(!organization.success||!query.success)throw new HttpError(400,"bad_request","The request is invalid.");
      const auth=requireAuthContext(request),context=await loadActiveUser(request);
      const allowed=await auth.userContext.hasOrganizationManagerAccess(auth.userId,organization.data);
      if(context.must_change_password||!allowed)throw new HttpError(403,"forbidden","Access is denied.");
      if(query.data.branch_id&&!(await auth.userContext.validateActiveBranches(organization.data,[query.data.branch_id])))throw new HttpError(403,"forbidden","Access is denied.");
      if(!dependencies.operationalAdmin?.getManagedOperationsSummary)throw new HttpError(503,"service_unavailable","The service is unavailable.");
      const month=query.data.month??managerInventoryCurrentMonth().slice(0,7);
      const summary=managementOperationsSummarySchema.parse(await dependencies.operationalAdmin.getManagedOperationsSummary({actorUserId:auth.userId,organizationId:organization.data,branchId:query.data.branch_id,month}));
      if(summary.scope.organization_id!==organization.data||summary.scope.branch_id!==(query.data.branch_id??null)||summary.scope.month!==month)throw new Error("operations summary scope mismatch");
      response.setHeader("Cache-Control","private, no-store");
      response.status(200).json(summary);
    }catch(error){
      next(error instanceof HttpError?error:error instanceof OperationalAccessError?new HttpError(403,"forbidden","Access is denied."):error instanceof OperationalInputError?new HttpError(400,"bad_request","The request is invalid."):new HttpError(503,"service_unavailable","The service is unavailable."));
    }
  });

  const staffHygieneApplicabilityRead=async(request:Request,response:Response,next:NextFunction)=>{try{
    const organization=organizationIdSchema.safeParse(request.params.organizationId),query=z.object({business_date:dateOnlySchema}).strict().safeParse(request.query);
    if(!organization.success||!query.success)throw new HttpError(400,"bad_request","A business_date is required.");
    const auth=requireAuthContext(request),context=await loadActiveUser(request),allowed=await auth.userContext.hasOrganizationManagerAccess(auth.userId,organization.data);
    if(context.must_change_password||!allowed||!dependencies.checklistPersistence?.getManagerStaffHygieneApplicabilityRange)throw new HttpError(403,"forbidden","Access is denied.");
    const raw=await dependencies.checklistPersistence.getManagerStaffHygieneApplicabilityRange({actorUserId:auth.userId,organizationId:organization.data,dateFrom:query.data.business_date,dateTo:query.data.business_date});
    const rows=raw.filter((row)=>row.business_date===query.data.business_date).map((row)=>staffHygieneApplicabilityRowSchema.parse(row));
    if(raw.some((row)=>row.business_date!==query.data.business_date))throw new Error("staff hygiene applicability date scope mismatch");
    if(rows.length===0)throw new Error("staff hygiene applicability result incomplete");
    response.setHeader("Cache-Control","private, no-store");response.status(200).json(managerStaffHygieneApplicabilityResponseSchema.parse({organization_id:organization.data,business_date:query.data.business_date,teams:rows}));
  }catch(error){next(error instanceof HttpError?error:checklistError(error));}};
  app.get("/api/v1/management/organizations/:organizationId/staff-hygiene/applicability",protectedRateLimit,authenticate,staffHygieneApplicabilityRead);
  app.get("/api/v1/management/organizations/:organizationId/reports/applicability",protectedRateLimit,authenticate,staffHygieneApplicabilityRead);
  app.get("/api/v1/management/organizations/:organizationId/reports/applicability-range",protectedRateLimit,authenticate,async(request,response,next)=>{try{
    const organization=organizationIdSchema.safeParse(request.params.organizationId),query=managerStaffHygieneApplicabilityRangeQuerySchema.safeParse(request.query);
    if(!organization.success||!query.success)throw new HttpError(400,"bad_request","A valid date range of at most 31 business dates is required.");
    const auth=requireAuthContext(request),context=await loadActiveUser(request),allowed=await auth.userContext.hasOrganizationManagerAccess(auth.userId,organization.data);
    if(context.must_change_password||!allowed||!dependencies.checklistPersistence?.getManagerStaffHygieneApplicabilityRange)throw new HttpError(403,"forbidden","Access is denied.");
    const raw=await dependencies.checklistPersistence.getManagerStaffHygieneApplicabilityRange({actorUserId:auth.userId,organizationId:organization.data,dateFrom:query.data.date_from,dateTo:query.data.date_to});
    const dates=Array.from(new Set(raw.map((row)=>row.business_date))).sort().map((businessDate)=>({business_date:businessDate,teams:raw.filter((row)=>row.business_date===businessDate).map((row)=>staffHygieneApplicabilityRowSchema.parse(row))}));
    response.setHeader("Cache-Control","private, no-store");response.status(200).json(managerStaffHygieneApplicabilityRangeResponseSchema.parse({organization_id:organization.data,date_from:query.data.date_from,date_to:query.data.date_to,dates}));
  }catch(error){next(error instanceof HttpError?error:checklistError(error));}});

	  app.get("/api/v1/management/organizations/:organizationId/sales-tracking",protectedRateLimit,authenticate,async(request,response,next)=>{try{
    const org=organizationIdSchema.safeParse(request.params.organizationId),q=managerSalesTrackingQuerySchema.safeParse(request.query);
    if(!org.success||!q.success)throw new HttpError(400,"bad_request","The request is invalid.");
    const auth=requireAuthContext(request),context=await loadActiveUser(request);
    const allowed=await auth.userContext.hasOrganizationManagerAccess(auth.userId,org.data);
    if(context.must_change_password||!allowed)throw new HttpError(403,"forbidden","Access is denied.");
    if(q.data.branch_id&&!(await auth.userContext.validateActiveBranches(org.data,[q.data.branch_id])))throw new HttpError(403,"forbidden","Access is denied.");
    if(q.data.branch_ids?.length&&!(await auth.userContext.validateActiveBranches(org.data,q.data.branch_ids)))throw new HttpError(403,"forbidden","Access is denied.");
    if(!dependencies.checklistPersistence?.listManagedSalesTrackingReports)throw new HttpError(503,"service_unavailable","The service is unavailable.");
    const reports=managedSalesTrackingSchema.parse(await dependencies.checklistPersistence.listManagedSalesTrackingReports({actorUserId:auth.userId,organizationId:org.data,dateFrom:q.data.date_from??null,dateTo:q.data.date_to??null,branchId:q.data.branch_id??null,...(q.data.branch_ids!==undefined?{branchIds:q.data.branch_ids}:{})}));
    response.setHeader("Cache-Control","private, no-store");
    response.status(200).json(reports);
	  }catch(error){next(error instanceof HttpError?error:checklistError(error));}});

  app.get("/api/v1/management/organizations/:organizationId/sales-tracking/period-summary",protectedRateLimit,authenticate,async(request,response,next)=>{try{
    const org=organizationIdSchema.safeParse(request.params.organizationId),query=managerSalesTrackingPeriodQuerySchema.safeParse(request.query);
    if(!org.success||!query.success)throw new HttpError(400,"bad_request","The request is invalid.");
    const auth=requireAuthContext(request),context=await loadActiveUser(request),allowed=await auth.userContext.hasOrganizationManagerAccess(auth.userId,org.data);
    if(context.must_change_password||!allowed)throw new HttpError(403,"forbidden","Access is denied.");
    if(query.data.branch_id&&!(await auth.userContext.validateActiveBranches(org.data,[query.data.branch_id])))throw new HttpError(403,"forbidden","Access is denied.");
    if(query.data.branch_ids?.length&&!(await auth.userContext.validateActiveBranches(org.data,query.data.branch_ids)))throw new HttpError(403,"forbidden","Access is denied.");
    if(!dependencies.checklistPersistence?.getManagedSalesTrackingPeriodSummary)throw new HttpError(503,"service_unavailable","The service is unavailable.");
    const summary=managementSalesTrackingPeriodSummarySchema.parse(await dependencies.checklistPersistence.getManagedSalesTrackingPeriodSummary({actorUserId:auth.userId,organizationId:org.data,dateFrom:query.data.date_from,dateTo:query.data.date_to,branchId:query.data.branch_id??null,...(query.data.branch_ids!==undefined?{branchIds:query.data.branch_ids}:{})}));
    if(summary.scope.organization_id!==org.data||summary.scope.branch_id!==(query.data.branch_id??null)||summary.scope.date_from!==query.data.date_from||summary.scope.date_to!==query.data.date_to)throw new Error("sales tracking period scope mismatch");
    response.setHeader("Cache-Control","private, no-store");
    response.status(200).json(summary);
  }catch(error){next(error instanceof HttpError?error:salesTrackingPeriodError(error));}});

  app.get("/api/v1/management/organizations/:organizationId/daily-business-reports/preview",protectedRateLimit,authenticate,async(request,response,next)=>{try{
    const org=organizationIdSchema.safeParse(request.params.organizationId);
    const query=dailyBusinessReportQuerySchema.safeParse(request.query);
    if(!org.success||!query.success)throw new HttpError(400,"bad_request","The request is invalid.");
    const auth=requireAuthContext(request),context=await loadActiveUser(request);
    const allowed=await auth.userContext.hasOrganizationManagerAccess(auth.userId,org.data);
    if(context.must_change_password||!allowed)throw new HttpError(403,"forbidden","Access is denied.");

    if(!dependencies.dailyBusinessReportService?.getReportPreview){
      throw new HttpError(503,"service_unavailable","Daily business report preview is unavailable.");
    }
    const preview=await dependencies.dailyBusinessReportService.getReportPreview({
      actorUserId:auth.userId,
      organizationId:org.data,
      businessDate:query.data.business_date,
      requestId:request.id,
    });
    response.setHeader("Cache-Control","private, no-store");
    response.status(200).json(dailyBusinessReportPreviewSchema.parse(preview));
  }catch(error){next(error instanceof HttpError?error:dailyBusinessReportError(error));}});

  app.get("/api/v1/management/organizations/:organizationId/daily-business-reports/historical-preview",protectedRateLimit,authenticate,async(request,response,next)=>{try{
    const org=organizationIdSchema.safeParse(request.params.organizationId);
    const query=dailyBusinessReportQuerySchema.pick({business_date:true}).safeParse(request.query);
    if(!org.success||!query.success||query.data.business_date>="2026-10-27")throw new HttpError(400,"bad_request","Historical preview is available only before the current applicability boundary.");
    const auth=requireAuthContext(request),context=await loadActiveUser(request);
    const allowed=await auth.userContext.hasOrganizationManagerAccess(auth.userId,org.data);
    if(context.must_change_password||!allowed)throw new HttpError(403,"forbidden","Access is denied.");
    if(!dependencies.dailyBusinessReportService?.getHistoricalReportPreview)throw new HttpError(503,"service_unavailable","Historical daily business report preview is unavailable.");
    const preview=await dependencies.dailyBusinessReportService.getHistoricalReportPreview({actorUserId:auth.userId,organizationId:org.data,businessDate:query.data.business_date,requestId:request.id});
    response.setHeader("Cache-Control","private, no-store");
    response.status(200).json(historicalDailyBusinessReportPreviewSchema.parse(preview));
  }catch(error){next(error instanceof HttpError?error:dailyBusinessReportError(error));}});

  app.get("/api/v1/management/organizations/:organizationId/daily-business-reports",protectedRateLimit,authenticate,async(request,response,next)=>{try{
    const org=organizationIdSchema.safeParse(request.params.organizationId);
    const query=dailyBusinessReportQuerySchema.safeParse(request.query);
    if(!org.success||!query.success)throw new HttpError(400,"bad_request","The request is invalid.");
    const auth=requireAuthContext(request),context=await loadActiveUser(request);
    const allowed=await auth.userContext.hasOrganizationManagerAccess(auth.userId,org.data);
    if(context.must_change_password||!allowed)throw new HttpError(403,"forbidden","Access is denied.");

    if(!dependencies.checklistPersistence?.getDailyBusinessReport){
      throw new HttpError(503,"service_unavailable","The service is unavailable.");
    }
    const record=await dependencies.checklistPersistence.getDailyBusinessReport({
      actorUserId:auth.userId,
      organizationId:org.data,
      businessDate:query.data.business_date,
      revision:query.data.revision??null,
    });
    if(!record){
      throw new HttpError(404,"not_found","No daily business report was found for this business date.");
    }

    if(dependencies.checklistPersistence.getManagedSalesTrackingPeriodSummary){
      try{
        record.sales_summary=await dependencies.checklistPersistence.getManagedSalesTrackingPeriodSummary({
          actorUserId:auth.userId,
          organizationId:org.data,
          dateFrom:query.data.business_date,
          dateTo:query.data.business_date,
        });
      }catch{
        // Keep optional
      }
    }

    response.setHeader("Cache-Control","private, no-store");
    response.status(200).json(dailyBusinessReportRecordSchema.parse(record));
  }catch(error){next(error instanceof HttpError?error:dailyBusinessReportError(error));}});

  function createHttpRequestAbortSignal(request: Request, response: Response): {
    signal: AbortSignal;
    cleanup: () => void;
  } {
    const controller = new AbortController();
    const onClose = () => {
      if (!response.writableEnded) {
        controller.abort(new Error("Client disconnected."));
      }
    };
    if (request.destroyed && !response.writableEnded) {
      controller.abort(new Error("Client disconnected."));
    } else {
      response.once("close", onClose);
    }
    const cleanup = () => {
      response.removeListener("close", onClose);
    };
    return { signal: controller.signal, cleanup };
  }

  app.get("/api/v1/management/organizations/:organizationId/sales-tracking/period-evidence",protectedRateLimit,authenticate,evidencePeriodRateLimit,async(request,response,next)=>{
    const { signal: requestSignal, cleanup } = createHttpRequestAbortSignal(request, response);
    try{
    const org=organizationIdSchema.safeParse(request.params.organizationId),query=managerSalesTrackingPeriodEvidenceQuerySchema.safeParse(request.query);
    if(!org.success||!query.success)throw new HttpError(400,"bad_request","The request is invalid.");
    const auth=requireAuthContext(request),context=await loadActiveUser(request),allowed=await auth.userContext.hasOrganizationManagerAccess(auth.userId,org.data);
    if(context.must_change_password||!allowed)throw new HttpError(403,"forbidden","Access is denied.");
    if(query.data.branch_id&&!(await auth.userContext.validateActiveBranches(org.data,[query.data.branch_id])))throw new HttpError(403,"forbidden","Access is denied.");
    if(query.data.branch_ids?.length&&!(await auth.userContext.validateActiveBranches(org.data,query.data.branch_ids)))throw new HttpError(403,"forbidden","Access is denied.");
    const scope={organization_id:org.data,branch_id:query.data.branch_id??null,date_from:query.data.date_from,date_to:query.data.date_to};
    const cursor=query.data.cursor?decodeSalesTrackingPeriodCursor(query.data.cursor,scope):null;
    if(query.data.cursor&&!cursor)throw new HttpError(400,"bad_request","The request is invalid.");
    if(!dependencies.checklistPersistence?.listManagedSalesTrackingPeriodEvidence)throw new HttpError(503,"service_unavailable","The service is unavailable.");
    const page=managementSalesTrackingEvidencePageSchema.parse(await runWithStorageSignal(requestSignal,()=>dependencies.checklistPersistence!.listManagedSalesTrackingPeriodEvidence!({actorUserId:auth.userId,organizationId:org.data,dateFrom:query.data.date_from,dateTo:query.data.date_to,branchId:query.data.branch_id??null,...(query.data.branch_ids!==undefined?{branchIds:query.data.branch_ids}:{}),pageSize:query.data.page_size,cursor})));
    if(page.scope.organization_id!==scope.organization_id||page.scope.branch_id!==scope.branch_id||page.scope.date_from!==scope.date_from||page.scope.date_to!==scope.date_to)throw new Error("sales tracking evidence scope mismatch");
    response.setHeader("Cache-Control","private, no-store");
    response.status(200).json(page);
  }catch(error){next(error instanceof HttpError?error:salesTrackingPeriodError(error));}finally{cleanup();}});

  app.post("/api/v1/management/organizations/:organizationId/sales-tracking/period-evidence/renew",protectedRateLimit,authenticate,evidencePeriodRateLimit,async(request,response,next)=>{
    const { signal: requestSignal, cleanup } = createHttpRequestAbortSignal(request, response);
    try{
    const org=organizationIdSchema.safeParse(request.params.organizationId),body=managerSalesTrackingPeriodEvidenceRenewalBodySchema.safeParse(request.body);
    if(!org.success||!body.success||!emptyQuerySchema.safeParse(request.query).success)throw new HttpError(400,"bad_request","The request is invalid.");
    const auth=requireAuthContext(request),context=await loadActiveUser(request),allowed=await auth.userContext.hasOrganizationManagerAccess(auth.userId,org.data);
    if(context.must_change_password||!allowed)throw new HttpError(403,"forbidden","Access is denied.");
    if(body.data.branch_id&&!(await auth.userContext.validateActiveBranches(org.data,[body.data.branch_id])))throw new HttpError(403,"forbidden","Access is denied.");
    if(body.data.branch_ids?.length&&!(await auth.userContext.validateActiveBranches(org.data,body.data.branch_ids)))throw new HttpError(403,"forbidden","Access is denied.");
    if(!dependencies.checklistPersistence?.renewManagedSalesTrackingPeriodEvidence)throw new HttpError(503,"service_unavailable","The service is unavailable.");
    const result=managementSalesTrackingEvidenceRenewalSchema.parse(await runWithStorageSignal(requestSignal,()=>dependencies.checklistPersistence!.renewManagedSalesTrackingPeriodEvidence!({actorUserId:auth.userId,organizationId:org.data,dateFrom:body.data.date_from,dateTo:body.data.date_to,branchId:body.data.branch_id??null,...(body.data.branch_ids!==undefined?{branchIds:body.data.branch_ids}:{}),attachmentIds:body.data.attachment_ids})));
    response.setHeader("Cache-Control","private, no-store");
    response.status(200).json(result);
  }catch(error){next(error instanceof HttpError?error:salesTrackingPeriodError(error));}finally{cleanup();}});

  app.get("/api/v1/management/organizations/:organizationId/sales-tracking/period-evidence/export",protectedRateLimit,authenticate,salesTrackingPhotoExportRateLimit,async(request,response,next)=>{
    const { signal: requestSignal, cleanup } = createHttpRequestAbortSignal(request, response);
    let releaseLock: (() => void) | null = null;
    try{
      if(!config.salesTrackingPhotoExportEnabled){
        throw new HttpError(503,"service_unavailable","Sales Tracking photo export is currently disabled.");
      }
      const org=organizationIdSchema.safeParse(request.params.organizationId);
      const query=managerSalesTrackingPeriodEvidenceExportQuerySchema.safeParse(request.query);
      if(!org.success||!query.success){
        throw new HttpError(400,"bad_request","The request is invalid.");
      }
      const rangeCheck=isSalesTrackingExportDateRangeValid(query.data.date_from,query.data.date_to,SALES_TRACKING_PHOTO_EXPORT_MAX_DAYS);
      if(!rangeCheck.valid){
        if(rangeCheck.reason==="too_many_days"){
          throw new HttpError(422,"unprocessable_entity",`Date range cannot exceed ${SALES_TRACKING_PHOTO_EXPORT_MAX_DAYS} inclusive days for bulk photo export.`);
        }
        throw new HttpError(400,"bad_request","Invalid date range.");
      }
      const auth=requireAuthContext(request);
      const context=await loadActiveUser(request);
      const allowed=await auth.userContext.hasOrganizationManagerAccess(auth.userId,org.data);
      if(context.must_change_password||!allowed){
        throw new HttpError(403,"forbidden","Access is denied.");
      }
      if(query.data.branch_id&&!(await auth.userContext.validateActiveBranches(org.data,[query.data.branch_id]))){
        throw new HttpError(403,"forbidden","Access is denied.");
      }
      if(query.data.branch_ids?.length&&!(await auth.userContext.validateActiveBranches(org.data,query.data.branch_ids))){
        throw new HttpError(403,"forbidden","Access is denied.");
      }
      const persistence=dependencies.checklistPersistence;
      if(!persistence?.listManagedSalesTrackingPeriodEvidenceExportMetadata||!persistence?.downloadSalesTrackingEvidenceObject){
        throw new HttpError(503,"service_unavailable","Sales Tracking photo export is unavailable.");
      }

      const isPreflight=query.data.preflight==="1";
      if(isPreflight){
        const lockCheck=salesTrackingPhotoExportConcurrencyGuard.canAcquire(auth.userId);
        if(!lockCheck.allowed){
          throw new HttpError(
            429,
            "rate_limited",
            lockCheck.reason==="user_active"
              ? "Another photo export is already in progress for your account."
              : "Too many photo exports are currently in progress. Please try again shortly.",
          );
        }
      }else{
        const lock=salesTrackingPhotoExportConcurrencyGuard.acquire(auth.userId);
        if(!lock.ok){
          throw new HttpError(
            429,
            "rate_limited",
            lock.reason==="user_active"
              ? "Another photo export is already in progress for your account."
              : "Too many photo exports are currently in progress. Please try again shortly.",
          );
        }
        releaseLock=lock.release;
      }

      const metadata=await runWithStorageSignal(requestSignal,()=>
        persistence.listManagedSalesTrackingPeriodEvidenceExportMetadata!({
          actorUserId:auth.userId,
          organizationId:org.data,
          dateFrom:query.data.date_from,
          dateTo:query.data.date_to,
          branchId:query.data.branch_id??null,
          ...(query.data.branch_ids!==undefined?{branchIds:query.data.branch_ids}:{}),
          maxPhotos:SALES_TRACKING_PHOTO_EXPORT_MAX_PHOTOS,
          maxBytes:SALES_TRACKING_PHOTO_EXPORT_MAX_BYTES,
        }),
      );

      if(metadata.items.length===0){
        throw new HttpError(404,"not_found","No photos found for the selected date range and branch filter.");
      }
      if(metadata.items.length>SALES_TRACKING_PHOTO_EXPORT_MAX_PHOTOS){
        throw new HttpError(422,"unprocessable_entity",`Export exceeds the maximum limit of ${SALES_TRACKING_PHOTO_EXPORT_MAX_PHOTOS} photos.`);
      }
      if(metadata.total_bytes>SALES_TRACKING_PHOTO_EXPORT_MAX_BYTES){
        throw new HttpError(422,"unprocessable_entity",`Export exceeds the maximum total size of ${Math.floor(SALES_TRACKING_PHOTO_EXPORT_MAX_BYTES/(1024*1024))} MiB.`);
      }

      const filename=buildSalesTrackingExportZipFilename(query.data.date_from,query.data.date_to);
      if(isPreflight){
        response.setHeader("Cache-Control","private, no-store");
        response.setHeader("X-Content-Type-Options","nosniff");
        response.status(200).json({
          ok:true,
          filename,
          photo_count:metadata.items.length,
          total_bytes:metadata.total_bytes,
          authority_revision:metadata.authority_revision,
          scope:{
            organization_id:org.data,
            branch_id:query.data.branch_id??null,
            date_from:query.data.date_from,
            date_to:query.data.date_to,
          },
          limits:{
            max_days:SALES_TRACKING_PHOTO_EXPORT_MAX_DAYS,
            max_photos:SALES_TRACKING_PHOTO_EXPORT_MAX_PHOTOS,
            max_bytes:SALES_TRACKING_PHOTO_EXPORT_MAX_BYTES,
          },
        });
        return;
      }

      await streamSalesTrackingPhotoZip({
        response,
        signal:requestSignal,
        scope:{
          organization_id:org.data,
          branch_id:query.data.branch_id??null,
          date_from:query.data.date_from,
          date_to:query.data.date_to,
        },
        authorityRevision:metadata.authority_revision,
        items:metadata.items,
        downloadObject:(storagePath,fileSignal,maxObjectBytes)=>persistence.downloadSalesTrackingEvidenceObject!(storagePath,fileSignal,maxObjectBytes),
      });
    }catch(error){
      if(response.headersSent){
        if(!response.writableEnded&&!response.destroyed){
          response.destroy();
        }
        return;
      }
      if(error instanceof SalesTrackingPhotoExportLimitError){
        next(new HttpError(422,"unprocessable_entity",error.message));
        return;
      }
      next(error instanceof HttpError?error:salesTrackingPeriodError(error));
    }finally{
      if(releaseLock){
        releaseLock();
      }
      cleanup();
    }
  });

	  app.patch("/api/v1/management/organizations/:organizationId/sales-tracking/:reportId/review-status",protectedRateLimit,authenticate,async(request,response,next)=>{try{
	    const org=organizationIdSchema.safeParse(request.params.organizationId),report=z.uuid().safeParse(request.params.reportId),body=managerSalesTrackingReviewBodySchema.safeParse(request.body);
	    if(!org.success||!report.success||!body.success||!emptyQuerySchema.safeParse(request.query).success)throw new HttpError(400,"bad_request","The request is invalid.");
	    const auth=requireAuthContext(request),context=await loadActiveUser(request),allowed=await auth.userContext.hasOrganizationManagerAccess(auth.userId,org.data);
	    if(context.must_change_password||!allowed)throw new HttpError(403,"forbidden","Access is denied.");
	    if(!dependencies.checklistPersistence?.setManagedSalesTrackingReviewStatus)throw new HttpError(503,"service_unavailable","The service is unavailable.");
	    const result=z.object({report_id:z.uuid(),review_status:z.literal("needs_review"),review_revision:z.number().int().nonnegative(),reviewed_at:z.string(),reviewed_by_user_id:z.uuid(),reviewed_by:z.string().nullable()}).strict().parse(await dependencies.checklistPersistence.setManagedSalesTrackingReviewStatus({actorUserId:auth.userId,organizationId:org.data,reportId:report.data,expectedReviewRevision:body.data.expected_review_revision,reviewStatus:body.data.review_status}));
	    response.setHeader("Cache-Control","private, no-store");response.status(200).json(result);
	  }catch(error){next(error instanceof HttpError?error:error instanceof ChecklistConflictError?new HttpError(409,"conflict","This review status changed. Refresh and try again."):error instanceof ChecklistAccessError?new HttpError(403,"forbidden","Access is denied."):error instanceof ChecklistNotFoundError?new HttpError(404,"not_found","The report was not found."):error instanceof ChecklistInputError?new HttpError(422,"unprocessable_entity","The review status is invalid."):new HttpError(503,"service_unavailable","The service is unavailable."));}});

	  app.get("/api/v1/management/organizations/:organizationId/sales-tracking/:reportId/attachments",protectedRateLimit,authenticate,async(request,response,next)=>{try{
	    const org=organizationIdSchema.safeParse(request.params.organizationId),report=z.uuid().safeParse(request.params.reportId);
	    if(!org.success||!report.success||!emptyQuerySchema.safeParse(request.query).success)throw new HttpError(400,"bad_request","The request is invalid.");
	    const auth=requireAuthContext(request),context=await loadActiveUser(request),allowed=await auth.userContext.hasOrganizationManagerAccess(auth.userId,org.data);
	    if(context.must_change_password||!allowed)throw new HttpError(403,"forbidden","Access is denied.");
	    if(!dependencies.checklistPersistence?.getManagedSalesTrackingAttachments)throw new HttpError(503,"service_unavailable","The service is unavailable.");
	    const result=z.object({report_id:z.uuid(),attachments:z.array(salesTrackingPhotoResponseSchema).max(3)}).strict().parse(await dependencies.checklistPersistence.getManagedSalesTrackingAttachments({actorUserId:auth.userId,organizationId:org.data,reportId:report.data}));
	    response.setHeader("Cache-Control","private, no-store");response.status(200).json(result);
	  }catch(error){next(error instanceof HttpError?error:checklistError(error));}});

  app.get("/api/v1/management/organizations/:organizationId/sales-tracking/monthly-summary",protectedRateLimit,authenticate,async(request,response,next)=>{try{
    const org=organizationIdSchema.safeParse(request.params.organizationId),q=managerSalesTrackingMonthlyQuerySchema.safeParse(request.query);
    if(!org.success||!q.success)throw new HttpError(400,"bad_request","The request is invalid.");
    const auth=requireAuthContext(request),context=await loadActiveUser(request);
    const allowed=await auth.userContext.hasOrganizationManagerAccess(auth.userId,org.data);
    if(context.must_change_password||!allowed)throw new HttpError(403,"forbidden","Access is denied.");
    if(q.data.branch_id&&!(await auth.userContext.validateActiveBranches(org.data,[q.data.branch_id])))throw new HttpError(403,"forbidden","Access is denied.");
    if(q.data.branch_ids?.length&&!(await auth.userContext.validateActiveBranches(org.data,q.data.branch_ids)))throw new HttpError(403,"forbidden","Access is denied.");
    if(!dependencies.checklistPersistence?.getManagedSalesTrackingMonthlySummary)throw new HttpError(503,"service_unavailable","The service is unavailable.");
    const summary=managementSalesTrackingMonthlySummarySchema.parse(await dependencies.checklistPersistence.getManagedSalesTrackingMonthlySummary({actorUserId:auth.userId,organizationId:org.data,month:q.data.month,branchId:q.data.branch_id??null,...(q.data.branch_ids!==undefined?{branchIds:q.data.branch_ids}:{})}));
    if(summary.scope.organization_id!==org.data||summary.scope.branch_id!==(q.data.branch_id??null)||summary.scope.month!==q.data.month)throw new Error("sales tracking monthly summary scope mismatch");
    response.setHeader("Cache-Control","private, no-store");
    response.status(200).json(summary);
  }catch(error){next(error instanceof HttpError?error:checklistError(error));}});

  app.get("/api/v1/management/organizations/:organizationId/inventory-items",protectedRateLimit,authenticate,async(request,response,next)=>{try{
    const org=organizationIdSchema.safeParse(request.params.organizationId),q=managerInventoryItemsQuerySchema.safeParse(request.query);
    if(!org.success||!q.success)throw new HttpError(400,"bad_request","The request is invalid.");
    const auth=requireAuthContext(request),context=await loadActiveUser(request);
    const allowed=await auth.userContext.hasOrganizationManagerAccess(auth.userId,org.data);
    if(context.must_change_password||!allowed)throw new HttpError(403,"forbidden","Access is denied.");
    if(q.data.branch_id&&!(await auth.userContext.validateActiveBranches(org.data,[q.data.branch_id])))throw new HttpError(403,"forbidden","Access is denied.");
    if(!dependencies.checklistPersistence?.listManagedInventoryItemsReports)throw new HttpError(503,"service_unavailable","The service is unavailable.");
    const reports=managedInventoryItemsSchema.parse(await dependencies.checklistPersistence.listManagedInventoryItemsReports({actorUserId:auth.userId,organizationId:org.data,inventoryMonth:q.data.month??managerInventoryCurrentMonth(),branchId:q.data.branch_id??null}));
    response.setHeader("Cache-Control","private, no-store");
    response.status(200).json(reports);
  }catch(error){next(error instanceof HttpError?error:checklistError(error));}});

  app.get("/api/v1/management/organizations/:organizationId/daily-inventory/branch-overview",protectedRateLimit,authenticate,async(request,response,next)=>{try{
    const org=organizationIdSchema.safeParse(request.params.organizationId),q=managerDailyInventoryBranchOverviewQuerySchema.safeParse(request.query);
    if(!org.success||!q.success)throw new HttpError(400,"bad_request","The request is invalid.");
    const auth=requireAuthContext(request),context=await loadActiveUser(request);
    const allowed=await auth.userContext.hasOrganizationManagerAccess(auth.userId,org.data);
    if(context.must_change_password||!allowed)throw new HttpError(403,"forbidden","Access is denied.");
    if(q.data.branch_id&&!(await auth.userContext.validateActiveBranches(org.data,[q.data.branch_id])))throw new HttpError(403,"forbidden","Access is denied.");
    if(!dependencies.checklistPersistence?.listManagedDailyInventoryBranchOverview)throw new HttpError(503,"service_unavailable","The service is unavailable.");
    const overview=managerDailyInventoryBranchOverviewResponseSchema.parse(await dependencies.checklistPersistence.listManagedDailyInventoryBranchOverview({
      actorUserId:auth.userId,
      organizationId:org.data,
      businessDate:q.data.business_date,
      branchId:q.data.branch_id??null,
      attentionFilter:q.data.attention??null,
    }));
    response.setHeader("Cache-Control","private, no-store");
    response.status(200).json(overview);
  }catch(error){next(error instanceof HttpError?error:dailyInventoryError(error));}});

  app.get("/api/v1/management/organizations/:organizationId/daily-inventory",protectedRateLimit,authenticate,async(request,response,next)=>{try{
    const org=organizationIdSchema.safeParse(request.params.organizationId),q=managerDailyTrackingQuerySchema.safeParse(request.query);
    if(!org.success||!q.success)throw new HttpError(400,"bad_request","The request is invalid.");
    const auth=requireAuthContext(request),context=await loadActiveUser(request);
    const allowed=await auth.userContext.hasOrganizationManagerAccess(auth.userId,org.data);
    if(context.must_change_password||!allowed)throw new HttpError(403,"forbidden","Access is denied.");
    if(q.data.branch_id&&!(await auth.userContext.validateActiveBranches(org.data,[q.data.branch_id])))throw new HttpError(403,"forbidden","Access is denied.");
    if(!dependencies.checklistPersistence?.listManagedDailyInventoryReconciliation)throw new HttpError(503,"service_unavailable","The service is unavailable.");
    const reports=managerDailyInventoryReconciliationResponseSchema.parse(await dependencies.checklistPersistence.listManagedDailyInventoryReconciliation({
      actorUserId:auth.userId,
      organizationId:org.data,
      fromDate:q.data.from_date,
      toDate:q.data.to_date,
      branchId:q.data.branch_id??null,
      inventoryItemId:q.data.inventory_item_id??null,
      page:q.data.page,
      pageSize:q.data.page_size,
    }));
    response.setHeader("Cache-Control","private, no-store");
    response.status(200).json(reports);
  }catch(error){next(error instanceof HttpError?error:dailyInventoryError(error));}});

  app.get("/api/v1/management/organizations/:organizationId/daily-usage",protectedRateLimit,authenticate,async(request,response,next)=>{try{
    const org=organizationIdSchema.safeParse(request.params.organizationId),q=managerDailyTrackingQuerySchema.safeParse(request.query);
    if(!org.success||!q.success)throw new HttpError(400,"bad_request","The request is invalid.");
    const auth=requireAuthContext(request),context=await loadActiveUser(request);
    const allowed=await auth.userContext.hasOrganizationManagerAccess(auth.userId,org.data);
    if(context.must_change_password||!allowed)throw new HttpError(403,"forbidden","Access is denied.");
    if(q.data.branch_id&&!(await auth.userContext.validateActiveBranches(org.data,[q.data.branch_id])))throw new HttpError(403,"forbidden","Access is denied.");
    if(!dependencies.checklistPersistence?.listManagedProductSalesUsage)throw new HttpError(503,"service_unavailable","The service is unavailable.");
    const reports=managerProductSalesUsageResponseSchema.parse(await dependencies.checklistPersistence.listManagedProductSalesUsage({
      actorUserId:auth.userId,
      organizationId:org.data,
      fromDate:q.data.from_date,
      toDate:q.data.to_date,
      branchId:q.data.branch_id??null,
      inventoryItemId:q.data.inventory_item_id??null,
      page:q.data.page,
      pageSize:q.data.page_size,
    }));
    response.setHeader("Cache-Control","private, no-store");
    response.status(200).json(reports);
  }catch(error){next(error instanceof HttpError?error:productSalesError(error));}});

  app.get("/api/v1/management/organizations/:organizationId/daily-waste",protectedRateLimit,authenticate,async(request,response,next)=>{try{
    const org=organizationIdSchema.safeParse(request.params.organizationId),q=managerDailyTrackingQuerySchema.safeParse(request.query);
    if(!org.success||!q.success)throw new HttpError(400,"bad_request","The request is invalid.");
    const auth=requireAuthContext(request),context=await loadActiveUser(request);
    const allowed=await auth.userContext.hasOrganizationManagerAccess(auth.userId,org.data);
    if(context.must_change_password||!allowed)throw new HttpError(403,"forbidden","Access is denied.");
    if(q.data.branch_id&&!(await auth.userContext.validateActiveBranches(org.data,[q.data.branch_id])))throw new HttpError(403,"forbidden","Access is denied.");
    if(!dependencies.checklistPersistence?.listManagedDailyWaste)throw new HttpError(503,"service_unavailable","The service is unavailable.");
    const reports=managerDailyWasteResponseSchema.parse(await dependencies.checklistPersistence.listManagedDailyWaste({
      actorUserId:auth.userId,
      organizationId:org.data,
      fromDate:q.data.from_date,
      toDate:q.data.to_date,
      branchId:q.data.branch_id??null,
      inventoryItemId:q.data.inventory_item_id??null,
      page:q.data.page,
      pageSize:q.data.page_size,
    }));
    response.setHeader("Cache-Control","private, no-store");
    response.status(200).json(reports);
  }catch(error){next(error instanceof HttpError?error:dailyWasteError(error));}});

  app.get("/api/v1/management/organizations/:organizationId/reports",protectedRateLimit,authenticate,async(request,response,next)=>{try{
    const org=organizationIdSchema.safeParse(request.params.organizationId),q=managerReportQuerySchema.safeParse(request.query);if(!org.success||!q.success)throw new HttpError(400,"bad_request","The request is invalid.");const auth=requireAuthContext(request),context=await loadActiveUser(request);const allowed=await auth.userContext.hasOrganizationManagerAccess(auth.userId,org.data);const persistence=dependencies.checklistPersistence;if(context.must_change_password||!allowed||!persistence)throw new HttpError(403,"forbidden","Access is denied.");
    const reportArgs={actor_user_id:auth.userId,target_organization_id:org.data,requested_page:q.data.page,requested_page_size:q.data.page_size,date_from:q.data.date_from??null,date_to:q.data.date_to??null,branch_filter:q.data.branch_id??null,supervisor_filter:q.data.supervisor_user_id??null,status_filter:q.data.status??null,search_term:q.data.search??null};
    let list:SupervisorReportList;
	    if(q.data.checklist_type==="oil_tracking"){
	      if(!persistence.listManagedOilTrackingReports)throw new HttpError(503,"service_unavailable","The service is unavailable.");
	      list=phase4aListSchema.parse(await persistence.listManagedOilTrackingReports(reportArgs));
	    }else if(q.data.checklist_type==="cold_storage"){
	      if(!persistence.listManagedColdStorageReports)throw new HttpError(503,"service_unavailable","The service is unavailable.");
	      list=phase4aListSchema.parse(await persistence.listManagedColdStorageReports(reportArgs));
	    }else if(q.data.checklist_type==="daily_audit"){
	      if(!persistence.listManagedDailyAuditReports)throw new HttpError(503,"service_unavailable","The service is unavailable.");
	      list=phase4aListSchema.parse(await persistence.listManagedDailyAuditReports(reportArgs));
	    }else if(q.data.checklist_type==="financial_closing"){
	      if(!persistence.listManagedFinancialClosingReports)throw new HttpError(503,"service_unavailable","The service is unavailable.");
	      list=phase4aListSchema.parse(await persistence.listManagedFinancialClosingReports(reportArgs));
	    }else if(q.data.checklist_type){
	      list=phase4aListSchema.parse(await persistence.listManagedReports({...reportArgs,type_filter:q.data.checklist_type}));
	    }else{
	      const fetchSize=Math.min(50,q.data.page*q.data.page_size);
	      const mergedArgs={...reportArgs,requested_page:1,requested_page_size:fetchSize};
      const base=await runManagementListSource({requestId:request.id,list:"reports",source:"base",load:async()=>phase4aListSchema.parse(await persistence.listManagedReports({...mergedArgs,type_filter:null}))});
      let oil=emptySupervisorReportList(1,fetchSize),cold=emptySupervisorReportList(1,fetchSize),dailyAudit=emptySupervisorReportList(1,fetchSize),financialClosing=emptySupervisorReportList(1,fetchSize);
      if(persistence.listManagedOilTrackingReports){
        try{oil=await runManagementListSource({requestId:request.id,list:"reports",source:"oil_tracking",load:async()=>phase4aListSchema.parse(await persistence.listManagedOilTrackingReports!(mergedArgs))});}
        catch(error){if(error instanceof ChecklistAccessError)throw error;}
      }
      if(persistence.listManagedColdStorageReports){
        try{cold=await runManagementListSource({requestId:request.id,list:"reports",source:"cold_storage",load:async()=>phase4aListSchema.parse(await persistence.listManagedColdStorageReports!(mergedArgs))});}
        catch(error){if(error instanceof ChecklistAccessError)throw error;}
      }
      if(persistence.listManagedDailyAuditReports){
        try{dailyAudit=await runManagementListSource({requestId:request.id,list:"reports",source:"daily_audit",load:async()=>phase4aListSchema.parse(await persistence.listManagedDailyAuditReports!(mergedArgs))});}
        catch(error){throw error;}
      }
      if(persistence.listManagedFinancialClosingReports){
        try{financialClosing=await runManagementListSource({requestId:request.id,list:"reports",source:"financial_closing",load:async()=>phase4aListSchema.parse(await persistence.listManagedFinancialClosingReports!(mergedArgs))});}
        catch(error){if(error instanceof ChecklistAccessError||error instanceof HttpError)throw error;}
      }
	      list=mergeSupervisorReportLists(q.data.page,q.data.page_size,base,oil,cold,dailyAudit,financialClosing);
	    }
    response.setHeader("Cache-Control","private, no-store");response.json(phase4aListSchema.parse(list));
  }catch(error){next(error instanceof HttpError?error:checklistError(error));}});
  app.get("/api/v1/management/organizations/:organizationId/reports/:submissionId",protectedRateLimit,authenticate,async(request,response,next)=>{try{
    const org=organizationIdSchema.safeParse(request.params.organizationId),id=z.uuid().safeParse(request.params.submissionId);
    if(!org.success||!id.success||!emptyQuerySchema.safeParse(request.query).success)throw new HttpError(400,"bad_request","The request is invalid.");
    const auth=requireAuthContext(request),context=await loadActiveUser(request);
    if(context.must_change_password||!context.managed_organizations.some(x=>x.id===org.data)||!dependencies.checklistPersistence)throw new HttpError(403,"forbidden","Access is denied.");
    let detail:unknown;
    try{
      const baseDetail=phase4aDetailSchema.parse(await dependencies.checklistPersistence.getReport(auth.userId,id.data,true));
      if(baseDetail.checklist_type==="daily_audit"){
        if(!dependencies.checklistPersistence.getManagedDailyAuditReport)throw new HttpError(503,"service_unavailable","The service is unavailable.");
        detail=await dependencies.checklistPersistence.getManagedDailyAuditReport(auth.userId,org.data,id.data);
      }else detail=baseDetail;
    }
    catch(baseError){
      if(!(baseError instanceof ChecklistAccessError))throw baseError;
      try{
        if(!dependencies.checklistPersistence.getManagedOilTrackingReport)throw baseError;
        detail=oilReportDetailWithItems(phase4aDetailSchema.parse(await dependencies.checklistPersistence.getManagedOilTrackingReport(auth.userId,org.data,id.data)));
      }catch(oilError){
        if(!(oilError instanceof ChecklistAccessError))throw oilError;
        try{
	        if(!dependencies.checklistPersistence.getManagedColdStorageReport)throw oilError;
	        const rawColdDetail=phase4aDetailSchema.parse(await dependencies.checklistPersistence.getManagedColdStorageReport(auth.userId,org.data,id.data));
	        const coldPhotos=config.coldStoragePhotoEvidenceEnabled&&dependencies.checklistPersistence.listColdStorageSubmissionPhotos
	          ? await dependencies.checklistPersistence.listColdStorageSubmissionPhotos({actorUserId:auth.userId,submissionId:id.data,organizationId:org.data})
	          : [];
	        detail=coldStorageReportDetailWithItems(rawColdDetail,coldPhotos);
	      }catch(coldError){
	          if(!(coldError instanceof ChecklistAccessError))throw coldError;
	          try{
	            if(!dependencies.checklistPersistence.getManagedDailyAuditReport)throw coldError;
	            detail=await dependencies.checklistPersistence.getManagedDailyAuditReport(auth.userId,org.data,id.data);
	          }catch(dailyAuditError){
	            if(!(dailyAuditError instanceof ChecklistAccessError)||!dependencies.checklistPersistence.getManagedFinancialClosingReport)throw dailyAuditError;
	            detail=await dependencies.checklistPersistence.getManagedFinancialClosingReport(auth.userId,org.data,id.data);
	          }
	        }
	      }
	    }
    response.setHeader("Cache-Control","private, no-store");response.json(phase4aDetailSchema.parse(detail));
  }catch(error){next(error instanceof HttpError?error:checklistError(error));}});
  app.get("/api/v1/management/organizations/:organizationId/reports/:submissionId/cold-storage-photos/:attachmentId/read-url",protectedRateLimit,authenticate,async(request,response,next)=>{try{
    if(!config.coldStoragePhotoEvidenceEnabled)throw new HttpError(503,"service_unavailable","Cold Storage photo evidence is currently disabled.");
    const org=organizationIdSchema.safeParse(request.params.organizationId),submissionId=z.uuid().safeParse(request.params.submissionId),attachmentId=z.uuid().safeParse(request.params.attachmentId);
    if(!org.success||!submissionId.success||!attachmentId.success||!emptyQuerySchema.safeParse(request.query).success)throw new HttpError(400,"bad_request","The request is invalid.");
    const auth=requireAuthContext(request),context=await loadActiveUser(request);
    if(context.must_change_password||!context.managed_organizations.some(x=>x.id===org.data)||!dependencies.checklistPersistence?.createColdStoragePhotoReadUrl)throw new HttpError(403,"forbidden","Access is denied.");
    const result=await dependencies.checklistPersistence.createColdStoragePhotoReadUrl({actorUserId:auth.userId,attachmentId:attachmentId.data,organizationId:org.data});
    response.setHeader("Cache-Control","private, no-store");
    response.setHeader("X-Content-Type-Options","nosniff");
    response.status(200).json(result);
  }catch(error){next(error instanceof HttpError?error:checklistError(error));}});

  app.get("/api/v1/management/organizations/:organizationId/issues",protectedRateLimit,authenticate,async(request,response,next)=>{try{
    const org=organizationIdSchema.safeParse(request.params.organizationId),q=managerIssueQuerySchema.safeParse(request.query);if(!org.success||!q.success)throw new HttpError(400,"bad_request","The request is invalid.");const auth=requireAuthContext(request),context=await loadActiveUser(request);const allowed=await auth.userContext.hasOrganizationManagerAccess(auth.userId,org.data);if(context.must_change_password||!allowed||!dependencies.checklistPersistence)throw new HttpError(403,"forbidden","Access is denied.");
    const issueArgs={actor_user_id:auth.userId,target_organization_id:org.data,requested_page:q.data.page,requested_page_size:q.data.page_size,date_from:q.data.date_from??null,date_to:q.data.date_to??null,branch_filter:q.data.branch_id??null,supervisor_filter:q.data.supervisor_user_id??null,staff_filter:q.data.staff_id??null,status_filter:q.data.status??null,search_term:q.data.search??null};
    let list:ManagementIssueList;
    if(q.data.checklist_type==="oil_tracking"){
      if(!dependencies.checklistPersistence.listManagedOilTrackingIssues)throw new HttpError(503,"service_unavailable","The service is unavailable.");
      list=phase4aIssueListSchema.parse(await dependencies.checklistPersistence.listManagedOilTrackingIssues({...issueArgs,type_filter:"oil_tracking"}));
    }else if(q.data.checklist_type==="cold_storage"){
      if(!dependencies.checklistPersistence.listManagedColdStorageIssues)throw new HttpError(503,"service_unavailable","The service is unavailable.");
      list=phase4aIssueListSchema.parse(await dependencies.checklistPersistence.listManagedColdStorageIssues({...issueArgs,type_filter:"cold_storage"}));
    }else if(q.data.checklist_type==="sales_tracking"){
      if(!dependencies.checklistPersistence.listManagedSalesTrackingIssues)throw new HttpError(503,"service_unavailable","The service is unavailable.");
      list=phase4aIssueListSchema.parse(await dependencies.checklistPersistence.listManagedSalesTrackingIssues({...issueArgs,type_filter:"sales_tracking"}));
	    }else if(q.data.checklist_type){
	      list=phase4aIssueListSchema.parse(await dependencies.checklistPersistence.listManagedIssues({...issueArgs,type_filter:q.data.checklist_type}));
	    }else{
	      const requestedWindow=q.data.page*q.data.page_size;
	      if(requestedWindow>getManagementIssueMergedWindowLimit())throw new HttpError(400,"bad_request","The request is invalid.");
	      if(!dependencies.checklistPersistence.listManagedOilTrackingIssues||
	         !dependencies.checklistPersistence.listManagedColdStorageIssues||
	         !dependencies.checklistPersistence.listManagedSalesTrackingIssues){
	        throw new HttpError(503,"service_unavailable","The service is unavailable.");
	      }
	      const [base,oil,cold,sales]=await Promise.all([
        runManagementListSource({requestId:request.id,list:"issues",source:"base",load:()=>collectManagementIssueSourceWindow(requestedWindow,(page,pageSize)=>
          dependencies.checklistPersistence!.listManagedIssues({...issueArgs,requested_page:page,requested_page_size:pageSize,type_filter:null}))}),
        runManagementListSource({requestId:request.id,list:"issues",source:"oil_tracking",load:()=>collectManagementIssueSourceWindow(requestedWindow,(page,pageSize)=>
          dependencies.checklistPersistence!.listManagedOilTrackingIssues!({...issueArgs,requested_page:page,requested_page_size:pageSize,type_filter:"oil_tracking"}))}),
        runManagementListSource({requestId:request.id,list:"issues",source:"cold_storage",load:()=>collectManagementIssueSourceWindow(requestedWindow,(page,pageSize)=>
          dependencies.checklistPersistence!.listManagedColdStorageIssues!({...issueArgs,requested_page:page,requested_page_size:pageSize,type_filter:"cold_storage"}))}),
        runManagementListSource({requestId:request.id,list:"issues",source:"sales_tracking",load:()=>collectManagementIssueSourceWindow(requestedWindow,(page,pageSize)=>
          dependencies.checklistPersistence!.listManagedSalesTrackingIssues!({...issueArgs,requested_page:page,requested_page_size:pageSize,type_filter:"sales_tracking"}))}),
	      ]);
	      list=mergeManagementIssueLists(q.data.page,q.data.page_size,base,oil,cold,sales);
	    }
    response.setHeader("Cache-Control","private, no-store");response.json(phase4aIssueListSchema.parse(list));
  }catch(error){next(error instanceof HttpError?error:checklistError(error));}});
  app.get("/api/v1/management/organizations/:organizationId/issues/:issueId",protectedRateLimit,authenticate,async(request,response,next)=>{try{
    const org=organizationIdSchema.safeParse(request.params.organizationId),id=uuidLikeSchema.safeParse(request.params.issueId);if(!org.success||!id.success||!emptyQuerySchema.safeParse(request.query).success)throw new HttpError(400,"bad_request","The request is invalid.");const auth=requireAuthContext(request),context=await loadActiveUser(request);const allowed=await auth.userContext.hasOrganizationManagerAccess(auth.userId,org.data);if(context.must_change_password||!allowed||!dependencies.checklistPersistence)throw new HttpError(403,"forbidden","Access is denied.");
    let detail:unknown;
    try{detail=await dependencies.checklistPersistence.getManagedIssue(auth.userId,org.data,id.data);}
    catch(error){
      if(!(error instanceof ChecklistAccessError))throw error;
      try{
        if(!dependencies.checklistPersistence.getManagedOilTrackingIssue)throw error;
        detail=await dependencies.checklistPersistence.getManagedOilTrackingIssue(auth.userId,org.data,id.data);
      }catch(oilError){
        if(!(oilError instanceof ChecklistAccessError))throw oilError;
        try{
          if(!dependencies.checklistPersistence.getManagedColdStorageIssue)throw oilError;
          detail=await dependencies.checklistPersistence.getManagedColdStorageIssue(auth.userId,org.data,id.data);
        }catch(coldError){
          if(!(coldError instanceof ChecklistAccessError)||!dependencies.checklistPersistence.getManagedSalesTrackingIssue)throw coldError;
          detail=await dependencies.checklistPersistence.getManagedSalesTrackingIssue(auth.userId,org.data,id.data);
        }
      }
    }
    response.setHeader("Cache-Control","private, no-store");response.json(phase4aIssueDetailSchema.parse(issueDetailWithSourceMetadata(detail)));
  }catch(error){next(error instanceof HttpError?error:checklistError(error));}});

  app.get("/api/v1/internal-admin/organizations/:organizationId/training/courses/:courseId/versions/:courseVersionId/quiz-lessons/:lessonId/questions", protectedRateLimit, authenticate, async (request, response, next) => {
    try {
      const params = trainingQuestionRouteParamsSchema.safeParse(request.params);
      if (!params.success || !emptyQuerySchema.safeParse(request.query).success) throw new HttpError(400, "bad_request", "The request is invalid.");
      const auth = requireAuthContext(request);
      await requireInternalAdmin(request);
      const method = dependencies.managementAdmin.listTrainingQuestionDraftsForInternalAdmin;
      if (!method) throw new HttpError(503, "service_unavailable", "Question authoring is temporarily unavailable.");
      const questions = await method({ actorUserId: auth.userId, organizationId: params.data.organizationId, courseId: params.data.courseId, courseVersionId: params.data.courseVersionId, lessonId: params.data.lessonId });
      response.setHeader("Cache-Control", "private, no-store");
      response.status(200).json({ questions });
    } catch (error) { next(error instanceof HttpError ? error : trainingQuestionAuthoringError(error)); }
  });
  app.post("/api/v1/internal-admin/organizations/:organizationId/training/courses/:courseId/versions/:courseVersionId/quiz-lessons/:lessonId/questions", protectedRateLimit, authenticate, async (request, response, next) => {
    try {
      const params = trainingQuestionRouteParamsSchema.safeParse(request.params);
      const body = trainingQuestionBodySchema.safeParse(request.body);
      const actionKey = z.uuid().safeParse(request.header("Idempotency-Key"));
      if (!params.success || !body.success || !actionKey.success || !emptyQuerySchema.safeParse(request.query).success) throw new HttpError(400, "bad_request", "The request is invalid.");
      const auth = requireAuthContext(request);
      await requireInternalAdmin(request);
      const method = dependencies.managementAdmin.createTrainingQuestionDraftForInternalAdmin;
      if (!method) throw new HttpError(503, "service_unavailable", "Question authoring is temporarily unavailable.");
      const question = await method({
        actorUserId: auth.userId,
        organizationId: params.data.organizationId,
        courseId: params.data.courseId,
        courseVersionId: params.data.courseVersionId,
        lessonId: params.data.lessonId,
        actionKey: actionKey.data,
        stableKey: body.data.stable_key,
        position: body.data.position,
        promptI18n: body.data.prompt_i18n,
        explanationI18n: body.data.explanation_i18n,
        correctOptionKey: body.data.correct_option_key,
        options: body.data.options,
      });
      response.setHeader("Cache-Control", "private, no-store");
      response.status(201).json({ question });
    } catch (error) { next(error instanceof HttpError ? error : trainingQuestionAuthoringError(error)); }
  });
  app.patch("/api/v1/internal-admin/organizations/:organizationId/training/courses/:courseId/versions/:courseVersionId/quiz-lessons/:lessonId/questions/:questionId", protectedRateLimit, authenticate, async (request, response, next) => {
    try {
      const params = trainingQuestionIdParamsSchema.safeParse(request.params);
      const body = trainingQuestionBodySchema.merge(trainingQuestionRevisionSchema).safeParse(request.body);
      const actionKey = z.uuid().safeParse(request.header("Idempotency-Key"));
      if (!params.success || !body.success || !actionKey.success || !emptyQuerySchema.safeParse(request.query).success) throw new HttpError(400, "bad_request", "The request is invalid.");
      const auth = requireAuthContext(request);
      await requireInternalAdmin(request);
      const method = dependencies.managementAdmin.updateTrainingQuestionDraftForInternalAdmin;
      if (!method) throw new HttpError(503, "service_unavailable", "Question authoring is temporarily unavailable.");
      const question = await method({ actorUserId: auth.userId, organizationId: params.data.organizationId, courseId: params.data.courseId, courseVersionId: params.data.courseVersionId, lessonId: params.data.lessonId, questionId: params.data.questionId, actionKey: actionKey.data, expectedRevision: body.data.expected_revision, stableKey: body.data.stable_key, position: body.data.position, promptI18n: body.data.prompt_i18n, explanationI18n: body.data.explanation_i18n, correctOptionKey: body.data.correct_option_key, options: body.data.options });
      response.setHeader("Cache-Control", "private, no-store");
      response.status(200).json({ question });
    } catch (error) { next(error instanceof HttpError ? error : trainingQuestionAuthoringError(error)); }
  });
  app.delete("/api/v1/internal-admin/organizations/:organizationId/training/courses/:courseId/versions/:courseVersionId/quiz-lessons/:lessonId/questions/:questionId", protectedRateLimit, authenticate, async (request, response, next) => {
    try {
      const params = trainingQuestionIdParamsSchema.safeParse(request.params);
      const body = trainingQuestionRevisionSchema.safeParse(request.body);
      const actionKey = z.uuid().safeParse(request.header("Idempotency-Key"));
      if (!params.success || !body.success || !actionKey.success || !emptyQuerySchema.safeParse(request.query).success) throw new HttpError(400, "bad_request", "The request is invalid.");
      const auth = requireAuthContext(request);
      await requireInternalAdmin(request);
      const method = dependencies.managementAdmin.deleteTrainingQuestionDraftForInternalAdmin;
      if (!method) throw new HttpError(503, "service_unavailable", "Question authoring is temporarily unavailable.");
      const result = await method({ actorUserId: auth.userId, organizationId: params.data.organizationId, courseId: params.data.courseId, courseVersionId: params.data.courseVersionId, lessonId: params.data.lessonId, questionId: params.data.questionId, actionKey: actionKey.data, expectedRevision: body.data.expected_revision });
      response.setHeader("Cache-Control", "private, no-store");
      response.status(200).json(result);
    } catch (error) { next(error instanceof HttpError ? error : trainingQuestionAuthoringError(error)); }
  });
  app.put("/api/v1/internal-admin/organizations/:organizationId/training/courses/:courseId/versions/:courseVersionId/quiz-lessons/:lessonId/questions/:questionId/options", protectedRateLimit, authenticate, async (request, response, next) => {
    try {
      const params = trainingQuestionIdParamsSchema.safeParse(request.params);
      const body = z.object({ expected_revision: z.number().int().nonnegative(), correct_option_key: z.string(), options: z.array(trainingQuestionOptionBodySchema).min(2).max(20) }).strict().safeParse(request.body);
      const actionKey = z.uuid().safeParse(request.header("Idempotency-Key"));
      if (!params.success || !body.success || !actionKey.success || !emptyQuerySchema.safeParse(request.query).success) throw new HttpError(400, "bad_request", "The request is invalid.");
      const auth = requireAuthContext(request);
      await requireInternalAdmin(request);
      const method = dependencies.managementAdmin.replaceTrainingQuestionOptionsForInternalAdmin;
      if (!method) throw new HttpError(503, "service_unavailable", "Question authoring is temporarily unavailable.");
      const question = await method({ actorUserId: auth.userId, organizationId: params.data.organizationId, courseId: params.data.courseId, courseVersionId: params.data.courseVersionId, lessonId: params.data.lessonId, questionId: params.data.questionId, actionKey: actionKey.data, expectedRevision: body.data.expected_revision, correctOptionKey: body.data.correct_option_key, options: body.data.options });
      response.setHeader("Cache-Control", "private, no-store");
      response.status(200).json({ question });
    } catch (error) { next(error instanceof HttpError ? error : trainingQuestionAuthoringError(error)); }
  });

  const cashDepositGate=(_request:Request,_response:Response,next:NextFunction)=>{
    if(!config.cashDepositEnabled||!dependencies.cashDepositService)return next(new HttpError(503,"service_unavailable","Cash deposits are temporarily unavailable."));
    next();
  };
  const cashDepositSupervisor=async(request:Request,branchId:string)=>{
    const context=await loadActiveUser(request);
    if(context.must_change_password||context.managed_organizations.length>0||
      !context.branches.some(branch=>branch.id===branchId&&branch.role==="branch_manager"))
      throw new HttpError(403,"forbidden","Access is denied.");
    return requireAuthContext(request);
  };
  const cashDepositManager=async(request:Request,organizationId:string)=>{
    const auth=requireAuthContext(request),context=await loadActiveUser(request);
    if(context.must_change_password||!(await auth.userContext.hasOrganizationManagerAccess(auth.userId,organizationId)))
      throw new HttpError(403,"forbidden","Access is denied.");
    return auth;
  };
  app.get("/api/v1/supervisor/branches/:branchId/cash-deposits/preview",protectedRateLimit,authenticate,cashDepositGate,async(request,response,next)=>{try{
    const branch=z.uuid().safeParse(request.params.branchId),query=cashDepositRangeQuerySchema.safeParse(request.query);
    if(!branch.success||!query.success||!validCashDepositRange(query.data.from_date,query.data.to_date))throw new HttpError(400,"bad_request","The request is invalid.");
    const auth=await cashDepositSupervisor(request,branch.data);
    const result=await dependencies.cashDepositService!.preview({actorUserId:auth.userId,branchId:branch.data,from:query.data.from_date,to:query.data.to_date});
    response.setHeader("Cache-Control","private, no-store");response.status(200).json(result);
  }catch(error){next(error instanceof HttpError?error:cashDepositHttpError(error));}});
  app.post("/api/v1/supervisor/branches/:branchId/cash-deposits",protectedRateLimit,authenticate,cashDepositGate,cashDepositPhotoRawBody,async(request,response,next)=>{try{
    const branch=z.uuid().safeParse(request.params.branchId);
    const headers=cashDepositSubmissionHeadersSchema.safeParse({from:request.header("x-sales-date-from"),to:request.header("x-sales-date-to"),actualDate:request.header("x-actual-deposit-date"),previewToken:request.header("x-preview-token"),idempotencyKey:request.header("Idempotency-Key"),mime:String(request.header("content-type")??"").split(";")[0]?.trim().toLowerCase(),filename:decodeUploadFilename(request.header("x-upload-filename"))});
    if(!branch.success||!headers.success||!validCashDepositRange(headers.data.from,headers.data.to)||!Buffer.isBuffer(request.body)||!emptyQuerySchema.safeParse(request.query).success)throw new HttpError(400,"bad_request","The request is invalid.");
    if(request.body.length===0||request.body.length>MAX_CASH_DEPOSIT_PHOTO_BYTES)throw new HttpError(413,"payload_too_large","Image must be 5 MB or smaller.");
    const auth=await cashDepositSupervisor(request,branch.data);
    const result=await dependencies.cashDepositService!.submit({actorUserId:auth.userId,branchId:branch.data,from:headers.data.from,to:headers.data.to,actualDepositDate:headers.data.actualDate,previewToken:headers.data.previewToken,idempotencyKey:headers.data.idempotencyKey,bytes:request.body,declaredMime:headers.data.mime,originalFilename:headers.data.filename});
    if(!result.idempotent_replay&&config.branchGoogleWorkspaceEnabled&&dependencies.googleWorkspaceService){
      void dependencies.googleWorkspaceService.syncCashDepositBatchAuto({branchId:branch.data,batchId:result.batch_id}).catch((syncErr:unknown)=>{
        console.warn("GOOGLE_DRIVE_AUTO_SYNC_ERROR",{event:"cash_deposit",branchId:branch.data,message:syncErr instanceof Error?syncErr.message:"unknown"});
      });
    }
    response.setHeader("Cache-Control","private, no-store");response.status(result.idempotent_replay?200:201).json(result);
  }catch(error){next(error instanceof HttpError?error:cashDepositHttpError(error));}});
  app.get("/api/v1/supervisor/branches/:branchId/cash-deposits",protectedRateLimit,authenticate,cashDepositGate,async(request,response,next)=>{try{
    const branch=z.uuid().safeParse(request.params.branchId),query=cashDepositHistoryQuerySchema.safeParse(request.query);
    if(!branch.success||!query.success)throw new HttpError(400,"bad_request","The request is invalid.");
    const auth=await cashDepositSupervisor(request,branch.data);
    const result=await dependencies.cashDepositService!.supervisorHistory({actorUserId:auth.userId,branchId:branch.data,from:query.data.from_date,to:query.data.to_date,limit:query.data.limit,offset:query.data.offset});
    response.setHeader("Cache-Control","private, no-store");response.status(200).json(result);
  }catch(error){next(error instanceof HttpError?error:cashDepositHttpError(error));}});
  app.get("/api/v1/supervisor/branches/:branchId/cash-deposits/monthly-summary",protectedRateLimit,authenticate,cashDepositGate,async(request,response,next)=>{try{
    const branch=z.uuid().safeParse(request.params.branchId),query=z.object({month:dateOnlySchema}).strict().safeParse(request.query);
    if(!branch.success||!query.success)throw new HttpError(400,"bad_request","The request is invalid.");
    const auth=await cashDepositSupervisor(request,branch.data);
    const result=await dependencies.cashDepositService!.supervisorMonthly({actorUserId:auth.userId,branchId:branch.data,month:query.data.month});
    response.setHeader("Cache-Control","private, no-store");response.status(200).json(result);
  }catch(error){next(error instanceof HttpError?error:cashDepositHttpError(error));}});
  app.get("/api/v1/management/organizations/:organizationId/cash-deposits",protectedRateLimit,authenticate,cashDepositGate,async(request,response,next)=>{try{
    const org=z.uuid().safeParse(request.params.organizationId),query=cashDepositManagerHistoryQuerySchema.safeParse(request.query);
    if(!org.success||!query.success)throw new HttpError(400,"bad_request","The request is invalid.");
    const auth=await cashDepositManager(request,org.data);
    const result=await dependencies.cashDepositService!.managerHistory({actorUserId:auth.userId,organizationId:org.data,branchId:query.data.branch_id??null,from:query.data.from_date,to:query.data.to_date,limit:query.data.limit,offset:query.data.offset});
    response.setHeader("Cache-Control","private, no-store");response.status(200).json(result);
  }catch(error){next(error instanceof HttpError?error:cashDepositHttpError(error));}});
  app.get("/api/v1/management/organizations/:organizationId/cash-deposits/monthly-summary",protectedRateLimit,authenticate,cashDepositGate,async(request,response,next)=>{try{
    const org=z.uuid().safeParse(request.params.organizationId),query=cashDepositMonthQuerySchema.safeParse(request.query);
    if(!org.success||!query.success)throw new HttpError(400,"bad_request","The request is invalid.");
    const auth=await cashDepositManager(request,org.data);
    const result=await dependencies.cashDepositService!.managerMonthly({actorUserId:auth.userId,organizationId:org.data,branchId:query.data.branch_id??null,month:query.data.month});
    response.setHeader("Cache-Control","private, no-store");response.status(200).json(result);
  }catch(error){next(error instanceof HttpError?error:cashDepositHttpError(error));}});
  app.get("/api/v1/management/organizations/:organizationId/cash-deposits/date-range-report",protectedRateLimit,authenticate,cashDepositGate,async(request,response,next)=>{try{
    const org=z.uuid().safeParse(request.params.organizationId),query=cashDepositManagerDateRangeQuerySchema.safeParse(request.query);
    if(!org.success||!query.success)throw new HttpError(400,"bad_request","The request is invalid.");
    const auth=await cashDepositManager(request,org.data);
    const result=await dependencies.cashDepositService!.managerDateRangeReport({
      actorUserId:auth.userId,
      organizationId:org.data,
      branchId:query.data.branch_id??null,
      from:query.data.from_date,
      to:query.data.to_date,
      status:query.data.status,
      limit:query.data.limit,
      offset:query.data.offset,
    });
    response.setHeader("Cache-Control","private, no-store");response.status(200).json(result);
  }catch(error){next(error instanceof HttpError?error:cashDepositHttpError(error));}});
  const signedCashDepositEvidence=async(request:Request,response:Response,next:NextFunction,scope:"supervisor"|"manager")=>{try{
    const batch=z.uuid().safeParse(request.params.batchId);
    if(!batch.success||!emptyQuerySchema.safeParse(request.query).success)throw new HttpError(400,"bad_request","The request is invalid.");
    const scopeId=z.uuid().safeParse(scope==="supervisor"?request.params.branchId:request.params.organizationId);
    if(!scopeId.success)throw new HttpError(400,"bad_request","The request is invalid.");
    const auth=scope==="supervisor"
      ?await cashDepositSupervisor(request,scopeId.data)
      :await cashDepositManager(request,scopeId.data);
    const result=await dependencies.cashDepositService!.signedEvidence(auth.userId,batch.data,scope==="supervisor"?{branchId:scopeId.data}:{organizationId:scopeId.data});
    response.setHeader("Cache-Control","private, no-store");response.status(200).json(result);
  }catch(error){next(error instanceof HttpError?error:cashDepositHttpError(error));}};
  app.get("/api/v1/supervisor/branches/:branchId/cash-deposits/:batchId/evidence",protectedRateLimit,authenticate,cashDepositGate,(request,response,next)=>{void signedCashDepositEvidence(request,response,next,"supervisor");});
  app.get("/api/v1/management/organizations/:organizationId/cash-deposits/:batchId/evidence",protectedRateLimit,authenticate,cashDepositGate,(request,response,next)=>{void signedCashDepositEvidence(request,response,next,"manager");});

  const branchGoogleGate=(_request:Request,_response:Response,next:NextFunction)=>{
    if(!config.branchGoogleWorkspaceEnabled||!dependencies.branchGoogleMailService)return next(new HttpError(503,"service_unavailable","Branch Gmail is temporarily unavailable."));
    next();
  };
  const branchGoogleHttpError=(error:unknown)=>{
    if(error instanceof BranchGoogleMailError){
      const code=error.status===400?"bad_request":error.status===404?"not_found":error.status===409?"conflict":"service_unavailable";
      return new HttpError(error.status,code,error.message);
    }
    return new HttpError(503,"service_unavailable","Branch Gmail is temporarily unavailable.");
  };
  const branchMailListQuerySchema=z.object({
    folder:z.enum(["INBOX","SENT"]).default("INBOX"),
    q:z.string().trim().max(200).optional(),
    page_token:z.string().trim().max(256).optional(),
  }).strict();
  const mailAttachmentInputSchema=z.object({
    filename:z.string().trim().min(1).max(200),
    mime_type:z.string().trim().min(1).max(120),
    content_base64:z.string().min(1).max(14_000_000),
  }).strict();
  const branchMailSendBodySchema=z.object({
    to:z.string().trim().min(3).max(500),
    cc:z.string().trim().max(500).optional(),
    subject:z.string().trim().min(1).max(200),
    body:z.string().min(1).max(20_000),
    thread_id:z.string().trim().max(128).optional(),
    in_reply_to:z.string().trim().max(256).optional(),
    attachments:z.array(mailAttachmentInputSchema).max(5).optional(),
  }).strict();
  const mailAttachmentIdSchema=z.string().regex(/^[A-Za-z0-9_-]{4,512}$/);
  const sendMailAttachmentResponse=(response:express.Response,data:Buffer,rawMime?:unknown,rawFilename?:unknown,forceDownload?:boolean)=>{
    const mime=typeof rawMime==="string"?rawMime.trim().toLowerCase():"";
    const safeInline=/^image\/(jpeg|jpg|png|gif|webp)$/.test(mime)||mime==="application/pdf";
    const contentType=safeInline?mime:"application/octet-stream";
    const filename=(typeof rawFilename==="string"?rawFilename:"attachment").replace(/[\r\n"\\\/]+/g,"_").trim()||"attachment";
    const disposition=!forceDownload&&safeInline?`inline; filename="${filename}"`:`attachment; filename="${filename}"`;
    response.setHeader("Cache-Control","private, no-store");
    response.setHeader("X-Content-Type-Options","nosniff");
    response.setHeader("Content-Type",contentType);
    response.setHeader("Content-Disposition",disposition);
    response.status(200).send(data);
  };
  const assertAttachmentSizeBudget=(attachments?:Array<{content_base64:string}>)=>{
    if(!attachments||attachments.length===0)return;
    let totalBytes=0;
    for(const item of attachments){totalBytes+=Math.floor((item.content_base64.length*3)/4);}
    if(totalBytes>10*1024*1024)throw new HttpError(400,"bad_request","Total attachment size exceeds 10 MB.");
  };

  app.get("/api/v1/google/oauth/callback",branchGoogleGate,async(request,response,next)=>{try{
    const code=typeof request.query.code==="string"?request.query.code:undefined;
    const state=typeof request.query.state==="string"?request.query.state:undefined;
    const errorParam=typeof request.query.error==="string"?request.query.error:undefined;
    const result=dependencies.googleWorkspaceService
      ?await dependencies.googleWorkspaceService.handleOAuthCallback({code,state,error:errorParam})
      :await dependencies.branchGoogleMailService!.handleOAuthCallback({code,state,error:errorParam});
    response.setHeader("Cache-Control","private, no-store");
    response.redirect(302,result.redirectUrl);
  }catch(error){next(error instanceof HttpError?error:branchGoogleHttpError(error));}});

  const connectUrlBodySchema=z.object({return_section:z.enum(["mail","google_drive"]).default("mail")}).strict();
  const driveFilesQuerySchema=z.object({
    mode:z.enum(["my_drive","shared"]).default("my_drive"),
    folder_id:z.string().regex(/^[A-Za-z0-9_-]{4,128}$/).optional(),
    q:z.string().trim().max(150).optional(),
  }).strict();
  const driveCreateFolderBodySchema=z.object({
    name:z.string().trim().min(1).max(120),
    parent_id:z.string().regex(/^[A-Za-z0-9_-]{4,128}$/).optional(),
  }).strict();
  const driveLinkSheetBodySchema=z.object({
    branch_id:z.uuid().optional(),
    sheet_id:z.string().regex(/^[A-Za-z0-9_-]{10,128}$/),
    sheet_name:z.string().trim().min(1).max(255),
    folder_id:z.string().regex(/^[A-Za-z0-9_-]{10,128}$/).nullable().optional(),
  }).strict();
  const driveSyncBodySchema=z.object({
    branch_id:z.uuid().optional(),
    from_date:dateOnlySchema,
    to_date:dateOnlySchema,
  }).strict();
  const googleWorkspaceGate=(_request:Request,_response:Response,next:NextFunction)=>{
    if(!config.branchGoogleWorkspaceEnabled||!dependencies.googleWorkspaceService)return next(new HttpError(503,"service_unavailable","Google Workspace is temporarily unavailable."));
    next();
  };

  app.post("/api/v1/supervisor/branches/:branchId/google/connect-url",protectedRateLimit,authenticate,branchGoogleGate,async(request,response,next)=>{try{
    const branch=z.uuid().safeParse(request.params.branchId);
    const parsedBody=connectUrlBodySchema.safeParse(request.body&&typeof request.body==="object"?request.body:{});
    if(!branch.success||!parsedBody.success)throw new HttpError(400,"bad_request","The request is invalid.");
    const auth=await cashDepositSupervisor(request,branch.data);
    const result=dependencies.googleWorkspaceService
      ?await dependencies.googleWorkspaceService.createConnectUrl({scope:{kind:"branch",branchId:branch.data},actorUserId:auth.userId,returnSection:parsedBody.data.return_section})
      :await dependencies.branchGoogleMailService!.createConnectUrl({branchId:branch.data,actorUserId:auth.userId});
    response.setHeader("Cache-Control","private, no-store");response.status(200).json(result);
  }catch(error){next(error instanceof HttpError?error:branchGoogleHttpError(error));}});

  // Supervisor Google Drive Browser & Cash Control Sheet Link
  app.get("/api/v1/supervisor/branches/:branchId/drive/files",protectedRateLimit,authenticate,googleWorkspaceGate,async(request,response,next)=>{try{
    const branch=z.uuid().safeParse(request.params.branchId),query=driveFilesQuerySchema.safeParse(request.query);
    if(!branch.success||!query.success)throw new HttpError(400,"bad_request","The request is invalid.");
    await cashDepositSupervisor(request,branch.data);
    const result=await dependencies.googleWorkspaceService!.listDriveFiles({scope:{kind:"branch",branchId:branch.data},mode:query.data.mode,folderId:query.data.folder_id??null,q:query.data.q});
    response.setHeader("Cache-Control","private, no-store");response.status(200).json(result);
  }catch(error){next(error instanceof HttpError?error:branchGoogleHttpError(error));}});
  const driveResolveLinkBodySchema=z.object({url:z.string().trim().min(10).max(1000)}).strict();
  app.post("/api/v1/supervisor/branches/:branchId/drive/resolve-link",protectedRateLimit,authenticate,googleWorkspaceGate,async(request,response,next)=>{try{
    const branch=z.uuid().safeParse(request.params.branchId),body=driveResolveLinkBodySchema.safeParse(request.body);
    if(!branch.success||!body.success)throw new HttpError(400,"bad_request","The request is invalid.");
    await cashDepositSupervisor(request,branch.data);
    const result=await dependencies.googleWorkspaceService!.resolveDriveLink({scope:{kind:"branch",branchId:branch.data},urlOrId:body.data.url});
    response.setHeader("Cache-Control","private, no-store");response.status(200).json(result);
  }catch(error){next(error instanceof HttpError?error:branchGoogleHttpError(error));}});
  app.post("/api/v1/supervisor/branches/:branchId/drive/folders",protectedRateLimit,authenticate,googleWorkspaceGate,async(request,response,next)=>{try{
    const branch=z.uuid().safeParse(request.params.branchId),body=driveCreateFolderBodySchema.safeParse(request.body);
    if(!branch.success||!body.success)throw new HttpError(400,"bad_request","The request is invalid.");
    await cashDepositSupervisor(request,branch.data);
    const result=await dependencies.googleWorkspaceService!.createDriveFolder({scope:{kind:"branch",branchId:branch.data},parentId:body.data.parent_id??null,name:body.data.name});
    response.setHeader("Cache-Control","private, no-store");response.status(201).json(result);
  }catch(error){next(error instanceof HttpError?error:branchGoogleHttpError(error));}});
  app.get("/api/v1/supervisor/branches/:branchId/drive/cash-control-links",protectedRateLimit,authenticate,googleWorkspaceGate,async(request,response,next)=>{try{
    const branch=z.uuid().safeParse(request.params.branchId);
    if(!branch.success)throw new HttpError(400,"bad_request","The request is invalid.");
    await cashDepositSupervisor(request,branch.data);
    const result=await dependencies.googleWorkspaceService!.listCashControlLinks({branchId:branch.data});
    response.setHeader("Cache-Control","private, no-store");response.status(200).json(result);
  }catch(error){next(error instanceof HttpError?error:branchGoogleHttpError(error));}});
  app.post("/api/v1/supervisor/branches/:branchId/drive/link-cash-control",protectedRateLimit,authenticate,googleWorkspaceGate,async(request,response,next)=>{try{
    const branch=z.uuid().safeParse(request.params.branchId),body=driveLinkSheetBodySchema.safeParse(request.body);
    if(!branch.success||!body.success)throw new HttpError(400,"bad_request","The request is invalid.");
    const auth=await cashDepositSupervisor(request,branch.data);
    const result=await dependencies.googleWorkspaceService!.linkCashControlSheet({actorUserId:auth.userId,branchId:branch.data,sheetId:body.data.sheet_id,sheetName:body.data.sheet_name,folderId:body.data.folder_id??null,credentialScope:"branch"});
    response.setHeader("Cache-Control","private, no-store");response.status(200).json(result);
  }catch(error){next(error instanceof HttpError?error:branchGoogleHttpError(error));}});
  app.delete("/api/v1/supervisor/branches/:branchId/drive/link-cash-control",protectedRateLimit,authenticate,googleWorkspaceGate,async(request,response,next)=>{try{
    const branch=z.uuid().safeParse(request.params.branchId);
    if(!branch.success)throw new HttpError(400,"bad_request","The request is invalid.");
    await cashDepositSupervisor(request,branch.data);
    const result=await dependencies.googleWorkspaceService!.unlinkCashControlSheet({branchId:branch.data});
    response.setHeader("Cache-Control","private, no-store");response.status(200).json(result);
  }catch(error){next(error instanceof HttpError?error:branchGoogleHttpError(error));}});
  app.post("/api/v1/supervisor/branches/:branchId/drive/sync-cash-control",protectedRateLimit,authenticate,googleWorkspaceGate,async(request,response,next)=>{try{
    const branch=z.uuid().safeParse(request.params.branchId),body=driveSyncBodySchema.safeParse(request.body);
    if(!branch.success||!body.success||!validCashDepositRange(body.data.from_date,body.data.to_date))throw new HttpError(400,"bad_request","The request is invalid.");
    await cashDepositSupervisor(request,branch.data);
    const result=await dependencies.googleWorkspaceService!.syncBranchDateRange({branchId:branch.data,fromDate:body.data.from_date,toDate:body.data.to_date,overrideScope:{kind:"branch",branchId:branch.data}});
    response.setHeader("Cache-Control","private, no-store");response.status(200).json(result);
  }catch(error){next(error instanceof HttpError?error:branchGoogleHttpError(error));}});

  // Organization Manager Google Workspace (OAuth + Mail + Drive + Cash Control Sheet Link)
  app.post("/api/v1/management/organizations/:organizationId/google/connect-url",protectedRateLimit,authenticate,googleWorkspaceGate,async(request,response,next)=>{try{
    const org=z.uuid().safeParse(request.params.organizationId),body=connectUrlBodySchema.safeParse(request.body&&typeof request.body==="object"?request.body:{});
    if(!org.success||!body.success)throw new HttpError(400,"bad_request","The request is invalid.");
    const auth=await cashDepositManager(request,org.data);
    const result=await dependencies.googleWorkspaceService!.createConnectUrl({scope:{kind:"manager",userId:auth.userId,organizationId:org.data},actorUserId:auth.userId,returnSection:body.data.return_section});
    response.setHeader("Cache-Control","private, no-store");response.status(200).json(result);
  }catch(error){next(error instanceof HttpError?error:branchGoogleHttpError(error));}});
  app.get("/api/v1/management/organizations/:organizationId/google/status",protectedRateLimit,authenticate,googleWorkspaceGate,async(request,response,next)=>{try{
    const org=z.uuid().safeParse(request.params.organizationId);
    if(!org.success)throw new HttpError(400,"bad_request","The request is invalid.");
    const auth=await cashDepositManager(request,org.data);
    const result=await dependencies.googleWorkspaceService!.getStatus({kind:"manager",userId:auth.userId,organizationId:org.data});
    response.setHeader("Cache-Control","private, no-store");response.status(200).json(result);
  }catch(error){next(error instanceof HttpError?error:branchGoogleHttpError(error));}});
  app.delete("/api/v1/management/organizations/:organizationId/google/disconnect",protectedRateLimit,authenticate,googleWorkspaceGate,async(request,response,next)=>{try{
    const org=z.uuid().safeParse(request.params.organizationId);
    if(!org.success)throw new HttpError(400,"bad_request","The request is invalid.");
    const auth=await cashDepositManager(request,org.data);
    const result=await dependencies.googleWorkspaceService!.disconnect({kind:"manager",userId:auth.userId,organizationId:org.data});
    response.setHeader("Cache-Control","private, no-store");response.status(200).json(result);
  }catch(error){next(error instanceof HttpError?error:branchGoogleHttpError(error));}});
  app.get("/api/v1/management/organizations/:organizationId/mail/messages",protectedRateLimit,authenticate,googleWorkspaceGate,async(request,response,next)=>{try{
    const org=z.uuid().safeParse(request.params.organizationId),query=branchMailListQuerySchema.safeParse(request.query);
    if(!org.success||!query.success)throw new HttpError(400,"bad_request","The request is invalid.");
    const auth=await cashDepositManager(request,org.data);
    const result=await dependencies.googleWorkspaceService!.listMessages({scope:{kind:"manager",userId:auth.userId,organizationId:org.data},folder:query.data.folder,q:query.data.q,pageToken:query.data.page_token});
    response.setHeader("Cache-Control","private, no-store");response.status(200).json(result);
  }catch(error){next(error instanceof HttpError?error:branchGoogleHttpError(error));}});
  app.get("/api/v1/management/organizations/:organizationId/mail/messages/:messageId",protectedRateLimit,authenticate,googleWorkspaceGate,async(request,response,next)=>{try{
    const org=z.uuid().safeParse(request.params.organizationId),messageId=z.string().regex(/^[A-Za-z0-9_-]{4,128}$/).safeParse(request.params.messageId);
    if(!org.success||!messageId.success)throw new HttpError(400,"bad_request","The request is invalid.");
    const auth=await cashDepositManager(request,org.data);
    const result=await dependencies.googleWorkspaceService!.getMessage({scope:{kind:"manager",userId:auth.userId,organizationId:org.data},messageId:messageId.data});
    response.setHeader("Cache-Control","private, no-store");response.status(200).json(result);
  }catch(error){next(error instanceof HttpError?error:branchGoogleHttpError(error));}});
  app.get("/api/v1/management/organizations/:organizationId/mail/messages/:messageId/attachments/:attachmentId",protectedRateLimit,authenticate,googleWorkspaceGate,async(request,response,next)=>{try{
    const org=z.uuid().safeParse(request.params.organizationId),messageId=z.string().regex(/^[A-Za-z0-9_-]{4,128}$/).safeParse(request.params.messageId),attachmentId=mailAttachmentIdSchema.safeParse(request.params.attachmentId);
    if(!org.success||!messageId.success||!attachmentId.success)throw new HttpError(400,"bad_request","The request is invalid.");
    const auth=await cashDepositManager(request,org.data);
    const result=await dependencies.googleWorkspaceService!.getAttachment({scope:{kind:"manager",userId:auth.userId,organizationId:org.data},messageId:messageId.data,attachmentId:attachmentId.data});
    sendMailAttachmentResponse(response,result.data,request.query.mime_type,request.query.filename,request.query.download==="1");
  }catch(error){next(error instanceof HttpError?error:branchGoogleHttpError(error));}});
  app.post("/api/v1/management/organizations/:organizationId/mail/send",protectedRateLimit,authenticate,googleWorkspaceGate,async(request,response,next)=>{try{
    const org=z.uuid().safeParse(request.params.organizationId),body=branchMailSendBodySchema.safeParse(request.body);
    if(!org.success||!body.success)throw new HttpError(400,"bad_request","The request is invalid.");
    assertAttachmentSizeBudget(body.data.attachments);
    const auth=await cashDepositManager(request,org.data);
    const result=await dependencies.googleWorkspaceService!.sendMessage({scope:{kind:"manager",userId:auth.userId,organizationId:org.data},to:body.data.to,cc:body.data.cc,subject:body.data.subject,body:body.data.body,threadId:body.data.thread_id,inReplyTo:body.data.in_reply_to,attachments:body.data.attachments});
    response.setHeader("Cache-Control","private, no-store");response.status(201).json(result);
  }catch(error){next(error instanceof HttpError?error:branchGoogleHttpError(error));}});
  app.get("/api/v1/management/organizations/:organizationId/drive/files",protectedRateLimit,authenticate,googleWorkspaceGate,async(request,response,next)=>{try{
    const org=z.uuid().safeParse(request.params.organizationId),query=driveFilesQuerySchema.safeParse(request.query);
    if(!org.success||!query.success)throw new HttpError(400,"bad_request","The request is invalid.");
    const auth=await cashDepositManager(request,org.data);
    const result=await dependencies.googleWorkspaceService!.listDriveFiles({scope:{kind:"manager",userId:auth.userId,organizationId:org.data},mode:query.data.mode,folderId:query.data.folder_id??null,q:query.data.q});
    response.setHeader("Cache-Control","private, no-store");response.status(200).json(result);
  }catch(error){next(error instanceof HttpError?error:branchGoogleHttpError(error));}});
  app.post("/api/v1/management/organizations/:organizationId/drive/resolve-link",protectedRateLimit,authenticate,googleWorkspaceGate,async(request,response,next)=>{try{
    const org=z.uuid().safeParse(request.params.organizationId),body=driveResolveLinkBodySchema.safeParse(request.body);
    if(!org.success||!body.success)throw new HttpError(400,"bad_request","The request is invalid.");
    const auth=await cashDepositManager(request,org.data);
    const result=await dependencies.googleWorkspaceService!.resolveDriveLink({scope:{kind:"manager",userId:auth.userId,organizationId:org.data},urlOrId:body.data.url});
    response.setHeader("Cache-Control","private, no-store");response.status(200).json(result);
  }catch(error){next(error instanceof HttpError?error:branchGoogleHttpError(error));}});
  app.post("/api/v1/management/organizations/:organizationId/drive/folders",protectedRateLimit,authenticate,googleWorkspaceGate,async(request,response,next)=>{try{
    const org=z.uuid().safeParse(request.params.organizationId),body=driveCreateFolderBodySchema.safeParse(request.body);
    if(!org.success||!body.success)throw new HttpError(400,"bad_request","The request is invalid.");
    const auth=await cashDepositManager(request,org.data);
    const result=await dependencies.googleWorkspaceService!.createDriveFolder({scope:{kind:"manager",userId:auth.userId,organizationId:org.data},parentId:body.data.parent_id??null,name:body.data.name});
    response.setHeader("Cache-Control","private, no-store");response.status(201).json(result);
  }catch(error){next(error instanceof HttpError?error:branchGoogleHttpError(error));}});
  app.get("/api/v1/management/organizations/:organizationId/drive/cash-control-links",protectedRateLimit,authenticate,googleWorkspaceGate,async(request,response,next)=>{try{
    const org=z.uuid().safeParse(request.params.organizationId);
    if(!org.success)throw new HttpError(400,"bad_request","The request is invalid.");
    await cashDepositManager(request,org.data);
    const result=await dependencies.googleWorkspaceService!.listCashControlLinks({organizationId:org.data});
    response.setHeader("Cache-Control","private, no-store");response.status(200).json(result);
  }catch(error){next(error instanceof HttpError?error:branchGoogleHttpError(error));}});
  app.post("/api/v1/management/organizations/:organizationId/drive/link-cash-control",protectedRateLimit,authenticate,googleWorkspaceGate,async(request,response,next)=>{try{
    const org=z.uuid().safeParse(request.params.organizationId),body=driveLinkSheetBodySchema.safeParse(request.body);
    if(!org.success||!body.success||!body.data.branch_id)throw new HttpError(400,"bad_request","The request is invalid.");
    const auth=await cashDepositManager(request,org.data);
    const result=await dependencies.googleWorkspaceService!.linkCashControlSheet({actorUserId:auth.userId,organizationId:org.data,branchId:body.data.branch_id,sheetId:body.data.sheet_id,sheetName:body.data.sheet_name,folderId:body.data.folder_id??null,credentialScope:"manager"});
    response.setHeader("Cache-Control","private, no-store");response.status(200).json(result);
  }catch(error){next(error instanceof HttpError?error:branchGoogleHttpError(error));}});
  app.delete("/api/v1/management/organizations/:organizationId/drive/link-cash-control/:branchId",protectedRateLimit,authenticate,googleWorkspaceGate,async(request,response,next)=>{try{
    const org=z.uuid().safeParse(request.params.organizationId),branch=z.uuid().safeParse(request.params.branchId);
    if(!org.success||!branch.success)throw new HttpError(400,"bad_request","The request is invalid.");
    await cashDepositManager(request,org.data);
    const result=await dependencies.googleWorkspaceService!.unlinkCashControlSheet({organizationId:org.data,branchId:branch.data});
    response.setHeader("Cache-Control","private, no-store");response.status(200).json(result);
  }catch(error){next(error instanceof HttpError?error:branchGoogleHttpError(error));}});
  app.post("/api/v1/management/organizations/:organizationId/drive/sync-cash-control",protectedRateLimit,authenticate,googleWorkspaceGate,async(request,response,next)=>{try{
    const org=z.uuid().safeParse(request.params.organizationId),body=driveSyncBodySchema.safeParse(request.body);
    if(!org.success||!body.success||!body.data.branch_id||!validCashDepositRange(body.data.from_date,body.data.to_date))throw new HttpError(400,"bad_request","The request is invalid.");
    const auth=await cashDepositManager(request,org.data);
    const result=await dependencies.googleWorkspaceService!.syncBranchDateRange({organizationId:org.data,branchId:body.data.branch_id,fromDate:body.data.from_date,toDate:body.data.to_date,overrideScope:{kind:"manager",userId:auth.userId,organizationId:org.data}});
    response.setHeader("Cache-Control","private, no-store");response.status(200).json(result);
  }catch(error){next(error instanceof HttpError?error:branchGoogleHttpError(error));}});

  app.get("/api/v1/supervisor/branches/:branchId/google/status",protectedRateLimit,authenticate,branchGoogleGate,async(request,response,next)=>{try{
    const branch=z.uuid().safeParse(request.params.branchId);
    if(!branch.success)throw new HttpError(400,"bad_request","The request is invalid.");
    await cashDepositSupervisor(request,branch.data);
    const result=await dependencies.branchGoogleMailService!.getStatus(branch.data);
    response.setHeader("Cache-Control","private, no-store");response.status(200).json(result);
  }catch(error){next(error instanceof HttpError?error:branchGoogleHttpError(error));}});

  app.delete("/api/v1/supervisor/branches/:branchId/google/disconnect",protectedRateLimit,authenticate,branchGoogleGate,async(request,response,next)=>{try{
    const branch=z.uuid().safeParse(request.params.branchId);
    if(!branch.success)throw new HttpError(400,"bad_request","The request is invalid.");
    await cashDepositSupervisor(request,branch.data);
    const result=await dependencies.branchGoogleMailService!.disconnect(branch.data);
    response.setHeader("Cache-Control","private, no-store");response.status(200).json(result);
  }catch(error){next(error instanceof HttpError?error:branchGoogleHttpError(error));}});

  app.get("/api/v1/supervisor/branches/:branchId/mail/messages",protectedRateLimit,authenticate,branchGoogleGate,async(request,response,next)=>{try{
    const branch=z.uuid().safeParse(request.params.branchId),query=branchMailListQuerySchema.safeParse(request.query);
    if(!branch.success||!query.success)throw new HttpError(400,"bad_request","The request is invalid.");
    await cashDepositSupervisor(request,branch.data);
    const result=await dependencies.branchGoogleMailService!.listMessages({branchId:branch.data,folder:query.data.folder,q:query.data.q,pageToken:query.data.page_token});
    response.setHeader("Cache-Control","private, no-store");response.status(200).json(result);
  }catch(error){next(error instanceof HttpError?error:branchGoogleHttpError(error));}});

  app.get("/api/v1/supervisor/branches/:branchId/mail/messages/:messageId",protectedRateLimit,authenticate,branchGoogleGate,async(request,response,next)=>{try{
    const branch=z.uuid().safeParse(request.params.branchId),messageId=z.string().regex(/^[A-Za-z0-9_-]{4,128}$/).safeParse(request.params.messageId);
    if(!branch.success||!messageId.success)throw new HttpError(400,"bad_request","The request is invalid.");
    await cashDepositSupervisor(request,branch.data);
    const result=await dependencies.branchGoogleMailService!.getMessage({branchId:branch.data,messageId:messageId.data});
    response.setHeader("Cache-Control","private, no-store");response.status(200).json(result);
  }catch(error){next(error instanceof HttpError?error:branchGoogleHttpError(error));}});

  app.get("/api/v1/supervisor/branches/:branchId/mail/messages/:messageId/attachments/:attachmentId",protectedRateLimit,authenticate,branchGoogleGate,async(request,response,next)=>{try{
    const branch=z.uuid().safeParse(request.params.branchId),messageId=z.string().regex(/^[A-Za-z0-9_-]{4,128}$/).safeParse(request.params.messageId),attachmentId=mailAttachmentIdSchema.safeParse(request.params.attachmentId);
    if(!branch.success||!messageId.success||!attachmentId.success)throw new HttpError(400,"bad_request","The request is invalid.");
    await cashDepositSupervisor(request,branch.data);
    const result=await dependencies.branchGoogleMailService!.getAttachment({branchId:branch.data,messageId:messageId.data,attachmentId:attachmentId.data});
    sendMailAttachmentResponse(response,result.data,request.query.mime_type,request.query.filename,request.query.download==="1");
  }catch(error){next(error instanceof HttpError?error:branchGoogleHttpError(error));}});

  app.post("/api/v1/supervisor/branches/:branchId/mail/send",protectedRateLimit,authenticate,branchGoogleGate,async(request,response,next)=>{try{
    const branch=z.uuid().safeParse(request.params.branchId),body=branchMailSendBodySchema.safeParse(request.body);
    if(!branch.success||!body.success)throw new HttpError(400,"bad_request","The request is invalid.");
    assertAttachmentSizeBudget(body.data.attachments);
    await cashDepositSupervisor(request,branch.data);
    const result=await dependencies.branchGoogleMailService!.sendMessage({branchId:branch.data,to:body.data.to,cc:body.data.cc,subject:body.data.subject,body:body.data.body,threadId:body.data.thread_id,inReplyTo:body.data.in_reply_to,attachments:body.data.attachments});
    response.setHeader("Cache-Control","private, no-store");response.status(201).json(result);
  }catch(error){next(error instanceof HttpError?error:branchGoogleHttpError(error));}});

  app.use(notFoundHandler);
  app.use(errorHandler);

  return app;
}
