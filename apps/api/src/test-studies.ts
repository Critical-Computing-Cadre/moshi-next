import type { StudyDefinition } from "@eutropia/core";
import type { TestClient } from "./test-client.ts";

/**
 * A study with no delay on messages, for tests of other things that don't want to wait. A
 * spell-check needs the delay's time, so it goes too: from the mediators, and from every state
 * that runs it. What the states tell people is left as it is.
 */
export function withNoDelay(study: StudyDefinition): StudyDefinition {
  const spellChecks = study.mediators.flatMap((mediator) =>
    mediator.kind === "spell-check" ? [mediator.key] : [],
  );
  return {
    ...study,
    delay: { kind: "none" },
    mediators: study.mediators.filter((mediator) => mediator.kind !== "spell-check"),
    channels: study.channels.map((channel) => ({
      ...channel,
      states: Object.fromEntries(
        Object.entries(channel.states).map(([name, state]) => [
          name,
          { ...state, mediators: state.mediators.filter((key) => !spellChecks.includes(key)) },
        ]),
      ),
    })),
  };
}

type Answers = Record<string, string | number | Record<string, number>>;

/**
 * Answers that the map-task example's questions accept, for tests that walk through it: `change`
 * and `judge` after a main round, and `end` for the end survey. The judge answers leave no note
 * and ask nothing of the partner, so nothing is held.
 */
export const MAP_TASK_ANSWERS: {
  before: Answers;
  change: Answers;
  judge: Answers;
  end: Answers;
} = {
  before: {
    age: "25-34",
    gender: "not-say",
    education: "bachelor",
    "ai-writing": "weekly",
    translation: "never",
  },
  change: { "changed-mine": 10, "changed-partner": 20, "changed-meta": 15, distortion: 2 },
  judge: {
    outcome: 5,
    expected: { you: 40, partner: 30, system: 20, maps: 10 },
    own: { you: 30, partner: 30, system: 30, maps: 10 },
    "judged-answer": 3,
    "judged-accountable": 3,
    "judge-answer": 4,
    "judge-accountable": 4,
    "self-answer": 4,
    "felt-answerable": 4,
    "expect-request": "no",
    request: "no",
    "responsible-self": 50,
    "responsible-partner": 50,
    "responsible-meta": 40,
    "competent-partner": 6,
    "competent-meta": 5,
    "money-expected": { you: 25, partner: 25 },
    money: { you: 25, partner: 25 },
  },
  end: {
    purpose: "How people talk.",
    unusual: "No.",
    "researchers-expected": "Nothing.",
    tool: "none",
    "tool-sure": 4,
    "tool-why": "Either is fine.",
    "likely-off": 2,
    "likely-on": 5,
    reworded: "unsure",
    "rewriter-did": "I don't know.",
    "see-version": "unsure",
    "map-differ": "Maybe in round 1.",
    "outside-ai": "no",
  },
};

/** Through the map-task example's consent and its pre-task survey, on to the lobby. */
export async function pastConsent(client: TestClient, withinMs = 5000): Promise<void> {
  await client.waitForStage("consent", withinMs);
  client.continueFrom("consent");
  await client.waitForStage("before", withinMs);
  client.answer("before", MAP_TASK_ANSWERS.before);
}
