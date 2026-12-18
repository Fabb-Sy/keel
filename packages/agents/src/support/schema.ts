import { StudentId } from "@keel/core";
import { z } from "zod";
import { structuredOutput } from "../shared/llm.js";

export const MAX_HISTORY_TURNS = 6;
export const MAX_USER_TEXT = 1_000;

/**
 * Input for one support turn. `binding` comes from `app.channel_identities` (Telegram `/link`) or a
 * signed web-chat persona, never from message text. A guardian is bound to the student they
 * look after.
 */
export const supportContextSchema = z.object({
  channel: z.enum(["web", "telegram", "whatsapp"]),
  conversationId: z.string().min(1),
  text: z.string().max(4_000),
  history: z
    .array(
      z.object({
        role: z.enum(["user", "assistant"]),
        text: z.string().max(4_000),
      }),
    )
    .max(50)
    .default([]),
  binding: z
    .object({
      studentId: z.string().min(1).transform(StudentId),
      role: z.enum(["student", "guardian"]),
    })
    .nullable()
    .default(null),
});

export type SupportContext = z.infer<typeof supportContextSchema>;

/** What the model must return. Every field is required so providers with strict JSON modes agree. */
export const supportOutputSchema = z.strictObject({
  kind: z
    .enum(["answer", "personal_schedule", "other_person_data", "out_of_scope", "handoff"])
    .describe(
      "answer = jawab dari dokumen; personal_schedule = pengguna menanyakan jadwalnya sendiri",
    ),
  answerable: z.boolean().describe("true hanya jika dokumen memuat jawabannya"),
  handoffReason: z.enum([
    "none",
    "user_request",
    "dispute",
    "policy_exception",
    "missing_evidence",
  ]),
  language: z.enum(["id", "en"]),
  answer: z.string().max(1_200),
  citedChunkIds: z.array(z.string().trim().min(1).max(256)).max(5),
});

export type SupportOutput = z.infer<typeof supportOutputSchema>;

export const SUPPORT_OUTPUT = structuredOutput("support_reply", supportOutputSchema);
