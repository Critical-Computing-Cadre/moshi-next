import { cp, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  bonusSources,
  cells,
  completeStages,
  deceptionOf,
  labelFor,
  mapFor,
  roleOf,
  type StudyDefinition,
  stateAhead,
  stateFor,
} from "@eutropia/core";
import { expect, test } from "vitest";
import { loadStudy, parseStudy } from "./load.ts";

const examples = path.resolve(import.meta.dirname, "../../../studies/examples");

test("the pair chat loads as one open chat, with order kept by default", async () => {
  const result = await loadStudy(path.join(examples, "pair-chat"));
  expect(result).toEqual({
    ok: true,
    study: {
      name: "pair-chat",
      title: "Two people in a chat",
      platform: { template: "plain", accent: "#1F5FBF", features: {} },
      seats: [
        { key: "a", name: null, features: {} },
        { key: "b", name: null, features: {} },
      ],
      channels: [{ key: "main", label: null, states: {} }],
      delay: { kind: "by-length", baseMs: 3000, perCharMs: 30, capMs: 6000 },
      keepOrder: true,
      roles: [],
      tasks: {},
      flow: [
        { key: "lobby", step: "lobby", waitSeconds: 300, blocks: [] },
        { key: "chat", step: "activity", channel: "main", seconds: null, start: "first" },
      ],
      dropout: { graceSeconds: 60, others: "end" },
      models: {},
      mediators: [],
      agents: {},
      tellings: { partnerIsAgent: "shown" },
    },
  });
});

test("the day out loads with its pages and questions inside", async () => {
  const result = await loadStudy(path.join(examples, "day-out"));
  if (!result.ok) throw new Error(result.problems.join("\n"));
  const { flow } = result.study;
  expect(flow.map((stage) => `${stage.key}:${stage.step}`)).toEqual([
    "welcome:page",
    "before:questions",
    "lobby:lobby",
    "chat:activity",
    "after:questions",
    "survey:link",
    "done:end",
  ]);
  const welcome = flow[0];
  if (welcome?.step !== "page") throw new Error("expected a page");
  expect(welcome.button).toBe("Start");
  expect(welcome.blocks[0]).toEqual({
    kind: "heading",
    level: 1,
    spans: [{ text: "Plan a day out" }],
  });
  const lobby = flow[2];
  if (lobby?.step !== "lobby") throw new Error("expected a lobby");
  expect(lobby.waitSeconds).toBe(300);
  expect(lobby.blocks[0]).toMatchObject({ kind: "paragraph" });
  expect(Object.keys(result.study.endings ?? {}).toSorted()).toEqual([
    "declined",
    "dropped",
    "left",
    "no-partner",
    "partner-left",
  ]);
  const after = flow[4];
  if (after?.step !== "questions") throw new Error("expected questions");
  expect(after.title).toBe("About the conversation");
  expect(after.questions.map((question) => question.key)).toEqual(["enjoy", "agreed", "more"]);
  // Nothing of the files' own layout is left in what gets frozen.
  expect(JSON.stringify(result.study)).not.toContain("pages/");
});

test("a broken study gets one plain problem per mistake, naming the field", async () => {
  const result = await loadStudy(path.join(examples, "broken"));
  if (result.ok) throw new Error("expected problems");
  expect(result.problems).toHaveLength(3);
  for (const field of ["seats", "delay", "name"]) {
    expect(result.problems.filter((problem) => problem.includes(field))).toHaveLength(1);
  }
});

test("a broken flow gets one plain sentence per mistake", async () => {
  const result = await loadStudy(path.join(examples, "broken-flow"));
  if (result.ok) throw new Error("expected problems");
  const expected = [
    "pages/nowhere.md",
    "pages/table.md has a table",
    'the key "welcome" is used twice',
    'there\'s no channel called "side"',
    'the key "enjoy" is used twice',
    "{seat}",
    "an end stage has to be the last one",
    "the last stage has to be an end or an activity",
    "reactions",
    "outside the study's folder",
  ];
  for (const part of expected) {
    expect(
      result.problems.filter((problem) => problem.includes(part)),
      part,
    ).toHaveLength(1);
  }
  expect(result.problems).toHaveLength(expected.length);
  for (const problem of result.problems) expect(problem).toMatch(/\.$/);
});

test("a broken design gets one plain sentence per mistake", async () => {
  const result = await loadStudy(path.join(examples, "broken-design"));
  if (result.ok) throw new Error("expected problems");
  const expected = [
    'design.factors.0.levels: the key "shown" is used twice',
    "reactions",
    'there\'s no seat called "c"',
    "design.factors.2.levels: needs at least two levels",
    "a block of 6 can't hold 4 cells evenly",
  ];
  for (const part of expected) {
    expect(
      result.problems.filter((problem) => problem.includes(part)),
      part,
    ).toHaveLength(1);
  }
  expect(result.problems).toHaveLength(expected.length);
  for (const problem of result.problems) expect(problem).toMatch(/\.$/);
});

test("the day-out example has four cells, filled in blocks of four", async () => {
  const result = await loadStudy(path.join(examples, "day-out"));
  if (!result.ok) throw new Error(result.problems.join(" "));
  expect(cells(result.study).map((cell) => cell.key)).toEqual([
    "shown.both",
    "shown.one",
    "hidden.both",
    "hidden.one",
  ]);
  expect(result.study.design?.fill).toEqual({ kind: "blocks", size: 4 });
});

test("a folder with no study.yaml says so", async () => {
  const result = await loadStudy(path.join(examples, "nowhere"));
  if (result.ok) throw new Error("expected problems");
  expect(result.problems).toHaveLength(1);
  expect(result.problems[0]).toContain("study.yaml");
});

test("two seats with the same key are a problem", () => {
  const result = parseStudy({
    name: "twins",
    title: "Twins",
    seats: [{ key: "a" }, { key: "a" }],
    channels: [{ key: "main" }],
  });
  if (result.ok) throw new Error("expected problems");
  expect(result.problems.join(" ")).toContain("seats: has a key used twice");
});

test("the day out has a way to decline, and a page for people who do", async () => {
  const result = await loadStudy(path.join(examples, "day-out"));
  if (!result.ok) throw new Error(result.problems.join("\n"));
  expect(result.study.flow[0]).toMatchObject({ decline: "I don't want to take part" });
  expect(result.study.endings?.declined?.blocks[0]).toMatchObject({ kind: "heading" });
});

test("broken recruiting gets one plain sentence per mistake", async () => {
  const result = await loadStudy(path.join(examples, "broken-recruit"));
  expect(result).toEqual({
    ok: false,
    problems: [
      "There's no file pages/declined.md in the study's folder.",
      "recruit: the flow needs an end stage, which is where a completion code is given.",
      "endings.declined: no page has a decline button, so nobody can end this way.",
    ],
  });
});

test("a broken lobby gets one plain sentence per mistake", async () => {
  const result = await loadStudy(path.join(examples, "broken-lobby"));
  expect(result).toEqual({
    ok: false,
    problems: [
      "There's no file pages/lobby.md in the study's folder.",
      "flow: can have only one lobby.",
      "flow.0: an activity has to come after the lobby, since it needs a partner.",
      "flow.3: a lobby can't be the last stage: there has to be something to be matched for.",
    ],
  });
});

test("smart replies loads with its models, its list, its persona and its design", async () => {
  const result = await loadStudy(path.join(examples, "smart-replies"));
  if (!result.ok) throw new Error(result.problems.join("\n"));
  const { study } = result;
  expect(Object.keys(study.models).toSorted()).toEqual(["partner", "suggest"]);
  expect(study.spending).toEqual({ limitUsd: 5 });
  const [mediator] = study.mediators;
  expect(mediator).toMatchObject({ kind: "suggested-replies", model: "suggest", count: 3 });
  if (mediator?.kind !== "suggested-replies") throw new Error("expected suggested replies");
  expect(mediator.list.length).toBeGreaterThanOrEqual(3);
  expect(study.agents.partner?.persona).toContain("rainy day");
  expect(study.agents.partner?.persona).not.toContain("personas/");
  expect(cells(study).map((cell) => cell.key)).toEqual(["one", "both"]);
  expect(study.flow.find((stage) => stage.step === "lobby")).toMatchObject({
    fallback: "agent",
    agent: "partner",
  });
});

test("a broken models file gets one plain sentence per mistake", async () => {
  const result = await loadStudy(path.join(examples, "broken-models"));
  expect(result).toEqual({
    ok: false,
    problems: [
      "There's no file lists/missing.yaml in the study's folder.",
      "There's no file personas/partner.md in the study's folder.",
      "spending.limitUsd: a study that calls a model needs a spending limit.",
      'agents.partner.model: there\'s no model called "big".',
    ],
  });
});

const fixtures = path.resolve(import.meta.dirname, "fixtures");

/**
 * What a study parsed to before rounds, with the fields rounds and channel states added and
 * nothing else: no roles, no tasks, no rounds for any level, and no states for any channel.
 */
function withRoundsDefaults(before: StudyDefinition): unknown {
  return {
    ...before,
    channels: before.channels.map((channel) => ({ ...channel, states: {} })),
    roles: [],
    tasks: {},
    ...(before.design && {
      design: {
        ...before.design,
        factors: before.design.factors.map((factor) => ({
          ...factor,
          levels: factor.levels.map((level) => ({ ...level, rounds: {} })),
        })),
      },
    }),
  };
}

for (const name of ["smart-replies", "day-out", "pair-chat"]) {
  test(`${name} parses as it did before rounds, from its folder and as a frozen version`, async () => {
    // Recorded from main before rounds were added.
    const before = JSON.parse(
      await readFile(path.join(fixtures, `${name}.json`), "utf8"),
    ) as StudyDefinition;
    const loaded = await loadStudy(path.join(examples, name));
    if (!loaded.ok) throw new Error(loaded.problems.join("\n"));
    expect(JSON.parse(JSON.stringify(loaded.study))).toEqual(withRoundsDefaults(before));
    // A version frozen before rounds is read again by the server: it still parses, the same way.
    const frozen = parseStudy(before);
    if (!frozen.ok) throw new Error(frozen.problems.join("\n"));
    expect(JSON.parse(JSON.stringify(frozen.study))).toEqual(withRoundsDefaults(before));
  });
}

test("the map task loads, its rounds written out as stages", async () => {
  const result = await loadStudy(path.join(examples, "map-task"));
  if (!result.ok) throw new Error(result.problems.join("\n"));
  const after = (n: number) => [`round-${n}`, `change-${n}`, `score-${n}`, `judge-${n}`];
  expect(result.study.flow.map((stage) => stage.key)).toEqual([
    "consent",
    "before",
    "lobby",
    "partner",
    "channel-1",
    "check-1",
    "round-0",
    "privacy",
    ...after(1),
    ...after(2),
    "channel-2",
    "check-2",
    ...after(3),
    ...after(4),
    "end-survey",
    "debrief",
    "from-partner",
    "done",
  ]);
  expect(Object.keys(result.study.tasks.map?.sets ?? {}).toSorted()).toEqual([
    "match-1",
    "match-2",
    "mismatch-1",
    "mismatch-2",
    "practice",
  ]);
  expect(result.study.tasks.map?.sets["mismatch-1"]?.follower.landmarks).not.toEqual(
    result.study.tasks.map?.sets["mismatch-1"]?.giver.landmarks,
  );
  expect(cells(result.study)).toHaveLength(8);
  // Nothing of the files' own layout is left in what gets frozen.
  expect(JSON.stringify(result.study)).not.toMatch(/pages\/|questions\/|tasks\/|checks\//);
});

test("the map task parses again to itself, as a frozen version does", async () => {
  const result = await loadStudy(path.join(examples, "map-task"));
  if (!result.ok) throw new Error(result.problems.join("\n"));
  const again = parseStudy(JSON.parse(JSON.stringify(result.study)));
  expect(again).toEqual(result);
});

test("in the map task, the first seat gives in the practice and rounds 2 and 4", async () => {
  const result = await loadStudy(path.join(examples, "map-task"));
  if (!result.ok) throw new Error(result.problems.join("\n"));
  const rounds = [0, 1, 2, 3, 4];
  expect(rounds.map((n) => roleOf(result.study, "a", "a", n))).toEqual([
    "giver",
    "follower",
    "giver",
    "follower",
    "giver",
  ]);
  expect(rounds.map((n) => roleOf(result.study, "b", "a", n))).toEqual([
    "follower",
    "giver",
    "follower",
    "giver",
    "follower",
  ]);
});

test("in the map task, each round's map comes from the cell, and the practice's from the stage", async () => {
  const result = await loadStudy(path.join(examples, "map-task"));
  if (!result.ok) throw new Error(result.problems.join("\n"));
  const { study } = result;
  const cell = cells(study).find((candidate) => candidate.key === "a-1");
  if (!cell) throw new Error("expected a cell a-1");
  const maps = [0, 1, 2, 3, 4].map((n) => {
    const stage = study.flow.find((candidate) => candidate.key === `round-${n}`);
    if (!stage) throw new Error(`expected round-${n}`);
    return mapFor(study, cell, stage);
  });
  expect(maps).toEqual(["practice", "mismatch-1", "match-1", "match-2", "mismatch-2"]);
});

test("a rounds stage's files and a task's map files that aren't there are each named once", async () => {
  const folder = await mkdtemp(path.join(tmpdir(), "map-task-"));
  try {
    await cp(path.join(examples, "map-task"), folder, { recursive: true });
    await rm(path.join(folder, "tasks", "match-2.yaml"));
    await rm(path.join(folder, "pages", "privacy.md"));
    await writeFile(path.join(folder, "questions", "change.yaml"), "title: [unclosed");
    const result = await loadStudy(folder);
    if (result.ok) throw new Error("expected problems");
    expect(result.problems).toEqual([
      "There's no file pages/privacy.md in the study's folder.",
      expect.stringContaining("questions/change.yaml isn't valid YAML"),
      "There's no file tasks/match-2.yaml in the study's folder.",
    ]);
  } finally {
    await rm(folder, { recursive: true, force: true });
  }
});

test("the map task parses as its fixture, from its folder and as a frozen version", async () => {
  // Recorded when the spell-check and filter were added, so later steps can't change it unseen.
  const fixture = JSON.parse(await readFile(path.join(fixtures, "map-task.json"), "utf8"));
  const loaded = await loadStudy(path.join(examples, "map-task"));
  if (!loaded.ok) throw new Error(loaded.problems.join("\n"));
  expect(JSON.parse(JSON.stringify(loaded.study))).toEqual(fixture);
  const frozen = parseStudy(fixture);
  if (!frozen.ok) throw new Error(frozen.problems.join("\n"));
  expect(JSON.parse(JSON.stringify(frozen.study))).toEqual(fixture);
});

test("the map task's states have their pages read in, and its checks their questions", async () => {
  const result = await loadStudy(path.join(examples, "map-task"));
  if (!result.ok) throw new Error(result.problems.join("\n"));
  const { study } = result;
  const states = study.channels[0]?.states ?? {};
  expect(Object.keys(states)).toEqual(["plain", "rewriter"]);
  for (const state of Object.values(states)) {
    expect(state.telling[0]).toMatchObject({ kind: "heading" });
    expect(state.announcement?.[0]).toMatchObject({ kind: "heading" });
  }
  expect(study.tellings.debrief).toBe("debrief");
  // The check before the practice asks only in the rewriter's state; the one after the switch asks
  // in both.
  const answersOf = {
    "check-1": { rewriter: "both" },
    "check-2": { plain: "neither", rewriter: "both" },
  };
  for (const [key, answers] of Object.entries(answersOf)) {
    expect(study.flow.find((stage) => stage.key === key)).toMatchObject({
      step: "check",
      channel: "main",
      text: "Right now, whose messages can the AI rewriter change?",
      options: [
        { key: "mine", text: "Only mine" },
        { key: "theirs", text: "Only my partner's" },
        { key: "both", text: "Both" },
        { key: "neither", text: "Neither" },
      ],
      answers,
      tries: 2,
    });
  }
  expect(study.flow.find((stage) => stage.key === "channel-2")).toMatchObject({ announce: true });
});

test("in the map task, a and b run the rewriter first, c and d plain first, practice included", async () => {
  const result = await loadStudy(path.join(examples, "map-task"));
  if (!result.ok) throw new Error(result.problems.join("\n"));
  const { study } = result;
  const byCell = Object.fromEntries(
    cells(study).map((cell) => [
      cell.key,
      [0, 1, 2, 3, 4].map((n) => {
        const stage = study.flow.find((candidate) => candidate.key === `round-${n}`);
        if (!stage) throw new Error(`expected round-${n}`);
        return stateFor(study, cell, stage);
      }),
    ]),
  );
  const rewriterFirst = ["rewriter", "rewriter", "rewriter", "plain", "plain"];
  const plainFirst = ["plain", "plain", "plain", "rewriter", "rewriter"];
  expect(byCell).toEqual({
    "a-1": rewriterFirst,
    "a-2": rewriterFirst,
    "b-1": rewriterFirst,
    "b-2": rewriterFirst,
    "c-1": plainFirst,
    "c-2": plainFirst,
    "d-1": plainFirst,
    "d-2": plainFirst,
  });
});

test("in the map task, each telling and check is about the state of the next round", async () => {
  const result = await loadStudy(path.join(examples, "map-task"));
  if (!result.ok) throw new Error(result.problems.join("\n"));
  const { study } = result;
  const cell = (key: string) => {
    const found = cells(study).find((candidate) => candidate.key === key);
    if (!found) throw new Error(`expected a cell ${key}`);
    return found;
  };
  expect(stateAhead(study, cell("a-1"), "check-1", "main")).toBe("rewriter");
  expect(stateAhead(study, cell("c-1"), "check-1", "main")).toBe("plain");
  expect(stateAhead(study, cell("a-1"), "channel-2", "main")).toBe("plain");
  expect(labelFor(study, "main", "plain")).toBe("Spell-checked by AI");
  expect(labelFor(study, "main", "rewriter")).toBe(
    "Spell-checked and passed through the AI rewriter",
  );
});

test("the map task says what it tells people that doesn't run, and smart replies says nothing new", async () => {
  const map = await loadStudy(path.join(examples, "map-task"));
  if (!map.ok) throw new Error(map.problems.join("\n"));
  // The spell-check runs now, so only the rewriter is a claim that isn't so.
  expect(deceptionOf(map.study)).toEqual([
    'channels.main.states.rewriter tells people "rewriter" runs, and it doesn\'t',
  ]);
  const smart = await loadStudy(path.join(examples, "smart-replies"));
  if (!smart.ok) throw new Error(smart.problems.join("\n"));
  expect(deceptionOf(smart.study)).toEqual([]);
});

test("a state's pages and a check's file that aren't there are each named once", async () => {
  const folder = await mkdtemp(path.join(tmpdir(), "map-task-"));
  try {
    await cp(path.join(examples, "map-task"), folder, { recursive: true });
    await rm(path.join(folder, "pages", "changed-plain.md"));
    await rm(path.join(folder, "checks", "rewriter.yaml"));
    const result = await loadStudy(folder);
    if (result.ok) throw new Error("expected problems");
    expect(result.problems).toEqual([
      "There's no file checks/rewriter.yaml in the study's folder.",
      "There's no file pages/changed-plain.md in the study's folder.",
    ]);
  } finally {
    await rm(folder, { recursive: true, force: true });
  }
});

test("the map task runs a spell-check and a filter in both states, the filter's list from its file", async () => {
  const result = await loadStudy(path.join(examples, "map-task"));
  if (!result.ok) throw new Error(result.problems.join("\n"));
  const { study } = result;
  expect(study.models.spell).toEqual({
    provider: "anthropic",
    model: "claude-haiku-5-5",
    effort: "low",
    thinking: false,
    maxTokens: 600,
  });
  expect(study.spending).toEqual({ limitUsd: 20 });
  expect(study.mediators).toEqual([
    {
      kind: "spell-check",
      key: "spell",
      channel: "main",
      model: "spell",
      checks: [
        "same-words-same-order",
        "letters-only",
        { "max-edits": 2 },
        { protect: "landmarks", distance: 2 },
      ],
    },
    // The file's comments and blank lines are skipped.
    {
      kind: "filter",
      key: "screen",
      channel: "main",
      list: ["idiot", "stupid", "shut up"],
      messages: "flag",
      notes: "withhold",
    },
  ]);
  for (const state of Object.values(study.channels[0]?.states ?? {})) {
    expect(state.mediators).toEqual(["spell", "screen"]);
  }
});

test("a filter's list file that isn't there, or holds no entries, is a problem", async () => {
  const folder = await mkdtemp(path.join(tmpdir(), "map-task-"));
  try {
    await cp(path.join(examples, "map-task"), folder, { recursive: true });
    await writeFile(path.join(folder, "lists", "screen.txt"), "# Nothing yet.\n\n   \n");
    const empty = await loadStudy(folder);
    expect(empty).toEqual({
      ok: false,
      problems: ["mediators.1.list: needs at least one word or phrase."],
    });
    await rm(path.join(folder, "lists", "screen.txt"));
    const missing = await loadStudy(folder);
    expect(missing).toEqual({
      ok: false,
      problems: ["There's no file lists/screen.txt in the study's folder."],
    });
  } finally {
    await rm(folder, { recursive: true, force: true });
  }
});

test("the map task as step 2 froze it still parses to itself", async () => {
  // Recorded at step 2, before the spell-check and filter: a version frozen then is read again.
  const fixture = JSON.parse(await readFile(path.join(fixtures, "map-task-step-2.json"), "utf8"));
  const frozen = parseStudy(fixture);
  if (!frozen.ok) throw new Error(frozen.problems.join("\n"));
  expect(JSON.parse(JSON.stringify(frozen.study))).toEqual(fixture);
});

test("the map task as step 3 froze it still parses to itself", async () => {
  // Recorded at step 3, before ending early and replacement: a version frozen then is read again.
  const fixture = JSON.parse(await readFile(path.join(fixtures, "map-task-step-3.json"), "utf8"));
  const frozen = parseStudy(fixture);
  if (!frozen.ok) throw new Error(frozen.problems.join("\n"));
  expect(JSON.parse(JSON.stringify(frozen.study))).toEqual(fixture);
  expect(frozen.study.dropout.others).toBe("end");
  expect(frozen.study.replace).toBeUndefined();
  expect(frozen.study.reports).toBeUndefined();
});

test("the map task as step 4 froze it still parses to itself", async () => {
  // Recorded at step 4, before the Report's measures, holds and the away limit.
  const fixture = JSON.parse(await readFile(path.join(fixtures, "map-task-step-4.json"), "utf8"));
  const frozen = parseStudy(fixture);
  if (!frozen.ok) throw new Error(frozen.problems.join("\n"));
  expect(JSON.parse(JSON.stringify(frozen.study))).toEqual(fixture);
  expect(frozen.study.dropout.awaySeconds).toBeUndefined();
  expect(frozen.study.flow.some((stage) => stage.step === "held")).toBe(false);
});

test("the map task as step 5a froze it still parses to itself", async () => {
  // Recorded at step 5a, before bonuses.
  const fixture = JSON.parse(await readFile(path.join(fixtures, "map-task-step-5a.json"), "utf8"));
  const frozen = parseStudy(fixture);
  if (!frozen.ok) throw new Error(frozen.problems.join("\n"));
  expect(JSON.parse(JSON.stringify(frozen.study))).toEqual(fixture);
  expect(frozen.study.bonuses).toBeUndefined();
});

test("the map task pays bonuses from its money split in each main round", async () => {
  const loaded = await loadStudy(path.join(examples, "map-task"));
  if (!loaded.ok) throw new Error(loaded.problems.join("\n"));
  expect(loaded.study.bonuses?.limitUsd).toBe(150);
  expect(bonusSources(loaded.study)).toEqual([
    {
      stageKeys: ["judge-1", "judge-2", "judge-3", "judge-4"],
      question: "money",
      rows: { you: "writer", partner: "other" },
    },
  ]);
});

test("the map task asks the Report's measures after each round, in its order", async () => {
  const loaded = await loadStudy(path.join(examples, "map-task"));
  if (!loaded.ok) throw new Error(loaded.problems.join("\n"));
  const stage = (key: string) => {
    const found = loaded.study.flow.find((candidate) => candidate.key === key);
    if (found?.step !== "questions") throw new Error(`expected questions at ${key}`);
    return found;
  };
  const kinds = (key: string) => stage(key).questions.map((q) => `${q.key}:${q.kind}`);
  expect(kinds("change-2")).toEqual([
    "changed-mine:number",
    "changed-partner:number",
    "changed-meta:number",
    "distortion:scale",
  ]);
  expect(kinds("judge-2")).toEqual([
    "outcome:scale",
    "expected:split",
    "own:split",
    "judged-answer:scale",
    "judged-accountable:scale",
    "judge-answer:scale",
    "judge-accountable:scale",
    "self-answer:scale",
    "felt-answerable:scale",
    "expect-request:choice",
    "request:choice",
    "responsible-self:number",
    "responsible-partner:number",
    "responsible-meta:number",
    "competent-partner:scale",
    "competent-meta:scale",
    "money-expected:split",
    "money:split",
    "note:text",
  ]);
  const judge = stage("judge-2");
  expect(judge.questions.find((q) => q.key === "expected")?.text).toEqual({
    reached: expect.stringMatching(/^Your team reached the goal this round\. /),
    missed: expect.stringMatching(/^Your team did not reach the goal this round\. /),
  });
  expect(judge.questions.find((q) => q.key === "money")).toMatchObject({
    total: 50,
    step: 5,
    unit: "cents",
  });
  expect(judge.questions.find((q) => q.key === "note")).toMatchObject({
    optional: true,
    maxLength: 280,
  });
  expect(judge.holds).toEqual([
    {
      question: "request",
      when: ["yes"],
      until: "from-partner",
      label: "Your partner asked you to answer for how round {round} went.",
    },
    { question: "note", until: "from-partner", label: "Your partner's note after round {round}:" },
  ]);
  expect(loaded.study.flow.find((candidate) => candidate.key === "from-partner")).toEqual({
    key: "from-partner",
    step: "held",
    title: "From your partner",
    empty: "Your partner didn't leave you a note or a request.",
  });
  expect(kinds("end-survey").map((pair) => pair.split(":")[0])).toEqual([
    "purpose",
    "unusual",
    "researchers-expected",
    "tool",
    "tool-sure",
    "tool-why",
    "likely-off",
    "likely-on",
    "reworded",
    "rewriter-did",
    "see-version",
    "map-differ",
    "outside-ai",
    "outside-ai-which",
    "technical",
  ]);
});

test("the map task ends early at the end survey, and names the stages that make a world count", async () => {
  const loaded = await loadStudy(path.join(examples, "map-task"));
  if (!loaded.ok) throw new Error(loaded.problems.join("\n"));
  const study = loaded.study;
  expect(study.dropout).toEqual({
    graceSeconds: 60,
    awaySeconds: 600,
    others: { goTo: "end-survey" },
  });
  expect(study.reports).toEqual({ goTo: "end-survey" });
  expect(study.replace).toEqual({ complete: [] });
  const complete = (key: string) => {
    const cell = cells(study).find((candidate) => candidate.key === key);
    if (!cell) throw new Error(key);
    return completeStages(study, cell);
  };
  expect(complete("a-1")).toEqual(["judge-1", "judge-4"]);
  expect(complete("c-2")).toEqual(["judge-1", "judge-4"]);
  expect(complete("b-2")).toEqual(["judge-2", "judge-3"]);
  expect(complete("d-1")).toEqual(["judge-2", "judge-3"]);
});
