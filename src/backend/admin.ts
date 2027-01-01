import { createClient } from "@supabase/supabase-js";
import { z } from "zod";
import {
  createHmac,
  randomBytes,
  scrypt as scryptCallback,
  timingSafeEqual,
} from "node:crypto";
import { employeeCountryCodes } from "../lib/employee-countries";

const operationalRoleSchema = z.enum(["kitchen", "dispatcher", "production", "front_of_house", "cleaner", "cashier"]);
const countryCodeSchema = z.enum(employeeCountryCodes).nullable();
const internalAdminBranchTeamStaffSchema = z.object({
  staff_id: z.string().uuid(),
  display_name: z.string(),
  company_name: z.string().nullable(),
  staff_code: z.string().nullable(),
  country_code: countryCodeSchema,
  employment_status: z.enum(["active", "inactive"]),
  assignment_id: z.string().uuid(),
  operational_team_id: z.string().uuid().nullable().optional(),
  operational_roles: z.array(operationalRoleSchema).min(1).max(2),
}).strict();
const internalAdminOperationalTeamPrimarySupervisorChangeSchema = z.object({
  operational_team_id: z.string().uuid(),
  branch_id: z.string().uuid(),
  previous_primary_assignment_id: z.string().uuid(),
  new_primary_assignment_id: z.string().uuid(),
  previous_supervisor_user_id: z.string().uuid(),
  new_supervisor_user_id: z.string().uuid(),
  effective_business_date: z.string(),
}).strict();
const internalAdminOperationalTeamSupervisorAssignSchema = z.object({
  operational_team_id: z.string().uuid(),
  branch_id: z.string().uuid(),
  assignment_id: z.string().uuid(),
  supervisor_user_id: z.string().uuid(),
  assignment_role: z.enum(["primary", "backup"]),
  effective_business_date: z.string(),
}).strict();
export type InternalAdminOperationalTeamSupervisorAssign = z.infer<typeof internalAdminOperationalTeamSupervisorAssignSchema>;
const supervisorDemotionReplacementSchema = z.object({
  user_id: z.string().uuid(),
  full_name: z.string().nullable(),
  current_role: z.enum(["primary", "backup"]).nullable(),
}).strict();
const supervisorDemotionEligibilitySchema = z.object({
  supervisor_user_id: z.string().uuid(),
  supervisor_name: z.string().nullable(),
  expected_active_branch_ids: z.array(z.string().uuid()).max(50),
  expected_active_supervisor_assignment_ids: z.array(z.string().uuid()).max(100),
  destination_branches: z.array(z.object({
    id: z.string().uuid(),
    name: z.string(),
    name_ar: z.string().nullable(),
    code: z.string(),
    teams: z.array(z.object({ id: z.string().uuid(), name: z.string() }).strict()).max(100),
  }).strict()).max(100),
  primary_source_teams: z.array(z.object({
    team_id: z.string().uuid(),
    team_name: z.string(),
    branch_id: z.string().uuid(),
    active_staff_count: z.number().int().nonnegative(),
    eligible_replacements: z.array(supervisorDemotionReplacementSchema).max(500),
  }).strict()).max(100),
}).strict();
const supervisorDemotionResultSchema = z.object({
  supervisor_user_id: z.string().uuid(),
  operational_staff_id: z.string().uuid(),
  destination_branch_id: z.string().uuid(),
  destination_team_id: z.string().uuid(),
  staff_assignment_id: z.string().uuid(),
  operational_roles: z.array(operationalRoleSchema).min(1).max(2),
  staff_identity: z.enum(["created", "reused"]),
  closed_supervisor_assignments: z.array(z.object({
    assignment_id: z.string().uuid(),
    operational_team_id: z.string().uuid(),
    assignment_role: z.enum(["primary", "backup"]),
  }).strict()).max(100),
  replacement_primary_assignments: z.array(z.object({
    operational_team_id: z.string().uuid(),
    replacement_supervisor_user_id: z.string().uuid(),
    new_assignment_id: z.string().uuid(),
    closed_backup_assignment_id: z.string().uuid().nullable(),
  }).strict()).max(1),
}).strict();
const supervisorOperationalRecoverySchema = z.object({
  organization_id: z.string().uuid(),
  user_id: z.string().uuid(),
  classification: z.literal("training_supervisor"),
  branch_count: z.number().int().nonnegative(),
  restored_assignment_count: z.number().int().nonnegative(),
}).strict();
const supervisorClassificationSchema = z.object({
  organization_id: z.string().uuid(),
  user_id: z.string().uuid(),
  classification: z.enum(["supervisor", "training_supervisor"]),
}).strict();
const trainingQuestionOptionSchema = z.object({
  id: z.string().uuid().optional(),
  option_key: z.string().regex(/^[a-z0-9]+(?:[a-z0-9_-]*[a-z0-9])?$/).max(40),
  position: z.number().int().positive(),
  label_i18n: z.record(z.string(), z.string()),
  created_at: z.string().optional(),
  updated_at: z.string().optional(),
}).strict();
const trainingQuestionSchema = z.object({
  id: z.string().uuid(), organization_id: z.string().uuid(), course_version_id: z.string().uuid(), lesson_id: z.string().uuid(),
  stable_key: z.string().regex(/^[a-z0-9]+(?:[a-z0-9_-]*[a-z0-9])?$/).max(120), position: z.number().int().positive(),
  prompt_i18n: z.record(z.string(), z.string()), explanation_i18n: z.record(z.string(), z.string()), correct_option_key: z.string(),
  revision: z.number().int().nonnegative(), created_at: z.string(), updated_at: z.string(), options: z.array(trainingQuestionOptionSchema).min(2).max(20),
}).strict();
const trainingQuestionInputSchema = z.object({
  organizationId: z.string().uuid(), courseId: z.string().uuid(), courseVersionId: z.string().uuid(), lessonId: z.string().uuid(),
  questionId: z.string().uuid().optional(), expectedRevision: z.number().int().nonnegative().optional(), actionKey: z.string().uuid(),
  stableKey: z.string().regex(/^[a-z0-9]+(?:[a-z0-9_-]*[a-z0-9])?$/).max(120).optional(), position: z.number().int().positive().optional(),
  promptI18n: z.record(z.string(), z.string()).optional(), explanationI18n: z.record(z.string(), z.string()).optional(),
  correctOptionKey: z.string().regex(/^[a-z0-9]+(?:[a-z0-9_-]*[a-z0-9])?$/).max(40), options: z.array(trainingQuestionOptionSchema.omit({id:true,created_at:true,updated_at:true})).min(2).max(20),
}).strict().superRefine((value, ctx) => {
  const keys = value.options.map((option) => option.option_key);
  const positions = value.options.map((option) => option.position);
  if (new Set(keys).size !== keys.length) ctx.addIssue({ code: "custom", path: ["options"], message: "Duplicate option key." });
  if (new Set(positions).size !== positions.length) ctx.addIssue({ code: "custom", path: ["options"], message: "Duplicate option position." });
  if (!keys.includes(value.correctOptionKey)) ctx.addIssue({ code: "custom", path: ["correctOptionKey"], message: "Correct option must exist." });
});

const isoBusinessDateStringSchema = z.string().regex(/^\d{4}-\d{2}-\d{2}$/);
const dayOfWeekNumberSchema = z.number().int().min(0).max(6);

const branchWeeklyDayOffScheduleSummarySchema = z.object({
  id: z.string().uuid(),
  days_of_week: z.array(dayOfWeekNumberSchema).max(7),
  effective_from_business_date: isoBusinessDateStringSchema,
  effective_to_business_date: isoBusinessDateStringSchema.nullable(),
  reason: z.string().nullable(),
  updated_at: z.string(),
}).strict();

const branchWeeklyDayOffScheduleMutationSchema = branchWeeklyDayOffScheduleSummarySchema.extend({
  organization_id: z.string().uuid(),
  branch_id: z.string().uuid(),
}).strict();

const branchClosureSummarySchema = z.object({
  id: z.string().uuid(),
  start_business_date: isoBusinessDateStringSchema,
  end_business_date: isoBusinessDateStringSchema,
  reason: z.string().nullable(),
  status: z.enum(["active", "cancelled"]),
  reopened_early_at: z.string().nullable().optional(),
  cancelled_at: z.string().nullable().optional(),
  created_at: z.string().optional(),
  updated_at: z.string(),
}).strict();

const branchClosureMutationSchema = branchClosureSummarySchema.extend({
  organization_id: z.string().uuid(),
  branch_id: z.string().uuid(),
}).strict();

const branchDayOffConfigSchema = z.object({
  organization_id: z.string().uuid(),
  branch_id: z.string().uuid(),
  timezone: z.string(),
  current_business_date: isoBusinessDateStringSchema,
  is_day_off_today: z.boolean(),
  day_off_reason_today: z.string().nullable(),
  current_weekly_schedule: branchWeeklyDayOffScheduleSummarySchema.nullable(),
  weekly_schedule_history: z.array(branchWeeklyDayOffScheduleSummarySchema).max(200),
  closures: z.array(branchClosureSummarySchema).max(500),
}).strict();

export type InternalAdminBranchWeeklyDayOffScheduleSummary = z.infer<typeof branchWeeklyDayOffScheduleSummarySchema>;
export type InternalAdminBranchWeeklyDayOffSchedule = z.infer<typeof branchWeeklyDayOffScheduleMutationSchema>;
export type InternalAdminBranchClosureSummary = z.infer<typeof branchClosureSummarySchema>;
export type InternalAdminBranchClosure = z.infer<typeof branchClosureMutationSchema>;
export type InternalAdminBranchDayOffConfig = z.infer<typeof branchDayOffConfigSchema>;

const coldStorageScheduleSlotSchema = z.object({
  slot: z.string().regex(/^(?:[01][0-9]|2[0-3]):[0-5][0-9]$/),
  ordinal: z.number().int().min(1).max(48),
}).strict();

const coldStorageScheduleAssignmentSummarySchema = z.object({
  assignment_id: z.uuid(),
  schedule_version_id: z.uuid(),
  schedule_code: z.string().min(1).max(40),
  schedule_name: z.string().min(1).max(120),
  effective_from_business_date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
  effective_to_business_date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).nullable().optional(),
  cancelled_at: z.string().nullable().optional(),
  created_at: z.string().optional(),
  slots: z.array(coldStorageScheduleSlotSchema).min(1).max(48),
}).strict();

const coldStorageSchedulePresetSchema = z.object({
  schedule_version_id: z.uuid(),
  schedule_code: z.string().min(1).max(40),
  schedule_name: z.string().min(1).max(120),
  slots: z.array(coldStorageScheduleSlotSchema).min(1).max(48),
}).strict();

const branchColdStorageScheduleConfigSchema = z.object({
  branch_id: z.uuid(),
  organization_id: z.uuid(),
  timezone: z.string().min(1).max(120),
  business_date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
  next_valid_business_date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
  current: coldStorageScheduleAssignmentSummarySchema.nullable(),
  pending: coldStorageScheduleAssignmentSummarySchema.nullable(),
  history: z.array(coldStorageScheduleAssignmentSummarySchema).max(200),
  available: z.array(coldStorageSchedulePresetSchema).max(100),
}).strict();

export type InternalAdminBranchColdStorageScheduleConfig = z.infer<typeof branchColdStorageScheduleConfigSchema>;

export type InternalAdminSupervisorDemotionEligibility = z.infer<typeof supervisorDemotionEligibilitySchema>;
export type InternalAdminSupervisorDemotionResult = z.infer<typeof supervisorDemotionResultSchema>;
export type InternalAdminSupervisorOperationalRecovery = z.infer<typeof supervisorOperationalRecoverySchema>;
export type InternalAdminSupervisorClassification = z.infer<typeof supervisorClassificationSchema>;
export type InternalAdminTrainingQuestion = z.infer<typeof trainingQuestionSchema>;
export type InternalAdminTrainingQuestionInput = z.infer<typeof trainingQuestionInputSchema>;

export type ProvisionedUser = { id: string };
export type CreateAuthUserInput = {
  email: string;
  password: string;
};
export type SupervisorTeamAssignmentInput = {
  operationalTeamId: string;
  assignmentRole: "primary" | "backup";
};
export type FinalizeProvisionedUserInput = {
  actorUserId: string;
  organizationId: string;
  newUserId: string;
  fullName: string;
  fullNameAr?: string | null;
  personCode?: string | null;
  phoneNumber?: string | null;
  countryCode?: string | null;
  iqamaNumber?: string | null;
  iqamaExpiryDate?: string | null;
  role: "staff" | "branch_manager";
  branchIds: string[];
  supervisorTeamAssignments?: SupervisorTeamAssignmentInput[];
};
export type FinalizeProvisionedMaintenanceUserInput = {
  actorUserId: string;
  organizationId: string;
  newUserId: string;
  fullName: string;
  fullNameAr?: string | null;
};
export type FinalizeProvisionedOrganizationManagerInput = {
  actorUserId: string;
  organizationId: string;
  newUserId: string;
  fullName: string;
  fullNameAr?: string | null;
};
export type FinalizeProvisionedPurchasingUserInput = {
  actorUserId: string;
  organizationId: string;
  newUserId: string;
  fullName: string;
  fullNameAr?: string | null;
};
export type FinalizeProvisionedTrainingAccountInput = {
  actorUserId: string;
  organizationId: string;
  newUserId: string;
  accountName: string;
  branchIds: string[];
  active: boolean;
};

export type ProvisioningAdmin = {
  createUser(input: CreateAuthUserInput): Promise<ProvisionedUser>;
  deleteUser(userId: string): Promise<void>;
  finalize(input: FinalizeProvisionedUserInput): Promise<void>;
  finalizeMaintenance?(input: FinalizeProvisionedMaintenanceUserInput): Promise<void>;
  finalizeOrganizationManager?(input: FinalizeProvisionedOrganizationManagerInput): Promise<void>;
  finalizePurchasing?(input: FinalizeProvisionedPurchasingUserInput): Promise<void>;
  finalizeTrainingAccount?(input: FinalizeProvisionedTrainingAccountInput): Promise<void>;
};

export type ManagedUser = {
  id: string;
  full_name: string | null;
  full_name_ar?: string | null;
  person_code?: string | null;
  phone_number?: string | null;
  country_code?: string | null;
  iqama_number?: string | null;
  iqama_expiry_date?: string | null;
  email: string;
  role: "staff" | "branch_manager";
  branches: Array<{ id: string; name: string; name_ar?: string | null; code: string }>;
  disabled: boolean;
  must_change_password: boolean;
  created_at: string;
};

export type ManagedUserList = {
  users: ManagedUser[];
  total: number;
};
export type InternalAdminBranch = {
  id: string;
  organization_id?: string;
  name: string;
  name_ar?: string | null;
  code: string;
  city?: string | null;
  area?: string | null;
  address?: string | null;
  timezone: string;
  country_code?: "SA" | "AE";
  active: boolean;
  logo_path?: string | null;
  logo_url?: string | null;
};
export type InternalAdminSupervisor = {
  id: string;
  full_name: string | null;
  full_name_ar?: string | null;
  person_code?: string | null;
  phone_number?: string | null;
  country_code?: string | null;
  iqama_number?: string | null;
  iqama_expiry_date?: string | null;
  email: string;
  branches: Array<{ id: string; name: string; name_ar?: string | null; code: string; active?: boolean }>;
  team_assignments?: Array<{
    team_id: string;
    team_name: string;
    branch_id: string;
    branch_name: string;
    branch_name_ar?: string | null;
    assignment_role: "primary" | "backup";
    active: boolean;
  }>;
  active: boolean;
  classification?: "supervisor" | "training_supervisor";
  disabled: boolean;
  must_change_password: boolean;
  created_at: string;
};
export type UpdateInternalAdminSupervisorProfileInput = {
  actorUserId: string;
  organizationId: string;
  userId: string;
  fullName: string;
  fullNameAr?: string | null;
  personCode?: string | null;
  phoneNumber?: string | null;
  countryCode?: string | null;
  iqamaNumber?: string | null;
  iqamaExpiryDate?: string | null;
};
export type TransferBranchSupervisorAccessInput = {
  actorUserId: string;
  organizationId: string;
  supervisorUserId: string;
  expectedFromBranchId: string;
  targetBranchId: string;
};
export type InternalAdminSupervisorProfile = {
  id: string;
  full_name: string;
  full_name_ar?: string | null;
  person_code?: string | null;
  phone_number?: string | null;
  country_code?: string | null;
  iqama_number?: string | null;
  iqama_expiry_date?: string | null;
  email: string;
  updated_at: string;
};
export type InternalAdminSupervisorAccessSummary = Omit<InternalAdminSupervisor, "created_at"> & {
  updated_at: string;
};
export type InternalAdminBranchTeam = {
  team_id: string;
  organization_id: string;
  team_name: string;
  company_name: string | null;
  branch_id: string;
  branch_name: string;
  branch_name_ar?: string | null;
  branch_code: string;
  current_primary_assignment_id: string | null;
  supervisor_user_id: string | null;
  supervisor_name: string | null;
  supervisor_name_ar?: string | null;
  supervisor_email: string | null;
  supervisor_role: "branch_manager" | null;
  backup_supervisors: Array<{
    supervisor_user_id: string;
    supervisor_name: string | null;
    supervisor_name_ar?: string | null;
    supervisor_email: string;
    assignment_role: "backup";
  }>;
  active: boolean;
  operational_staff_count: number;
  staff: InternalAdminBranchTeamStaff[];
};
export type InternalAdminBranchTeamStaff = {
  staff_id: string;
  display_name: string;
  company_name: string | null;
  staff_code: string | null;
  country_code: string | null;
  employment_status: "active" | "inactive";
  assignment_id: string;
  operational_team_id?: string | null;
  operational_roles: Array<"kitchen" | "dispatcher" | "production" | "front_of_house" | "cleaner" | "cashier">;
};
export type InternalAdminOperationalTeamPrimarySupervisorChange = {
  operational_team_id: string;
  branch_id: string;
  previous_primary_assignment_id: string;
  new_primary_assignment_id: string;
  previous_supervisor_user_id: string;
  new_supervisor_user_id: string;
  effective_business_date: string;
};
export type ManagedBranch = {
  id: string;
  organization_id?: string;
  name: string;
  name_ar?: string | null;
  code: string;
  city?: string | null;
  area?: string | null;
  address?: string | null;
  timezone: string;
  country_code?: "SA" | "AE";
  active: boolean;
};
export type InternalAdminOrganization = {
  id: string;
  name: string;
  name_ar?: string | null;
  slug?: string;
  active: boolean;
  logo_path?: string | null;
  logo_url?: string | null;
};
export type InternalAdminAccessAssignment = {
  assignment_id: string;
  user_id: string;
  full_name: string | null;
  full_name_ar?: string | null;
  email: string;
  phone_number?: string | null;
  access_type: "supervisor" | "training_supervisor";
  branch_id: string | null;
  branch_name: string | null;
  branch_name_ar?: string | null;
  branch_code: string | null;
  status: "active" | "suspended" | "revoked" | "unassigned";
  must_change_password: boolean;
  created_at: string;
  updated_at: string;
};
export type TrainingSupervisorContext = {
  user_id: string;
  account_name: string;
  email: string;
  organization_id: string;
  organization_name: string;
  organization_name_ar?: string | null;
  active: boolean;
  training_role: "training_supervisor";
  credential_version: string;
  branches: Array<{
    id: string;
    name: string;
    name_ar?: string | null;
    code: string;
    active: boolean;
  }>;
};
export type ManagedMaintenanceUser = {
  id: string;
  full_name: string | null;
  email: string;
  active: boolean;
  must_change_password: boolean;
  created_at: string;
  updated_at: string;
  updated_by_name: string | null;
};
export type ManagedPurchasingUser = {
  id: string;
  full_name: string | null;
  full_name_ar?: string | null;
  email: string;
  active: boolean;
  must_change_password: boolean;
  disabled: boolean;
  created_at: string;
  updated_at: string;
  updated_by_name: string | null;
};
export type TrainingAccountBranch = {
  id: string;
  name: string;
  name_ar?: string | null;
  code: string;
  active?: boolean;
};
export type InternalAdminTrainingAccount = {
  id: string;
  account_name: string;
  email: string;
  organization_id: string;
  active: boolean;
  must_change_password: boolean;
  created_at: string;
  updated_at: string;
  updated_by_name: string | null;
  branches: TrainingAccountBranch[];
};
export type TrainingAccountContext = {
  user_id: string;
  account_name: string;
  email: string;
  organization_id: string;
  organization_name: string;
  organization_name_ar?: string | null;
  active: boolean;
  branches: TrainingAccountBranch[];
};
export type BranchTrainingAccessStatus = {
  branch_id: string;
  enabled: boolean;
  pin_configured: boolean;
  updated_at: string | null;
};
export type PublicTrainingBranch = {
  id: string;
  name: string;
  name_ar?: string | null;
};
export type PublicTrainingBranchList = {
  organization: {
    id: string;
    name: string;
    name_ar?: string | null;
  };
  branches: PublicTrainingBranch[];
};
export type TrainingBranchAccessCredential = PinCredential & {
  organization_id: string;
  organization_name: string;
  organization_name_ar?: string | null;
  branch_id: string;
  branch_name: string;
  branch_name_ar?: string | null;
  credential_version: string;
};
export type TrainingBranchSession = {
  organization_id: string;
  organization_name: string;
  organization_name_ar?: string | null;
  branch_id: string;
  branch_name: string;
  branch_name_ar?: string | null;
};
export type TrainingEmployee = {
  employee_id: string;
  display_name: string;
  employee_code: string | null;
};
export type InternalAdminOrganizationManager = {
  id: string;
  full_name: string | null;
  full_name_ar?: string | null;
  email: string;
  organization_id: string;
  organization_name: string;
  organization_name_ar?: string | null;
  active: boolean;
  must_change_password: boolean;
  disabled: boolean;
  created_at: string;
  updated_at: string;
};

export type ManagementAdmin = {
  listOrganizationsForInternalAdmin?(actorUserId: string): Promise<Array<{
    id: string;
    name: string;
    name_ar?: string | null;
    active: boolean;
    logo_path?: string | null;
    logo_url?: string | null;
  }>>;
  createOrganizationForInternalAdmin?(input: {
    actorUserId: string;
    name: string;
    nameAr?: string | null;
  }): Promise<InternalAdminOrganization>;
  updateOrganizationForInternalAdmin?(input: {
    actorUserId: string;
    organizationId: string;
    name: string;
    nameAr?: string | null;
  }): Promise<InternalAdminOrganization>;
  deactivateOrganizationForInternalAdmin?(input: {
    actorUserId: string;
    organizationId: string;
  }): Promise<InternalAdminOrganization>;
  reactivateOrganizationForInternalAdmin?(input: {
    actorUserId: string;
    organizationId: string;
  }): Promise<InternalAdminOrganization>;
  listBranchesForInternalAdmin?(actorUserId: string, organizationId: string): Promise<InternalAdminBranch[]>;
  updateBranchForInternalAdmin?(input: {
    actorUserId: string;
    organizationId: string;
    branchId: string;
    name: string;
    nameAr?: string | null;
    code: string;
    city: string;
    area?: string | null;
    address?: string | null;
    timezone: string;
    countryCode: "SA" | "AE";
  }): Promise<InternalAdminBranch>;
  deactivateBranchForInternalAdmin?(input: {
    actorUserId: string;
    organizationId: string;
    branchId: string;
  }): Promise<InternalAdminBranch>;
  reactivateBranchForInternalAdmin?(input: {
    actorUserId: string;
    organizationId: string;
    branchId: string;
  }): Promise<InternalAdminBranch>;
  isBranchDayOffDatabaseReady?(): Promise<boolean>;
  getBranchDayOffConfigForInternalAdmin?(input: {
    actorUserId: string;
    organizationId: string;
    branchId: string;
  }): Promise<InternalAdminBranchDayOffConfig>;
  setBranchWeeklyDayOffForInternalAdmin?(input: {
    actorUserId: string;
    organizationId: string;
    branchId: string;
    daysOfWeek: number[];
    effectiveFromBusinessDate?: string | null;
    reason?: string | null;
  }): Promise<InternalAdminBranchWeeklyDayOffSchedule>;
  createBranchClosureForInternalAdmin?(input: {
    actorUserId: string;
    organizationId: string;
    branchId: string;
    startBusinessDate: string;
    endBusinessDate: string;
    reason?: string | null;
  }): Promise<InternalAdminBranchClosure>;
  reopenBranchClosureForInternalAdmin?(input: {
    actorUserId: string;
    organizationId: string;
    branchId: string;
    closureId: string;
    reopenFromBusinessDate?: string | null;
  }): Promise<InternalAdminBranchClosure>;
  isCustomColdStorageScheduleDatabaseReady?(): Promise<boolean>;
  getBranchColdStorageScheduleForInternalAdmin?(input: {
    actorUserId: string;
    organizationId: string;
    branchId: string;
  }): Promise<InternalAdminBranchColdStorageScheduleConfig>;
  setBranchCustomColdStorageScheduleForInternalAdmin?(input: {
    actorUserId: string;
    organizationId: string;
    branchId: string;
    slotTimes: string[];
    effectiveFromBusinessDate: string;
    scheduleName?: string | null;
  }): Promise<InternalAdminBranchColdStorageScheduleConfig>;
  listOrganizationManagersForInternalAdmin?(actorUserId: string, organizationId: string): Promise<InternalAdminOrganizationManager[]>;
  deactivateOrganizationManagerForInternalAdmin?(input: {
    actorUserId: string;
    organizationId: string;
    userId: string;
  }): Promise<void>;
  reactivateOrganizationManagerForInternalAdmin?(input: {
    actorUserId: string;
    organizationId: string;
    userId: string;
  }): Promise<void>;
  grantExistingOrganizationManagerForInternalAdmin?(input: {
    actorUserId: string;
    organizationId: string;
    email: string;
  }): Promise<void>;
  listSupervisorsForInternalAdmin?(actorUserId: string, organizationId: string): Promise<InternalAdminSupervisor[]>;
  updateSupervisorProfileForInternalAdmin?(input: UpdateInternalAdminSupervisorProfileInput): Promise<InternalAdminSupervisorProfile>;
  transferSupervisorAccessForInternalAdmin?(input: TransferBranchSupervisorAccessInput): Promise<InternalAdminSupervisorAccessSummary>;
  deactivateSupervisorForInternalAdmin?(input: {
    actorUserId: string;
    organizationId: string;
    userId: string;
  }): Promise<void>;
  reactivateSupervisorForInternalAdmin?(input: {
    actorUserId: string;
    organizationId: string;
    userId: string;
    branchId: string;
  }): Promise<void>;
  restoreSupervisorOperationalAccessForInternalAdmin?(input: {
    actorUserId: string;
    organizationId: string;
    userId: string;
    branchIds: string[];
    historicalAssignmentIds: string[];
  }): Promise<InternalAdminSupervisorOperationalRecovery>;
  setSupervisorClassificationForInternalAdmin?(input: {
    actorUserId: string;
    organizationId: string;
    userId: string;
    classification: "supervisor" | "training_supervisor";
  }): Promise<InternalAdminSupervisorClassification>;
  listTrainingQuestionDraftsForInternalAdmin?(input: { actorUserId: string; organizationId: string; courseId: string; courseVersionId: string; lessonId: string }): Promise<InternalAdminTrainingQuestion[]>;
  createTrainingQuestionDraftForInternalAdmin?(input: InternalAdminTrainingQuestionInput & { actorUserId: string }): Promise<InternalAdminTrainingQuestion>;
  updateTrainingQuestionDraftForInternalAdmin?(input: InternalAdminTrainingQuestionInput & { actorUserId: string; questionId: string; expectedRevision: number }): Promise<InternalAdminTrainingQuestion>;
  deleteTrainingQuestionDraftForInternalAdmin?(input: { actorUserId: string; organizationId: string; courseId: string; courseVersionId: string; lessonId: string; questionId: string; expectedRevision: number; actionKey: string }): Promise<{ deleted: true; id: string; revision: number }>;
  replaceTrainingQuestionOptionsForInternalAdmin?(input: { actorUserId: string; organizationId: string; courseId: string; courseVersionId: string; lessonId: string; questionId: string; expectedRevision: number; actionKey: string; options: InternalAdminTrainingQuestionInput["options"]; correctOptionKey: string }): Promise<InternalAdminTrainingQuestion>;
  getSupervisorDemotionEligibilityForInternalAdmin?(input: {
    actorUserId: string;
    organizationId: string;
    userId: string;
  }): Promise<InternalAdminSupervisorDemotionEligibility>;
  demoteSupervisorToStaffForInternalAdmin?(input: {
    actorUserId: string;
    organizationId: string;
    userId: string;
    destinationBranchId: string;
    destinationTeamId: string;
    operationalRoles: Array<z.infer<typeof operationalRoleSchema>>;
    expectedActiveBranchIds: string[];
    expectedActiveSupervisorAssignmentIds: string[];
    replacementPrimarySupervisorUserId?: string | null;
  }): Promise<InternalAdminSupervisorDemotionResult>;
  grantExistingSupervisorForInternalAdmin?(input: {
    actorUserId: string;
    organizationId: string;
    email: string;
    branchIds: string[];
    supervisorTeamAssignments: SupervisorTeamAssignmentInput[];
  }): Promise<void>;
  listBranchTeamsForInternalAdmin?(actorUserId: string, organizationId: string): Promise<InternalAdminBranchTeam[]>;
  createBranchTeamForInternalAdmin?(input: {
    actorUserId: string;
    organizationId: string;
    teamName: string;
    companyName: string;
    branchId: string;
    primarySupervisorUserId: string;
    backupSupervisorUserId?: string | null;
    initialStaff?: Array<{
      displayName: string;
      companyName: string;
      staffCode?: string | null;
      countryCode?: string | null;
      roles: Array<"kitchen" | "dispatcher" | "production" | "front_of_house" | "cleaner" | "cashier">;
    }>;
  }): Promise<InternalAdminBranchTeam>;
  createBranchTeamStaffForInternalAdmin?(input: {
    actorUserId: string;
    organizationId: string;
    teamId: string;
    displayName: string;
    companyName: string;
    staffCode?: string | null;
    countryCode?: string | null;
    roles: Array<"kitchen" | "dispatcher" | "production" | "front_of_house" | "cleaner" | "cashier">;
  }): Promise<{ staff_id: string; assignment_id: string; duplicate_name_warning: boolean }>;
  changeOperationalTeamPrimarySupervisorForInternalAdmin?(input: {
    actorUserId: string;
    organizationId: string;
    teamId: string;
    destinationSupervisorUserId: string;
    expectedCurrentPrimaryAssignmentId: string;
  }): Promise<InternalAdminOperationalTeamPrimarySupervisorChange>;
  assignOperationalTeamSupervisorForInternalAdmin?(input: {
    actorUserId: string;
    organizationId: string;
    teamId: string;
    destinationSupervisorUserId: string;
    assignmentRole: "primary" | "backup";
  }): Promise<InternalAdminOperationalTeamSupervisorAssign>;
  listUsers(input: {
    actorUserId: string;
    organizationId: string;
    page: number;
    pageSize: number;
    search?: string;
    role?: "staff" | "branch_manager";
    branchId?: string;
    lifecycle?: "active" | "password_change_required" | "disabled";
  }): Promise<ManagedUserList>;
  createBranch?(input: {
    actorUserId: string;
    organizationId: string;
    name: string;
    nameAr?: string | null;
    code: string;
    city: string;
    area?: string | null;
    address?: string | null;
    timezone: string;
    countryCode: "SA" | "AE";
    active: boolean;
  }): Promise<ManagedBranch>;
  createBranchForInternalAdmin?(input: {
    actorUserId: string;
    organizationId: string;
    name: string;
    nameAr?: string | null;
    code: string;
    city: string;
    area?: string | null;
    address?: string | null;
    timezone: string;
    countryCode: "SA" | "AE";
    active: boolean;
  }): Promise<ManagedBranch>;
  listMaintenanceUsers?(actorUserId: string, organizationId: string): Promise<ManagedMaintenanceUser[]>;
  deactivateMaintenanceUser?(input: {
    actorUserId: string;
    organizationId: string;
    userId: string;
  }): Promise<void>;
  reactivateMaintenanceUser?(input: {
    actorUserId: string;
    organizationId: string;
    userId: string;
  }): Promise<void>;
  grantExistingMaintenanceUser?(input: {
    actorUserId: string;
    organizationId: string;
    email: string;
  }): Promise<void>;
  listPurchasingUsers?(actorUserId: string, organizationId: string): Promise<ManagedPurchasingUser[]>;
  grantExistingPurchasingUser?(input: {
    actorUserId: string;
    organizationId: string;
    email: string;
  }): Promise<void>;
  setPurchasingUserActive?(input: {
    actorUserId: string;
    organizationId: string;
    userId: string;
    active: boolean;
  }): Promise<void>;
  listTrainingAccountsForInternalAdmin?(actorUserId: string, organizationId: string): Promise<InternalAdminTrainingAccount[]>;
  updateTrainingAccountForInternalAdmin?(input: {
    actorUserId: string;
    organizationId: string;
    userId: string;
    accountName: string;
    active: boolean;
    branchIds: string[];
  }): Promise<void>;
  authorizeTrainingAccountPasswordReset?(input: {
    actorUserId: string;
    organizationId: string;
    userId: string;
  }): Promise<void>;
  finalizeTrainingAccountPasswordReset?(input: {
    actorUserId: string;
    organizationId: string;
    userId: string;
  }): Promise<void>;
  getTrainingAccountContext?(actorUserId: string): Promise<TrainingAccountContext>;
  listAccessAssignmentsForInternalAdmin?(input: {
    actorUserId: string;
    organizationId: string;
    branchId?: string | null;
    accessType?: "supervisor" | "training_supervisor" | null;
    status?: "active" | "suspended" | "revoked" | "unassigned" | null;
  }): Promise<InternalAdminAccessAssignment[]>;
  grantTrainingSupervisorForInternalAdmin?(input: {
    actorUserId: string;
    organizationId: string;
    userId: string;
    branchIds: string[];
  }): Promise<void>;
  suspendTrainingSupervisorForInternalAdmin?(input: {
    actorUserId: string;
    organizationId: string;
    userId: string;
  }): Promise<void>;
  reactivateTrainingSupervisorForInternalAdmin?(input: {
    actorUserId: string;
    organizationId: string;
    userId: string;
    branchIds?: string[];
  }): Promise<void>;
  revokeTrainingSupervisorForInternalAdmin?(input: {
    actorUserId: string;
    organizationId: string;
    userId: string;
  }): Promise<void>;
  reassignTrainingSupervisorForInternalAdmin?(input: {
    actorUserId: string;
    organizationId: string;
    userId: string;
    branchIds: string[];
  }): Promise<void>;
  establishTrainingSupervisorSession?(actorUserId: string): Promise<TrainingSupervisorContext>;
  getTrainingSupervisorContext?(input: {
    actorUserId: string;
    expectedCredentialVersion: string;
  }): Promise<TrainingSupervisorContext>;
  transitionAccessRoleForInternalAdmin?(input: {
    actorUserId: string;
    organizationId: string;
    userId: string;
    expectedSourceRole: "supervisor" | "training_supervisor";
    destinationRole: "supervisor" | "training_supervisor";
    branchIds: string[];
    supervisorTeamAssignments?: SupervisorTeamAssignmentInput[];
  }): Promise<{
    userId: string;
    previousRole: "supervisor" | "training_supervisor";
    newRole: "supervisor" | "training_supervisor";
    updatedAt: string;
  }>;
};

export type SupervisedBranch = {
  id: string; organization_id: string; name: string; code: string; staff_count: number;
};
export type BranchStaffMember = {
  id: string; full_name: string | null; role: "staff" | "branch_manager";
  disabled: boolean; must_change_password: boolean;
};
export type DailyAuditAccessMetadata = {
  configured: boolean; updated_at: string | null; updated_by_name: string | null;
};
export type PinCredential = {
  pin_hash: string; salt: string; kdf_version: number; cost: number;
  block_size: number; parallelization: number; credential_version?: string;
};
export type ManagerPinMetadata = {
  manager_user_id: string;
  full_name: string | null;
  email: string;
  account_status: "active" | "password_change_required";
  configured: boolean;
  updated_at: string | null;
  updated_by_name: string | null;
};
export type ManagerPinCredential = PinCredential & {
  organization_id: string;
  manager_user_id: string;
  display_name: string;
  credential_version: string;
};
export type DailyAuditUserAccess = {
  id: string;
  organization_id: string;
  display_name: string;
  active: boolean;
  created_at: string;
  updated_at: string;
  updated_by_name: string | null;
};
export type MaintenanceAccessUser = {
  id: string;
  organization_id: string;
  display_name: string;
  active: boolean;
  created_at: string;
  updated_at: string;
  updated_by_name: string | null;
};
export type MaintenanceAccessCredential = PinCredential & {
  organization_id: string;
  organization_name: string;
  access_user_id: string;
  display_name: string;
  credential_version: string;
};
export type MaintenanceAccessSession = {
  organization_id: string;
  organization_name: string;
  access_user_id: string;
  display_name: string;
};
export type DailyAuditAccessUserCredential = PinCredential & {
  organization_id: string;
  access_user_id: string;
  display_name: string;
  credential_version: string;
};
export type DailyAuditPinAdmin = {
  listManagers(actorUserId: string, organizationId: string): Promise<ManagerPinMetadata[]>;
  storeManagerPin(input: {
    actorUserId: string;
    organizationId: string;
    managerUserId: string;
    credential: PinCredential;
    fingerprint: string;
  }): Promise<{ manager_user_id: string; configured: true; updated_at: string; updated_by_name: string | null }>;
  listCredentials(actorUserId: string, branchId: string): Promise<ManagerPinCredential[]>;
  recordGrant(input: { actorUserId: string; branchId: string; managerUserId: string; credentialVersion: string }): Promise<void>;
  validateGrant(input: { actorUserId: string; branchId: string; managerUserId: string; credentialVersion: string }): Promise<boolean>;
  listAccessUsers?(actorUserId: string, organizationId: string): Promise<DailyAuditUserAccess[]>;
  createAccessUser?(input: { actorUserId: string; organizationId: string; displayName: string; credential: PinCredential }): Promise<void>;
  revokeAccessUser?(input: { actorUserId: string; organizationId: string; accessUserId: string }): Promise<void>;
  listAccessUserCredentials?(actorUserId: string, branchId: string): Promise<DailyAuditAccessUserCredential[]>;
  listManagersForInternalAdmin?(actorUserId: string, organizationId: string): Promise<ManagerPinMetadata[]>;
  storeManagerPinForInternalAdmin?(input: {
    actorUserId: string;
    organizationId: string;
    managerUserId: string;
    credential: PinCredential;
    fingerprint: string;
  }): Promise<{ manager_user_id: string; configured: true; updated_at: string; updated_by_name: string | null }>;
  listAccessUsersForInternalAdmin?(actorUserId: string, organizationId: string): Promise<DailyAuditUserAccess[]>;
  createAccessUserForInternalAdmin?(input: { actorUserId: string; organizationId: string; displayName: string; credential: PinCredential }): Promise<void>;
  revokeAccessUserForInternalAdmin?(input: { actorUserId: string; organizationId: string; accessUserId: string }): Promise<void>;
};
export type MaintenanceAccessAdmin = {
  listAccessUsers(actorUserId: string, organizationId: string): Promise<MaintenanceAccessUser[]>;
  createAccessUser(input: { actorUserId: string; organizationId: string; displayName: string; credential: PinCredential }): Promise<void>;
  deactivateAccessUser(input: { actorUserId: string; organizationId: string; accessUserId: string }): Promise<void>;
  getAccessCredential(input: { organizationIdentifier: string; displayName: string }): Promise<MaintenanceAccessCredential | null>;
  validateAccessGrant(input: { organizationId: string; accessUserId: string; credentialVersion: string }): Promise<MaintenanceAccessSession | null>;
};
export type TrainingBranchAccessAdmin = {
  listForInternalAdmin(actorUserId: string, organizationId: string): Promise<BranchTrainingAccessStatus[]>;
  storeForInternalAdmin(input: {
    actorUserId: string;
    organizationId: string;
    branchId: string;
    enabled: boolean;
    credential: PinCredential | null;
  }): Promise<BranchTrainingAccessStatus>;
  listPublicBranches(organizationSlug: string): Promise<PublicTrainingBranchList | null>;
  getCredential(input: { organizationSlug: string; branchId: string }): Promise<TrainingBranchAccessCredential | null>;
  validateSession(input: { organizationId: string; branchId: string; credentialVersion: string }): Promise<TrainingBranchSession | null>;
  listEmployees(input: { organizationId: string; branchId: string }): Promise<TrainingEmployee[]>;
  validateEmployee(input: { organizationId: string; branchId: string; employeeId: string }): Promise<TrainingEmployee | null>;
  selectEmployeeByCode?(input: { organizationId: string; branchId: string; employeeCode: string }): Promise<TrainingEmployee | null>;
};
export type BranchManagementAdmin = {
  listBranches(actorUserId: string): Promise<SupervisedBranch[]>;
  listStaff(actorUserId: string, branchId: string): Promise<BranchStaffMember[]>;
  getPinMetadata(actorUserId: string, branchId: string): Promise<DailyAuditAccessMetadata>;
  storePin(input: { actorUserId: string; branchId: string; credential: PinCredential }): Promise<DailyAuditAccessMetadata>;
  getPinCredential(actorUserId: string, branchId: string): Promise<PinCredential | null>;
};
export type PinCrypto = {
  hash(pin: string): Promise<PinCredential>;
  verify(pin: string, credential: PinCredential): Promise<boolean>;
  fingerprint?(pin: string): string;
  issueManagerGrant?(userId: string, branchId: string, organizationId: string, managerUserId: string, credentialVersion: string, now?: number): string;
  verifyManagerGrant?(grant: string, userId: string, branchId: string, organizationId: string, managerUserId: string, credentialVersion: string, now?: number): boolean;
  issueMaintenanceGrant?(organizationId: string, accessUserId: string, credentialVersion: string, now?: number): string;
  verifyMaintenanceGrant?(grant: string, now?: number): { organizationId: string; accessUserId: string; credentialVersion: string } | null;
  issueTrainingGrant?(organizationId: string, branchId: string, credentialVersion: string, now?: number, employeeId?: string | null, expiresAt?: number): string;
  verifyTrainingGrant?(grant: string, now?: number): { organizationId: string; branchId: string; credentialVersion: string; employeeId: string | null; issuedAt: number; expiresAt: number } | null;
  issueGrant(userId: string, branchId: string, credentialVersion: string, now?: number): string;
  verifyGrant(grant: string, userId: string, branchId: string, credentialVersion: string, now?: number): boolean;
  issueManualDailyAuditGrant?(input: { actorUserId: string; organizationId: string; originalBranchId: string; auditorId: string; auditorDisplayName: string; credentialVersion: string; now?: number }): string;
  verifyManualDailyAuditGrant?(grant: string, actorUserId: string, now?: number): { organizationId: string; originalBranchId: string; auditorId: string; auditorDisplayName: string; credentialVersion: string; issuedAt: number; expiresAt: number } | null;
  issueOrganizationManagerDailyAuditGrant?(input: { actorUserId: string; organizationId: string; originalBranchId: string; auditorId: string; auditorDisplayName: string; credentialVersion: string; now?: number }): string;
  verifyOrganizationManagerDailyAuditGrant?(grant: string, actorUserId: string, now?: number): { organizationId: string; originalBranchId: string; auditorId: string; auditorDisplayName: string; credentialVersion: string; issuedAt: number; expiresAt: number } | null;
};

export type PasswordChangeService = {
  verifyCurrent(email: string, password: string): Promise<boolean>;
  updatePassword(userId: string, password: string): Promise<void>;
  finalize(userId: string): Promise<void>;
};

export class AdminConflictError extends Error {}
export class AdminDuplicatePersonCodeError extends Error {}
export class AdminDuplicateStaffCodeError extends Error {}
export class AdminAccessError extends Error {}
export class AdminInputError extends Error {}
export class AdminNotFoundError extends Error {}
export class AdminOperationError extends Error {}
export class ProvisioningStageError extends AdminOperationError {
  constructor(
    readonly stage: "auth_create" | "database_finalize" | "auth_compensation",
    readonly category: "operation_failed" | "invalid_response" | "rpc_failed",
    readonly status: number | null = null,
    readonly databaseCode: string | null = null,
  ) {
    super("Provisioning operation failed.");
    this.name = "ProvisioningStageError";
  }
}

export function createManagementAdmin(
  url: string,
  secretKey: string,
): ManagementAdmin {
  const admin = createClient(url, secretKey, { auth: nonPersistentAuth });
  async function applyDueScheduledTeamMoves(organizationId: string) {
    const { error } = await admin.rpc("apply_due_operational_staff_team_moves", {
      target_branch_id: null,
      target_organization_id: organizationId,
    });
    if (error && error.code !== "PGRST202" && !/could not find the function|schema cache/i.test(error.message)) {
      throw new AdminOperationError();
    }
    const { error: branchTransferError } = await admin.rpc("apply_due_operational_staff_branch_transfers", {
      target_branch_id: null,
      target_organization_id: organizationId,
    });
    if (branchTransferError && branchTransferError.code !== "PGRST202"
      && !/could not find the function|schema cache/i.test(branchTransferError.message)) {
      throw new AdminOperationError();
    }
  }
  return {
    async listOrganizationsForInternalAdmin(actorUserId) {
      const { data, error } = await admin.rpc("list_internal_admin_organizations", {
        actor_user_id: actorUserId,
      });
      if (error) {
        if (error.code === "42501") throw new AdminAccessError();
        throw new AdminOperationError();
      }
      const rows = z.array(z.object({
          id: z.string().uuid(),
          name: z.string(),
          name_ar: z.string().nullable().optional(),
          active: z.boolean(),
          logo_path: z.string().nullable().optional(),
        }).strict()).max(200).safeParse(data);
      if (!rows.success) throw new AdminOperationError();
      return rows.data;
    },
    async createOrganizationForInternalAdmin(input) {
      const { data, error } = await admin.rpc("create_internal_admin_organization", {
        actor_user_id: input.actorUserId,
        organization_name: input.name,
        organization_name_ar: input.nameAr ?? null,
      });
      if (error) {
        if (error.code === "23505") throw new AdminConflictError();
        if (error.code === "42501") throw new AdminAccessError();
        throw new AdminOperationError();
      }
      const rows = z.array(z.object({
        id: z.string().uuid(),
        name: z.string(),
        name_ar: z.string().nullable().optional(),
        slug: z.string(),
        active: z.literal(true),
      }).strict()).length(1).safeParse(data);
      if (!rows.success) throw new AdminOperationError();
      return rows.data[0];
    },
    async updateOrganizationForInternalAdmin(input) {
      const { data, error } = await admin.rpc("update_internal_admin_organization", {
        p_actor_user_id: input.actorUserId,
        p_organization_id: input.organizationId,
        p_organization_name: input.name,
        p_organization_name_ar: input.nameAr ?? null,
      });
      if (error) {
        if (error.code === "23505") throw new AdminConflictError();
        if (error.code === "42501") throw new AdminAccessError();
        if (error.code === "P0002") throw new AdminNotFoundError();
        if (error.code === "22023") throw new AdminInputError();
        throw new AdminOperationError();
      }
      const rows = z.array(z.object({
        id: z.string().uuid(),
        name: z.string(),
        name_ar: z.string().nullable().optional(),
        slug: z.string(),
        active: z.boolean(),
      }).strict()).length(1).safeParse(data);
      if (!rows.success) throw new AdminOperationError();
      return rows.data[0];
    },
    async deactivateOrganizationForInternalAdmin(input) {
      const { data, error } = await admin.rpc("deactivate_internal_admin_organization", {
        p_actor_user_id: input.actorUserId,
        p_organization_id: input.organizationId,
      });
      if (error) {
        if (error.code === "42501") throw new AdminAccessError();
        if (error.code === "P0002") throw new AdminNotFoundError();
        throw new AdminOperationError();
      }
      const rows = z.array(z.object({
        id: z.string().uuid(),
        name: z.string(),
        name_ar: z.string().nullable().optional(),
        slug: z.string(),
        active: z.literal(false),
      }).strict()).length(1).safeParse(data);
      if (!rows.success) throw new AdminOperationError();
      return rows.data[0];
    },
    async reactivateOrganizationForInternalAdmin(input) {
      const { data, error } = await admin.rpc("reactivate_internal_admin_organization", {
        p_actor_user_id: input.actorUserId,
        p_organization_id: input.organizationId,
      });
      if (error) {
        if (error.code === "42501") throw new AdminAccessError();
        if (error.code === "P0002") throw new AdminNotFoundError();
        throw new AdminOperationError();
      }
      const rows = z.array(z.object({
        id: z.string().uuid(),
        name: z.string(),
        name_ar: z.string().nullable().optional(),
        slug: z.string(),
        active: z.literal(true),
      }).strict()).length(1).safeParse(data);
      if (!rows.success) throw new AdminOperationError();
      return rows.data[0];
    },
    async listBranchesForInternalAdmin(actorUserId, organizationId) {
      const { data, error } = await admin.rpc("list_internal_admin_branches", {
        actor_user_id: actorUserId,
        target_organization_id: organizationId,
      });
      if (error || !Array.isArray(data)) {
        if (error?.code === "42501") throw new AdminAccessError();
        throw new AdminOperationError();
      }
      const rows = z.array(z.object({
        id: z.string().uuid(),
        name: z.string(),
        name_ar: z.string().nullable().optional(),
        code: z.string(),
        city: z.string().nullable().optional(),
        area: z.string().nullable().optional(),
        address: z.string().nullable().optional(),
        timezone: z.string(),
        country_code: z.enum(["SA", "AE"]),
        active: z.boolean(),
        logo_path: z.string().nullable(),
      }).strict()).max(500).safeParse(data);
      if (!rows.success) throw new AdminOperationError();
      return rows.data;
    },
    async listOrganizationManagersForInternalAdmin(actorUserId, organizationId) {
      const { data, error } = await admin.rpc("list_internal_admin_organization_managers", {
        actor_user_id: actorUserId,
        target_organization_id: organizationId,
      });
      if (error || !Array.isArray(data)) {
        if (error?.code === "42501") throw new AdminAccessError();
        throw new AdminOperationError();
      }
      const rows = z.array(z.object({
        id: z.string().uuid(),
        full_name: z.string().nullable(),
        full_name_ar: z.string().nullable().optional(),
        email: z.string().email(),
        organization_id: z.string().uuid(),
        organization_name: z.string(),
        organization_name_ar: z.string().nullable().optional(),
        active: z.boolean(),
        must_change_password: z.boolean(),
        disabled: z.boolean(),
        created_at: z.string(),
        updated_at: z.string(),
      }).strict()).max(500).safeParse(data);
      if (!rows.success) throw new AdminOperationError();
      return rows.data;
    },
    async deactivateOrganizationManagerForInternalAdmin(input) {
      const { data, error } = await admin.rpc("deactivate_organization_manager", {
        actor_user_id: input.actorUserId,
        target_organization_id: input.organizationId,
        target_user_id: input.userId,
      });
      if (error) {
        if (error.code === "42501") throw new AdminAccessError();
        throw new AdminOperationError();
      }
      const rows = z.array(z.object({
        id: z.string().uuid(),
        full_name: z.string().nullable(),
        email: z.string().email(),
        active: z.literal(false),
        updated_at: z.string(),
      }).strict()).length(1).safeParse(data);
      if (!rows.success) throw new AdminOperationError();
    },
    async reactivateOrganizationManagerForInternalAdmin(input) {
      const { data, error } = await admin.rpc("reactivate_organization_manager", {
        actor_user_id: input.actorUserId,
        target_organization_id: input.organizationId,
        target_user_id: input.userId,
      });
      if (error) {
        if (error.code === "42501") throw new AdminAccessError();
        throw new AdminOperationError();
      }
      const rows = z.array(z.object({
        id: z.string().uuid(),
        full_name: z.string().nullable(),
        email: z.string().email(),
        active: z.literal(true),
        updated_at: z.string(),
      }).strict()).length(1).safeParse(data);
      if (!rows.success) throw new AdminOperationError();
    },
    async grantExistingOrganizationManagerForInternalAdmin(input) {
      const { data, error } = await admin.rpc("grant_existing_organization_manager", {
        actor_user_id: input.actorUserId,
        target_organization_id: input.organizationId,
        target_email: input.email,
      });
      if (error) {
        if (error.code === "42501") throw new AdminAccessError();
        if (error.code === "P0002") throw new AdminNotFoundError();
        throw new AdminOperationError();
      }
      const rows = z.array(z.object({
        id: z.string().uuid(),
        full_name: z.string().nullable(),
        email: z.string().email(),
        active: z.literal(true),
        updated_at: z.string(),
      }).strict()).length(1).safeParse(data);
      if (!rows.success) throw new AdminOperationError();
    },
    async listSupervisorsForInternalAdmin(actorUserId, organizationId) {
      const { data, error } = await admin.rpc("list_internal_admin_supervisors_v2", {
        actor_user_id: actorUserId,
        target_organization_id: organizationId,
      });
      if (error || !Array.isArray(data)) {
        if (error?.code === "42501") throw new AdminAccessError();
        throw new AdminOperationError();
      }
      const rows = z.array(z.object({
        id: z.string().uuid(),
        full_name: z.string().nullable(),
        full_name_ar: z.string().nullable().optional(),
        person_code: z.string().nullable().optional(),
        phone_number: z.string().nullable().optional(),
        country_code: countryCodeSchema.optional(),
        iqama_number: z.string().nullable().optional(),
        iqama_expiry_date: z.string().nullable().optional(),
        email: z.string().email(),
        branches: z.array(z.object({
          id: z.string().uuid(),
          name: z.string(),
          name_ar: z.string().nullable().optional(),
          code: z.string(),
          active: z.boolean().optional(),
        }).strict()).max(50),
        team_assignments: z.array(z.object({
          team_id: z.string().uuid(),
          team_name: z.string(),
          branch_id: z.string().uuid(),
          branch_name: z.string(),
          branch_name_ar: z.string().nullable().optional(),
          assignment_role: z.enum(["primary", "backup"]),
          active: z.boolean(),
        }).strict()).max(100).optional(),
        active: z.boolean(),
        classification: z.enum(["supervisor", "training_supervisor"]),
        disabled: z.boolean(),
        must_change_password: z.boolean(),
        created_at: z.string(),
      }).strict()).max(500).safeParse(data);
      if (!rows.success) throw new AdminOperationError();
      return rows.data;
    },
    async updateSupervisorProfileForInternalAdmin(input) {
      const { data, error } = await admin.rpc("update_internal_admin_supervisor_profile", {
        p_actor_user_id: input.actorUserId,
        p_organization_id: input.organizationId,
        p_supervisor_user_id: input.userId,
        p_full_name: input.fullName,
        p_full_name_ar: input.fullNameAr ?? null,
        p_person_code: input.personCode ?? null,
        p_phone_number: input.phoneNumber ?? null,
        p_country_code: input.countryCode ?? null,
        p_iqama_number: input.iqamaNumber ?? null,
        p_iqama_expiry_date: input.iqamaExpiryDate ?? null,
      });
      if (error || !Array.isArray(data)) {
        if (error?.code === "42501") throw new AdminAccessError();
        if (error?.code === "23505" && /profiles_person_code/i.test(error.message)) throw new AdminDuplicatePersonCodeError();
        if (error?.code === "23505" || error?.code === "23514" || error?.code === "22023") throw new AdminConflictError();
        throw new AdminOperationError();
      }
      const rows = z.array(z.object({
        id: z.string().uuid(),
        full_name: z.string(),
        full_name_ar: z.string().nullable().optional(),
        person_code: z.string().nullable().optional(),
        phone_number: z.string().nullable().optional(),
        country_code: countryCodeSchema.optional(),
        iqama_number: z.string().nullable().optional(),
        iqama_expiry_date: z.string().nullable().optional(),
        email: z.string().email(),
        updated_at: z.string(),
      }).strict()).length(1).safeParse(data);
      if (!rows.success) throw new AdminOperationError();
      return rows.data[0];
    },
    async transferSupervisorAccessForInternalAdmin(input) {
      const { data, error } = await admin.rpc("transfer_branch_supervisor_access", {
        actor_user_id: input.actorUserId,
        target_organization_id: input.organizationId,
        target_supervisor_user_id: input.supervisorUserId,
        expected_from_branch_id: input.expectedFromBranchId,
        target_branch_id: input.targetBranchId,
      });
      if (error || !Array.isArray(data)) {
        if (error?.code === "42501") throw new AdminAccessError();
        if (error?.code === "P0002") throw new AdminNotFoundError();
        if (error?.code === "22023") throw new AdminInputError();
        if (error?.code === "40001" || error?.code === "PT409" || error?.code === "23505" || error?.code === "23514") throw new AdminConflictError();
        throw new AdminOperationError();
      }
      const rows = z.array(z.object({
        id: z.string().uuid(),
        full_name: z.string().nullable(),
        email: z.string().email(),
        branches: z.array(z.object({
          id: z.string().uuid(),
          name: z.string(),
          name_ar: z.string().nullable().optional(),
          code: z.string(),
          active: z.boolean().optional(),
        }).strict()).max(50),
        team_assignments: z.array(z.object({
          team_id: z.string().uuid(),
          team_name: z.string(),
          branch_id: z.string().uuid(),
          branch_name: z.string(),
          branch_name_ar: z.string().nullable().optional(),
          assignment_role: z.enum(["primary", "backup"]),
          active: z.boolean(),
        }).strict()).max(100),
        active: z.boolean(),
        disabled: z.boolean(),
        must_change_password: z.boolean(),
        updated_at: z.string(),
      }).strict()).length(1).safeParse(data);
      if (!rows.success) throw new AdminOperationError();
      return rows.data[0];
    },
    async deactivateSupervisorForInternalAdmin(input) {
      const { data, error } = await admin.rpc("deactivate_internal_admin_supervisor", {
        actor_user_id: input.actorUserId,
        target_organization_id: input.organizationId,
        target_user_id: input.userId,
      });
      if (error) {
        if (error.code === "42501") throw new AdminAccessError();
        throw new AdminOperationError();
      }
      const rows = z.array(z.object({
        id: z.string().uuid(),
        full_name: z.string().nullable(),
        email: z.string().email(),
        active: z.literal(false),
        updated_at: z.string(),
      }).strict()).length(1).safeParse(data);
      if (!rows.success) throw new AdminOperationError();
    },
    async reactivateSupervisorForInternalAdmin(input) {
      const { data, error } = await admin.rpc("reactivate_internal_admin_supervisor", {
        actor_user_id: input.actorUserId,
        target_organization_id: input.organizationId,
        target_user_id: input.userId,
        target_branch_id: input.branchId,
      });
      if (error) {
        if (error.code === "42501") throw new AdminAccessError();
        if (error.code === "P0002") throw new AdminNotFoundError();
        if (error.code === "22023") throw new AdminInputError();
        if (error.code === "23505" || error.code === "23514" || error.code === "40001" || error.code === "PT409") throw new AdminConflictError();
        throw new AdminOperationError();
      }
      const rows = z.array(z.object({
        id: z.string().uuid(),
        full_name: z.string().nullable(),
        email: z.string().email(),
        active: z.literal(true),
        updated_at: z.string(),
      }).strict()).length(1).safeParse(data);
      if (!rows.success) throw new AdminOperationError();
    },
    async restoreSupervisorOperationalAccessForInternalAdmin(input) {
      const { data, error } = await admin.rpc("restore_internal_admin_supervisor_operational_access", {
        actor_user_id: input.actorUserId,
        target_organization_id: input.organizationId,
        target_user_id: input.userId,
        target_branch_ids: input.branchIds,
        historical_assignment_ids: input.historicalAssignmentIds,
      });
      if (error) {
        if (error.code === "42501") throw new AdminAccessError();
        if (error.code === "22023") throw new AdminInputError();
        if (["23505", "23514", "40001", "PT409"].includes(error.code)) throw new AdminConflictError();
        throw new AdminOperationError();
      }
      const parsed = supervisorOperationalRecoverySchema.safeParse(data);
      if (!parsed.success) throw new AdminOperationError();
      return parsed.data;
    },
    async setSupervisorClassificationForInternalAdmin(input) {
      const { data, error } = await admin.rpc("set_internal_admin_supervisor_classification", {
        actor_user_id: input.actorUserId,
        target_organization_id: input.organizationId,
        target_user_id: input.userId,
        target_classification: input.classification,
      });
      if (error) {
        if (error.code === "42501") throw new AdminAccessError();
        if (error.code === "22023") throw new AdminInputError();
        if (["23505", "23514", "40001", "PT409"].includes(error.code)) throw new AdminConflictError();
        throw new AdminOperationError();
      }
      const parsed = supervisorClassificationSchema.safeParse(data);
      if (!parsed.success) throw new AdminOperationError();
      return parsed.data;
    },
    async getSupervisorDemotionEligibilityForInternalAdmin(input) {
      const { data, error } = await admin.rpc("get_internal_admin_supervisor_demotion_eligibility", {
        actor_user_id: input.actorUserId,
        target_organization_id: input.organizationId,
        target_supervisor_user_id: input.userId,
      });
      if (error) {
        if (error.code === "42501") throw new AdminAccessError();
        if (error.code === "P0002") throw new AdminNotFoundError();
        throw new AdminOperationError();
      }
      const parsed = supervisorDemotionEligibilitySchema.safeParse(data);
      if (!parsed.success) throw new AdminOperationError();
      return parsed.data;
    },
    async demoteSupervisorToStaffForInternalAdmin(input) {
      const { data, error } = await admin.rpc("demote_internal_admin_supervisor_to_staff", {
        actor_user_id: input.actorUserId,
        target_organization_id: input.organizationId,
        target_supervisor_user_id: input.userId,
        destination_branch_id: input.destinationBranchId,
        destination_team_id: input.destinationTeamId,
        new_operational_roles: input.operationalRoles,
        expected_active_branch_ids: input.expectedActiveBranchIds,
        expected_active_supervisor_assignment_ids: input.expectedActiveSupervisorAssignmentIds,
        replacement_primary_supervisor_user_id: input.replacementPrimarySupervisorUserId ?? null,
      });
      if (error) {
        if (error.code === "42501") throw new AdminAccessError();
        if (error.code === "P0002") throw new AdminNotFoundError();
        if (error.code === "22023") throw new AdminInputError();
        if (["23505", "23514", "40001", "PT409"].includes(error.code)) throw new AdminConflictError();
        throw new AdminOperationError();
      }
      const parsed = supervisorDemotionResultSchema.safeParse(data);
      if (!parsed.success) throw new AdminOperationError();
      return parsed.data;
    },
    async grantExistingSupervisorForInternalAdmin(input) {
      const { data, error } = await admin.rpc("grant_existing_branch_supervisor", {
        actor_user_id: input.actorUserId,
        target_organization_id: input.organizationId,
        target_email: input.email,
        target_branch_ids: input.branchIds,
        target_team_assignments: input.supervisorTeamAssignments.map((assignment) => ({
          operational_team_id: assignment.operationalTeamId,
          assignment_role: assignment.assignmentRole,
        })),
      });
      if (error) {
        if (error.code === "42501") throw new AdminAccessError();
        if (error.code === "P0002") throw new AdminNotFoundError();
        if (error.code === "23505" || error.code === "23514" || error.code === "22023") throw new AdminConflictError();
        throw new AdminOperationError();
      }
      const rows = z.array(z.object({
        id: z.string().uuid(),
        full_name: z.string().nullable(),
        email: z.string().email(),
        active: z.literal(true),
        updated_at: z.string(),
      }).strict()).length(1).safeParse(data);
      if (!rows.success) throw new AdminOperationError();
    },
    async listBranchTeamsForInternalAdmin(actorUserId, organizationId) {
      await applyDueScheduledTeamMoves(organizationId);
      const { data, error } = await admin.rpc("list_internal_admin_branch_teams", {
        actor_user_id: actorUserId,
        target_organization_id: organizationId,
      });
      if (error || !Array.isArray(data)) {
        if (error?.code === "42501") throw new AdminAccessError();
        throw new AdminOperationError();
      }
      const rows = z.array(z.object({
        team_id: z.string().uuid(),
        organization_id: z.string().uuid(),
        team_name: z.string(),
        company_name: z.string().nullable(),
        branch_id: z.string().uuid(),
        branch_name: z.string(),
        branch_name_ar: z.string().nullable().optional(),
        branch_code: z.string(),
        current_primary_assignment_id: z.string().uuid().nullable().optional().default(null),
        supervisor_user_id: z.string().uuid().nullable(),
        supervisor_name: z.string().nullable(),
        supervisor_name_ar: z.string().nullable().optional(),
        supervisor_email: z.string().email().nullable(),
        supervisor_role: z.literal("branch_manager").nullable(),
        backup_supervisors: z.array(z.object({
          supervisor_user_id: z.string().uuid(),
          supervisor_name: z.string().nullable(),
          supervisor_name_ar: z.string().nullable().optional(),
          supervisor_email: z.string().email(),
          assignment_role: z.literal("backup"),
        }).strict()).max(50),
        active: z.boolean(),
        operational_staff_count: z.number().int().nonnegative(),
        staff: z.array(internalAdminBranchTeamStaffSchema).max(500),
      }).strict()).max(500).safeParse(data);
      if (!rows.success) throw new AdminOperationError();
      return rows.data;
    },
    async createBranchTeamForInternalAdmin(input) {
      const { data, error } = await admin.rpc("create_internal_admin_operational_team", {
        actor_user_id: input.actorUserId,
        target_organization_id: input.organizationId,
        target_branch_id: input.branchId,
        new_team_name: input.teamName,
        new_company_name: input.companyName,
        target_primary_supervisor_user_id: input.primarySupervisorUserId,
        target_backup_supervisor_user_id: input.backupSupervisorUserId ?? null,
        initial_staff: (input.initialStaff ?? []).map((staff) => ({
          display_name: staff.displayName,
          company_name: staff.companyName,
          staff_code: staff.staffCode ?? null,
          country_code: staff.countryCode ?? null,
          operational_roles: staff.roles,
        })),
      });
      if (error) {
        if (error.code === "42501") throw new AdminAccessError();
        if (error.code === "23505" && /employee code/i.test(error.message)) throw new AdminDuplicateStaffCodeError();
        if (error.code === "23505" || error.code === "23514") throw new AdminConflictError();
        if (error.code === "22023") throw new AdminConflictError();
        throw new AdminOperationError();
      }
      const rows = z.array(z.object({
        team_id: z.string().uuid(),
        organization_id: z.string().uuid(),
        team_name: z.string(),
        company_name: z.string().nullable(),
        branch_id: z.string().uuid(),
        branch_name: z.string(),
        branch_name_ar: z.string().nullable().optional(),
        branch_code: z.string(),
        current_primary_assignment_id: z.string().uuid().nullable().optional().default(null),
        supervisor_user_id: z.string().uuid().nullable(),
        supervisor_name: z.string().nullable(),
        supervisor_name_ar: z.string().nullable().optional(),
        supervisor_email: z.string().email().nullable(),
        supervisor_role: z.literal("branch_manager").nullable(),
        backup_supervisors: z.array(z.object({
          supervisor_user_id: z.string().uuid(),
          supervisor_name: z.string().nullable(),
          supervisor_name_ar: z.string().nullable().optional(),
          supervisor_email: z.string().email(),
          assignment_role: z.literal("backup"),
        }).strict()).max(50),
        active: z.boolean(),
        operational_staff_count: z.number().int().nonnegative(),
        staff: z.array(internalAdminBranchTeamStaffSchema).max(500).default([]),
      }).strict()).length(1).safeParse(data);
      if (!rows.success) throw new AdminOperationError();
      return rows.data[0];
    },
    async createBranchTeamStaffForInternalAdmin(input) {
      const { data, error } = await admin.rpc("create_internal_admin_branch_team_staff", {
        actor_user_id: input.actorUserId,
        target_organization_id: input.organizationId,
        target_team_id: input.teamId,
        new_display_name: input.displayName,
        new_company_name: input.companyName,
        new_staff_code: input.staffCode ?? null,
        new_country_code: input.countryCode ?? null,
        new_operational_roles: input.roles,
      });
      if (error) {
        if (error.code === "42501") throw new AdminAccessError();
        if (error.code === "23505" && /employee code/i.test(error.message)) throw new AdminDuplicateStaffCodeError();
        if (error.code === "23505" || error.code === "23514" || error.code === "22023") throw new AdminConflictError();
        throw new AdminOperationError();
      }
      const rows = z.array(z.object({
        staff_id: z.string().uuid(),
        assignment_id: z.string().uuid(),
        duplicate_name_warning: z.boolean(),
      }).strict()).length(1).safeParse(data);
      if (!rows.success) throw new AdminOperationError();
      return rows.data[0];
    },
    async changeOperationalTeamPrimarySupervisorForInternalAdmin(input) {
      const { data, error } = await admin.rpc("change_internal_admin_operational_team_primary_supervisor", {
        actor_user_id: input.actorUserId,
        target_organization_id: input.organizationId,
        target_operational_team_id: input.teamId,
        destination_supervisor_user_id: input.destinationSupervisorUserId,
        expected_current_primary_assignment_id: input.expectedCurrentPrimaryAssignmentId,
      });
      if (error) {
        if (error.code === "42501") throw new AdminAccessError();
        if (error.code === "40001" || error.code === "PT409" || error.code === "23505" || error.code === "23514" || error.code === "22023") throw new AdminConflictError();
        throw new AdminOperationError();
      }
      const rows = z.array(internalAdminOperationalTeamPrimarySupervisorChangeSchema).length(1).safeParse(data);
      if (!rows.success) throw new AdminOperationError();
      return rows.data[0];
    },
    async assignOperationalTeamSupervisorForInternalAdmin(input) {
      const { data, error } = await admin.rpc("assign_internal_admin_operational_team_supervisor", {
        actor_user_id: input.actorUserId,
        target_organization_id: input.organizationId,
        target_operational_team_id: input.teamId,
        destination_supervisor_user_id: input.destinationSupervisorUserId,
        target_assignment_role: input.assignmentRole,
      });
      if (error) {
        if (error.code === "42501") throw new AdminAccessError();
        if (error.code === "40001" || error.code === "PT409" || error.code === "23505" || error.code === "23514" || error.code === "22023") throw new AdminConflictError();
        throw new AdminOperationError();
      }
      const rows = z.array(internalAdminOperationalTeamSupervisorAssignSchema).length(1).safeParse(data);
      if (!rows.success) throw new AdminOperationError();
      return rows.data[0];
    },
    async listUsers(input) {
      const { data, error } = await admin.rpc("list_managed_organization_users", {
        actor_user_id: input.actorUserId,
        target_organization_id: input.organizationId,
        requested_page: input.page,
        requested_page_size: input.pageSize,
        search_term: input.search ?? null,
        role_filter: input.role ?? null,
        branch_filter: input.branchId ?? null,
        lifecycle_filter: input.lifecycle ?? null,
      });
      if (error || !Array.isArray(data)) throw new AdminOperationError();
      const schema = z.array(z.object({
        id: z.string().uuid(),
        full_name: z.string().nullable(),
        full_name_ar: z.string().nullable().optional(),
        person_code: z.string().nullable().optional(),
        phone_number: z.string().nullable().optional(),
        country_code: countryCodeSchema.optional(),
        iqama_number: z.string().nullable().optional(),
        iqama_expiry_date: z.string().nullable().optional(),
        email: z.string().email(),
        role: z.enum(["staff", "branch_manager"]),
        branches: z.array(z.object({
          id: z.string().uuid(),
          name: z.string(),
          name_ar: z.string().nullable().optional(),
          code: z.string(),
        })).max(50),
        disabled: z.boolean(),
        must_change_password: z.boolean(),
        created_at: z.string(),
        total_count: z.number().int().nonnegative(),
      }));
      const rows = schema.safeParse(data);
      if (!rows.success) throw new AdminOperationError();
      return {
        total: rows.data[0]?.total_count ?? 0,
        users: rows.data.map((row) => ({
          id: row.id,
          full_name: row.full_name,
          full_name_ar: row.full_name_ar ?? null,
          person_code: row.person_code ?? null,
          phone_number: row.phone_number ?? null,
          country_code: row.country_code ?? null,
          iqama_number: row.iqama_number ?? null,
          iqama_expiry_date: row.iqama_expiry_date ?? null,
          email: row.email,
          role: row.role,
          branches: row.branches,
          disabled: row.disabled,
          must_change_password: row.must_change_password,
          created_at: row.created_at,
        })),
      };
    },
    async createBranch(input) {
      const { data, error } = await admin.rpc("create_managed_branch", {
        actor_user_id: input.actorUserId,
        target_organization_id: input.organizationId,
        branch_name: input.name,
        branch_name_ar: input.nameAr ?? null,
        branch_code: input.code,
        branch_city: input.city,
        branch_area: input.area ?? null,
        branch_address: input.address ?? null,
        branch_timezone: input.timezone,
        branch_active: input.active,
      });
      if (error) {
        if (error.code === "23505") {
          throw new AdminConflictError();
        }
        if (error.code === "42501") throw new AdminAccessError();
        if (error.code === "22023") throw new AdminInputError();
        throw new AdminOperationError();
      }
      const rows = z.array(z.object({
        id: z.string().uuid(),
        name: z.string(),
        name_ar: z.string().nullable().optional(),
        code: z.string(),
        city: z.string().nullable().optional(),
        area: z.string().nullable().optional(),
        address: z.string().nullable().optional(),
        timezone: z.string(),
        country_code: z.enum(["SA", "AE"]).optional(),
        active: z.boolean(),
      }).strict()).length(1).safeParse(data);
      if (!rows.success) throw new AdminOperationError();
      const row = rows.data[0];
      const countryCode = row.country_code ?? "SA";
      if (countryCode !== input.countryCode) throw new AdminOperationError();
      return { ...row, country_code: countryCode };
    },
    async createBranchForInternalAdmin(input) {
      const { data, error } = await admin.rpc("create_internal_admin_branch", {
        p_actor_user_id: input.actorUserId,
        p_organization_id: input.organizationId,
        p_branch_name: input.name,
        p_branch_name_ar: input.nameAr ?? null,
        p_branch_code: input.code,
        p_branch_city: input.city,
        p_branch_area: input.area ?? null,
        p_branch_address: input.address ?? null,
        p_branch_timezone: input.timezone,
        p_branch_country_code: input.countryCode,
        p_branch_active: input.active,
      });
      if (error) {
        if (error.code === "23505") {
          throw new AdminConflictError();
        }
        if (error.code === "42501") throw new AdminAccessError();
        if (error.code === "P0002") throw new AdminNotFoundError();
        if (error.code === "22023") throw new AdminInputError();
        throw new AdminOperationError();
      }
      const rows = z.array(z.object({
        id: z.string().uuid(),
        organization_id: z.string().uuid(),
        name: z.string(),
        name_ar: z.string().nullable().optional(),
        code: z.string(),
        city: z.string().nullable().optional(),
        area: z.string().nullable().optional(),
        address: z.string().nullable().optional(),
        timezone: z.string(),
        country_code: z.enum(["SA", "AE"]),
        active: z.boolean(),
      }).strict()).length(1).safeParse(data);
      if (!rows.success) throw new AdminOperationError();
      return rows.data[0];
    },
    async updateBranchForInternalAdmin(input) {
      const { data, error } = await admin.rpc("update_internal_admin_branch", {
        p_actor_user_id: input.actorUserId,
        p_organization_id: input.organizationId,
        p_branch_id: input.branchId,
        p_branch_name: input.name,
        p_branch_name_ar: input.nameAr ?? null,
        p_branch_code: input.code,
        p_branch_city: input.city,
        p_branch_area: input.area ?? null,
        p_branch_address: input.address ?? null,
        p_branch_timezone: input.timezone,
        p_branch_country_code: input.countryCode,
      });
      if (error) {
        if (error.code === "23505") {
          throw new AdminConflictError();
        }
        if (error.code === "42501") throw new AdminAccessError();
        if (error.code === "P0002") throw new AdminNotFoundError();
        if (error.code === "22023") throw new AdminInputError();
        throw new AdminOperationError();
      }
      const rows = z.array(z.object({
        id: z.string().uuid(),
        organization_id: z.string().uuid(),
        name: z.string(),
        name_ar: z.string().nullable().optional(),
        code: z.string(),
        city: z.string().nullable().optional(),
        area: z.string().nullable().optional(),
        address: z.string().nullable().optional(),
        timezone: z.string(),
        country_code: z.enum(["SA", "AE"]),
        active: z.boolean(),
      }).strict()).length(1).safeParse(data);
      if (!rows.success) throw new AdminOperationError();
      return rows.data[0];
    },
    async deactivateBranchForInternalAdmin(input) {
      const { data, error } = await admin.rpc("deactivate_internal_admin_branch", {
        p_actor_user_id: input.actorUserId,
        p_organization_id: input.organizationId,
        p_branch_id: input.branchId,
      });
      if (error) {
        if (error.code === "42501") throw new AdminAccessError();
        if (error.code === "P0002") throw new AdminNotFoundError();
        throw new AdminOperationError();
      }
      const rows = z.array(z.object({
        id: z.string().uuid(),
        organization_id: z.string().uuid(),
        name: z.string(),
        name_ar: z.string().nullable().optional(),
        code: z.string(),
        timezone: z.string(),
        active: z.literal(false),
      }).strict()).length(1).safeParse(data);
      if (!rows.success) throw new AdminOperationError();
      return rows.data[0];
    },
    async reactivateBranchForInternalAdmin(input) {
      const { data, error } = await admin.rpc("reactivate_internal_admin_branch", {
        p_actor_user_id: input.actorUserId,
        p_organization_id: input.organizationId,
        p_branch_id: input.branchId,
      });
      if (error) {
        if (error.code === "42501") throw new AdminAccessError();
        if (error.code === "P0002") throw new AdminNotFoundError();
        throw new AdminOperationError();
      }
      const rows = z.array(z.object({
        id: z.string().uuid(),
        organization_id: z.string().uuid(),
        name: z.string(),
        name_ar: z.string().nullable().optional(),
        code: z.string(),
        timezone: z.string(),
        active: z.literal(true),
      }).strict()).length(1).safeParse(data);
      if (!rows.success) throw new AdminOperationError();
      return rows.data[0];
    },
    async isBranchDayOffDatabaseReady() {
      try {
        const [foundationCheck, downstreamCheck] = await Promise.all([
          admin.rpc("get_internal_admin_branch_day_off_config", {
            p_actor_user_id: null,
            p_organization_id: null,
            p_branch_id: null,
          }),
          admin.rpc("get_supervisor_branch_day_off_status", {
            p_actor_user_id: null,
            p_branch_id: null,
          }),
        ]);
        return (
          foundationCheck.data == null
          && downstreamCheck.data == null
          && foundationCheck.error?.code === "42501"
          && foundationCheck.error?.message === "internal admin access denied"
          && downstreamCheck.error?.code === "42501"
          && downstreamCheck.error?.message === "branch day off status access denied"
        );
      } catch {
        return false;
      }
    },
    async isCustomColdStorageScheduleDatabaseReady() {
      try {
        const [readCheck, writeCheck] = await Promise.all([
          admin.rpc("get_internal_admin_branch_cold_storage_schedule_v2", {
            actor_user_id: null,
            target_organization_id: null,
            target_branch_id: null,
          }),
          admin.rpc("set_internal_admin_branch_custom_cold_storage_schedule", {
            actor_user_id: null,
            organization_id: null,
            branch_id: null,
            slot_times: null,
            effective_from_business_date: null,
            schedule_name: null,
          }),
        ]);
        return (
          readCheck.data == null
          && writeCheck.data == null
          && readCheck.error?.code === "42501"
          && readCheck.error?.message === "schedule access denied"
          && writeCheck.error?.code === "42501"
          && writeCheck.error?.message === "schedule access denied"
        );
      } catch {
        return false;
      }
    },
    async getBranchColdStorageScheduleForInternalAdmin(input) {
      const { data, error } = await admin.rpc("get_internal_admin_branch_cold_storage_schedule_v2", {
        actor_user_id: input.actorUserId,
        target_organization_id: input.organizationId,
        target_branch_id: input.branchId,
      });
      if (error) {
        if (error.code === "42501") throw new AdminAccessError();
        if (error.code === "P0002") throw new AdminNotFoundError();
        if (error.code === "22023") throw new AdminInputError();
        throw new AdminOperationError();
      }
      const parsed = branchColdStorageScheduleConfigSchema.safeParse(data);
      if (!parsed.success) throw new AdminOperationError();
      if (parsed.data.organization_id !== input.organizationId || parsed.data.branch_id !== input.branchId) {
        throw new AdminOperationError();
      }
      return parsed.data;
    },
    async setBranchCustomColdStorageScheduleForInternalAdmin(input) {
      const { data, error } = await admin.rpc("set_internal_admin_branch_custom_cold_storage_schedule", {
        actor_user_id: input.actorUserId,
        organization_id: input.organizationId,
        branch_id: input.branchId,
        slot_times: input.slotTimes,
        effective_from_business_date: input.effectiveFromBusinessDate,
        schedule_name: input.scheduleName ?? null,
      });
      if (error) {
        if (error.code === "42501") throw new AdminAccessError();
        if (error.code === "P0002") throw new AdminNotFoundError();
        if (error.code === "23505") throw new AdminConflictError();
        if (error.code === "22023") throw new AdminInputError();
        throw new AdminOperationError();
      }
      const parsed = branchColdStorageScheduleConfigSchema.safeParse(data);
      if (!parsed.success) throw new AdminOperationError();
      if (parsed.data.organization_id !== input.organizationId || parsed.data.branch_id !== input.branchId) {
        throw new AdminOperationError();
      }
      return parsed.data;
    },
    async getBranchDayOffConfigForInternalAdmin(input) {
      const { data, error } = await admin.rpc("get_internal_admin_branch_day_off_config", {
        p_actor_user_id: input.actorUserId,
        p_organization_id: input.organizationId,
        p_branch_id: input.branchId,
      });
      if (error) {
        if (error.code === "42501") throw new AdminAccessError();
        if (error.code === "P0002") throw new AdminNotFoundError();
        if (error.code === "22023") throw new AdminInputError();
        throw new AdminOperationError();
      }
      const parsed = branchDayOffConfigSchema.safeParse(data);
      if (!parsed.success) throw new AdminOperationError();
      if (parsed.data.organization_id !== input.organizationId || parsed.data.branch_id !== input.branchId) {
        throw new AdminOperationError();
      }
      return parsed.data;
    },
    async setBranchWeeklyDayOffForInternalAdmin(input) {
      const { data, error } = await admin.rpc("set_internal_admin_branch_weekly_day_off", {
        p_actor_user_id: input.actorUserId,
        p_organization_id: input.organizationId,
        p_branch_id: input.branchId,
        p_days_of_week: input.daysOfWeek,
        p_effective_from_business_date: input.effectiveFromBusinessDate ?? null,
        p_reason: input.reason ?? null,
      });
      if (error) {
        if (error.code === "23505") throw new AdminConflictError();
        if (error.code === "42501") throw new AdminAccessError();
        if (error.code === "P0002") throw new AdminNotFoundError();
        if (error.code === "22023") throw new AdminInputError();
        throw new AdminOperationError();
      }
      const parsed = branchWeeklyDayOffScheduleMutationSchema.safeParse(data);
      if (!parsed.success) throw new AdminOperationError();
      if (parsed.data.organization_id !== input.organizationId || parsed.data.branch_id !== input.branchId) {
        throw new AdminOperationError();
      }
      return parsed.data;
    },
    async createBranchClosureForInternalAdmin(input) {
      const { data, error } = await admin.rpc("create_internal_admin_branch_closure", {
        p_actor_user_id: input.actorUserId,
        p_organization_id: input.organizationId,
        p_branch_id: input.branchId,
        p_start_business_date: input.startBusinessDate,
        p_end_business_date: input.endBusinessDate,
        p_reason: input.reason ?? null,
      });
      if (error) {
        if (error.code === "23505") throw new AdminConflictError();
        if (error.code === "42501") throw new AdminAccessError();
        if (error.code === "P0002") throw new AdminNotFoundError();
        if (error.code === "22023") throw new AdminInputError();
        throw new AdminOperationError();
      }
      const parsed = branchClosureMutationSchema.safeParse(data);
      if (!parsed.success) throw new AdminOperationError();
      if (parsed.data.organization_id !== input.organizationId || parsed.data.branch_id !== input.branchId) {
        throw new AdminOperationError();
      }
      return parsed.data;
    },
    async reopenBranchClosureForInternalAdmin(input) {
      const { data, error } = await admin.rpc("reopen_internal_admin_branch_closure", {
        p_actor_user_id: input.actorUserId,
        p_organization_id: input.organizationId,
        p_branch_id: input.branchId,
        p_closure_id: input.closureId,
        p_reopen_from_business_date: input.reopenFromBusinessDate ?? null,
      });
      if (error) {
        if (error.code === "23505") throw new AdminConflictError();
        if (error.code === "42501") throw new AdminAccessError();
        if (error.code === "P0002") throw new AdminNotFoundError();
        if (error.code === "22023") throw new AdminInputError();
        throw new AdminOperationError();
      }
      const parsed = branchClosureMutationSchema.safeParse(data);
      if (!parsed.success) throw new AdminOperationError();
      if (parsed.data.organization_id !== input.organizationId || parsed.data.branch_id !== input.branchId || parsed.data.id !== input.closureId) {
        throw new AdminOperationError();
      }
      return parsed.data;
    },
    async listMaintenanceUsers(actorUserId, organizationId) {
      const { data, error } = await admin.rpc("list_managed_maintenance_users", {
        actor_user_id: actorUserId,
        target_organization_id: organizationId,
      });
      if (error || !Array.isArray(data)) {
        if (error?.code === "42501") throw new AdminAccessError();
        throw new AdminOperationError();
      }
      const rows = z.array(z.object({
        id: z.string().uuid(),
        full_name: z.string().nullable(),
        full_name_ar: z.string().nullable().optional(),
        email: z.string().email(),
        active: z.boolean(),
        must_change_password: z.boolean(),
        created_at: z.string(),
        updated_at: z.string(),
        updated_by_name: z.string().nullable(),
      }).strict()).max(500).safeParse(data);
      if (!rows.success) throw new AdminOperationError();
      return rows.data;
    },
    async deactivateMaintenanceUser(input) {
      const { data, error } = await admin.rpc("deactivate_maintenance_user", {
        actor_user_id: input.actorUserId,
        target_organization_id: input.organizationId,
        target_user_id: input.userId,
      });
      if (error) {
        if (error.code === "42501") throw new AdminAccessError();
        throw new AdminOperationError();
      }
      const rows = z.array(z.object({
        id: z.string().uuid(),
        full_name: z.string().nullable(),
        email: z.string().email(),
        active: z.literal(false),
        updated_at: z.string(),
      }).strict()).length(1).safeParse(data);
      if (!rows.success) throw new AdminOperationError();
    },
    async reactivateMaintenanceUser(input) {
      const { data, error } = await admin.rpc("reactivate_maintenance_user", {
        actor_user_id: input.actorUserId,
        target_organization_id: input.organizationId,
        target_user_id: input.userId,
      });
      if (error) {
        if (error.code === "42501") throw new AdminAccessError();
        throw new AdminOperationError();
      }
      const rows = z.array(z.object({
        id: z.string().uuid(),
        full_name: z.string().nullable(),
        email: z.string().email(),
        active: z.literal(true),
        updated_at: z.string(),
      }).strict()).length(1).safeParse(data);
      if (!rows.success) throw new AdminOperationError();
    },
    async listTrainingAccountsForInternalAdmin(actorUserId, organizationId) {
      const { data, error } = await admin.rpc("list_internal_admin_training_accounts", {
        actor_user_id: actorUserId,
        target_organization_id: organizationId,
      });
      if (error || !Array.isArray(data)) {
        if (error?.code === "42501") throw new AdminAccessError();
        throw new AdminOperationError();
      }
      const rows = z.array(z.object({
        id: z.string().uuid(),
        account_name: z.string(),
        email: z.string().email(),
        organization_id: z.string().uuid(),
        active: z.boolean(),
        must_change_password: z.boolean(),
        created_at: z.string(),
        updated_at: z.string(),
        updated_by_name: z.string().nullable(),
        branches: z.array(z.object({
          id: z.string().uuid(),
          name: z.string(),
          name_ar: z.string().nullable().optional(),
          code: z.string(),
          active: z.boolean(),
        }).strict()).min(1).max(50),
      }).strict()).max(500).safeParse(data);
      if (!rows.success) throw new AdminOperationError();
      return rows.data;
    },
    async listTrainingQuestionDraftsForInternalAdmin(input) {
      const { data, error } = await admin.rpc("list_internal_admin_training_question_drafts", {
        actor_user_id: input.actorUserId, target_organization_id: input.organizationId,
        target_course_id: input.courseId, target_course_version_id: input.courseVersionId, target_lesson_id: input.lessonId,
      });
      if (error) {
        if (error.code === "42501") throw new AdminAccessError();
        if (error.code === "P0002") throw new AdminNotFoundError();
        throw new AdminOperationError();
      }
      const rows = z.array(trainingQuestionSchema).safeParse(data);
      if (!rows.success) throw new AdminOperationError();
      return rows.data;
    },
    async createTrainingQuestionDraftForInternalAdmin(input) {
      const parsed = trainingQuestionInputSchema.parse({
        organizationId: input.organizationId,
        courseId: input.courseId,
        courseVersionId: input.courseVersionId,
        lessonId: input.lessonId,
        actionKey: input.actionKey,
        stableKey: input.stableKey,
        position: input.position,
        promptI18n: input.promptI18n,
        explanationI18n: input.explanationI18n,
        correctOptionKey: input.correctOptionKey,
        options: input.options,
      });
      const requestHash = createHmac("sha256", "training-question-authoring").update(JSON.stringify({ ...parsed, actorUserId: undefined })).digest("hex");
      const { data, error } = await admin.rpc("create_internal_admin_training_question_draft", {
        actor_user_id: input.actorUserId, target_organization_id: parsed.organizationId, target_course_id: parsed.courseId,
        target_course_version_id: parsed.courseVersionId, target_lesson_id: parsed.lessonId, action_key: parsed.actionKey,
        request_hash: requestHash, stable_key: parsed.stableKey, p_position: parsed.position, prompt_i18n: parsed.promptI18n,
        explanation_i18n: parsed.explanationI18n, correct_option_key: parsed.correctOptionKey, options: parsed.options,
      });
      if (error) {
        if (error.code === "42501") throw new AdminAccessError();
        if (error.code === "P0002") throw new AdminNotFoundError();
        if (error.code === "22023") throw new AdminInputError();
        if (["23505", "23514", "40001", "PT409"].includes(error.code)) throw new AdminConflictError();
        throw new AdminOperationError();
      }
      const result = trainingQuestionSchema.safeParse(data);
      if (!result.success) throw new AdminOperationError();
      return result.data;
    },
    async updateTrainingQuestionDraftForInternalAdmin(input) {
      const parsed = trainingQuestionInputSchema.parse({
        organizationId: input.organizationId,
        courseId: input.courseId,
        courseVersionId: input.courseVersionId,
        lessonId: input.lessonId,
        questionId: input.questionId,
        expectedRevision: input.expectedRevision,
        actionKey: input.actionKey,
        stableKey: input.stableKey,
        position: input.position,
        promptI18n: input.promptI18n,
        explanationI18n: input.explanationI18n,
        correctOptionKey: input.correctOptionKey,
        options: input.options,
      });
      const requestHash = createHmac("sha256", "training-question-authoring").update(JSON.stringify({ ...parsed, actorUserId: undefined })).digest("hex");
      const { data, error } = await admin.rpc("update_internal_admin_training_question_draft", {
        actor_user_id: input.actorUserId, target_organization_id: parsed.organizationId, target_course_id: parsed.courseId,
        target_course_version_id: parsed.courseVersionId, target_lesson_id: parsed.lessonId, target_question_id: input.questionId,
        expected_revision: input.expectedRevision, action_key: parsed.actionKey, request_hash: requestHash, stable_key: parsed.stableKey,
        p_position: parsed.position, prompt_i18n: parsed.promptI18n, explanation_i18n: parsed.explanationI18n,
        correct_option_key: parsed.correctOptionKey, options: parsed.options,
      });
      if (error) {
        if (error.code === "42501") throw new AdminAccessError();
        if (error.code === "P0002") throw new AdminNotFoundError();
        if (error.code === "22023") throw new AdminInputError();
        if (["23505", "23514", "40001", "PT409"].includes(error.code)) throw new AdminConflictError();
        throw new AdminOperationError();
      }
      const result = trainingQuestionSchema.safeParse(data);
      if (!result.success) throw new AdminOperationError();
      return result.data;
    },
    async deleteTrainingQuestionDraftForInternalAdmin(input) {
      const { data, error } = await admin.rpc("delete_internal_admin_training_question_draft", {
        actor_user_id: input.actorUserId, target_organization_id: input.organizationId, target_course_id: input.courseId,
        target_course_version_id: input.courseVersionId, target_lesson_id: input.lessonId, target_question_id: input.questionId,
        expected_revision: input.expectedRevision, action_key: input.actionKey,
        request_hash: createHmac("sha256", "training-question-authoring").update(JSON.stringify({ ...input, actorUserId: undefined })).digest("hex"),
      });
      if (error) {
        if (error.code === "42501") throw new AdminAccessError();
        if (error.code === "P0002") throw new AdminNotFoundError();
        if (error.code === "22023") throw new AdminInputError();
        if (["23505", "23514", "40001", "PT409"].includes(error.code)) throw new AdminConflictError();
        throw new AdminOperationError();
      }
      const result = z.object({ deleted: z.literal(true), id: z.string().uuid(), revision: z.number().int().nonnegative() }).safeParse(data);
      if (!result.success) throw new AdminOperationError();
      return result.data;
    },
    async replaceTrainingQuestionOptionsForInternalAdmin(input) {
      const { data, error } = await admin.rpc("replace_internal_admin_training_question_options", {
        actor_user_id: input.actorUserId, target_organization_id: input.organizationId, target_course_id: input.courseId,
        target_course_version_id: input.courseVersionId, target_lesson_id: input.lessonId, target_question_id: input.questionId,
        expected_revision: input.expectedRevision, action_key: input.actionKey,
        request_hash: createHmac("sha256", "training-question-authoring").update(JSON.stringify({ ...input, actorUserId: undefined })).digest("hex"),
        correct_option_key: input.correctOptionKey, options: input.options,
      });
      if (error) {
        if (error.code === "42501") throw new AdminAccessError();
        if (error.code === "P0002") throw new AdminNotFoundError();
        if (error.code === "22023") throw new AdminInputError();
        if (["23505", "23514", "40001", "PT409"].includes(error.code)) throw new AdminConflictError();
        throw new AdminOperationError();
      }
      const result = trainingQuestionSchema.safeParse(data);
      if (!result.success) throw new AdminOperationError();
      return result.data;
    },
    async updateTrainingAccountForInternalAdmin(input) {
      const { error } = await admin.rpc("update_internal_admin_training_account", {
        actor_user_id: input.actorUserId,
        target_organization_id: input.organizationId,
        target_user_id: input.userId,
        new_account_name: input.accountName,
        new_active: input.active,
        target_branch_ids: input.branchIds,
      });
      if (error) {
        if (error.code === "42501") throw new AdminAccessError();
        if (error.code === "P0002") throw new AdminNotFoundError();
        if (error.code === "23505" || error.code === "23514" || error.code === "22023") throw new AdminConflictError();
        throw new AdminOperationError();
      }
    },
    async authorizeTrainingAccountPasswordReset(input) {
      const { error } = await admin.rpc("authorize_training_account_password_reset", {
        actor_user_id: input.actorUserId,
        target_organization_id: input.organizationId,
        target_user_id: input.userId,
      });
      if (error) {
        if (error.code === "42501") throw new AdminAccessError();
        throw new AdminOperationError();
      }
    },
    async finalizeTrainingAccountPasswordReset(input) {
      const { error } = await admin.rpc("finalize_training_account_password_reset", {
        actor_user_id: input.actorUserId,
        target_organization_id: input.organizationId,
        target_user_id: input.userId,
      });
      if (error) {
        if (error.code === "42501") throw new AdminAccessError();
        throw new AdminOperationError();
      }
    },
    async getTrainingAccountContext(actorUserId) {
      const { data, error } = await admin.rpc("get_training_account_context", {
        actor_user_id: actorUserId,
      });
      if (error || !Array.isArray(data)) {
        if (error?.code === "42501") throw new AdminAccessError();
        throw new AdminOperationError();
      }
      const rows = z.array(z.object({
        user_id: z.string().uuid(),
        account_name: z.string(),
        email: z.string().email(),
        organization_id: z.string().uuid(),
        organization_name: z.string(),
        organization_name_ar: z.string().nullable().optional(),
        active: z.boolean(),
        branches: z.array(z.object({
          id: z.string().uuid(),
          name: z.string(),
          name_ar: z.string().nullable().optional(),
          code: z.string(),
          active: z.boolean(),
        }).strict()).min(1).max(50),
      }).strict()).length(1).safeParse(data);
      if (!rows.success) throw new AdminOperationError();
      return rows.data[0];
    },
    async grantExistingMaintenanceUser(input) {
      const { data, error } = await admin.rpc("grant_existing_maintenance_user", {
        actor_user_id: input.actorUserId,
        target_organization_id: input.organizationId,
        target_email: input.email,
      });
      if (error) {
        if (error.code === "42501") throw new AdminAccessError();
        if (error.code === "P0002") throw new AdminNotFoundError();
        throw new AdminOperationError();
      }
      const rows = z.array(z.object({
        id: z.string().uuid(),
        full_name: z.string().nullable(),
        email: z.string().email(),
        active: z.literal(true),
        updated_at: z.string(),
      }).strict()).length(1).safeParse(data);
      if (!rows.success) throw new AdminOperationError();
    },
    async listPurchasingUsers(actorUserId, organizationId) {
      const { data, error } = await admin.rpc("list_managed_purchasing_memberships", {
        actor_user_id: actorUserId,
        target_organization_id: organizationId,
      });
      if (error || !Array.isArray(data)) {
        if (error?.code === "42501") throw new AdminAccessError();
        throw new AdminOperationError();
      }
      const rows = z.array(z.object({
        id: z.string().uuid(),
        full_name: z.string().nullable(),
        full_name_ar: z.string().nullable().optional(),
        email: z.string().email(),
        active: z.boolean(),
        must_change_password: z.boolean(),
        disabled: z.boolean(),
        created_at: z.string(),
        updated_at: z.string(),
        updated_by_name: z.string().nullable(),
      }).strict()).max(500).safeParse(data);
      if (!rows.success) throw new AdminOperationError();
      return rows.data;
    },
    async grantExistingPurchasingUser(input) {
      const { data, error } = await admin.rpc("grant_existing_purchasing_membership", {
        actor_user_id: input.actorUserId,
        target_organization_id: input.organizationId,
        target_email: input.email,
      });
      if (error) {
        if (error.code === "42501") throw new AdminAccessError();
        if (error.code === "P0002") throw new AdminNotFoundError();
        throw new AdminOperationError();
      }
      const rows = z.array(z.object({
        id: z.string().uuid(),
        full_name: z.string().nullable(),
        email: z.string().email(),
        active: z.literal(true),
        updated_at: z.string(),
      }).strict()).length(1).safeParse(data);
      if (!rows.success) throw new AdminOperationError();
    },
    async setPurchasingUserActive(input) {
      const { data, error } = await admin.rpc("set_purchasing_membership_active", {
        actor_user_id: input.actorUserId,
        target_organization_id: input.organizationId,
        target_user_id: input.userId,
        new_active: input.active,
      });
      if (error) {
        if (error.code === "42501") throw new AdminAccessError();
        throw new AdminOperationError();
      }
      const rows = z.array(z.object({
        id: z.string().uuid(),
        full_name: z.string().nullable(),
        email: z.string().email(),
        active: z.boolean(),
        updated_at: z.string(),
      }).strict()).length(1).safeParse(data);
      if (!rows.success) throw new AdminOperationError();
    },
    async listAccessAssignmentsForInternalAdmin(input) {
      const { data, error } = await admin.rpc("list_internal_admin_access_assignments", {
        actor_user_id: input.actorUserId,
        target_organization_id: input.organizationId,
        filter_branch_id: input.branchId ?? null,
        filter_access_type: input.accessType ?? null,
        filter_status: input.status ?? null,
      });
      if (error || !Array.isArray(data)) {
        if (error?.code === "42501") throw new AdminAccessError();
        if (error?.code === "22023") throw new AdminInputError();
        throw new AdminOperationError();
      }
      const rows = z.array(z.object({
        assignment_id: z.string().uuid(),
        user_id: z.string().uuid(),
        full_name: z.string().nullable(),
        full_name_ar: z.string().nullable().optional(),
        email: z.string().email(),
        phone_number: z.string().nullable().optional(),
        access_type: z.enum(["supervisor", "training_supervisor"]),
        branch_id: z.string().uuid().nullable(),
        branch_name: z.string().nullable(),
        branch_name_ar: z.string().nullable().optional(),
        branch_code: z.string().nullable().optional().transform((v) => v ?? null),
        status: z.enum(["active", "suspended", "revoked", "unassigned"]),
        must_change_password: z.boolean(),
        created_at: z.string(),
        updated_at: z.string(),
      }).strict()).safeParse(data);
      if (!rows.success) throw new AdminOperationError();
      return rows.data;
    },
    async grantTrainingSupervisorForInternalAdmin(input) {
      const { error } = await admin.rpc("grant_internal_admin_training_supervisor", {
        actor_user_id: input.actorUserId,
        target_organization_id: input.organizationId,
        target_user_id: input.userId,
        target_branch_ids: input.branchIds,
      });
      if (error) {
        if (error.code === "42501") throw new AdminAccessError();
        if (error.code === "P0002") throw new AdminNotFoundError();
        if (error.code === "23514" || error.code === "23505") throw new AdminConflictError();
        if (error.code === "22023") throw new AdminInputError();
        throw new AdminOperationError();
      }
    },
    async suspendTrainingSupervisorForInternalAdmin(input) {
      const { error } = await admin.rpc("suspend_internal_admin_training_supervisor", {
        actor_user_id: input.actorUserId,
        target_organization_id: input.organizationId,
        target_user_id: input.userId,
      });
      if (error) {
        if (error.code === "42501") throw new AdminAccessError();
        if (error.code === "P0002") throw new AdminNotFoundError();
        throw new AdminOperationError();
      }
    },
    async reactivateTrainingSupervisorForInternalAdmin(input) {
      const { error } = await admin.rpc("reactivate_internal_admin_training_supervisor", {
        actor_user_id: input.actorUserId,
        target_organization_id: input.organizationId,
        target_user_id: input.userId,
        target_branch_ids: input.branchIds ?? null,
      });
      if (error) {
        if (error.code === "42501") throw new AdminAccessError();
        if (error.code === "P0002") throw new AdminNotFoundError();
        if (error.code === "23514" || error.code === "23505") throw new AdminConflictError();
        if (error.code === "22023") throw new AdminInputError();
        throw new AdminOperationError();
      }
    },
    async revokeTrainingSupervisorForInternalAdmin(input) {
      const { error } = await admin.rpc("revoke_internal_admin_training_supervisor", {
        actor_user_id: input.actorUserId,
        target_organization_id: input.organizationId,
        target_user_id: input.userId,
      });
      if (error) {
        if (error.code === "42501") throw new AdminAccessError();
        if (error.code === "P0002") throw new AdminNotFoundError();
        throw new AdminOperationError();
      }
    },
    async reassignTrainingSupervisorForInternalAdmin(input) {
      const { error } = await admin.rpc("reassign_internal_admin_training_supervisor", {
        actor_user_id: input.actorUserId,
        target_organization_id: input.organizationId,
        target_user_id: input.userId,
        target_branch_ids: input.branchIds,
      });
      if (error) {
        if (error.code === "42501") throw new AdminAccessError();
        if (error.code === "P0002") throw new AdminNotFoundError();
        if (error.code === "22023") throw new AdminInputError();
        throw new AdminOperationError();
      }
    },
    async establishTrainingSupervisorSession(actorUserId) {
      const { data, error } = await admin.rpc("establish_training_supervisor_session", {
        actor_user_id: actorUserId,
      });
      if (error || !Array.isArray(data)) {
        if (error?.code === "42501") throw new AdminAccessError();
        throw new AdminOperationError();
      }
      const rows = z.array(z.object({
        user_id: z.string().uuid(),
        account_name: z.string(),
        email: z.string().email(),
        organization_id: z.string().uuid(),
        organization_name: z.string(),
        organization_name_ar: z.string().nullable().optional(),
        active: z.boolean(),
        training_role: z.literal("training_supervisor"),
        credential_version: z.string().uuid(),
        branches: z.array(z.object({
          id: z.string().uuid(),
          name: z.string(),
          name_ar: z.string().nullable().optional(),
          code: z.string(),
          active: z.boolean(),
        }).strict()),
      }).strict()).length(1).safeParse(data);
      if (!rows.success) throw new AdminOperationError();
      return rows.data[0];
    },
    async getTrainingSupervisorContext(input) {
      const { data, error } = await admin.rpc("get_training_supervisor_context", {
        actor_user_id: input.actorUserId,
        p_expected_credential_version: input.expectedCredentialVersion,
      });
      if (error || !Array.isArray(data)) {
        if (error?.code === "42501") throw new AdminAccessError();
        throw new AdminOperationError();
      }
      const rows = z.array(z.object({
        user_id: z.string().uuid(),
        account_name: z.string(),
        email: z.string().email(),
        organization_id: z.string().uuid(),
        organization_name: z.string(),
        organization_name_ar: z.string().nullable().optional(),
        active: z.boolean(),
        training_role: z.literal("training_supervisor"),
        credential_version: z.string().uuid(),
        branches: z.array(z.object({
          id: z.string().uuid(),
          name: z.string(),
          name_ar: z.string().nullable().optional(),
          code: z.string(),
          active: z.boolean(),
        }).strict()),
      }).strict()).length(1).safeParse(data);
      if (!rows.success) throw new AdminOperationError();
      return rows.data[0];
    },
    async transitionAccessRoleForInternalAdmin(input) {
      const { data, error } = await admin.rpc("transition_internal_admin_access_role", {
        actor_user_id: input.actorUserId,
        target_organization_id: input.organizationId,
        target_user_id: input.userId,
        source_role: input.expectedSourceRole,
        target_role: input.destinationRole,
        target_branch_id: null,
        target_branch_ids: input.branchIds,
        target_team_assignments: input.supervisorTeamAssignments && input.supervisorTeamAssignments.length > 0
          ? input.supervisorTeamAssignments.map((assignment) => ({
              operational_team_id: assignment.operationalTeamId,
              assignment_role: assignment.assignmentRole,
            }))
          : null,
      });
      if (error) {
        if (error.code === "42501") throw new AdminAccessError();
        if (error.code === "P0002") throw new AdminNotFoundError();
        if (error.code === "23514" || error.code === "23505") throw new AdminConflictError();
        if (error.code === "22023") throw new AdminInputError();
        throw new AdminOperationError();
      }
      const rows = z.array(z.object({
        user_id: z.string().uuid(),
        previous_role: z.enum(["supervisor", "training_supervisor"]),
        new_role: z.enum(["supervisor", "training_supervisor"]),
        updated_at: z.string(),
      }).strict()).length(1).safeParse(data);
      if (!rows.success) throw new AdminOperationError();
      const row = rows.data[0];
      return {
        userId: row.user_id,
        previousRole: row.previous_role,
        newRole: row.new_role,
        updatedAt: row.updated_at,
      };
    },
  };
}

const bytea = z.string().regex(/^\\x[0-9a-f]+$/i);
const pinCredentialSchema = z.object({
  pin_hash: bytea, salt: bytea, kdf_version: z.literal(1), cost: z.literal(16384),
  block_size: z.literal(8), parallelization: z.literal(1), credential_version: z.string().uuid(),
});
const pinMetadataSchema = z.object({
  configured: z.boolean(), updated_at: z.string().nullable(), updated_by_name: z.string().nullable(),
});

export function createDailyAuditPinAdmin(url: string, secretKey: string): DailyAuditPinAdmin {
  const admin = createClient(url, secretKey, { auth: nonPersistentAuth });
  async function rpc(name: string, input: Record<string, unknown>) {
    const result = await admin.rpc(name, input);
    if (result.error) {
      if (result.error.code === "23505") throw new AdminConflictError();
      if (result.error.code === "42501") throw new AdminAccessError();
      throw new AdminOperationError();
    }
    if (!Array.isArray(result.data)) throw new AdminOperationError();
    return result.data;
  }
  const metadata = z.object({
    manager_user_id: z.string().uuid(), full_name: z.string().nullable(), email: z.string().email(),
    account_status: z.enum(["active", "password_change_required"]), configured: z.boolean(),
    updated_at: z.string().nullable(), updated_by_name: z.string().nullable(),
  }).strict();
  const userAccess = z.object({
    id: z.string().uuid(), organization_id: z.string().uuid(), display_name: z.string(),
    active: z.boolean(), created_at: z.string(), updated_at: z.string(), updated_by_name: z.string().nullable(),
  }).strict();
  const accessUserCredential = pinCredentialSchema.extend({
    organization_id: z.string().uuid(), access_user_id: z.string().uuid(), display_name: z.string(),
  }).strict();
  const credential = pinCredentialSchema.extend({
    organization_id: z.string().uuid(), manager_user_id: z.string().uuid(), display_name: z.string().min(1).max(120),
  }).strict();
  return {
    async listManagers(actorUserId, organizationId) {
      return z.array(metadata).max(100).parse(await rpc("list_organization_manager_daily_audit_pins", {
        actor_user_id: actorUserId, target_organization_id: organizationId,
      }));
    },
    async storeManagerPin(input) {
      const rows = z.array(z.object({
        manager_user_id: z.string().uuid(), configured: z.literal(true),
        updated_at: z.string(), updated_by_name: z.string().nullable(),
      }).strict()).length(1).parse(await rpc("store_organization_manager_daily_audit_pin", {
        actor_user_id: input.actorUserId, target_organization_id: input.organizationId,
        target_manager_user_id: input.managerUserId, new_pin_hash: input.credential.pin_hash,
        new_salt: input.credential.salt, new_pin_fingerprint: input.fingerprint,
        new_kdf_version: input.credential.kdf_version, new_cost: input.credential.cost,
        new_block_size: input.credential.block_size,
        new_parallelization: input.credential.parallelization,
      }));
      return rows[0];
    },
    async listCredentials(actorUserId, branchId) {
      return z.array(credential).max(100).parse(await rpc("get_organization_manager_daily_audit_credentials", {
        actor_user_id: actorUserId, target_branch_id: branchId,
      }));
    },
    async recordGrant(input) {
      const rows = await rpc("record_organization_manager_daily_audit_access_grant", {
        actor_user_id: input.actorUserId, target_branch_id: input.branchId,
        target_manager_user_id: input.managerUserId, target_credential_version: input.credentialVersion,
      });
      if (rows.length !== 1) throw new AdminOperationError();
    },
    async validateGrant(input) {
      const result = await admin.rpc("validate_organization_manager_daily_audit_grant", {
        actor_user_id: input.actorUserId, target_branch_id: input.branchId,
        target_manager_user_id: input.managerUserId, target_credential_version: input.credentialVersion,
      });
      if (result.error || typeof result.data !== "boolean") throw new AdminOperationError();
      return result.data;
    },
    async listAccessUsers(actorUserId, organizationId) {
      return z.array(userAccess).max(500).parse(await rpc("list_daily_audit_access_users", {
        actor_user_id: actorUserId, target_organization_id: organizationId,
      }));
    },
    async createAccessUser(input) {
      const rows = await rpc("create_daily_audit_access_user", {
        actor_user_id: input.actorUserId, target_organization_id: input.organizationId,
        access_display_name: input.displayName,
        new_pin_hash: input.credential.pin_hash, new_salt: input.credential.salt,
        new_kdf_version: input.credential.kdf_version, new_cost: input.credential.cost,
        new_block_size: input.credential.block_size, new_parallelization: input.credential.parallelization,
      });
      if (rows.length !== 1) throw new AdminOperationError();
    },
    async revokeAccessUser(input) {
      const rows = await rpc("revoke_daily_audit_access_user", {
        actor_user_id: input.actorUserId, target_organization_id: input.organizationId,
        target_access_user_id: input.accessUserId,
      });
      if (rows.length !== 1) throw new AdminOperationError();
    },
    async listAccessUserCredentials(actorUserId, branchId) {
      return z.array(accessUserCredential).max(100).parse(await rpc("get_daily_audit_access_user_credentials", {
        actor_user_id: actorUserId, target_branch_id: branchId,
      }));
    },
    async listManagersForInternalAdmin(actorUserId, organizationId) {
      return z.array(metadata).max(100).parse(await rpc("list_internal_admin_daily_audit_pins", {
        actor_user_id: actorUserId, target_organization_id: organizationId,
      }));
    },
    async storeManagerPinForInternalAdmin(input) {
      const rows = z.array(z.object({
        manager_user_id: z.string().uuid(), configured: z.literal(true),
        updated_at: z.string(), updated_by_name: z.string().nullable(),
      }).strict()).length(1).parse(await rpc("store_internal_admin_daily_audit_pin", {
        actor_user_id: input.actorUserId, target_organization_id: input.organizationId,
        target_manager_user_id: input.managerUserId, new_pin_hash: input.credential.pin_hash,
        new_salt: input.credential.salt, new_pin_fingerprint: input.fingerprint,
        new_kdf_version: input.credential.kdf_version, new_cost: input.credential.cost,
        new_block_size: input.credential.block_size,
        new_parallelization: input.credential.parallelization,
      }));
      return rows[0];
    },
    async listAccessUsersForInternalAdmin(actorUserId, organizationId) {
      return z.array(userAccess).max(500).parse(await rpc("list_internal_admin_daily_audit_access_users", {
        actor_user_id: actorUserId, target_organization_id: organizationId,
      }));
    },
    async createAccessUserForInternalAdmin(input) {
      const rows = await rpc("create_internal_admin_daily_audit_access_user", {
        actor_user_id: input.actorUserId, target_organization_id: input.organizationId,
        access_display_name: input.displayName,
        new_pin_hash: input.credential.pin_hash, new_salt: input.credential.salt,
        new_kdf_version: input.credential.kdf_version, new_cost: input.credential.cost,
        new_block_size: input.credential.block_size, new_parallelization: input.credential.parallelization,
      });
      if (rows.length !== 1) throw new AdminOperationError();
    },
    async revokeAccessUserForInternalAdmin(input) {
      const rows = await rpc("revoke_internal_admin_daily_audit_access_user", {
        actor_user_id: input.actorUserId, target_organization_id: input.organizationId,
        target_access_user_id: input.accessUserId,
      });
      if (rows.length !== 1) throw new AdminOperationError();
    },
  };
}

export function createMaintenanceAccessAdmin(url: string, secretKey: string): MaintenanceAccessAdmin {
  const admin = createClient(url, secretKey, { auth: nonPersistentAuth });
  async function rpc(name: string, input: Record<string, unknown>) {
    const result = await admin.rpc(name, input);
    if (result.error) {
      if (result.error.code === "23505") throw new AdminConflictError();
      if (result.error.code === "42501") throw new AdminAccessError();
      throw new AdminOperationError();
    }
    if (!Array.isArray(result.data)) throw new AdminOperationError();
    return result.data;
  }
  const accessUser = z.object({
    id: z.string().uuid(), organization_id: z.string().uuid(), display_name: z.string(),
    active: z.boolean(), created_at: z.string(), updated_at: z.string(), updated_by_name: z.string().nullable(),
  }).strict();
  const credential = pinCredentialSchema.extend({
    organization_id: z.string().uuid(), organization_name: z.string(),
    access_user_id: z.string().uuid(), display_name: z.string(),
  }).strict();
  const session = z.object({
    organization_id: z.string().uuid(), organization_name: z.string(),
    access_user_id: z.string().uuid(), display_name: z.string(),
  }).strict();
  return {
    async listAccessUsers(actorUserId, organizationId) {
      return z.array(accessUser).max(500).parse(await rpc("list_maintenance_access_users", {
        actor_user_id: actorUserId, target_organization_id: organizationId,
      }));
    },
    async createAccessUser(input) {
      const rows = await rpc("create_maintenance_access_user", {
        actor_user_id: input.actorUserId, target_organization_id: input.organizationId,
        access_display_name: input.displayName,
        new_pin_hash: input.credential.pin_hash, new_salt: input.credential.salt,
        new_kdf_version: input.credential.kdf_version, new_cost: input.credential.cost,
        new_block_size: input.credential.block_size, new_parallelization: input.credential.parallelization,
      });
      if (rows.length !== 1) throw new AdminOperationError();
    },
    async deactivateAccessUser(input) {
      const rows = await rpc("deactivate_maintenance_access_user", {
        actor_user_id: input.actorUserId, target_organization_id: input.organizationId,
        target_access_user_id: input.accessUserId,
      });
      if (rows.length !== 1) throw new AdminOperationError();
    },
    async getAccessCredential(input) {
      const rows = z.array(credential).max(1).parse(await rpc("get_maintenance_access_user_credentials", {
        organization_identifier: input.organizationIdentifier,
        access_display_name: input.displayName,
      }));
      return rows[0] ?? null;
    },
    async validateAccessGrant(input) {
      const rows = z.array(session).max(1).parse(await rpc("validate_maintenance_access_grant", {
        target_organization_id: input.organizationId,
        target_access_user_id: input.accessUserId,
        target_credential_version: input.credentialVersion,
      }));
      return rows[0] ?? null;
    },
  };
}

export function createTrainingBranchAccessAdmin(url: string, secretKey: string): TrainingBranchAccessAdmin {
  const admin = createClient(url, secretKey, { auth: nonPersistentAuth });
  async function rpc(name: string, input: Record<string, unknown>) {
    const result = await admin.rpc(name, input);
    if (result.error) {
      if (result.error.code === "42501") throw new AdminAccessError();
      if (result.error.code === "P0002") throw new AdminNotFoundError();
      if (result.error.code === "22023" || result.error.code === "23514") throw new AdminInputError();
      throw new AdminOperationError();
    }
    if (!Array.isArray(result.data)) throw new AdminOperationError();
    return result.data;
  }
  const status = z.object({
    branch_id: z.string().uuid(),
    enabled: z.boolean(),
    pin_configured: z.boolean(),
    updated_at: z.string().nullable(),
  }).strict();
  const publicBranch = z.object({
    organization_id: z.string().uuid(),
    organization_name: z.string(),
    organization_name_ar: z.string().nullable().optional(),
    branch_id: z.string().uuid(),
    branch_name: z.string(),
    branch_name_ar: z.string().nullable().optional(),
  }).strict();
  const publicTrainingOrganization = z.object({
    id: z.string().uuid(),
    name: z.string(),
    name_ar: z.string().nullable().optional(),
  }).strict();
  const credential = pinCredentialSchema.extend({
    organization_id: z.string().uuid(),
    organization_name: z.string(),
    organization_name_ar: z.string().nullable().optional(),
    branch_id: z.string().uuid(),
    branch_name: z.string(),
    branch_name_ar: z.string().nullable().optional(),
    credential_version: z.string().uuid(),
  }).strict();
  const employee = z.object({
    employee_id: z.string().uuid(),
    display_name: z.string(),
    employee_code: z.string().nullable(),
  }).strict();
  const session = z.object({
    organization_id: z.string().uuid(),
    organization_name: z.string(),
    organization_name_ar: z.string().nullable().optional(),
    branch_id: z.string().uuid(),
    branch_name: z.string(),
    branch_name_ar: z.string().nullable().optional(),
  }).strict();
  return {
    async listForInternalAdmin(actorUserId, organizationId) {
      return z.array(status).max(500).parse(await rpc("list_internal_admin_branch_training_access", {
        actor_user_id: actorUserId,
        target_organization_id: organizationId,
      }));
    },
    async storeForInternalAdmin(input) {
      const rows = z.array(status).length(1).parse(await rpc("store_internal_admin_branch_training_access", {
        actor_user_id: input.actorUserId,
        target_organization_id: input.organizationId,
        target_branch_id: input.branchId,
        new_enabled: input.enabled,
        new_pin_hash: input.credential?.pin_hash ?? null,
        new_salt: input.credential?.salt ?? null,
        new_kdf_version: input.credential?.kdf_version ?? null,
        new_cost: input.credential?.cost ?? null,
        new_block_size: input.credential?.block_size ?? null,
        new_parallelization: input.credential?.parallelization ?? null,
      }));
      return rows[0];
    },
    async listPublicBranches(organizationSlug) {
      const rows = z.array(publicBranch).max(500).parse(await rpc("list_public_training_branches", {
        organization_slug: organizationSlug,
      }));
      const first = rows[0];
      if (!first) {
        const result = await admin
          .from("organizations")
          .select("id,name,name_ar")
          .eq("slug", organizationSlug)
          .eq("active", true)
          .maybeSingle();
        if (result.error) throw new AdminOperationError();
        if (!result.data) return null;
        return {
          organization: publicTrainingOrganization.parse(result.data),
          branches: [],
        };
      }
      return {
        organization: {
          id: first.organization_id,
          name: first.organization_name,
          name_ar: first.organization_name_ar ?? null,
        },
        branches: rows.map((row) => ({
          id: row.branch_id,
          name: row.branch_name,
          name_ar: row.branch_name_ar ?? null,
        })),
      };
    },
    async getCredential(input) {
      const rows = z.array(credential).max(1).parse(await rpc("get_training_branch_access_credential", {
        organization_slug: input.organizationSlug,
        target_branch_id: input.branchId,
      }));
      return rows[0] ?? null;
    },
    async validateSession(input) {
      const rows = z.array(session).max(1).parse(await rpc("validate_training_branch_session", {
        target_organization_id: input.organizationId,
        target_branch_id: input.branchId,
        target_credential_version: input.credentialVersion,
      }));
      return rows[0] ?? null;
    },
    async listEmployees(input) {
      return z.array(employee).max(500).parse(await rpc("list_training_branch_employees", {
        target_organization_id: input.organizationId,
        target_branch_id: input.branchId,
      }));
    },
    async validateEmployee(input) {
      const rows = z.array(employee).max(1).parse(await rpc("validate_training_branch_employee", {
        target_organization_id: input.organizationId,
        target_branch_id: input.branchId,
        target_employee_id: input.employeeId,
      }));
      return rows[0] ?? null;
    },
    async selectEmployeeByCode(input) {
      const normalizedCode = input.employeeCode.trim().toLowerCase();
      const employees = z.array(employee).max(500).parse(await rpc("list_training_branch_employees", {
        target_organization_id: input.organizationId,
        target_branch_id: input.branchId,
      }));
      const matches = employees.filter((candidate) =>
        typeof candidate.employee_code === "string" && candidate.employee_code.trim().toLowerCase() === normalizedCode,
      );
      if (matches.length > 1) throw new AdminConflictError();
      return matches[0] ?? null;
    },
  };
}

export function createBranchManagementAdmin(url: string, secretKey: string): BranchManagementAdmin {
  const admin = createClient(url, secretKey, { auth: nonPersistentAuth });
  async function rpc(name: string, input: Record<string, unknown>) {
    const result = await admin.rpc(name, input);
    if (result.error || !Array.isArray(result.data)) throw new AdminOperationError();
    return result.data;
  }
  return {
    async listBranches(actorUserId) {
      return z.array(z.object({
        id: z.string().uuid(), organization_id: z.string().uuid(), name: z.string(),
        code: z.string(), staff_count: z.number().int().nonnegative(),
      })).max(200).parse(await rpc("list_supervised_branches", { actor_user_id: actorUserId }));
    },
    async listStaff(actorUserId, branchId) {
      return z.array(z.object({
        id: z.string().uuid(), full_name: z.string().nullable(),
        role: z.enum(["staff", "branch_manager"]), disabled: z.boolean(),
        must_change_password: z.boolean(),
      })).max(500).parse(await rpc("list_supervised_branch_staff", {
        actor_user_id: actorUserId, target_branch_id: branchId,
      }));
    },
    async getPinMetadata(actorUserId, branchId) {
      const rows = z.array(pinMetadataSchema).length(1).parse(await rpc("get_daily_audit_pin_metadata", {
        actor_user_id: actorUserId, target_branch_id: branchId,
      }));
      return rows[0];
    },
    async storePin(input) {
      const rows = z.array(pinMetadataSchema).length(1).parse(await rpc("store_daily_audit_pin", {
        actor_user_id: input.actorUserId, target_branch_id: input.branchId,
        new_pin_hash: input.credential.pin_hash, new_salt: input.credential.salt,
        new_kdf_version: input.credential.kdf_version, new_cost: input.credential.cost,
        new_block_size: input.credential.block_size,
        new_parallelization: input.credential.parallelization,
      }));
      return rows[0];
    },
    async getPinCredential(actorUserId, branchId) {
      const rows = z.array(pinCredentialSchema).max(1).parse(await rpc("get_daily_audit_pin_credential", {
        actor_user_id: actorUserId, target_branch_id: branchId,
      }));
      return rows[0] ?? null;
    },
  };
}

function scrypt(pin: string, salt: Buffer, length: number, options: { N: number; r: number; p: number; maxmem: number }) {
  return new Promise<Buffer>((resolve, reject) => {
    scryptCallback(pin, salt, length, options, (error, derivedKey) => {
      if (error) reject(error);
      else resolve(derivedKey);
    });
  });
}
function fromBytea(value: string) { return Buffer.from(value.slice(2), "hex"); }
export function createPinCrypto(signingSecret: string): PinCrypto {
  const grantSchema = z.object({
    aud: z.literal("daily-audit-verification"),
    sub: z.string().uuid(),
    bid: z.string().uuid(),
    iat: z.number().int().nonnegative(),
    exp: z.number().int().positive(),
    ver: z.string().uuid(),
  }).strict();
  const managerGrantSchema = grantSchema.extend({
    oid: z.string().uuid(), mid: z.string().uuid(),
  }).strict();
  const manualDailyAuditGrantSchema = z.object({
    aud: z.literal("daily-audit-verification"), ver: z.literal("v2"), sub: z.string().uuid(),
    oid: z.string().uuid(), bid: z.string().uuid(), kind: z.literal("manual_access_user"),
    uid: z.string().uuid(), name: z.string().min(1).max(120), iat: z.number().int().nonnegative(), exp: z.number().int().positive(),
    cv: z.string().uuid(),
  }).strict();
  const organizationManagerDailyAuditGrantSchema = z.object({
    aud: z.literal("daily-audit-verification"), ver: z.literal("v2"), sub: z.string().uuid(),
    oid: z.string().uuid(), bid: z.string().uuid(), kind: z.literal("organization_manager_pin"),
    uid: z.string().uuid(), name: z.string().min(1).max(120), iat: z.number().int().nonnegative(), exp: z.number().int().positive(),
    cv: z.string().uuid(),
  }).strict();
  const maintenanceGrantSchema = z.object({
    aud: z.literal("maintenance-access"),
    oid: z.string().uuid(),
    uid: z.string().uuid(),
    iat: z.number().int().nonnegative(),
    exp: z.number().int().positive(),
    ver: z.string().uuid(),
  }).strict();
  const trainingGrantSchema = z.object({
    aud: z.literal("branch-training-access"),
    oid: z.string().uuid(),
    bid: z.string().uuid(),
    iat: z.number().int().nonnegative(),
    exp: z.number().int().positive(),
    ver: z.string().uuid(),
    eid: z.string().uuid().optional(),
  }).strict();
  function sign(payload: object) {
    const encoded = Buffer.from(JSON.stringify(payload)).toString("base64url");
    const signature = createHmac("sha256", signingSecret).update(encoded).digest("base64url");
    return `${encoded}.${signature}`;
  }
  function parseSigned(grant: string) {
    const parts = grant.split(".");
    if (parts.length !== 2) return null;
    const [encoded, signature] = parts;
    const expected = createHmac("sha256", signingSecret).update(encoded).digest();
    const actual = Buffer.from(signature, "base64url");
    if (expected.length !== actual.length || !timingSafeEqual(expected, actual)) return null;
    return JSON.parse(Buffer.from(encoded, "base64url").toString("utf8"));
  }
  return {
    async hash(pin) {
      const salt = randomBytes(16);
      const hash = await scrypt(pin, salt, 32, { N: 16384, r: 8, p: 1, maxmem: 32 * 1024 * 1024 });
      return { pin_hash: `\\x${hash.toString("hex")}`, salt: `\\x${salt.toString("hex")}`, kdf_version: 1, cost: 16384, block_size: 8, parallelization: 1 };
    },
    async verify(pin, credential) {
      try {
        const expected = fromBytea(credential.pin_hash);
        const actual = await scrypt(pin, fromBytea(credential.salt), expected.length, {
          N: credential.cost, r: credential.block_size, p: credential.parallelization,
          maxmem: 32 * 1024 * 1024,
        });
        return expected.length === actual.length && timingSafeEqual(expected, actual);
      } catch { return false; }
    },
    fingerprint(pin) {
      return `\\x${createHmac("sha256", signingSecret).update("daily-audit-pin-fingerprint:v1\0").update(pin).digest("hex")}`;
    },
    issueManagerGrant(userId, branchId, organizationId, managerUserId, credentialVersion, now = Date.now()) {
      return sign({ aud: "daily-audit-verification", sub: userId, bid: branchId, oid: organizationId,
        mid: managerUserId, iat: now, exp: now + 5 * 60_000, ver: credentialVersion });
    },
    verifyManagerGrant(grant, userId, branchId, organizationId, managerUserId, credentialVersion, now = Date.now()) {
      try {
        const parsed = managerGrantSchema.safeParse(parseSigned(grant));
        if (!parsed.success) return false;
        const value = parsed.data;
        return value.sub===userId && value.bid===branchId && value.oid===organizationId &&
          value.mid===managerUserId && value.ver===credentialVersion && value.iat<=now && value.exp>now &&
          value.exp-value.iat>0 && value.exp-value.iat<=5*60_000;
      } catch { return false; }
    },
    issueMaintenanceGrant(organizationId, accessUserId, credentialVersion, now = Date.now()) {
      return sign({
        aud: "maintenance-access",
        oid: organizationId,
        uid: accessUserId,
        iat: now,
        exp: now + 8 * 60 * 60_000,
        ver: credentialVersion,
      });
    },
    verifyMaintenanceGrant(grant, now = Date.now()) {
      try {
        const parsed = maintenanceGrantSchema.safeParse(parseSigned(grant));
        if (!parsed.success) return null;
        const value = parsed.data;
        if (value.iat > now || value.exp <= now || value.exp - value.iat <= 0 || value.exp - value.iat > 8 * 60 * 60_000) {
          return null;
        }
        return { organizationId: value.oid, accessUserId: value.uid, credentialVersion: value.ver };
      } catch { return null; }
    },
    issueTrainingGrant(organizationId, branchId, credentialVersion, now = Date.now(), employeeId = null, expiresAt) {
      return sign({
        aud: "branch-training-access",
        oid: organizationId,
        bid: branchId,
        iat: now,
        exp: expiresAt ?? now + 12 * 60 * 60_000,
        ver: credentialVersion,
        ...(employeeId ? { eid: employeeId } : {}),
      });
    },
    verifyTrainingGrant(grant, now = Date.now()) {
      try {
        const parsed = trainingGrantSchema.safeParse(parseSigned(grant));
        if (!parsed.success) return null;
        const value = parsed.data;
        if (value.iat > now || value.exp <= now || value.exp - value.iat <= 0 || value.exp - value.iat > 12 * 60 * 60_000) {
          return null;
        }
        return {
          organizationId: value.oid,
          branchId: value.bid,
          credentialVersion: value.ver,
          employeeId: value.eid ?? null,
          issuedAt: value.iat,
          expiresAt: value.exp,
        };
      } catch { return null; }
    },
    issueGrant(userId, branchId, credentialVersion, now = Date.now()) {
      const payload = JSON.stringify({
        aud: "daily-audit-verification",
        sub: userId,
        bid: branchId,
        iat: now,
        exp: now + 5 * 60_000,
        ver: credentialVersion,
      });
      const encoded = Buffer.from(payload).toString("base64url");
      const signature = createHmac("sha256", signingSecret).update(encoded).digest("base64url");
      return `${encoded}.${signature}`;
    },
    issueManualDailyAuditGrant(input) {
      return sign({aud:"daily-audit-verification",ver:"v2",sub:input.actorUserId,oid:input.organizationId,bid:input.originalBranchId,kind:"manual_access_user",uid:input.auditorId,name:input.auditorDisplayName,iat:input.now??Date.now(),exp:(input.now??Date.now())+5*60_000,cv:input.credentialVersion});
    },
    verifyManualDailyAuditGrant(grant, actorUserId, now = Date.now()) {
      try { const parsed=manualDailyAuditGrantSchema.safeParse(parseSigned(grant)); if(!parsed.success)return null; const value=parsed.data; if(value.sub!==actorUserId||value.iat>now||value.exp<=now||value.exp-value.iat<=0||value.exp-value.iat>5*60_000)return null; return {organizationId:value.oid,originalBranchId:value.bid,auditorId:value.uid,auditorDisplayName:value.name,credentialVersion:value.cv,issuedAt:value.iat,expiresAt:value.exp}; } catch { return null; }
    },
    issueOrganizationManagerDailyAuditGrant(input) {
      return sign({aud:"daily-audit-verification",ver:"v2",sub:input.actorUserId,oid:input.organizationId,bid:input.originalBranchId,kind:"organization_manager_pin",uid:input.auditorId,name:input.auditorDisplayName,iat:input.now??Date.now(),exp:(input.now??Date.now())+5*60_000,cv:input.credentialVersion});
    },
    verifyOrganizationManagerDailyAuditGrant(grant, actorUserId, now = Date.now()) {
      try { const parsed=organizationManagerDailyAuditGrantSchema.safeParse(parseSigned(grant)); if(!parsed.success)return null; const value=parsed.data; if(value.sub!==actorUserId||value.iat>now||value.exp<=now||value.exp-value.iat<=0||value.exp-value.iat>5*60_000)return null; return {organizationId:value.oid,originalBranchId:value.bid,auditorId:value.uid,auditorDisplayName:value.name,credentialVersion:value.cv,issuedAt:value.iat,expiresAt:value.exp}; } catch { return null; }
    },
    verifyGrant(grant, userId, branchId, credentialVersion, now = Date.now()) {
      try {
        const parts = grant.split(".");
        if (parts.length !== 2) return false;
        const [encoded, signature] = parts;
        const expected = createHmac("sha256", signingSecret).update(encoded).digest();
        const actual = Buffer.from(signature, "base64url");
        if (expected.length !== actual.length || !timingSafeEqual(expected, actual)) return false;
        const parsed = grantSchema.safeParse(JSON.parse(Buffer.from(encoded, "base64url").toString("utf8")));
        if (!parsed.success) return false;
        const value = parsed.data;
        return value.sub === userId && value.bid === branchId && value.ver === credentialVersion &&
          value.iat <= now && value.exp > now && value.exp - value.iat > 0 &&
          value.exp - value.iat <= 5 * 60_000;
      } catch { return false; }
    },
  };
}

const nonPersistentAuth = {
  autoRefreshToken: false,
  detectSessionInUrl: false,
  persistSession: false,
} as const;

export function createPasswordChangeService(
  url: string,
  publishableKey: string,
  secretKey: string,
): PasswordChangeService {
  const admin = createClient(url, secretKey, { auth: nonPersistentAuth });

  return {
    async verifyCurrent(email, password) {
      // A fresh client prevents the verification session from being retained or
      // shared with another request.
      const verifier = createClient(url, publishableKey, {
        auth: nonPersistentAuth,
      });
      const { error } = await verifier.auth.signInWithPassword({ email, password });
      return !error;
    },
    async updatePassword(userId, password) {
      const { error } = await admin.auth.admin.updateUserById(userId, { password });
      if (error) throw new AdminOperationError();
    },
    async finalize(userId) {
      const { error } = await admin.rpc("finalize_password_change", {
        p_user_id: userId,
      });
      if (error) throw new AdminOperationError();
    },
  };
}

export function createProvisioningAdmin(url: string, secretKey: string): ProvisioningAdmin {
  const client = createClient(url, secretKey, {
    auth: nonPersistentAuth,
  });

  return {
    async createUser(input) {
      const { data, error } = await client.auth.admin.createUser({
        email: input.email,
        password: input.password,
        email_confirm: true,
      });
      if (error) {
        if (error.status === 422 || error.status === 409) throw new AdminConflictError();
        throw new ProvisioningStageError("auth_create", "operation_failed", error.status ?? null);
      }
      if (!data.user?.id) throw new ProvisioningStageError("auth_create", "invalid_response");
      return { id: data.user.id };
    },
    async deleteUser(userId) {
      const { error } = await client.auth.admin.deleteUser(userId);
      if (error) throw new ProvisioningStageError("auth_compensation", "operation_failed", error.status ?? null);
    },
    async finalize(input) {
      const { error } = await client.rpc("finalize_provisioned_supervisor", {
        p_actor_user_id: input.actorUserId,
        p_organization_id: input.organizationId,
        p_new_user_id: input.newUserId,
        p_full_name: input.fullName,
        p_full_name_ar: input.fullNameAr ?? null,
        p_branch_ids: input.branchIds,
        p_team_assignments: (input.supervisorTeamAssignments ?? []).map((assignment) => ({
          operational_team_id: assignment.operationalTeamId,
          assignment_role: assignment.assignmentRole,
        })),
        p_person_code: input.personCode ?? null,
        p_phone_number: input.phoneNumber ?? null,
        p_country_code: input.countryCode ?? null,
        p_iqama_number: input.iqamaNumber ?? null,
        p_iqama_expiry_date: input.iqamaExpiryDate ?? null,
      });
      if (error) {
        if (error.code === "42501") throw new AdminAccessError();
        if (error.code === "23505" && /profiles_person_code/i.test(error.message)) throw new AdminDuplicatePersonCodeError();
        if (error.code === "23505" || error.code === "23514" || error.code === "22023") throw new AdminConflictError();
        throw new ProvisioningStageError("database_finalize", "rpc_failed", null, error.code ?? null);
      }
    },
    async finalizeMaintenance(input) {
      const { error } = await client.rpc("finalize_provisioned_maintenance_user", {
        p_actor_user_id: input.actorUserId,
        p_organization_id: input.organizationId,
        p_new_user_id: input.newUserId,
        p_full_name: input.fullName,
        p_full_name_ar: input.fullNameAr ?? null,
      });
      if (error) throw new ProvisioningStageError("database_finalize", "rpc_failed");
    },
    async finalizeOrganizationManager(input) {
      const { error } = await client.rpc("finalize_provisioned_organization_manager", {
        p_actor_user_id: input.actorUserId,
        p_organization_id: input.organizationId,
        p_new_user_id: input.newUserId,
        p_full_name: input.fullName,
        p_full_name_ar: input.fullNameAr ?? null,
      });
      if (error) throw new ProvisioningStageError("database_finalize", "rpc_failed");
    },
    async finalizePurchasing(input) {
      const { error } = await client.rpc("finalize_provisioned_purchasing_user", {
        p_actor_user_id: input.actorUserId,
        p_organization_id: input.organizationId,
        p_new_user_id: input.newUserId,
        p_full_name: input.fullName,
        p_full_name_ar: input.fullNameAr ?? null,
      });
      if (error) {
        if (error.code === "42501") throw new AdminAccessError();
        if (error.code === "23505" || error.code === "23514" || error.code === "22023") throw new AdminConflictError();
        throw new ProvisioningStageError("database_finalize", "rpc_failed", null, error.code ?? null);
      }
    },
    async finalizeTrainingAccount(input) {
      const { error } = await client.rpc("finalize_provisioned_training_account", {
        p_actor_user_id: input.actorUserId,
        p_organization_id: input.organizationId,
        p_new_user_id: input.newUserId,
        p_account_name: input.accountName,
        p_branch_ids: input.branchIds,
        p_active: input.active,
      });
      if (error) {
        if (error.code === "42501") throw new AdminAccessError();
        if (error.code === "23505" || error.code === "23514" || error.code === "22023") throw new AdminConflictError();
        throw new ProvisioningStageError("database_finalize", "rpc_failed", null, error.code ?? null);
      }
    },
  };
}
