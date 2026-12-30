import { z } from "zod";

const trustProxySetting = z
  .enum(["false", "loopback"])
  .default("false")
  .transform((value) => (value === "loopback" ? "loopback" : false));

const disabledByDefaultFlag = z
  .enum(["true", "false"])
  .default("false")
  .transform((value) => value === "true");

function isStrongEncodedGrantSecret(value: string) {
  if (!/^[A-Za-z0-9+/]+={0,2}$/.test(value) || value.length % 4 !== 0) {
    return false;
  }

  const decoded = Buffer.from(value, "base64");
  return (
    decoded.length >= 32 &&
    decoded.toString("base64") === value &&
    new Set(decoded).size >= 16
  );
}

const environmentSchema = z
  .object({
    NODE_ENV: z
      .enum(["development", "test", "production"])
      .default("development"),
    API_HOST: z.string().trim().min(1).default("127.0.0.1"),
    API_PORT: z.coerce.number().int().min(1).max(65_535).default(3001),
    API_TRUST_PROXY: trustProxySetting,
    SUPABASE_URL: z.url(),
    SUPABASE_PUBLISHABLE_KEY: z.string().trim().min(1).max(8_192),
    SUPABASE_SECRET_KEY: z.string().trim().min(1).max(8_192).optional(),
    DAILY_AUDIT_GRANT_SECRET: z.string().min(32).max(4_096),
    VAPID_PUBLIC_KEY: z.string().trim().min(1).max(4_096).optional(),
    VAPID_PRIVATE_KEY: z.string().trim().min(1).max(4_096).optional(),
    VAPID_SUBJECT: z.string().trim().min(1).max(512).optional(),
    ORGANIZATION_MANAGER_PUSH_WORKER_ENABLED: disabledByDefaultFlag,
    ORGANIZATION_MANAGER_NOTIFICATION_PRODUCER_ENABLED: disabledByDefaultFlag,
    SUPERVISOR_MUTATION_RATE_LIMIT_ENABLED: disabledByDefaultFlag,
    BRANCH_DAY_OFF_ENABLED: disabledByDefaultFlag,
    CUSTOM_COLD_STORAGE_SCHEDULE_ENABLED: disabledByDefaultFlag,
    EMPLOYEE_LEFT_COMPANY_DATE_ENABLED: disabledByDefaultFlag,
    MAINTENANCE_PAGINATION_ENABLED: disabledByDefaultFlag,
    SALES_TRACKING_PHOTO_EXPORT_ENABLED: disabledByDefaultFlag,
    CASH_DEPOSIT_ENABLED: disabledByDefaultFlag,
    COLD_STORAGE_PHOTO_EVIDENCE_ENABLED: disabledByDefaultFlag,
    BRANCH_GOOGLE_WORKSPACE_ENABLED: disabledByDefaultFlag,
    GOOGLE_OAUTH_CLIENT_ID: z.string().trim().min(10).max(512).optional(),
    GOOGLE_OAUTH_CLIENT_SECRET: z.string().trim().min(10).max(512).optional(),
    GOOGLE_OAUTH_REDIRECT_URI: z.url().optional(),
    GOOGLE_OAUTH_FRONTEND_ORIGIN: z.url().transform((value) => new URL(value).origin).optional(),
    SUPERVISOR_NOTIFICATION_SCHEDULER_SECRET: z.string().min(32).max(4_096).optional(),
    TRAINING_ORGANIZATION_SLUG: z.string().trim().toLowerCase().min(1).max(120).regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/).optional(),
    TRAINING_LEARNER_AUTH_ENABLED: disabledByDefaultFlag,
    TRAINING_DB_CURRICULUM_ENABLED: disabledByDefaultFlag,
    TRAINING_EMPLOYEE_DRAFT_PREVIEW_ENABLED: disabledByDefaultFlag,
    TRAINING_SUPERVISOR_QUIZ_PREVIEW_ENABLED: disabledByDefaultFlag,
    TRAINING_LEARNER_ALLOWED_ORIGIN: z.url().transform((value) => new URL(value).origin).optional(),
    TRAINING_PUBLICATION_SIGNING_PRIVATE_KEY_BASE64: z.string().min(1).optional(),
    TRAINING_PUBLICATION_AUDIENCE: z.string().regex(/^[a-z0-9][a-z0-9._:/-]{2,127}$/).optional(),
    TRAINING_PUBLICATION_SIGNING_KEY_ID: z.string().regex(/^[A-Za-z0-9._-]{1,64}$/).optional(),
  })
  .superRefine((environment, context) => {
    const protocol = new URL(environment.SUPABASE_URL).protocol;
    if (protocol !== "http:" && protocol !== "https:") {
      context.addIssue({
        code: "custom",
        path: ["SUPABASE_URL"],
        message: "must use HTTP or HTTPS",
      });
    }

    if (
      environment.NODE_ENV === "test"
        ? !environment.DAILY_AUDIT_GRANT_SECRET.startsWith("test-")
        : !isStrongEncodedGrantSecret(environment.DAILY_AUDIT_GRANT_SECRET)
    ) {
      context.addIssue({
        code: "custom",
        path: ["DAILY_AUDIT_GRANT_SECRET"],
        message:
          environment.NODE_ENV === "test"
            ? "must use an explicit non-production test placeholder"
            : "must be canonical base64 encoding of at least 32 high-diversity bytes",
      });
    }

    if ((environment.TRAINING_LEARNER_AUTH_ENABLED || environment.TRAINING_DB_CURRICULUM_ENABLED) && !environment.TRAINING_LEARNER_ALLOWED_ORIGIN) {
      context.addIssue({
        code: "custom",
        path: ["TRAINING_LEARNER_ALLOWED_ORIGIN"],
        message: "is required when secure Training learner authentication is enabled",
      });
    }
    if (environment.ORGANIZATION_MANAGER_PUSH_WORKER_ENABLED
      && (!environment.SUPABASE_SECRET_KEY || !environment.VAPID_PUBLIC_KEY
        || !environment.VAPID_PRIVATE_KEY || !environment.VAPID_SUBJECT)) {
      context.addIssue({
        code: "custom",
        path: ["ORGANIZATION_MANAGER_PUSH_WORKER_ENABLED"],
        message: "requires the service credential and complete VAPID configuration",
      });
    }
    if (environment.ORGANIZATION_MANAGER_NOTIFICATION_PRODUCER_ENABLED && !environment.SUPABASE_SECRET_KEY) {
      context.addIssue({
        code: "custom",
        path: ["ORGANIZATION_MANAGER_NOTIFICATION_PRODUCER_ENABLED"],
        message: "requires the service credential (SUPABASE_SECRET_KEY)",
      });
    }
    const publicationSigningValues=[environment.TRAINING_PUBLICATION_SIGNING_PRIVATE_KEY_BASE64,
      environment.TRAINING_PUBLICATION_AUDIENCE,environment.TRAINING_PUBLICATION_SIGNING_KEY_ID];
    if(publicationSigningValues.some(Boolean)&&!publicationSigningValues.every(Boolean)){
      context.addIssue({code:"custom",path:["TRAINING_PUBLICATION_SIGNING_PRIVATE_KEY_BASE64"],
        message:"publication signing key, audience, and key id must be configured together"});
    }
    if (environment.BRANCH_GOOGLE_WORKSPACE_ENABLED
      && (!environment.SUPABASE_SECRET_KEY || !environment.GOOGLE_OAUTH_CLIENT_ID
        || !environment.GOOGLE_OAUTH_CLIENT_SECRET || !environment.GOOGLE_OAUTH_REDIRECT_URI
        || !environment.GOOGLE_OAUTH_FRONTEND_ORIGIN)) {
      context.addIssue({
        code: "custom",
        path: ["BRANCH_GOOGLE_WORKSPACE_ENABLED"],
        message: "requires SUPABASE_SECRET_KEY, GOOGLE_OAUTH_CLIENT_ID, GOOGLE_OAUTH_CLIENT_SECRET, GOOGLE_OAUTH_REDIRECT_URI, and GOOGLE_OAUTH_FRONTEND_ORIGIN",
      });
    }
  });

export type BackendConfig = {
  nodeEnv: "development" | "test" | "production";
  host: string;
  port: number;
  trustProxy: false | "loopback";
  supabase: {
    url: string;
    publishableKey: string;
    secretKey?: string;
  };
  dailyAuditGrantSecret: string;
  vapid?: {
    publicKey?: string;
    privateKey?: string;
    subject?: string;
  };
  supervisorNotificationSchedulerSecret?: string;
  organizationManagerPushWorkerEnabled?: boolean;
  organizationManagerNotificationProducerEnabled?: boolean;
  supervisorMutationRateLimitEnabled?: boolean;
  branchDayOffEnabled?: boolean;
  customColdStorageScheduleEnabled?: boolean;
  employeeLeftCompanyDateEnabled?: boolean;
  maintenancePaginationEnabled?: boolean;
  salesTrackingPhotoExportEnabled?: boolean;
  cashDepositEnabled?: boolean;
  coldStoragePhotoEvidenceEnabled?: boolean;
  branchGoogleWorkspaceEnabled?: boolean;
  googleOAuth?: {
    clientId?: string;
    clientSecret?: string;
    redirectUri?: string;
    frontendOrigin?: string;
  };
  trainingOrganizationSlug?: string;
  trainingLearnerAuthEnabled?: boolean;
  trainingDbCurriculumEnabled?: boolean;
  trainingEmployeeDraftPreviewEnabled?: boolean;
  trainingSupervisorQuizPreviewEnabled?: boolean;
  trainingLearnerAllowedOrigin?: string;
  trainingPublicationSigningPrivateKey?: string;
  trainingPublicationAudience?: string;
  trainingPublicationSigningKeyId?: string;
};

export class BackendConfigurationError extends Error {
  constructor(issues: readonly { path: PropertyKey[]; message: string }[]) {
    const fields = issues
      .map((issue) => String(issue.path[0] ?? "environment"))
      .filter((field, index, all) => all.indexOf(field) === index)
      .join(", ");

    super(`Invalid backend configuration: ${fields}.`);
    this.name = "BackendConfigurationError";
  }
}

export function loadBackendConfig(
  environment: NodeJS.ProcessEnv = process.env,
): BackendConfig {
  const result = environmentSchema.safeParse(environment);

  if (!result.success) {
    throw new BackendConfigurationError(result.error.issues);
  }

  return {
    nodeEnv: result.data.NODE_ENV,
    host: result.data.API_HOST,
    port: result.data.API_PORT,
    trustProxy: result.data.API_TRUST_PROXY,
    supabase: {
      url: result.data.SUPABASE_URL,
      publishableKey: result.data.SUPABASE_PUBLISHABLE_KEY,
      secretKey: result.data.SUPABASE_SECRET_KEY,
    },
    dailyAuditGrantSecret: result.data.DAILY_AUDIT_GRANT_SECRET,
    vapid: {
      publicKey: result.data.VAPID_PUBLIC_KEY,
      privateKey: result.data.VAPID_PRIVATE_KEY,
      subject: result.data.VAPID_SUBJECT,
    },
    supervisorNotificationSchedulerSecret: result.data.SUPERVISOR_NOTIFICATION_SCHEDULER_SECRET,
    organizationManagerPushWorkerEnabled: result.data.ORGANIZATION_MANAGER_PUSH_WORKER_ENABLED,
    organizationManagerNotificationProducerEnabled: result.data.ORGANIZATION_MANAGER_NOTIFICATION_PRODUCER_ENABLED,
    supervisorMutationRateLimitEnabled: result.data.SUPERVISOR_MUTATION_RATE_LIMIT_ENABLED,
    branchDayOffEnabled: result.data.BRANCH_DAY_OFF_ENABLED,
    customColdStorageScheduleEnabled: result.data.CUSTOM_COLD_STORAGE_SCHEDULE_ENABLED,
    employeeLeftCompanyDateEnabled: result.data.EMPLOYEE_LEFT_COMPANY_DATE_ENABLED,
    maintenancePaginationEnabled: result.data.MAINTENANCE_PAGINATION_ENABLED,
    salesTrackingPhotoExportEnabled: result.data.SALES_TRACKING_PHOTO_EXPORT_ENABLED,
    cashDepositEnabled: result.data.CASH_DEPOSIT_ENABLED,
    coldStoragePhotoEvidenceEnabled: result.data.COLD_STORAGE_PHOTO_EVIDENCE_ENABLED,
    branchGoogleWorkspaceEnabled: result.data.BRANCH_GOOGLE_WORKSPACE_ENABLED,
    googleOAuth: {
      clientId: result.data.GOOGLE_OAUTH_CLIENT_ID,
      clientSecret: result.data.GOOGLE_OAUTH_CLIENT_SECRET,
      redirectUri: result.data.GOOGLE_OAUTH_REDIRECT_URI,
      frontendOrigin: result.data.GOOGLE_OAUTH_FRONTEND_ORIGIN,
    },
    trainingOrganizationSlug: result.data.TRAINING_ORGANIZATION_SLUG,
    trainingLearnerAuthEnabled: result.data.TRAINING_LEARNER_AUTH_ENABLED,
    trainingDbCurriculumEnabled: result.data.TRAINING_DB_CURRICULUM_ENABLED,
    trainingEmployeeDraftPreviewEnabled: result.data.TRAINING_EMPLOYEE_DRAFT_PREVIEW_ENABLED,
    trainingSupervisorQuizPreviewEnabled: result.data.TRAINING_SUPERVISOR_QUIZ_PREVIEW_ENABLED,
    trainingLearnerAllowedOrigin: result.data.TRAINING_LEARNER_ALLOWED_ORIGIN,
    trainingPublicationSigningPrivateKey: result.data.TRAINING_PUBLICATION_SIGNING_PRIVATE_KEY_BASE64
      ? Buffer.from(result.data.TRAINING_PUBLICATION_SIGNING_PRIVATE_KEY_BASE64,"base64").toString("utf8")
      : undefined,
    trainingPublicationAudience: result.data.TRAINING_PUBLICATION_AUDIENCE,
    trainingPublicationSigningKeyId: result.data.TRAINING_PUBLICATION_SIGNING_KEY_ID,
  };
}
