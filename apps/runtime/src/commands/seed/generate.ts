import type { schema } from "@keel/db";
import { addDays, birthDateFor, classDays, wibInstant } from "./calendar.js";
import type { CourseSpec, SeedInput, SessionTemplate } from "./config.js";
import { SeedInputError } from "./config.js";
import {
  syntheticEmail,
  syntheticLeadChatId,
  syntheticPhone,
  syntheticTelegramChatId,
} from "./contacts.js";
import { allocate, createRng, seedUuid } from "./prng.js";

export type CourseRow = typeof schema.courses.$inferInsert & { id: string };
export type SessionRow = typeof schema.sessions.$inferInsert & { id: string };
export type StudentRow = typeof schema.students.$inferInsert & { id: string; externalRef: string };
export type GuardianRow = typeof schema.guardians.$inferInsert & { id: string };
export type BookingRow = typeof schema.bookings.$inferInsert & { id: string };
export type AttendanceRow = typeof schema.attendance.$inferInsert & { id: string };
export type ConsentRow = typeof schema.consents.$inferInsert & { id: string };
export type SuppressionRow = typeof schema.suppressions.$inferInsert & { id: string };
export type LeadRow = typeof schema.leads.$inferInsert & { id: string; externalRef: string };

export type AttendancePattern =
  | "consistent_attender"
  | "occasional_absence"
  | "two_plus_missed_sessions"
  | "approved_pause_or_reschedule";
export type PrimaryChannel = "web" | "telegram" | "whatsapp";
export type ExperimentArm = "treatment" | "holdout";

/**
 * Facts about each synthetic student that the `sis` tables do not store (yet): the attendance
 * pattern that drove generation, contact verification for adults, and the retention experiment
 * arm. Tests and the seed report use them; agents derive what they need from the tables.
 */
export interface StudentProfile {
  studentId: string;
  externalRef: string;
  courseId: string;
  batchKey: string;
  age: number;
  isMinor: boolean;
  guardianId?: string;
  pattern: AttendancePattern;
  primaryChannel: PrimaryChannel;
  /** Adults: the student's own contact; minors: the guardian's. */
  contactVerified: boolean;
  paused: boolean;
  rescheduled: boolean;
  optedOut: boolean;
  /** Consecutive most recent `absent` held sessions, skipping `excused` ones. */
  recentMissedStreak: number;
  heldSessions: number;
  retentionConsent: boolean;
  /** Stable hash assignment; recompute with `experimentArm`. */
  arm: ExperimentArm;
  retentionEligible: boolean;
  /** Simulated outcome for eligible students, to exercise the holdout report (RND 4.3). */
  simulatedReturnWithinWindow?: boolean;
}

export interface SeedRows {
  courses: CourseRow[];
  sessions: SessionRow[];
  students: StudentRow[];
  guardians: GuardianRow[];
  bookings: BookingRow[];
  attendance: AttendanceRow[];
  consents: ConsentRow[];
  leads: LeadRow[];
  suppressions: SuppressionRow[];
}

export interface CohortSummary {
  students: number;
  minors: number;
  guardians: number;
  pausedStudents: number;
  rescheduledStudents: number;
  twoPlusMissed: number;
  optedOut: number;
  holdout: number;
  retentionEligible: number;
  eligibleTreatment: number;
  weeklyCandidates: number;
  eligibleHoldout: number;
}

export interface GeneratedCohort {
  referenceDate: string;
  rows: SeedRows;
  profiles: StudentProfile[];
  summary: CohortSummary;
}

export interface GenerateOptions {
  /** Overrides `reference_date` (for example today, so a live demo has current batches). */
  referenceDate?: string;
}

/** Marks every seeded `sis.consents` and `app.suppressions` row, for auditing. */
export const SEED_SOURCE = "synthetic_seed";
/** Prefix of `sis.students.external_ref` for seeded students. */
export const STUDENT_REF_PREFIX = "demo-stu-";
/** Prefix of `sis.leads.external_ref` for seeded sales leads. */
export const LEAD_REF_PREFIX = "demo-lead-";

/**
 * Retention experiment arm, assigned by a stable hash of the student id. Any component can
 * recompute it without a stored flag, and the assignment never changes between seed runs.
 */
export function experimentArm(
  seed: string | number,
  studentId: string,
  holdoutRatio: number,
): ExperimentArm {
  // Match assignHoldout in the retention agent. The parity test checks every demo UUID.
  let hash = 0x811c9dc5;
  for (const char of `${seed}:${studentId}`) {
    hash ^= char.codePointAt(0) ?? 0;
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return hash % 10_000 < Math.round(holdoutRatio * 10_000) ? "holdout" : "treatment";
}

interface Batch {
  key: string;
  course: CourseSpec;
  template: SessionTemplate;
  sessions: SessionRow[];
  heldCount: number;
  members: number[];
}

type Mark = "present" | "absent" | "excused";

/**
 * Builds the whole synthetic cohort in memory. Pure: the same input gives byte-identical rows,
 * and every primary key is derived from a stable business key.
 */
export function generateCohort(input: SeedInput, options: GenerateOptions = {}): GeneratedCohort {
  const { config } = input;
  const seed = config.seed;
  const referenceDate = options.referenceDate ?? config.reference_date;
  const asOf = wibInstant(referenceDate, "00:00");
  const audit = { createdAt: asOf, updatedAt: asOf };
  const stream = (name: string) => createRng(`${seed}:${name}`);
  const contactRules = config.cohort.synthetic_contact_rules;
  const total = config.cohort.total_students;

  // Courses and batches -------------------------------------------------------------------
  const courses: CourseRow[] = input.courses.map((spec) => ({
    id: seedUuid(`course:${spec.id}`),
    ...audit,
    code: spec.code,
    title: spec.title,
    description: spec.title_en,
    level: spec.level,
    priceIdr: spec.price_idr,
    sessionCount: spec.session_count,
    active: spec.active,
  }));
  const courseRowId = new Map(input.courses.map((spec, i) => [spec.id, courses[i]?.id as string]));

  const batches: Batch[] = [];
  for (const course of input.courses) {
    const count = config.cohort.active_batches_per_course[course.id] ?? 0;
    const templates = input.templates.filter((template) => template.course_id === course.id);
    for (let i = 0; i < count; i++) {
      const template = templates[i % templates.length] as SessionTemplate;
      const n = template.session_count;
      // Every batch is in progress: between 3 and n-1 sessions already held, staggered.
      const low = Math.min(3, n - 1);
      const high = Math.max(low, n - 1);
      const heldCount = count > 1 ? low + Math.round((i * (high - low)) / (count - 1)) : low;
      const key = `${course.id}-b${i + 1}`;
      const days = classDays(referenceDate, template.days_of_week, heldCount, n - heldCount);
      const sessions = days.map((date, ordinal): SessionRow => {
        const startsAt = wibInstant(date, template.start_time_wib);
        return {
          id: seedUuid(`session:${key}:${ordinal + 1}`),
          courseId: courseRowId.get(course.id) as string,
          startsAt,
          endsAt: new Date(startsAt.getTime() + template.duration_minutes * 60_000),
          ...audit,
          tutorName: `Demo Tutor ${input.templates.indexOf(template) + 1}`,
          capacity: course.max_students_per_batch,
          platform: template.platform ?? null,
          status: ordinal < heldCount ? "held" : "scheduled",
        };
      });
      batches.push({ key, course, template, sessions, heldCount, members: [] });
    }
  }

  // Course and batch placement ------------------------------------------------------------
  const perCourse = allocate(total, config.cohort.course_enrollment_weights);
  const studentCourse: CourseSpec[] = [];
  const studentBatch: Batch[] = [];
  for (const course of input.courses) {
    const courseBatches = batches.filter((batch) => batch.course.id === course.id);
    const wanted = perCourse[course.id] ?? 0;
    const capacity = courseBatches.length * course.max_students_per_batch;
    if (wanted > capacity) {
      throw new SeedInputError(
        `${course.id}: ${wanted} students exceed batch capacity ${capacity}`,
      );
    }
    for (let j = 0; j < wanted; j++) {
      const batch = courseBatches[j % courseBatches.length] as Batch;
      batch.members.push(studentCourse.length);
      studentCourse.push(course);
      studentBatch.push(batch);
    }
  }

  // Ages: youth-only courses are all minors; the rest of the minor share comes from courses that
  // admit under-18s.
  const demo = config.demographics;
  const minorTarget = Math.round(total * demo.minor_share);
  const isMinor = studentCourse.map((course) => course.max_age !== null && course.max_age < 18);
  const forced = isMinor.filter(Boolean).length;
  const ageRng = stream("ages");
  const candidates = ageRng
    .shuffle(studentCourse.map((course, index) => ({ course, index })))
    .filter(
      ({ course, index }) => !isMinor[index] && course.min_age < course.requires_guardian_under_age,
    )
    .map(({ index }) => index);
  for (const index of candidates.slice(0, Math.max(0, minorTarget - forced))) isMinor[index] = true;

  const ages = studentCourse.map((course, index) => {
    if (isMinor[index]) {
      const min = Math.max(demo.minor_age_range.min, course.min_age);
      const max = Math.min(
        demo.minor_age_range.max,
        course.max_age ?? 99,
        course.requires_guardian_under_age - 1,
      );
      return ageRng.int(min, max);
    }
    const min = Math.max(
      demo.adult_age_range.min,
      course.min_age,
      course.requires_guardian_under_age,
    );
    return ageRng.int(min, Math.min(demo.adult_age_range.max, course.max_age ?? 99));
  });

  if (
    ages.some((age, index) => {
      const course = studentCourse[index];
      return (
        !course ||
        age < 18 !== isMinor[index] ||
        age < course.min_age ||
        (course.max_age !== null && age > course.max_age)
      );
    })
  )
    throw new SeedInputError("course age limits conflict with demographics");

  // Attendance patterns, pauses and reschedules (exact counts) ------------------------------
  const patternsCfg = config.attendance.patterns;
  const patternCounts = allocate<AttendancePattern>(total, {
    consistent_attender: patternsCfg.consistent_attender.share,
    occasional_absence: patternsCfg.occasional_absence.share,
    two_plus_missed_sessions: patternsCfg.two_plus_missed_sessions.share,
    approved_pause_or_reschedule: patternsCfg.approved_pause_or_reschedule.share,
  });
  const patternRng = stream("patterns");
  const order = patternRng.shuffle(studentCourse.map((_, index) => index));
  const pattern: AttendancePattern[] = new Array(total);
  let cursor = 0;
  for (const [name, count] of Object.entries(patternCounts) as Array<[AttendancePattern, number]>) {
    for (let k = 0; k < count; k++) pattern[order[cursor++] as number] = name;
  }

  const pausedTarget = Math.round(total * config.attendance.approved_pause_ratio);
  const rescheduledTarget = Math.round(total * config.attendance.rescheduled_session_ratio);
  const pauseFirst = order.filter((index) => pattern[index] === "approved_pause_or_reschedule");
  const pauseFallback = order.filter((index) => pattern[index] === "occasional_absence");
  const paused = new Set([...pauseFirst, ...pauseFallback].slice(0, pausedTarget));
  const rescheduleFirst = pauseFirst.filter((index) => !paused.has(index));
  const rescheduleRest = patternRng.shuffle(
    order.filter(
      (index) => !paused.has(index) && pattern[index] !== "approved_pause_or_reschedule",
    ),
  );
  const rescheduled = new Set([...rescheduleFirst, ...rescheduleRest].slice(0, rescheduledTarget));

  // Students, guardians, bookings, attendance -----------------------------------------------
  const birthRng = stream("birthdays");
  const relationships = stream("relationships");
  const channelRng = stream("channels");
  const attendanceRng = stream("attendance");
  const consentRng = stream("consents");
  const outcomeRng = stream("outcomes");
  const channelWeights = config.channels.primary_channel_weights;
  const guardianCfg = demo.guardians;
  const minMisses = patternsCfg.two_plus_missed_sessions.min_consecutive_or_recent_misses;
  const experiment = config.retention_experiment;

  const rows: SeedRows = {
    courses,
    sessions: batches.flatMap((batch) => batch.sessions),
    students: [],
    guardians: [],
    bookings: [],
    attendance: [],
    consents: [],
    leads: [],
    suppressions: [],
  };
  const profiles: StudentProfile[] = [];

  const availableSeats = new Map(
    batches.flatMap((batch) =>
      batch.sessions.map(
        (session) =>
          [session.id, batch.course.max_students_per_batch - batch.members.length] as const,
      ),
    ),
  );
  for (let index = 0; index < total; index++) {
    const seq = index + 1;
    const externalRef = `${STUDENT_REF_PREFIX}${String(seq).padStart(4, "0")}`;
    const studentId = seedUuid(`student:${externalRef}`);
    const course = studentCourse[index] as CourseSpec;
    const batch = studentBatch[index] as Batch;
    const minor = isMinor[index] as boolean;
    const age = ages[index] as number;
    const label = String(seq).padStart(4, "0");
    const channelPick = channelRng.weighted(channelWeights);
    const primaryChannel: PrimaryChannel =
      channelPick === "web_chat" ? "web" : channelPick === "telegram" ? "telegram" : "whatsapp";
    const firstSession = batch.sessions[0] as SessionRow;
    const enrolledAt = new Date(
      firstSession.startsAt.getTime() - channelRng.int(3, 21) * 86_400_000,
    );
    const isPaused = paused.has(index);
    const pausedUntil = isPaused ? addDays(referenceDate, attendanceRng.int(7, 28)) : null;

    rows.students.push({
      id: studentId,
      externalRef,
      ...audit,
      fullName: `Demo Student ${label}`,
      preferredName: `Demo-${label}`,
      birthDate: birthDateFor(referenceDate, age, birthRng.int(1, 364)),
      isAdult: !minor,
      phoneE164: minor ? null : syntheticPhone("student", seq),
      telegramChatId:
        !minor && primaryChannel === "telegram"
          ? syntheticTelegramChatId(contactRules.telegram_username_prefix, seq)
          : null,
      email: minor ? null : syntheticEmail(contactRules.email_domain, `student.${label}`),
      contactVerifiedAt: null,
      locale: "id-ID",
      timezone: config.timezone,
      status: isPaused ? "paused" : "active",
      pausedUntil,
      enrolledAt,
      deletedAt: null,
    });

    // Guardian (minors only): reached on Telegram or WhatsApp, never the anonymous web chat.
    let guardianId: string | undefined;
    let contactVerified: boolean;
    let consentSubject: { type: "student" | "guardian"; id: string; key: string } | undefined;
    let contactChannel: PrimaryChannel = primaryChannel;
    let telegramChatId = rows.students.at(-1)?.telegramChatId ?? null;
    let phone = rows.students.at(-1)?.phoneE164 ?? null;
    if (minor) {
      // Contact identifiers stay bound to the same student across cohort changes.
      const guardianSeq = seq;
      guardianId = seedUuid(`guardian:${externalRef}`);
      contactChannel = channelRng.weighted({
        telegram: channelWeights.telegram,
        whatsapp: channelWeights.whatsapp_test,
      });
      contactVerified = channelRng.chance(guardianCfg.guardian_contact_verified_ratio);
      const fullName = `Demo Guardian ${label}`;
      phone = syntheticPhone("guardian", guardianSeq);
      telegramChatId =
        contactChannel === "telegram"
          ? syntheticTelegramChatId(`${contactRules.telegram_username_prefix}g`, guardianSeq)
          : null;
      rows.guardians.push({
        id: guardianId,
        studentId,
        fullName,
        ...audit,
        relationship: relationships.pick(guardianCfg.guardian_relationships),
        phoneE164: phone,
        telegramChatId,
        email: syntheticEmail(contactRules.email_domain, `guardian.${label}`),
        preferredChannel: contactChannel,
        isPrimary: true,
        verifiedAt: contactVerified ? enrolledAt : null,
        deletedAt: null,
      });
      if (consentRng.chance(guardianCfg.guardian_consent_granted_ratio)) {
        consentSubject = { type: "guardian", id: guardianId, key: `guardian:${externalRef}` };
      }
    } else {
      contactVerified = channelRng.chance(config.channels.verified_contact_ratio);
      consentSubject = { type: "student", id: studentId, key: `student:${externalRef}` };
      // Adults are their own contact: verification is stored on the student row (FR-26a).
      const student = rows.students.at(-1);
      if (student && contactVerified) student.contactVerifiedAt = enrolledAt;
    }

    // Attendance marks for held sessions.
    const probability =
      patternsCfg[pattern[index] as AttendancePattern].attendance_probability_per_session;
    const marks: Mark[] = batch.sessions
      .slice(0, batch.heldCount)
      .map(() => (attendanceRng.chance(probability) ? "present" : "absent"));
    const bookingStatus = new Map<number, "booked" | "rescheduled" | "cancelled">();
    if (isPaused) {
      // Approved pause covering the last one or two held sessions and upcoming ones until pausedUntil.
      const pausedHeld = Math.min(attendanceRng.int(1, 2), marks.length - 1);
      for (let k = marks.length - pausedHeld; k < marks.length; k++) marks[k] = "excused";
      const until = wibInstant(pausedUntil as string, "00:00").getTime();
      batch.sessions.forEach((session, ordinal) => {
        if (ordinal >= batch.heldCount && session.startsAt.getTime() < until)
          bookingStatus.set(ordinal, "cancelled");
      });
    }
    let makeup: SessionRow | undefined;
    if (rescheduled.has(index)) {
      const open = marks.flatMap((mark, k) => (mark === "excused" ? [] : [k]));
      const moved = attendanceRng.pick(open);
      marks[moved] = "excused";
      bookingStatus.set(moved, "rescheduled");
      const others = batches.filter((other) => other.course.id === course.id && other !== batch);
      const upcoming = others.flatMap((other) => other.sessions.slice(other.heldCount));
      const available = upcoming.filter((session) => (availableSeats.get(session.id) ?? 0) > 0);
      if (available.length > 0) {
        makeup = attendanceRng.pick(available);
        availableSeats.set(makeup.id, (availableSeats.get(makeup.id) ?? 0) - 1);
      }
    }
    enforceMissPattern(marks, pattern[index] === "two_plus_missed_sessions", minMisses);

    batch.sessions.forEach((session, ordinal) => {
      rows.bookings.push({
        id: seedUuid(`booking:${externalRef}:${session.id}`),
        studentId,
        sessionId: session.id,
        status: bookingStatus.get(ordinal) ?? "booked",
        updatedAt: asOf,
        bookedAt: enrolledAt,
      });
      const mark = marks[ordinal];
      if (mark) {
        rows.attendance.push({
          id: seedUuid(`attendance:${externalRef}:${session.id}`),
          sessionId: session.id,
          studentId,
          status: mark,
          recordedAt: session.endsAt,
        });
      }
    });
    if (makeup) {
      rows.bookings.push({
        id: seedUuid(`booking:${externalRef}:${makeup.id}`),
        studentId,
        sessionId: makeup.id,
        status: "booked",
        updatedAt: asOf,
        bookedAt: enrolledAt,
      });
    }

    // Consents and opt-outs.
    let retentionConsent = false;
    let optedOut = false;
    if (consentSubject) {
      const ratios = config.consents;
      const granted = {
        service_messages:
          consentSubject.type === "guardian" || consentRng.chance(ratios.support_service_ratio),
        retention_outreach: consentRng.chance(ratios.retention_checkin_ratio),
        sales_followup: consentRng.chance(ratios.sales_followup_ratio),
      };
      optedOut = consentRng.chance(ratios.opted_out_suppression_ratio);
      const revokedAt = optedOut
        ? new Date(
            Math.max(
              enrolledAt.getTime(),
              wibInstant(addDays(referenceDate, -consentRng.int(1, 20)), "10:00").getTime(),
            ),
          )
        : null;
      for (const [purpose, ok] of Object.entries(granted)) {
        if (!ok) continue;
        rows.consents.push({
          id: seedUuid(`consent:${consentSubject.key}:${purpose}`),
          subjectType: consentSubject.type,
          subjectId: consentSubject.id,
          purpose,
          channel: contactChannel,
          createdAt: enrolledAt,
          grantedAt: enrolledAt,
          revokedAt,
          source: SEED_SOURCE,
          evidence:
            consentSubject.type === "guardian" ? "guardian_consent_form" : "enrollment_form",
        });
      }
      retentionConsent = granted.retention_outreach && !optedOut;
      if (optedOut) {
        const chatId =
          contactChannel === "telegram"
            ? telegramChatId
            : contactChannel === "whatsapp"
              ? phone?.slice(1)
              : `synth_web_${label}`;
        if (chatId) {
          rows.suppressions.push({
            id: seedUuid(`suppression:${contactChannel}:${chatId}`),
            channel: contactChannel,
            chatId,
            createdAt: revokedAt ?? asOf,
            reason: "opt_out",
            source: SEED_SOURCE,
          });
        }
      }
    }

    const recentMissedStreak = missedStreak(marks);
    const arm = experimentArm(seed, studentId, experiment.holdout_ratio);
    const retentionEligible =
      recentMissedStreak >= experiment.min_missed_sessions &&
      !isPaused &&
      contactVerified &&
      retentionConsent &&
      !optedOut;
    const profile: StudentProfile = {
      studentId,
      externalRef,
      courseId: course.id,
      batchKey: batch.key,
      age,
      isMinor: minor,
      pattern: pattern[index] as AttendancePattern,
      primaryChannel: contactChannel,
      contactVerified,
      paused: isPaused,
      rescheduled: rescheduled.has(index),
      optedOut,
      recentMissedStreak,
      heldSessions: batch.heldCount,
      retentionConsent,
      arm,
      retentionEligible,
    };
    if (guardianId) profile.guardianId = guardianId;
    if (retentionEligible) {
      profile.simulatedReturnWithinWindow = outcomeRng.chance(
        experiment.simulated_return_rates[arm],
      );
    }
    profiles.push(profile);
  }

  rows.leads = generateLeads(input, { asOf, courseRowId });
  for (const lead of rows.leads) {
    if (lead.consentRevokedAt) {
      rows.suppressions.push({
        id: seedUuid(`suppression:${lead.channel}:${lead.chatId}`),
        channel: lead.channel,
        chatId: lead.chatId,
        createdAt: lead.consentRevokedAt,
        reason: "opt_out",
        source: SEED_SOURCE,
      });
    }
  }

  return {
    referenceDate,
    rows,
    profiles,
    summary: summarize(profiles, experiment.max_weekly_candidates),
  };
}

/**
 * Synthetic sales leads (`sales_leads` in the cohort config): people who asked about a course in
 * the last `1.5 × followup_window_hours`, so a scan at the reference date sees leads that are too
 * early, inside the follow-up window and expired. Some booked on their own; nobody has been
 * followed up yet. An opted-out lead keeps the consent grant with a revocation and gets a
 * suppression row, like students. Uses its own random stream, so student rows are unaffected.
 */
function generateLeads(
  input: SeedInput,
  context: { asOf: Date; courseRowId: ReadonlyMap<string, string> },
): LeadRow[] {
  const { config } = input;
  const cfg = config.sales_leads;
  if (!cfg) return [];
  const rng = createRng(`${config.seed}:leads`);
  const rules = config.cohort.synthetic_contact_rules;
  const weights = config.channels.primary_channel_weights;
  const asOfMs = context.asOf.getTime();
  const spanMinutes = Math.round(cfg.followup_window_hours * 1.5 * 60);
  const leads: LeadRow[] = [];
  for (let seq = 1; seq <= cfg.total_leads; seq++) {
    const label = String(seq).padStart(4, "0");
    const externalRef = `${LEAD_REF_PREFIX}${label}`;
    const course = rng.weighted(config.cohort.course_enrollment_weights);
    const pick = rng.weighted(weights);
    const channel = pick === "web_chat" ? "web" : pick === "telegram" ? "telegram" : "whatsapp";
    const phone = syntheticPhone("lead", seq);
    const createdAt = new Date(asOfMs - rng.int(30, spanMinutes) * 60_000);
    const minutesSince = Math.max(1, Math.floor((asOfMs - createdAt.getTime()) / 60_000) - 1);
    const booked = rng.chance(cfg.booked_without_followup_ratio);
    const consent = rng.chance(cfg.lead_consent_ratio);
    const optedOut = rng.chance(cfg.lead_opted_out_ratio);
    const after = () => new Date(createdAt.getTime() + rng.int(1, minutesSince) * 60_000);
    leads.push({
      id: seedUuid(`lead:${externalRef}`),
      externalRef,
      displayName: `Demo Lead ${label}`,
      courseId: context.courseRowId.get(course) as string,
      channel,
      chatId: channel === "whatsapp" ? phone.slice(1) : syntheticLeadChatId(channel, seq),
      phoneE164: channel === "whatsapp" ? phone : null,
      email: syntheticEmail(rules.email_domain, `lead.${label}`),
      locale: "id-ID",
      timezone: config.timezone,
      // An opt-out implies an earlier grant, so the revocation keeps an audit trail.
      consentGrantedAt: consent || optedOut ? createdAt : null,
      consentRevokedAt: optedOut ? after() : null,
      createdAt,
      bookedAt: booked ? after() : null,
      followedUpAt: null,
      updatedAt: context.asOf,
    });
  }
  return leads;
}

/**
 * Consecutive `absent` marks at the end, skipping `excused` ones: a rescheduled session or an
 * approved pause is not a miss and does not reset the count either.
 */
export function missedStreak(marks: readonly Mark[]): number {
  let streak = 0;
  for (let k = marks.length - 1; k >= 0; k--) {
    if (marks[k] === "excused") continue;
    if (marks[k] !== "absent") break;
    streak += 1;
  }
  return streak;
}

/** Makes the miss streak match the pattern: at least `min` for the two-plus group, below 2 otherwise. */
function enforceMissPattern(marks: Mark[], twoPlus: boolean, min: number): void {
  const counted = marks.flatMap((mark, k) => (mark === "excused" ? [] : [k]));
  if (twoPlus) {
    for (const k of counted.slice(-min)) marks[k] = "absent";
  } else if (missedStreak(marks) >= 2) {
    const last = counted.at(-1);
    if (last !== undefined) marks[last] = "present";
  }
}

function summarize(profiles: readonly StudentProfile[], weeklyLimit: number): CohortSummary {
  const count = (predicate: (profile: StudentProfile) => boolean) =>
    profiles.filter(predicate).length;
  return {
    students: profiles.length,
    minors: count((p) => p.isMinor),
    guardians: count((p) => p.guardianId !== undefined),
    pausedStudents: count((p) => p.paused),
    rescheduledStudents: count((p) => p.rescheduled),
    twoPlusMissed: count((p) => p.recentMissedStreak >= 2),
    optedOut: count((p) => p.optedOut),
    holdout: count((p) => p.arm === "holdout"),
    retentionEligible: count((p) => p.retentionEligible),
    eligibleTreatment: count((p) => p.retentionEligible && p.arm === "treatment"),
    weeklyCandidates: Math.min(
      weeklyLimit,
      count((p) => p.retentionEligible && p.arm === "treatment"),
    ),
    eligibleHoldout: count((p) => p.retentionEligible && p.arm === "holdout"),
  };
}
