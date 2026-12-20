import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { z } from "zod";

const share = z.number().min(0).max(1);
const isoDate = z.iso.date();
const ageRange = z.object({ min: z.number().int().min(0), max: z.number().int().min(0) });
const weekday = z.enum([
  "sunday",
  "monday",
  "tuesday",
  "wednesday",
  "thursday",
  "friday",
  "saturday",
]);
const hhmm = z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/);

/** `examples/<business>/seed/cohort.config.json`. Unknown keys are ignored. */
export const cohortConfigSchema = z.object({
  fictional: z.literal(true),
  data_class: z.literal("synthetic"),
  seed: z.union([z.number().int(), z.string().min(1)]),
  reference_date: isoDate,
  timezone: z.literal("Asia/Jakarta"),
  cohort: z.object({
    total_students: z.number().int().positive(),
    active_batches_per_course: z.record(z.string(), z.number().int().positive()),
    course_enrollment_weights: z.record(z.string(), z.number().nonnegative()),
    synthetic_contact_rules: z.object({
      email_domain: z.string().regex(/^(?:[a-z0-9-]+\.)+example$|^example\.com$/),
      phone_prefix: z.literal("+620000"),
      telegram_username_prefix: z.literal("synth_learner_"),
    }),
  }),
  demographics: z.object({
    adult_age_range: ageRange.refine(({ min, max }) => min >= 18 && max >= min),
    minor_age_range: ageRange.refine(({ min, max }) => max < 18 && max >= min),
    minor_share: share,
    guardians: z.object({
      required_for_minors: z.literal(true),
      guardian_contact_verified_ratio: share,
      guardian_consent_granted_ratio: share,
      guardian_relationships: z.array(z.string().min(1)).min(1),
    }),
  }),
  channels: z.object({
    primary_channel_weights: z.object({
      web_chat: share,
      telegram: share,
      whatsapp_test: share,
    }),
    verified_contact_ratio: share,
  }),
  attendance: z.object({
    patterns: z.object({
      consistent_attender: z.object({ share, attendance_probability_per_session: share }),
      occasional_absence: z.object({ share, attendance_probability_per_session: share }),
      two_plus_missed_sessions: z.object({
        share,
        min_consecutive_or_recent_misses: z.number().int().min(2),
        attendance_probability_per_session: share,
      }),
      approved_pause_or_reschedule: z.object({ share, attendance_probability_per_session: share }),
    }),
    approved_pause_ratio: share,
    rescheduled_session_ratio: share,
  }),
  consents: z.object({
    support_service_ratio: share,
    sales_followup_ratio: share,
    retention_checkin_ratio: share,
    opted_out_suppression_ratio: share,
  }),
  retention_experiment: z.object({
    min_missed_sessions: z.number().int().min(2),
    max_weekly_candidates: z.number().int().positive().default(20),
    holdout_ratio: share,
    outcome_window_days: z.number().int().positive(),
    simulated_return_rates: z.object({ treatment: share, holdout: share }),
  }),
  /** Synthetic sales leads (`sis.leads`). Optional: a cohort without it seeds no leads. */
  sales_leads: z
    .object({
      total_leads: z.number().int().min(0).max(9_999),
      followup_window_hours: z.number().int().positive(),
      booked_without_followup_ratio: share,
      lead_consent_ratio: share,
      lead_opted_out_ratio: share,
    })
    .optional(),
});

export const courseSchema = z.object({
  id: z.string().regex(/^crs-[a-z]+-\d+$/),
  code: z.string().min(1),
  title: z.string().min(1),
  title_en: z.string().min(1),
  level: z.string().min(1),
  price_idr: z.number().int().nonnegative(),
  session_count: z.number().int().positive(),
  sessions_per_week: z.number().int().positive(),
  max_students_per_batch: z.number().int().positive(),
  min_age: z.number().int().min(0),
  max_age: z.number().int().min(0).nullable(),
  requires_guardian_under_age: z.literal(18),
  active: z.boolean(),
});

export const coursesFileSchema = z.object({
  fictional: z.literal(true),
  courses: z.array(courseSchema).min(1),
});

export const sessionTemplateSchema = z.object({
  id: z.string().min(1),
  course_id: z.string().min(1),
  days_of_week: z.array(weekday).min(1),
  start_time_wib: hhmm,
  duration_minutes: z.number().int().positive(),
  session_count: z.number().int().positive(),
  instructor_name: z.string().min(1),
  /** Video platform; older seed files without it leave `sis.sessions.platform` null. */
  platform: z.enum(["zoom", "google_meet"]).optional(),
});

export const sessionTemplatesFileSchema = z.object({
  fictional: z.literal(true),
  templates: z.array(sessionTemplateSchema).min(1),
});

export type CohortConfig = z.infer<typeof cohortConfigSchema>;
export type CourseSpec = z.infer<typeof courseSchema>;
export type SessionTemplate = z.infer<typeof sessionTemplateSchema>;
export type Weekday = z.infer<typeof weekday>;

/** Everything the generator reads. Plain JSON, so fixtures can provide it without files. */
export interface SeedInput {
  config: CohortConfig;
  courses: CourseSpec[];
  templates: SessionTemplate[];
}

export class SeedInputError extends Error {
  override name = "SeedInputError";
}

/** Validates raw JSON (from files or a fixture) and checks cross-file references. */
export function parseSeedInput(raw: {
  config: unknown;
  courses: unknown;
  templates: unknown;
}): SeedInput {
  const config = cohortConfigSchema.parse(raw.config);
  const { courses } = coursesFileSchema.parse(raw.courses);
  const { templates } = sessionTemplatesFileSchema.parse(raw.templates);

  const courseIds = new Set(courses.map((course) => course.id));
  for (const id of [
    ...Object.keys(config.cohort.active_batches_per_course),
    ...Object.keys(config.cohort.course_enrollment_weights),
  ]) {
    if (!courseIds.has(id))
      throw new SeedInputError(`cohort config references unknown course ${id}`);
  }
  for (const course of courses) {
    if (!config.cohort.active_batches_per_course[course.id]) {
      throw new SeedInputError(`course ${course.id} has no active_batches_per_course entry`);
    }
    if (!templates.some((template) => template.course_id === course.id)) {
      throw new SeedInputError(`course ${course.id} has no session template`);
    }
  }
  if (!Object.values(config.cohort.course_enrollment_weights).some((w) => w > 0))
    throw new SeedInputError("empty course weights");
  return { config, courses, templates };
}

/** Reads `cohort.config.json`, `courses.json` and `session-templates.json` from a seed directory. */
export async function loadSeedInput(dir: string): Promise<SeedInput> {
  const read = async (name: string): Promise<unknown> =>
    JSON.parse(await readFile(join(dir, name), "utf8"));
  const [config, courses, templates] = await Promise.all([
    read("cohort.config.json"),
    read("courses.json"),
    read("session-templates.json"),
  ]);
  return parseSeedInput({ config, courses, templates });
}
