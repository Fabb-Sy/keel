import { retention } from "./retention/index.js";
import { salesFollowUp } from "./sales-follow-up/index.js";
import { support } from "./support/index.js";

/** The Demo Academy agents with default options, keyed for the worker role. */
export const agents = { support, salesFollowUp, retention } as const;

export type AgentRegistry = typeof agents;
export type AgentKey = keyof AgentRegistry;

export {
  createRetentionAgent,
  RETENTION_PROMPT_VERSION,
  type RetentionContext,
  type RetentionDecision,
  type RetentionEligibility,
  type RetentionPorts,
  type RetentionReason,
  retention,
} from "./retention/index.js";
export {
  assignHoldout,
  DEFAULT_RETENTION_POLICY,
  evaluateRetentionEligibility,
  type IneligibleReason,
  type RetentionPolicy,
} from "./retention/policy.js";
export { retentionContextSchema } from "./retention/schema.js";
export {
  createSalesFollowUpAgent,
  SALES_FOLLOW_UP_PROMPT_VERSION,
  type SalesFollowUpContext,
  type SalesFollowUpDecision,
  type SalesFollowUpPorts,
  type SalesFollowUpReason,
  salesFollowUp,
} from "./sales-follow-up/index.js";
export {
  DEFAULT_SALES_POLICY,
  type SalesFollowUpPolicy,
  salesGate,
} from "./sales-follow-up/policy.js";
export { salesFollowUpContextSchema } from "./sales-follow-up/schema.js";
export { extractPrices, unverifiedPrices } from "./shared/prices.js";
export {
  type DailyWindow,
  DEFAULT_QUIET_HOURS,
  isWithinOfficeHours,
  isWithinQuietHours,
  nextAllowedSendTime,
  STAFF_TIMEZONE,
} from "./shared/time.js";
export type {
  AttendanceStatus,
  ContactRecord,
  PastOrPlannedSession,
  PauseRecord,
  RetentionRecord,
  ScheduledSession,
  StudentDirectory,
  StudentLookupError,
} from "./student-directory.js";
export {
  createSupportAgent,
  SUPPORT_PROMPT_VERSION,
  type SupportAgentOptions,
  type SupportContext,
  type SupportDecision,
  type SupportPorts,
  type SupportReason,
  support,
} from "./support/index.js";
export { supportContextSchema } from "./support/schema.js";
export {
  type AgentAction,
  type AgentDecision,
  type AgentName,
  type AgentPorts,
  type AgentRunner,
  type Citation,
  defineAgent,
  type EscalationCode,
  type LlmTrace,
} from "./types.js";
