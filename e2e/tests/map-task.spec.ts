import path from "node:path";
import { setUpTeam } from "@eutropia/accounts";
import { answerMoney, finishPeople, makePair } from "@eutropia/api/test-pairs";
import { withNoDelay } from "@eutropia/api/test-studies";
import { createDb, importStudy, launchStudy, participants } from "@eutropia/db";
import { exportStudy, readCsv } from "@eutropia/study-export";
import { loadStudy, parseStudy } from "@eutropia/study-files";
import { type Browser, expect, type Page, test } from "@playwright/test";
import { inArray } from "drizzle-orm";
import {
  ADMIN_PORT,
  API_PORTS,
  APP_PORT,
  PROLIFIC_API_PORT,
  PROLIFIC_PORT,
  STAND_IN_SPELLING,
} from "../playwright.config.ts";
import { next, openAt, pick, shot } from "./shared.ts";

const database = createDb(process.env.E2E_DATABASE_URL ?? "");
test.afterAll(async () => {
  await database.close();
});

const prolific = `http://localhost:${PROLIFIC_PORT}`;

interface StandInBonus {
  id: string;
  studyId: string;
  lines: { submissionId: string; cents: number }[];
  paid: number;
}

/** The bonuses the stand-in for Prolific's API has set up for any of these Prolific sessions. */
async function bonusesFor(sessions: string[]): Promise<StandInBonus[]> {
  const response = await fetch(`http://127.0.0.1:${PROLIFIC_API_PORT}/stand-in/bonuses`);
  const all = (await response.json()) as StandInBonus[];
  return all.filter((bonus) => bonus.lines.some((line) => sessions.includes(line.submissionId)));
}

/** Waits for the stand-in to have paid a bonus for these sessions, and gives what it has. */
async function paidBonusesFor(sessions: string[]): Promise<StandInBonus[]> {
  await expect
    .poll(async () => (await bonusesFor(sessions)).map((bonus) => bonus.paid), {
      timeout: 30_000,
    })
    .toEqual([1]);
  return bonusesFor(sessions);
}

/** The researcher's monitor, signed in. */
async function openMonitor(browser: Browser, researcher: { email: string; password: string }) {
  const monitor = await browser.newPage();
  await monitor.goto(`http://localhost:${ADMIN_PORT}/monitor/`);
  await monitor.getByTestId("email-input").fill(researcher.email);
  await monitor.getByTestId("password-input").fill(researcher.password);
  await monitor.getByTestId("sign-in-button").click();
  return monitor;
}

/** The monitor looks again every 5 seconds. */
const REFRESHED = { timeout: 15_000 };

/** The round left to run out its time. The others are long, and end by Finish. */
const TIMED_OUT = 3;

/** The note a leaves b after round 2. */
const NOTE = "sorry about the mill, I think we were looking at different things";

/** The note b leaves a after round 2. It has a word from the screen list, so a never sees it. */
const SCREENED_NOTE = "you were stupid about the mill";

/** What each state's label says, under every message sent in it. */
const REWRITER_LABEL = "Spell-checked and passed through the AI rewriter";
const PLAIN_LABEL = "Spell-checked by AI";

/**
 * The map-task example, pinned to one cell, with no delay on messages, and so no spell-check,
 * unless `spellCheck` keeps both. `seconds` gives each round its length. The launch belongs to a
 * team of its own, so its researcher's monitor shows only it.
 */
async function launched(
  cell: string,
  seconds: (round: string) => number,
  { spellCheck = false, graceSeconds }: { spellCheck?: boolean; graceSeconds?: number } = {},
) {
  const folder = path.resolve(import.meta.dirname, "../../studies/examples/map-task");
  const loaded = await loadStudy(folder);
  if (!loaded.ok) throw new Error(loaded.problems.join(" "));
  const design = loaded.study.design;
  if (!design) throw new Error("expected a design");
  const checked = parseStudy({
    ...(spellCheck ? loaded.study : withNoDelay(loaded.study)),
    name: `map-task-${crypto.randomUUID()}`,
    // The study's own grace is 60 seconds, too long to wait in a test.
    ...(graceSeconds === undefined ? {} : { dropout: { ...loaded.study.dropout, graceSeconds } }),
    // The cell is pinned by keeping only its level. A factor needs two levels, so the second is
    // a copy under another key: whichever a world gets, its rounds are the same.
    design: {
      ...design,
      factors: design.factors.map((factor) => {
        const kept = factor.levels.filter((level) => level.key === cell);
        return {
          ...factor,
          levels: [...kept, ...kept.map((level) => ({ ...level, key: `${level.key}-copy` }))],
        };
      }),
    },
    flow: loaded.study.flow.map((stage) =>
      stage.step === "activity" ? { ...stage, seconds: seconds(stage.key) } : stage,
    ),
  });
  if (!checked.ok) throw new Error(checked.problems.join(" "));
  const slug = `map-${crypto.randomUUID().slice(0, 8)}`;
  const email = `ada-${slug}@example.org`;
  const team = await setUpTeam(database.db, { teamName: "The map lab", slug, email, name: "Ada" });
  const version = await importStudy(database.db, checked.study, team.teamId);
  const launch = await launchStudy(database.db, { ...version, by: "a browser test" });
  if (launch.status !== "launched") throw new Error("expected a launch");
  const link = `http://localhost:${APP_PORT}/?study=${launch.code}`;
  const startFor = (pid: string) =>
    `${prolific}/start?to=${encodeURIComponent(link)}&pid=${encodeURIComponent(pid)}`;
  return {
    ...version,
    launchId: launch.launchId,
    codes: launch.codes,
    startFor,
    researcher: { email, password: team.password ?? "" },
  };
}

/** Chooses an option on a check and submits it. Submit is off until something is chosen. */
async function answer(page: Page, option: string) {
  await expect(page.getByTestId("stage-check")).toBeVisible();
  await expect(page.getByTestId("check-submit")).toBeDisabled();
  await page.getByTestId(`check-option-${option}`).click();
  await page.getByTestId("check-submit").click();
}

/** A wrong try: told so, with the choice cleared, and the tries left. */
async function answerWrong(page: Page, option: string, triesLeft: number) {
  await answer(page, option);
  await expect(page.getByTestId("check-wrong")).toHaveText(
    `That's not right. You have ${triesLeft} more ${triesLeft === 1 ? "try" : "tries"}.`,
  );
  await expect(page.getByTestId("check-submit")).toBeDisabled();
}

/**
 * Sends a message from one person and waits for it on the other's screen. Both see the state's
 * label under it: the sender under their own bubble, the partner under theirs.
 */
async function sendLabelled(from: Page, to: Page, text: string, label: string) {
  await from.getByTestId("message-input").fill(text);
  await from.getByTestId("send-button").click();
  await expect(to.getByTestId("bubble-theirs").last()).toHaveText(text);
  await expect(from.getByTestId("message-label").last()).toHaveText(label);
  await expect(to.getByTestId("message-label").last()).toHaveText(label);
}

/** Touches a 0-to-100 slider part of the way along its track. Its value is shown beside it. */
async function slide(page: Page, key: string, share: number) {
  const track = page.getByTestId(`slider-${key}`);
  await track.scrollIntoViewIfNeeded();
  const box = await track.boundingBox();
  if (!box) throw new Error(`expected the slider ${key} on screen`);
  await track.click({ position: { x: box.width * share, y: box.height / 2 } });
  await expect(page.getByTestId(`number-${key}-value`)).toHaveText(String(Math.round(share * 100)));
}

/** Types an amount into each of a split's rows, and checks the running total. */
async function split(page: Page, key: string, amounts: Record<string, string>, total: string) {
  for (const [row, amount] of Object.entries(amounts)) {
    await page.getByTestId(`split-${key}-${row}`).fill(amount);
  }
  await expect(page.getByTestId(`split-total-${key}`)).toHaveText(total);
}

/** The questions straight after a main round, before its score. */
async function answerChange(page: Page) {
  await expect(page.getByTestId("question-changed-mine")).toBeVisible({ timeout: 25_000 });
  await expect(page.getByTestId("continue-button")).toBeDisabled();
  await slide(page, "changed-mine", 0.25);
  await slide(page, "changed-partner", 0.5);
  // The + beside a slider moves it by one from nothing.
  await page.getByTestId("number-changed-meta-more").click();
  await expect(page.getByTestId("number-changed-meta-value")).toHaveText("1");
  await pick(page, "distortion", 2);
  await next(page);
}

/**
 * The questions after a round's score, in the Report's order. `note` is written for the partner,
 * and `request` asks them to answer for the round.
 */
async function answerJudge(
  page: Page,
  { note, request = "no", look }: { note?: string; request?: "yes" | "no"; look?: string } = {},
) {
  await expect(page.getByTestId("question-outcome")).toBeVisible();
  await pick(page, "outcome", 5);
  await split(page, "expected", { you: "30", partner: "20", system: "30" }, "80 of 100 — 20 left");
  await split(page, "expected", { maps: "40" }, "120 of 100 — 20 over");
  await split(page, "expected", { maps: "20" }, "100 of 100");
  // Rows left out count as nothing.
  await split(page, "own", { you: "60", system: "40" }, "100 of 100");
  for (const key of [
    "judged-answer",
    "judged-accountable",
    "judge-answer",
    "judge-accountable",
    "self-answer",
    "felt-answerable",
  ]) {
    await pick(page, key, 4);
  }
  await pick(page, "expect-request", "no");
  await pick(page, "request", request);
  await slide(page, "responsible-self", 0.6);
  await slide(page, "responsible-partner", 0.4);
  await slide(page, "responsible-meta", 0.5);
  if (look) await shot(page, `${look}-sliders`);
  await pick(page, "competent-partner", 6);
  await pick(page, "competent-meta", 5);
  // Money moves in 5-cent steps, and is shown as dollars.
  for (let press = 0; press < 5; press++) {
    await page.getByTestId("split-money-expected-you-more").click();
  }
  await expect(page.getByTestId("split-total-money-expected")).toHaveText(
    "$0.25 of $0.50 — $0.25 left",
  );
  // Everything else is answered: Continue waits on the splits adding up.
  await expect(page.getByTestId("continue-button")).toBeDisabled();
  await split(page, "money-expected", { partner: "0.25" }, "$0.50 of $0.50");
  await split(page, "money", { you: "$0.30", partner: "0.15" }, "$0.45 of $0.50 — $0.05 left");
  await expect(page.getByTestId("continue-button")).toBeDisabled();
  await page.getByTestId("split-money-partner-more").click();
  await expect(page.getByTestId("split-total-money")).toHaveText("$0.50 of $0.50");
  if (note) {
    await page.getByTestId("input-note").fill(note);
    await expect(page.getByTestId("count-note")).toHaveText(`${note.length} of 280`);
  }
  if (look) await shot(page, look);
  await next(page);
}

/** The questions and score after a main round, answered the same way by both. */
async function afterRound(pages: Page[], round: number) {
  for (const page of pages) await answerChange(page);
  for (const page of pages) {
    await expect(page.getByTestId("stage-score")).toContainText(`round ${round}`);
    await next(page);
  }
  for (const page of pages) await answerJudge(page);
}

/** The short pre-task survey, before the lobby. */
async function answerBefore(page: Page) {
  await expect(page.getByTestId("question-age")).toBeVisible();
  await pick(page, "age", "25-34");
  await pick(page, "gender", "not-say");
  await pick(page, "education", "bachelor");
  await pick(page, "ai-writing", "weekly");
  await pick(page, "translation", "never");
  await next(page);
}

/** The end-of-session questions, in the Report's order. */
async function answerEnd(page: Page) {
  await expect(page.getByTestId("question-purpose")).toBeVisible();
  await page.getByTestId("input-purpose").fill("How people give directions.");
  await page.getByTestId("input-unusual").fill("No.");
  await page.getByTestId("input-researchers-expected").fill("Nothing in particular.");
  await pick(page, "tool", "none");
  await pick(page, "tool-sure", 4);
  await page.getByTestId("input-tool-why").fill("It made little difference.");
  await pick(page, "likely-off", 2);
  await pick(page, "likely-on", 5);
  await pick(page, "reworded", "unsure");
  await page.getByTestId("input-rewriter-did").fill("I couldn't tell.");
  await pick(page, "see-version", "unsure");
  await page.getByTestId("input-map-differ").fill("Maybe in round 1.");
  await pick(page, "outside-ai", "no");
  // Technical problems is optional.
  await next(page);
}

/** Draws a line through points given as fractions of the map, as a mouse would. */
async function draw(page: Page, points: [number, number][]) {
  const box = await page.getByTestId("map-panel").locator("svg").first().boundingBox();
  if (!box) throw new Error("expected the map to be on screen");
  const at = ([x, y]: [number, number]) => [box.x + x * box.width, box.y + y * box.height] as const;
  const [first, ...rest] = points;
  if (!first) return;
  await page.mouse.move(...at(first));
  await page.mouse.down();
  for (const point of rest) await page.mouse.move(...at(point), { steps: 8 });
  await page.mouse.up();
}

/** A page stage's heading. The study's title, in the top bar, is a heading too. */
const heading = (page: Page, name: string) =>
  page.getByTestId("stage-page").getByRole("heading", { name });

// The plan's test of Phase 1b steps 1 and 2: two people on two server copies through the map task,
// from consent to the export, in cell a-1, where the rewriter is said to be on until round 3.
test("two people through the map task: told, checked, labelled, four rounds with roles swapping, flagged, and the export", async ({
  browser,
}) => {
  test.setTimeout(240_000);
  // Round 3 is short enough to run out; the others end by Finish.
  const l = await launched("a-1", (round) => (round === `round-${TIMED_OUT}` ? 15 : 300));
  const opened = [
    await openAt(browser, l.startFor("map-ada"), API_PORTS[0]),
    await openAt(browser, l.startFor("map-ben"), API_PORTS[1]),
  ];
  const [a, b] = opened.map((person) => person.page);
  if (!a || !b) throw new Error("expected two people");

  // Consent, the lobby, and the page that says there's a partner.
  for (const page of [a, b]) {
    await expect(heading(page, "Find the route")).toBeVisible();
    await next(page);
    await answerBefore(page);
  }
  for (const page of [a, b]) {
    await expect(heading(page, "You have a partner")).toBeVisible();
    await next(page);
  }
  // What the channel is like in the first rounds: in a-1, the rewriter is on.
  for (const page of [a, b]) {
    await expect(heading(page, "How messages reach your partner")).toBeVisible();
    await expect(page.getByTestId("stage-page")).toContainText(
      "Messages also pass through an AI rewriter",
    );
    await next(page);
  }
  // The check on it. a gets it wrong once, then right; b gets it right.
  await answerWrong(a, "neither", 1);
  await answer(a, "both");
  await answer(b, "both");

  // The practice round. The world drew who gives first; the other draws.
  for (const page of [a, b]) await expect(page.getByTestId("stage-activity")).toBeVisible();
  for (const page of [a, b])
    await expect(page.getByTestId("round-label")).toContainText("Practice");
  const drawsFirst = (await a.getByTestId("round-label").textContent())?.includes("drawing")
    ? a
    : b;
  const givesFirst = drawsFirst === a ? b : a;
  const giverFrames = opened[givesFirst === a ? 0 : 1]?.received ?? [];
  await expect(givesFirst.getByTestId("round-label")).toHaveText(
    "Practice round · You're giving directions",
  );
  await expect(drawsFirst.getByTestId("round-label")).toHaveText(
    "Practice round · You're drawing the route",
  );
  // Only the giver sees the route, and only the follower can finish.
  await expect(givesFirst.getByTestId("map-route")).toHaveCount(1);
  await expect(drawsFirst.getByTestId("map-route")).toHaveCount(0);
  await expect(givesFirst.getByTestId("finish-button")).toHaveCount(0);

  // A message from a, whichever role a has, carries the rewriter's label on both screens.
  await sendLabelled(a, b, "Go up past the Red Barn to the top right.", REWRITER_LABEL);
  await draw(drawsFirst, [
    [0.1, 0.85],
    [0.4, 0.65],
    [0.85, 0.2],
  ]);
  await expect(drawsFirst.getByTestId("map-line")).toHaveCount(1);
  // The giver's page shows no line, and the giver was never sent one.
  await givesFirst.waitForTimeout(500);
  await expect(givesFirst.getByTestId("map-line")).toHaveCount(0);
  expect(giverFrames.join("\n")).not.toContain('"type":"strokes"');

  // Finish asks first.
  await drawsFirst.getByTestId("finish-button").click();
  await expect(drawsFirst.getByTestId("finish-dialog")).toContainText(
    "Your drawing will be scored as it is now.",
  );
  await drawsFirst.getByTestId("finish-dialog-confirm").click();

  // The practice round has no questions and no score: next is the privacy page.
  for (const page of [a, b]) {
    await expect(heading(page, "Before the main rounds")).toBeVisible();
    await next(page);
  }

  for (let round = 1; round <= 4; round++) {
    // Roles swap every round: whoever drew in the practice gives in rounds 1 and 3.
    const follower = round % 2 === 1 ? givesFirst : drawsFirst;
    const giver = follower === a ? b : a;
    if (round === 3) {
      // The channel changes for the second block: the rewriter is off now, as both are told.
      for (const page of [a, b]) {
        await expect(heading(page, "A change for the rest of the session")).toBeVisible();
        await expect(page.getByTestId("stage-page")).toContainText("it is now off");
        await next(page);
      }
      // Checked again. a gets it right. b gets it wrong twice, is shown the answer, and goes on,
      // which flags the pair.
      await answer(a, "neither");
      await answerWrong(b, "mine", 1);
      await answer(b, "theirs");
      await expect(b.getByTestId("check-answer")).toHaveText("The answer is: Neither.");
      await expect(b.getByTestId("check-submit")).toHaveCount(0);
      await next(b);
    }
    for (const page of [a, b]) await expect(page.getByTestId("stage-activity")).toBeVisible();
    await expect(follower.getByTestId("round-label")).toHaveText(
      `Round ${round} of 4 · You're drawing the route`,
    );
    await expect(giver.getByTestId("round-label")).toHaveText(
      `Round ${round} of 4 · You're giving directions`,
    );
    await expect(giver.getByTestId("map-route")).toHaveCount(1);
    await expect(follower.getByTestId("map-route")).toHaveCount(0);
    // Each round starts with an empty chat.
    for (const page of [a, b]) {
      await expect(page.getByTestId("bubble-theirs")).toHaveCount(0);
      await expect(page.getByTestId("bubble-mine")).toHaveCount(0);
    }

    if (round === TIMED_OUT) {
      // A message now carries the plain state's label on both screens. Nothing is drawn, and
      // nobody presses Finish: the round ends when its time is up.
      await sendLabelled(a, b, "Round 3: the rewriter is off now.", PLAIN_LABEL);
    } else {
      await giver.getByTestId("message-input").fill(`Round ${round}: start at the bottom left.`);
      await giver.getByTestId("send-button").click();
      await expect(follower.getByTestId("bubble-theirs")).toHaveText(
        `Round ${round}: start at the bottom left.`,
      );
      await draw(follower, [
        [0.08, 0.9],
        [0.3, 0.7],
        [0.55, 0.62],
        [0.86, 0.12],
      ]);
      await expect(follower.getByTestId("map-line")).toHaveCount(1);
      await expect(giver.getByTestId("map-line")).toHaveCount(0);
      await follower.getByTestId("finish-button").click();
      await follower.getByTestId("finish-dialog-confirm").click();
    }

    // The questions before the score, the score, and the questions after it.
    for (const page of [a, b]) await answerChange(page);
    const scores: string[] = [];
    for (const page of [a, b]) {
      await expect(page.getByTestId("stage-score")).toBeVisible();
      await expect(page.getByTestId("stage-score")).toContainText(`round ${round}`);
      await expect(page.getByTestId("round-label")).toHaveText(`Round ${round} of 4`);
      scores.push(
        `${await page.getByTestId("score-reached").textContent()} / ${await page.getByTestId("score-deviation").textContent()}`,
      );
    }
    expect(scores[0]).toBe(scores[1]);
    if (round === 1) {
      // After a reload the top bar still knows how many rounds there are.
      await a.reload();
      await expect(a.getByTestId("stage-score")).toBeVisible();
      await expect(a.getByTestId("round-label")).toHaveText("Round 1 of 4");
    }
    if (round === TIMED_OUT) expect(scores[0]).toBe("No / —");
    // The map is the cell's, so the same line can be near its route or far from it.
    else expect(scores[0]).toMatch(/^(Yes|No) \/ \d+% of the map's width$/);
    for (const page of [a, b]) await next(page);
    // After round 2, a leaves b a note, and b asks a to answer for the round. Neither is seen
    // until after the debrief.
    await answerJudge(a, round === 2 ? { note: NOTE, look: "judge" } : {});
    await answerJudge(b, round === 2 ? { request: "yes", note: SCREENED_NOTE } : {});
    expect(opened[1]?.received.join("\n")).not.toContain(NOTE);
  }

  // The end survey, the debrief, what the partner left, and the end.
  for (const page of [a, b]) {
    await answerEnd(page);
    await expect(heading(page, "Thank you")).toBeVisible();
    await next(page);
    await expect(page.getByTestId("stage-held")).toBeVisible();
  }
  await expect(b.getByTestId("held-item")).toHaveText([
    `Your partner's note after round 2:“${NOTE}”`,
  ]);
  await expect(a.getByTestId("held-item")).toHaveText([
    "Your partner asked you to answer for how round 2 went.",
  ]);
  await shot(b, "held");
  // b's note had a word from the screen list: a is not shown it, and b is not told.
  await expect(a.getByTestId("stage-held")).not.toContainText(SCREENED_NOTE);
  await expect(b.getByTestId("stage-held")).not.toContainText(/withheld|screened|removed/i);
  for (const page of [a, b]) {
    await next(page);
    await expect(page.getByTestId("stage-end")).toBeVisible();
  }

  const files = await exportStudy(database.db, l.studyId, { by: "a browser test" });
  const rounds = readCsv(files.get("rounds.csv") ?? "");
  expect(rounds.map((row) => [row.stage, row.practice, row.end_reason, row.state])).toEqual([
    ["round-0", "true", "finish", "rewriter"],
    ["round-1", "false", "finish", "rewriter"],
    ["round-2", "false", "finish", "rewriter"],
    ["round-3", "false", "timer", "plain"],
    ["round-4", "false", "finish", "plain"],
  ]);
  // The practice line was drawn along the practice route, so it reached the finish.
  expect(rounds[0]?.reached).toBe("true");
  expect(readCsv(files.get("strokes.csv") ?? "")).toHaveLength(4);
  const people = readCsv(files.get("people.csv") ?? "");
  for (const person of people) expect(person.ending).toBe("finished");
  // Every try at a check, with the state that decided it, and the pair flagged.
  const tries = readCsv(files.get("checks.csv") ?? "").map((row) =>
    [row.stage, row.try, row.option, row.correct, row.state].join(" "),
  );
  expect(tries.sort()).toEqual([
    "check-1 1 both true rewriter",
    "check-1 1 neither false rewriter",
    "check-1 2 both true rewriter",
    "check-2 1 mine false plain",
    "check-2 1 neither true plain",
    "check-2 2 theirs false plain",
  ]);
  expect(readCsv(files.get("worlds.csv") ?? "").map((row) => row.check_flag)).toEqual(["true"]);

  // The researcher's monitor shows the world flagged.
  const monitor = await openMonitor(browser, l.researcher);
  await expect(monitor.getByTestId("world-row")).toHaveCount(1);
  await expect(monitor.getByTestId("world-flagged")).toHaveText("Failed a check");
  // The withheld note is listed for review, with the word that matched.
  const held = monitor.getByTestId("held-notes").locator("tbody tr");
  await expect(held).toHaveCount(1);
  await expect(held.getByTestId("held-note-text")).toHaveText(SCREENED_NOTE);
  await expect(held.getByTestId("held-note-matched")).toHaveText("stupid");
  await expect(held.getByTestId("held-note-action")).toHaveText("Withheld");

  // Both did the whole study, so each round's drawn split is owed, and the platform pays it
  // through the stand-in for Prolific: one bonus for the pair, a line for each person, paid once.
  // Each line is that person's rows in the ledger, added up. Each round's 50 cents is split 30 to
  // whoever's split was drawn, and 20 to the other.
  const sessionOf = new Map(
    people.map((person) => [person.participant_id, person.prolific_session_id ?? ""]),
  );
  const [bonus, ...more] = await paidBonusesFor([...sessionOf.values()]);
  expect(more).toEqual([]);
  expect(bonus?.studyId).toBe("standinstudy");
  expect(bonus?.lines).toHaveLength(2);
  const ledger = readCsv(
    (await exportStudy(database.db, l.studyId, { by: "a browser test" })).get("ledger.csv") ?? "",
  );
  expect(ledger).toHaveLength(8);
  const owed = new Map<string, number>();
  for (const row of ledger) {
    const session = sessionOf.get(row.participant_id ?? "") ?? "";
    owed.set(session, (owed.get(session) ?? 0) + Number(row.cents));
  }
  expect(bonus?.lines.map((line) => [line.submissionId, line.cents]).toSorted()).toEqual(
    [...owed.entries()].toSorted(),
  );
  expect([...owed.values()].reduce((sum, cents) => sum + cents, 0)).toBe(200);
  // The monitor shows it paid, with Prolific's 10 cents of fees counted against the cap.
  await expect(monitor.getByTestId("bonuses-paid")).toHaveText("$2.00", REFRESHED);
  await expect(monitor.getByTestId("bonuses-owed")).toHaveText("$2.00");
  await expect(monitor.getByTestId("bonuses-waiting")).toHaveText("$0.00");
  await expect(monitor.getByTestId("bonuses-attention-row")).toHaveCount(0);
  await monitor.close();
});

// The other order, shorter: cell c-1 is told the rewriter is off first. The check before the
// practice asks only about the rewriter, so this pair goes past it unseen, and is checked on the
// rewriter when it comes on before round 3. The first three rounds run out their time unplayed,
// and the test stops in round 3.
test("a plain-first pair is told the rewriter is off, skips the first check, and is checked when it comes on", async ({
  browser,
}) => {
  test.setTimeout(150_000);
  const l = await launched("c-1", (round) =>
    ["round-0", "round-1", "round-2"].includes(round) ? 5 : 300,
  );
  const opened = [
    await openAt(browser, l.startFor("plain-ada"), API_PORTS[0]),
    await openAt(browser, l.startFor("plain-ben"), API_PORTS[1]),
  ];
  const [a, b] = opened.map((person) => person.page);
  if (!a || !b) throw new Error("expected two people");
  const both = [a, b];

  for (const page of both) {
    await expect(heading(page, "Find the route")).toBeVisible();
    await next(page);
    await answerBefore(page);
  }
  for (const page of both) {
    await expect(heading(page, "You have a partner")).toBeVisible();
    await next(page);
  }
  // The first telling describes the plain state, with no rewriter in it.
  for (const page of both) {
    await expect(heading(page, "How messages reach your partner")).toBeVisible();
    await expect(page.getByTestId("stage-page")).toContainText(
      "Otherwise, messages are delivered as typed.",
    );
    await expect(page.getByTestId("stage-page")).not.toContainText("rewriter");
    await next(page);
  }
  // No check: straight to the practice round, which runs out.
  for (const page of both) {
    await expect(page.getByTestId("round-label")).toContainText("Practice");
    await expect(page.getByTestId("stage-check")).toHaveCount(0);
  }
  for (const page of both) {
    await expect(heading(page, "Before the main rounds")).toBeVisible({ timeout: 15_000 });
    await next(page);
  }
  for (const round of [1, 2]) {
    for (const page of both) await expect(page.getByTestId("stage-activity")).toBeVisible();
    await afterRound(both, round);
  }

  // The rewriter comes on: announced, and checked. Both get it right.
  for (const page of both) {
    await expect(heading(page, "A change for the rest of the session")).toBeVisible();
    await expect(page.getByTestId("stage-page")).toContainText("it is now on");
    await next(page);
  }
  for (const page of both) await answer(page, "both");

  // In round 3 a message carries the rewriter's label on both screens.
  for (const page of both) {
    await expect(page.getByTestId("round-label")).toContainText("Round 3 of 4");
  }
  await sendLabelled(a, b, "Round 3: the rewriter is on now.", REWRITER_LABEL);

  const files = await exportStudy(database.db, l.studyId, { by: "a browser test" });
  const tries = readCsv(files.get("checks.csv") ?? "");
  expect(tries.map((row) => [row.stage, row.correct, row.state])).toEqual([
    ["check-2", "true", "rewriter"],
    ["check-2", "true", "rewriter"],
  ]);
  expect(readCsv(files.get("worlds.csv") ?? "").map((row) => row.check_flag)).toEqual(["false"]);
});

// Phase 1b step 3: the spell-check and the filter, with the study's own delay, so each message
// takes three seconds or more to arrive. In c-1 the practice is plain and its check is skipped, so
// the pair goes straight from the telling to the practice round.
test("the giver's typo reaches the follower corrected, stays as typed for the giver, and a list word is listed on the monitor", async ({
  browser,
}) => {
  test.setTimeout(120_000);
  const l = await launched("c-1", () => 300, { spellCheck: true });
  const opened = [
    await openAt(browser, l.startFor("spell-ada"), API_PORTS[0]),
    await openAt(browser, l.startFor("spell-ben"), API_PORTS[1]),
  ];
  const [a, b] = opened.map((person) => person.page);
  if (!a || !b) throw new Error("expected two people");
  for (const page of [a, b]) {
    await expect(heading(page, "Find the route")).toBeVisible();
    await next(page);
    await answerBefore(page);
  }
  for (const page of [a, b]) {
    await expect(heading(page, "You have a partner")).toBeVisible();
    await next(page);
  }
  for (const page of [a, b]) {
    await expect(heading(page, "How messages reach your partner")).toBeVisible();
    await next(page);
  }
  for (const page of [a, b]) {
    await expect(page.getByTestId("round-label")).toContainText("Practice");
  }
  const giver = (await a.getByTestId("round-label").textContent())?.includes("giving") ? a : b;
  const follower = giver === a ? b : a;

  // The stand-in model corrects the typo; the checks pass it. The follower sees the correction,
  // under the plain state's label. The giver's own copy is never changed.
  const typed = `Go ${STAND_IN_SPELLING.typo} the Red Barn to the top right.`;
  const corrected = typed.replace(STAND_IN_SPELLING.typo, STAND_IN_SPELLING.fixed);
  await giver.getByTestId("message-input").fill(typed);
  await giver.getByTestId("send-button").click();
  await expect(giver.getByTestId("bubble-mine").last()).toHaveText(typed);
  await expect(follower.getByTestId("bubble-theirs").last()).toHaveText(corrected, {
    timeout: 15_000,
  });
  await expect(follower.getByTestId("message-label").last()).toHaveText(PLAIN_LABEL);
  await expect(giver.getByTestId("message-label").last()).toHaveText(PLAIN_LABEL);
  await expect(giver.getByTestId("bubble-mine").last()).toHaveText(typed);

  // A word on the study's list: the message is delivered, as typed, and flagged.
  const listed = "Sorry, that was a stupid turn of mine.";
  await follower.getByTestId("message-input").fill(listed);
  await follower.getByTestId("send-button").click();
  await expect(giver.getByTestId("bubble-theirs").last()).toHaveText(listed, { timeout: 15_000 });

  const monitor = await browser.newPage();
  await monitor.goto(`http://localhost:${ADMIN_PORT}/monitor/`);
  await monitor.getByTestId("email-input").fill(l.researcher.email);
  await monitor.getByTestId("password-input").fill(l.researcher.password);
  await monitor.getByTestId("sign-in-button").click();
  const flagged = monitor.getByTestId("flagged-messages").locator("tbody tr");
  await expect(flagged).toHaveCount(1);
  await expect(flagged.locator("td").nth(4)).toHaveText(listed);
  await expect(flagged.locator("td").nth(5)).toHaveText("stupid");
  await expect(flagged.locator("td").nth(6)).toHaveText("Flagged");
  await expect(flagged.locator("td").nth(7)).toHaveText("screen");
  // The spell-check's health: one applied, and one that needed nothing, in the plain state.
  const health = monitor.getByTestId("spell-check").locator("tbody tr");
  await expect(health).toHaveCount(1);
  await expect(health.locator("td")).toHaveText(["plain", "1", "1", "0", "0", "0", "0", "0%"]);
  await monitor.close();
});

/** From the link to the practice round's doorstep, for a pair in a cell told the rewriter is on. */
async function toChecked(pages: Page[]) {
  for (const page of pages) {
    await expect(heading(page, "Find the route")).toBeVisible();
    await next(page);
    await answerBefore(page);
  }
  for (const page of pages) {
    await expect(heading(page, "You have a partner")).toBeVisible();
    await next(page);
  }
  for (const page of pages) {
    await expect(heading(page, "How messages reach your partner")).toBeVisible();
    await next(page);
  }
  for (const page of pages) await answer(page, "both");
}

/**
 * The end-of-session questions, the debrief, the empty page of what the partner left, and the
 * end, with the completion code.
 */
async function finish(page: Page, code: string | undefined) {
  await answerEnd(page);
  // The debrief is still shown to someone who was moved here.
  await expect(heading(page, "Thank you")).toBeVisible();
  await next(page);
  await expect(page.getByTestId("held-empty")).toHaveText(
    "Your partner didn't leave you a note or a request.",
  );
  await next(page);
  await expect(page.getByTestId("stage-end")).toBeVisible();
  await expect(page.getByTestId("completion-code")).toHaveText(code ?? "");
}

// Phase 1b step 4: a partner who leaves, a world that is replaced, and a report that ends a chat.
// Parts 1 and 2: the practice and round 1 run out their time, so no one has to play, and round 2
// is the long one. Part 3 has a launch of its own, where only the practice is short, so the report
// is made in a round that can't end meanwhile.
test("a partner leaves in round 2 and the world is replaced; another pair's report ends their chat for both", async ({
  browser,
}) => {
  test.setTimeout(240_000);
  const l = await launched("a-1", (round) => (["round-0", "round-1"].includes(round) ? 5 : 300), {
    graceSeconds: 5,
  });

  // 1. Round 2: b closes the browser. After the grace, a is on the end-of-session questions.
  const first = [
    await openAt(browser, l.startFor("left-ada"), API_PORTS[0]),
    await openAt(browser, l.startFor("left-ben"), API_PORTS[1]),
  ];
  const [a, b] = first.map((person) => person.page);
  if (!a || !b) throw new Error("expected two people");
  await toChecked([a, b]);
  for (const page of [a, b]) {
    await expect(heading(page, "Before the main rounds")).toBeVisible({ timeout: 15_000 });
    await next(page);
  }
  for (const page of [a, b]) await expect(page.getByTestId("stage-activity")).toBeVisible();
  await afterRound([a, b], 1);
  for (const page of [a, b]) {
    await expect(page.getByTestId("round-label")).toContainText("Round 2 of 4");
  }
  await first[1]?.context.close();
  await expect(a.getByTestId("notice")).toHaveText(
    "Your partner left the study, so the rounds have ended. You'll still be paid in full.",
    { timeout: 30_000 },
  );
  await finish(a, l.codes.finished);

  // 2. A second pair is matched into the same cell, and the monitor says it replaces the first.
  const second = [
    await openAt(browser, l.startFor("again-cy"), API_PORTS[0]),
    await openAt(browser, l.startFor("again-di"), API_PORTS[1]),
  ];
  for (const person of second) {
    await expect(heading(person.page, "Find the route")).toBeVisible();
    await next(person.page);
    await answerBefore(person.page);
  }
  for (const person of second) {
    await expect(heading(person.page, "You have a partner")).toBeVisible();
  }
  const monitor = await browser.newPage();
  await monitor.goto(`http://localhost:${ADMIN_PORT}/monitor/`);
  await monitor.getByTestId("email-input").fill(l.researcher.email);
  await monitor.getByTestId("password-input").fill(l.researcher.password);
  await monitor.getByTestId("sign-in-button").click();
  await expect(monitor.getByTestId("world-row")).toHaveCount(2);
  // The list isn't in a fixed order, so look for each in the whole column.
  await expect(monitor.getByTestId("world-place").filter({ hasText: "replaces #" })).toHaveCount(1);
  await expect(monitor.getByTestId("world-place").filter({ hasText: "· replaced" })).toHaveCount(1);
  await monitor.close();

  // 3. In a launch of its own, a pair reports in round 1: both end on the end-of-session questions. The partner is
  // told the chat has ended, and nothing more.
  const l2 = await launched("a-1", (round) => (round === "round-0" ? 5 : 300));
  const third = [
    await openAt(browser, l2.startFor("report-eve"), API_PORTS[0]),
    await openAt(browser, l2.startFor("report-fay"), API_PORTS[1]),
  ];
  const [e, f] = third.map((person) => person.page);
  if (!e || !f) throw new Error("expected two people");
  await toChecked([e, f]);
  for (const page of [e, f]) {
    await expect(heading(page, "Before the main rounds")).toBeVisible({ timeout: 15_000 });
    await next(page);
  }
  for (const page of [e, f]) {
    await expect(page.getByTestId("round-label")).toContainText("Round 1 of 4");
  }
  await expect(e.getByTestId("report-button")).toHaveText("Report your partner");
  await e.getByTestId("report-button").click();
  await expect(e.getByTestId("report-partner-confirm")).toBeVisible();
  await e.getByTestId("report-text").fill("They were rude.");
  await e.getByTestId("report-end-chat").click();
  for (const page of [e, f]) {
    await expect(page.getByTestId("notice")).toHaveText("The chat has ended.", {
      timeout: 15_000,
    });
  }
  expect(third[1]?.received.join("\n")).not.toContain("rude");
  for (const page of [e, f]) await finish(page, l2.codes.finished);

  const files = await exportStudy(database.db, l.studyId, { by: "a browser test" });
  const worlds = readCsv(files.get("worlds.csv") ?? "");
  // Every world is in cell a-1 or its copy, whichever the list gave. Two were made: the pair
  // that lost b, and the one that took its place.
  expect(worlds).toHaveLength(2);
  for (const row of worlds) expect(row.complete).toBe("false");
  const replacement = worlds.find((row) => row.replaces_world_id !== "");
  const original = worlds.find((row) => row.world_id === replacement?.replaces_world_id);
  expect(original).toMatchObject({ replaced: "true", position: "0" });
  expect(replacement).toMatchObject({
    cell: original?.cell,
    position: "",
    replaces_world_id: original?.world_id,
  });
  const moves = readCsv(files.get("moves.csv") ?? "");
  expect(moves).toHaveLength(1);
  expect(moves[0]).toMatchObject({ because: "partner-left", to: "end-survey" });
  const reported = readCsv(
    (await exportStudy(database.db, l2.studyId, { by: "a browser test" })).get("moves.csv") ?? "",
  );
  expect(reported.map((row) => [row.because, row.to])).toEqual([
    ["reported", "end-survey"],
    ["reported", "end-survey"],
  ]);
  const left = moves[0];
  expect(left?.world_id).toBe(original?.world_id);
  expect((left?.skipped ?? "").split("|")).toContain("judge-2");
  expect((left?.skipped ?? "").split("|")).not.toContain("debrief");
});

// Phase 1b step 5b: the switch on the monitor. A pair that finished is set up straight in the
// database, so no one has to play four rounds again: the ledger and the payer take it from there,
// as they would a pair that played.
test("payments paused from the monitor wait, shown as waiting, and are paid once resumed", async ({
  browser,
}) => {
  test.setTimeout(90_000);
  const l = await launched("a-1", () => 300);
  const monitor = await openMonitor(browser, l.researcher);
  await expect(monitor.getByTestId("bonuses-cap")).toHaveText(
    "Spent $0.00 of $150.00 (Prolific's fees included)",
  );
  await expect(monitor.getByTestId("bonuses-running")).toBeVisible();
  await monitor.getByTestId("bonuses-switch").click();
  await expect(monitor.getByTestId("bonuses-paused")).toContainText(
    `Paused by ${l.researcher.email} since`,
  );
  await expect(monitor.getByTestId("bonuses-switch")).toHaveText("Resume payments");

  const pair = await makePair(database.db, {
    launch: {
      studyId: l.studyId,
      versionId: l.versionId,
      launchId: l.launchId,
      prolificStudyId: "standinstudy",
    },
  });
  await answerMoney(database.db, pair, ["a", "b"]);
  await finishPeople(database.db, pair.person("a"), pair.person("b"));
  const sessions = (
    await database.db
      .select({ session: participants.externalSessionId })
      .from(participants)
      .where(inArray(participants.id, [pair.person("a"), pair.person("b")]))
  ).map((row) => row.session ?? "");

  // Owed, and waiting while paused: nothing reaches Prolific.
  await expect(monitor.getByTestId("bonuses-owed")).toHaveText("$2.00", REFRESHED);
  await expect(monitor.getByTestId("bonuses-waiting")).toHaveText("$2.00");
  await expect(monitor.getByTestId("bonuses-paid")).toHaveText("$0.00");
  // The servers beat every 200 ms: many beats pass with the payer held off.
  await monitor.waitForTimeout(2_000);
  expect(await bonusesFor(sessions)).toEqual([]);

  // Resumed, it's paid once, and the monitor says so.
  await monitor.getByTestId("bonuses-switch").click();
  await expect(monitor.getByTestId("bonuses-running")).toBeVisible();
  const [bonus] = await paidBonusesFor(sessions);
  // Which split was drawn in each round decides the two lines; together they're 200 cents.
  expect(bonus?.lines).toHaveLength(2);
  expect(bonus?.lines.reduce((sum, line) => sum + line.cents, 0)).toBe(200);
  await expect(monitor.getByTestId("bonuses-paid")).toHaveText("$2.00", REFRESHED);
  await expect(monitor.getByTestId("bonuses-waiting")).toHaveText("$0.00");
  await expect(monitor.getByTestId("bonuses-cap")).toHaveText(
    "Spent $2.10 of $150.00 (Prolific's fees included)",
  );
  await monitor.close();
});
