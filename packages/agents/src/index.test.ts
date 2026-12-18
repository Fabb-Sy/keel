import { describe, expect, it } from "vitest";
import { createFakeLlm, createFakeStudents, createKbKnowledge, fixedClock } from "../test/fakes.js";
import { type AgentDecision, type AgentPorts, type AgentRunner, agents } from "./index.js";

describe("agent registry", () => {
  it("exposes the three Demo Academy agents with versioned prompts", () => {
    expect(Object.keys(agents)).toEqual(["support", "salesFollowUp", "retention"]);
    expect(agents.support.name).toBe("support");
    expect(agents.salesFollowUp.name).toBe("sales-follow-up");
    expect(agents.retention.name).toBe("retention");
    for (const agent of Object.values(agents)) {
      expect(agent.promptVersion).toMatch(
        new RegExp(`^${agent.name}@\\d{4}-\\d{2}-\\d{2}\\.\\d+$`),
      );
      expect(Object.isFrozen(agent)).toBe(true);
    }
  });

  it("lets the worker parse a JSON-revived context and run any agent generically", async () => {
    const ports: AgentPorts = {
      llm: createFakeLlm(() => {
        throw new Error("not called");
      }),
      knowledge: createKbKnowledge(),
      students: createFakeStudents(),
      clock: fixedClock("2026-12-17T03:00:00Z"),
    };
    async function runFromWorkflowInput<C>(
      agent: AgentRunner<C, AgentDecision, Partial<AgentPorts>>,
      input: unknown,
    ): Promise<AgentDecision> {
      return agent.run(agent.contextSchema.parse(input), ports);
    }

    const raw = JSON.parse(
      JSON.stringify({
        lead: {
          leadId: "lead-9",
          firstName: null,
          courseId: "crs-pub-101",
          courseTitle: "Public Speaking & Presentasi",
          inquiredAt: new Date("2026-12-16T03:00:00Z"),
          booked: false,
          optedOut: true,
          salesConsent: true,
          followUpsSent: 0,
          conversationMode: "ai",
        },
      }),
    );
    const decision = await runFromWorkflowInput(agents.salesFollowUp, raw);
    expect(decision).toMatchObject({ action: "none", reason: "opted_out" });

    const handoff = await runFromWorkflowInput(agents.support, {
      channel: "web",
      conversationId: "c-1",
      text: "hubungkan ke staf",
    });
    expect(handoff.action).toBe("handoff");
  });
});
