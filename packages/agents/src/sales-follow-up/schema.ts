import { CourseId } from "@keel/core";
import { z } from "zod";
import { unsafeReply } from "../shared/evidence.js";
import { structuredOutput } from "../shared/llm.js";
import { pricesGrounded } from "../shared/prices.js";
import { isValidTimeZone } from "../shared/time.js";

// These labels also appear in the fallback when no catalog evidence is available.
function safeLabel(value: string): boolean {
  return !unsafeReply(value) && !/[\r\n]/.test(value) && pricesGrounded(value, []);
}

/**
 * A lead snapshot taken by the worker right before the run (from `app.pending_actions` and the
 * lead's consent and suppression rows). Dates may arrive as ISO strings from a workflow input.
 */
export const salesFollowUpContextSchema = z.object({
  lead: z.object({
    leadId: z.string().min(1),
    firstName: z.string().trim().min(1).max(60).refine(safeLabel).nullable().default(null),
    courseId: z.string().trim().min(1).max(40).transform(CourseId),
    courseTitle: z.string().trim().min(1).max(120).refine(safeLabel),
    inquiredAt: z.coerce.date(),
    booked: z.boolean(),
    optedOut: z.boolean(),
    salesConsent: z.boolean(),
    followUpsSent: z.number().int().min(0),
    conversationMode: z.enum(["ai", "human"]),
    timezone: z.string().refine(isValidTimeZone, "unknown IANA timezone").default("Asia/Jakarta"),
    language: z.enum(["id", "en"]).default("id"),
  }),
});

export type SalesFollowUpContext = z.infer<typeof salesFollowUpContextSchema>;

export const salesFollowUpOutputSchema = z.strictObject({
  message: z
    .string()
    .max(600)
    .describe("Isi pesan tanpa salam pembuka dan tanpa kalimat berhenti langganan"),
  citedChunkIds: z.array(z.string().trim().min(1).max(256)).max(5),
});

export type SalesFollowUpOutput = z.infer<typeof salesFollowUpOutputSchema>;

export const SALES_FOLLOW_UP_OUTPUT = structuredOutput(
  "sales_follow_up_message",
  salesFollowUpOutputSchema,
);
