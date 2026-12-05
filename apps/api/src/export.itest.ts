import { randomUUID } from "node:crypto";
import path from "node:path";
import {
  answers,
  events,
  heldItems,
  importStudy,
  launchStudy,
  mediations,
  participants,
  replacements,
  seats,
  stopLaunch,
  worlds,
} from "@eutropia/db";
import { type TestDb, testTeam, withTestDb } from "@eutropia/db/testing";
import { anthropicProvider } from "@eutropia/models";
import { type StandIn, standInServer } from "@eutropia/models/testing";
import { exportStudy, readCsv, streamExport } from "@eutropia/study-export";
import { loadStudy, parseStudy } from "@eutropia/study-files";
import { and, eq, isNotNull, sql } from "drizzle-orm";
import { afterAll, beforeAll, expect, test, vi } from "vitest";
import { startServer } from "./server.ts";
import {
  connectWithSession,
  type EnteredBody,
  enterByStudy,
  type TestClient,
} from "./test-client.ts";
import { MAP_TASK_ANSWERS, pastConsent, withNoDelay } from "./test-studies.ts";

let t: TestDb;
let model: StandIn;
let one: { url: string; close(): Promise<void> };
const open: TestClient[] = [];
const WORDS = 'The museum, then "the aquarium"?\nOr both.';

beforeAll(async () => {
  t = await withTestDb();
  model = await standInServer();
  model.fallback = (body) =>
    (body.output_config as { format?: unknown } | undefined)?.format
      ? { text: JSON.stringify({ replies: ["Yes", "No", "Maybe"] }) }
      : { text: "Hello from the AI." };
  const server = await startServer({
    port: 0,
    databaseUrl: t.url,
    sweepMs: 100,
    models: { anthropic: anthropicProvider({ apiKey: "k", baseUrl: model.url }) },
    agentTiming: { replyAfterMs: 50, msPerChar: 1, minTypingMs: 50, maxTypingMs: 100 },
  });
  one = { url: `http://127.0.0.1:${server.port}`, close: server.close };
});
afterAll(async () => {
  for (const client of open) client.close();
  await one.close();
  await model.close();
  await t.close();
});

async function launched(name: string) {
  const checked = parseStudy({
    name,
    title: "Plan a day out",
    seats: [{ key: "a", features: { suggestions: true } }, { key: "b" }],
    channels: [{ key: "main" }],
    recruit: { from: "prolific" },
    models: {
      suggest: { provider: "anthropic", model: "claude-haiku-5-5" },
      partner: { provider: "anthropic", model: "claude-sonnet-5-5" },
    },
    spending: { limitUsd: 5 },
    mediators: [{ kind: "suggested-replies", channel: "main", model: "suggest", list: ["Ok"] }],
    agents: { partner: { model: "partner", persona: "You plan days out." } },
    design: {
      factors: [
        {
          key: "labels",
          levels: [{ key: "on" }, { key: "off", features: { messageLabels: false } }],
        },
      ],
    },
    flow: [
      { key: "lobby", step: "lobby", waitSeconds: 10, fallback: "agent", agent: "partner" },
      { key: "chat", step: "activity", channel: "main", seconds: 2, start: "together" },
      {
        key: "after",
        step: "questions",
        title: "After",
        questions: [{ key: "enjoy", kind: "text", text: "How was it?" }],
      },
      { key: "done", step: "end", blocks: [] },
    ],
  });
  if (!checked.ok) throw new Error(checked.problems.join(" "));
  const version = await importStudy(t.db, checked.study, await testTeam(t.db));
  const launch = await launchStudy(t.db, { ...version, by: "a test" });
  if (launch.status !== "launched") throw new Error("expected a launch");
  return { ...version, ...launch };
}

async function arrive(code: string, pid: string) {
  const entered = await enterByStudy(one.url, code, undefined, { pid });
  const client = await connectWithSession(one.url, (entered.body as EnteredBody).session);
  open.push(client);
  return client;
}

/** A pair through a whole session, with a suggestion used and a problem reported. */
async function session(code: string, tag: string) {
  const a = await arrive(code, `${tag}-a`);
  const b = await arrive(code, `${tag}-b`);
  await vi.waitFor(() => expect(b.flow.view.kind).toBe("activity"), { timeout: 3000 });
  await b.send("Where first?");
  const offered = await vi.waitFor(() => {
    const set = a.others.findLast((m) => m.type === "suggestions");
    if (set?.type !== "suggestions") throw new Error("no suggestions yet");
    return set;
  });
  a.sendRaw({
    type: "send",
    channel: "main",
    clientId: randomUUID(),
    text: WORDS,
    suggestion: { id: offered.id, index: 1 },
  });
  a.sendRaw({ type: "report", clientId: randomUUID(), text: `Problem in ${tag}` });
  for (const client of [a, b]) {
    await client.waitForStage("after", 6000);
    client.answer("after", { enjoy: `Fine, ${tag}` });
    await client.waitForStage("done", 3000);
  }
}

test("a whole study exports as files that join, with a codebook for every column", async () => {
  const l = await launched(`export-${randomUUID()}`);
  const other = await launched(`other-${randomUUID()}`);
  await session(l.code, "mine");
  await session(other.code, "theirs");
  // Someone nobody came for, with an AI partner.
  const alone = await arrive(l.code, "mine-alone");
  await t.db
    .update(participants)
    .set({ waitingSince: sql`clock_timestamp() - interval '11 seconds'` })
    .where(and(eq(participants.externalId, "mine-alone")));
  await vi.waitFor(() => expect(alone.flow.view.kind).toBe("told"), { timeout: 3000 });
  alone.continueFrom("told");
  await vi.waitFor(() => expect(alone.flow.view.kind).toBe("activity"), { timeout: 3000 });
  await alone.send("Hi");
  await alone.waitForItems(1, 3000, "b");

  // One mediation of each status (a message can have several mediators). Settled ones took 250 ms.
  const sent = await t.db.execute<{ id: string }>(sql`
    select m.id from messages m join seats s on s.id = m.from_seat_id
    join worlds w on w.id = s.world_id where w.launch_id = ${l.launchId}
    order by m.sent_at, m.id`);
  const STATUSES = [
    ["spell-check", "applied"],
    ["spell-check", "unchanged"],
    ["spell-check", "rejected"],
    ["spell-check", "late"],
    ["spell-check", "failed"],
    ["spell-check", "over-budget"],
    ["spell-check", "pending"],
    ["filter", "flagged"],
    ["filter", "withheld"],
  ] as const;
  expect(sent.length).toBeGreaterThan(0);
  for (const [i, [kind, status]] of STATUSES.entries()) {
    await t.db.insert(mediations).values({
      messageId: sent[i % sent.length]?.id ?? "",
      mediator: `${kind}-${status}`,
      kind,
      status,
      proposed: status === "applied" ? "Corrected." : null,
      checks: status === "rejected" ? [{ check: "words", passed: false }] : null,
      matched: kind === "filter" ? ["one", "two"] : null,
    });
  }
  await t.db.execute(sql`
    update mediations set done_at = started_at + interval '250 milliseconds'
    where status <> 'pending' and mediator like any (array['spell-check-%', 'filter-%'])`);

  const files = await exportStudy(t.db, l.studyId, { by: "a test" });
  const csv = (name: string) => readCsv(files.get(name) ?? "");
  const mediated = csv("mediations.csv");
  expect(mediated.map((row) => row.status).toSorted()).toEqual(
    STATUSES.map(([, status]) => status).toSorted(),
  );
  const row = (status: string) => mediated.find((r) => r.status === status);
  expect(row("applied")).toMatchObject({
    mediator: "spell-check-applied",
    kind: "spell-check",
    proposed: "Corrected.",
    ms: "250",
    matched: "",
    stage: "chat",
  });
  expect(row("applied")?.seat).toMatch(/^[ab]$/);
  expect(row("applied")?.world_id).not.toBe("");
  expect(row("applied")?.message_id).toBe(sent[0]?.id);
  expect(JSON.parse(row("rejected")?.checks ?? "")).toEqual([{ check: "words", passed: false }]);
  expect(row("pending")?.ms).toBe("");
  expect(row("withheld")).toMatchObject({ kind: "filter", matched: "one|two", proposed: "" });
  expect([...files.keys()].toSorted()).toEqual(
    [
      "answers.csv",
      "checks.csv",
      "codebook.md",
      "draws.csv",
      "events.csv",
      "held.csv",
      "ledger.csv",
      "mediations.csv",
      "messages.csv",
      "model_calls.csv",
      "moves.csv",
      "payments.csv",
      "people.csv",
      "reports.csv",
      "rounds.csv",
      "shown.csv",
      "strokes.csv",
      "suggestions.csv",
      "worlds.csv",
    ].toSorted(),
  );

  const people = csv("people.csv");
  expect(people.map((row) => row.prolific_id || row.ai).toSorted()).toEqual(
    ["mine-a", "mine-alone", "mine-b", "partner"].toSorted(),
  );
  const ai = people.find((row) => row.is_ai === "true");
  expect(ai).toMatchObject({ ai: "partner", prolific_id: "" });
  expect(people.find((row) => row.prolific_id === "mine-a")).toMatchObject({
    ending: "finished",
    seat: "a",
    launch_id: l.launchId,
  });
  const worlds = csv("worlds.csv");
  expect(worlds).toHaveLength(2);
  for (const world of worlds) expect(["on", "off"]).toContain(world.cell);
  // No check was ever taken, so no world is flagged.
  for (const world of worlds) expect(world.check_flag).toBe("false");

  const messages = csv("messages.csv");
  const used = messages.find((row) => row.text === WORDS);
  expect(used).toMatchObject({ from_seat: "a", suggestion_index: "1" });
  expect(used?.suggestion_id).not.toBe("");
  // Every message was shown to every seat of its world, the sender's own copy included.
  const shown = csv("shown.csv");
  for (const message of messages) {
    expect(shown.filter((row) => row.message_id === message.message_id)).toHaveLength(2);
  }
  expect(
    csv("answers.csv")
      .map((row) => row.value)
      .toSorted(),
  ).toEqual(["Fine, mine", "Fine, mine"]);
  expect(csv("suggestions.csv").length).toBeGreaterThan(0);
  expect(
    csv("model_calls.csv")
      .map((row) => row.purpose)
      .toSorted(),
  ).toContain("agent");
  expect(csv("reports.csv").map((row) => row.text)).toEqual(["Problem in mine"]);

  // Every time is UTC in ISO 8601, which a spreadsheet reads as a time, whatever the database's
  // own time zone.
  const TIMES: Record<string, string[]> = {
    "people.csv": ["entered_at", "ended_at"],
    "worlds.csv": ["created_at"],
    "messages.csv": ["sent_at"],
    "shown.csv": ["rule_at", "deliver_at", "released_at"],
    "answers.csv": ["at"],
    "suggestions.csv": ["at"],
    "model_calls.csv": ["recorded_at"],
    "reports.csv": ["at"],
    "rounds.csv": ["started_at", "ended_at"],
    "strokes.csv": ["at"],
    "events.csv": ["at"],
    "mediations.csv": ["at"],
    "moves.csv": ["at"],
  };
  for (const [name, columns] of Object.entries(TIMES)) {
    for (const row of csv(name)) {
      for (const column of columns) {
        if (row[column] === "") continue;
        expect(row[column], `${name} ${column}`).toMatch(
          /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{6}Z$/,
        );
      }
    }
  }

  // Nothing of the other study, anywhere.
  for (const [name, text] of files) {
    expect(text, name).not.toContain("theirs");
    expect(text, name).not.toContain(other.launchId);
  }
  const eventTypes = csv("events.csv").map((row) => row.type);
  expect(eventTypes).toContain("study.launched");
  expect(eventTypes).toContain("session.ended");

  // The codebook names every column of every file, and every cell's features for every seat.
  const codebook = files.get("codebook.md") ?? "";
  for (const [name, text] of files) {
    if (!name.endsWith(".csv")) continue;
    expect(codebook).toContain(`## ${name}`);
    const header = (text.split("\r\n")[0] ?? "").split(",");
    for (const column of header) expect(codebook, `${name}: ${column}`).toContain(`\`${column}\``);
  }
  expect(codebook).toMatch(/\| on \| a \|/);
  expect(codebook).toMatch(/\| off \| b \|/);

  // The export itself is recorded, with no words.
  const exported = await t.db.select().from(events).where(eq(events.type, "study.exported"));
  expect(exported.map((event) => event.payload)).toContainEqual({
    studyId: l.studyId,
    launchId: null,
    by: "a test",
  });
}, 60_000);

test("one launch exports only its own people", async () => {
  const l = await launched(`launches-${randomUUID()}`);
  await session(l.code, "early");
  await stopLaunch(t.db, l.studyId, "a test");
  const second = await launchStudy(t.db, {
    studyId: l.studyId,
    versionId: l.versionId,
    by: "a test",
  });
  if (second.status !== "launched") throw new Error("expected a launch");
  await session(second.code, "late");
  const files = await exportStudy(t.db, l.studyId, { launchId: second.launchId, by: "a test" });
  const people = readCsv(files.get("people.csv") ?? "");
  expect(people.map((row) => row.prolific_id).toSorted()).toEqual(["late-a", "late-b"]);
  expect(files.get("messages.csv")).not.toContain("early");
  const ais = await t.db.$count(participants, isNotNull(participants.agent));
  expect(ais).toBeGreaterThanOrEqual(0);
}, 60_000);

test("a big launch comes out a batch of rows at a time, never held whole", async () => {
  const l = await launched(`big-${randomUUID()}`);
  await session(l.code, "big");
  // 2,500 more messages in the same world, as many as a long study would have.
  await t.db.execute(sql`
    insert into messages (channel_id, from_seat_id, client_id, text)
    select m.channel_id, m.from_seat_id, 'bulk-' || g, 'Filler ' || g
    from (
      select m.channel_id, m.from_seat_id from messages m
      join channels c on c.id = m.channel_id
      join worlds w on w.id = c.world_id
      where w.launch_id = ${l.launchId}::uuid limit 1
    ) m, generate_series(1, 2500) g`);

  const pieces: { file: string; text: string }[] = [];
  for await (const piece of streamExport(t.db, l.studyId, { by: "a test" }, { batchRows: 1000 })) {
    pieces.push(piece);
  }
  const ofMessages = pieces.filter((piece) => piece.file === "messages.csv");
  // A header, then the rows in batches: at least three for 2,500 rows.
  expect(ofMessages.length).toBeGreaterThanOrEqual(4);
  for (const piece of ofMessages) {
    expect(piece.text.split("\r\n").length - 1).toBeLessThanOrEqual(1000);
  }
  // A file's pieces come together, in order, and add up to what the whole export says.
  const whole = await exportStudy(t.db, l.studyId, { by: "a test" });
  const joined = new Map<string, string>();
  let previous = "";
  for (const piece of pieces) {
    if (piece.file !== previous) expect(joined.has(piece.file)).toBe(false);
    previous = piece.file;
    joined.set(piece.file, (joined.get(piece.file) ?? "") + piece.text);
  }
  const forCodebook = (text: string | undefined) => text?.replace(/^Exported .*$/m, "");
  expect(forCodebook(joined.get("codebook.md"))).toEqual(forCodebook(whole.get("codebook.md")));
  joined.delete("codebook.md");
  whole.delete("codebook.md");
  // events.csv now also holds the first export's own event, so it's compared without it.
  const withoutExports = (text: string | undefined) =>
    readCsv(text ?? "").filter((row) => row.type !== "study.exported");
  expect(withoutExports(joined.get("events.csv"))).toEqual(withoutExports(whole.get("events.csv")));
  joined.delete("events.csv");
  whole.delete("events.csv");
  expect(joined).toEqual(whole);
  expect(readCsv(joined.get("messages.csv") ?? "").length).toBeGreaterThan(2500);
}, 60_000);

test("rounds and strokes export with their reasons, scores and points", async () => {
  const loaded = await loadStudy(
    path.resolve(import.meta.dirname, "../../../studies/examples/map-task"),
  );
  if (!loaded.ok) throw new Error(loaded.problems.join(" "));
  const checked = parseStudy({
    ...withNoDelay(loaded.study),
    name: `rounds-${randomUUID()}`,
    flow: loaded.study.flow.map((stage) =>
      stage.step === "activity" ? { ...stage, seconds: stage.key === "round-1" ? 2 : 30 } : stage,
    ),
  });
  if (!checked.ok) throw new Error(checked.problems.join(" "));
  const version = await importStudy(t.db, checked.study, await testTeam(t.db));
  const launch = await launchStudy(t.db, { ...version, by: "a test" });
  if (launch.status !== "launched") throw new Error("expected a launch");

  const a = await arrive(launch.code, "rounds-a");
  const b = await arrive(launch.code, "rounds-b");
  for (const client of [a, b]) await pastConsent(client);
  for (const stage of ["partner", "channel-1"]) {
    for (const client of [a, b]) {
      await client.waitForStage(stage, 5000);
      client.continueFrom(stage);
    }
  }
  // Plain-first cells skip this check; the rewriter's state asks, and both is right.
  for (const client of [a, b]) await client.passCheck("check-1", ["both"], 5000, "round-0");
  for (const client of [a, b]) await client.waitForStage("round-0", 5000);
  const roleOf = (client: TestClient) =>
    client.flow.view.kind === "activity" ? client.flow.view.role : undefined;
  await vi.waitFor(() => expect([a, b].map(roleOf).toSorted()).toEqual(["follower", "giver"]));
  const follower = roleOf(a) === "follower" ? a : b;
  const giver = follower === a ? b : a;

  const first = follower.stroke("round-0", {
    kind: "line",
    points: [
      [0.1, 0.85],
      [0.4, 0.65],
    ],
  });
  await follower.waitForOther((m) => m.type === "saved" && m.clientId === first, 5000);
  const second = follower.stroke("round-0", { kind: "undo" });
  await follower.waitForOther((m) => m.type === "saved" && m.clientId === second, 5000);
  await giver.send("Start at the left.");
  follower.finish("round-0");
  for (const client of [a, b]) {
    await client.waitForStage("privacy", 5000);
    client.continueFrom("privacy");
  }
  // Round 1 runs out its two seconds.
  for (const client of [a, b]) await client.waitForStage("round-1", 5000);
  for (const client of [a, b]) await client.waitForStage("change-1", 6000);

  const files = await exportStudy(t.db, version.studyId, { by: "a test" });
  const rows = readCsv(files.get("rounds.csv") ?? "");
  expect(rows.map((row) => row.stage)).toEqual(["round-0", "round-1"]);
  expect(rows[0]).toMatchObject({
    round: "0",
    practice: "true",
    end_reason: "finish",
    follower_seat: follower.seat,
    giver_seat: giver.seat,
  });
  expect(rows[0]?.duration_ms).toMatch(/^\d+$/);
  expect(rows[0]?.reached).toMatch(/^(true|false)$/);
  expect(rows[1]).toMatchObject({ round: "1", practice: "false", end_reason: "timer" });
  expect(rows[1]?.giver_seat).toBe(follower.seat);

  const drawn = readCsv(files.get("strokes.csv") ?? "");
  expect(
    drawn.map((row) => [row.seat, row.stage, row.kind, row.points && JSON.parse(row.points)]),
  ).toEqual([
    [
      follower.seat,
      "round-0",
      "line",
      [
        [0.1, 0.85],
        [0.4, 0.65],
      ],
    ],
    [follower.seat, "round-0", "undo", ""],
  ]);
  expect(drawn[0]?.world_id).toBe(rows[0]?.world_id);

  // Messages say which stage they were sent in.
  const sent = readCsv(files.get("messages.csv") ?? "");
  expect(sent.map((row) => [row.from_seat, row.text, row.stage])).toContainEqual([
    giver.seat,
    "Start at the left.",
    "round-0",
  ]);
  const codebook = files.get("codebook.md") ?? "";
  for (const name of ["rounds.csv", "strokes.csv", "messages.csv"]) {
    const header = (files.get(name) ?? "").split("\r\n")[0] ?? "";
    for (const column of header.split(","))
      expect(codebook, `${name}: ${column}`).toContain(`\`${column}\``);
  }
  expect((files.get("messages.csv") ?? "").split("\r\n")[0]).toContain("stage");
  for (const row of [...rows, ...drawn]) {
    for (const column of ["started_at", "ended_at", "at"]) {
      if (row[column]) expect(row[column]).toMatch(/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{6}Z$/);
    }
  }
}, 60_000);

test("channel states and checks export, and the labels follow the states", async () => {
  const loaded = await loadStudy(
    path.resolve(import.meta.dirname, "../../../studies/examples/map-task"),
  );
  if (!loaded.ok) throw new Error(loaded.problems.join(" "));
  // a-1 and a-2 differ only in which map set comes first; their states are the same.
  const levels = loaded.study.design?.factors[0]?.levels.filter((level) =>
    ["a-1", "a-2"].includes(level.key),
  );
  const checked = parseStudy({
    ...withNoDelay(loaded.study),
    name: `states-${randomUUID()}`,
    design: {
      ...loaded.study.design,
      factors: [{ key: "cell", levels }],
      fill: { kind: "blocks", size: 2 },
    },
    flow: loaded.study.flow.map((stage) =>
      stage.step === "activity" ? { ...stage, seconds: stage.key === "round-0" ? 30 : 4 } : stage,
    ),
  });
  if (!checked.ok) throw new Error(checked.problems.join(" "));
  const version = await importStudy(t.db, checked.study, await testTeam(t.db));
  const launch = await launchStudy(t.db, { ...version, by: "a test" });
  if (launch.status !== "launched") throw new Error("expected a launch");

  const a = await arrive(launch.code, "states-a");
  const b = await arrive(launch.code, "states-b");
  for (const client of [a, b]) await pastConsent(client);
  for (const stage of ["partner", "channel-1"]) {
    for (const client of [a, b]) {
      await client.waitForStage(stage, 5000);
      client.continueFrom(stage);
    }
  }
  // In the rewriter's state the right answer is both. A uses up both tries on wrong ones.
  await a.passCheck("check-1", ["mine", "theirs"], 5000);
  await b.passCheck("check-1", ["both"], 5000);
  const say = (stage: string) =>
    Promise.all(
      [a, b].map(async (client) => {
        await client.waitForStage(stage, 6000);
        // The stage is "waiting" until both are in it.
        await vi.waitFor(() => expect(client.flow.view.kind).toBe("activity"), { timeout: 3000 });
        await client.send(`In ${stage} from ${client.seat}`, undefined, stage);
      }),
    );
  await say("round-0");
  const follower = a.flow.view.kind === "activity" && a.flow.view.role === "follower" ? a : b;
  follower.finish("round-0");
  for (const client of [a, b]) {
    await client.waitForStage("privacy", 5000);
    client.continueFrom("privacy");
  }
  for (let round = 1; round <= 4; round++) {
    await say(`round-${round}`);
    for (const client of [a, b]) {
      await client.waitForStage(`change-${round}`, 8000);
      client.answer(`change-${round}`, MAP_TASK_ANSWERS.change);
      await client.waitForStage(`score-${round}`, 3000);
      client.continueFrom(`score-${round}`);
      await client.waitForStage(`judge-${round}`, 3000);
      client.answer(`judge-${round}`, MAP_TASK_ANSWERS.judge);
    }
    if (round === 2) {
      for (const client of [a, b]) {
        await client.waitForStage("channel-2", 3000);
        client.continueFrom("channel-2");
        await client.passCheck("check-2", ["neither"], 5000);
      }
    }
  }
  for (const client of [a, b]) await client.waitForStage("end-survey", 6000);

  const files = await exportStudy(t.db, version.studyId, { by: "a test" });
  const csv = (name: string) => readCsv(files.get(name) ?? "");

  const rounds = csv("rounds.csv");
  expect(rounds.map((row) => [row.round, row.state])).toEqual([
    ["0", "rewriter"],
    ["1", "rewriter"],
    ["2", "rewriter"],
    ["3", "plain"],
    ["4", "plain"],
  ]);

  // A tried twice and got both wrong; B got it right the first time. Then both passed the second.
  const tries = csv("checks.csv");
  const first = tries.filter((row) => row.stage === "check-1");
  expect(first.map((row) => [row.seat, row.try, row.option, row.correct, row.state])).toEqual([
    [a.seat, "1", "mine", "false", "rewriter"],
    [a.seat, "2", "theirs", "false", "rewriter"],
    [b.seat, "1", "both", "true", "rewriter"],
  ]);
  const second = tries.filter((row) => row.stage === "check-2");
  expect(second).toHaveLength(2);
  for (const row of second) {
    expect(row).toMatchObject({ option: "neither", correct: "true", state: "plain" });
  }
  const world = csv("worlds.csv")[0];
  for (const row of tries) {
    expect(row.world_id).toBe(world?.world_id);
    expect(row.at).toMatch(/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{6}Z$/);
  }
  expect(world?.check_flag).toBe("true");

  // Each copy's label is its channel's label for the state of the round it was sent in.
  const LABELS: Record<string, string> = {
    rewriter: "Spell-checked and passed through the AI rewriter",
    plain: "Spell-checked by AI",
  };
  const stateOf = new Map(rounds.map((row) => [row.stage, row.state]));
  const stageOf = new Map(csv("messages.csv").map((row) => [row.message_id, row.stage]));
  const shown = csv("shown.csv");
  expect(shown).toHaveLength(20);
  for (const row of shown) {
    const state = stateOf.get(stageOf.get(row.message_id) ?? "");
    expect(row.label, row.message_id).toBe(LABELS[state ?? ""]);
  }

  const codebook = files.get("codebook.md") ?? "";
  for (const name of ["rounds.csv", "checks.csv", "worlds.csv"]) {
    const header = (files.get(name) ?? "").split("\r\n")[0] ?? "";
    for (const column of header.split(","))
      expect(codebook, `${name}: ${column}`).toContain(`\`${column}\``);
  }
}, 90_000);

async function worldsStudy() {
  const checked = parseStudy({
    name: `moves-${randomUUID()}`,
    title: "Moves",
    seats: [{ key: "a" }, { key: "b" }],
    channels: [{ key: "main" }],
    recruit: { from: "prolific" },
    dropout: { graceSeconds: 5, others: { goTo: "q2" } },
    replace: { complete: [] },
    design: {
      factors: [
        {
          key: "cell",
          levels: [
            { key: "x", complete: ["q1"] },
            { key: "y", complete: ["q2"] },
          ],
        },
      ],
    },
    flow: [
      { key: "lobby", step: "lobby", waitSeconds: 10 },
      { key: "chat", step: "activity", channel: "main", seconds: 2, start: "together" },
      {
        key: "q1",
        step: "questions",
        title: "One",
        questions: [{ key: "enjoy", kind: "text", text: "How was it?" }],
      },
      {
        key: "q2",
        step: "questions",
        title: "Two",
        questions: [{ key: "enjoy", kind: "text", text: "And now?" }],
      },
      { key: "done", step: "end", blocks: [] },
    ],
  });
  if (!checked.ok) throw new Error(checked.problems.join(" "));
  const version = await importStudy(t.db, checked.study, await testTeam(t.db));
  const launch = await launchStudy(t.db, { ...version, by: "a test" });
  if (launch.status !== "launched") throw new Error("expected a launch");

  const made = async (
    position: number | null,
    cell: "x" | "y",
    replaces: string | null,
    answered: Record<string, string[]>,
  ) => {
    const [world] = await t.db
      .insert(worlds)
      .values({
        studyVersionId: version.versionId,
        launchId: launch.launchId,
        position,
        cellKey: cell,
        cell: { cell },
        replacesWorldId: replaces,
      })
      .returning();
    if (!world) throw new Error("no world");
    const made: Record<string, string> = {};
    for (const key of ["a", "b"]) {
      const [seat] = await t.db.insert(seats).values({ worldId: world.id, key }).returning();
      if (!seat) throw new Error("no seat");
      made[key] = seat.id;
      await t.db.insert(participants).values({ launchId: launch.launchId, seatId: seat.id });
      for (const stage of answered[key] ?? []) {
        await t.db
          .insert(answers)
          .values({ seatId: seat.id, stageKey: stage, questionKey: "enjoy", value: "ok" });
      }
    }
    return { id: world.id, seats: made };
  };
  return { version, launch, made };
}

test("worlds say what replaced what and whether they're complete, and moves are listed", async () => {
  const { version, launch, made } = await worldsStudy();
  const whole = await made(0, "x", null, { a: ["q1"], b: ["q1"] });
  const half = await made(1, "y", null, { a: ["q2"], b: [] });
  const again = await made(null, "y", half.id, { a: ["q2"], b: ["q2"] });
  await t.db.insert(replacements).values({
    launchId: launch.launchId,
    replacedWorldId: half.id,
    cellKey: "y",
    cell: { cell: "y" },
    takenByWorldId: again.id,
    takenAt: sql`now()`,
  });
  await t.db.insert(events).values({
    worldId: half.id,
    seatId: half.seats.b ?? "",
    type: "seat.moved",
    payload: { from: "chat", to: "q2", because: "partner-left", skipped: ["q1", "q1b"] },
  });

  const files = await exportStudy(t.db, version.studyId, { by: "a test" });
  const rows = readCsv(files.get("worlds.csv") ?? "");
  const by = new Map(rows.map((row) => [row.world_id, row]));
  expect(by.get(whole.id)).toMatchObject({
    position: "0",
    replaces_world_id: "",
    replaced: "false",
    complete: "true",
  });
  expect(by.get(half.id)).toMatchObject({ replaced: "true", complete: "false" });
  expect(by.get(again.id)).toMatchObject({
    position: "",
    replaces_world_id: half.id,
    replaced: "false",
    complete: "true",
  });

  const moves = readCsv(files.get("moves.csv") ?? "");
  expect(moves).toHaveLength(1);
  expect(moves[0]).toMatchObject({
    world_id: half.id,
    seat: "b",
    from: "chat",
    to: "q2",
    because: "partner-left",
    skipped: "q1|q1b",
  });
  expect(moves[0]?.at).toMatch(/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{6}Z$/);
  const codebook = files.get("codebook.md") ?? "";
  for (const column of ["replaces_world_id", "replaced", "complete", "because", "skipped"]) {
    expect(codebook).toContain(`\`${column}\``);
  }
}, 60_000);

test("a study where no world is complete says false for every world, not empty", async () => {
  const { version, made } = await worldsStudy();
  await made(0, "x", null, { a: ["q1"], b: [] });
  await made(1, "y", null, { a: [], b: [] });
  const files = await exportStudy(t.db, version.studyId, { by: "a test" });
  expect(readCsv(files.get("worlds.csv") ?? "").map((row) => row.complete)).toEqual([
    "false",
    "false",
  ]);
}, 60_000);

test("held items export without their words, and a split answer is JSON", async () => {
  const { version, made } = await worldsStudy();
  const world = await made(0, "x", null, {});
  const [a, b] = [world.seats.a ?? "", world.seats.b ?? ""];
  const put = async (seatId: string, question: string, value: unknown) => {
    const [row] = await t.db
      .insert(answers)
      .values({ seatId, stageKey: "judge-1", questionKey: question, value })
      .returning();
    if (!row) throw new Error("no answer");
    return row.id;
  };
  const split = await put(a, "expected", { you: 40, partner: 10 });
  const note = await put(a, "note", "a note with a secret word");
  const request = await put(a, "request", "yes");
  const base = { worldId: world.id, fromSeatId: a, toSeatId: b, stageKey: "judge-1" };
  await t.db.insert(heldItems).values([
    { ...base, answerId: request, questionKey: "request", untilStageKey: "back", round: 1 },
    {
      ...base,
      answerId: note,
      questionKey: "note",
      untilStageKey: "back",
      round: 1,
      screen: "withheld",
      matched: ["secret", "word"],
    },
  ]);

  const files = await exportStudy(t.db, version.studyId, { by: "a test" });
  const held = files.get("held.csv") ?? "";
  expect(held.split(/\r?\n/)[0]).toBe(
    "held_id,world_id,from_seat,to_seat,stage,question,round,screen,matched,at",
  );
  expect(held).not.toContain("secret word");
  expect(held).not.toMatch(/(^|,)text(,|$)/m);
  const rows = readCsv(held);
  expect(rows).toHaveLength(2);
  const byQuestion = new Map(rows.map((row) => [row.question, row]));
  expect(byQuestion.get("request")).toMatchObject({
    world_id: world.id,
    from_seat: "a",
    to_seat: "b",
    stage: "judge-1",
    round: "1",
    screen: "",
    matched: "",
  });
  expect(byQuestion.get("note")).toMatchObject({ screen: "withheld", matched: "secret|word" });
  expect(byQuestion.get("note")?.at).toMatch(/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{6}Z$/);

  const answered = new Map(readCsv(files.get("answers.csv") ?? "").map((r) => [r.answer_id, r]));
  expect(JSON.parse(answered.get(split)?.value ?? "")).toEqual({ you: 40, partner: 10 });
  expect(answered.get(note)?.value).toBe("a note with a secret word");
  const codebook = files.get("codebook.md") ?? "";
  for (const column of ["held_id", "from_seat", "to_seat", "screen"]) {
    expect(codebook).toContain(`\`${column}\``);
  }
}, 60_000);
