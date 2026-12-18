import { StudentId } from "@keel/core";
import { z } from "zod";
import { structuredOutput } from "../shared/llm.js";

/** The daily scan passes one candidate at a time; the agent reads its SIS record through a port. */
export const retentionContextSchema = z.object({
  studentId: z.string().min(1).transform(StudentId),
});

export type RetentionContext = z.infer<typeof retentionContextSchema>;

export const retentionOutputSchema = z.strictObject({
  message: z
    .string()
    .max(500)
    .describe("Isi pesan tanpa salam pembuka; pakai {nama_siswa} untuk nama siswa"),
});

export type RetentionOutput = z.infer<typeof retentionOutputSchema>;

export const RETENTION_OUTPUT = structuredOutput("retention_check_in", retentionOutputSchema);
