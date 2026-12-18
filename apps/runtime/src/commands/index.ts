/** Re-exported so command-line scripts outside the workspace packages can load config. */
export { ConfigError, loadConfig } from "@keel/config";
export {
  createIngestEmbedder,
  type LlmEmbedderLike,
  type RunIngestOptions,
  runIngest,
  toKnowledgeEmbedder,
} from "./ingest.js";
export { addDays, ageOn } from "./seed/calendar.js";
export {
  type CohortConfig,
  type CourseSpec,
  loadSeedInput,
  parseSeedInput,
  type SeedInput,
  SeedInputError,
  type SessionTemplate,
} from "./seed/config.js";
export {
  isSyntheticPhone,
  PHONE_ROLE,
  SYNTHETIC_PHONE_PREFIX,
  syntheticPhone,
  syntheticTelegramChatId,
} from "./seed/contacts.js";
export {
  type AttendancePattern,
  type CohortSummary,
  type ExperimentArm,
  experimentArm,
  type GeneratedCohort,
  type GenerateOptions,
  generateCohort,
  missedStreak,
  SEED_SOURCE,
  type SeedRows,
  STUDENT_REF_PREFIX,
  type StudentProfile,
} from "./seed/generate.js";
export { allocate, createRng, type Rng, seedUuid, stableUnit } from "./seed/prng.js";
export { type TableWriteCount, type WriteReport, writeCohort } from "./seed/write.js";
export { type RunSeedOptions, runSeed, type SeedReport } from "./seed.js";
export {
  DEFAULT_TRAFFIC_MIX,
  TRAFFIC_CATEGORIES,
  TRAFFIC_CORPUS,
  type TrafficCategory,
  type TrafficConversation,
} from "./traffic/corpus.js";
export {
  assertLoopback,
  type PlannedMessage,
  planTraffic,
  runTraffic,
  type TrafficPlanOptions,
  type TrafficReport,
  type TrafficRunOptions,
  TrafficTargetError,
} from "./traffic/traffic.js";
