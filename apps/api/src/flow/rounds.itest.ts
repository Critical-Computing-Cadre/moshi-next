import path from "node:path";
import { cells, mapFor, type ServerMessage, type StudyDefinition } from "@eutropia/core";
import {
  activityRuns,
  events,
  importStudy,
  launchStudy,
  participants,
  rounds,
  seats,
  strokes,
  worlds,
} from "@eutropia/db";
import { type TestDb, testTeam, withTestDb } from "@eutropia/db/testing";
import { loadStudy, parseStudy } from "@eutropia/study-files";
import { finalPath, type Point, type Stroke, scoreMap } from "@eutropia/tasks";
import { and, eq, isNull } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, expect, test, vi } from "vitest";
import { startServer } from "../server.ts";
import {
  connectWithSession,
  type EnteredBody,
  enterByStudy,
  type TestClient,
} from "../test-client.ts";
import { MAP_TASK_ANSWERS, pastConsent, withNoDelay } from "../test-studies.ts";
import { MAX_POINTS_PER_ROUND, MAX_STROKES_PER_ROUND, saveStroke } from "./rounds.ts";

const COMPLETE = "https://prolific.test/submissions/complete";
const example = path.resolve(import.meta.dirname, "../../../../studies/examples/map-task");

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

/**
 * The map-task example, launched, with no delay on messages. Each round lasts `seconds`, or as
 * long as `seconds` says for its key.
 */
async function launched(seconds: number | ((key: string) => number) = 60) {
  const loaded = await loadStudy(example);
  if (!loaded.ok) throw new Error(loaded.problems.join(" "));
  const checked = parseStudy({
    ...withNoDelay(loaded.study),
    name: `map-task-${crypto.randomUUID()}`,
    flow: loaded.study.flow.map((stage) =>
      stage.step === "activity"
        ? { ...stage, seconds: typeof seconds === "number" ? seconds : seconds(stage.key) }
        : stage,
    ),
  });
  if (!checked.ok) throw new Error(checked.problems.join(" "));
  const version = await importStudy(t.db, checked.study, await testTeam(t.db));
  const launch = await launchStudy(t.db, { ...version, by: "a test" });
  if (launch.status !== "launched") throw new Error("expected a launch");
  return { ...launch, study: checked.study };
}

async function arrive(copy: { url: string }, code: string) {
  const id = `pid-${crypto.randomUUID()}`;
  const entered = await enterByStudy(copy.url, code, undefined, { pid: id });
  if (entered.status !== 200) throw new Error(`Entering was refused (${entered.status}).`);
  const { session } = entered.body as EnteredBody;
  const client = await connectWithSession(copy.url, session);
  open.push(client);
  return { client, id, session };
}

type Person = Awaited<ReturnType<typeof arrive>>;

interface Pair {
  study: StudyDefinition;
  worldId: string;
  /** The seat that gives first, in the practice round. */
  giver: Person;
  follower: Person;
  seatOf(person: Person): string;
}

/**
 * Two people, matched, past consent, the partner page, the telling and the check, in the practice
 * round. The check's right answer is "both" or "neither", depending on the world's cell.
 */
async function inPractice(seconds: Parameters<typeof launched>[0] = 60): Promise<Pair> {
  const l = await launched(seconds);
  const a = await arrive(one, l.code);
  const b = await arrive(two, l.code);
  for (const person of [a, b]) {
    await pastConsent(person.client);
  }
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

  const seatIds = new Map<string, string>();
  for (const person of [a, b]) {
    const [row] = await t.db
      .select({ seatId: participants.seatId })
      .from(participants)
      .where(eq(participants.externalId, person.id));
    if (!row?.seatId) throw new Error("expected a seat");
    seatIds.set(person.id, row.seatId);
  }
  const [seat] = await t.db
    .select({ worldId: seats.worldId })
    .from(seats)
    .where(eq(seats.id, seatIds.get(a.id) ?? ""));
  if (!seat) throw new Error("expected a world");
  const [world] = await t.db.select().from(worlds).where(eq(worlds.id, seat.worldId));
  const aGives = world?.firstSeat === a.client.seat;
  return {
    study: l.study,
    worldId: seat.worldId,
    giver: aGives ? a : b,
    follower: aGives ? b : a,
    seatOf: (person) => seatIds.get(person.id) ?? "",
  };
}

const activity = (client: TestClient) => {
  const { view } = client.flow;
  if (view.kind !== "activity") throw new Error(`expected an activity, on ${view.kind}`);
  return view;
};

const roundRow = async (worldId: string, stage: string) => {
  const [row] = await t.db
    .select()
    .from(rounds)
    .where(and(eq(rounds.worldId, worldId), eq(rounds.stageKey, stage)));
  return row;
};
const runOf = async (worldId: string, stage: string) => {
  const [row] = await t.db
    .select()
    .from(activityRuns)
    .where(and(eq(activityRuns.worldId, worldId), eq(activityRuns.stageKey, stage)));
  return row;
};
// In the order they were recorded. Without an order, Postgres can give them in any.
const eventsOf = (worldId: string, type: string) =>
  t.db
    .select()
    .from(events)
    .where(and(eq(events.worldId, worldId), eq(events.type, type)))
    .orderBy(events.id);
const strokesOf = (seatId: string, stage?: string) =>
  t.db
    .select()
    .from(strokes)
    .where(
      stage
        ? and(eq(strokes.seatId, seatId), eq(strokes.stageKey, stage))
        : eq(strokes.seatId, seatId),
    )
    .orderBy(strokes.id);

const failedFor = (clientId: string) => (message: ServerMessage) =>
  message.type === "error" && message.code === "failed" && message.clientId === clientId;
const savedFor = (clientId: string) => (message: ServerMessage) =>
  message.type === "saved" && message.clientId === clientId;
const failures = (client: TestClient) =>
  client.others.filter((message) => message.type === "error" && message.code === "failed").length;
const settle = () => new Promise((resolve) => setTimeout(resolve, 500));

/** A line through these points. */
const line = (...points: Point[]): Extract<Stroke, { kind: "line" }> => ({ kind: "line", points });

/** Draws a stroke and waits until it's saved. */
async function draw(client: TestClient, stage: string, stroke: Stroke, clientId?: string) {
  const id = client.stroke(stage, stroke, clientId);
  await client.waitForOther(savedFor(id), 5000);
  return id;
}

/** Ends the practice round by Finish, and takes both through the privacy page to round 1. */
async function toRoundOne(pair: Pair) {
  pair.follower.client.finish("round-0");
  for (const person of [pair.giver, pair.follower]) {
    await person.client.waitForStage("privacy", 5000);
    person.client.continueFrom("privacy");
  }
  for (const person of [pair.giver, pair.follower]) {
    await person.client.waitForStage("round-1", 5000);
    // The first to arrive waits for the other before the round starts.
    await vi.waitFor(() => expect(person.client.flow.view.kind).toBe("activity"));
  }
}

test("in the practice round, the first seat gives and the other follows and can finish", async () => {
  const pair = await inPractice();
  const giving = activity(pair.giver.client);
  const following = activity(pair.follower.client);
  const set = pair.study.tasks.map?.sets.practice;
  if (!set) throw new Error("expected the practice map");

  expect(giving.round).toEqual({ number: 0, practice: true, of: 4 });
  expect(giving.role).toBe("giver");
  expect(giving.task).toEqual({ kind: "map", map: set.giver, canDraw: false, canFinish: false });
  expect(giving.task?.map.route).toBeDefined();
  expect(giving.task?.map.finish).toBeDefined();

  expect(following.round).toEqual({ number: 0, practice: true, of: 4 });
  expect(following.role).toBe("follower");
  expect(following.task).toEqual({
    kind: "map",
    map: set.follower,
    canDraw: true,
    canFinish: true,
  });
  expect(following.task?.map.route).toBeUndefined();
  expect(following.task?.map.finish).toBeUndefined();

  const row = await roundRow(pair.worldId, "round-0");
  expect(row).toMatchObject({ number: 0, practice: true, map: "practice", endedAt: null });
  expect(row?.roles).toEqual({
    [pair.giver.client.seat ?? ""]: "giver",
    [pair.follower.client.seat ?? ""]: "follower",
  });
});

test("the follower's strokes are stored once each, and the giver is sent none of them", async () => {
  const pair = await inPractice();
  const { follower, giver } = pair;
  // On entering the round, the follower is sent their (empty) drawing.
  await follower.client.waitForOther((message) => message.type === "strokes", 5000);
  expect(follower.client.strokes.at(-1)).toEqual({ stage: "round-0", items: [] });

  const first = line([0.1, 0.85], [0.4321987, 0.6543219]);
  const again = await draw(follower.client, "round-0", first);
  await draw(follower.client, "round-0", { kind: "undo" });
  await draw(follower.client, "round-0", line([0.1, 0.85], [0.8765431, 0.2345671]));
  // The same stroke sent again, as after a lost connection, is acknowledged and stored once.
  await draw(follower.client, "round-0", first, again);

  const stored = await strokesOf(pair.seatOf(follower), "round-0");
  expect(stored.map((stroke) => stroke.kind)).toEqual(["line", "undo", "line"]);
  expect(stored[0]?.points).toEqual(first.points);
  expect(stored[1]?.points).toEqual([]);
  const saved = await eventsOf(pair.worldId, "stroke.saved");
  expect(saved.map((event) => event.payload)).toEqual([
    { stage: "round-0", kind: "line" },
    { stage: "round-0", kind: "undo" },
    { stage: "round-0", kind: "line" },
  ]);

  await settle();
  expect(giver.client.strokes).toEqual([]);
  for (const frame of giver.client.frames) {
    expect(frame).not.toContain('"strokes"');
    expect(frame).not.toContain("0.4321987");
    expect(frame).not.toContain("0.8765431");
  }
});

test("a stroke from the giver, for another round, or after the round ended stores nothing", async () => {
  const pair = await inPractice();
  const { follower, giver } = pair;

  const fromGiver = giver.client.stroke("round-0", line([0.2, 0.2], [0.3, 0.3]));
  await giver.client.waitForOther(failedFor(fromGiver), 5000);
  const ahead = follower.client.stroke("round-1", line([0.2, 0.2], [0.3, 0.3]));
  await follower.client.waitForOther(failedFor(ahead), 5000);

  await toRoundOne(pair);
  const late = follower.client.stroke("round-0", line([0.2, 0.2], [0.3, 0.3]));
  await follower.client.waitForOther(failedFor(late), 5000);

  expect(await strokesOf(pair.seatOf(giver))).toEqual([]);
  expect(await strokesOf(pair.seatOf(follower))).toEqual([]);
});

test("a round takes no more than its limit of strokes from a seat", async () => {
  const pair = await inPractice();
  const seatId = pair.seatOf(pair.follower);
  for (let n = 0; n < MAX_STROKES_PER_ROUND; n++) {
    await saveStroke(t.db, seatId, "round-0", `limit-${seatId}-${n}`, { kind: "undo" });
  }
  await expect(
    saveStroke(t.db, seatId, "round-0", `limit-${seatId}-over`, { kind: "undo" }),
  ).rejects.toThrow();
  expect(await strokesOf(seatId, "round-0")).toHaveLength(MAX_STROKES_PER_ROUND);
});

test("a round takes no more than its limit of points from a seat", async () => {
  const pair = await inPractice();
  const seatId = pair.seatOf(pair.follower);
  const longLine = (length: number) =>
    line(...Array.from({ length }, (_, n): Point => [0.5, n / length]));
  const full = Math.floor(MAX_POINTS_PER_ROUND / 2000);
  // Lines of 2,000 points, up to the limit exactly.
  for (let n = 0; n < full; n++) {
    await saveStroke(t.db, seatId, "round-0", `points-${seatId}-${n}`, longLine(2000));
  }
  await expect(
    saveStroke(t.db, seatId, "round-0", `points-${seatId}-over`, longLine(1)),
  ).rejects.toThrow();
  expect(await strokesOf(seatId, "round-0")).toHaveLength(full);
  // A stroke with no points still fits, as undo does.
  await saveStroke(t.db, seatId, "round-0", `points-${seatId}-undo`, { kind: "undo" });
  expect(await strokesOf(seatId, "round-0")).toHaveLength(full + 1);
});

test("the follower's Finish ends the round once for both, and later presses change nothing", async () => {
  const pair = await inPractice();
  const { follower, giver } = pair;

  // The giver can't finish.
  giver.client.finish("round-0");
  await vi.waitFor(() => expect(failures(giver.client)).toBe(1));
  expect((await runOf(pair.worldId, "round-0"))?.endedAt).toBeNull();
  expect(giver.client.flow.view.key).toBe("round-0");

  follower.client.finish("round-0");
  for (const person of [giver, follower]) await person.client.waitForStage("privacy", 5000);
  const run = await runOf(pair.worldId, "round-0");
  expect(run?.endReason).toBe("finish");
  const row = await roundRow(pair.worldId, "round-0");
  expect(row?.endReason).toBe("finish");
  expect(row?.endedAt?.getTime()).toBe(run?.endedAt?.getTime());

  // Pressed again, by either of them: nothing changes.
  follower.client.finish("round-0");
  giver.client.finish("round-0");
  await vi.waitFor(() => expect(failures(follower.client)).toBe(1));
  await vi.waitFor(() => expect(failures(giver.client)).toBe(2));
  expect(await eventsOf(pair.worldId, "activity.ended")).toHaveLength(1);
  expect(await eventsOf(pair.worldId, "round.scored")).toHaveLength(1);
  expect((await runOf(pair.worldId, "round-0"))?.endedAt?.getTime()).toBe(run?.endedAt?.getTime());
  expect(follower.client.flow.view.key).toBe("privacy");
});

test("the timer ends a round with reason timer, and it's scored", async () => {
  // Only round 1 is short. The practice round, where the drawing has to be taken, has time to
  // spare however slow the machine is.
  const pair = await inPractice((key) => (key === "round-1" ? 2 : 30));
  await draw(pair.follower.client, "round-0", line([0.1, 0.85], [0.4, 0.65], [0.85, 0.2]));
  await toRoundOne(pair);
  // Round 1 runs out its two seconds, with nothing drawn.
  for (const person of [pair.giver, pair.follower]) {
    await person.client.waitForStage("change-1", 6000);
  }
  expect((await runOf(pair.worldId, "round-1"))?.endReason).toBe("timer");
  const practice = await roundRow(pair.worldId, "round-0");
  expect(practice).toMatchObject({ endReason: "finish", reached: true });
  const row = await roundRow(pair.worldId, "round-1");
  expect(row).toMatchObject({ endReason: "timer", reached: false, deviationPct: null });
  const scored = await eventsOf(pair.worldId, "round.scored");
  expect(scored.map((event) => event.payload)).toEqual([
    { stage: "round-0", reached: true, deviationPct: practice?.deviationPct },
    { stage: "round-1", reached: false, deviationPct: null },
  ]);
  expect(await eventsOf(pair.worldId, "activity.ended")).toMatchObject([
    { payload: { stage: "round-0", reason: "finish" } },
    { payload: { stage: "round-1", reason: "timer" } },
  ]);
});

test("roles swap in round 1, whose map is the cell's", async () => {
  const pair = await inPractice();
  await toRoundOne(pair);
  // Round 1: the one who followed in practice gives.
  expect(activity(pair.follower.client).role).toBe("giver");
  expect(activity(pair.follower.client).task?.canFinish).toBe(false);
  expect(activity(pair.giver.client).role).toBe("follower");
  expect(activity(pair.giver.client).task?.canDraw).toBe(true);
  expect(activity(pair.giver.client).round).toEqual({ number: 1, practice: false, of: 4 });

  const [world] = await t.db.select().from(worlds).where(eq(worlds.id, pair.worldId));
  const cell = cells(pair.study).find((known) => known.key === world?.cellKey);
  const stage = pair.study.flow.find((candidate) => candidate.key === "round-1");
  if (!cell || !stage) throw new Error("expected the cell and the round");
  const map = mapFor(pair.study, cell, stage);
  const row = await roundRow(pair.worldId, "round-1");
  expect(row?.map).toBe(map);
  expect(row?.number).toBe(1);
  const set = pair.study.tasks.map?.sets[map];
  expect(activity(pair.follower.client).task?.map).toEqual(set?.giver);
  expect(activity(pair.giver.client).task?.map).toEqual(set?.follower);
});

test("the score screen is the same for both and is the drawing's score", async () => {
  const pair = await inPractice();
  await toRoundOne(pair);
  // In round 1 the practice round's giver draws.
  const drawer = pair.giver.client;
  const drawn: Stroke[] = [
    line([0.5, 0.5], [0.6, 0.6]),
    { kind: "clear" },
    line([0.08, 0.9], [0.3, 0.7]),
    line([0.3, 0.7], [0.5, 0.5]),
    line([0.9, 0.9], [0.95, 0.95]),
    { kind: "undo" },
  ];
  for (const stroke of drawn) await draw(drawer, "round-1", stroke);
  drawer.finish("round-1");

  for (const person of [pair.giver, pair.follower]) {
    await person.client.waitForStage("change-1", 5000);
    person.client.answer("change-1", MAP_TASK_ANSWERS.change);
  }
  for (const person of [pair.giver, pair.follower]) {
    await person.client.waitForStage("score-1", 5000);
  }
  const row = await roundRow(pair.worldId, "round-1");
  const set = pair.study.tasks.map?.sets[row?.map ?? ""];
  if (!set) throw new Error("expected round 1's map");
  const expected = scoreMap(finalPath(drawn), set.giver);
  const shown = pair.giver.client.flow.view;
  expect(shown).toEqual(pair.follower.client.flow.view);
  expect(shown).toMatchObject({ key: "score-1", kind: "score", round: 1 });
  if (shown.kind !== "score") throw new Error("expected the score");
  expect(Object.keys(shown).toSorted()).toEqual(
    ["deviationPct", "key", "kind", "of", "reached", "round", "rounds", "step"].toSorted(),
  );
  expect(shown.reached).toBe(expected.reached);
  expect(shown.deviationPct).toBeCloseTo(expected.deviationPct ?? Number.NaN, 6);

  // Each goes on from the score in their own time.
  pair.follower.client.continueFrom("score-1");
  await pair.follower.client.waitForStage("judge-1", 5000);
  expect(pair.giver.client.flow.view.key).toBe("score-1");
});

test("a follower who reconnects mid-round gets their strokes back, and the giver none", async () => {
  const pair = await inPractice();
  const drawn = [line([0.1, 0.85], [0.2, 0.8]), line([0.2, 0.8], [0.3, 0.7])];
  for (const stroke of drawn) await draw(pair.follower.client, "round-0", stroke);

  pair.follower.client.close();
  const back = await connectWithSession(two.url, pair.follower.session);
  open.push(back);
  await back.waitForOther((message) => message.type === "strokes", 5000);
  expect(back.strokes).toEqual([{ stage: "round-0", items: drawn }]);
  expect(activity(back).task?.canDraw).toBe(true);

  pair.giver.client.close();
  const giverBack = await connectWithSession(one.url, pair.giver.session);
  open.push(giverBack);
  await settle();
  expect(giverBack.strokes).toEqual([]);
  for (const frame of giverBack.frames) expect(frame).not.toContain('"strokes"');
});

test("a message's delivery carries its round's stage", async () => {
  const pair = await inPractice();
  await pair.giver.client.send("Start at the barn.");
  const [item] = await pair.follower.client.waitForItems(1, 5000);
  expect(item?.delivery.stage).toBe("round-0");
});

test("someone leaving mid-round ends the run and scores it, and leaves nothing open", async () => {
  const pair = await inPractice();
  await draw(pair.follower.client, "round-0", line([0.1, 0.85], [0.4, 0.65]));
  pair.giver.client.sendRaw({ type: "leave" });

  await vi.waitFor(async () => {
    expect((await runOf(pair.worldId, "round-0"))?.endReason).toBe("dropout");
  });
  const row = await roundRow(pair.worldId, "round-0");
  expect(row).toMatchObject({ endReason: "dropout", reached: false });
  expect(row?.endedAt).toBeInstanceOf(Date);
  expect(row?.deviationPct).not.toBeNull();
  expect(await eventsOf(pair.worldId, "round.scored")).toHaveLength(1);

  const stillOpen = await t.db
    .select()
    .from(rounds)
    .where(and(eq(rounds.worldId, pair.worldId), isNull(rounds.endedAt)));
  expect(stillOpen).toEqual([]);
  const runsOpen = await t.db
    .select()
    .from(activityRuns)
    .where(and(eq(activityRuns.worldId, pair.worldId), isNull(activityRuns.endedAt)));
  expect(runsOpen).toEqual([]);
  // The study's rule: the partner goes on to the end survey.
  await pair.follower.client.waitForStage("end-survey", 5000);
});
