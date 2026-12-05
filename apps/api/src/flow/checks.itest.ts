import path from "node:path";
import type { FlowView, ServerMessage, StudyDefinition } from "@eutropia/core";
import {
  checkTries,
  createWorld,
  events,
  importStudy,
  launches,
  launchStudy,
  participants,
  seats,
  worlds,
} from "@eutropia/db";
import { type TestDb, testTeam, withTestDb } from "@eutropia/db/testing";
import { loadStudy, parseStudy } from "@eutropia/study-files";
import { and, eq } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, expect, test, vi } from "vitest";
import { monitor } from "../admin/monitor.ts";
import { placeOf } from "../place.ts";
import { startServer } from "../server.ts";
import {
  connectWithSession,
  type EnteredBody,
  enterByStudy,
  type TestClient,
} from "../test-client.ts";
import { pastConsent, withNoDelay } from "../test-studies.ts";
import { inWorld, putOn } from "./advance.ts";
import { viewOf } from "./view.ts";

const example = path.resolve(import.meta.dirname, "../../../../studies/examples/map-task");

let t: TestDb;
let one: { url: string; close(): Promise<void> };
const open: TestClient[] = [];

beforeAll(async () => {
  t = await withTestDb();
  const server = await startServer({ port: 0, databaseUrl: t.url, sweepMs: 100 });
  one = { url: `http://127.0.0.1:${server.port}`, close: server.close };
});
afterEach(() => {
  for (const client of open.splice(0)) client.close();
});
afterAll(async () => {
  await one.close();
  await t.close();
});

/** The map-task example, launched, with one world made in `cell`. */
async function mapWorld(cell: string) {
  const loaded = await loadStudy(example);
  if (!loaded.ok) throw new Error(loaded.problems.join(" "));
  const checked = parseStudy({
    ...withNoDelay(loaded.study),
    name: `map-task-${crypto.randomUUID()}`,
  });
  if (!checked.ok) throw new Error(checked.problems.join(" "));
  const study = checked.study;
  const version = await importStudy(t.db, study, await testTeam(t.db));
  const launch = await launchStudy(t.db, { ...version, by: "a test" });
  if (launch.status !== "launched") throw new Error("expected a launch");
  const made = await createWorld(t.db, version.versionId, {
    launchId: launch.launchId,
    position: 1,
    cell: { key: cell, levels: {} },
  });
  const seatOf = (key: string) => {
    const seat = made.seats.find((candidate) => candidate.key === key);
    if (!seat) throw new Error(`expected the seat ${key}`);
    return seat;
  };
  return { study, launchId: launch.launchId, worldId: made.worldId, seatOf };
}

type World = Awaited<ReturnType<typeof mapWorld>>;

/** Swaps a seat's link for a session, as the app does. */
async function sessionFor(token: string): Promise<string> {
  const response = await fetch(`${one.url}/enter`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ link: token }),
  });
  if (!response.ok) throw new Error(`The link was refused (${response.status}).`);
  return ((await response.json()) as { session: string }).session;
}

async function join(session: string) {
  const client = await connectWithSession(one.url, session);
  open.push(client);
  return client;
}

/** Seat a's person, through consent and the partner page, on the telling before the practice. */
async function atTelling(w: World) {
  const session = await sessionFor(w.seatOf("a").token);
  const client = await join(session);
  await pastConsent(client);
  await client.waitForStage("partner", 5000);
  client.continueFrom("partner");
  await client.waitForStage("channel-1", 5000);
  return { client, session };
}

/** Seat a's person on the first check. */
async function atCheck(w: World) {
  const at = await atTelling(w);
  at.client.continueFrom("channel-1");
  await at.client.waitForStage("check-1", 5000);
  return at;
}

const checkView = (client: TestClient) => {
  const { view } = client.flow;
  if (view.kind !== "check") throw new Error(`expected a check, on ${view.kind}`);
  return view;
};

const triesOf = (seatId: string) =>
  t.db.select().from(checkTries).where(eq(checkTries.seatId, seatId)).orderBy(checkTries.try);

const errors = (client: TestClient) =>
  client.others.filter((message: ServerMessage) => message.type === "error");
const settle = () => new Promise((resolve) => setTimeout(resolve, 500));

function stateOf(study: StudyDefinition, name: string) {
  const state = study.channels.find((channel) => channel.key === "main")?.states[name];
  if (!state) throw new Error(`expected the state ${name}`);
  return state;
}

/** What a seat would be shown on a stage, by key. */
async function shownOn(w: World, stageKey: string): Promise<FlowView> {
  const place = await placeOf(t.db, w.seatOf("a").seatId);
  const stage = place.study.flow.find((candidate) => candidate.key === stageKey);
  if (!stage) throw new Error(`expected the stage ${stageKey}`);
  return viewOf(place, stage);
}

const firstParagraph = (blocks: Extract<FlowView, { kind: "page" }>) =>
  blocks.blocks.find((block) => block.kind === "paragraph");

test("the telling before the practice describes the cell's first state", async () => {
  const rewriterFirst = await mapWorld("a-1");
  const { client } = await atTelling(rewriterFirst);
  const told = client.flow.view;
  if (told.kind !== "page") throw new Error(`expected a page, on ${told.kind}`);
  expect(told).toMatchObject({ key: "channel-1", button: "Continue", decline: null });
  expect(told.blocks).toEqual(stateOf(rewriterFirst.study, "rewriter").telling);
  expect(JSON.stringify(firstParagraph(told))).toContain("AI rewriter, which may reword");

  // A plain-first cell is told about plain, not the first state the channel lists.
  const plainFirst = await mapWorld("c-1");
  const shown = await shownOn(plainFirst, "channel-1");
  if (shown.kind !== "page") throw new Error(`expected a page, on ${shown.kind}`);
  expect(shown.blocks).toEqual(stateOf(plainFirst.study, "plain").telling);
  expect(JSON.stringify(firstParagraph(shown))).toContain("delivered as typed");

  // It's left by Continue, as a page is.
  client.continueFrom("channel-1");
  await client.waitForStage("check-1", 5000);
});

test("the telling before round 3 announces the state the cell changes to", async () => {
  const rewriterFirst = await mapWorld("a-1");
  const announced = await shownOn(rewriterFirst, "channel-2");
  if (announced.kind !== "page") throw new Error(`expected a page, on ${announced.kind}`);
  expect(announced.blocks).toEqual(stateOf(rewriterFirst.study, "plain").announcement);

  const plainFirst = await mapWorld("c-1");
  const other = await shownOn(plainFirst, "channel-2");
  if (other.kind !== "page") throw new Error(`expected a page, on ${other.kind}`);
  expect(other.blocks).toEqual(stateOf(plainFirst.study, "rewriter").announcement);
});

test("the check before round 3 is about the state the cell changes to", async () => {
  const plainFirst = await mapWorld("c-1");
  const view = await shownOn(plainFirst, "check-2");
  expect(view).toMatchObject({ kind: "check", triesLeft: 2, last: null, answer: null });
  // Never the state's key, its claims or its mediators.
  expect(JSON.stringify(view)).not.toMatch(/rewriter"|plain"|claims|mediators/);

  // Its answer, once the tries run out, is the rewriter's, which the cell changes to.
  const place = await placeOf(t.db, plainFirst.seatOf("a").seatId);
  const stage = place.study.flow.find((candidate) => candidate.key === "check-2");
  if (!stage) throw new Error("expected the check");
  const wrong = [
    { option: "neither", correct: false },
    { option: "mine", correct: false },
  ];
  expect(viewOf(place, stage, null, null, undefined, null, wrong)).toMatchObject({
    triesLeft: 0,
    answer: "both",
  });
});

test("the right answer moves on after one try, and is kept with its state", async () => {
  const w = await mapWorld("a-1");
  const { client } = await atCheck(w);
  expect(checkView(client)).toMatchObject({
    text: "Right now, whose messages can the AI rewriter change?",
    options: [
      { key: "mine", text: "Only mine" },
      { key: "theirs", text: "Only my partner's" },
      { key: "both", text: "Both" },
      { key: "neither", text: "Neither" },
    ],
    tries: 2,
    triesLeft: 2,
    last: null,
    answer: null,
  });

  client.check("check-1", "both");
  await client.waitForStage("round-0", 5000);
  const seatId = w.seatOf("a").seatId;
  expect(await triesOf(seatId)).toEqual([
    expect.objectContaining({
      stageKey: "check-1",
      try: 1,
      option: "both",
      correct: true,
      state: "rewriter",
    }),
  ]);
  const tried = await t.db
    .select()
    .from(events)
    .where(and(eq(events.seatId, seatId), eq(events.type, "check.tried")));
  expect(tried.map((event) => event.payload)).toEqual([
    { stage: "check-1", try: 1, option: "both", correct: true },
  ]);

  // Sent again for the stage the seat has left: ok, and nothing is stored.
  client.check("check-1", "neither");
  await settle();
  expect(await triesOf(seatId)).toHaveLength(1);
  expect(errors(client)).toEqual([]);
  expect(client.flow.view.key).toBe("round-0");
});

test("in a plain-first cell, the check after the switch asks, and both is right", async () => {
  const w = await mapWorld("c-1");
  const seatId = w.seatOf("a").seatId;
  // Put the seat on the second check, as if it had played the first rounds.
  await t.db.update(seats).set({ stageKey: "check-2" }).where(eq(seats.id, seatId));
  const client = await join(await sessionFor(w.seatOf("a").token));
  await client.waitForStage("check-2", 5000);
  expect(checkView(client)).toMatchObject({ triesLeft: 2, last: null, answer: null });
  client.check("check-2", "both");
  await client.waitForStage("round-3", 5000);
  expect(await triesOf(seatId)).toEqual([
    expect.objectContaining({
      stageKey: "check-2",
      option: "both",
      correct: true,
      state: "rewriter",
    }),
  ]);
});

test("in a plain-first cell, the check before the practice is passed without being seen", async () => {
  const w = await mapWorld("c-1");
  const { client } = await atTelling(w);
  const seatId = w.seatOf("a").seatId;
  client.continueFrom("channel-1");
  // Straight on to the practice round: the seat is never on check-1.
  await client.waitForStage("round-0", 5000);
  expect(client.frames.join("")).not.toContain("check-1");
  expect(await triesOf(seatId)).toEqual([]);
  const skipped = await t.db
    .select()
    .from(events)
    .where(and(eq(events.seatId, seatId), eq(events.type, "check.skipped")));
  expect(skipped.map((event) => event.payload)).toEqual([{ stage: "check-1" }]);
  const tried = await t.db
    .select()
    .from(events)
    .where(and(eq(events.seatId, seatId), eq(events.type, "check.tried")));
  expect(tried).toEqual([]);

  // A try at it, sent anyway, stores nothing.
  client.check("check-1", "both");
  await settle();
  expect(await triesOf(seatId)).toEqual([]);
  expect(errors(client)).toEqual([]);
  expect(client.flow.view.key).toBe("round-0");

  // The pair isn't flagged for it.
  const [row] = await t.db.select().from(launches).where(eq(launches.id, w.launchId));
  if (!row) throw new Error("expected the launch");
  const shown = await monitor(t.db, row, w.study.name);
  expect(shown.worlds).toEqual([expect.objectContaining({ id: w.worldId, flagged: false })]);
});

test("in a rewriter-first cell, the check before the practice is asked and records no skip", async () => {
  const w = await mapWorld("a-1");
  const { client } = await atCheck(w);
  expect(checkView(client).key).toBe("check-1");
  const skipped = await t.db
    .select()
    .from(events)
    .where(and(eq(events.seatId, w.seatOf("a").seatId), eq(events.type, "check.skipped")));
  expect(skipped).toEqual([]);
});

test("a wrong answer leaves one try, and Continue does nothing yet", async () => {
  const w = await mapWorld("a-1");
  const { client, session } = await atCheck(w);
  client.check("check-1", "neither");
  await vi.waitFor(() => expect(checkView(client).triesLeft).toBe(1));
  expect(checkView(client)).toMatchObject({
    key: "check-1",
    last: { option: "neither", correct: false },
    answer: null,
  });

  client.continueFrom("check-1");
  await settle();
  expect(client.flow.view.key).toBe("check-1");

  // Someone who reloads sees the same, and no try is added.
  const again = await join(session);
  expect(checkView(again)).toMatchObject({
    triesLeft: 1,
    last: { option: "neither", correct: false },
    answer: null,
  });
  expect(await triesOf(w.seatOf("a").seatId)).toHaveLength(1);
});

test("a double press of the same try stores one try", async () => {
  const w = await mapWorld("a-1");
  const { client } = await atCheck(w);
  expect(checkView(client)).toMatchObject({ tries: 2, triesLeft: 2 });
  // Both answer try 1, as two quick presses on the same screen would.
  client.check("check-1", "neither", 1);
  client.check("check-1", "mine", 1);
  await vi.waitFor(() => expect(checkView(client).triesLeft).toBe(1));
  await settle();
  expect(await triesOf(w.seatOf("a").seatId)).toEqual([
    expect.objectContaining({ try: 1, option: "neither" }),
  ]);
  expect(checkView(client)).toMatchObject({ triesLeft: 1, answer: null });
  expect(errors(client)).toEqual([]);
});

test("a try that has already been answered stores nothing", async () => {
  const w = await mapWorld("a-1");
  const { client } = await atCheck(w);
  client.check("check-1", "neither", 1);
  await vi.waitFor(() => expect(checkView(client).triesLeft).toBe(1));
  const { version } = client.flow;

  // A stale try 1, sent after try 1 was stored: ok, and nothing changes.
  client.check("check-1", "both", 1);
  // And one from too far ahead.
  client.check("check-1", "both", 3);
  await settle();
  expect(await triesOf(w.seatOf("a").seatId)).toHaveLength(1);
  expect(client.flow).toMatchObject({ version, view: { key: "check-1", triesLeft: 1 } });
  expect(errors(client)).toEqual([]);
});

test("an option the check doesn't offer is refused, and nothing is stored", async () => {
  const w = await mapWorld("a-1");
  const { client } = await atCheck(w);
  client.check("check-1", "maybe");
  await client.waitForOther(
    (message) => message.type === "error" && message.code === "bad-answers",
    3000,
  );
  expect(await triesOf(w.seatOf("a").seatId)).toEqual([]);
  expect(checkView(client).triesLeft).toBe(2);
});

test("two wrong tries show the answer, flag the pair, and Continue then moves on", async () => {
  const w = await mapWorld("a-1");
  const { client, session } = await atCheck(w);
  const seatId = w.seatOf("a").seatId;
  client.check("check-1", "neither");
  await vi.waitFor(() => expect(checkView(client).triesLeft).toBe(1));
  client.check("check-1", "mine");
  await vi.waitFor(() => expect(checkView(client).triesLeft).toBe(0));
  expect(checkView(client)).toMatchObject({
    last: { option: "mine", correct: false },
    answer: "both",
  });

  // No tries are left: a third stores nothing.
  client.check("check-1", "both");
  await settle();
  expect(await triesOf(seatId)).toHaveLength(2);
  expect(client.flow.view.key).toBe("check-1");

  // A reload shows the answer again.
  const again = await join(session);
  expect(checkView(again)).toMatchObject({ triesLeft: 0, answer: "both" });

  const [row] = await t.db.select().from(launches).where(eq(launches.id, w.launchId));
  if (!row) throw new Error("expected the launch");
  const shown = await monitor(t.db, row, w.study.name);
  expect(shown.worlds).toEqual([expect.objectContaining({ id: w.worldId, flagged: true })]);

  client.continueFrom("check-1");
  await client.waitForStage("round-0", 5000);
});

test("a pair that passed its check isn't flagged", async () => {
  const w = await mapWorld("a-1");
  const { client } = await atCheck(w);
  client.check("check-1", "neither");
  await vi.waitFor(() => expect(checkView(client).triesLeft).toBe(1));
  client.check("check-1", "both");
  await client.waitForStage("round-0", 5000);
  const [row] = await t.db.select().from(launches).where(eq(launches.id, w.launchId));
  if (!row) throw new Error("expected the launch");
  const shown = await monitor(t.db, row, w.study.name);
  expect(shown.worlds).toEqual([expect.objectContaining({ id: w.worldId, flagged: false })]);
});

test("an AI's seat goes past a telling and a check by itself, and tries nothing", async () => {
  const w = await mapWorld("a-1");
  const seatId = w.seatOf("b").seatId;
  await t.db.insert(participants).values({ seatId, agent: "partner" });
  await inWorld(t.db, seatId, async (tx, place) => {
    const telling = place.study.flow.find((stage) => stage.key === "channel-1");
    if (!telling) throw new Error("expected the telling");
    await putOn(tx, place, telling);
  });
  const [seat] = await t.db
    .select({ stage: seats.stageKey })
    .from(seats)
    .where(eq(seats.id, seatId));
  expect(seat?.stage).toBe("round-0");
  expect(await triesOf(seatId)).toEqual([]);
});

/**
 * A small study whose check comes straight after the lobby, and asks only about the rewriter.
 * Every cell puts the round in the plain state, so the check has nothing to ask there.
 */
async function checkAfterLobby() {
  const told = [{ kind: "paragraph", spans: [{ text: "Told." }] }];
  const view = { start: [0.1, 0.9], landmarks: [{ name: "Old Mill", at: [0.3, 0.7] }] };
  const checked = parseStudy({
    name: `check-after-lobby-${crypto.randomUUID()}`,
    title: "A check after the lobby",
    seats: [{ key: "a" }, { key: "b" }],
    roles: ["giver", "follower"],
    channels: [
      {
        key: "main",
        states: {
          plain: { label: "Plain", telling: told, claims: [] },
          rewriter: { label: "Rewritten", telling: told, claims: [] },
        },
      },
    ],
    tasks: {
      map: {
        kind: "map",
        sets: {
          one: { giver: { ...view, finish: [0.9, 0.1], route: [[0.1, 0.9]] }, follower: view },
        },
      },
    },
    design: {
      // Two levels, as a factor needs, and both put the round in the plain state.
      factors: [
        {
          key: "cell",
          levels: ["plain-1", "plain-2"].map((key) => ({
            key,
            rounds: { "1": { map: "one", state: "plain" } },
          })),
        },
      ],
    },
    delay: { kind: "none" },
    flow: [
      { key: "lobby", step: "lobby", waitSeconds: 30 },
      {
        key: "check-1",
        step: "check",
        channel: "main",
        text: "Can the rewriter change messages?",
        options: [
          { key: "both", text: "Both" },
          { key: "neither", text: "Neither" },
        ],
        answers: { rewriter: "both" },
      },
      {
        key: "round",
        step: "rounds",
        channel: "main",
        seconds: 60,
        task: "map",
        count: 1,
        finish: "follower",
      },
      { key: "done", step: "end", blocks: told },
    ],
  });
  if (!checked.ok) throw new Error(checked.problems.join(" "));
  const version = await importStudy(t.db, checked.study, await testTeam(t.db));
  const launch = await launchStudy(t.db, { ...version, by: "a test" });
  if (launch.status !== "launched") throw new Error("expected a launch");
  return { study: checked.study, launchId: launch.launchId, code: launch.code };
}

test("a check straight after the lobby, about a state the cell doesn't have, is passed by both seats", async () => {
  const l = await checkAfterLobby();
  const arrive = async () => {
    const entered = await enterByStudy(one.url, l.code);
    if (entered.status !== 200) throw new Error(`Entering was refused (${entered.status}).`);
    return join((entered.body as EnteredBody).session);
  };
  const a = await arrive();
  const b = await arrive();
  await a.waitForStage("round-1", 5000);
  await b.waitForStage("round-1", 5000);

  const [world] = await t.db.select().from(worlds).where(eq(worlds.launchId, l.launchId));
  if (!world) throw new Error("expected a world");
  const skipped = await t.db
    .select({ seatId: events.seatId, payload: events.payload })
    .from(events)
    .where(and(eq(events.worldId, world.id), eq(events.type, "check.skipped")));
  expect(skipped).toHaveLength(2);
  expect(skipped.map((event) => event.payload)).toEqual([
    { stage: "check-1" },
    { stage: "check-1" },
  ]);
  // Neither was ever shown the check.
  for (const client of [a, b]) expect(client.frames.join("")).not.toContain('"kind":"check"');
  const seatIds = skipped.map((event) => event.seatId).filter((id) => id !== null);
  for (const seatId of seatIds) expect(await triesOf(seatId)).toEqual([]);

  const [row] = await t.db.select().from(launches).where(eq(launches.id, l.launchId));
  if (!row) throw new Error("expected the launch");
  const shown = await monitor(t.db, row, l.study.name);
  expect(shown.worlds).toEqual([expect.objectContaining({ id: world.id, flagged: false })]);
});
