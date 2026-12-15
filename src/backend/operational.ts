import { createHash, randomUUID } from "node:crypto";
import { performance } from "node:perf_hooks";
import { createClient } from "@supabase/supabase-js";
import { z } from "zod";
import { AdminOperationError } from "./admin";
import { managementOperationsSummarySchema } from "../lib/contracts/management-operations-summary";
import { annualEvaluationDetailSchema, annualEvaluationWorkspaceSchema, type AnnualEvaluationScore } from "../lib/contracts/annual-evaluation";
import { monthlySupervisorEvaluationDetailSchema, monthlySupervisorEvaluationWorkspaceSchema, type MonthlySupervisorEvaluationScoreInput } from "../lib/contracts/monthly-supervisor-evaluation";
import { employeeCountryCodes } from "../lib/employee-countries";
import {
  DEFAULT_STORAGE_SIGNING_BATCH_SIZE,
  DEFAULT_STORAGE_SIGNING_CONCURRENCY,
  MAINTENANCE_ISSUE_PHOTO_SIGNING_BATCH_SIZE,
  MAINTENANCE_ISSUE_PHOTO_SIGNING_CONCURRENCY,
  mapWithBoundedConcurrency,
} from "./concurrency";

const uuid = z.string().uuid();
const role = z.enum(["kitchen", "dispatcher", "production", "front_of_house", "cleaner", "cashier"]);
const roles = z.array(role).min(1).max(2);
const duty = z.enum(["on_duty", "day_off", "on_vacation"]);
const employment = z.enum(["active", "inactive"]);
const staffCode = z.string().nullable();
const countryCode = z.enum(employeeCountryCodes).nullable();
const optionalStaffText = z.string().nullable();
const optionalStaffDate = z.iso.date().nullable();
const healthCardStatus = z.enum(["not_done", "pending", "passed", "done_waiting_id", "failed"]);
const monthlyEvaluationStatus = z.enum(["draft", "completed"]);
const dailyAuditItem = z.object({item_id:z.string(),item_number:z.number().int().min(1).max(13).optional(),answer:z.enum(["not_checked","compliant","non_compliant"]),remark:z.string()}).strict();
const dailyAuditCurrent = z.object({submission_id:uuid.nullable().optional(),branch_id:uuid,business_date:z.iso.date(),state:z.enum(["empty","draft","submitted"]).nullable(),revision:z.number().int().nonnegative().default(0),auditor_display_name:z.string().nullable().optional(),auditor_kind:z.enum(["manual_access_user","organization_manager_pin"]).nullable().optional(),submitted_at:z.string().nullable().optional(),updated_at:z.string().nullable().optional(),items:z.array(dailyAuditItem).length(13)}).strict();
const purchaseLogCategory = z.enum(["stationery", "kitchen", "equipment", "food_item", "other"]);
const purchaseLogPaymentStatus = z.enum(["unpaid", "reimbursed"]);
const purchaseRequestCategory = z.enum(["stationary", "kitchen", "other"]);
const purchaseRequestStatus = z.enum(["submitted", "processing", "purchased"]);
const supplierReceivingCategory = z.enum(["raw", "frozen", "juice"]);
const maintenanceIssueCategory = z.enum(["equipment", "plumbing", "electrical", "refrigeration", "building", "other"]);
const maintenanceIssuePriority = z.enum(["low", "normal", "high", "urgent"]);
const maintenanceIssueStatus = z.enum(["new", "in_progress", "waiting_parts", "resolved", "closed"]);
const maintenancePurchaseUnit = z.enum(["pcs", "meter", "kg", "box", "bag", "roll", "set", "liter", "other", "service"]);
const maintenancePurchaseReadUnit = z.enum(["pcs", "meter", "kg", "box", "bag", "roll", "set", "liter", "other", "service"]);
const maintenancePurchaseType = z.enum(["issue", "general"]);
const maintenancePurchaseScope = z.enum(["branch", "office", "other"]);
const maintenancePurchaseCategory = z.enum(["spare_parts", "tools_equipment", "electrical", "plumbing", "hvac_refrigeration", "kitchen_equipment", "fuel_petrol", "transportation", "technician_contractor", "building_facility", "safety_equipment", "it_network", "general_supplies", "other", "service"]);
const maintenancePurchaseReadCategory = z.enum(["spare_parts", "tools_equipment", "electrical", "plumbing", "hvac_refrigeration", "kitchen_equipment", "fuel_petrol", "transportation", "technician_contractor", "building_facility", "safety_equipment", "it_network", "general_supplies", "other", "service"]);
const maintenancePaymentMethod = z.enum(["cash", "credit_card", "pay_later"]);
type MaintenancePurchaseDiagnosticStage = "request_parsing" | "auth_context" | "scope_resolution" | "evidence_validation" | "storage_upload" | "purchase_rpc" | "response_parse" | "storage_cleanup";
type MaintenancePurchaseDiagnosticOutcome = "start" | "success" | "failure";
type MaintenancePurchaseDiagnosticErrorCategory = "validation" | "authentication" | "authorization" | "rpc" | "storage" | "response" | "cleanup" | "unexpected";
export type MaintenanceUndefinedObjectIdentity = {
  undefinedObjectKind: "function" | "operator";
  undefinedIdentity: string;
};
const MAX_MAINTENANCE_UNDEFINED_IDENTITY_LENGTH = 200;
const MAX_MAINTENANCE_UNDEFINED_MESSAGE_LENGTH = 500;
function normalizeMaintenanceUndefinedType(value: string) {
  const normalized = value.trim().replace(/\s+/gu, " ");
  return normalized.length <= 80
    && /^[A-Za-z_][A-Za-z0-9_.$]*(?:\.[A-Za-z_][A-Za-z0-9_.$]*)*(?:\[\])?(?: [A-Za-z_][A-Za-z0-9_.$]*(?:\[\])?)*$/u.test(normalized)
    ? normalized
    : null;
}
export function parseMaintenanceUndefinedObjectIdentity(code: string | null | undefined, message: string | null | undefined): MaintenanceUndefinedObjectIdentity | null {
  if (code !== "42883" || typeof message !== "string" || message.length > MAX_MAINTENANCE_UNDEFINED_MESSAGE_LENGTH) return null;
  const normalizedMessage = message.trim();
  const functionMatch = /^function\s+([A-Za-z_][A-Za-z0-9_$]*(?:\.[A-Za-z_][A-Za-z0-9_$]*)?)\s*\(([^)]*)\)\s+does not exist$/iu.exec(normalizedMessage);
  if (functionMatch) {
    const rawArguments = functionMatch[2]?.trim() ?? "";
    const argumentsList = rawArguments === "" ? [] : rawArguments.split(",").map(normalizeMaintenanceUndefinedType);
    if (argumentsList.some((argument) => argument === null)) return null;
    const identity = `${functionMatch[1]}(${argumentsList.join(",")})`;
    return identity.length <= MAX_MAINTENANCE_UNDEFINED_IDENTITY_LENGTH
      ? { undefinedObjectKind: "function", undefinedIdentity: identity }
      : null;
  }
  const operatorMatch = /^operator does not exist:\s*(.+?)\s+([+\-*/<>=~!@#%^&|`?]{1,16})\s+(.+?)$/iu.exec(normalizedMessage);
  if (!operatorMatch) return null;
  const leftType = normalizeMaintenanceUndefinedType(operatorMatch[1] ?? "");
  const rightType = normalizeMaintenanceUndefinedType(operatorMatch[3] ?? "");
  if (!leftType || !rightType) return null;
  const identity = `${leftType}${operatorMatch[2]}${rightType}`;
  return identity.length <= MAX_MAINTENANCE_UNDEFINED_IDENTITY_LENGTH
    ? { undefinedObjectKind: "operator", undefinedIdentity: identity }
    : null;
}
type MaintenancePurchaseDiagnostics = {
  requestId?: string | null;
  log?: (event: {
    requestId?: string | null;
    stage: MaintenancePurchaseDiagnosticStage;
    outcome: MaintenancePurchaseDiagnosticOutcome;
    safeErrorCategory?: MaintenancePurchaseDiagnosticErrorCategory;
    safeCode?: string | null;
    undefinedObjectKind?: "function" | "operator" | null;
    undefinedIdentity?: string | null;
    durationMs?: number;
  }) => void;
};
type MaintenanceSubmitDiagnosticStage = "storage_upload" | "rpc" | "attachment_lookup" | "response_parse" | "storage_cleanup";
type MaintenanceSubmitSafeCategory = "stale_revision" | "unique_conflict" | "validation_check" | "lifecycle_conflict" | "invalid_transition" | "authorization" | "storage_failure" | "rpc_failure" | "attachment_failure" | "response_schema" | "cleanup_failure" | "unknown";
type MaintenanceSubmitDiagnostics = {
  requestId?: string | null;
  action: "create_issue" | "update_status";
  expectedRevision?: number;
  log?: (event: {
    requestId?: string | null;
    action: "create_issue" | "update_status";
    expectedRevision?: number;
    stage: MaintenanceSubmitDiagnosticStage;
    outcome: MaintenancePurchaseDiagnosticOutcome;
    safeCategory?: MaintenanceSubmitSafeCategory;
    safeCode?: string | null;
    undefinedObjectKind?: "function" | "operator" | null;
    undefinedIdentity?: string | null;
    durationMs?: number;
  }) => void;
};
export type MaintenanceIssuesStageTiming = {
  listIssuesRpcMs: number;
  issueCount: number;
  attachmentsRpcMs: number;
  attachmentCount: number;
  attachmentSigningMs: number;
  normalizationMs: number;
};
export type MaintenanceIssuesTimingDiagnostics = {
  requestId: string | null;
  actorResolutionMs: number;
  listIssuesRpcMs: number;
  issueCount: number;
  attachmentsRpcMs: number;
  attachmentCount: number;
  attachmentSigningMs: number;
  normalizationMs: number;
  totalMs: number;
};
const monthlyEvaluationScore = z.object({
  section: z.string(),
  factor_key: z.string(),
  factor_label: z.string(),
  rating: z.number().int().min(1).max(5).nullable(),
  comment: optionalStaffText,
});

const teamRow = z.object({
  team_id: uuid,
  team_name: z.string(),
  team_active: z.boolean(),
  can_write: z.boolean(),
  assignment_role: z.enum(["primary", "backup"]).nullable(),
  company_name: z.string().nullable(),
  staff_id: uuid.nullable(),
  display_name: z.string().nullable(),
  staff_company_name: z.string().nullable(),
  staff_code: staffCode,
  country_code: countryCode,
  iqama_number: optionalStaffText,
  iqama_expiry_date: optionalStaffDate,
  phone_number: optionalStaffText,
  email: optionalStaffText,
  employment_status: employment.nullable(),
  assignment_id: uuid.nullable(),
  operational_roles: roles.nullable(),
  duty_status: duty.nullable(),
}).strict();
const supervisorOwnedTeamRow = z.object({
  team_id: uuid,
  organization_id: uuid,
  branch_id: uuid,
  team_name: z.string(),
  active: z.boolean(),
  legacy_supervisor_team_id: uuid,
  supervisor_user_id: uuid,
  assignment_role: z.literal("primary"),
  can_write: z.boolean(),
}).strict();
const supervisorTeamOnboardingStateRow = z.object({
  branch_id: uuid,
  onboarding_choice: z.literal("waiting_for_transfer"),
  selected_at: z.string(),
}).strict();
function formatSupervisorOwnedTeam(row: z.infer<typeof supervisorOwnedTeamRow>) {
  return {
    team: {
      id: row.team_id,
      organization_id: row.organization_id,
      branch_id: row.branch_id,
      name: row.team_name,
      active: row.active,
      legacy_supervisor_team_id: row.legacy_supervisor_team_id,
      supervisor_user_id: row.supervisor_user_id,
      assignment_role: row.assignment_role,
      can_write: row.can_write,
    },
  };
}
const staffTransferDestinationRow = z.object({
  branch_id: uuid,
  branch_name: z.string(),
  branch_code: z.string(),
  operational_team_id: uuid,
  team_name: z.string(),
}).strict();
const branchTransferRow = z.object({
  staff_id: uuid,
  assignment_id: uuid,
  move_status: z.enum(["applied", "scheduled"]),
  scheduled_transfer_id: uuid.nullable(),
  destination_branch_id: uuid,
  destination_team_id: uuid,
  effective_business_date: z.string(),
}).strict();
const scheduledBranchTransferRow = z.object({
  scheduled_transfer_id: uuid,
  operational_staff_id: uuid,
  source_assignment_id: uuid,
  destination_branch_id: uuid,
  destination_branch_name: z.string().min(1).max(160),
  destination_operational_team_id: uuid,
  destination_team_name: z.string().min(1).max(120),
  effective_business_date: z.string(),
  move_status: z.enum(["pending", "blocked"]),
  blocked_reason: z.enum([
    "source_assignment_changed", "employee_inactive", "destination_branch_inactive",
    "destination_team_inactive", "hygiene_already_submitted", "scope_invalid",
  ]).nullable(),
}).strict();
const scheduledTeamMoveRow = z.object({
  scheduled_move_id: uuid,
  operational_staff_id: uuid,
  source_assignment_id: uuid,
  destination_operational_team_id: uuid,
  destination_team_name: z.string().min(1).max(120),
  effective_business_date: z.string(),
  move_status: z.enum(["pending", "blocked"]),
  blocked_reason: z.enum([
    "source_assignment_changed", "employee_inactive", "destination_inactive",
    "hygiene_already_submitted", "scope_invalid",
  ]).nullable(),
}).strict();
const teamMoveContextRow = z.object({
  operational_team_id: uuid,
  business_date: z.string(),
  hygiene_submitted_today: z.boolean(),
  recorded_staff_id: uuid.nullable(),
}).strict();
const teamMoveResultRow = z.object({
  staff_id: uuid,
  assignment_id: uuid,
  operational_team_id: uuid,
  move_status: z.enum(["applied", "scheduled", "cancelled"]),
  scheduled_move_id: uuid.nullable(),
  effective_business_date: z.string().nullable(),
}).strict();

const mutationRow = z.object({
  staff_id: uuid,
  assignment_id: uuid,
  duplicate_name_warning: z.boolean(),
  country_code: countryCode.optional(),
  iqama_number: optionalStaffText.optional(),
  iqama_expiry_date: optionalStaffDate.optional(),
  phone_number: optionalStaffText.optional(),
  email: optionalStaffText.optional(),
}).strict();
const staffRemovalReason = z.enum(["duplicate", "added_by_mistake", "wrong_employee_data", "left_company", "other"]);
const staffRemovalRow = z.object({
  staff_id: uuid,
  assignment_id: uuid,
  employment_status: z.literal("inactive"),
  reason_code: staffRemovalReason,
  left_company_date: optionalStaffDate.optional(),
}).strict();
const staffImportPreviewRpcRow = z.object({
  preview_token: uuid,
  row_number: z.number().int().nullable(),
  error_code: z.string().nullable(),
}).strict();

const healthCardRow = z.object({
  id: uuid.nullable(),
  operational_staff_id: uuid,
  certificate_number: optionalStaffText,
  status: healthCardStatus,
  place_of_issue: optionalStaffText,
  expiry_date: optionalStaffDate,
  date_issue: optionalStaffDate,
  occupation: optionalStaffText,
  company: optionalStaffText,
  branch_name_snapshot: optionalStaffText,
  notes: optionalStaffText,
  updated_at: z.string().nullable(),
}).strict();
const supervisorHealthCardListRow = z.object({
  id: uuid.nullable(),
  supervisor_user_id: uuid,
  full_name: optionalStaffText,
  full_name_ar: optionalStaffText,
  person_code: optionalStaffText,
  assignment_role: z.enum(["primary", "backup"]),
  operational_team_ids: z.array(uuid).min(1),
  team_assignment_roles: z.record(uuid, z.enum(["primary", "backup"])),
  certificate_number: optionalStaffText,
  status: healthCardStatus,
  place_of_issue: optionalStaffText,
  expiry_date: optionalStaffDate,
  date_issue: optionalStaffDate,
  occupation: optionalStaffText,
  company: optionalStaffText,
  branch_name_snapshot: optionalStaffText,
  notes: optionalStaffText,
  updated_at: z.string().nullable(),
}).strict();
const supervisorHealthCardMutationRow = z.object({
  id: uuid,
  supervisor_user_id: uuid,
  certificate_number: optionalStaffText,
  status: healthCardStatus,
  place_of_issue: optionalStaffText,
  expiry_date: optionalStaffDate,
  date_issue: optionalStaffDate,
  occupation: optionalStaffText,
  company: optionalStaffText,
  branch_name_snapshot: optionalStaffText,
  notes: optionalStaffText,
  updated_at: z.string().nullable(),
}).strict();
const monthlyEvaluationBatchRow = z.object({
  id: uuid,
  organization_id: uuid,
  branch_id: uuid,
  operational_team_id: uuid,
  supervisor_team_id: uuid.nullable(),
  evaluation_month: z.string(),
  total_evaluated_staff: z.number().int().positive(),
  completed_by_user_id: uuid,
  completed_at: z.string(),
  created_at: z.string(),
}).strict();

const finalizeMonthlyEvaluationBatchResult = z.object({
  batch: monthlyEvaluationBatchRow,
  evaluated_staff_ids: z.array(uuid),
  evaluation_ids: z.array(uuid),
}).strict();

const monthlyEvaluationFactorRow = z.object({
  factor_key: z.string(),
  section: z.string(),
  factor_label: z.string(),
  display_order: z.number().int().min(1).max(30),
}).strict();

const monthlyEvaluationRow = z.object({
  id: uuid.nullable(),
  operational_staff_id: uuid,
  evaluation_month: optionalStaffDate,
  evaluator_name: optionalStaffText,
  status: monthlyEvaluationStatus,
  average_score: z.union([z.number(), z.string()]).nullable(),
  scores: z.array(monthlyEvaluationScore).max(100),
  updated_at: z.string().nullable(),
}).strict();
const managedMonthlyEvaluationAverageScore = z.preprocess((value) => {
  if (value === null || typeof value === "number") return value;
  if (typeof value !== "string") return value;
  const trimmed = value.trim();
  if (!trimmed) return value;
  const parsed = Number(trimmed);
  return Number.isFinite(parsed) ? parsed : value;
}, z.number().finite().nullable());
const purchaseLogRow = z.object({
  id: uuid,
  organization_id: uuid.optional(),
  branch_id: uuid,
  supervisor_team_id: uuid.nullable().optional(),
  branch_name: z.string().optional(),
  category: purchaseLogCategory,
  item_name: z.string(),
  quantity: z.union([z.number(), z.string()]),
  amount: z.union([z.number(), z.string()]),
  before_tax_amount: z.union([z.number(), z.string()]).nullable().optional(),
  tax_amount: z.union([z.number(), z.string()]).nullable().optional(),
  vendor_name: z.string(),
  purchase_date: z.iso.date(),
  notes: optionalStaffText,
  payment_status: purchaseLogPaymentStatus,
  reimbursement_note: optionalStaffText,
  reimbursement_paid_by_name: optionalStaffText.optional().default(null),
  reimbursed_at: z.string().nullable(),
  reimbursed_by: uuid.nullable(),
  invoice_storage_path: optionalStaffText,
  invoice_original_name: optionalStaffText,
  invoice_number: optionalStaffText,
  invoice_url: z.string().nullable().optional(),
  source_type: z.enum(["central_purchasing"]).nullable().optional().default(null),
  source_purchase_request_id: uuid.nullable().optional().default(null),
  source_purchase_request_item_id: uuid.nullable().optional().default(null),
  created_by: uuid,
  created_by_name: optionalStaffText.optional(),
  created_at: z.string(),
  updated_at: z.string(),
  revision: z.union([z.number(), z.string()]).transform(Number),
}).strict();
const supplierReceivingRow = z.object({
  id: uuid,
  organization_id: uuid.optional(),
  branch_id: uuid,
  supervisor_team_id: uuid.nullable().optional(),
  branch_name: z.string().optional(),
  supplier_id: uuid.nullable(),
  category: supplierReceivingCategory,
  supplier_name_en: z.string(),
  supplier_name_ar: optionalStaffText,
  piv_pos: optionalStaffText.optional().transform((value) => value ?? null),
  quantity: z.union([z.number(), z.string()]),
  unit: z.string(),
  notes: optionalStaffText,
  photo_storage_path: optionalStaffText,
  photo_original_name: optionalStaffText,
  photo_url: z.string().nullable().optional(),
  created_by: uuid,
  created_by_name: optionalStaffText.optional(),
  created_at: z.string(),
  updated_at: z.string(),
}).strict();
const purchaseLogReceiptRow = z.object({
  branch_id: uuid,
  invoice_storage_path: optionalStaffText,
  invoice_original_name: optionalStaffText,
  source_type: optionalStaffText.optional().transform((value) => value ?? null),
  source_purchase_request_item_id: uuid.nullable().optional().transform((value) => value ?? null),
}).strict();
const managedPurchaseLogReceiptRow = purchaseLogReceiptRow.extend({
  organization_id: uuid,
}).strict();
const purchaseRequestAttachmentReadRow = z.object({
  storage_path: z.string().min(1),
  original_filename: optionalStaffText,
}).strict();
const purchasingProductPhotoReadRow = z.object({
  product_photo_storage_path: z.string().min(1).nullable(),
  product_photo_original_name: optionalStaffText,
}).strict();
const purchasingAttachmentReadRow = purchaseRequestAttachmentReadRow.extend({
  mime_type: optionalStaffText,
}).strict();
const supplierReceivingPhotoRow = z.object({
  branch_id: uuid,
  photo_storage_path: optionalStaffText,
  photo_original_name: optionalStaffText,
}).strict();
const managedSupplierReceivingPhotoRow = supplierReceivingPhotoRow.extend({
  organization_id: uuid,
}).strict();
const managedMaintenancePurchaseAttachmentReadRow = z.object({
  storage_path: optionalStaffText,
  original_filename: optionalStaffText,
}).strict();
const branchSupplierRow = z.object({
  id: uuid,
  organization_id: uuid.optional(),
  branch_id: uuid,
  supervisor_team_id: uuid.nullable().optional(),
  supplier_name_en: z.string(),
  supplier_name_ar: optionalStaffText,
  created_by: uuid.optional(),
  created_at: z.string(),
  updated_at: z.string(),
}).strict();
const coldStorageEquipmentMasterRow = z.object({
  id: uuid,
  branch_id: uuid,
  equipment_code: z.string().min(1).max(24).nullable(),
  name: z.string().min(1).max(120),
  equipment_type: z.enum(["refrigerator", "freezer"]),
  active: z.boolean(),
  updated_at: z.string(),
  organization_id: uuid.optional(),
  created_by: uuid.optional(),
  updated_by: uuid.nullable().optional(),
  created_at: z.string().optional(),
}).strict();
const maintenanceIssueUpdateRow = z.object({
  id: uuid,
  status: maintenanceIssueStatus,
  note: optionalStaffText,
  updated_by: uuid.nullable(),
  updated_by_access_user_id: uuid.nullable().optional(),
  updated_by_name: optionalStaffText,
  update_kind: z.enum(["status_update", "repair_schedule_change"]).optional().default("status_update"),
  old_planned_repair_date: optionalStaffDate.optional().default(null),
  new_planned_repair_date: optionalStaffDate.optional().default(null),
  change_reason: optionalStaffText.optional().default(null),
  created_at: z.string(),
}).strict();
const maintenanceIssueRow = z.object({
  id: uuid,
  organization_id: uuid.optional(),
  branch_id: uuid.nullable(),
  branch_name: z.string(),
  title: z.string(),
  category: maintenanceIssueCategory,
  priority: maintenanceIssuePriority,
  status: maintenanceIssueStatus,
  description: optionalStaffText,
  location: optionalStaffText,
  reported_by: uuid,
  reporter_name: optionalStaffText,
  assigned_to: uuid.nullable(),
  responsible_person_name: optionalStaffText.optional().default(null),
  revision: z.number().int().nonnegative(),
  planned_repair_date: optionalStaffDate,
  created_at: z.string(),
  updated_at: z.string(),
  updates: z.array(maintenanceIssueUpdateRow).optional(),
}).strict();
const maintenanceIssueLegacyRpcRow = maintenanceIssueRow.omit({
  revision: true,
  planned_repair_date: true,
}).strict();
const managedMaintenanceIssueLegacyRpcRow = maintenanceIssueLegacyRpcRow.omit({ assigned_to: true }).strict();
const managedMaintenanceIssueRow = maintenanceIssueRow.extend({
  assigned_to: uuid.nullable().optional(),
}).strict();
const maintenanceIssueLocationScope = z.enum(["branch", "office"]);
const maintenanceIssueSummaryRpcRow = z.object({
  id: uuid,
  branch_id: uuid.nullable(),
  branch_name: z.string(),
  location_scope: maintenanceIssueLocationScope,
  title: z.string(),
  category: maintenanceIssueCategory,
  priority: maintenanceIssuePriority,
  status: maintenanceIssueStatus,
  description: optionalStaffText,
  location: optionalStaffText,
  reported_by: uuid,
  reporter_name: optionalStaffText,
  assigned_to: uuid.nullable(),
  responsible_person_name: optionalStaffText.optional().default(null),
  revision: z.number().int().nonnegative(),
  planned_repair_date: optionalStaffDate,
  created_at: z.string(),
  updated_at: z.string(),
  before_photo_count: z.number().int().nonnegative(),
  after_photo_count: z.number().int().nonnegative(),
  update_count: z.number().int().nonnegative(),
  latest_update_at: z.string().nullable(),
  latest_update_status: maintenanceIssueStatus.nullable(),
}).strict();
const managedMaintenanceIssueSummaryRpcRow = maintenanceIssueSummaryRpcRow.omit({ assigned_to: true }).strict();
const maintenanceIssueStatusCountsRpcSchema = z.object({
  new: z.number().int().nonnegative(),
  in_progress: z.number().int().nonnegative(),
  waiting_parts: z.number().int().nonnegative(),
  resolved: z.number().int().nonnegative(),
  closed: z.number().int().nonnegative(),
  open: z.number().int().nonnegative(),
  completed: z.number().int().nonnegative(),
  all: z.number().int().nonnegative(),
}).strict();
const maintenanceIssueStatusCountsV2RpcSchema = maintenanceIssueStatusCountsRpcSchema.extend({
  urgent_high: z.number().int().nonnegative(),
}).strict();
const maintenanceIssueDateCountsRpcSchema = z.object({
  reference_date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
  yesterday_date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
  all: z.number().int().nonnegative(),
  today: z.number().int().nonnegative(),
  yesterday: z.number().int().nonnegative(),
}).strict();
const maintenanceIssuePageCursorRpcSchema = z.object({
  created_at: z.string().min(1),
  id: uuid,
}).strict();
const maintenanceIssuePageRpcSchema = z.object({
  maintenance_issues: z.array(maintenanceIssueSummaryRpcRow).max(100),
  page_size: z.number().int().min(1).max(100),
  has_more: z.boolean(),
  next_cursor: maintenanceIssuePageCursorRpcSchema.nullable(),
  total_count: z.number().int().nonnegative().nullable(),
  status_counts: maintenanceIssueStatusCountsRpcSchema.nullable(),
}).strict();
const maintenanceIssuePageV2RpcSchema = maintenanceIssuePageRpcSchema.extend({
  status_counts: maintenanceIssueStatusCountsV2RpcSchema.nullable(),
  date_counts: maintenanceIssueDateCountsRpcSchema.nullable(),
}).strict();
const managedMaintenanceIssuePageRpcSchema = maintenanceIssuePageRpcSchema.extend({
  maintenance_issues: z.array(managedMaintenanceIssueSummaryRpcRow).max(100),
  status_counts: maintenanceIssueStatusCountsV2RpcSchema.nullable(),
}).strict();
const maintenanceIssueAttachmentReadRpcRow = z.object({
  id: uuid,
  maintenance_issue_id: uuid,
  attachment_type: z.enum(["issue", "repair"]),
  storage_bucket: z.string().min(1),
  storage_path: z.string().min(1),
  original_filename: optionalStaffText,
  mime_type: optionalStaffText,
  size_bytes: z.union([z.number(), z.string()]).nullable(),
}).strict();

const PURCHASE_INVOICE_BUCKET = "branch-purchase-invoices";
const PURCHASE_INVOICE_SIGNED_URL_SECONDS = 5 * 60;
export const MAX_PURCHASE_INVOICE_BYTES = 5 * 1024 * 1024;
const PURCHASE_REQUEST_PRODUCT_PHOTO_BUCKET = "purchase-request-product-photos";
const PURCHASE_REQUEST_PRODUCT_PHOTO_SIGNED_URL_SECONDS = 5 * 60;
export const MAX_PURCHASE_REQUEST_PRODUCT_PHOTO_BYTES = 5 * 1024 * 1024;
export const purchaseRequestProductPhotoMime = z.enum(["image/jpeg", "image/png", "image/webp"]);
export const MAX_MAINTENANCE_PURCHASE_PHOTOS = 3;
export const purchaseInvoiceMime = z.enum(["image/jpeg", "image/png", "image/webp", "application/pdf"]);
export const maintenancePurchaseReceiptMime = purchaseInvoiceMime;
export function inspectMaintenancePurchaseReceipt(bytes:Buffer,declaredMime:string){
  if(bytes.length===0||bytes.length>MAX_PURCHASE_INVOICE_BYTES)throw new AdminOperationError();
  const mime=purchaseInvoiceMime.safeParse(declaredMime.toLowerCase());
  if(!mime.success)throw new AdminOperationError();
  const jpeg=bytes.length>=4&&bytes[0]===0xff&&bytes[1]===0xd8&&bytes[2]===0xff&&bytes.at(-2)===0xff&&bytes.at(-1)===0xd9;
  const pngSignature=Buffer.from([0x89,0x50,0x4e,0x47,0x0d,0x0a,0x1a,0x0a]);
  const png=bytes.length>=33&&bytes.subarray(0,8).equals(pngSignature)&&bytes.subarray(12,16).toString("ascii")==="IHDR"&&bytes.subarray(bytes.length-8,bytes.length-4).toString("ascii")==="IEND";
  const webp=bytes.length>=20&&bytes.subarray(0,4).toString("ascii")==="RIFF"&&bytes.subarray(8,12).toString("ascii")==="WEBP"&&bytes.readUInt32LE(4)===bytes.length-8;
  const pdf=bytes.length>=5&&bytes.subarray(0,5).toString("ascii")==="%PDF-";
  const detected=jpeg?{mime:"image/jpeg" as const,extension:"jpg" as const}:png?{mime:"image/png" as const,extension:"png" as const}:webp?{mime:"image/webp" as const,extension:"webp" as const}:pdf?{mime:"application/pdf" as const,extension:"pdf" as const}:null;
  if(!detected||detected.mime!==mime.data)throw new AdminOperationError();
  return detected;
}
export function inspectPurchaseRequestProductPhoto(bytes:Buffer,declaredMime:string){
  if(bytes.length===0||bytes.length>MAX_PURCHASE_REQUEST_PRODUCT_PHOTO_BYTES)throw new AdminOperationError();
  const mime=purchaseRequestProductPhotoMime.safeParse(declaredMime.toLowerCase());
  if(!mime.success)throw new AdminOperationError();
  const jpeg=bytes.length>=4&&bytes[0]===0xff&&bytes[1]===0xd8&&bytes[2]===0xff&&bytes.at(-2)===0xff&&bytes.at(-1)===0xd9;
  const pngSignature=Buffer.from([0x89,0x50,0x4e,0x47,0x0d,0x0a,0x1a,0x0a]);
  const png=bytes.length>=33&&bytes.subarray(0,8).equals(pngSignature)&&bytes.subarray(12,16).toString("ascii")==="IHDR"&&bytes.subarray(bytes.length-8,bytes.length-4).toString("ascii")==="IEND";
  const webp=bytes.length>=20&&bytes.subarray(0,4).toString("ascii")==="RIFF"&&bytes.subarray(8,12).toString("ascii")==="WEBP"&&bytes.readUInt32LE(4)===bytes.length-8;
  const detected=jpeg?{mime:"image/jpeg" as const,extension:"jpg" as const}:png?{mime:"image/png" as const,extension:"png" as const}:webp?{mime:"image/webp" as const,extension:"webp" as const}:null;
  if(!detected||detected.mime!==mime.data)throw new AdminOperationError();
  return detected;
}
type PurchaseRequestPurchaseDetailInput = {
  item_id: string;
  vendor_name?: string | null;
  invoice_number?: string | null;
  purchased_quantity?: string | number | null;
  purchased_unit?: string | null;
  actual_unit_cost?: string | number | null;
  actual_total_cost?: string | number | null;
  before_tax_amount?: string | number | null;
  tax_amount?: string | number | null;
  total_amount?: string | number | null;
  purchasing_notes?: string | null;
  attachments?: Array<{ id?: string; bytes?: Buffer; mimeType?: z.infer<typeof purchaseInvoiceMime>; originalName?: string }>;
};
const SUPPLIER_RECEIVING_PHOTO_BUCKET = "branch-supplier-receiving-photos";
const SUPPLIER_RECEIVING_PHOTO_SIGNED_URL_SECONDS = 5 * 60;
export const MAX_SUPPLIER_RECEIVING_PHOTO_BYTES = 5 * 1024 * 1024;
export const supplierReceivingPhotoMime = z.enum(["image/jpeg", "image/png", "image/webp"]);
const MAINTENANCE_ISSUE_PHOTO_BUCKET = "maintenance-issue-photos";
const MAINTENANCE_ISSUE_PHOTO_SIGNED_URL_SECONDS = 5 * 60;
export const MAX_MAINTENANCE_ISSUE_PHOTO_BYTES = 5 * 1024 * 1024;
export const MAX_MAINTENANCE_ISSUE_PHOTOS = 3;
export {
  DEFAULT_STORAGE_SIGNING_BATCH_SIZE,
  DEFAULT_STORAGE_SIGNING_CONCURRENCY,
  MAINTENANCE_ISSUE_PHOTO_SIGNING_BATCH_SIZE,
  MAINTENANCE_ISSUE_PHOTO_SIGNING_CONCURRENCY,
};
export const maintenanceIssuePhotoMime = z.enum(["image/jpeg", "image/png", "image/webp"]);

export function maintenancePurchaseRequestHash(input:{issueId?:string|null;payload:Record<string,unknown>;receipts:Array<{bytes:Buffer;mimeType:string}>}){
  return createHash("sha256").update(JSON.stringify({
    issue_id:input.issueId??null,
    payload:input.payload,
    receipts:input.receipts.map((receipt)=>({mime_type:receipt.mimeType,size_bytes:receipt.bytes.length,sha256:createHash("sha256").update(receipt.bytes).digest("hex")})),
  })).digest("hex");
}

export function purchaseRequestCreateRequestHash(input:{
  branchId:string;
  category:z.infer<typeof purchaseRequestCategory>;
  notes?:string|null;
  items:Array<{name:string;quantity:string|number;unit?:string|null;notes?:string|null}>;
}){
  return createHash("sha256").update(JSON.stringify({
    branch_id:input.branchId,
    category:input.category,
    notes:input.notes??null,
    items:input.items.map((item)=>({
      name:item.name,
      quantity:Number(item.quantity),
      unit:item.unit??null,
      notes:item.notes??null,
    })),
  })).digest("hex");
}

export type MaintenancePurchaseWriterPayload={
  purchase_type?:z.infer<typeof maintenancePurchaseType>;
  purchase_scope?:z.infer<typeof maintenancePurchaseScope>|null;
  branch_id?:string|null;
  destination?:string|null;
  category:z.infer<typeof maintenancePurchaseCategory>;
  item_name:string;
  quantity:string|number;
  unit:z.infer<typeof maintenancePurchaseUnit>;
  amount:string|number;
  invoice_number?:string|null;
  before_tax_amount?:string|number|null;
  tax_amount?:string|number|null;
  total_amount?:string|number|null;
  vendor_name?:string|null;
  purchase_date:string;
  notes?:string|null;
  payment_method?:z.infer<typeof maintenancePaymentMethod>|null;
};

export type CanonicalMaintenancePurchasePayload=MaintenancePurchaseWriterPayload;

function normalizeMaintenancePurchaseCanonicalText(value:string|null|undefined){
  if(typeof value!=="string")return null;
  const normalized=value.trim().replace(/\s+/gu," ");
  return normalized||null;
}

export function canonicalizeMaintenancePurchasePayload(input:{issueId?:string|null;payload:MaintenancePurchaseWriterPayload}):CanonicalMaintenancePurchasePayload{
  const payload=input.payload;
  const serviceCategory=payload.category==="service",serviceUnit=payload.unit==="service";
  if(serviceCategory!==serviceUnit)throw new OperationalInputError();
  const quantity=Number(payload.quantity),amount=Number(payload.amount);
  const beforeTax=payload.before_tax_amount==null?amount:Number(payload.before_tax_amount);
  const tax=payload.tax_amount==null?0:Number(payload.tax_amount);
  const total=payload.total_amount==null?amount:Number(payload.total_amount);
  if(!Number.isFinite(quantity)||quantity<=0||!Number.isFinite(amount)||amount<0
    ||!Number.isFinite(beforeTax)||beforeTax<0||!Number.isFinite(tax)||tax<0||!Number.isFinite(total)||total<0
    ||Math.round((beforeTax+tax)*100)!==Math.round(total*100)
    ||Math.round(amount*100)!==Math.round(total*100))throw new OperationalInputError();
  const moneyFields={amount,invoice_number:normalizeMaintenancePurchaseCanonicalText(payload.invoice_number),before_tax_amount:beforeTax,tax_amount:tax,total_amount:total};
  if(input.issueId){
    if(serviceCategory)throw new OperationalInputError();
    return{...payload,quantity,...moneyFields};
  }
  if(payload.purchase_type==="issue")throw new OperationalInputError();
  const scope=payload.purchase_scope??"other";
  const branchId=payload.branch_id??null;
  if(scope==="branch"){
    if(!uuid.safeParse(branchId).success)throw new OperationalInputError();
  }else if(branchId!==null){
    throw new OperationalInputError();
  }
  const destination=scope==="branch"?null:scope==="office"?"Office":normalizeMaintenancePurchaseCanonicalText(payload.destination);
  if(scope==="other"&&!destination)throw new OperationalInputError();
  const vendorName=normalizeMaintenancePurchaseCanonicalText(payload.vendor_name);
  if(serviceCategory&&(quantity!==1||!vendorName||/^n\/a$/iu.test(vendorName)))throw new OperationalInputError();
  return{
    purchase_type:"general",
    purchase_scope:scope,
    branch_id:scope==="branch"?branchId:null,
    destination,
    category:payload.category,
    item_name:payload.item_name,
    quantity,
    unit:payload.unit,
    ...moneyFields,
    vendor_name:vendorName,
    purchase_date:payload.purchase_date,
    notes:payload.notes??null,
    payment_method:payload.payment_method??null,
  };
}

export type OperationalRole = z.infer<typeof role>;
export class OperationalConflictError extends Error {}
export class OperationalTeamAlreadyAssignedError extends OperationalConflictError {}
export class OperationalTeamNameConflictError extends OperationalConflictError {}
export class OperationalIdempotencyConflictError extends OperationalConflictError {}
export class OperationalDuplicateStaffCodeError extends Error {}
export class OperationalDuplicateColdStorageEquipmentCodeError extends Error {}
export class OperationalAccessError extends Error {}
export class OperationalInputError extends Error {}
export class OperationalAttachmentNotFoundError extends Error {}
export class OperationalHygieneSubmittedError extends Error {}
class RpcSignatureMissingError extends AdminOperationError {}
function emitCreateColdStorageEquipmentDiagnostic(error: { code?: string | null; message?: string | null; details?: string | null; hint?: string | null }) {
  const code = error.code ?? null;
  console.error("COLD_STORAGE_EQUIPMENT_RPC_DIAGNOSTIC " + JSON.stringify({
    operation: "create_supervisor_cold_storage_equipment",
    code,
    message: error.message ?? null,
    details: code?.startsWith("PGRST") ? error.details ?? null : null,
    hint: error.hint ?? null,
  }));
}
export class SupervisorPromotionConflictDiagnosticError extends OperationalConflictError {
  constructor(
    readonly postgresCode: string | null,
    readonly constraint: string | null,
  ) {
    super();
  }
}

function supervisorPromotionConstraint(
  message?: string | null,
  details?: string | null,
): string | null {
  const text = `${message ?? ""} ${details ?? ""}`;
  return text.match(/constraint ["']([^"']+)["']/i)?.[1] ?? null;
}


export type OperationalAdmin = {
  resolveDailyAuditGrantBranchScope?(actorUserId:string,branchId:string):Promise<{branch_id:string;organization_id:string;active:boolean;organization_active:boolean}|null>;
  resolveDailyAuditManualAccessUser?(actorUserId:string,branchId:string,accessUserId:string):Promise<{id:string;organization_id:string;display_name:string;active:boolean;credential_version:string}|null>;
  getSupervisorDailyAuditCurrentState?(input:{actorUserId:string;branchId:string;businessDate:string}):Promise<unknown>;
  saveSupervisorDailyAuditDraft?(input:{actorUserId:string;branchId:string;businessDate:string;expectedRevision:number;auditorKind:string;auditorId:string;auditorDisplayName:string;accessCredentialVersion:string;items:unknown}):Promise<unknown>;
  submitSupervisorDailyAudit?(input:{actorUserId:string;branchId:string;businessDate:string;expectedRevision:number;auditorKind:string;auditorId:string;auditorDisplayName:string;accessCredentialVersion:string;items:unknown;idempotencyKey?:string|null}):Promise<unknown>;
  listSupervisorColdStorageEquipment?(actorUserId: string, branchId: string): Promise<unknown>;
  createSupervisorColdStorageEquipment?(input: {
    actorUserId: string;
    branchId: string;
    equipmentCode: string;
    name: string;
    equipmentType: "refrigerator" | "freezer";
  }): Promise<unknown>;
  updateSupervisorColdStorageEquipment?(input: {
    actorUserId: string;
    branchId: string;
    equipmentId: string;
    equipmentCode: string;
    name: string;
    equipmentType: "refrigerator" | "freezer";
  }): Promise<unknown>;
  archiveSupervisorColdStorageEquipment?(input: {
    actorUserId: string;
    branchId: string;
    equipmentId: string;
  }): Promise<unknown>;
  renameSupervisorColdStorageEquipment?(input: {
    actorUserId: string;
    branchId: string;
    equipmentId: string;
    name: string;
  }): Promise<unknown>;
  getBranchTimezone(actorUserId: string, branchId: string): Promise<string>;
  getSupervisorTeam(actorUserId: string, branchId: string, date: string): Promise<unknown>;
  getSupervisorTeamOnboardingState?(input: {
    actorUserId: string;
    branchIds: string[];
  }): Promise<{
    states: Array<{
      branch_id: string;
      onboarding_choice: "waiting_for_transfer";
      selected_at: string;
    }>;
  }>;
  setSupervisorTeamOnboardingWaiting?(input: {
    actorUserId: string;
    branchId: string;
  }): Promise<{
    branch_id: string;
    onboarding_choice: "waiting_for_transfer";
    selected_at: string;
  }>;
  createSupervisorOwnedOperationalTeam?(input: { actorUserId: string; branchId: string; name: string }): Promise<unknown>;
  createSupervisorOwnedOperationalTeamV2?(input: {
    actorUserId: string;
    branchId: string;
    name: string;
    idempotencyKey?: string | null;
  }): Promise<unknown>;
  createStaff(input: { actorUserId: string; branchId: string; operationalTeamId: string; displayName: string; companyName: string; staffCode?: string | null; countryCode?: string | null; iqamaNumber?: string | null; iqamaExpiryDate?: string | null; phoneNumber?: string | null; email?: string | null; roles: OperationalRole[] }): Promise<unknown>;
  createStaffImportPreview?(input: { actorUserId: string; branchId: string; operationalTeamId: string; rows: Array<{ row_number: number; staff_code: string | null; display_name: string; primary_role: OperationalRole; secondary_role: OperationalRole | null; country_code: string | null; company_name: string | null; iqama_number: string | null; iqama_expiry_date: string | null; phone_number: string | null; email: string | null }> }): Promise<{ preview_token: string; duplicate_rows: Array<{ row_number: number; error_code: string }> }>;
  confirmStaffImport?(input: { actorUserId: string; branchId: string; operationalTeamId: string; previewToken: string }): Promise<{ imported_count: number }>;
  updateStaff(input: { actorUserId: string; branchId: string; staffId: string; displayName: string; companyName: string; staffCode?: string | null; countryCode?: string | null; iqamaNumber?: string | null; iqamaExpiryDate?: string | null; phoneNumber?: string | null; email?: string | null; employmentStatus: "active"; roles: OperationalRole[] }): Promise<unknown>;
  setDuty(input: { actorUserId: string; branchId: string; staffId: string; date: string; status: "on_duty" | "day_off" | "on_vacation" }): Promise<unknown>;
  moveStaff?(input: { actorUserId: string; branchId: string; staffId: string; expectedAssignmentId: string; operationalTeamId: string; scheduledMoveContract?: "phase1" }): Promise<unknown>;
  cancelScheduledStaffMove?(input: { actorUserId: string; branchId: string; staffId: string; expectedAssignmentId: string; scheduledMoveId: string }): Promise<unknown>;
  listStaffTransferDestinations?(input: { actorUserId: string; sourceBranchId: string; staffId: string; expectedAssignmentId: string }): Promise<{ destinations: Array<z.infer<typeof staffTransferDestinationRow>> }>;
  transferStaffBranch?(input: { actorUserId: string; organizationId: string; sourceBranchId: string; staffId: string; expectedAssignmentId: string; destinationBranchId: string; destinationTeamId: string; scheduledTransferContract?: "phase1" }): Promise<unknown>;
  cancelScheduledStaffBranchTransfer?(input: { actorUserId: string; sourceBranchId: string; staffId: string; expectedAssignmentId: string; scheduledTransferId: string }): Promise<unknown>;
  isEmployeeLeftCompanyDateDatabaseReady?(): Promise<boolean>;
  leaveStaff?(input: { actorUserId: string; branchId: string; staffId: string; expectedAssignmentId: string; leftCompanyDate?: string | null }): Promise<unknown>;
  removeStaff?(input: { actorUserId: string; branchId: string; staffId: string; expectedAssignmentId: string; reasonCode: z.infer<typeof staffRemovalReason>; reasonNote?: string | null; leftCompanyDate?: string | null }): Promise<unknown>;
  listHealthCards(actorUserId: string, branchId: string): Promise<unknown>;
  upsertHealthCard(input: {
    actorUserId: string; branchId: string; staffId: string; certificateNumber?: string | null;
    status: z.infer<typeof healthCardStatus>; placeOfIssue?: string | null; expiryDate?: string | null;
    dateIssue?: string | null; occupation?: string | null; company?: string | null; notes?: string | null;
  }): Promise<unknown>;
  listSupervisorHealthCards?(actorUserId: string, branchId: string): Promise<unknown>;
  upsertSupervisorHealthCard?(input: {
    actorUserId: string; branchId: string; supervisorUserId: string; certificateNumber?: string | null;
    status: z.infer<typeof healthCardStatus>; placeOfIssue?: string | null; expiryDate?: string | null;
    dateIssue?: string | null; occupation?: string | null; company?: string | null; notes?: string | null;
  }): Promise<unknown>;
  listMonthlyEvaluations(actorUserId: string, branchId: string, evaluationMonth: string): Promise<unknown>;
  saveMonthlyEvaluation(input: {
    actorUserId: string; branchId: string; staffId: string; evaluationMonth: string; evaluatorName?: string | null;
    status: z.infer<typeof monthlyEvaluationStatus>;
    scores: Array<{ section: string; factor_key: string; factor_label: string; rating: number | null; comment?: string | null }>;
  }): Promise<unknown>;
  getMonthlyEvaluationBatch?(input: {
    actorUserId: string;
    branchId: string;
    operationalTeamId: string;
    evaluationMonth: string;
  }): Promise<unknown>;
  finalizeMonthlyEvaluationBatch?(input: {
    actorUserId: string;
    branchId: string;
    operationalTeamId: string;
    evaluationMonth: string;
  }): Promise<unknown>;
  listMonthlyEvaluationFactors?(): Promise<unknown>;
  listPurchaseLogs(actorUserId: string, branchId: string): Promise<unknown>;
  listSupervisorPurchaseRequests?(actorUserId: string, branchId: string): Promise<unknown>;
  createSupervisorPurchaseRequest?(input: {
    actorUserId: string;
    branchId: string;
    idempotencyKey: string;
    category: z.infer<typeof purchaseRequestCategory>;
    notes?: string | null;
    items: Array<{ name: string; quantity: string | number; unit?: string | null; notes?: string | null }>;
  }): Promise<unknown>;
  uploadSupervisorPurchaseRequestProductPhoto?(input: {
    actorUserId: string;
    branchId: string;
    requestId: string;
    itemId: string;
    photo: { bytes: Buffer; mimeType: z.infer<typeof purchaseRequestProductPhotoMime>; originalName: string };
  }): Promise<unknown>;
  removeSupervisorPurchaseRequestProductPhoto?(input: {
    actorUserId: string;
    branchId: string;
    requestId: string;
    itemId: string;
  }): Promise<unknown>;
  listPurchasingPurchaseRequests?(input: {
    actorUserId: string;
    organizationId: string;
    status?: z.infer<typeof purchaseRequestStatus> | null;
  }): Promise<unknown>;
  setPurchasingPurchaseRequestStatus?(input: {
    actorUserId: string;
    organizationId: string;
    requestId: string;
    status: Extract<z.infer<typeof purchaseRequestStatus>, "processing" | "purchased">;
    purchaseDetails?: PurchaseRequestPurchaseDetailInput[] | null;
  }): Promise<unknown>;
  cancelPurchasingPurchaseRequest?(input: {
    actorUserId: string;
    organizationId: string;
    requestId: string;
  }): Promise<unknown>;
  savePurchasingPurchaseRequestDetails?(input: {
    actorUserId: string;
    organizationId: string;
    requestId: string;
    purchaseDetails: PurchaseRequestPurchaseDetailInput[];
  }): Promise<unknown>;
  listPurchasingPurchaseLogs?(input: {
    actorUserId: string;
    organizationId: string;
    branchId?: string;
    paymentStatus?: z.infer<typeof purchaseLogPaymentStatus>;
    dateFrom?: string;
    dateTo?: string;
    search?: string;
  }): Promise<unknown>;
  createPurchasingPurchaseLogReceiptReadUrl?(input: { actorUserId: string; organizationId: string; purchaseLogId: string }): Promise<unknown>;
  createPurchasingPurchaseRequestProductPhotoReadUrl?(input: { actorUserId: string; organizationId: string; requestId: string; itemId: string }): Promise<unknown>;
  createPurchasingPurchaseRequestAttachmentReadUrl?(input: { actorUserId: string; organizationId: string; requestId: string; itemId: string; attachmentId: string }): Promise<unknown>;
  createPurchaseLogReceiptReadUrl?(input: { actorUserId: string; purchaseLogId: string }): Promise<unknown>;
  createManagedPurchaseLogReceiptReadUrl?(input: { actorUserId: string; organizationId: string; purchaseLogId: string }): Promise<unknown>;
  createPurchaseLog(input: {
    actorUserId: string;
    branchId: string;
    payload: {
      category: z.infer<typeof purchaseLogCategory>;
      item_name: string;
      quantity: string | number;
      amount?: string | number;
      before_tax_amount?: string | number;
      tax_amount?: string | number;
      vendor_name?: string | null;
      purchase_date: string;
      notes?: string | null;
      payment_status?: "unpaid" | "reimbursed";
      invoice_number?: string | null;
    };
    invoice?: { bytes: Buffer; mimeType: z.infer<typeof purchaseInvoiceMime>; originalName: string } | null;
  }): Promise<unknown>;
  updatePurchaseLogPaymentStatus(input: {
    actorUserId: string;
    branchId: string;
    purchaseLogId: string;
    paymentStatus: "unpaid" | "reimbursed";
    reimbursementNote?: string | null;
    reimbursementPaidByName?: string | null;
  }): Promise<unknown>;
  updatePurchaseLog?(input: {
    actorUserId: string;
    branchId: string;
    purchaseLogId: string;
    expectedRevision: number;
    correctionReason: string;
    payload: {
      category: z.infer<typeof purchaseLogCategory>;
      item_name: string;
      quantity: string | number;
      amount?: string | number;
      before_tax_amount?: string | number;
      tax_amount?: string | number;
      vendor_name?: string | null;
      purchase_date: string;
      invoice_number?: string | null;
      notes?: string | null;
    };
  }): Promise<unknown>;
  softDeletePurchaseLog?(input: {
    actorUserId: string;
    branchId: string;
    purchaseLogId: string;
    expectedRevision: number;
    deleteReason: "duplicate" | "wrong_entry" | "purchase_cancelled" | "other";
    deleteReasonNote?: string | null;
  }): Promise<unknown>;
  listSupplierReceivings(actorUserId: string, branchId: string, filters?: { dateFrom?: string | null; dateTo?: string | null }): Promise<unknown>;
  createSupplierReceivingPhotoReadUrl?(input: { actorUserId: string; supplierReceivingId: string }): Promise<unknown>;
  createManagedSupplierReceivingPhotoReadUrl?(input: { actorUserId: string; organizationId: string; supplierReceivingId: string }): Promise<unknown>;
  listBranchSuppliers(actorUserId: string, branchId: string): Promise<unknown>;
  createBranchSupplier(input: {
    actorUserId: string;
    branchId: string;
    supplierNameEn: string;
    supplierNameAr?: string | null;
  }): Promise<unknown>;
  createSupplierReceiving(input: {
    actorUserId: string;
    branchId: string;
    payload: {
      category: z.infer<typeof supplierReceivingCategory>;
      supplier_name_en?: string | null;
      supplier_name_ar?: string | null;
      supplier_id?: string | null;
      piv_pos?: string | null;
      quantity: string | number;
      unit: string;
      notes?: string | null;
    };
    photo?: { bytes: Buffer; mimeType: z.infer<typeof supplierReceivingPhotoMime>; originalName: string } | null;
  }): Promise<unknown>;
  listSupervisorMaintenanceIssues(actorUserId: string, branchId: string, contract?: "legacy" | "phase1"): Promise<unknown>;
  createSupervisorMaintenanceIssue(input: {
    actorUserId: string;
    branchId: string;
    idempotencyKey?: string | null;
    payload: {
      title: string;
      category: z.infer<typeof maintenanceIssueCategory>;
      priority: z.infer<typeof maintenanceIssuePriority>;
      description?: string | null;
      location?: string | null;
      responsible_person_name?: string | null;
    };
    photo?: { bytes: Buffer; mimeType: z.infer<typeof maintenanceIssuePhotoMime>; originalName: string } | null;
    photos?: Array<{ bytes: Buffer; mimeType: z.infer<typeof maintenanceIssuePhotoMime>; originalName: string }> | null;
    contract?: "legacy" | "phase1";
    diagnostics?: MaintenanceSubmitDiagnostics;
  }): Promise<unknown>;
  createManagerOfficeMaintenanceIssue?(input: {
    actorUserId: string;
    organizationId: string;
    idempotencyKey?: string | null;
    payload: {
      title: string;
      category: z.infer<typeof maintenanceIssueCategory>;
      priority: z.infer<typeof maintenanceIssuePriority>;
      description?: string | null;
      location?: string | null;
      responsible_person_name?: string | null;
    };
    photo?: { bytes: Buffer; mimeType: z.infer<typeof maintenanceIssuePhotoMime>; originalName: string } | null;
    photos?: Array<{ bytes: Buffer; mimeType: z.infer<typeof maintenanceIssuePhotoMime>; originalName: string }> | null;
    contract?: "legacy" | "phase1";
  }): Promise<unknown>;
  listMaintenanceIssues(input: { actorUserId?: string | null; accessUserId?: string | null; organizationId?: string | null; contract?: "legacy" | "phase1"; timingCollector?: MaintenanceIssuesStageTiming }): Promise<unknown>;
  updateMaintenanceIssue(input: {
    actorUserId?: string | null;
    accessUserId?: string | null;
    issueId: string;
    status: z.infer<typeof maintenanceIssueStatus>;
    note?: string | null;
    responsiblePersonName?: string | null;
    repairPhoto?: { bytes: Buffer; mimeType: z.infer<typeof maintenanceIssuePhotoMime>; originalName: string } | null;
    repairPhotos?: Array<{ bytes: Buffer; mimeType: z.infer<typeof maintenanceIssuePhotoMime>; originalName: string }> | null;
    diagnostics?: MaintenanceSubmitDiagnostics;
  } & ({
    contract: "phase1";
    expectedRevision: number;
    plannedRepairDate?: string | null;
    plannedRepairChangeReason?: string | null;
  } | {
    contract: "legacy";
    expectedRevision?: never;
    plannedRepairDate?: never;
    plannedRepairChangeReason?: never;
  })): Promise<unknown>;
  listMaintenancePurchases(actorUserId: string, issueId: string): Promise<unknown>;
  listMaintenancePurchaseBranches?(input:{actorUserId:string}):Promise<unknown>;
  createMaintenancePurchase(input: { actorUserId:string; issueId?:string|null; idempotencyKey?:string|null; payload:CanonicalMaintenancePurchasePayload; receipts?:Array<{bytes:Buffer;mimeType:z.infer<typeof maintenancePurchaseReceiptMime>;originalName:string}>|null; diagnostics?:MaintenancePurchaseDiagnostics }): Promise<unknown>;
  reimburseMaintenancePurchase(input:{actorUserId:string;purchaseId:string;reimbursementNote?:string|null}):Promise<unknown>;
  listMaintenancePurchaseHistory?(input:{actorUserId:string;purchaseType:z.infer<typeof maintenancePurchaseType>}):Promise<unknown>;
  listMaintenancePurchaseHistoryPage?(input:{actorUserId:string;purchaseType:"issue"|"general"|"all";page:number;pageSize:number}):Promise<unknown>;
  listManagedMaintenancePurchases?(input:{actorUserId:string;organizationId:string;branchId?:string;issueStatus?:z.infer<typeof maintenanceIssueStatus>;paymentStatus?:z.infer<typeof purchaseLogPaymentStatus>;vendor?:string;dateFrom?:string;dateTo?:string;purchaseType?:z.infer<typeof maintenancePurchaseType>}):Promise<unknown>;
  createManagedMaintenancePurchaseReceiptReadUrl?(input:{actorUserId:string;organizationId:string;purchaseId:string;attachmentId?:string|null}):Promise<unknown>;
  getManagedOperationsSummary?(input:{actorUserId:string;organizationId:string;branchId?:string;month:string}):Promise<unknown>;
  listManagedStaff(input: {
    actorUserId: string; organizationId: string; page: number; pageSize: number;
    search?: string; branchId?: string; supervisorUserId?: string;
    role?: OperationalRole; employmentStatus?: "active" | "inactive"; date?: string;
  }): Promise<unknown>;
  listManagedEmployeeTeam?(input: { actorUserId: string; organizationId: string; branchId?: string; month: string; includeLeftCompanyDate?: boolean }): Promise<unknown>;
  listManagedPeopleDirectory?(input: { actorUserId: string; organizationId: string; branchId?: string; month: string; search?: string; code?: string; includeSupervisorHealthCards?: boolean; includeLeftCompanyDate?: boolean }): Promise<unknown>;
  startManagedOperationalStaffSupervisorTraining?(input:{actorUserId:string;organizationId:string;staffId:string}):Promise<unknown>;
  cancelManagedOperationalStaffSupervisorTraining?(input:{actorUserId:string;organizationId:string;staffId:string}):Promise<unknown>;
  getManagedOperationalStaffSupervisorTrainingPromotionState?(input:{actorUserId:string;organizationId:string;staffId:string}):Promise<unknown>;
  promoteManagedOperationalStaffSupervisorTraining?(input:{actorUserId:string;organizationId:string;staffId:string;newSupervisorUserId:string;fullName:string;fullNameAr?:string|null;branchId:string}):Promise<unknown>;
  getManagedAnnualEvaluationWorkspace?(input:{actorUserId:string;organizationId:string;evaluationYear:number;branchId?:string;subjectType?:"supervisor"|"training_supervisor"|"employee";subjectId?:string;state?:"draft"|"submitted"}):Promise<unknown>;
  getManagedAnnualEvaluationDetail?(input:{actorUserId:string;organizationId:string;evaluationId:string}):Promise<unknown>;
  saveManagedAnnualEvaluationDraft?(input:{actorUserId:string;organizationId:string;branchId:string;evaluationYear:number;subjectType:"supervisor"|"training_supervisor"|"employee";subjectId:string;expectedRevision:number;scores:AnnualEvaluationScore[]}):Promise<unknown>;
  submitManagedAnnualEvaluation?(input:{actorUserId:string;organizationId:string;evaluationId:string;expectedRevision:number}):Promise<unknown>;
  getManagedMonthlySupervisorEvaluationWorkspace?(input:{actorUserId:string;organizationId:string;evaluationMonth:string}):Promise<unknown>;
  getManagedMonthlySupervisorEvaluationDetail?(input:{actorUserId:string;organizationId:string;evaluationId:string}):Promise<unknown>;
  saveManagedMonthlySupervisorEvaluationDraft?(input:{actorUserId:string;organizationId:string;supervisorUserId:string;evaluationMonth:string;expectedRevision:number;scores:MonthlySupervisorEvaluationScoreInput[]}):Promise<unknown>;
  submitManagedMonthlySupervisorEvaluation?(input:{actorUserId:string;organizationId:string;evaluationId:string;expectedRevision:number}):Promise<unknown>;
  listManagedPurchaseLogs?(input: { actorUserId: string; organizationId: string; branchId?: string; category?: z.infer<typeof purchaseLogCategory>; paymentStatus?: z.infer<typeof purchaseLogPaymentStatus>; dateFrom?: string; dateTo?: string }): Promise<unknown>;
  listManagedSupplierReceivings?(input: { actorUserId: string; organizationId: string; branchId?: string; category?: z.infer<typeof supplierReceivingCategory>; supplierId?: string; dateFrom?: string; dateTo?: string }): Promise<unknown>;
  listManagedMaintenanceIssues?(input: { actorUserId: string; organizationId: string; branchId?: string; status?: z.infer<typeof maintenanceIssueStatus>; priority?: z.infer<typeof maintenanceIssuePriority>; category?: z.infer<typeof maintenanceIssueCategory>; dateFrom?: string; dateTo?: string; contract?: "legacy" | "phase1" }): Promise<unknown>;
  checkMaintenancePaginationReadiness?(): Promise<{
    ready: boolean;
    reason?: "missing_rpc" | "database_unavailable";
    missingRpcs?: string[];
  }>;
  listMaintenanceIssuesPage?(input: {
    actorUserId?: string | null;
    accessUserId?: string | null;
    organizationId?: string | null;
    branchId?: string | null;
    locationScope?: z.infer<typeof maintenanceIssueLocationScope> | null;
    status?: z.infer<typeof maintenanceIssueStatus> | null;
    priority?: z.infer<typeof maintenanceIssuePriority> | null;
    category?: z.infer<typeof maintenanceIssueCategory> | null;
    search?: string | null;
    dateFrom?: string | null;
    dateTo?: string | null;
    cursorCreatedAt?: string | null;
    cursorId?: string | null;
    pageSize?: number;
    includeCounts?: boolean;
  }): Promise<unknown>;
  listSupervisorMaintenanceIssuesPage?(input: {
    actorUserId: string;
    branchId: string;
    status?: z.infer<typeof maintenanceIssueStatus> | null;
    priority?: z.infer<typeof maintenanceIssuePriority> | null;
    category?: z.infer<typeof maintenanceIssueCategory> | null;
    search?: string | null;
    dateFrom?: string | null;
    dateTo?: string | null;
    cursorCreatedAt?: string | null;
    cursorId?: string | null;
    pageSize?: number;
    includeCounts?: boolean;
  }): Promise<unknown>;
  listManagedMaintenanceIssuesPage?(input: {
    actorUserId: string;
    organizationId: string;
    branchId?: string | null;
    locationScope?: z.infer<typeof maintenanceIssueLocationScope> | null;
    status?: z.infer<typeof maintenanceIssueStatus> | null;
    priority?: z.infer<typeof maintenanceIssuePriority> | null;
    category?: z.infer<typeof maintenanceIssueCategory> | null;
    search?: string | null;
    dateFrom?: string | null;
    dateTo?: string | null;
    cursorCreatedAt?: string | null;
    cursorId?: string | null;
    pageSize?: number;
    includeCounts?: boolean;
  }): Promise<unknown>;
  getMaintenanceIssueDetail?(input: {
    actorUserId?: string | null;
    accessUserId?: string | null;
    organizationId?: string | null;
    issueId: string;
  }): Promise<unknown>;
  getSupervisorMaintenanceIssueDetail?(input: {
    actorUserId: string;
    branchId: string;
    issueId: string;
  }): Promise<unknown>;
  getManagedMaintenanceIssueDetail?(input: {
    actorUserId: string;
    organizationId: string;
    issueId: string;
  }): Promise<unknown>;
  createMaintenanceIssueAttachmentReadUrl?(input: {
    actorUserId?: string | null;
    accessUserId?: string | null;
    organizationId?: string | null;
    issueId: string;
    attachmentId: string;
  }): Promise<unknown>;
  createSupervisorMaintenanceIssueAttachmentReadUrl?(input: {
    actorUserId: string;
    branchId: string;
    issueId: string;
    attachmentId: string;
  }): Promise<unknown>;
  createManagedMaintenanceIssueAttachmentReadUrl?(input: {
    actorUserId: string;
    organizationId: string;
    issueId: string;
    attachmentId: string;
  }): Promise<unknown>;
  listManagedTeams(actorUserId: string, organizationId: string): Promise<unknown>;
  listEligibleSupervisors(actorUserId: string, organizationId: string, branchId: string): Promise<unknown>;
};

const nonPersistentAuth = {
  autoRefreshToken: false,
  detectSessionInUrl: false,
  persistSession: false,
} as const;

export function createOperationalAdmin(
  url: string,
  secretKey: string,
  clientOverride?: ReturnType<typeof createClient<any>>,
): OperationalAdmin {
  const client = clientOverride ?? createClient(url, secretKey, { auth: nonPersistentAuth });
  const purchaseInvoiceStorage = client.storage.from(PURCHASE_INVOICE_BUCKET);
  const supplierReceivingPhotoStorage = client.storage.from(SUPPLIER_RECEIVING_PHOTO_BUCKET);
  const maintenanceReceiptStorage = client.storage.from("maintenance-purchase-receipts");
  const purchaseRequestAttachmentStorage = client.storage.from("purchase-request-attachments");
  const purchaseRequestProductPhotoStorage = client.storage.from(PURCHASE_REQUEST_PRODUCT_PHOTO_BUCKET);
  const maintenanceIssuePhotoStorage = client.storage.from(MAINTENANCE_ISSUE_PHOTO_BUCKET);
  function safeMaintenancePurchaseDiagnosticCode(value: string | null | undefined) {
    if (!value) return null;
    return /^(?:PGRST\d{3}|[0-9A-Z]{5}|[1-5]\d{2})$/.test(value) ? value : null;
  }
  function emitMaintenancePurchaseDiagnostic(diagnostics: MaintenancePurchaseDiagnostics | undefined, event: { stage: MaintenancePurchaseDiagnosticStage; outcome: MaintenancePurchaseDiagnosticOutcome; safeErrorCategory?: MaintenancePurchaseDiagnosticErrorCategory; safeCode?: string | null; undefinedObjectKind?: "function" | "operator" | null; undefinedIdentity?: string | null; durationMs?: number }) {
    const safeCode = safeMaintenancePurchaseDiagnosticCode(event.safeCode);
    const undefinedObject = safeCode === "42883" && event.undefinedObjectKind && event.undefinedIdentity
      ? { undefinedObjectKind: event.undefinedObjectKind, undefinedIdentity: event.undefinedIdentity }
      : null;
    diagnostics?.log?.({
      requestId: diagnostics.requestId ?? null,
      stage: event.stage,
      outcome: event.outcome,
      safeErrorCategory: event.safeErrorCategory,
      safeCode,
      undefinedObjectKind: undefinedObject?.undefinedObjectKind ?? null,
      undefinedIdentity: undefinedObject?.undefinedIdentity ?? null,
      durationMs: event.durationMs,
    });
  }
  function startMaintenancePurchaseDiagnosticStage(diagnostics: MaintenancePurchaseDiagnostics | undefined, stage: MaintenancePurchaseDiagnosticStage) {
    const startedAt = performance.now();
    let completed = false;
    emitMaintenancePurchaseDiagnostic(diagnostics, { stage, outcome: "start" });
    return (outcome: Exclude<MaintenancePurchaseDiagnosticOutcome, "start">, safeErrorCategory?: MaintenancePurchaseDiagnosticErrorCategory, safeCode?: string | null, undefinedObject?: MaintenanceUndefinedObjectIdentity | null) => {
      if (completed) return;
      completed = true;
      emitMaintenancePurchaseDiagnostic(diagnostics, {
        stage,
        outcome,
        safeErrorCategory,
        safeCode,
        undefinedObjectKind: undefinedObject?.undefinedObjectKind ?? null,
        undefinedIdentity: undefinedObject?.undefinedIdentity ?? null,
        durationMs: Math.round((performance.now() - startedAt) * 100) / 100,
      });
    };
  }
  function maintenanceSubmitSafeCategory(code: string | null | undefined, fallback: MaintenanceSubmitSafeCategory): MaintenanceSubmitSafeCategory {
    if (code === "40001" || code === "PT409") return "stale_revision";
    if (code === "23505") return "unique_conflict";
    if (code === "23514") return "validation_check";
    if (code === "55000") return "lifecycle_conflict";
    if (code === "22023") return "invalid_transition";
    if (code === "42501") return "authorization";
    return fallback;
  }
  function startMaintenanceSubmitDiagnosticStage(diagnostics: MaintenanceSubmitDiagnostics | undefined, stage: MaintenanceSubmitDiagnosticStage) {
    const startedAt = performance.now();
    let completed = false;
    diagnostics?.log?.({ requestId: diagnostics.requestId ?? null, action: diagnostics.action, expectedRevision: diagnostics.expectedRevision, stage, outcome: "start", safeCode: null, undefinedObjectKind: null, undefinedIdentity: null });
    return (outcome: Exclude<MaintenancePurchaseDiagnosticOutcome, "start">, safeCategory?: MaintenanceSubmitSafeCategory, safeCode?: string | null, undefinedObject?: MaintenanceUndefinedObjectIdentity | null) => {
      if (completed) return;
      completed = true;
      const boundedCode = safeMaintenancePurchaseDiagnosticCode(safeCode);
      const boundedUndefinedObject = boundedCode === "42883" ? undefinedObject : null;
      diagnostics?.log?.({
        requestId: diagnostics.requestId ?? null,
        action: diagnostics.action,
        expectedRevision: diagnostics.expectedRevision,
        stage,
        outcome,
        safeCategory,
        safeCode: boundedCode,
        undefinedObjectKind: boundedUndefinedObject?.undefinedObjectKind ?? null,
        undefinedIdentity: boundedUndefinedObject?.undefinedIdentity ?? null,
        durationMs: Math.round((performance.now() - startedAt) * 100) / 100,
      });
    };
  }
  function throwMappedRpcError(error: { code?: string | null; message?: string | null }): never {
    if (error.code === "23505" && /employee code/i.test(error.message ?? "")) {
      throw new OperationalDuplicateStaffCodeError();
    }
    if (error.code === "23505" && /equipment[_ ]code/i.test(error.message ?? "")) {
      throw new OperationalDuplicateColdStorageEquipmentCodeError();
    }
    if (error.code === "23505" && /employee team already assigned|employee team primary supervisor conflict/i.test(error.message ?? "")) {
      throw new OperationalTeamAlreadyAssignedError();
    }
    if (error.code === "23505" && /employee team already exists/i.test(error.message ?? "")) {
      throw new OperationalTeamNameConflictError();
    }
    if (error.code === "23505" && /employee team idempotency conflict/i.test(error.message ?? "")) {
      throw new OperationalIdempotencyConflictError();
    }
    if (error.code === "23514" && /(?:annual|monthly) evaluation incomplete/i.test(error.message ?? "")) {
      throw new OperationalInputError();
    }
    if (error.code === "23514" && /destination team hygiene already submitted/i.test(error.message ?? "")) {
      throw new OperationalHygieneSubmittedError();
    }
    if (error.code && ["23505", "23514", "40001", "PT409", "55000"].includes(error.code)) {
      throw new OperationalConflictError();
    }
    if (error.code === "22023") throw new OperationalInputError();
    if (error.code === "42501") throw new OperationalAccessError();
    if (error.code === "PGRST202" || error.code === "42883" || /could not find the function|schema cache/i.test(error.message ?? "")) {
      throw new RpcSignatureMissingError();
    }
    throw new AdminOperationError();
  }
  async function rpc(name: string, input: Record<string, unknown>, options?: { onError?: (error: { code?: string | null; message?: string | null }) => void }) {
    const result = await client.rpc(name, input);
    if (result.error) {
      if (name === "create_supervisor_cold_storage_equipment") emitCreateColdStorageEquipmentDiagnostic(result.error);
      options?.onError?.({ code: result.error.code, message: result.error.message });
      throwMappedRpcError(result.error);
    }
    if (!Array.isArray(result.data)) throw new AdminOperationError();
    return result.data;
  }
  async function rpcObject(name: string, input: Record<string, unknown>, options?: { allowNullable?: boolean }) {
    const result = await client.rpc(name, input);
    if (result.error) {
      throwMappedRpcError(result.error);
    }
    if (options?.allowNullable && (result.data === null || result.data === undefined)) {
      return null;
    }
    if (typeof result.data !== "object" || result.data === null || Array.isArray(result.data)) throw new AdminOperationError();
    return result.data;
  }
  async function applyDueScheduledTeamMoves(scope: { branchId?: string; organizationId?: string }) {
    try {
      await rpc("apply_due_operational_staff_team_moves", {
        target_branch_id: scope.branchId ?? null,
        target_organization_id: scope.organizationId ?? null,
      });
    } catch (error) {
      if (!(error instanceof RpcSignatureMissingError)) throw error;
    }
    try {
      await rpc("apply_due_operational_staff_branch_transfers", {
        target_branch_id: scope.branchId ?? null,
        target_organization_id: scope.organizationId ?? null,
      });
    } catch (error) {
      if (!(error instanceof RpcSignatureMissingError)) throw error;
    }
  }
  async function resolveDailyAuditGrantBranchScope(actorUserId:string,branchId:string){
    const activeScope=z.array(z.object({timezone:z.string().min(1).max(100)}).strict()).length(1).parse(await rpc("get_supervisor_branch_timezone",{
      actor_user_id:actorUserId,target_branch_id:branchId,
    }));
    const branches=z.array(z.object({id:uuid,organization_id:uuid}).passthrough()).max(200).parse(await rpc("list_supervised_branches",{
      actor_user_id:actorUserId,
    }));
    const branch=branches.find((row)=>row.id===branchId);
    if(!branch||activeScope.length!==1)return null;
    return {branch_id:branch.id,organization_id:branch.organization_id,active:true,organization_active:true};
  }
  async function resolveDailyAuditManualAccessUser(actorUserId:string,branchId:string,accessUserId:string){
    const credentials=z.array(z.object({
      organization_id:uuid,access_user_id:uuid,display_name:z.string().min(1).max(120),credential_version:uuid,
    }).passthrough()).max(100).parse(await rpc("get_daily_audit_access_user_credentials",{
      actor_user_id:actorUserId,target_branch_id:branchId,
    }));
    const credential=credentials.find((row)=>row.access_user_id===accessUserId);
    if(!credential)return null;
    return {id:credential.access_user_id,organization_id:credential.organization_id,display_name:credential.display_name,active:true,credential_version:credential.credential_version};
  }
  function inspectSupplierReceivingPhoto(bytes: Buffer, declaredMime: string) {
    if (bytes.length === 0 || bytes.length > MAX_SUPPLIER_RECEIVING_PHOTO_BYTES) throw new AdminOperationError();
    const mime = supplierReceivingPhotoMime.safeParse(declaredMime.toLowerCase());
    if (!mime.success) throw new AdminOperationError();
    const jpeg = bytes.length >= 4 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff && bytes.at(-2) === 0xff && bytes.at(-1) === 0xd9;
    const pngSignature = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    const png = bytes.length >= 33 && bytes.subarray(0, 8).equals(pngSignature) && bytes.subarray(12, 16).toString("ascii") === "IHDR" && bytes.subarray(bytes.length - 8, bytes.length - 4).toString("ascii") === "IEND";
    const webp = bytes.length >= 20 && bytes.subarray(0, 4).toString("ascii") === "RIFF" && bytes.subarray(8, 12).toString("ascii") === "WEBP" && bytes.readUInt32LE(4) === bytes.length - 8;
    const detected = jpeg ? { mime: "image/jpeg" as const, extension: "jpg" as const } : png ? { mime: "image/png" as const, extension: "png" as const } : webp ? { mime: "image/webp" as const, extension: "webp" as const } : null;
    if (!detected || detected.mime !== mime.data) throw new AdminOperationError();
    return detected;
  }
  function inspectMaintenanceIssuePhoto(bytes: Buffer, declaredMime: string) {
    if (bytes.length === 0 || bytes.length > MAX_MAINTENANCE_ISSUE_PHOTO_BYTES) throw new AdminOperationError();
    const mime = maintenanceIssuePhotoMime.safeParse(declaredMime.toLowerCase());
    if (!mime.success) throw new AdminOperationError();
    const jpeg = bytes.length >= 4 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff && bytes.at(-2) === 0xff && bytes.at(-1) === 0xd9;
    const pngSignature = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    const png = bytes.length >= 33 && bytes.subarray(0, 8).equals(pngSignature) && bytes.subarray(12, 16).toString("ascii") === "IHDR" && bytes.subarray(bytes.length - 8, bytes.length - 4).toString("ascii") === "IEND";
    const webp = bytes.length >= 20 && bytes.subarray(0, 4).toString("ascii") === "RIFF" && bytes.subarray(8, 12).toString("ascii") === "WEBP" && bytes.readUInt32LE(4) === bytes.length - 8;
    const detected = jpeg ? { mime: "image/jpeg" as const, extension: "jpg" as const } : png ? { mime: "image/png" as const, extension: "png" as const } : webp ? { mime: "image/webp" as const, extension: "webp" as const } : null;
    if (!detected || detected.mime !== mime.data) throw new AdminOperationError();
    return detected;
  }
  function safeFileName(value: string, extension: string, fallback = "invoice") {
    const base = value.trim().split(/[\\/]/u).pop()?.replace(/\.[^.]+$/u, "") ?? fallback;
    const cleaned = base.toLowerCase().replace(/[^a-z0-9._-]+/gu, "-").replace(/^-+|-+$/gu, "").slice(0, 80) || fallback;
    return `${cleaned}.${extension}`;
  }
  function safeOriginalFileName(value: string, fallback = "receipt") {
    return value.trim().split(/[\\/]/u).pop()?.replace(/[\u0000-\u001f\u007f]/gu, "").trim().slice(0, 180) || fallback;
  }
  async function signPurchaseInvoice(path: string | null) {
    if (!path) return null;
    try {
      const result = await purchaseInvoiceStorage.createSignedUrl(path, PURCHASE_INVOICE_SIGNED_URL_SECONDS);
      return result.error || !result.data?.signedUrl ? null : result.data.signedUrl;
    } catch {
      return null;
    }
  }
  async function signSupplierReceivingPhoto(path: string | null) {
    if (!path) return null;
    try {
      const result = await supplierReceivingPhotoStorage.createSignedUrl(path, SUPPLIER_RECEIVING_PHOTO_SIGNED_URL_SECONDS);
      return result.error || !result.data?.signedUrl ? null : result.data.signedUrl;
    } catch {
      return null;
    }
  }
  async function assertSupervisorBranchAccess(actorUserId: string, branchId: string) {
    z.array(z.object({ timezone: z.string().min(1).max(100) }).strict()).length(1).parse(await rpc("get_supervisor_branch_timezone", {
      actor_user_id: actorUserId,
      target_branch_id: branchId,
    }));
  }
  async function signStoragePathsBatch(
    storage: {
      createSignedUrls: (
        paths: string[],
        expiresIn: number,
      ) => PromiseLike<{
        data: Array<{ error: string | null; path: string | null; signedUrl: string | null }> | null;
        error: unknown;
      }>;
    },
    paths: readonly string[],
    expiresInSeconds: number,
  ): Promise<Map<string, string | null>> {
    const signedByPath = new Map<string, string | null>();
    const uniquePaths: string[] = [];
    const seen = new Set<string>();
    for (const rawPath of paths) {
      if (!rawPath || rawPath.trim().length === 0) continue;
      if (seen.has(rawPath)) continue;
      seen.add(rawPath);
      uniquePaths.push(rawPath);
      signedByPath.set(rawPath, null);
    }
    if (uniquePaths.length === 0) return signedByPath;

    const batches: string[][] = [];
    for (let i = 0; i < uniquePaths.length; i += DEFAULT_STORAGE_SIGNING_BATCH_SIZE) {
      batches.push(uniquePaths.slice(i, i + DEFAULT_STORAGE_SIGNING_BATCH_SIZE));
    }

    await mapWithBoundedConcurrency(
      batches,
      DEFAULT_STORAGE_SIGNING_CONCURRENCY,
      async (batch) => {
        try {
          const result = await storage.createSignedUrls(batch, expiresInSeconds);
          if (result.error || !Array.isArray(result.data)) return;
          for (const entry of result.data) {
            if (!entry.error && entry.path && entry.signedUrl && signedByPath.has(entry.path)) {
              signedByPath.set(entry.path, entry.signedUrl);
            }
          }
        } catch {
          /* Preserve attachment metadata with url=null on batch signing failure; never fall back to per-object signing. */
        }
      },
    );
    return signedByPath;
  }
  async function signMaintenanceReceipt(path:string|null){if(!path)return null;try{const result=await maintenanceReceiptStorage.createSignedUrl(path,PURCHASE_INVOICE_SIGNED_URL_SECONDS);return result.error||!result.data?.signedUrl?null:result.data.signedUrl;}catch{return null;}}
  async function signPurchaseRequestAttachment(path:string|null){if(!path)return null;try{const result=await purchaseRequestAttachmentStorage.createSignedUrl(path,PURCHASE_INVOICE_SIGNED_URL_SECONDS);return result.error||!result.data?.signedUrl?null:result.data.signedUrl;}catch{return null;}}
  async function signPurchaseRequestProductPhoto(path:string|null){if(!path)return null;try{const result=await purchaseRequestProductPhotoStorage.createSignedUrl(path,PURCHASE_REQUEST_PRODUCT_PHOTO_SIGNED_URL_SECONDS);return result.error||!result.data?.signedUrl?null:result.data.signedUrl;}catch{return null;}}
  async function signMaintenanceIssuePhoto(path:string|null){if(!path)return null;try{const result=await maintenanceIssuePhotoStorage.createSignedUrl(path,MAINTENANCE_ISSUE_PHOTO_SIGNED_URL_SECONDS);return result.error||!result.data?.signedUrl?null:result.data.signedUrl;}catch{return null;}}
  async function uploadPurchaseRequestProductPhotoObject(input:{organizationId:string;branchId:string;requestId:string;itemId:string;photo:{bytes:Buffer;mimeType:z.infer<typeof purchaseRequestProductPhotoMime>;originalName:string}}){
    const inspected=inspectPurchaseRequestProductPhoto(input.photo.bytes,input.photo.mimeType);
    const originalName=safeOriginalFileName(input.photo.originalName,`product-photo.${inspected.extension}`);
    const path=`${input.organizationId}/${input.branchId}/purchase-requests/${input.requestId}/items/${input.itemId}/${randomUUID()}.${inspected.extension}`;
    const upload=await purchaseRequestProductPhotoStorage.upload(path,input.photo.bytes,{contentType:inspected.mime,upsert:false,metadata:{byteSize:String(input.photo.bytes.length),mimeType:inspected.mime,originalName}});
    if(upload.error)throw new AdminOperationError();
    return{storage_path:path,original_filename:originalName,mime_type:inspected.mime,size_bytes:input.photo.bytes.length};
  }
  async function cleanupPurchaseRequestProductPhotoPaths(paths:string[]){
    const unique=[...new Set(paths.filter(Boolean))];
    if(unique.length===0)return;
    try{
      const result=await purchaseRequestProductPhotoStorage.remove(unique);
      if(result.error)console.warn("PURCHASE_REQUEST_PRODUCT_PHOTO_CLEANUP_FAILED",{count:unique.length});
    }catch{console.warn("PURCHASE_REQUEST_PRODUCT_PHOTO_CLEANUP_FAILED",{count:unique.length});}
  }
  async function uploadPurchaseRequestAttachment(input:{organizationId:string;requestId:string;itemId:string;attachment:{id?:string;bytes:Buffer;mimeType:z.infer<typeof purchaseInvoiceMime>;originalName:string};position:number}){
    const inspected=inspectMaintenancePurchaseReceipt(input.attachment.bytes,input.attachment.mimeType);
    const originalName=safeOriginalFileName(input.attachment.originalName,`receipt-${input.position}.${inspected.extension}`);
    const attachmentId=input.attachment.id??randomUUID();
    const storageName=`${attachmentId}-${safeFileName(input.attachment.originalName,inspected.extension,`receipt-${input.position}`)}`;
    const path=`purchasing/${input.organizationId}/requests/${input.requestId}/items/${input.itemId}/${storageName}`;
    const upload=await purchaseRequestAttachmentStorage.upload(path,input.attachment.bytes,{contentType:inspected.mime,upsert:false,metadata:{byteSize:String(input.attachment.bytes.length),mimeType:inspected.mime,originalName}});
    if(upload.error)throw new AdminOperationError();
    return{id:attachmentId,storage_path:path,original_filename:originalName,mime_type:inspected.mime,size_bytes:input.attachment.bytes.length,position:input.position};
  }
  const purchaseRequestExistingAttachmentRow=z.object({
    id:uuid,
    purchase_request_item_attachments:z.array(z.object({
      id:uuid,
      storage_path:z.string().min(1),
      original_filename:optionalStaffText,
      mime_type:purchaseInvoiceMime.nullable(),
      size_bytes:z.union([z.number(),z.string()]).nullable(),
      position:z.number().int().min(1).max(3),
    }).strict()).default([]),
  }).strict();
  async function listExistingPurchaseRequestAttachments(input:{requestId:string;itemIds:string[]}){
    if(input.itemIds.length===0)return new Map<string,Array<{id:string;storage_path:string;original_filename:string|null;mime_type:z.infer<typeof purchaseInvoiceMime>|null;size_bytes:number|null;position:number}>>();
    const result=await client
      .from("purchase_request_items")
      .select("id,purchase_request_item_attachments(id,storage_path,original_filename,mime_type,size_bytes,position)")
      .eq("purchase_request_id",input.requestId)
      .in("id",input.itemIds);
    if(result.error||!Array.isArray(result.data))throw new AdminOperationError();
    const rows=z.array(purchaseRequestExistingAttachmentRow).parse(result.data);
    return new Map(rows.map((row)=>[row.id,row.purchase_request_item_attachments.map((attachment)=>({
      id:attachment.id,
      storage_path:attachment.storage_path,
      original_filename:attachment.original_filename,
      mime_type:attachment.mime_type,
      size_bytes:attachment.size_bytes==null?null:Number(attachment.size_bytes),
      position:attachment.position,
    }))]));
  }
  async function cleanupPurchaseRequestAttachmentPaths(paths:string[]){
    const unique=[...new Set(paths.filter(Boolean))];
    if(unique.length===0)return;
    try{
      const result=await purchaseRequestAttachmentStorage.remove(unique);
      if(result.error)console.warn("PURCHASE_REQUEST_ATTACHMENT_CLEANUP_FAILED",{count:unique.length});
    }
    catch{console.warn("PURCHASE_REQUEST_ATTACHMENT_CLEANUP_FAILED",{count:unique.length});}
  }
  async function preparePurchaseRequestDetails(input:{organizationId:string;requestId:string;details:PurchaseRequestPurchaseDetailInput[]}){
    const uploaded:Array<{storage_path:string}>=[];
    const detailsWithExplicitAttachments=input.details.filter((detail)=>detail.attachments!==undefined);
    const existing=await listExistingPurchaseRequestAttachments({requestId:input.requestId,itemIds:[...new Set(detailsWithExplicitAttachments.map((detail)=>detail.item_id))]});
    try{
      const prepared=[];
      const oldPathsToDelete:string[]=[];
      for(const detail of input.details){
        const attachments:Array<{id:string;storage_path:string;original_filename:string|null;mime_type:z.infer<typeof purchaseInvoiceMime>|null;size_bytes:number|null;position:number}>=[];
        const oldAttachments=existing.get(detail.item_id)??[];
        const oldById=new Map(oldAttachments.map((attachment)=>[attachment.id,attachment]));
        const retainedOldIds=new Set<string>();
        for(const [index,attachment] of (detail.attachments??[]).entries()){
          if(attachment.bytes){
            if(!attachment.mimeType)throw new AdminOperationError();
            const uploadedAttachment=await uploadPurchaseRequestAttachment({organizationId:input.organizationId,requestId:input.requestId,itemId:detail.item_id,attachment:{id:attachment.id,bytes:attachment.bytes,mimeType:attachment.mimeType,originalName:attachment.originalName??"receipt"},position:index+1});
            uploaded.push(uploadedAttachment);
            attachments.push(uploadedAttachment);
            continue;
          }
          if(!attachment.id)throw new AdminOperationError();
          const retained=oldById.get(attachment.id);
          if(!retained)throw new OperationalAccessError();
          retainedOldIds.add(retained.id);
          attachments.push({...retained,position:index+1});
        }
        if(detail.attachments!==undefined){
          oldPathsToDelete.push(...oldAttachments.filter((attachment)=>!retainedOldIds.has(attachment.id)).map((attachment)=>attachment.storage_path));
        }
        const preparedDetail:Record<string,unknown>={
          item_id:detail.item_id,
          vendor_name:detail.vendor_name??null,
          invoice_number:detail.invoice_number??null,
          purchased_quantity:detail.purchased_quantity??null,
          purchased_unit:detail.purchased_unit??null,
          purchasing_notes:detail.purchasing_notes??null,
        };
        const suppliedTotal=detail.total_amount??detail.actual_total_cost;
        if(suppliedTotal!=null){
          preparedDetail.actual_total_cost=suppliedTotal;
          preparedDetail.total_amount=suppliedTotal;
        }
        if(detail.before_tax_amount!=null)preparedDetail.before_tax_amount=detail.before_tax_amount;
        if(detail.tax_amount!=null)preparedDetail.tax_amount=detail.tax_amount;
        if(detail.attachments)preparedDetail.attachments=attachments;
        else if(detail.attachments!==undefined)preparedDetail.attachments=[];
        prepared.push(preparedDetail);
      }
      return {details:prepared,uploadedPaths:uploaded.map((item)=>item.storage_path),oldPathsToDelete};
    }catch(error){
      if(uploaded.length)await purchaseRequestAttachmentStorage.remove(uploaded.map((item)=>item.storage_path)).catch(()=>undefined);
      throw error;
    }
  }
  const purchaseRequestProductPhotoAuthRow=z.object({organization_id:uuid,branch_id:uuid,request_id:uuid,item_id:uuid}).strict();
  const purchaseRequestProductPhotoRpcRow=z.object({
    storage_path:z.string().min(1),
    original_filename:optionalStaffText,
    mime_type:purchaseRequestProductPhotoMime,
    size_bytes:z.union([z.number(),z.string()]),
    uploaded_at:z.string().nullable(),
  }).strict();
  const purchaseRequestProductPhotoMutationRow=z.object({
    product_photo:purchaseRequestProductPhotoRpcRow.nullable(),
    old_storage_path:z.string().nullable().optional().default(null),
  }).strict();
  async function safePurchaseRequestProductPhotoResponse(productPhoto:z.infer<typeof purchaseRequestProductPhotoRpcRow>|null){
    if(!productPhoto)return null;
    return{
      original_filename:productPhoto.original_filename,
      mime_type:productPhoto.mime_type,
      size_bytes:Number(productPhoto.size_bytes),
      uploaded_at:productPhoto.uploaded_at,
      url:await signPurchaseRequestProductPhoto(productPhoto.storage_path),
    };
  }
  async function signPurchaseRequestPayload(payload:unknown){
    const record=payload&&typeof payload==="object"?payload as{purchase_request?:unknown;purchase_requests?:unknown}:null;
    const requests=Array.isArray(record?.purchase_requests)?record.purchase_requests:record?.purchase_request?[record.purchase_request]:[];
    for(const request of requests){
      const requestRecord=request&&typeof request==="object"?request as{items?:unknown}:null;
      if(!Array.isArray(requestRecord?.items))continue;
      for(const item of requestRecord.items){
        const itemRecord=item&&typeof item==="object"?item as{attachments?:unknown;product_photo?:unknown}:null;
        if(!itemRecord)continue;
        if(itemRecord.product_photo&&typeof itemRecord.product_photo==="object"){
          const photo=purchaseRequestProductPhotoRpcRow.safeParse(itemRecord.product_photo);
          itemRecord.product_photo=photo.success?await safePurchaseRequestProductPhotoResponse(photo.data):null;
        }else if(itemRecord.product_photo!==undefined){
          itemRecord.product_photo=null;
        }
        if(Array.isArray(itemRecord.attachments)){
          itemRecord.attachments=await Promise.all(itemRecord.attachments.map(async(attachment)=>{
            const attachmentRecord=attachment&&typeof attachment==="object"?attachment as{storage_path?:unknown;size_bytes?:unknown;[key:string]:unknown}:null;
            const storagePath=typeof attachmentRecord?.storage_path==="string"?attachmentRecord.storage_path:null;
            const {storage_path: _storagePath, ...safeAttachment}=attachmentRecord??{};
            void _storagePath;
            return{...safeAttachment,size_bytes:attachmentRecord?.size_bytes==null?null:Number(attachmentRecord.size_bytes),url:await signPurchaseRequestAttachment(storagePath)};
          }));
        }
      }
    }
    return payload;
  }
  async function uploadMaintenanceIssuePhoto(issueId:string,type:"issue"|"repair",photo:{bytes:Buffer;mimeType:z.infer<typeof maintenanceIssuePhotoMime>;originalName:string}){
    const inspected=inspectMaintenanceIssuePhoto(photo.bytes,photo.mimeType);
    const originalName=safeOriginalFileName(photo.originalName,`${type}-photo.${inspected.extension}`);
    const storageName=`${randomUUID()}-${safeFileName(photo.originalName,inspected.extension,`${type}-photo`)}`;
    const path=`maintenance/${issueId}/${type}/${storageName}`;
    const upload=await maintenanceIssuePhotoStorage.upload(path,photo.bytes,{contentType:inspected.mime,upsert:false,metadata:{byteSize:String(photo.bytes.length),mimeType:inspected.mime,originalName}});
    if(upload.error)throw new AdminOperationError();
    return{id:randomUUID(),storage_path:path,original_filename:originalName,mime_type:inspected.mime,size_bytes:photo.bytes.length};
  }
  async function uploadMaintenanceIssuePhotos(issueId:string,type:"issue"|"repair",photos:Array<{bytes:Buffer;mimeType:z.infer<typeof maintenanceIssuePhotoMime>;originalName:string}>){
    if(photos.length>MAX_MAINTENANCE_ISSUE_PHOTOS)throw new AdminOperationError();
    const uploaded:Array<{id:string;storage_path:string;original_filename:string;mime_type:z.infer<typeof maintenanceIssuePhotoMime>;size_bytes:number}>=[];
    try{
      for(const photo of photos)uploaded.push(await uploadMaintenanceIssuePhoto(issueId,type,photo));
      return uploaded;
    }catch(error){
      if(uploaded.length>0)await maintenanceIssuePhotoStorage.remove(uploaded.map((photo)=>photo.storage_path));
      throw error;
    }
  }
  const maintenanceIssuePhotoRpcRow=z.object({id:uuid,maintenance_issue_id:uuid,attachment_type:z.enum(["issue","repair"]),storage_path:z.string(),original_filename:optionalStaffText,mime_type:optionalStaffText,size_bytes:z.union([z.number(),z.string()]).nullable(),attachment_position:z.number().int().min(1).max(MAX_MAINTENANCE_ISSUE_PHOTOS).optional().default(1),created_at:z.string()}).strict();
  const maintenancePurchaseAttachmentRpcRow=z.object({id:uuid,storage_path:z.string(),original_filename:optionalStaffText,mime_type:optionalStaffText,size_bytes:z.union([z.number(),z.string()]).nullable(),position:z.number().int().min(1).max(MAX_MAINTENANCE_PURCHASE_PHOTOS)}).strict();
  const maintenancePurchaseListRpcRow=z.object({id:uuid,branch_id:uuid.nullable(),purchase_type:maintenancePurchaseType,purchase_scope:maintenancePurchaseScope,destination:optionalStaffText,category:maintenancePurchaseReadCategory,item_name:z.string(),quantity:z.union([z.number(),z.string()]),unit:maintenancePurchaseReadUnit,amount:z.union([z.number(),z.string()]),invoice_number:optionalStaffText.optional().default(null),before_tax_amount:z.union([z.number(),z.string()]).nullable().optional().default(null),tax_amount:z.union([z.number(),z.string()]).nullable().optional().default(null),total_amount:z.union([z.number(),z.string()]).nullable().optional().default(null),vendor_name:z.string(),purchase_date:z.string(),notes:optionalStaffText,payment_status:purchaseLogPaymentStatus,payment_method:maintenancePaymentMethod.nullable().optional().default(null),reimbursement_note:optionalStaffText,reimbursed_at:z.string().nullable(),reimbursed_by:uuid.nullable().optional().default(null),receipt_storage_path:optionalStaffText,receipt_original_name:optionalStaffText,attachments:z.array(maintenancePurchaseAttachmentRpcRow).max(MAX_MAINTENANCE_PURCHASE_PHOTOS).default([]),created_at:z.string(),updated_at:z.string()}).strict();
  const maintenancePurchaseMutationRpcRow=maintenancePurchaseListRpcRow.extend({organization_id:uuid,maintenance_issue_id:uuid.nullable(),maintenance_user_id:uuid}).strict();
  type MaintenancePurchaseSigningTask =
    | { kind: 'attachment'; rowIndex: number; attachmentIndex: number; path: string }
    | { kind: 'fallback_receipt'; rowIndex: number; path: string };

  async function signMaintenancePurchaseRowsWithConcurrency<
    Row extends {
      receipt_storage_path?: string | null;
      receipt_original_name?: string | null;
      quantity: number | string;
      amount: number | string;
      before_tax_amount?: number | string | null;
      tax_amount?: number | string | null;
      total_amount?: number | string | null;
      attachments: Array<{
        id: string;
        storage_path: string;
        original_filename?: string | null;
        mime_type?: string | null;
        size_bytes?: number | string | null;
        position: number;
      }>;
    }
  >(rows: Row[]) {
    if (rows.length === 0) return [];

    const tasks: MaintenancePurchaseSigningTask[] = [];
    rows.forEach((row, rowIndex) => {
      if (row.attachments && row.attachments.length > 0) {
        row.attachments.forEach((att, attachmentIndex) => {
          tasks.push({
            kind: 'attachment',
            rowIndex,
            attachmentIndex,
            path: att.storage_path,
          });
        });
      } else if (row.receipt_storage_path) {
        tasks.push({
          kind: 'fallback_receipt',
          rowIndex,
          path: row.receipt_storage_path,
        });
      }
    });

    const signedByPath = await signStoragePathsBatch(
      maintenanceReceiptStorage,
      tasks.map((task) => task.path),
      PURCHASE_INVOICE_SIGNED_URL_SECONDS,
    );

    const attachmentUrlMap = new Map<string, string | null>();
    const fallbackUrlMap = new Map<number, string | null>();

    for (const task of tasks) {
      const url = signedByPath.get(task.path) ?? null;
      if (task.kind === 'attachment') {
        attachmentUrlMap.set(`${task.rowIndex}:${task.attachmentIndex}`, url);
      } else {
        fallbackUrlMap.set(task.rowIndex, url);
      }
    }

    return rows.map((row, rowIndex) => {
      const attachments = (row.attachments ?? []).map((att, attachmentIndex) => ({
        id: att.id,
        original_filename: att.original_filename ?? null,
        mime_type: att.mime_type ?? null,
        size_bytes: att.size_bytes === null || att.size_bytes === undefined ? null : Number(att.size_bytes),
        position: att.position,
        url: attachmentUrlMap.get(`${rowIndex}:${attachmentIndex}`) ?? null,
      }));
      const firstAttachment = attachments[0];
      const fallbackUrl = fallbackUrlMap.get(rowIndex) ?? null;
      const receiptUrl = firstAttachment ? firstAttachment.url : fallbackUrl;
      const receiptOriginalName = firstAttachment?.original_filename ?? row.receipt_original_name ?? null;

      return {
        row,
        attachments,
        quantity: Number(row.quantity),
        amount: Number(row.amount),
        before_tax_amount: row.before_tax_amount == null ? null : Number(row.before_tax_amount),
        tax_amount: row.tax_amount == null ? null : Number(row.tax_amount),
        total_amount: row.total_amount == null ? Number(row.amount) : Number(row.total_amount),
        receipt_url: receiptUrl,
        receipt_original_name: receiptOriginalName,
      };
    });
  }

  async function normalizeMaintenancePurchaseRows(rows: z.infer<typeof maintenancePurchaseListRpcRow>[]) {
    const signedRows = await signMaintenancePurchaseRowsWithConcurrency(rows);
    return signedRows.map(({ row, attachments, quantity, amount, before_tax_amount, tax_amount, total_amount, receipt_url, receipt_original_name }) => {
      const { receipt_storage_path, ...safe } = row;
      void receipt_storage_path;
      return {
        ...safe,
        attachments,
        quantity,
        amount,
        before_tax_amount,
        tax_amount,
        total_amount,
        receipt_url,
        receipt_original_name,
      };
    });
  }
  async function normalizeMaintenancePurchases(rows: unknown[]) {
    return normalizeMaintenancePurchaseRows(z.array(maintenancePurchaseListRpcRow).max(500).parse(rows));
  }
  async function normalizeMaintenancePurchaseMutations(rows: unknown[]) {
    const parsed = z.array(maintenancePurchaseMutationRpcRow).length(1).parse(rows);
    return normalizeMaintenancePurchaseRows(
      parsed.map(({ organization_id, maintenance_issue_id, maintenance_user_id, ...row }) => {
        void organization_id;
        void maintenance_issue_id;
        void maintenance_user_id;
        return row;
      }),
    );
  }
  const managedMaintenancePurchaseRpcRow = z.object({
    id: uuid,
    organization_id: uuid,
    branch_id: uuid.nullable(),
    branch_name: z.string(),
    maintenance_issue_id: uuid.nullable(),
    purchase_type: maintenancePurchaseType,
    issue_title: optionalStaffText,
    issue_category: maintenanceIssueCategory.nullable(),
    issue_status: maintenanceIssueStatus.nullable(),
    responsible_person_name: optionalStaffText.optional().default(null),
    purchase_scope: maintenancePurchaseScope,
    destination: optionalStaffText,
    category: maintenancePurchaseReadCategory,
    maintenance_user_id: uuid,
    maintenance_user_name: optionalStaffText,
    item_name: z.string(),
    quantity: z.union([z.number(), z.string()]),
    unit: maintenancePurchaseReadUnit,
    amount: z.union([z.number(), z.string()]),
    invoice_number: optionalStaffText.optional().default(null),
    before_tax_amount: z.union([z.number(), z.string()]).nullable().optional().default(null),
    tax_amount: z.union([z.number(), z.string()]).nullable().optional().default(null),
    total_amount: z.union([z.number(), z.string()]).nullable().optional().default(null),
    vendor_name: z.string(),
    purchase_date: z.string(),
    notes: optionalStaffText,
    payment_status: purchaseLogPaymentStatus,
    payment_method: maintenancePaymentMethod.nullable().optional().default(null),
    reimbursement_note: optionalStaffText,
    reimbursed_at: z.string().nullable(),
    reimbursed_by: uuid.nullable().optional().default(null),
    receipt_storage_path: optionalStaffText,
    receipt_original_name: optionalStaffText,
    attachments: z.array(maintenancePurchaseAttachmentRpcRow).max(MAX_MAINTENANCE_PURCHASE_PHOTOS).default([]),
    created_at: z.string(),
    updated_at: z.string(),
  }).strict();
  async function normalizeManagedMaintenancePurchases(rows: unknown[]) {
    const parsed = z.array(managedMaintenancePurchaseRpcRow).max(1000).parse(rows);
    const signedRows = await signMaintenancePurchaseRowsWithConcurrency(parsed);
    return signedRows.map(({ row, attachments, quantity, amount, before_tax_amount, tax_amount, total_amount, receipt_url, receipt_original_name }) => {
      const { organization_id, receipt_storage_path, ...safe } = row;
      void organization_id;
      void receipt_storage_path;
      return {
        ...safe,
        attachments,
        quantity,
        amount,
        before_tax_amount,
        tax_amount,
        total_amount,
        receipt_url,
        receipt_original_name,
      };
    });
  }
  async function normalizeMaintenancePurchaseHistoryPage(raw: unknown) {
    const parsed = z.object({
      maintenance_purchases: z.array(managedMaintenancePurchaseRpcRow).max(200),
      page: z.number().int().positive(),
      page_size: z.number().int().min(1).max(200),
      total_count: z.union([z.number(), z.string()]),
      has_more: z.boolean(),
    }).strict().parse(raw);
    const signedRows = await signMaintenancePurchaseRowsWithConcurrency(parsed.maintenance_purchases);
    const purchases = signedRows.map(({ row, attachments, quantity, amount, before_tax_amount, tax_amount, total_amount, receipt_url, receipt_original_name }) => {
      const { receipt_storage_path, maintenance_user_id, ...safe } = row;
      void receipt_storage_path;
      void maintenance_user_id;
      return {
        ...safe,
        attachments,
        quantity,
        amount,
        before_tax_amount,
        tax_amount,
        total_amount,
        receipt_url,
        receipt_original_name,
      };
    });
    return {
      maintenance_purchases: purchases,
      page: parsed.page,
      page_size: parsed.page_size,
      total_count: Number(parsed.total_count),
      has_more: parsed.has_more,
    };
  }
  async function normalizePurchaseRows(rows: unknown[]) {
    const parsed = z.array(purchaseLogRow.omit({ invoice_url: true })).parse(rows);
    return mapWithBoundedConcurrency(parsed, DEFAULT_STORAGE_SIGNING_CONCURRENCY, async (row) => {
      const { organization_id, supervisor_team_id, invoice_storage_path, ...safeRow } = row;
      void organization_id;
      void supervisor_team_id;
      return {
        ...safeRow,
        quantity: Number(row.quantity),
        amount: Number(row.amount),
        before_tax_amount: row.before_tax_amount == null ? null : Number(row.before_tax_amount),
        tax_amount: row.tax_amount == null ? null : Number(row.tax_amount),
        invoice_url: await signPurchaseInvoice(invoice_storage_path),
      };
    });
  }
  async function normalizeManagedPurchaseRows(rows: unknown[]) {
    const parsed = z.array(purchaseLogRow.omit({ invoice_url: true })).max(500).parse(rows);
    return mapWithBoundedConcurrency(parsed, DEFAULT_STORAGE_SIGNING_CONCURRENCY, async (row) => {
      const { organization_id, supervisor_team_id, invoice_storage_path, ...safeRow } = row;
      void organization_id;
      void supervisor_team_id;
      return {
        ...safeRow,
        quantity: Number(row.quantity),
        amount: Number(row.amount),
        before_tax_amount: row.before_tax_amount == null ? null : Number(row.before_tax_amount),
        tax_amount: row.tax_amount == null ? null : Number(row.tax_amount),
        invoice_url: await signPurchaseInvoice(invoice_storage_path),
      };
    });
  }
  async function normalizeSupplierReceivingRows(rows: unknown[]) {
    const parsed = z.array(supplierReceivingRow.omit({ photo_url: true })).max(500).parse(rows);
    return mapWithBoundedConcurrency(parsed, DEFAULT_STORAGE_SIGNING_CONCURRENCY, async (row) => {
      const { organization_id, supervisor_team_id, photo_storage_path, ...safeRow } = row;
      void organization_id;
      void supervisor_team_id;
      return {
        ...safeRow,
        quantity: Number(row.quantity),
        photo_url: await signSupplierReceivingPhoto(photo_storage_path),
      };
    });
  }
  async function normalizeManagedSupplierReceivingRows(rows: unknown[]) {
    const parsed = z.array(supplierReceivingRow.omit({ photo_url: true })).max(500).parse(rows);
    return mapWithBoundedConcurrency(parsed, DEFAULT_STORAGE_SIGNING_CONCURRENCY, async (row) => {
      const { organization_id, supervisor_team_id, photo_storage_path, ...safeRow } = row;
      void organization_id;
      void supervisor_team_id;
      return {
        ...safeRow,
        quantity: Number(row.quantity),
        photo_url: await signSupplierReceivingPhoto(photo_storage_path),
      };
    });
  }
  function normalizeBranchSupplierRows(rows: unknown[]) {
    return z.array(branchSupplierRow).max(500).parse(rows).map((row) => {
      const { organization_id, supervisor_team_id, created_by, ...safeRow } = row;
      void organization_id;
      void supervisor_team_id;
      void created_by;
      return safeRow;
    });
  }
  function normalizeColdStorageEquipmentMasterRows(rows: unknown[]) {
    return z.array(coldStorageEquipmentMasterRow).max(100).parse(rows).map((row) => {
      const { organization_id, created_by, updated_by, created_at, ...safeRow } = row;
      void organization_id;
      void created_by;
      void updated_by;
      void created_at;
      return safeRow;
    });
  }
  async function attachMaintenanceIssuePhotos<Row extends { id: string; organization_id?: string; updates?: unknown[] }>(
    rows:Row[],
    actorUserId?:string|null,
    accessUserId?:string|null,
    timingCollector?:MaintenanceIssuesStageTiming,
    diagnostics?:MaintenanceSubmitDiagnostics,
  ){
    const finishAttachmentLookup=startMaintenanceSubmitDiagnosticStage(diagnostics,"attachment_lookup");
    try {
    if(rows.length===0){
      if (timingCollector) {
        timingCollector.attachmentsRpcMs = 0;
        timingCollector.attachmentCount = 0;
        timingCollector.attachmentSigningMs = 0;
      }
      const emptyRows=rows.map((row)=> {
        const { organization_id, ...safeRow } = row;
        void organization_id;
        return {...safeRow,updates:row.updates??[],before_photo:null,after_photo:null,before_photos:[],after_photos:[]};
      });
      finishAttachmentLookup("success");
      return emptyRows;
    }
    const rpcStart = performance.now();
    const rawAttachments = await rpc("list_maintenance_issue_attachments",{
      actor_user_id:actorUserId??null,
      access_user_id:accessUserId??null,
      target_issue_ids:rows.map((row)=>row.id),
    });
    if (timingCollector) {
      timingCollector.attachmentsRpcMs = Math.round((performance.now() - rpcStart) * 100) / 100;
    }
    const parseStart = performance.now();
    const attachments=z.array(maintenanceIssuePhotoRpcRow).max(rows.length*MAX_MAINTENANCE_ISSUE_PHOTOS*2).parse(rawAttachments);
    if (timingCollector) {
      timingCollector.attachmentCount = attachments.length;
      timingCollector.normalizationMs += performance.now() - parseStart;
    }
    const photosByIssue=new Map<string,{before_photos:unknown[];after_photos:unknown[]}>();
    const signingStart = performance.now();
    const signedByPath = await signStoragePathsBatch(
      maintenanceIssuePhotoStorage,
      attachments.map((attachment) => attachment.storage_path),
      MAINTENANCE_ISSUE_PHOTO_SIGNED_URL_SECONDS,
    );
    for (const attachment of attachments) {
      const safePhoto = {
        url: signedByPath.get(attachment.storage_path) ?? null,
        mime_type: attachment.mime_type,
        size_bytes: attachment.size_bytes === null ? null : Number(attachment.size_bytes),
        original_filename: attachment.original_filename,
      };
      const current = photosByIssue.get(attachment.maintenance_issue_id) ?? { before_photos: [], after_photos: [] };
      if (attachment.attachment_type === "issue") current.before_photos.push(safePhoto);
      else current.after_photos.push(safePhoto);
      photosByIssue.set(attachment.maintenance_issue_id, current);
    }
    if (timingCollector) {
      timingCollector.attachmentSigningMs = Math.round((performance.now() - signingStart) * 100) / 100;
    }
    const mapStart = performance.now();
    const mapped = rows.map((row)=>{
      const { organization_id, ...safeRow } = row;
      void organization_id;
      const photos=photosByIssue.get(row.id);
      const beforePhotos=photos?.before_photos??[];
      const afterPhotos=photos?.after_photos??[];
      return {...safeRow,updates:row.updates??[],before_photo:beforePhotos[0]??null,after_photo:afterPhotos[0]??null,before_photos:beforePhotos,after_photos:afterPhotos};
    });
    if (timingCollector) {
      timingCollector.normalizationMs += performance.now() - mapStart;
    }
    finishAttachmentLookup("success");
    return mapped;
    } catch (error) {
      finishAttachmentLookup("failure","attachment_failure");
      throw error;
    }
  }
  async function normalizeMaintenanceIssueRows(rows: unknown[],actorUserId?:string|null,accessUserId?:string|null,timingCollector?:MaintenanceIssuesStageTiming,diagnostics?:MaintenanceSubmitDiagnostics) {
    const parseStart = performance.now();
    const parsedRows = z.array(maintenanceIssueRow).max(1000).parse(rows);
    if (timingCollector) timingCollector.normalizationMs += performance.now() - parseStart;
    return attachMaintenanceIssuePhotos(parsedRows,actorUserId,accessUserId,timingCollector,diagnostics);
  }
  async function normalizeLegacyMaintenanceIssueRows(rows: unknown[],actorUserId?:string|null,accessUserId?:string|null,timingCollector?:MaintenanceIssuesStageTiming,diagnostics?:MaintenanceSubmitDiagnostics) {
    const parseStart = performance.now();
    const parsedRows = z.array(maintenanceIssueLegacyRpcRow).max(1000).parse(rows);
    if (timingCollector) timingCollector.normalizationMs += performance.now() - parseStart;
    const rowsWithPhotos=await attachMaintenanceIssuePhotos(parsedRows,actorUserId,accessUserId,timingCollector,diagnostics);
    const mapStart = performance.now();
    const mapped = rowsWithPhotos.map((row)=>({
      ...row,
      updates:(row.updates??[]).map(({update_kind,old_planned_repair_date,new_planned_repair_date,change_reason,...update})=>{
        void update_kind;
        void old_planned_repair_date;
        void new_planned_repair_date;
        void change_reason;
        return update;
      }),
    }));
    if (timingCollector) timingCollector.normalizationMs += performance.now() - mapStart;
    return mapped;
  }
  async function normalizeManagedMaintenanceIssueRows(rows: unknown[],actorUserId?:string|null) {
    const rowsWithPhotos=await attachMaintenanceIssuePhotos(z.array(managedMaintenanceIssueRow).max(1000).parse(rows),actorUserId,null);
    return rowsWithPhotos.map(({assigned_to,...row})=>{void assigned_to;return row;});
  }
  async function normalizeManagedLegacyMaintenanceIssueRows(rows: unknown[],actorUserId?:string|null) {
    const rowsWithPhotos=await attachMaintenanceIssuePhotos(z.array(managedMaintenanceIssueLegacyRpcRow).max(1000).parse(rows),actorUserId,null);
    return rowsWithPhotos.map((row)=>({
      ...row,
      updates:(row.updates??[]).map(({update_kind,old_planned_repair_date,new_planned_repair_date,change_reason,...update})=>{
        void update_kind;
        void old_planned_repair_date;
        void new_planned_repair_date;
        void change_reason;
        return update;
      }),
    }));
  }
  const ZERO_UUID = "00000000-0000-0000-0000-000000000000";
  const MAINTENANCE_PAGINATION_READINESS_TTL_MS = 60_000;
  const MAINTENANCE_PAGINATION_FAILURE_COOLDOWN_MS = 5_000;
  type MaintenancePaginationReadinessResult = {
    ready: boolean;
    reason?: "missing_rpc" | "database_unavailable";
    missingRpcs?: string[];
  };
  let maintenancePaginationReadyUntil = 0;
  let maintenancePaginationFailureUntil = 0;
  let maintenancePaginationFailureResult: MaintenancePaginationReadinessResult | null = null;
  let inFlightMaintenancePaginationReadiness: Promise<MaintenancePaginationReadinessResult> | null = null;

  const maintenanceIssueDetailAttachmentRpcRow = z.object({
    id: uuid,
    maintenance_issue_id: uuid,
    attachment_type: z.enum(["issue", "repair"]),
    storage_path: z.string().min(1),
    original_filename: optionalStaffText,
    mime_type: optionalStaffText,
    size_bytes: z.union([z.number(), z.string()]).nullable(),
    attachment_position: z.number().int().min(1).max(MAX_MAINTENANCE_ISSUE_PHOTOS).optional().default(1),
    created_at: z.string(),
  }).strict();

  const maintenanceIssueDetailRpcRow = maintenanceIssueRow.extend({
    location_scope: maintenanceIssueLocationScope,
    attachments: z.array(maintenanceIssueDetailAttachmentRpcRow).max(MAX_MAINTENANCE_ISSUE_PHOTOS * 2).default([]),
  }).strict();

  const managedMaintenanceIssueDetailRpcRow = managedMaintenanceIssueRow.extend({
    location_scope: maintenanceIssueLocationScope,
    attachments: z.array(maintenanceIssueDetailAttachmentRpcRow).max(MAX_MAINTENANCE_ISSUE_PHOTOS * 2).default([]),
  }).strict();

  function buildMaintenancePageFilterParams(input: {
    status?: z.infer<typeof maintenanceIssueStatus> | null;
    priority?: z.infer<typeof maintenanceIssuePriority> | null;
    category?: z.infer<typeof maintenanceIssueCategory> | null;
    search?: string | null;
    dateFrom?: string | null;
    dateTo?: string | null;
    cursorCreatedAt?: string | null;
    cursorId?: string | null;
    pageSize?: number;
    includeCounts?: boolean;
  }) {
    return {
      status_filter: input.status ?? null,
      priority_filter: input.priority ?? null,
      category_filter: input.category ?? null,
      search_filter: input.search ?? null,
      date_from_filter: input.dateFrom ?? null,
      date_to_filter: input.dateTo ?? null,
      cursor_created_at: input.cursorCreatedAt ?? null,
      cursor_id: input.cursorId ?? null,
      requested_page_size: input.pageSize ?? 25,
      include_counts: input.includeCounts ?? true,
    };
  }

  async function normalizeMaintenanceIssueDetail(
    rawDetail: unknown,
    options: { omitAssignedTo?: boolean } = {},
  ) {
    const parsed = options.omitAssignedTo
      ? managedMaintenanceIssueDetailRpcRow.parse(rawDetail)
      : maintenanceIssueDetailRpcRow.parse(rawDetail);
    const { organization_id, attachments, assigned_to, ...rest } = parsed;
    void organization_id;

    const signedByPath = await signStoragePathsBatch(
      maintenanceIssuePhotoStorage,
      attachments.map((attachment) => attachment.storage_path),
      MAINTENANCE_ISSUE_PHOTO_SIGNED_URL_SECONDS,
    );

    const beforePhotos: Array<{
      id: string;
      url: string | null;
      mime_type: string | null;
      size_bytes: number | null;
      original_filename: string | null;
      attachment_position: number;
      created_at: string;
    }> = [];
    const afterPhotos: typeof beforePhotos = [];

    for (const attachment of attachments) {
      const item = {
        id: attachment.id,
        url: signedByPath.get(attachment.storage_path) ?? null,
        mime_type: attachment.mime_type,
        size_bytes: attachment.size_bytes === null ? null : Number(attachment.size_bytes),
        original_filename: attachment.original_filename,
        attachment_position: attachment.attachment_position,
        created_at: attachment.created_at,
      };
      if (attachment.attachment_type === "issue") beforePhotos.push(item);
      else afterPhotos.push(item);
    }

    const toLegacyPhoto = (photo: (typeof beforePhotos)[number] | undefined) => photo ? {
      url: photo.url,
      mime_type: photo.mime_type,
      size_bytes: photo.size_bytes,
      original_filename: photo.original_filename,
    } : null;

    const base = options.omitAssignedTo ? rest : { ...rest, assigned_to: assigned_to ?? null };
    return {
      maintenance_issue: {
        ...base,
        updates: parsed.updates ?? [],
        before_photo: toLegacyPhoto(beforePhotos[0]),
        after_photo: toLegacyPhoto(afterPhotos[0]),
        before_photos: beforePhotos,
        after_photos: afterPhotos,
      },
    };
  }

  async function signSingleMaintenanceIssueAttachment(rawRows: unknown[], expectedIssueId: string) {
    const metadata = z.array(maintenanceIssueAttachmentReadRpcRow).max(1).parse(rawRows)[0];
    if (!metadata) throw new OperationalAttachmentNotFoundError();
    if (metadata.maintenance_issue_id !== expectedIssueId || metadata.storage_bucket !== MAINTENANCE_ISSUE_PHOTO_BUCKET) {
      throw new AdminOperationError();
    }
    const signedUrl = await signMaintenanceIssuePhoto(metadata.storage_path);
    if (!signedUrl) throw new AdminOperationError();
    return {
      signed_url: signedUrl,
      expires_in: MAINTENANCE_ISSUE_PHOTO_SIGNED_URL_SECONDS,
      original_name: metadata.original_filename,
    };
  }

  async function checkMaintenancePaginationReadiness(): Promise<MaintenancePaginationReadinessResult> {
    const now = Date.now();
    if (now < maintenancePaginationReadyUntil) {
      return { ready: true };
    }
    if (now < maintenancePaginationFailureUntil && maintenancePaginationFailureResult) {
      return maintenancePaginationFailureResult;
    }
    if (inFlightMaintenancePaginationReadiness) {
      return inFlightMaintenancePaginationReadiness;
    }
    const probes: Array<{ name: string; params: Record<string, unknown> }> = [
      { name: "list_maintenance_issues_page_v2", params: { actor_user_id: ZERO_UUID, access_user_id: null, requested_page_size: 0 } },
      { name: "list_supervisor_maintenance_issues_page", params: { actor_user_id: ZERO_UUID, target_branch_id: ZERO_UUID, requested_page_size: 0 } },
      { name: "list_managed_maintenance_issues_page_v2", params: { actor_user_id: ZERO_UUID, target_organization_id: ZERO_UUID, requested_page_size: 0 } },
      { name: "get_maintenance_issue_detail", params: { actor_user_id: ZERO_UUID, access_user_id: null, target_issue_id: null } },
      { name: "get_supervisor_maintenance_issue_detail", params: { actor_user_id: ZERO_UUID, target_branch_id: ZERO_UUID, target_issue_id: null } },
      { name: "get_managed_maintenance_issue_detail", params: { actor_user_id: ZERO_UUID, target_organization_id: ZERO_UUID, target_issue_id: null } },
      { name: "get_maintenance_issue_attachment_for_read", params: { actor_user_id: ZERO_UUID, access_user_id: null, target_issue_id: null, target_attachment_id: null } },
      { name: "get_supervisor_maintenance_issue_attachment_for_read", params: { actor_user_id: ZERO_UUID, target_branch_id: ZERO_UUID, target_issue_id: null, target_attachment_id: null } },
      { name: "get_managed_maintenance_issue_attachment_for_read", params: { actor_user_id: ZERO_UUID, target_organization_id: ZERO_UUID, target_issue_id: null, target_attachment_id: null } },
    ];
    inFlightMaintenancePaginationReadiness = (async (): Promise<MaintenancePaginationReadinessResult> => {
      const missingRpcs: string[] = [];
      let databaseUnavailable = false;
      await Promise.all(probes.map(async (probe) => {
        try {
          const result = await client.rpc(probe.name, probe.params);
          if (result.error?.code === "22023") return;
          if (
            result.error?.code === "PGRST202"
            || result.error?.code === "42883"
            || /could not find the function|schema cache/i.test(result.error?.message ?? "")
          ) {
            missingRpcs.push(probe.name);
            return;
          }
          databaseUnavailable = true;
        } catch {
          databaseUnavailable = true;
        }
      }));
      if (missingRpcs.length > 0) {
        const failure: MaintenancePaginationReadinessResult = { ready: false, reason: "missing_rpc", missingRpcs };
        maintenancePaginationFailureResult = failure;
        maintenancePaginationFailureUntil = Date.now() + MAINTENANCE_PAGINATION_FAILURE_COOLDOWN_MS;
        return failure;
      }
      if (databaseUnavailable) {
        const failure: MaintenancePaginationReadinessResult = { ready: false, reason: "database_unavailable" };
        maintenancePaginationFailureResult = failure;
        maintenancePaginationFailureUntil = Date.now() + MAINTENANCE_PAGINATION_FAILURE_COOLDOWN_MS;
        return failure;
      }
      maintenancePaginationFailureResult = null;
      maintenancePaginationFailureUntil = 0;
      maintenancePaginationReadyUntil = Date.now() + MAINTENANCE_PAGINATION_READINESS_TTL_MS;
      return { ready: true };
    })().finally(() => {
      inFlightMaintenancePaginationReadiness = null;
    });
    return inFlightMaintenancePaginationReadiness;
  }

  return {
    resolveDailyAuditGrantBranchScope,
    resolveDailyAuditManualAccessUser,
    async listSupervisorColdStorageEquipment(actorUserId, branchId) {
      return {
        equipment: normalizeColdStorageEquipmentMasterRows(await rpc(
          "list_supervisor_cold_storage_equipment",
          { actor_user_id: actorUserId, target_branch_id: branchId },
        )),
      };
    },
    async createSupervisorColdStorageEquipment(input) {
      const rows = normalizeColdStorageEquipmentMasterRows(await rpc(
        "create_supervisor_cold_storage_equipment",
        {
          actor_user_id: input.actorUserId,
          target_branch_id: input.branchId,
          equipment_code: input.equipmentCode,
          equipment_name: input.name,
          equipment_type: input.equipmentType,
        },
      ));
      if (rows.length !== 1) throw new AdminOperationError();
      return { equipment: rows[0] };
    },
    async renameSupervisorColdStorageEquipment(input) {
      const rows = normalizeColdStorageEquipmentMasterRows(await rpc(
        "rename_supervisor_cold_storage_equipment",
        {
          actor_user_id: input.actorUserId,
          target_branch_id: input.branchId,
          target_equipment_id: input.equipmentId,
          equipment_name: input.name,
        },
      ));
      if (rows.length !== 1) throw new AdminOperationError();
      return { equipment: rows[0] };
    },
    async updateSupervisorColdStorageEquipment(input) {
      const rows = normalizeColdStorageEquipmentMasterRows(await rpc(
        "update_supervisor_cold_storage_equipment",
        {
          actor_user_id: input.actorUserId,
          target_branch_id: input.branchId,
          target_equipment_id: input.equipmentId,
          equipment_code: input.equipmentCode,
          equipment_name: input.name,
          equipment_type: input.equipmentType,
        },
      ));
      if (rows.length !== 1) throw new AdminOperationError();
      return { equipment: rows[0] };
    },
    async archiveSupervisorColdStorageEquipment(input) {
      const rows = normalizeColdStorageEquipmentMasterRows(await rpc(
        "archive_supervisor_cold_storage_equipment",
        {
          actor_user_id: input.actorUserId,
          target_branch_id: input.branchId,
          target_equipment_id: input.equipmentId,
        },
      ));
      if (rows.length !== 1) throw new AdminOperationError();
      return { equipment: rows[0] };
    },
    async getBranchTimezone(actorUserId, branchId) {
      const rows = z.array(z.object({ timezone: z.string().min(1).max(100) }).strict()).length(1)
        .parse(await rpc("get_supervisor_branch_timezone", {
          actor_user_id: actorUserId, target_branch_id: branchId,
        }));
      return rows[0].timezone;
    },
    async getSupervisorTeam(actorUserId, branchId, date) {
      await applyDueScheduledTeamMoves({ branchId });
      const rows = z.array(teamRow).max(501).parse(await rpc("get_supervisor_operational_team", {
        actor_user_id: actorUserId, target_branch_id: branchId, requested_date: date,
      }));
      // A supervisor who has active branch access but no assigned operational team
      // is an unassigned supervisor. Keep that assignment check separate from the
      // team metadata list so same-branch destination teams can be shown without
      // leaking their staff or granting write access.
      const assignedRows = rows.filter((row) => row.assignment_role !== null);
      if (assignedRows.length === 0) {
        return { teams: [], unassigned: true };
      }
      const teams = new Map<string, {
        id: string;
        name: string;
        active: boolean;
        can_write: boolean;
        assignment_role: "primary" | "backup" | null;
        company_name: string | null;
        hygiene_submitted_today: boolean;
        staff: Array<unknown>;
      }>();
      for (const row of rows) {
        const hasAssignment = row.assignment_role !== null;
        const team = teams.get(row.team_id) ?? {
          id: row.team_id,
          name: row.team_name,
          active: row.team_active,
          can_write: hasAssignment ? row.can_write : false,
          assignment_role: hasAssignment ? row.assignment_role : null,
          company_name: hasAssignment ? row.company_name : null,
          hygiene_submitted_today: false,
          staff: [],
        };
        if (hasAssignment) {
          team.can_write = row.can_write;
          team.assignment_role = row.assignment_role;
          team.company_name = row.company_name;
        }
        if (hasAssignment && row.staff_id !== null) {
          team.staff.push({
            id: row.staff_id, display_name: row.display_name, company_name: row.staff_company_name, staff_code: row.staff_code,
            country_code: row.country_code,
            iqama_number: row.iqama_number, iqama_expiry_date: row.iqama_expiry_date, phone_number: row.phone_number, email: row.email,
            employment_status: row.employment_status,
            assignment: { id: row.assignment_id, operational_team_id: row.team_id, operational_roles: row.operational_roles },
            duty_date: date, duty_status: row.duty_status,
          });
        }
        teams.set(row.team_id, team);
      }
      let scheduledMoves: Array<z.infer<typeof scheduledTeamMoveRow>> = [];
      let scheduledBranchTransfers: Array<z.infer<typeof scheduledBranchTransferRow>> = [];
      let moveContext: Array<z.infer<typeof teamMoveContextRow>> = [];
      try {
        scheduledMoves = z.array(scheduledTeamMoveRow).max(500).parse(await rpc(
          "list_operational_staff_scheduled_team_moves",
          { actor_user_id: actorUserId, target_branch_id: branchId },
        ));
      } catch (error) {
        if (!(error instanceof RpcSignatureMissingError)) throw error;
      }
      try {
        scheduledBranchTransfers = z.array(scheduledBranchTransferRow).max(500).parse(await rpc(
          "list_operational_staff_scheduled_branch_transfers",
          { actor_user_id: actorUserId, target_branch_id: branchId },
        ));
      } catch (error) {
        if (!(error instanceof RpcSignatureMissingError)) throw error;
      }
      try {
        moveContext = z.array(teamMoveContextRow).max(1000).parse(await rpc(
          "get_operational_staff_team_move_context",
          { actor_user_id: actorUserId, target_branch_id: branchId },
        ));
      } catch (error) {
        if (!(error instanceof RpcSignatureMissingError)) throw error;
      }
      const scheduledByStaff = new Map(scheduledMoves.map((move) => [move.operational_staff_id, move]));
      const scheduledBranchTransferByStaff = new Map(
        scheduledBranchTransfers.map((transfer) => [transfer.operational_staff_id, transfer]),
      );
      const submittedTeams = new Set(moveContext.filter((row) => row.hygiene_submitted_today).map((row) => row.operational_team_id));
      const recordedStaff = new Set(moveContext.flatMap((row) => row.recorded_staff_id === null ? [] : [row.recorded_staff_id]));
      for (const team of teams.values()) {
        team.hygiene_submitted_today = submittedTeams.has(team.id);
        team.staff = team.staff.map((value) => {
          const staff = value as { id: string };
          const move = scheduledByStaff.get(staff.id);
          const branchTransfer = scheduledBranchTransferByStaff.get(staff.id);
          const enriched = {
            ...staff,
            hygiene_recorded_today: recordedStaff.has(staff.id),
          };
          if (branchTransfer) return {
            ...enriched,
            scheduledMove: {
              id: branchTransfer.scheduled_transfer_id,
              kind: "branch_transfer" as const,
              destinationBranchId: branchTransfer.destination_branch_id,
              destinationBranchName: branchTransfer.destination_branch_name,
              destinationTeamId: branchTransfer.destination_operational_team_id,
              destinationTeamName: branchTransfer.destination_team_name,
              effectiveBusinessDate: branchTransfer.effective_business_date,
              status: branchTransfer.move_status === "pending" ? "scheduled" as const : "blocked" as const,
              blockedReason: branchTransfer.blocked_reason,
            },
          };
          return move ? {
            ...enriched,
            scheduledMove: {
              id: move.scheduled_move_id,
              kind: "team_move" as const,
              destinationBranchId: branchId,
              destinationBranchName: null,
              destinationTeamId: move.destination_operational_team_id,
              destinationTeamName: move.destination_team_name,
              effectiveBusinessDate: move.effective_business_date,
              status: move.move_status === "pending" ? "scheduled" as const : "blocked" as const,
              blockedReason: move.blocked_reason,
            },
          } : enriched;
        });
      }
      return { teams: [...teams.values()] };
    },
    async getSupervisorTeamOnboardingState(input) {
      const rows = z.array(supervisorTeamOnboardingStateRow).parse(await rpc("get_supervisor_team_onboarding_state", {
        p_actor_user_id: input.actorUserId,
        p_branch_ids: input.branchIds,
      }));
      return { states: rows };
    },
    async setSupervisorTeamOnboardingWaiting(input) {
      return supervisorTeamOnboardingStateRow.parse(await rpcObject("set_supervisor_team_onboarding_waiting", {
        p_actor_user_id: input.actorUserId,
        p_branch_id: input.branchId,
      }));
    },
    async createSupervisorOwnedOperationalTeam(input) {
      const rows = z.array(supervisorOwnedTeamRow).length(1).parse(await rpc("create_supervisor_owned_operational_team", {
        p_actor_user_id: input.actorUserId,
        p_branch_id: input.branchId,
        p_team_name: input.name,
      }));
      return formatSupervisorOwnedTeam(rows[0]);
    },
    async createSupervisorOwnedOperationalTeamV2(input) {
      const rows = z.array(supervisorOwnedTeamRow).length(1).parse(await rpc("create_supervisor_owned_operational_team_v2", {
        p_actor_user_id: input.actorUserId,
        p_branch_id: input.branchId,
        p_team_name: input.name,
        p_idempotency_key: input.idempotencyKey ?? null,
      }));
      return formatSupervisorOwnedTeam(rows[0]);
    },
    async createStaff(input) {
      const rows = z.array(mutationRow).length(1).parse(await rpc("create_operational_team_staff", {
        actor_user_id: input.actorUserId, target_branch_id: input.branchId,
        target_operational_team_id: input.operationalTeamId,
	        new_display_name: input.displayName, new_staff_code: input.staffCode ?? null,
	        new_company_name: input.companyName,
	        new_country_code: input.countryCode ?? null,
	        new_iqama_number: input.iqamaNumber ?? null,
        new_iqama_expiry_date: input.iqamaExpiryDate ?? null,
        new_phone_number: input.phoneNumber ?? null,
        new_email: input.email ?? null,
        new_operational_roles: input.roles,
      }));
      return rows[0];
    },
    async createStaffImportPreview(input) {
      const rows = z.array(staffImportPreviewRpcRow).min(1).parse(await rpc("create_operational_team_staff_import_preview", {
        actor_user_id: input.actorUserId,
        target_branch_id: input.branchId,
        target_operational_team_id: input.operationalTeamId,
        import_rows: input.rows,
      }));
      const previewToken = rows[0]?.preview_token;
      if (!previewToken) throw new OperationalInputError();
      return {
        preview_token: previewToken,
        duplicate_rows: rows.flatMap((row) => row.row_number === null || row.error_code === null ? [] : [{ row_number: row.row_number, error_code: row.error_code }]),
      };
    },
    async confirmStaffImport(input) {
      const rows = z.array(z.object({ imported_count: z.number().int().nonnegative() }).strict()).length(1).parse(await rpc("confirm_operational_team_staff_import", {
        actor_user_id: input.actorUserId,
        target_branch_id: input.branchId,
        target_operational_team_id: input.operationalTeamId,
        import_preview_token: input.previewToken,
      }));
      return rows[0];
    },
    async updateStaff(input) {
      await applyDueScheduledTeamMoves({ branchId: input.branchId });
      const rows = z.array(mutationRow).length(1).parse(await rpc("update_operational_team_staff", {
        actor_user_id: input.actorUserId, target_branch_id: input.branchId,
        target_staff_id: input.staffId, new_display_name: input.displayName,
	        new_staff_code: input.staffCode ?? null,
	        new_company_name: input.companyName,
	        new_country_code: input.countryCode ?? null,
	        new_iqama_number: input.iqamaNumber ?? null,
        new_iqama_expiry_date: input.iqamaExpiryDate ?? null,
        new_phone_number: input.phoneNumber ?? null,
        new_email: input.email ?? null,
        new_employment_status: input.employmentStatus, new_operational_roles: input.roles,
      }));
      return rows[0];
    },
    async setDuty(input) {
      await applyDueScheduledTeamMoves({ branchId: input.branchId });
      const rows = z.array(z.object({
        staff_id: uuid, assignment_id: uuid, duty_date: z.string(),
        duty_status: duty, eligible: z.boolean(),
      }).strict()).length(1).parse(await rpc("set_operational_team_staff_duty", {
        actor_user_id: input.actorUserId, target_branch_id: input.branchId,
        target_staff_id: input.staffId, requested_date: input.date,
        new_duty_status: input.status,
      }));
      return rows[0];
    },
    async moveStaff(input) {
      const payload = {
        actor_user_id: input.actorUserId,
        target_branch_id: input.branchId,
        target_staff_id: input.staffId,
        expected_assignment_id: input.expectedAssignmentId,
        target_operational_team_id: input.operationalTeamId,
      };
      if (input.scheduledMoveContract === "phase1") {
        try {
          return z.array(teamMoveResultRow).length(1).parse(
            await rpc("request_operational_staff_team_move", payload),
          )[0];
        } catch (error) {
          if (error instanceof RpcSignatureMissingError) throw new AdminOperationError();
          throw error;
        }
      }
      const legacy = z.array(z.object({
        staff_id: uuid, assignment_id: uuid, operational_team_id: uuid,
      }).strict()).length(1).parse(await rpc("move_operational_staff_team", payload))[0];
      return { ...legacy, move_status: "applied", scheduled_move_id: null, effective_business_date: null };
    },
    async cancelScheduledStaffMove(input) {
      return z.array(teamMoveResultRow).length(1).parse(await rpc(
        "cancel_operational_staff_scheduled_team_move",
        {
          actor_user_id: input.actorUserId,
          target_branch_id: input.branchId,
          target_staff_id: input.staffId,
          target_scheduled_move_id: input.scheduledMoveId,
          expected_assignment_id: input.expectedAssignmentId,
        },
      ))[0];
    },
    async listStaffTransferDestinations(input) {
      await applyDueScheduledTeamMoves({ branchId: input.sourceBranchId });
      return {
        destinations: z.array(staffTransferDestinationRow).max(500).parse(await rpc("list_operational_staff_transfer_destinations", {
          actor_user_id: input.actorUserId,
          p_source_branch_id: input.sourceBranchId,
          p_operational_staff_id: input.staffId,
          p_expected_assignment_id: input.expectedAssignmentId,
        })),
      };
    },
    async transferStaffBranch(input) {
      await applyDueScheduledTeamMoves({ branchId: input.sourceBranchId });
      const functionName = input.scheduledTransferContract === "phase1"
        ? "request_operational_staff_branch_transfer"
        : "transfer_operational_staff_branch";
      const payload = {
        actor_user_id: input.actorUserId,
        p_organization_id: input.organizationId,
        p_source_branch_id: input.sourceBranchId,
        p_operational_staff_id: input.staffId,
        p_expected_assignment_id: input.expectedAssignmentId,
        p_destination_branch_id: input.destinationBranchId,
        p_destination_team_id: input.destinationTeamId,
      };
      if (input.scheduledTransferContract === "phase1") {
        try {
          return z.array(branchTransferRow).length(1).parse(await rpc(functionName, {
            ...payload,
            allow_schedule: true,
          }))[0];
        } catch (error) {
          if (error instanceof RpcSignatureMissingError) throw new AdminOperationError();
          throw error;
        }
      }
      const legacy = z.array(z.object({
        staff_id: uuid, assignment_id: uuid, branch_id: uuid, operational_team_id: uuid,
      }).strict()).length(1).parse(await rpc(functionName, payload))[0];
      return legacy;
    },
    async cancelScheduledStaffBranchTransfer(input) {
      return z.array(branchTransferRow.extend({ move_status: z.literal("cancelled") })).length(1).parse(await rpc(
        "cancel_operational_staff_scheduled_branch_transfer",
        {
          actor_user_id: input.actorUserId,
          target_source_branch_id: input.sourceBranchId,
          target_staff_id: input.staffId,
          target_scheduled_transfer_id: input.scheduledTransferId,
          expected_assignment_id: input.expectedAssignmentId,
        },
      ))[0];
    },
    async isEmployeeLeftCompanyDateDatabaseReady() {
      try {
        const [leaveCheck, removeCheck, colCheck] = await Promise.all([
          client.rpc("leave_operational_staff_company_v2", {
            actor_user_id: null,
            target_branch_id: null,
            target_staff_id: null,
            expected_assignment_id: null,
            effective_leaving_date: null,
          }),
          client.rpc("remove_operational_team_staff_v2", {
            actor_user_id: null,
            target_branch_id: null,
            target_staff_id: null,
            expected_assignment_id: null,
            removal_reason: "left_company",
            removal_note: null,
            effective_leaving_date: null,
          }),
          client.from("operational_staff").select("left_company_date").limit(0),
        ]);
        return (
          leaveCheck.data == null
          && removeCheck.data == null
          && leaveCheck.error?.code === "42501"
          && leaveCheck.error?.message === "staff leave denied"
          && removeCheck.error?.code === "42501"
          && removeCheck.error?.message === "staff removal denied"
          && !colCheck.error
        );
      } catch {
        return false;
      }
    },
    async leaveStaff(input) {
      await applyDueScheduledTeamMoves({ branchId: input.branchId });
      const leaveRow = z.object({
        staff_id: uuid,
        assignment_id: uuid,
        employment_status: z.literal("inactive"),
        left_company_date: optionalStaffDate.optional(),
      }).strict();
      if (input.leftCompanyDate == null) {
        const rows = z.array(leaveRow).length(1).parse(await rpc("leave_operational_staff_company", {
          actor_user_id: input.actorUserId,
          target_branch_id: input.branchId,
          target_staff_id: input.staffId,
          expected_assignment_id: input.expectedAssignmentId,
        }));
        return rows[0];
      }
      const rows = z.array(leaveRow).length(1).parse(await rpc("leave_operational_staff_company_v2", {
        actor_user_id: input.actorUserId,
        target_branch_id: input.branchId,
        target_staff_id: input.staffId,
        expected_assignment_id: input.expectedAssignmentId,
        effective_leaving_date: input.leftCompanyDate,
      }));
      return rows[0];
    },
    async removeStaff(input) {
      await applyDueScheduledTeamMoves({ branchId: input.branchId });
      if (input.leftCompanyDate == null) {
        const rows = z.array(staffRemovalRow).length(1).parse(await rpc("remove_operational_team_staff", {
          actor_user_id: input.actorUserId,
          target_branch_id: input.branchId,
          target_staff_id: input.staffId,
          expected_assignment_id: input.expectedAssignmentId,
          removal_reason: input.reasonCode,
          removal_note: input.reasonNote ?? null,
        }));
        return rows[0];
      }
      const rows = z.array(staffRemovalRow).length(1).parse(await rpc("remove_operational_team_staff_v2", {
        actor_user_id: input.actorUserId,
        target_branch_id: input.branchId,
        target_staff_id: input.staffId,
        expected_assignment_id: input.expectedAssignmentId,
        removal_reason: input.reasonCode,
        removal_note: input.reasonNote ?? null,
        effective_leaving_date: input.leftCompanyDate,
      }));
      return rows[0];
    },
    async listHealthCards(actorUserId, branchId) {
      return {
        health_cards: z.array(healthCardRow).max(500).parse(await rpc("list_operational_staff_health_cards", {
          actor_user_id: actorUserId,
          target_branch_id: branchId,
        })),
      };
    },
    async upsertHealthCard(input) {
      const rows = z.array(healthCardRow).length(1).parse(await rpc("upsert_operational_staff_health_card", {
        actor_user_id: input.actorUserId,
        target_branch_id: input.branchId,
        payload: {
          operational_staff_id: input.staffId,
          certificate_number: input.certificateNumber ?? null,
          status: input.status,
          place_of_issue: input.placeOfIssue ?? null,
          expiry_date: input.expiryDate ?? null,
          date_issue: input.dateIssue ?? null,
          occupation: input.occupation ?? null,
          company: input.company ?? null,
          notes: input.notes ?? null,
        },
      }));
      return { health_card: rows[0] };
    },
    async listSupervisorHealthCards(actorUserId, branchId) {
      return {
        supervisor_health_cards: z.array(supervisorHealthCardListRow).max(500).parse(await rpc("list_branch_supervisor_health_cards", {
          actor_user_id: actorUserId,
          target_branch_id: branchId,
        })),
      };
    },
    async upsertSupervisorHealthCard(input) {
      const rows = z.array(supervisorHealthCardMutationRow).length(1).parse(await rpc("upsert_supervisor_health_card", {
        actor_user_id: input.actorUserId,
        target_branch_id: input.branchId,
        target_supervisor_user_id: input.supervisorUserId,
        payload: {
          certificate_number: input.certificateNumber ?? null,
          status: input.status,
          place_of_issue: input.placeOfIssue ?? null,
          expiry_date: input.expiryDate ?? null,
          date_issue: input.dateIssue ?? null,
          occupation: input.occupation ?? null,
          company: input.company ?? null,
          notes: input.notes ?? null,
        },
      }));
      return { supervisor_health_card: rows[0] };
    },
    async listMonthlyEvaluations(actorUserId, branchId, evaluationMonth) {
      return {
        evaluations: z.array(monthlyEvaluationRow).max(500).parse(await rpc("list_operational_staff_monthly_evaluations", {
        actor_user_id: actorUserId,
        target_branch_id: branchId,
        requested_month: evaluationMonth,
        })),
      };
    },
    async saveMonthlyEvaluation(input) {
      const rows = z.array(monthlyEvaluationRow).length(1).parse(await rpc("save_operational_staff_monthly_evaluation", {
        actor_user_id: input.actorUserId,
        target_branch_id: input.branchId,
        target_staff_id: input.staffId,
        requested_month: input.evaluationMonth,
        new_evaluator_name: input.evaluatorName ?? null,
        score_payload: input.scores,
        new_status: input.status,
      }));
      return { evaluation: rows[0] };
    },
    async getMonthlyEvaluationBatch(input) {
      const data = await rpcObject("get_operational_staff_monthly_evaluation_batch", {
        actor_user_id: input.actorUserId,
        target_branch_id: input.branchId,
        target_operational_team_id: input.operationalTeamId,
        requested_month: `${input.evaluationMonth}-01`,
      }, { allowNullable: true });
      return data ? monthlyEvaluationBatchRow.parse(data) : null;
    },
    async finalizeMonthlyEvaluationBatch(input) {
      const data = await rpcObject("finalize_operational_staff_monthly_evaluations", {
        actor_user_id: input.actorUserId,
        target_branch_id: input.branchId,
        target_operational_team_id: input.operationalTeamId,
        target_month: `${input.evaluationMonth}-01`,
      });
      return finalizeMonthlyEvaluationBatchResult.parse(data);
    },
    async listMonthlyEvaluationFactors() {
      const rows = await rpc("list_operational_staff_monthly_evaluation_factors", {});
      return { factors: z.array(monthlyEvaluationFactorRow).length(30).parse(rows) };
    },
    async listPurchaseLogs(actorUserId, branchId) {
      const rows = await normalizePurchaseRows(await rpc("list_branch_purchase_logs", {
        actor_user_id: actorUserId,
        target_branch_id: branchId,
      }));
      return { purchase_logs: rows };
    },
    async listSupervisorPurchaseRequests(actorUserId, branchId) {
      return await signPurchaseRequestPayload(await rpcObject("list_supervisor_purchase_requests", {
        actor_user_id: actorUserId,
        target_branch_id: branchId,
      }));
    },
    async createSupervisorPurchaseRequest(input) {
      return await signPurchaseRequestPayload(await rpcObject("create_supervisor_purchase_request", {
        actor_user_id: input.actorUserId,
        target_branch_id: input.branchId,
        idempotency_key: input.idempotencyKey,
        request_hash: purchaseRequestCreateRequestHash(input),
        request_category: input.category,
        request_notes: input.notes ?? null,
        request_items: input.items,
      }));
    },
    async uploadSupervisorPurchaseRequestProductPhoto(input) {
      const scopeRows=z.array(purchaseRequestProductPhotoAuthRow).length(1).parse(await rpc("authorize_supervisor_purchase_request_item_product_photo",{
        actor_user_id:input.actorUserId,
        target_branch_id:input.branchId,
        target_request_id:input.requestId,
        target_item_id:input.itemId,
      }));
      const scope=scopeRows[0]!;
      const uploaded=await uploadPurchaseRequestProductPhotoObject({
        organizationId:scope.organization_id,
        branchId:scope.branch_id,
        requestId:scope.request_id,
        itemId:scope.item_id,
        photo:input.photo,
      });
      try{
        const result=purchaseRequestProductPhotoMutationRow.parse(await rpcObject("set_supervisor_purchase_request_item_product_photo",{
          actor_user_id:input.actorUserId,
          target_branch_id:input.branchId,
          target_request_id:input.requestId,
          target_item_id:input.itemId,
          photo_metadata:uploaded,
        }));
        if(result.old_storage_path)await cleanupPurchaseRequestProductPhotoPaths([result.old_storage_path]);
        return{product_photo:await safePurchaseRequestProductPhotoResponse(result.product_photo)};
      }catch(error){
        await cleanupPurchaseRequestProductPhotoPaths([uploaded.storage_path]);
        throw error;
      }
    },
    async removeSupervisorPurchaseRequestProductPhoto(input) {
      const result=purchaseRequestProductPhotoMutationRow.parse(await rpcObject("clear_supervisor_purchase_request_item_product_photo",{
        actor_user_id:input.actorUserId,
        target_branch_id:input.branchId,
        target_request_id:input.requestId,
        target_item_id:input.itemId,
      }));
      if(result.old_storage_path)await cleanupPurchaseRequestProductPhotoPaths([result.old_storage_path]);
      return{product_photo:await safePurchaseRequestProductPhotoResponse(result.product_photo)};
    },
    async listPurchasingPurchaseRequests(input) {
      return await signPurchaseRequestPayload(await rpcObject("list_purchasing_purchase_requests", {
        actor_user_id: input.actorUserId,
        target_organization_id: input.organizationId,
        status_filter: input.status ?? null,
      }));
    },
    async setPurchasingPurchaseRequestStatus(input) {
      const prepared=input.purchaseDetails?await preparePurchaseRequestDetails({organizationId:input.organizationId,requestId:input.requestId,details:input.purchaseDetails}):null;
      try{
        const result=await signPurchaseRequestPayload(await rpcObject("set_purchasing_purchase_request_status", {
          actor_user_id: input.actorUserId,
          target_organization_id: input.organizationId,
          target_request_id: input.requestId,
          next_status: input.status,
          purchase_details: prepared?.details ?? null,
        }));
        if(prepared?.oldPathsToDelete.length)await cleanupPurchaseRequestAttachmentPaths(prepared.oldPathsToDelete);
        return result;
      }catch(error){
        if(prepared?.uploadedPaths.length)await purchaseRequestAttachmentStorage.remove(prepared.uploadedPaths).catch(()=>undefined);
        throw error;
      }
    },
    async cancelPurchasingPurchaseRequest(input) {
      return await signPurchaseRequestPayload(await rpcObject("cancel_purchasing_purchase_request", {
        actor_user_id: input.actorUserId,
        target_organization_id: input.organizationId,
        target_request_id: input.requestId,
      }));
    },
    async savePurchasingPurchaseRequestDetails(input) {
      const prepared=await preparePurchaseRequestDetails({organizationId:input.organizationId,requestId:input.requestId,details:input.purchaseDetails});
      try{
        const result=await signPurchaseRequestPayload(await rpcObject("save_purchasing_purchase_request_details", {
          actor_user_id: input.actorUserId,
          target_organization_id: input.organizationId,
          target_request_id: input.requestId,
          purchase_details: prepared.details,
        }));
        if(prepared.oldPathsToDelete.length)await cleanupPurchaseRequestAttachmentPaths(prepared.oldPathsToDelete);
        return result;
      }catch(error){
        if(prepared.uploadedPaths.length)await purchaseRequestAttachmentStorage.remove(prepared.uploadedPaths).catch(()=>undefined);
        throw error;
      }
    },
    async listPurchasingPurchaseLogs(input) {
      return { purchase_logs: await normalizeManagedPurchaseRows(await rpc("list_purchasing_purchase_logs", {
        actor_user_id: input.actorUserId,
        target_organization_id: input.organizationId,
        branch_filter: input.branchId ?? null,
        payment_status_filter: input.paymentStatus ?? null,
        date_from_filter: input.dateFrom ?? null,
        date_to_filter: input.dateTo ?? null,
        search_filter: input.search ?? null,
      })) };
    },
    async createPurchasingPurchaseLogReceiptReadUrl(input) {
      const result = await client.from("branch_purchase_logs")
        .select("organization_id,branch_id,invoice_storage_path,invoice_original_name,source_type,source_purchase_request_item_id")
        .eq("id", input.purchaseLogId)
        .eq("organization_id", input.organizationId)
        .maybeSingle();
      if (result.error) throw new AdminOperationError();
      const row = result.data ? managedPurchaseLogReceiptRow.parse(result.data) : null;
      if (!row) throw new OperationalAttachmentNotFoundError();
      if (!row.invoice_storage_path && row.source_type === "central_purchasing" && row.source_purchase_request_item_id) {
        const attachment = await client.from("purchase_request_item_attachments")
          .select("storage_path,original_filename")
          .eq("purchase_request_item_id", row.source_purchase_request_item_id)
          .order("position", { ascending: true })
          .limit(1)
          .maybeSingle();
        if (attachment.error) throw new AdminOperationError();
        const sourceAttachment = attachment.data ? purchaseRequestAttachmentReadRow.parse(attachment.data) : null;
        if (!sourceAttachment) throw new OperationalAttachmentNotFoundError();
        const signedUrl = await signPurchaseRequestAttachment(sourceAttachment.storage_path);
        if (!signedUrl) throw new AdminOperationError();
        return { signed_url: signedUrl, expires_in: PURCHASE_INVOICE_SIGNED_URL_SECONDS, original_name: sourceAttachment.original_filename };
      }
      if (!row.invoice_storage_path) throw new OperationalAttachmentNotFoundError();
      const signedUrl = await signPurchaseInvoice(row.invoice_storage_path);
      if (!signedUrl) throw new AdminOperationError();
      return { signed_url: signedUrl, expires_in: PURCHASE_INVOICE_SIGNED_URL_SECONDS, original_name: row.invoice_original_name };
    },
    async createPurchasingPurchaseRequestProductPhotoReadUrl(input) {
      const request = await client.from("purchase_requests")
        .select("id")
        .eq("id", input.requestId)
        .eq("organization_id", input.organizationId)
        .maybeSingle();
      if (request.error) throw new AdminOperationError();
      if (!request.data) throw new OperationalAttachmentNotFoundError();
      const result = await client.from("purchase_request_items")
        .select("product_photo_storage_path,product_photo_original_name")
        .eq("id", input.itemId)
        .eq("purchase_request_id", input.requestId)
        .maybeSingle();
      if (result.error) throw new AdminOperationError();
      const row = result.data ? purchasingProductPhotoReadRow.parse(result.data) : null;
      if (!row?.product_photo_storage_path) throw new OperationalAttachmentNotFoundError();
      const signedUrl = await signPurchaseRequestProductPhoto(row.product_photo_storage_path);
      if (!signedUrl) throw new AdminOperationError();
      return { signed_url: signedUrl, expires_in: PURCHASE_REQUEST_PRODUCT_PHOTO_SIGNED_URL_SECONDS, original_name: row.product_photo_original_name };
    },
    async createPurchasingPurchaseRequestAttachmentReadUrl(input) {
      const request = await client.from("purchase_requests")
        .select("id")
        .eq("id", input.requestId)
        .eq("organization_id", input.organizationId)
        .maybeSingle();
      if (request.error) throw new AdminOperationError();
      if (!request.data) throw new OperationalAttachmentNotFoundError();
      const item = await client.from("purchase_request_items")
        .select("id")
        .eq("id", input.itemId)
        .eq("purchase_request_id", input.requestId)
        .maybeSingle();
      if (item.error) throw new AdminOperationError();
      if (!item.data) throw new OperationalAttachmentNotFoundError();
      const result = await client.from("purchase_request_item_attachments")
        .select("storage_path,original_filename,mime_type")
        .eq("id", input.attachmentId)
        .eq("purchase_request_item_id", input.itemId)
        .maybeSingle();
      if (result.error) throw new AdminOperationError();
      const row = result.data ? purchasingAttachmentReadRow.parse(result.data) : null;
      if (!row) throw new OperationalAttachmentNotFoundError();
      const signedUrl = await signPurchaseRequestAttachment(row.storage_path);
      if (!signedUrl) throw new AdminOperationError();
      return { signed_url: signedUrl, expires_in: PURCHASE_INVOICE_SIGNED_URL_SECONDS, original_name: row.original_filename };
    },
    async createPurchaseLogReceiptReadUrl(input) {
      const result = await client.from("branch_purchase_logs")
        .select("branch_id,invoice_storage_path,invoice_original_name,source_type,source_purchase_request_item_id")
        .eq("id", input.purchaseLogId)
        .maybeSingle();
      if (result.error) throw new AdminOperationError();
      const row = result.data ? purchaseLogReceiptRow.parse(result.data) : null;
      if (!row) throw new OperationalAttachmentNotFoundError();
      await assertSupervisorBranchAccess(input.actorUserId, row.branch_id);
      if (!row.invoice_storage_path && row.source_type === "central_purchasing" && row.source_purchase_request_item_id) {
        const attachment = await client.from("purchase_request_item_attachments")
          .select("storage_path,original_filename")
          .eq("purchase_request_item_id", row.source_purchase_request_item_id)
          .order("position", { ascending: true })
          .limit(1)
          .maybeSingle();
        if (attachment.error) throw new AdminOperationError();
        const sourceAttachment = attachment.data ? purchaseRequestAttachmentReadRow.parse(attachment.data) : null;
        if (!sourceAttachment) throw new OperationalAttachmentNotFoundError();
        const sourceSignedUrl = await signPurchaseRequestAttachment(sourceAttachment.storage_path);
        if (!sourceSignedUrl) throw new AdminOperationError();
        return { signed_url: sourceSignedUrl, expires_in: PURCHASE_INVOICE_SIGNED_URL_SECONDS, original_name: sourceAttachment.original_filename };
      }
      if (!row.invoice_storage_path) throw new OperationalAttachmentNotFoundError();
      const signedUrl = await signPurchaseInvoice(row.invoice_storage_path);
      if (!signedUrl) throw new AdminOperationError();
      return { signed_url: signedUrl, expires_in: PURCHASE_INVOICE_SIGNED_URL_SECONDS, original_name: row.invoice_original_name };
    },
    async createManagedPurchaseLogReceiptReadUrl(input) {
      const result = await client.from("branch_purchase_logs")
        .select("organization_id,branch_id,invoice_storage_path,invoice_original_name,source_type,source_purchase_request_item_id")
        .eq("id", input.purchaseLogId)
        .eq("organization_id", input.organizationId)
        .maybeSingle();
      if (result.error) throw new AdminOperationError();
      const row = result.data ? managedPurchaseLogReceiptRow.parse(result.data) : null;
      if (!row) throw new OperationalAttachmentNotFoundError();
      if (!row.invoice_storage_path && row.source_type === "central_purchasing" && row.source_purchase_request_item_id) {
        const attachment = await client.from("purchase_request_item_attachments")
          .select("storage_path,original_filename")
          .eq("purchase_request_item_id", row.source_purchase_request_item_id)
          .order("position", { ascending: true })
          .limit(1)
          .maybeSingle();
        if (attachment.error) throw new AdminOperationError();
        const sourceAttachment = attachment.data ? purchaseRequestAttachmentReadRow.parse(attachment.data) : null;
        if (!sourceAttachment) throw new OperationalAttachmentNotFoundError();
        const sourceSignedUrl = await signPurchaseRequestAttachment(sourceAttachment.storage_path);
        if (!sourceSignedUrl) throw new AdminOperationError();
        return { signed_url: sourceSignedUrl, expires_in: PURCHASE_INVOICE_SIGNED_URL_SECONDS, original_name: sourceAttachment.original_filename };
      }
      if (!row.invoice_storage_path) throw new OperationalAttachmentNotFoundError();
      const signedUrl = await signPurchaseInvoice(row.invoice_storage_path);
      if (!signedUrl) throw new AdminOperationError();
      return { signed_url: signedUrl, expires_in: PURCHASE_INVOICE_SIGNED_URL_SECONDS, original_name: row.invoice_original_name };
    },
    async createPurchaseLog(input) {
      let invoicePath: string | null = null;
      let invoiceOriginalName: string | null = null;
      let invoiceMime: z.infer<typeof purchaseInvoiceMime> | null = null;
      if (input.invoice) {
        const inspected = inspectMaintenancePurchaseReceipt(input.invoice.bytes, input.invoice.mimeType);
        invoiceMime = inspected.mime;
        invoiceOriginalName = input.invoice.originalName.trim().slice(0, 180) || `invoice.${inspected.extension}`;
        invoicePath = `branches/${input.branchId}/purchase-logs/${randomUUID()}/${safeFileName(invoiceOriginalName, inspected.extension)}`;
        const upload = await purchaseInvoiceStorage.upload(invoicePath, input.invoice.bytes, {
          contentType: inspected.mime,
          cacheControl: "300",
          upsert: false,
          metadata: { byteSize: String(input.invoice.bytes.length), mimeType: inspected.mime, originalName: invoiceOriginalName },
        });
        if (upload.error) throw new AdminOperationError();
      }
      try {
        const rows = await normalizePurchaseRows(await rpc("create_branch_purchase_log", {
          actor_user_id: input.actorUserId,
          target_branch_id: input.branchId,
          payload: { ...input.payload, invoice_storage_path: invoicePath, invoice_original_name: invoiceOriginalName },
        }));
        return { purchase_log: rows[0] };
      } catch (error) {
        if (invoicePath) {
          await purchaseInvoiceStorage.remove([invoicePath]);
        }
        void invoiceMime;
        throw error;
      }
    },
    async updatePurchaseLogPaymentStatus(input) {
      const rows = await normalizePurchaseRows(await rpc("update_branch_purchase_log_payment_status", {
        actor_user_id: input.actorUserId,
        target_branch_id: input.branchId,
        target_purchase_log_id: input.purchaseLogId,
        new_payment_status: input.paymentStatus,
        new_reimbursement_note: input.reimbursementNote ?? null,
        new_reimbursement_paid_by_name: input.reimbursementPaidByName ?? null,
      }));
      return { purchase_log: rows[0] };
    },
    async updatePurchaseLog(input) {
      const rows = await normalizePurchaseRows(await rpc("update_branch_purchase_log", {
        actor_user_id: input.actorUserId,
        target_branch_id: input.branchId,
        target_purchase_log_id: input.purchaseLogId,
        expected_revision: input.expectedRevision,
        correction_reason: input.correctionReason,
        payload: input.payload,
      }));
      return { purchase_log: rows[0] };
    },
    async softDeletePurchaseLog(input) {
      const rows = await normalizePurchaseRows(await rpc("soft_delete_branch_purchase_log", {
        actor_user_id: input.actorUserId,
        target_branch_id: input.branchId,
        target_purchase_log_id: input.purchaseLogId,
        expected_revision: input.expectedRevision,
        delete_reason: input.deleteReason,
        delete_reason_note: input.deleteReasonNote ?? null,
      }));
      return { purchase_log: rows[0] };
    },
    async listSupplierReceivings(actorUserId, branchId, filters) {
      const rows = await normalizeSupplierReceivingRows(await rpc("list_branch_supplier_receivings", {
        actor_user_id: actorUserId,
        target_branch_id: branchId,
      }));
      return { supplier_receivings: rows.filter((row) => {
        const receivingDate = supplierReceivingLocalDate(row.created_at);
        return (!filters?.dateFrom || receivingDate >= filters.dateFrom) && (!filters?.dateTo || receivingDate <= filters.dateTo);
      }) };
    },
    async createSupplierReceivingPhotoReadUrl(input) {
      const result = await client.from("branch_supplier_receivings")
        .select("branch_id,photo_storage_path,photo_original_name")
        .eq("id", input.supplierReceivingId)
        .maybeSingle();
      if (result.error) throw new AdminOperationError();
      const row = result.data ? supplierReceivingPhotoRow.parse(result.data) : null;
      if (!row?.photo_storage_path) throw new OperationalAttachmentNotFoundError();
      await assertSupervisorBranchAccess(input.actorUserId, row.branch_id);
      const signedUrl = await signSupplierReceivingPhoto(row.photo_storage_path);
      if (!signedUrl) throw new AdminOperationError();
      return { signed_url: signedUrl, expires_in: SUPPLIER_RECEIVING_PHOTO_SIGNED_URL_SECONDS, original_name: row.photo_original_name };
    },
    async createManagedSupplierReceivingPhotoReadUrl(input) {
      const result = await client.from("branch_supplier_receivings")
        .select("organization_id,branch_id,photo_storage_path,photo_original_name")
        .eq("id", input.supplierReceivingId)
        .eq("organization_id", input.organizationId)
        .maybeSingle();
      if (result.error) throw new AdminOperationError();
      const row = result.data ? managedSupplierReceivingPhotoRow.parse(result.data) : null;
      if (!row?.photo_storage_path) throw new OperationalAttachmentNotFoundError();
      const signedUrl = await signSupplierReceivingPhoto(row.photo_storage_path);
      if (!signedUrl) throw new AdminOperationError();
      return { signed_url: signedUrl, expires_in: SUPPLIER_RECEIVING_PHOTO_SIGNED_URL_SECONDS, original_name: row.photo_original_name };
    },
    async listBranchSuppliers(actorUserId, branchId) {
      return { suppliers: normalizeBranchSupplierRows(await rpc("list_branch_suppliers", {
        actor_user_id: actorUserId,
        target_branch_id: branchId,
      })) };
    },
    async createBranchSupplier(input) {
      const rows = normalizeBranchSupplierRows(await rpc("create_branch_supplier", {
        actor_user_id: input.actorUserId,
        target_branch_id: input.branchId,
        payload: {
          supplier_name_en: input.supplierNameEn,
          supplier_name_ar: input.supplierNameAr ?? null,
        },
      }));
      if (rows.length !== 1) throw new AdminOperationError();
      return { supplier: rows[0] };
    },
    async createSupplierReceiving(input) {
      let photoPath: string | null = null;
      let photoOriginalName: string | null = null;
      if (input.photo) {
        const inspected = inspectSupplierReceivingPhoto(input.photo.bytes, input.photo.mimeType);
        photoOriginalName = input.photo.originalName.trim().slice(0, 180) || `photo.${inspected.extension}`;
        photoPath = `branches/${input.branchId}/supplier-receivings/${randomUUID()}/${safeFileName(photoOriginalName, inspected.extension, "photo")}`;
        const upload = await supplierReceivingPhotoStorage.upload(photoPath, input.photo.bytes, {
          contentType: inspected.mime,
          cacheControl: "300",
          upsert: false,
          metadata: { byteSize: String(input.photo.bytes.length), mimeType: inspected.mime, originalName: photoOriginalName },
        });
        if (upload.error) throw new AdminOperationError();
      }
      try {
        const rows = await normalizeSupplierReceivingRows(await rpc("create_branch_supplier_receiving", {
          actor_user_id: input.actorUserId,
          target_branch_id: input.branchId,
          payload: { ...input.payload, photo_storage_path: photoPath, photo_original_name: photoOriginalName },
        }));
        return { supplier_receiving: rows[0] };
      } catch (error) {
        if (photoPath) {
          await supplierReceivingPhotoStorage.remove([photoPath]);
        }
        throw error;
      }
    },
    async listSupervisorMaintenanceIssues(actorUserId, branchId, contract="phase1") {
      const rawRows=await rpc(contract==="phase1"?"list_supervisor_maintenance_issues_v2":"list_supervisor_maintenance_issues", {
        actor_user_id: actorUserId,
        target_branch_id: branchId,
      });
      return { maintenance_issues: contract==="phase1"
        ? await normalizeMaintenanceIssueRows(rawRows,actorUserId,null)
        : await normalizeLegacyMaintenanceIssueRows(rawRows,actorUserId,null) };
    },
    async createSupervisorMaintenanceIssue(input) {
      let uploaded:Array<{id:string;storage_path:string;original_filename:string;mime_type:z.infer<typeof maintenanceIssuePhotoMime>;size_bytes:number}>=[];
      const photos=input.photos?.filter((photo)=>photo.bytes.length>0)??(input.photo?[input.photo]:[]);
      const issueId=(input.idempotencyKey||photos.length)?randomUUID():null;
      try{
        const finishStorageUpload=startMaintenanceSubmitDiagnosticStage(input.diagnostics,"storage_upload");
        try {
          if(issueId)uploaded=await uploadMaintenanceIssuePhotos(issueId,"issue",photos);
          finishStorageUpload("success");
        } catch (error) {
          finishStorageUpload("failure","storage_failure");
          throw error;
        }
        const payload={...input.payload,...(issueId?{issue_id:issueId}:{}),...(input.idempotencyKey?{idempotency_key:input.idempotencyKey}:{}),...(uploaded.length?{before_photos:uploaded}:{})};
        const phase1=input.contract!=="legacy";
        const functionName=uploaded.length
          ? phase1?"create_supervisor_maintenance_issue_with_photo_v2":"create_supervisor_maintenance_issue_with_photo"
          : phase1?"create_supervisor_maintenance_issue_v2":"create_supervisor_maintenance_issue";
        const finishCreateRpc=startMaintenanceSubmitDiagnosticStage(input.diagnostics,"rpc");
        let rpcErrorCode:string|null=null;
        let undefinedObject:MaintenanceUndefinedObjectIdentity|null=null;
        let rawRows:unknown[];
        try{
          rawRows=await rpc(functionName, {
            actor_user_id: input.actorUserId,
            target_branch_id: input.branchId,
            payload,
          },{onError:(error)=>{rpcErrorCode=error.code??null;undefinedObject=parseMaintenanceUndefinedObjectIdentity(error.code,error.message);}});
          finishCreateRpc("success");
        }catch(error){
          finishCreateRpc("failure",maintenanceSubmitSafeCategory(rpcErrorCode,"rpc_failure"),rpcErrorCode,undefinedObject);
          throw error;
        }
        const finishResponseParse=startMaintenanceSubmitDiagnosticStage(input.diagnostics,"response_parse");
        let rows:Array<{id:string}>;
        try{
          rows=phase1
            ? await normalizeMaintenanceIssueRows(rawRows,input.actorUserId,null,undefined,input.diagnostics)
            : await normalizeLegacyMaintenanceIssueRows(rawRows,input.actorUserId,null,undefined,input.diagnostics);
          if (rows.length !== 1) throw new AdminOperationError();
          finishResponseParse("success");
        }catch(error){
          finishResponseParse("failure","response_schema");
          throw error;
        }
        const created=issueId?rows[0].id===issueId:true;
        if(uploaded.length&&!created){
          const finishStorageCleanup=startMaintenanceSubmitDiagnosticStage(input.diagnostics,"storage_cleanup");
          try {
            await maintenanceIssuePhotoStorage.remove(uploaded.map((photo)=>photo.storage_path));
            finishStorageCleanup("success");
          } catch {
            finishStorageCleanup("failure","cleanup_failure");
          }
        }
        return { maintenance_issue: rows[0], created };
      }catch(error){
        if(uploaded.length){
          const finishStorageCleanup=startMaintenanceSubmitDiagnosticStage(input.diagnostics,"storage_cleanup");
          try {
            await maintenanceIssuePhotoStorage.remove(uploaded.map((photo)=>photo.storage_path));
            finishStorageCleanup("success");
          } catch (cleanupError) {
            finishStorageCleanup("failure","cleanup_failure");
            throw cleanupError;
          }
        }
        throw error;
      }
    },
    async createManagerOfficeMaintenanceIssue(input) {
      let uploaded:Array<{id:string;storage_path:string;original_filename:string;mime_type:z.infer<typeof maintenanceIssuePhotoMime>;size_bytes:number}>=[];
      const photos=input.photos?.filter((photo)=>photo.bytes.length>0)??(input.photo?[input.photo]:[]);
      const issueId=(input.idempotencyKey||photos.length)?randomUUID():null;
      try{
        if(issueId)uploaded=await uploadMaintenanceIssuePhotos(issueId,"issue",photos);
        const payload={...input.payload,...(issueId?{issue_id:issueId}:{}),...(input.idempotencyKey?{idempotency_key:input.idempotencyKey}:{}),...(uploaded.length?{before_photos:uploaded}:{})};
        const phase1=input.contract!=="legacy";
        const functionName=uploaded.length
          ? phase1?"create_manager_office_maintenance_issue_with_photo_v2":"create_manager_office_maintenance_issue_with_photo"
          : phase1?"create_manager_office_maintenance_issue_v2":"create_manager_office_maintenance_issue";
        const rawRows=await rpc(functionName, {
          actor_user_id: input.actorUserId,
          target_organization_id: input.organizationId,
          payload,
        });
        const rows=phase1
          ? await normalizeMaintenanceIssueRows(rawRows,input.actorUserId,null)
          : await normalizeLegacyMaintenanceIssueRows(rawRows,input.actorUserId,null);
        if (rows.length !== 1) throw new AdminOperationError();
        const created=issueId?rows[0].id===issueId:true;
        if(uploaded.length&&!created)await maintenanceIssuePhotoStorage.remove(uploaded.map((photo)=>photo.storage_path)).catch(()=>undefined);
        return { maintenance_issue: rows[0], created };
      }catch(error){
        if(uploaded.length)await maintenanceIssuePhotoStorage.remove(uploaded.map((photo)=>photo.storage_path));
        throw error;
      }
    },
    async listMaintenanceIssues(input) {
      const phase1=input.contract!=="legacy";
      const rpcStart = performance.now();
      const rawRows=await rpc(phase1?"list_maintenance_issues_v2":"list_maintenance_issues", {
        actor_user_id: input.actorUserId ?? null,
        access_user_id: input.accessUserId ?? null,
        target_organization_id: input.organizationId,
      });
      if (input.timingCollector) {
        input.timingCollector.listIssuesRpcMs = Math.round((performance.now() - rpcStart) * 100) / 100;
        input.timingCollector.issueCount = Array.isArray(rawRows) ? rawRows.length : 0;
      }
      return { maintenance_issues: phase1
        ? await normalizeMaintenanceIssueRows(rawRows,input.actorUserId,input.accessUserId,input.timingCollector)
        : await normalizeLegacyMaintenanceIssueRows(rawRows,input.actorUserId,input.accessUserId,input.timingCollector) };
    },
    async updateMaintenanceIssue(input) {
      let uploaded:Array<{id:string;storage_path:string;original_filename:string;mime_type:z.infer<typeof maintenanceIssuePhotoMime>;size_bytes:number}>=[];
      const repairPhotos=input.repairPhotos?.filter((photo)=>photo.bytes.length>0)??(input.repairPhoto?[input.repairPhoto]:[]);
      try{
        if(repairPhotos.length)uploaded=await uploadMaintenanceIssuePhotos(input.issueId,"repair",repairPhotos);
        const functionName=uploaded.length?"update_maintenance_issue_with_repair_photo":"update_maintenance_issue";
        const commonInput={
          actor_user_id: input.actorUserId ?? null,
          access_user_id: input.accessUserId ?? null,
          target_issue_id: input.issueId,
          new_status: input.status,
          new_note: input.note ?? null,
          ...(uploaded.length?{repair_photo:uploaded}:{}),
          new_responsible_person_name:input.responsiblePersonName??null,
        };
        const rpcInput=input.contract==="phase1"?{
          ...commonInput,
          expected_revision:input.expectedRevision,
          new_planned_repair_date:input.plannedRepairDate??null,
          planned_repair_change_reason:input.plannedRepairChangeReason??null,
        }:commonInput;
        const finishUpdateRpc=startMaintenanceSubmitDiagnosticStage(input.diagnostics,"rpc");
        let rpcErrorCode:string|null=null;
        let rawRows:unknown[];
        try {
          rawRows=await rpc(functionName,rpcInput,{onError:(error)=>{rpcErrorCode=error.code??null;}});
          finishUpdateRpc("success");
        } catch (error) {
          finishUpdateRpc("failure",maintenanceSubmitSafeCategory(rpcErrorCode,"unknown"),rpcErrorCode);
          throw error;
        }
        // The DB intentionally retains legacy overloads during rollout; they return the pre-Phase-1 row shape.
        const rows = input.contract==="phase1"
          ? await normalizeMaintenanceIssueRows(rawRows,input.actorUserId,input.accessUserId)
          : await normalizeLegacyMaintenanceIssueRows(rawRows,input.actorUserId,input.accessUserId);
        if (rows.length !== 1) throw new AdminOperationError();
        return { maintenance_issue: rows[0] };
      }catch(error){
        if(uploaded.length)await maintenanceIssuePhotoStorage.remove(uploaded.map((photo)=>photo.storage_path));
        throw error;
      }
    },
    async listMaintenancePurchases(actorUserId,issueId){return{maintenance_purchases:await normalizeMaintenancePurchases(await rpc("list_maintenance_purchase_logs",{actor_user_id:actorUserId,target_issue_id:issueId}))};},
    async listMaintenancePurchaseBranches(input){return{branches:z.array(z.object({id:uuid,name:z.string(),name_ar:optionalStaffText}).strict()).max(500).parse(await rpc("list_maintenance_purchase_branches",{actor_user_id:input.actorUserId}))};},
    async createMaintenancePurchase(input){
      const receipts=input.receipts?.filter((receipt)=>receipt.bytes.length>0)??[];
      if(receipts.length>MAX_MAINTENANCE_PURCHASE_PHOTOS){
        const finishEvidenceValidation=startMaintenancePurchaseDiagnosticStage(input.diagnostics,"evidence_validation");
        finishEvidenceValidation("failure","validation");
        throw new AdminOperationError();
      }
      const purchaseId=randomUUID();
      const canonicalPayload=input.payload;
      const requestHash=input.idempotencyKey?maintenancePurchaseRequestHash({issueId:input.issueId,payload:canonicalPayload,receipts}):null;
      const uploaded:Array<{id:string;storage_path:string;original_filename:string;mime_type:z.infer<typeof maintenancePurchaseReceiptMime>;size_bytes:number;position:number}>=[];
      try{
        let purchaseScope:{organization_id:string}|null=null;
        if(receipts.length>0){
          const finishScopeResolution=startMaintenancePurchaseDiagnosticStage(input.diagnostics,"scope_resolution");
          let scopeErrorCode:string|null=null;
          try{
            purchaseScope=z.array(z.object({organization_id:uuid}).strict()).length(1).parse(await rpc("resolve_maintenance_purchase_scope",{actor_user_id:input.actorUserId,target_issue_id:input.issueId??null},{onError:(error)=>{scopeErrorCode=error.code??null;}}))[0]??null;
            finishScopeResolution("success");
          }catch(error){
            finishScopeResolution("failure","rpc",scopeErrorCode);
            throw error;
          }
        }
        const finishEvidenceValidation=startMaintenancePurchaseDiagnosticStage(input.diagnostics,"evidence_validation");
        let prepared:Array<{receipt:(typeof receipts)[number];inspected:ReturnType<typeof inspectMaintenancePurchaseReceipt>;originalName:string;storageName:string}>;
        try{
          prepared=receipts.map((receipt,index)=>{
            const inspected=inspectMaintenancePurchaseReceipt(receipt.bytes,receipt.mimeType);
            return{receipt,inspected,originalName:safeOriginalFileName(receipt.originalName,`receipt-${index+1}.${inspected.extension}`),storageName:`${randomUUID()}-${safeFileName(receipt.originalName,inspected.extension,`receipt-${index+1}`)}`};
          });
          finishEvidenceValidation("success");
        }catch(error){
          finishEvidenceValidation("failure","validation");
          throw error;
        }
        const finishStorageUpload=startMaintenancePurchaseDiagnosticStage(input.diagnostics,"storage_upload");
        let storageErrorCode:string|null=null;
        try{
          for(const [index,{receipt,inspected,originalName,storageName}]of prepared.entries()){
            const path=`maintenance/${purchaseScope?.organization_id}/purchases/${purchaseId}/${storageName}`;
            const upload=await maintenanceReceiptStorage.upload(path,receipt.bytes,{contentType:inspected.mime,upsert:false,metadata:{byteSize:String(receipt.bytes.length),mimeType:inspected.mime,originalName}});
            if(upload.error){storageErrorCode="statusCode"in upload.error?String(upload.error.statusCode):null;throw new AdminOperationError();}
            uploaded.push({id:randomUUID(),storage_path:path,original_filename:originalName,mime_type:inspected.mime,size_bytes:receipt.bytes.length,position:index+1});
          }
          finishStorageUpload("success");
        }catch(error){
          finishStorageUpload("failure","storage",storageErrorCode);
          throw error;
        }
        const first=uploaded[0];
        const finishPurchaseRpc=startMaintenancePurchaseDiagnosticStage(input.diagnostics,"purchase_rpc");
        let rpcErrorCode:string|null=null;
        let undefinedObject:MaintenanceUndefinedObjectIdentity|null=null;
        let rawRows:unknown[];
        try{
          rawRows=await rpc("create_maintenance_purchase_log_v2",{actor_user_id:input.actorUserId,target_issue_id:input.issueId??null,payload:{...canonicalPayload,purchase_id:purchaseId,idempotency_key:input.idempotencyKey??null,request_hash:requestHash,receipt_storage_path:first?.storage_path??null,receipt_original_name:first?.original_filename??null,attachments:uploaded}},{onError:(error)=>{rpcErrorCode=error.code??null;undefinedObject=parseMaintenanceUndefinedObjectIdentity(error.code,error.message);}});
          finishPurchaseRpc("success");
        }catch(error){
          finishPurchaseRpc("failure","rpc",rpcErrorCode,undefinedObject);
          throw error;
        }
        const finishResponseParse=startMaintenancePurchaseDiagnosticStage(input.diagnostics,"response_parse");
        let rows:Awaited<ReturnType<typeof normalizeMaintenancePurchaseMutations>>;
        try{
          rows=await normalizeMaintenancePurchaseMutations(rawRows);
          finishResponseParse("success");
        }catch(error){
          finishResponseParse("failure","response");
          throw error;
        }
        const created=rows[0]?.id===purchaseId;
        if(uploaded.length&&!created){
          const finishStorageCleanup=startMaintenancePurchaseDiagnosticStage(input.diagnostics,"storage_cleanup");
          try{await maintenanceReceiptStorage.remove(uploaded.map((item)=>item.storage_path));finishStorageCleanup("success");}
          catch{finishStorageCleanup("failure","cleanup");}
        }
        return{maintenance_purchase:rows[0],created};
      }catch(error){
        if(uploaded.length>0){
          const finishStorageCleanup=startMaintenancePurchaseDiagnosticStage(input.diagnostics,"storage_cleanup");
          try{await maintenanceReceiptStorage.remove(uploaded.map((item)=>item.storage_path));finishStorageCleanup("success");}
          catch(cleanupError){finishStorageCleanup("failure","cleanup");throw cleanupError;}
        }
        throw error;
      }
    },
    async reimburseMaintenancePurchase(input){const rows=await normalizeMaintenancePurchaseMutations(await rpc("reimburse_maintenance_purchase_log_v2",{actor_user_id:input.actorUserId,target_purchase_id:input.purchaseId,new_note:input.reimbursementNote??null}));return{maintenance_purchase:rows[0]};},
    async listMaintenancePurchaseHistory(input){return{maintenance_purchases:await normalizeManagedMaintenancePurchases(await rpc("list_maintenance_purchase_history",{actor_user_id:input.actorUserId,purchase_type_filter:input.purchaseType}))};},
    async listMaintenancePurchaseHistoryPage(input){return normalizeMaintenancePurchaseHistoryPage(await rpcObject("get_maintenance_purchase_history_page",{actor_user_id:input.actorUserId,purchase_type_filter:input.purchaseType,requested_page:input.page,requested_page_size:input.pageSize}));},
    async getSupervisorDailyAuditCurrentState(input){return dailyAuditCurrent.parse(await rpcObject("get_supervisor_daily_audit_current_state",{actor_user_id:input.actorUserId,target_branch_id:input.branchId,target_business_date:input.businessDate}));},
    async saveSupervisorDailyAuditDraft(input){return dailyAuditCurrent.parse(await rpcObject("save_supervisor_daily_audit_draft",{actor_user_id:input.actorUserId,target_branch_id:input.branchId,target_business_date:input.businessDate,expected_revision:input.expectedRevision,auditor_kind:input.auditorKind,auditor_id:input.auditorId,auditor_name_snapshot:input.auditorDisplayName,access_credential_version:input.accessCredentialVersion,items:input.items}));},
    async submitSupervisorDailyAudit(input){return dailyAuditCurrent.parse(await rpcObject("submit_supervisor_daily_audit",{actor_user_id:input.actorUserId,target_branch_id:input.branchId,target_business_date:input.businessDate,expected_revision:input.expectedRevision,auditor_kind:input.auditorKind,auditor_id:input.auditorId,auditor_name_snapshot:input.auditorDisplayName,access_credential_version:input.accessCredentialVersion,items:input.items,idempotency_key:input.idempotencyKey??null}));},
    async listManagedMaintenancePurchases(input){return{maintenance_purchases:await normalizeManagedMaintenancePurchases(await rpc("list_managed_maintenance_purchases",{actor_user_id:input.actorUserId,target_organization_id:input.organizationId,branch_filter:input.branchId??null,issue_status_filter:input.issueStatus??null,payment_status_filter:input.paymentStatus??null,vendor_filter:input.vendor??null,date_from_filter:input.dateFrom??null,date_to_filter:input.dateTo??null,purchase_type_filter:input.purchaseType??null}))};},
    async createManagedMaintenancePurchaseReceiptReadUrl(input){
      const metadata=z.array(managedMaintenancePurchaseAttachmentReadRow).max(1).parse(await rpc("get_managed_maintenance_purchase_receipt_metadata",{actor_user_id:input.actorUserId,target_organization_id:input.organizationId,target_purchase_id:input.purchaseId,target_attachment_id:input.attachmentId??null}))[0];
      if(!metadata?.storage_path)throw new OperationalAttachmentNotFoundError();
      const signedUrl=await signMaintenanceReceipt(metadata.storage_path);
      if(!signedUrl)throw new AdminOperationError();
      return{signed_url:signedUrl,expires_in:PURCHASE_INVOICE_SIGNED_URL_SECONDS,original_name:metadata.original_filename};
    },
    async getManagedOperationsSummary(input) {
      await applyDueScheduledTeamMoves({ organizationId: input.organizationId });
      return managementOperationsSummarySchema.parse(await rpcObject("get_managed_operations_summary", {
        actor_user_id: input.actorUserId,
        target_organization_id: input.organizationId,
        branch_filter: input.branchId ?? null,
        requested_month: `${input.month}-01`,
      }));
    },
    async listManagedStaff(input) {
      await applyDueScheduledTeamMoves({ organizationId: input.organizationId });
      const rows = z.array(z.object({
        staff_id: uuid, display_name: z.string(), employment_status: employment,
        staff_code: staffCode, country_code: countryCode,
        branch_id: uuid, branch_name: z.string(), supervisor_user_id: uuid.nullable(),
        supervisor_name: z.string().nullable(), team_id: uuid.nullable(), assignment_id: uuid.nullable(),
        operational_roles: roles.nullable(), duty_status: duty.nullable(),
        total_count: z.number().int().nonnegative(),
      }).strict()).max(50).parse(await rpc("list_managed_operational_staff", {
        actor_user_id: input.actorUserId, target_organization_id: input.organizationId,
        requested_page: input.page, requested_page_size: input.pageSize,
        search_term: input.search ?? null, branch_filter: input.branchId ?? null,
        supervisor_filter: input.supervisorUserId ?? null,
        role_filter: input.role ?? null, employment_filter: input.employmentStatus ?? null,
        requested_date: input.date ?? null,
      }));
      return {
        staff: rows.map(({ total_count, ...row }) => {
          void total_count;
          return row;
        }),
        total: rows[0]?.total_count ?? 0,
      };
    },
    async listManagedEmployeeTeam(input) {
      await applyDueScheduledTeamMoves({ organizationId: input.organizationId });
      const parsed = z.object({
        employees: z.array(z.object({
          staff_id: uuid, display_name: z.string(), staff_code: staffCode, employment_status: employment,
          left_company_date: optionalStaffDate.optional(),
          country_code: countryCode, company_name: optionalStaffText, iqama_number: optionalStaffText, phone_number: optionalStaffText, email: optionalStaffText,
          branch_id: uuid, branch_name: z.string(), branch_name_ar: optionalStaffText, supervisor_name: optionalStaffText, supervisor_name_ar: optionalStaffText,
          assignment_id: uuid.nullable(), operational_team_id: uuid.nullable(), operational_team_name: optionalStaffText,
          operational_roles: roles.nullable(), duty_status: duty.nullable(),
          supervisor_training_status: z.enum(["training"]).nullable(),
        }).strict()).max(500),
        operational_teams: z.array(z.object({
          id: uuid, branch_id: uuid, branch_name: z.string(), branch_name_ar: optionalStaffText,
          name: z.string(), active: z.boolean(),
        }).strict()).max(500),
        health_cards: z.array(healthCardRow.extend({ display_name: z.string(), branch_id: uuid, branch_name: z.string(), branch_name_ar: optionalStaffText }).strict()).max(500),
        monthly_evaluations: z.array(monthlyEvaluationRow.extend({ display_name: z.string(), branch_id: uuid, branch_name: z.string(), branch_name_ar: optionalStaffText }).strict()).max(500),
      }).strict().parse(await rpcObject("list_managed_employee_team", {
        actor_user_id: input.actorUserId, target_organization_id: input.organizationId,
        branch_filter: input.branchId ?? null, requested_month: `${input.month}-01`,
      }));
      if (input.includeLeftCompanyDate) return parsed;
      return {
        ...parsed,
        employees: parsed.employees.map(({ left_company_date: _omitted, ...employee }) => employee),
      };
    },
    async listManagedPeopleDirectory(input) {
      const branch = z.object({
        id: uuid, name: z.string(), name_ar: optionalStaffText, code: z.string(),
      }).strict();
      const common = {
        person_id: uuid,
        person_code: optionalStaffText,
        phone_number: optionalStaffText,
        email: optionalStaffText,
        iqama_number: optionalStaffText,
        iqama_expiry_date: optionalStaffDate,
        joined_at: z.string(),
        new_until: z.string(),
        is_new: z.boolean(),
      } as const;
      const staff = z.object({
        person_type: z.literal("staff"),
        ...common,
        display_name: z.string(),
        country_code: countryCode,
        display_name_ar: z.null(),
        branches: z.array(branch).length(1),
        status: z.enum(["active", "on_vacation", "left_company", "promoted_to_supervisor"]),
        staff_id: uuid,
        employment_status: employment,
        left_company_date: optionalStaffDate.optional(),
        company_name: optionalStaffText,
        supervisor_name: optionalStaffText,
        supervisor_name_ar: optionalStaffText,
        assignment_id: uuid.nullable(),
        operational_team_id: uuid.nullable(),
        operational_team_name: optionalStaffText,
        operational_roles: roles.nullable(),
        duty_status: duty.nullable(),
        supervisor_training_status: z.literal("training").nullable(),
      }).strict();
      const supervisor = z.object({
        person_type: z.literal("supervisor"),
        ...common,
        display_name: z.string().nullable(),
        country_code: z.string().regex(/^[A-Z]{2}$/).nullable(),
        display_name_ar: optionalStaffText,
        branches: z.array(branch).min(1),
        status: z.enum(["active", "disabled", "password_change_required"]),
        supervisor_role: z.enum(["supervisor", "training_supervisor"]),
      }).strict();
      const trainingSupervisor = z.object({
        person_type: z.literal("training_supervisor"),
        ...common,
        display_name: z.string().nullable(),
        country_code: z.string().regex(/^[A-Z]{2}$/).nullable(),
        display_name_ar: optionalStaffText,
        branches: z.array(branch).min(1),
        status: z.enum(["active", "disabled", "password_change_required"]),
        supervisor_role: z.enum(["supervisor", "training_supervisor"]),
      }).strict();
      const supervisorHealthCardBranch = z.object({
        id: uuid, name: z.string(), name_ar: optionalStaffText,
      }).strict();
      const supervisorHealthCard = z.object({
        id: uuid.nullable(),
        supervisor_user_id: uuid,
        display_name: z.string(),
        display_name_ar: optionalStaffText,
        person_code: optionalStaffText,
        assignment_role: z.enum(["primary", "backup"]),
        branch_id: uuid,
        branch_name: z.string(),
        branch_name_ar: optionalStaffText,
        branches: z.array(supervisorHealthCardBranch).min(1),
        operational_team_ids: z.array(uuid).min(1),
        team_assignment_roles: z.record(uuid, z.enum(["primary", "backup"])),
        certificate_number: optionalStaffText,
        status: healthCardStatus,
        place_of_issue: optionalStaffText,
        expiry_date: optionalStaffDate,
        date_issue: optionalStaffDate,
        occupation: optionalStaffText,
        company: optionalStaffText,
        branch_name_snapshot: optionalStaffText,
        notes: optionalStaffText,
        updated_at: z.string().nullable(),
      }).strict();
      const baseSchema = z.object({
        people: z.array(z.discriminatedUnion("person_type", [staff, supervisor, trainingSupervisor])).max(1000),
        people_total: z.number().int().nonnegative(),
        people_limit: z.literal(1000),
        people_truncated: z.boolean(),
        operational_teams: z.array(z.object({
          id: uuid, branch_id: uuid, branch_name: z.string(), branch_name_ar: optionalStaffText,
          name: z.string(), active: z.boolean(),
        }).strict()),
        health_cards: z.array(z.object({
          id: uuid, operational_staff_id: uuid, display_name: z.string(), branch_id: uuid,
          branch_name: z.string(), branch_name_ar: optionalStaffText,
          certificate_number: optionalStaffText, status: healthCardStatus,
          place_of_issue: optionalStaffText, expiry_date: optionalStaffDate,
          date_issue: optionalStaffDate, occupation: optionalStaffText,
          company: optionalStaffText, branch_name_snapshot: optionalStaffText,
          notes: optionalStaffText, updated_at: z.string(),
        }).strict()),
        monthly_evaluations: z.array(z.object({
          id: uuid, operational_staff_id: uuid, display_name: z.string(), branch_id: uuid,
          branch_name: z.string(), branch_name_ar: optionalStaffText,
          evaluation_month: z.iso.date(), evaluator_name: optionalStaffText,
          status: monthlyEvaluationStatus,
          average_score: managedMonthlyEvaluationAverageScore,
          scores: z.array(monthlyEvaluationScore).max(100), updated_at: z.string(),
        }).strict()),
      }).strict();
      const validateCounts = (
        value: z.infer<typeof baseSchema>,
        context: z.RefinementCtx,
      ) => {
        if (value.people.length !== Math.min(value.people_total, value.people_limit)) {
          context.addIssue({ code: "custom", path: ["people"], message: "Invalid people result count." });
        }
        if (value.people_truncated !== (value.people_total > value.people_limit)) {
          context.addIssue({ code: "custom", path: ["people_truncated"], message: "Invalid people truncation state." });
        }
      };
      const rpcParams = {
        actor_user_id: input.actorUserId,
        target_organization_id: input.organizationId,
        branch_filter: input.branchId ?? null,
        requested_month: `${input.month}-01`,
        search_term: input.search ?? null,
        code_filter: input.code ?? null,
      };
      const stripLeftCompanyDate = <T extends { people: Array<Record<string, unknown>> }>(payload: T): T => (
        input.includeLeftCompanyDate
          ? payload
          : {
              ...payload,
              people: payload.people.map((person) => {
                if (person.person_type !== "staff" || !("left_company_date" in person)) return person;
                const { left_company_date: _omitted, ...rest } = person;
                return rest;
              }),
            }
      );
      if (input.includeSupervisorHealthCards) {
        return stripLeftCompanyDate(baseSchema.extend({
          supervisor_health_cards: z.array(supervisorHealthCard),
        }).strict().superRefine(validateCounts).parse(
          await rpcObject("list_managed_people_directory_v3", rpcParams),
        ));
      }
      return stripLeftCompanyDate(baseSchema.superRefine(validateCounts).parse(
        await rpcObject("list_managed_people_directory_v2", rpcParams),
      ));
    },
    async startManagedOperationalStaffSupervisorTraining(input) {
      return rpcObject("start_managed_operational_staff_supervisor_training",{
        actor_user_id:input.actorUserId,target_organization_id:input.organizationId,target_staff_id:input.staffId,
      });
    },
    async cancelManagedOperationalStaffSupervisorTraining(input) {
      return rpcObject("cancel_managed_operational_staff_supervisor_training",{
        actor_user_id:input.actorUserId,target_organization_id:input.organizationId,target_staff_id:input.staffId,
      });
    },
    async getManagedOperationalStaffSupervisorTrainingPromotionState(input) {
      const data = await rpcObject("get_managed_supervisor_training_promotion_state",{
        actor_user_id:input.actorUserId,target_organization_id:input.organizationId,target_staff_id:input.staffId,
      }) as Record<string, unknown>;
      return {
        ...data,
        branch_id:
          typeof data.branch_id === "string"
            ? data.branch_id
            : typeof data.branch_id_at_start === "string"
              ? data.branch_id_at_start
              : null,
      };
    },
    async promoteManagedOperationalStaffSupervisorTraining(input) {
      const result = await client.rpc("promote_managed_operational_staff_supervisor_training", {
        actor_user_id: input.actorUserId,
        target_organization_id: input.organizationId,
        target_staff_id: input.staffId,
        new_supervisor_user_id: input.newSupervisorUserId,
        new_supervisor_full_name: input.fullName,
        new_supervisor_full_name_ar: input.fullNameAr ?? null,
        target_branch_id: input.branchId,
      });
      if (result.error) {
        if (["23505", "23514", "40001", "PT409", "55000"].includes(result.error.code)) {
          throw new SupervisorPromotionConflictDiagnosticError(
            result.error.code ?? null,
            supervisorPromotionConstraint(result.error.message, result.error.details),
          );
        }
        if (result.error.code === "22023") throw new OperationalInputError();
        if (result.error.code === "42501") throw new OperationalAccessError();
        throw new AdminOperationError();
      }
      if (typeof result.data !== "object" || result.data === null || Array.isArray(result.data)) {
        throw new AdminOperationError();
      }
      return result.data;
    },

    async getManagedAnnualEvaluationWorkspace(input) {
      return annualEvaluationWorkspaceSchema.parse(await rpcObject("get_managed_annual_evaluation_workspace",{
        p_actor_user_id:input.actorUserId,p_organization_id:input.organizationId,p_evaluation_year:input.evaluationYear,
        p_branch_id:input.branchId??null,p_subject_type:input.subjectType??null,p_subject_id:input.subjectId??null,p_state:input.state??null,
      }));
    },
    async getManagedAnnualEvaluationDetail(input) {
      return annualEvaluationDetailSchema.parse(await rpcObject("get_managed_annual_evaluation_detail",{
        p_actor_user_id:input.actorUserId,p_organization_id:input.organizationId,p_evaluation_id:input.evaluationId,
      }));
    },
    async saveManagedAnnualEvaluationDraft(input) {
      return annualEvaluationDetailSchema.parse(await rpcObject("save_managed_annual_evaluation_draft",{
        p_actor_user_id:input.actorUserId,p_organization_id:input.organizationId,p_branch_id:input.branchId,
        p_evaluation_year:input.evaluationYear,p_subject_type:input.subjectType,
        p_supervisor_user_id:input.subjectType==="supervisor"?input.subjectId:null,
        p_operational_staff_id:input.subjectType==="training_supervisor"||input.subjectType==="employee"?input.subjectId:null,
        p_expected_revision:input.expectedRevision,p_scores:input.scores,
      }));
    },
    async submitManagedAnnualEvaluation(input) {
      return annualEvaluationDetailSchema.parse(await rpcObject("submit_managed_annual_evaluation",{
        p_actor_user_id:input.actorUserId,p_organization_id:input.organizationId,p_evaluation_id:input.evaluationId,
        p_expected_revision:input.expectedRevision,
      }));
    },
    async getManagedMonthlySupervisorEvaluationWorkspace(input) {
      return monthlySupervisorEvaluationWorkspaceSchema.parse(await rpcObject("get_managed_monthly_supervisor_evaluation_workspace",{
        actor_user_id:input.actorUserId,organization_id:input.organizationId,evaluation_month:`${input.evaluationMonth}-01`,
      }));
    },
    async getManagedMonthlySupervisorEvaluationDetail(input) {
      return monthlySupervisorEvaluationDetailSchema.parse(await rpcObject("get_managed_monthly_supervisor_evaluation_detail",{
        actor_user_id:input.actorUserId,organization_id:input.organizationId,evaluation_id:input.evaluationId,
      }));
    },
    async saveManagedMonthlySupervisorEvaluationDraft(input) {
      return monthlySupervisorEvaluationDetailSchema.parse(await rpcObject("save_managed_monthly_supervisor_evaluation_draft",{
        actor_user_id:input.actorUserId,organization_id:input.organizationId,supervisor_user_id:input.supervisorUserId,
        evaluation_month:`${input.evaluationMonth}-01`,expected_revision:input.expectedRevision,scores:input.scores,
      }));
    },
    async submitManagedMonthlySupervisorEvaluation(input) {
      return monthlySupervisorEvaluationDetailSchema.parse(await rpcObject("submit_managed_monthly_supervisor_evaluation",{
        actor_user_id:input.actorUserId,organization_id:input.organizationId,evaluation_id:input.evaluationId,
        expected_revision:input.expectedRevision,
      }));
    },
    async listManagedPurchaseLogs(input) {
      return { purchase_logs: await normalizeManagedPurchaseRows(await rpc("list_managed_purchase_logs", {
        actor_user_id: input.actorUserId, target_organization_id: input.organizationId,
        branch_filter: input.branchId ?? null, category_filter: input.category ?? null,
        payment_status_filter: input.paymentStatus ?? null, date_from_filter: input.dateFrom ?? null,
        date_to_filter: input.dateTo ?? null,
      })) };
    },
    async listManagedSupplierReceivings(input) {
      return { supplier_receivings: await normalizeManagedSupplierReceivingRows(await rpc("list_managed_supplier_receivings", {
        actor_user_id: input.actorUserId, target_organization_id: input.organizationId,
        branch_filter: input.branchId ?? null, category_filter: input.category ?? null,
        supplier_filter: input.supplierId ?? null, date_from_filter: input.dateFrom ?? null,
        date_to_filter: input.dateTo ?? null,
      })) };
    },
    async listManagedMaintenanceIssues(input) {
      const phase1=input.contract!=="legacy";
      const rawRows=await rpc(phase1?"list_managed_maintenance_issues_v2":"list_managed_maintenance_issues", {
        actor_user_id: input.actorUserId, target_organization_id: input.organizationId, branch_filter: input.branchId ?? null,
        status_filter: input.status ?? null, priority_filter: input.priority ?? null, category_filter: input.category ?? null,
        date_from_filter: input.dateFrom ?? null, date_to_filter: input.dateTo ?? null,
      });
      return { maintenance_issues: phase1
        ? await normalizeManagedMaintenanceIssueRows(rawRows,input.actorUserId)
        : await normalizeManagedLegacyMaintenanceIssueRows(rawRows,input.actorUserId) };
    },
    checkMaintenancePaginationReadiness,
    async listMaintenanceIssuesPage(input) {
      if ((input.actorUserId == null) === (input.accessUserId == null)) {
        throw new OperationalAccessError();
      }
      const rawPage = await rpcObject("list_maintenance_issues_page_v2", {
        actor_user_id: input.actorUserId ?? null,
        access_user_id: input.accessUserId ?? null,
        target_organization_id: input.organizationId ?? null,
        branch_filter: input.branchId ?? null,
        location_scope_filter: input.locationScope ?? null,
        ...buildMaintenancePageFilterParams(input),
      });
      return maintenanceIssuePageV2RpcSchema.parse(rawPage);
    },
    async listSupervisorMaintenanceIssuesPage(input) {
      const rawPage = await rpcObject("list_supervisor_maintenance_issues_page", {
        actor_user_id: input.actorUserId,
        target_branch_id: input.branchId,
        ...buildMaintenancePageFilterParams(input),
      });
      return maintenanceIssuePageRpcSchema.parse(rawPage);
    },
    async listManagedMaintenanceIssuesPage(input) {
      const rawPage = await rpcObject("list_managed_maintenance_issues_page_v2", {
        actor_user_id: input.actorUserId,
        target_organization_id: input.organizationId,
        branch_filter: input.branchId ?? null,
        location_scope_filter: input.locationScope ?? null,
        ...buildMaintenancePageFilterParams(input),
      });
      return managedMaintenanceIssuePageRpcSchema.parse(rawPage);
    },
    async getMaintenanceIssueDetail(input) {
      if ((input.actorUserId == null) === (input.accessUserId == null)) {
        throw new OperationalAccessError();
      }
      const rawDetail = await rpcObject("get_maintenance_issue_detail", {
        actor_user_id: input.actorUserId ?? null,
        access_user_id: input.accessUserId ?? null,
        target_issue_id: input.issueId,
        target_organization_id: input.organizationId ?? null,
      });
      return normalizeMaintenanceIssueDetail(rawDetail);
    },
    async getSupervisorMaintenanceIssueDetail(input) {
      const rawDetail = await rpcObject("get_supervisor_maintenance_issue_detail", {
        actor_user_id: input.actorUserId,
        target_branch_id: input.branchId,
        target_issue_id: input.issueId,
      });
      return normalizeMaintenanceIssueDetail(rawDetail);
    },
    async getManagedMaintenanceIssueDetail(input) {
      const rawDetail = await rpcObject("get_managed_maintenance_issue_detail", {
        actor_user_id: input.actorUserId,
        target_organization_id: input.organizationId,
        target_issue_id: input.issueId,
      });
      return normalizeMaintenanceIssueDetail(rawDetail, { omitAssignedTo: true });
    },
    async createMaintenanceIssueAttachmentReadUrl(input) {
      if ((input.actorUserId == null) === (input.accessUserId == null)) {
        throw new OperationalAccessError();
      }
      const rawRows = await rpc("get_maintenance_issue_attachment_for_read", {
        actor_user_id: input.actorUserId ?? null,
        access_user_id: input.accessUserId ?? null,
        target_issue_id: input.issueId,
        target_attachment_id: input.attachmentId,
        target_organization_id: input.organizationId ?? null,
      });
      return signSingleMaintenanceIssueAttachment(rawRows, input.issueId);
    },
    async createSupervisorMaintenanceIssueAttachmentReadUrl(input) {
      const rawRows = await rpc("get_supervisor_maintenance_issue_attachment_for_read", {
        actor_user_id: input.actorUserId,
        target_branch_id: input.branchId,
        target_issue_id: input.issueId,
        target_attachment_id: input.attachmentId,
      });
      return signSingleMaintenanceIssueAttachment(rawRows, input.issueId);
    },
    async createManagedMaintenanceIssueAttachmentReadUrl(input) {
      const rawRows = await rpc("get_managed_maintenance_issue_attachment_for_read", {
        actor_user_id: input.actorUserId,
        target_organization_id: input.organizationId,
        target_issue_id: input.issueId,
        target_attachment_id: input.attachmentId,
      });
      return signSingleMaintenanceIssueAttachment(rawRows, input.issueId);
    },
    async listManagedTeams(actorUserId, organizationId) {
      await applyDueScheduledTeamMoves({ organizationId });
      return {
        teams: z.array(z.object({
          team_id: uuid, branch_id: uuid, branch_name: z.string(),
          supervisor_user_id: uuid.nullable(), supervisor_name: z.string().nullable(),
          active: z.boolean(), operational_staff_count: z.number().int().nonnegative(),
        }).strict()).max(500).parse(await rpc("list_managed_supervisor_teams", {
          actor_user_id: actorUserId, target_organization_id: organizationId,
        })),
      };
    },
    async listEligibleSupervisors(actorUserId, organizationId, branchId) {
      return {
        supervisors: z.array(z.object({
          user_id: uuid, full_name: z.string().nullable(),
          assignments: z.array(z.object({
            team_id: uuid, active: z.boolean(),
          }).strict()).max(200),
        }).strict()).max(200).parse(await rpc("list_eligible_branch_supervisors", {
          actor_user_id: actorUserId, target_organization_id: organizationId, target_branch_id: branchId,
        })),
      };
    },
  };
}

export function branchLocalDate(timezone: string, now: Date): string {
  if (!Number.isFinite(now.getTime())) throw new Error("Invalid clock value.");
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone: timezone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).formatToParts(now);
  const values = Object.fromEntries(parts.map((part) => [part.type, part.value]));
  if (!values.year || !values.month || !values.day) throw new Error("Invalid timezone.");
  return `${values.year}-${values.month}-${values.day}`;
}

function supplierReceivingLocalDate(value: string): string {
  const date = new Date(value);
  return branchLocalDate("Asia/Riyadh", Number.isNaN(date.getTime()) ? new Date(0) : date);
}
