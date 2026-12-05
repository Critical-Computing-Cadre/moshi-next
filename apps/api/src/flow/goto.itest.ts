import { randomUUID } from "node:crypto";
import path from "node:path";
import type { ServerMessage, StudyDefinition } from "@eutropia/core";
import {
  activityRuns,
  events,
  importStudy,
  launchStudy,
  participants,
  reports,
  seats,
} from "@eutropia/db";
import { type TestDb, testTeam, withTestDb } from "@eutropia/db/testing";
import { loadStudy, parseStudy } from "@eutropia/study-files";
import { and, eq, isNotNull, sql } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, expect, test, vi } from "vitest";
import { startServer } from "../server.ts";
import {
  connectWithSession,
  type EnteredBody,
  enterByStudy,
  type TestClient,
} from "../test-client.ts";
import { MAP_TASK_ANSWERS, pastConsent, withNoDelay } from "../test-studies.ts";
import { inWorld, putOn } from "./advance.ts";

const COMPLETE = "https://prolific.test/submissions/complete";
const example = path.resolve(import.meta.dirname, "../../../../studies/examples/map-task");
const GRACE = 5;

let t: TestDb;
let one: { url: string; close(): Promise<void> };
let two: { url: string; close(): Promise<void> };
const open: TestClient[] = [];

async function startCopy() {
  const server = await startServer({
    port: 0,
    databaseUrl: t.url,
    sweepMs: 100,
    refreshMs: 300,
    prolificCompleteUrl: COMPLETE,
  });
  return { url: `http://127.0.0.1:${server.port}`, close: server.close };
}

beforeAll(async () => {
  t = await withTestDb();
  one = await startCopy();
  two = await startCopy();
});
afterEach(() => {
  for (const client of open.splice(0)) client.close();
});
afterAll(async () => {
  await one.close();
  await two.close();
  await t.close();
});

interface Options {
  /** The study's rule for the others. Left out, it's the example's: `{ goTo: end-survey }`. */
  others?: "end" | "continue";
  /** Without `reports: { goTo }`, as a study frozen before step 4 is. */
  noReports?: boolean;
}

/** The map-task example, launched, with no delay on messages and a short grace period. */
async function launched(options: Options = {}) {
  const loaded = await loadStudy(example);
  if (!loaded.ok) throw new Error(loaded.problems.join(" "));
  const { reports: _reports, ...study } = withNoDelay(loaded.study);
  const checked = parseStudy({
    ...study,
    ...(options.noReports ? {} : { reports: loaded.study.reports }),
    name: `goto-${randomUUID()}`,
    dropout: { graceSeconds: GRACE, others: options.others ?? loaded.study.dropout.others },
  });
  if (!checked.ok) throw new Error(checked.problems.join(" "));
  const version = await importStudy(t.db, checked.study, await testTeam(t.db));
  const launch = await launchStudy(t.db, { ...version, by: "a test" });
  if (launch.status !== "launched") throw new Error("expected a launch");
  return { ...launch, study: checked.study };
}

async function arrive(copy: { url: string }, code: string) {
  const id = `pid-${randomUUID()}`;
  const entered = await enterByStudy(copy.url, code, undefined, { pid: id });
  if (entered.status !== 200) throw new Error(`Entering was refused (${entered.status}).`);
  const { session } = entered.body as EnteredBody;
  const client = await connectWithSession(copy.url, session);
  open.push(client);
  return { client, id, session };
}

type Person = Awaited<ReturnType<typeof arrive>> & { seatId: string };

interface Pair {
  study: StudyDefinition;
  codes: Record<string, string>;
  worldId: string;
  a: Person;
  b: Person;
}

/** Two people, matched, past consent, the partner page, the telling and the check, in practice. */
async function inPractice(options: Options = {}): Promise<Pair> {
  const l = await launched(options);
  const a = await arrive(one, l.code);
  const b = await arrive(two, l.code);
  for (const person of [a, b]) await pastConsent(person.client);
  for (const stage of ["partner", "channel-1"]) {
    for (const person of [a, b]) {
      await person.client.waitForStage(stage, 5000);
      person.client.continueFrom(stage);
    }
  }
  for (const person of [a, b]) await person.client.passCheck("check-1", ["both"], 5000, "round-0");
  for (const person of [a, b]) {
    await person.client.waitForStage("round-0", 5000);
    await vi.waitFor(() => expect(person.client.flow.view.kind).toBe("activity"));
  }
  const seated = async (person: typeof a): Promise<Person> => {
    const [row] = await t.db
      .select({ seatId: participants.seatId })
      .from(participants)
      .where(eq(participants.externalId, person.id));
    if (!row?.seatId) throw new Error("expected a seat");
    return { ...person, seatId: row.seatId };
  };
  const [seatA, seatB] = [await seated(a), await seated(b)];
  const [seat] = await t.db.select().from(seats).where(eq(seats.id, seatA.seatId));
  if (!seat) throw new Error("expected a world");
  return { study: l.study, codes: l.codes, worldId: seat.worldId, a: seatA, b: seatB };
}

/**
 * Ends the practice round by Finish, then puts both seats straight on a later round, the way the
 * server puts a seat on any stage. Going through every round in between would only be slower.
 */
async function inRound(pair: Pair, key: string) {
  await onStage(pair, key);
  for (const person of [pair.a, pair.b]) {
    await vi.waitFor(() => expect(person.client.flow.view.kind).toBe("activity"));
  }
}

/** Ends the practice round by Finish, then puts both seats straight on a later stage. */
async function onStage(pair: Pair, key: string) {
  roleOf(pair).client.finish("round-0");
  for (const person of [pair.a, pair.b]) await person.client.waitForStage("privacy", 5000);
  for (const person of [pair.a, pair.b]) {
    await inWorld(t.db, person.seatId, async (tx, place) => {
      const stage = place.study.flow.find((candidate) => candidate.key === key);
      if (!stage) throw new Error(`expected the stage ${key}`);
      await putOn(tx, place, stage);
    });
  }
  for (const person of [pair.a, pair.b]) await person.client.waitForStage(key, 5000);
}

/** The one of the pair who can press Finish in the practice round. */
function roleOf(pair: Pair): Person {
  const view = pair.a.client.flow.view;
  return view.kind === "activity" && view.role === "follower" ? pair.a : pair.b;
}

const person = async (id: string) => {
  const [found] = await t.db.select().from(participants).where(eq(participants.externalId, id));
  if (!found) throw new Error("expected a participant");
  return found;
};

/** Makes it look as if someone has been away for this long. They must already be away. */
async function awayFor(id: string, seconds: number) {
  await vi.waitFor(async () => expect((await person(id)).awaySince).toBeInstanceOf(Date), {
    timeout: 5000,
  });
  await t.db
    .update(participants)
    .set({ awaySince: sql`clock_timestamp() - ${`${seconds} seconds`}::interval` })
    .where(and(eq(participants.externalId, id), isNotNull(participants.awaySince)));
}

const movesOf = (worldId: string) =>
  t.db
    .select()
    .from(events)
    .where(and(eq(events.worldId, worldId), eq(events.type, "seat.moved")))
    .orderBy(events.id);

const runOf = async (worldId: string, stage: string) => {
  const [row] = await t.db
    .select()
    .from(activityRuns)
    .where(and(eq(activityRuns.worldId, worldId), eq(activityRuns.stageKey, stage)));
  return row;
};

/** The keys of the stages strictly between two, in the flow's order. */
function between(study: StudyDefinition, from: string, to: string): string[] {
  const keys = study.flow.map((stage) => stage.key);
  return keys.slice(keys.indexOf(from) + 1, keys.indexOf(to));
}

const reportedFor = (clientId: string) => (message: ServerMessage) =>
  message.type === "reported" && message.clientId === clientId;

/** Sends a report and returns its client id. */
function reportFrom(client: TestClient, text: string): string {
  const clientId = randomUUID();
  client.sendRaw({ type: "report", clientId, text });
  return clientId;
}

const settle = () => new Promise((resolve) => setTimeout(resolve, 700));

test("a dropout in round 2 sends the one who stayed to the end survey, and they finish", async () => {
  const pair = await inPractice();
  await inRound(pair, "round-2");
  pair.b.client.close();
  await awayFor(pair.b.id, GRACE + 1);

  const flow = await pair.a.client.waitForStage("end-survey", 5000);
  expect(flow.notice).toBe("partner-left");
  expect(flow.view.kind).toBe("questions");
  // Nobody's waited for now: the one who stayed isn't told their partner is away or gone.
  expect(flow.partner).toEqual({ state: "here" });
  expect((await person(pair.b.id)).ending).toBe("dropped");
  expect((await person(pair.a.id)).ending).toBeNull();
  expect(await runOf(pair.worldId, "round-2")).toMatchObject({ endReason: "dropout" });

  const moves = await movesOf(pair.worldId);
  expect(moves).toHaveLength(1);
  expect(moves[0]).toMatchObject({ seatId: pair.a.seatId });
  const skipped = between(pair.study, "round-2", "end-survey");
  expect(skipped).toEqual(expect.arrayContaining(["round-3", "check-2", "judge-4"]));
  expect(moves[0]?.payload).toEqual({
    from: "round-2",
    to: "end-survey",
    because: "partner-left",
    skipped,
  });

  // The notice goes once they leave the stage they were sent to. The debrief comes after the
  // end survey, so they still see it.
  pair.a.client.answer("end-survey", MAP_TASK_ANSWERS.end);
  const debrief = await pair.a.client.waitForStage("debrief", 5000);
  expect(debrief.notice).toBeNull();
  pair.a.client.continueFrom("debrief");
  // Then what the partner left, which is nothing.
  const held = await pair.a.client.waitForStage("from-partner", 5000);
  expect(held.view).toMatchObject({ kind: "held", items: [] });
  pair.a.client.continueFrom("from-partner");
  const done = await pair.a.client.waitForStage("done", 5000);
  expect(done.view).toMatchObject({
    kind: "end",
    ending: "finished",
    completion: { code: pair.codes.finished },
  });
  expect((await person(pair.a.id)).ending).toBe("finished");
});

test("a dropout during practice sends the one who stayed to the end survey, not round 1", async () => {
  const pair = await inPractice();
  pair.b.client.close();
  await awayFor(pair.b.id, GRACE + 1);

  const flow = await pair.a.client.waitForStage("end-survey", 5000);
  expect(flow.notice).toBe("partner-left");
  expect(await runOf(pair.worldId, "round-1")).toBeUndefined();
  expect(await runOf(pair.worldId, "round-0")).toMatchObject({ endReason: "dropout" });
  const [moved] = await movesOf(pair.worldId);
  expect(moved?.payload).toMatchObject({
    from: "round-0",
    to: "end-survey",
    skipped: expect.arrayContaining(["privacy", "round-1", "round-4"]),
  });
});

test("someone sent on to the end survey isn't dropped for being away there", async () => {
  const pair = await inPractice();
  pair.b.client.close();
  await awayFor(pair.b.id, GRACE + 1);
  await pair.a.client.waitForStage("end-survey", 5000);

  pair.a.client.close();
  await awayFor(pair.a.id, GRACE + 10);
  await settle();
  expect((await person(pair.a.id)).ending).toBeNull();
});

test("a report in round 3 ends the chat for both, and neither is told who reported", async () => {
  const pair = await inPractice();
  await inRound(pair, "round-3");
  const ready = pair.b.client.others.findLast((message) => message.type === "ready");
  expect(ready).toMatchObject({
    reportEndsChat: true,
    texts: { chatEnded: "The chat has ended." },
  });
  const before = pair.b.client.frames.length;

  const sent = reportFrom(pair.a.client, "My partner was unkind.");
  await pair.a.client.waitForOther(reportedFor(sent), 5000);

  const mine = await pair.a.client.waitForStage("end-survey", 5000);
  const theirs = await pair.b.client.waitForStage("end-survey", 5000);
  expect(mine.notice).toBe("chat-ended");
  expect(theirs.notice).toBe("chat-ended");
  // Everything the partner was sent since says nothing of a report.
  const since = pair.b.client.frames.slice(before).join("\n");
  expect(since.toLowerCase()).not.toContain("report");
  expect(since).not.toContain("unkind");

  expect(await runOf(pair.worldId, "round-3")).toMatchObject({ endReason: "report" });
  const moves = await movesOf(pair.worldId);
  expect(moves.map((move) => move.seatId).toSorted()).toEqual(
    [pair.a.seatId, pair.b.seatId].toSorted(),
  );
  for (const move of moves) {
    expect(move.payload).toMatchObject({ from: "round-3", to: "end-survey", because: "reported" });
  }
  const ended = await t.db
    .select()
    .from(events)
    .where(and(eq(events.worldId, pair.worldId), eq(events.type, "activity.ended")));
  expect(ended.map((event) => event.payload)).toContainEqual({
    stage: "round-3",
    reason: "report",
  });
  expect(await t.db.$count(reports, eq(reports.worldId, pair.worldId))).toBe(1);
});

test("both reporting at the same moment moves each seat once", async () => {
  const pair = await inPractice();
  const first = reportFrom(pair.a.client, "One.");
  await new Promise((resolve) => setTimeout(resolve, 20));
  const second = reportFrom(pair.b.client, "Two.");
  await pair.a.client.waitForOther(reportedFor(first), 5000);
  await pair.b.client.waitForOther(reportedFor(second), 5000);

  for (const person of [pair.a, pair.b]) {
    const flow = await person.client.waitForStage("end-survey", 5000);
    expect(flow.notice).toBe("chat-ended");
  }
  await settle();
  const moves = await movesOf(pair.worldId);
  expect(moves.map((move) => move.seatId).toSorted()).toEqual(
    [pair.a.seatId, pair.b.seatId].toSorted(),
  );
  expect(await t.db.$count(reports, eq(reports.worldId, pair.worldId))).toBe(2);
  const ended = await t.db
    .select()
    .from(events)
    .where(and(eq(events.worldId, pair.worldId), eq(events.type, "activity.ended")));
  expect(ended).toHaveLength(1);
});

test("a report while the partner is away, inside the grace period, moves both once", async () => {
  const pair = await inPractice();
  pair.b.client.close();
  await vi.waitFor(async () => expect((await person(pair.b.id)).awaySince).toBeInstanceOf(Date), {
    timeout: 5000,
  });
  const sent = reportFrom(pair.a.client, "They went quiet.");
  await pair.a.client.waitForOther(reportedFor(sent), 5000);
  await pair.a.client.waitForStage("end-survey", 5000);
  await vi.waitFor(async () => expect(await movesOf(pair.worldId)).toHaveLength(2));

  // The grace period then runs out where they were both sent: there's no chat ahead, so the
  // partner isn't dropped, and nobody is moved again.
  await awayFor(pair.b.id, GRACE + 1);
  await settle();
  expect((await person(pair.b.id)).ending).toBeNull();
  const moves = await movesOf(pair.worldId);
  expect(moves.map((move) => move.seatId).toSorted()).toEqual(
    [pair.a.seatId, pair.b.seatId].toSorted(),
  );
  for (const move of moves) expect(move.payload).toMatchObject({ because: "reported" });
});

test("a report after the partner was dropped moves nobody again", async () => {
  const pair = await inPractice();
  pair.b.client.close();
  await awayFor(pair.b.id, GRACE + 1);
  await pair.a.client.waitForStage("end-survey", 5000);
  expect((await person(pair.b.id)).ending).toBe("dropped");

  const sent = reportFrom(pair.a.client, "They went quiet.");
  await pair.a.client.waitForOther(reportedFor(sent), 5000);
  await settle();
  const moves = await movesOf(pair.worldId);
  expect(moves).toHaveLength(1);
  expect(moves[0]).toMatchObject({ seatId: pair.a.seatId });
  expect(moves[0]?.payload).toMatchObject({ because: "partner-left" });
  expect(pair.a.client.flow.notice).toBe("partner-left");
  expect(await t.db.$count(reports, eq(reports.worldId, pair.worldId))).toBe(1);
});

for (const [stage, kind] of [
  ["check-2", "check"],
  ["channel-2", "page"],
] as const) {
  test(`a dropout while on ${stage} (a ${kind}) sends the one who stayed on, and they finish`, async () => {
    const pair = await inPractice();
    await onStage(pair, stage);
    expect(pair.a.client.flow.view.kind).toBe(kind);
    pair.b.client.close();
    await awayFor(pair.b.id, GRACE + 1);

    const flow = await pair.a.client.waitForStage("end-survey", 5000);
    expect(flow.notice).toBe("partner-left");
    const [moved] = await movesOf(pair.worldId);
    expect(moved?.payload).toMatchObject({ from: stage, to: "end-survey" });
    pair.a.client.answer("end-survey", MAP_TASK_ANSWERS.end);
    await pair.a.client.waitForStage("debrief", 5000);
    pair.a.client.continueFrom("debrief");
    await pair.a.client.waitForStage("from-partner", 5000);
    pair.a.client.continueFrom("from-partner");
    const done = await pair.a.client.waitForStage("done", 5000);
    expect(done.view).toMatchObject({
      ending: "finished",
      completion: { code: pair.codes.finished },
    });
  });
}

test("a report on the score screen, which isn't a chat, is only recorded", async () => {
  const pair = await inPractice();
  await inRound(pair, "round-1");
  const follower = roleOf(pair);
  follower.client.finish("round-1");
  for (const person of [pair.a, pair.b]) {
    await person.client.waitForStage("change-1", 5000);
    person.client.answer("change-1", MAP_TASK_ANSWERS.change);
  }
  for (const person of [pair.a, pair.b]) await person.client.waitForStage("score-1", 5000);

  const sent = reportFrom(pair.a.client, "Not a chat.");
  await pair.a.client.waitForOther(reportedFor(sent), 5000);
  await settle();
  expect(pair.a.client.flow.view.key).toBe("score-1");
  expect(pair.b.client.flow.view.key).toBe("score-1");
  expect(pair.a.client.flow.notice).toBeNull();
  expect(await movesOf(pair.worldId)).toEqual([]);
  expect(await t.db.$count(reports, eq(reports.worldId, pair.worldId))).toBe(1);
});

test("in a study whose reports don't end the chat, a report is only recorded", async () => {
  const pair = await inPractice({ noReports: true });
  const ready = pair.a.client.others.findLast((message) => message.type === "ready");
  expect(ready).toMatchObject({ reportEndsChat: false });
  const sent = reportFrom(pair.a.client, "Recorded only.");
  await pair.a.client.waitForOther(reportedFor(sent), 5000);
  await settle();
  expect(pair.a.client.flow.view.key).toBe("round-0");
  expect(pair.b.client.flow.view.key).toBe("round-0");
  expect(await movesOf(pair.worldId)).toEqual([]);
  expect(await runOf(pair.worldId, "round-0")).toMatchObject({ endedAt: null });
});

test("with others: end, the one who stayed is ended as before, and nobody is moved", async () => {
  const pair = await inPractice({ others: "end" });
  pair.b.client.close();
  await awayFor(pair.b.id, GRACE + 1);
  await vi.waitFor(() => expect(pair.a.client.flow.view.kind).toBe("end"), { timeout: 5000 });
  expect((await person(pair.a.id)).ending).toBe("partner-left");
  expect(pair.a.client.flow.notice).toBeNull();
  expect(await movesOf(pair.worldId)).toEqual([]);
  expect(await runOf(pair.worldId, "round-0")).toMatchObject({ endReason: "dropout" });
});

test("with others: continue, the one who stayed carries on in the round, and nobody is moved", async () => {
  const pair = await inPractice({ others: "continue" });
  pair.b.client.close();
  await awayFor(pair.b.id, GRACE + 1);
  await vi.waitFor(() => expect(pair.a.client.flow.partner).toEqual({ state: "gone" }), {
    timeout: 5000,
  });
  expect(pair.a.client.flow.view.key).toBe("round-0");
  expect(pair.a.client.flow.notice).toBeNull();
  expect((await person(pair.a.id)).ending).toBeNull();
  expect(await movesOf(pair.worldId)).toEqual([]);
});
