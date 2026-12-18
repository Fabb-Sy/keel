/**
 * A small synthetic Demo Academy cohort in the same JSON shape as
 * `examples/demo-academy/seed/{cohort.config,courses,session-templates}.json`, for fast tests of
 * the seed generator and of anything that reads the `sis` schema. 40 students over two courses,
 * one of them youth-only, so minors and guardians are always present.
 */
export const SMALL_COHORT_CONFIG = {
  schema_version: 1,
  fictional: true,
  data_class: "synthetic",
  seed: 4242,
  reference_date: "2026-12-17",
  timezone: "Asia/Jakarta",
  cohort: {
    total_students: 40,
    active_batches_per_course: { "crs-eng-101": 3, "crs-yth-101": 2 },
    course_enrollment_weights: { "crs-eng-101": 0.7, "crs-yth-101": 0.3 },
    synthetic_contact_rules: {
      email_domain: "synthetic.demo-academy.example",
      phone_prefix: "+620000",
      telegram_username_prefix: "synth_learner_",
    },
  },
  demographics: {
    adult_age_range: { min: 18, max: 45 },
    minor_age_range: { min: 13, max: 17 },
    minor_share: 0.4,
    guardians: {
      required_for_minors: true,
      guardian_contact_verified_ratio: 0.9,
      guardian_consent_granted_ratio: 0.9,
      guardian_relationships: ["parent", "legal_guardian"],
    },
  },
  channels: {
    primary_channel_weights: { web_chat: 0.4, telegram: 0.4, whatsapp_test: 0.2 },
    verified_contact_ratio: 0.9,
  },
  attendance: {
    patterns: {
      consistent_attender: { share: 0.5, attendance_probability_per_session: 0.92 },
      occasional_absence: { share: 0.2, attendance_probability_per_session: 0.75 },
      two_plus_missed_sessions: {
        share: 0.2,
        min_consecutive_or_recent_misses: 2,
        attendance_probability_per_session: 0.35,
      },
      approved_pause_or_reschedule: { share: 0.1, attendance_probability_per_session: 0.65 },
    },
    share_with_two_plus_missed_sessions: 0.2,
    approved_pause_ratio: 0.05,
    rescheduled_session_ratio: 0.1,
  },
  consents: {
    support_service_ratio: 0.95,
    sales_followup_ratio: 0.8,
    retention_checkin_ratio: 0.85,
    opted_out_suppression_ratio: 0.05,
  },
  retention_experiment: {
    min_missed_sessions: 2,
    exclude_approved_pauses: true,
    exclude_rescheduled_sessions: true,
    require_verified_adult_or_guardian_consent: true,
    frequency_cap_days: 14,
    max_weekly_candidates: 20,
    quiet_hours_wib: { start: "20:00", end: "08:00" },
    holdout_ratio: 0.2,
    outcome_window_days: 30,
    simulated_return_rates: { treatment: 0.38, holdout: 0.22 },
  },
} as const;

export const SMALL_COHORT_COURSES = {
  schema_version: 1,
  business: "Demo Academy",
  fictional: true,
  courses: [
    {
      id: "crs-eng-101",
      code: "CRS-ENG-101",
      title: "English Conversation Praktis",
      title_en: "Practical English Conversation",
      level: "beginner-intermediate",
      price_idr: 1200000,
      session_count: 12,
      sessions_per_week: 2,
      max_students_per_batch: 10,
      min_age: 13,
      max_age: null,
      requires_guardian_under_age: 18,
      active: true,
    },
    {
      id: "crs-yth-101",
      code: "CRS-YTH-101",
      title: "Desain Kreatif untuk Remaja",
      title_en: "Creative Design for Teens",
      level: "beginner",
      price_idr: 600000,
      session_count: 8,
      sessions_per_week: 2,
      max_students_per_batch: 12,
      min_age: 13,
      max_age: 17,
      requires_guardian_under_age: 18,
      active: true,
    },
  ],
} as const;

export const SMALL_COHORT_TEMPLATES = {
  schema_version: 1,
  fictional: true,
  templates: [
    {
      id: "tpl-eng-weekday-a",
      course_id: "crs-eng-101",
      days_of_week: ["monday", "wednesday"],
      start_time_wib: "19:00",
      duration_minutes: 90,
      session_count: 12,
      instructor_name: "Demo Tutor 01",
    },
    {
      id: "tpl-yth-weekend-afternoon",
      course_id: "crs-yth-101",
      days_of_week: ["saturday", "sunday"],
      start_time_wib: "13:00",
      duration_minutes: 90,
      session_count: 8,
      instructor_name: "Demo Tutor 02",
    },
  ],
} as const;

/** The three files together, ready for the runtime's `parseSeedInput`. */
export const SMALL_COHORT_SEED = {
  config: SMALL_COHORT_CONFIG,
  courses: SMALL_COHORT_COURSES,
  templates: SMALL_COHORT_TEMPLATES,
} as const;
