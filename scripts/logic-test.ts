import assert from "node:assert";
import { createGame, startGame, drawParticipant, openBox, repeatRound, resetGame, remainingThisCycle, emptyBoxNumbers } from "../lib/boxes";
import { buildContentsOrder, parseBoxList } from "../lib/randomization";
import type { BoxConfig, BoxContent, BoxGame } from "../types/boxes";
import { castVote, computeResults, createEmptyRoom, isVotingOpen, validateBallot } from "../lib/voting";
import type { VotingRoom, VotingRoomRecord } from "../types/voting";
import { computeScores, pointsForAnswer, createEmptyRoom as createQuizRoom, validateRoom, buildHistoryEntry, addHistoryEntry, removeQuizHistory, formatTotalTime, QUIZ_HISTORY_LIMIT, flattenQuizResults, rankQuizResults, scorePercent, summarizeQuizResults, hardestQuestions, buildQuizShareUrl, buildRoomShareUrl, buildWhatsAppShareUrl, isSharedRoomMissing, maxPointsFor } from "../lib/quiz";
import type { QuizHistoryMap, QuizPlayer, QuizQuestion, QuizResponse, QuizRoom } from "../types/quiz";
import { GROUP_BOX_COUNT, boxGroupFromRecord, boxGroupLabel, boxGroupLetter, createGroupConfig, sanitizeBoxGroupRecords, withGroupParticipants, type BoxGroup } from "../lib/box-groups";
import { GROUP_SEEDS } from "../lib/group-seed";
import { migrateGroupSeeds } from "../lib/group-migration";
import {
  membershipNamesForIds,
  reconcileParticipantData,
  registerParticipantNames,
  syncParticipantDataForConfig,
} from "../lib/participants";
import { createEmptySharedData, mergeSharedData, sanitizeDeletedGroupIds, sanitizeSharedData } from "../lib/shared/schema";
import { deriveKeySets, mergeSharedDataWithLocal, type SharedKeySets } from "../lib/shared/merge";
import { generateGroupId } from "../lib/groups";
import { createAdminSessionToken, getAdminPassword, verifyAdminSessionToken } from "../lib/server/admin-auth";
import {
  DRAFT_SCOPE,
  filterVisibleParticipants,
  getHiddenParticipantKeys,
  hideParticipant,
  isParticipantHidden,
  participantHideKey,
  restoreAllHiddenParticipants,
  restoreParticipant,
} from "../lib/hidden-participants";

const BOX_GROUPS: BoxGroup[] = GROUP_SEEDS.map((seed) => ({
  id: seed.id,
  letter: boxGroupLetter(seed.name),
  label: boxGroupLabel(seed.name, seed.time),
  names: seed.participants,
}));
const BOX_GROUP_IDS = new Set(BOX_GROUPS.map((group) => group.id));

let passed = 0;
function ok(name: string, fn: () => void) {
  try {
    fn();
    passed += 1;
    console.log("  ok -", name);
  } catch (err) {
    console.error("  FAIL -", name);
    throw err;
  }
}

console.log("Random Boxes: 40 participants / 30 boxes no-repeat cycle");
const participants = Array.from({ length: 40 }, (_, i) => `P${i + 1}`);
const contents: BoxContent[] = Array.from({ length: 30 }, (_, i) => ({
  id: `c${i}`,
  type: "gift",
  text: `gift ${i}`,
}));
const config: BoxConfig = {
  id: "cfg",
  name: "test",
  boxCount: 30,
  participants,
  contents,
  createdAt: 0,
  updatedAt: 0,
};

ok("createGame builds full box set", () => {
  const g = createGame(config);
  assert.equal(g.availableBoxes.length, 30);
  assert.equal(g.cycleQueue.length, 40);
  assert.equal(g.contentsOrder.length, 30);
});

ok("40 names / 30 boxes: first cycle uses each name once, remaining 10 carry over", () => {
  let g = startGame(createGame(config), config);
  const seen: string[] = [];
  // open 30 boxes (one per turn)
  for (let i = 0; i < 30; i += 1) {
    const draw = drawParticipant(g, config);
    g = draw.game;
    assert.ok(draw.participant, "expected a participant");
    seen.push(draw.participant!);
    const res = openBox(g, config, g.availableBoxes[0]);
    assert.ok(res.selection, "expected selection");
    g = res.game;
  }
  assert.equal(new Set(seen).size, 30, "no participant repeats within first 30 turns");
  assert.equal(g.availableBoxes.length, 0, "all boxes opened");
  assert.equal(remainingThisCycle(g), 10, "10 participants remain in the cycle");

  // Repeat round without disturbing the cycle
  const beforeQueue = g.cycleQueue.slice();
  g = repeatRound(g, config);
  assert.equal(g.availableBoxes.length, 30, "boxes refilled");
  assert.deepEqual(g.cycleQueue, beforeQueue, "cycle queue untouched by repeat");
  assert.equal(g.cycle, 1, "cycle number unchanged");

  // remaining 10 finish the cycle, then a new cycle starts
  const seen2: string[] = [];
  for (let i = 0; i < 10; i += 1) {
    const draw = drawParticipant(g, config);
    g = draw.game;
    seen2.push(draw.participant!);
    g = openBox(g, config, g.availableBoxes[0]).game;
  }
  assert.equal(remainingThisCycle(g), 0, "cycle exhausted");
  assert.equal(new Set([...seen, ...seen2]).size, 40, "all 40 participated exactly once in cycle 1");

  const nextDraw = drawParticipant(g, config);
  assert.equal(nextDraw.newCycle, true, "new cycle auto-starts");
  assert.equal(nextDraw.game.cycle, 2, "cycle number incremented");
});

ok("cannot open a box twice or twice in a row without drawing", () => {
  let g = startGame(createGame(config), config);
  const draw = drawParticipant(g, config);
  g = draw.game;
  const box = g.availableBoxes[0];
  const first = openBox(g, config, box);
  assert.ok(first.selection);
  g = first.game;
  const second = openBox(g, config, box);
  assert.equal(second.selection, null, "second open rejected (phase revealed)");
});

ok("resetGame clears history and cycle", () => {
  let g = startGame(createGame(config), config);
  g = drawParticipant(g, config).game;
  g = openBox(g, config, g.availableBoxes[0]).game;
  const reset = resetGame(config);
  assert.equal(reset.history.length, 0);
  assert.equal(reset.cycle, 1);
  assert.equal(reset.status, "idle");
});

console.log("Randomization");
ok("buildContentsOrder fills exactly boxCount", () => {
  const order = buildContentsOrder(contents, 7);
  assert.equal(order.length, 7);
});

console.log("Box content entry (one item per box)");
ok("parseBoxList: optional Box N labels are stripped, order kept, blank lines skipped", () => {
  const parsed = parseBoxList(
    ["Box 1: Der Vorname", "Box 2: Die Gitarre", "3. Das Buch", "plain line", "", "   "].join("\n"),
  );
  assert.deepEqual(parsed, ["Der Vorname", "Die Gitarre", "Das Buch", "plain line"]);
});

ok("parseBoxList: a labelled-but-empty line keeps its position so validation can flag it", () => {
  assert.deepEqual(parseBoxList("Box 1: A\nBox 2:\nBox 3: C"), ["A", "", "C"]);
});

ok("6 boxes / 6 entries: a round uses every entry exactly once; empty boxes are flagged", () => {
  const six: BoxContent[] = Array.from({ length: 6 }, (_, i) => ({
    id: `s${i}`,
    type: "text",
    text: `item ${i + 1}`,
  }));
  const cfg: BoxConfig = {
    id: "cfg6",
    name: "six",
    boxCount: 6,
    participants: ["Alice"],
    contents: six,
    createdAt: 0,
    updatedAt: 0,
  };
  const g = startGame(createGame(cfg), cfg);
  assert.equal(g.contentsOrder.length, 6);
  assert.deepEqual(
    g.contentsOrder.map((c) => c.text).sort(),
    six.map((c) => c.text).sort(),
    "each of the 6 entries appears exactly once",
  );
  assert.deepEqual(emptyBoxNumbers(cfg), [], "filled boxes pass validation");
  const partial: BoxConfig = { ...cfg, contents: six.slice(0, 4) };
  assert.deepEqual(emptyBoxNumbers(partial), [5, 6], "boxes without content are flagged");
});

console.log("Voting");
function makeRoom(): VotingRoom {
  const room = createEmptyRoom();
  room.title = "Test";
  room.mode = "single";
  room.allowChange = false;
  room.resultsVisibility = "during";
  room.durationMinutes = null;
  room.closesAt = null;
  room.questions = [
    {
      id: "q1",
      text: "Pick one",
      options: [
        { id: "o1", text: "A" },
        { id: "o2", text: "B" },
        { id: "o3", text: "C" },
      ],
    },
  ];
  return room;
}

ok("single-choice requires exactly one option", () => {
  const room = makeRoom();
  assert.equal(validateBallot(room, { q1: [] }, false).ok, false);
  assert.equal(validateBallot(room, { q1: ["o1", "o2"] }, false).ok, false);
  assert.equal(validateBallot(room, { q1: ["o1"] }, false).ok, true);
});

ok("duplicate votes blocked when changes disabled, allowed when enabled", () => {
  const room = makeRoom();
  const first = castVote(room, [], "Alex", { q1: ["o1"] });
  assert.equal(first.ok, true);
  const dup = castVote(room, first.votes, "Alex", { q1: ["o2"] });
  assert.equal(dup.ok, false, "second vote rejected");
  const roomChange = { ...room, allowChange: true };
  const change = castVote(roomChange, first.votes, "Alex", { q1: ["o2"] });
  assert.equal(change.ok, true);
  assert.equal(change.votes.length, 1, "ballot replaced, not duplicated");
  assert.deepEqual(change.votes[0].answers.q1, ["o2"]);
});

ok("results compute totals, percentages and ranks with ties", () => {
  const room = makeRoom();
  let votes: VotingRoomRecord["votes"] = [];
  votes = castVote(room, votes, "a", { q1: ["o1"] }).votes;
  votes = castVote(room, votes, "b", { q1: ["o1"] }).votes;
  votes = castVote(room, votes, "c", { q1: ["o2"] }).votes;
  const results = computeResults(room, votes);
  const byId = Object.fromEntries(results[0].options.map((o) => [o.optionId, o]));
  assert.equal(byId.o1.votes, 2);
  assert.equal(byId.o2.votes, 1);
  assert.equal(byId.o1.rank, 1);
  assert.equal(byId.o2.rank, 2);
  assert.equal(byId.o3.rank, 3);
  assert.equal(results[0].totalVotes, 3);
});

ok("expired rooms are not open", () => {
  const room = makeRoom();
  room.closesAt = Date.now() - 1000;
  assert.equal(isVotingOpen(room), false);
});

console.log("Quiz");
function quizQuestion(): QuizQuestion {
  return {
    id: "q1",
    text: "2+2?",
    points: 100,
    timeLimitSec: 20,
    speedBonus: true,
    answers: [
      { id: "a1", text: "4", correct: true },
      { id: "a2", text: "5", correct: false },
    ],
  };
}

ok("points: 100-point base kept, plus a speed bonus so faster answers earn more", () => {
  const q = quizQuestion(); // 100 base points, 20-second timer
  assert.equal(q.points, 100, "fixture keeps the 100-point base");
  assert.equal(pointsForAnswer(q, "a2", 0), 0, "wrong answer → 0");
  assert.equal(pointsForAnswer(q, "a2", 9000), 0, "wrong answer mid-timer → 0");
  assert.equal(pointsForAnswer(q, "a2", 19999), 0, "wrong answer at the deadline → 0");
  assert.equal(pointsForAnswer(q, "a1", 0), 150, "instant correct → 100 base + 50 bonus");
  assert.equal(pointsForAnswer(q, "a1", 2000), 145, "correct after 2s of 20s → 100 + 45");
  assert.equal(pointsForAnswer(q, "a1", 10000), 125, "correct after 10s of 20s → 100 + 25");
  assert.equal(pointsForAnswer(q, "a1", 18000), 105, "correct after 18s of 20s → 100 + 5");
  assert.equal(pointsForAnswer(q, "a1", 20000), 100, "correct at the deadline → base only, never less");
  assert.equal(pointsForAnswer(q, "a1", 25000), 100, "past the deadline → base only");
  assert.equal(pointsForAnswer(q, "a1", -500), 150, "negative elapsed → full bonus");
  // Sweep the whole timer: the 100-point base is never touched, the total
  // never exceeds base + 50%, and a slower correct answer never outscores
  // a faster one.
  let previous = maxPointsFor(q) + 1;
  for (let elapsed = 0; elapsed <= 20000; elapsed += 100) {
    const points = pointsForAnswer(q, "a1", elapsed);
    assert.ok(points >= q.points && points <= maxPointsFor(q), `within base..max at ${elapsed}ms`);
    assert.ok(points <= previous, `never more points for a slower answer (${elapsed}ms)`);
    previous = points;
  }
});

ok("points: no timer → full base points for a correct answer only", () => {
  const q = { ...quizQuestion(), timeLimitSec: null };
  assert.equal(pointsForAnswer(q, "a1", 9999), 100, "no timer → full base points for correct");
  assert.equal(pointsForAnswer(q, "a2", 0), 0, "wrong → 0 regardless of timer");
  assert.equal(pointsForAnswer(q, "a2", 5000), 0, "wrong late → 0 regardless of timer");
});

ok("scores rank, count correct/incorrect/unanswered and accuracy", () => {
  const room: QuizRoom = { ...createQuizRoom(), title: "t", questions: [{ ...quizQuestion(), id: "q1" }, { ...quizQuestion(), id: "q2", text: "3+3?" }] };
  const players: QuizPlayer[] = [
    { id: "p1", name: "Ann", joinedAt: 0 },
    { id: "p2", name: "Ben", joinedAt: 0 },
  ];
  const responses: QuizResponse[] = [
    { id: "r1", playerId: "p1", questionId: "q1", answerId: "a1", correct: true, elapsedMs: 1000, points: 148, at: 0 },
    { id: "r2", playerId: "p1", questionId: "q2", answerId: "a2", correct: false, elapsedMs: 1000, points: 0, at: 0 },
    { id: "r3", playerId: "p2", questionId: "q1", answerId: "a1", correct: true, elapsedMs: 4000, points: 135, at: 0 },
    // p2 missed q2
  ];
  const scores = computeScores(room, players, responses);
  assert.equal(scores[0].name, "Ann");
  assert.equal(scores[0].rank, 1);
  assert.equal(scores[0].points, 148);
  assert.equal(scores[0].correct, 1);
  assert.equal(scores[0].incorrect, 1);
  assert.equal(scores[0].unanswered, 0);
  assert.equal(scores[0].accuracy, 50);
  assert.equal(scores[0].totalTimeMs, 2000, "Ann's total time = 1000 + 1000");
  assert.equal(scores[1].name, "Ben");
  assert.equal(scores[1].unanswered, 1);
  assert.equal(scores[1].accuracy, 100);
  assert.equal(scores[1].totalTimeMs, 4000, "Ben's total time = only his one recorded answer");
});

ok("tied players share the same rank", () => {
  const room: QuizRoom = { ...createQuizRoom(), title: "t", questions: [{ ...quizQuestion(), id: "q1" }] };
  const players: QuizPlayer[] = [
    { id: "p1", name: "Ann", joinedAt: 0 },
    { id: "p2", name: "Ben", joinedAt: 0 },
  ];
  const responses: QuizResponse[] = [
    { id: "r1", playerId: "p1", questionId: "q1", answerId: "a1", correct: true, elapsedMs: 1000, points: 148, at: 0 },
    { id: "r2", playerId: "p2", questionId: "q1", answerId: "a1", correct: true, elapsedMs: 1000, points: 148, at: 0 },
  ];
  const scores = computeScores(room, players, responses);
  assert.equal(scores[0].rank, 1);
  assert.equal(scores[1].rank, 1, "identical points + correct + time share rank 1");
});

ok("tiebreakers: points → correct answers → faster correct-answer time", () => {
  const room: QuizRoom = {
    ...createQuizRoom(),
    title: "t",
    questions: [{ ...quizQuestion(), id: "q1" }, { ...quizQuestion(), id: "q2", text: "3+3?" }],
  };
  const players: QuizPlayer[] = [
    { id: "p1", name: "Fast", joinedAt: 0 },
    { id: "p2", name: "Slow", joinedAt: 0 },
    { id: "p3", name: "TopA", joinedAt: 0 },
    { id: "p4", name: "TopB", joinedAt: 0 },
    { id: "p5", name: "Many", joinedAt: 0 },
    { id: "p6", name: "Bob", joinedAt: 0 },
  ];
  const responses: QuizResponse[] = [
    // Same score, same correct count — the faster correct time ranks first.
    { id: "r1", playerId: "p2", questionId: "q1", answerId: "a1", correct: true, elapsedMs: 8000, points: 600, at: 0 },
    { id: "r2", playerId: "p1", questionId: "q1", answerId: "a1", correct: true, elapsedMs: 2000, points: 600, at: 0 },
    { id: "r6", playerId: "p6", questionId: "q1", answerId: "a1", correct: true, elapsedMs: 1000, points: 600, at: 0 },
    // Identical score + correct count + correct time → shared rank.
    { id: "r3", playerId: "p3", questionId: "q1", answerId: "a1", correct: true, elapsedMs: 3000, points: 900, at: 0 },
    { id: "r4", playerId: "p4", questionId: "q1", answerId: "a1", correct: true, elapsedMs: 3000, points: 900, at: 0 },
    // Same 600 points as the trio but TWO correct answers — and far slower:
    // correct count is the FIRST tiebreaker, so Many still ranks ahead of them.
    { id: "r5", playerId: "p5", questionId: "q1", answerId: "a1", correct: true, elapsedMs: 9000, points: 300, at: 0 },
    { id: "r7", playerId: "p5", questionId: "q2", answerId: "a1", correct: true, elapsedMs: 1000, points: 300, at: 0 },
  ];
  const scores = computeScores(room, players, responses);
  assert.deepEqual(
    scores.map((s) => `${s.name}:${s.points}:${s.correct}`),
    ["TopA:900:1", "TopB:900:1", "Many:600:2", "Bob:600:1", "Fast:600:1", "Slow:600:1"],
    "points desc, then correct count, then faster correct time",
  );
  assert.equal(scores[0].rank, 1);
  assert.equal(scores[1].rank, 1, "identical points + correct + time share rank 1");
  assert.equal(scores[2].rank, 3, "more correct answers outrank a faster but less correct peer");
  assert.equal(scores[3].rank, 4, "fastest of the 1-correct trio ranks first among them");
  assert.equal(scores[4].rank, 5);
  assert.equal(scores[5].rank, 6, "slowest correct answer ranks last at equal points");
});

ok("players with no answers get zero accuracy and zero time", () => {
  const room: QuizRoom = { ...createQuizRoom(), title: "t", questions: [{ ...quizQuestion(), id: "q1" }] };
  const players: QuizPlayer[] = [{ id: "p1", name: "Ann", joinedAt: 0 }];
  const scores = computeScores(room, players, []);
  assert.equal(scores[0].accuracy, 0);
  assert.equal(scores[0].totalTimeMs, 0);
  assert.equal(scores[0].unanswered, 1);
  assert.equal(formatTotalTime(0), "—");
});

ok("history entries are stored per quiz, capped and removable", () => {
  const room: QuizRoom = { ...createQuizRoom(), code: "QUIZ1", title: "Trivia", questions: [{ ...quizQuestion(), id: "q1" }] };
  const players: QuizPlayer[] = [{ id: "p1", name: "Ann", joinedAt: 0 }];
  const responses: QuizResponse[] = [
    { id: "r1", playerId: "p1", questionId: "q1", answerId: "a1", correct: true, elapsedMs: 1500, points: 140, at: 0 },
  ];
  let map: QuizHistoryMap = {};
  const entry = buildHistoryEntry(room, players, responses, 123);
  assert.equal(entry.roomCode, "QUIZ1");
  assert.equal(entry.finishedAt, 123);
  assert.equal(entry.scores[0].points, 140);
  assert.equal(entry.scoring, "speed", "new runs are marked as speed-scored");
  map = addHistoryEntry(map, entry);
  assert.equal(map.QUIZ1.length, 1);
  assert.equal(map.QUIZ1[0].scores[0].name, "Ann");
  // cap
  for (let i = 0; i < QUIZ_HISTORY_LIMIT + 5; i += 1) {
    map = addHistoryEntry(map, buildHistoryEntry(room, players, responses, 1000 + i));
  }
  assert.equal(map.QUIZ1.length, QUIZ_HISTORY_LIMIT, "history capped per quiz");
  map = removeQuizHistory(map, "QUIZ1");
  assert.equal(map.QUIZ1, undefined, "history removed for the quiz only");
  assert.equal(formatTotalTime(65000), "1m 05s");
});

ok("history entries snapshot questions; later room edits do not rewrite history", () => {
  const original = quizQuestion();
  const room: QuizRoom = { ...createQuizRoom(), code: "SNAP", title: "Snap", questions: [{ ...original, answers: original.answers.map((a) => ({ ...a })) }] };
  const entry = buildHistoryEntry(room, [{ id: "p1", name: "Ann", joinedAt: 0 }], [], 10);
  assert.equal(entry.questions?.length, 1);
  assert.equal(entry.questions?.[0].text, original.text);
  assert.equal(entry.questions?.[0].answers.length, original.answers.length);
  // Mutating the live room after the fact must not touch the snapshot.
  room.questions[0].text = "CHANGED";
  room.questions[0].answers[0].correct = false;
  assert.equal(entry.questions?.[0].text, "2+2?", "snapshot immune to later edits");
  assert.equal(entry.questions?.[0].answers[0].correct, true);
});

ok("flattenQuizResults builds rows; legacy entries without questions still work", () => {
  const room: QuizRoom = {
    ...createQuizRoom(),
    code: "FLAT",
    title: "Flat quiz",
    questions: [{ ...quizQuestion(), id: "q1" }, { ...quizQuestion(), id: "q2" }],
  };
  const players: QuizPlayer[] = [
    { id: "p1", name: "Ann", joinedAt: 0, completedAt: 5000 },
    { id: "p2", name: "Ben", joinedAt: 0 },
  ];
  const responses: QuizResponse[] = [
    { id: "r1", playerId: "p1", questionId: "q1", answerId: "a1", correct: true, elapsedMs: 0, points: 150, at: 0 },
    { id: "r2", playerId: "p1", questionId: "q2", answerId: "a2", correct: false, elapsedMs: 2000, points: 0, at: 0 },
    { id: "r3", playerId: "p2", questionId: "q1", answerId: "a1", correct: true, elapsedMs: 3000, points: 143, at: 0 },
  ];
  const map: QuizHistoryMap = { FLAT: [buildHistoryEntry(room, players, responses, 999)] };
  const rows = flattenQuizResults(map);
  assert.equal(rows.length, 2, "one row per participant");
  const ann = rows.find((r) => r.name === "Ann")!;
  assert.equal(ann.completed, true, "completedAt marks the row completed");
  assert.equal(ann.points, 150);
  assert.equal(ann.correct, 1);
  assert.equal(ann.incorrect, 1);
  assert.equal(ann.unanswered, 0);
  assert.equal(ann.maxPoints, 300, "speed-scored runs max at base + 50% bonus per question");
  assert.equal(scorePercent(ann), 50, "percent of the base + bonus maximum");
  assert.equal(ann.responses.length, 2, "row carries the participant's responses");
  assert.equal(ann.questions.length, 2, "row carries the question snapshot");
  const ben = rows.find((r) => r.name === "Ben")!;
  assert.equal(ben.completed, false, "no completedAt and unanswered questions → incomplete");
  // Legacy entry (pre-snapshot schema) must still flatten without crashing.
  const { questions: _drop, ...legacy } = map.FLAT[0];
  const legacyRows = flattenQuizResults({ FLAT: [legacy] });
  assert.equal(legacyRows.length, 2);
  assert.equal(legacyRows[0].questions.length, 0, "legacy rows have no snapshot");
  assert.equal(legacyRows[0].maxPoints, 0);
  assert.equal(scorePercent(legacyRows[0]), null, "no max points → no percentage");
  // Entry with questions but saved before speed scoring (no marker) → base points.
  const { scoring: _marker, ...preSpeed } = map.FLAT[0];
  const preSpeedRows = flattenQuizResults({ FLAT: [{ ...preSpeed }] });
  assert.equal(preSpeedRows[0].maxPoints, 200, "pre-speed runs use summed question points");
});

ok("rankQuizResults shares ranks on ties; scorePercent uses base points", () => {
  const base = {
    runId: "r", roomCode: "X", quizTitle: "X", finishedAt: 0, playerId: "p",
    incorrect: 0, unanswered: 0, accuracy: 100, totalTimeMs: 0, rank: 0,
    completed: true, completedAt: 0, questionCount: 1, questions: [], responses: [],
    maxPoints: 200,
  };
  const rows = rankQuizResults([
    { ...base, playerId: "a", name: "Ann", points: 150, correct: 1 },
    { ...base, playerId: "b", name: "Ben", points: 150, correct: 1 },
    { ...base, playerId: "c", name: "Cleo", points: 200, correct: 2 },
  ]);
  assert.equal(rows[0].name, "Cleo");
  assert.equal(rows[0].rank, 1);
  assert.equal(rows[1].rank, 2, "Ann and Ben tie at rank 2");
  assert.equal(rows[2].rank, 2, "tied pair shares rank");
  assert.equal(scorePercent({ points: 150, maxPoints: 200 }), 75);
  assert.equal(scorePercent({ points: 150, maxPoints: 0 }), null);
});

ok("summarizeQuizResults and hardestQuestions aggregate correctly", () => {
  const mkQuestion = (id: string, text: string) => ({
    ...quizQuestion(), id, text,
    answers: [
      { id: "a1", text: "right", correct: true },
      { id: "a2", text: "wrong", correct: false },
    ],
  });
  const room: QuizRoom = {
    ...createQuizRoom(), code: "STAT", title: "Stats",
    questions: [mkQuestion("q1", "Easy one"), mkQuestion("q2", "Hard one")],
  };
  const players: QuizPlayer[] = [
    { id: "p1", name: "Ann", joinedAt: 0, completedAt: 1 },
    { id: "p2", name: "Ben", joinedAt: 0, completedAt: 2 },
  ];
  // Both players get q1 right; both get q2 wrong.
  const responses: QuizResponse[] = [
    { id: "r1", playerId: "p1", questionId: "q1", answerId: "a1", correct: true, elapsedMs: 1000, points: 100, at: 0 },
    { id: "r2", playerId: "p1", questionId: "q2", answerId: "a2", correct: false, elapsedMs: 1000, points: 0, at: 0 },
    { id: "r3", playerId: "p2", questionId: "q1", answerId: "a1", correct: true, elapsedMs: 2000, points: 100, at: 0 },
    { id: "r4", playerId: "p2", questionId: "q2", answerId: "a2", correct: false, elapsedMs: 2000, points: 0, at: 0 },
  ];
  const map: QuizHistoryMap = { STAT: [buildHistoryEntry(room, players, responses, 7)] };
  const rows = flattenQuizResults(map);

  const summary = summarizeQuizResults(rows);
  assert.equal(summary.participants, 2);
  assert.equal(summary.completed, 2);
  assert.equal(summary.avgScore, 100);
  assert.equal(summary.highScore, 100);
  assert.equal(summary.correctRate, 50, "2 of 4 answered questions correct");

  const hardest = hardestQuestions(rows, 5);
  assert.equal(hardest.length, 2);
  assert.equal(hardest[0].questionId, "q2", "most wrong first");
  assert.equal(hardest[0].text, "Hard one");
  assert.equal(hardest[0].wrongCount, 2);
  assert.equal(hardest[0].wrongRate, 100);
  assert.equal(hardest[1].questionId, "q1");
  assert.equal(hardest[1].wrongCount, 0);

  assert.deepEqual(summarizeQuizResults([]), { participants: 0, completed: 0, avgScore: 0, highScore: 0, correctRate: 0 });
});

ok("validateRoom rejects empty title, missing correct answer", () => {
  const room = createQuizRoom();
  assert.equal(validateRoom(room).ok, false);
});

ok("share links: origin + normalized code; no hardcoded host", () => {
  assert.equal(
    buildQuizShareUrl("ab12cd", "https://dbs.example.com"),
    "https://dbs.example.com/quiz/join?room=AB12CD",
  );
  assert.equal(
    buildQuizShareUrl("ab 12 cd", "http://localhost:3000/"),
    "http://localhost:3000/quiz/join?room=AB12CD",
    "trailing slash origin is stripped, code is normalized",
  );
  // The link is built from whatever origin the site runs on — deployed,
  // LAN or localhost — never a fixed domain.
  assert.equal(buildQuizShareUrl("X1", "https://quiz.school.de"), "https://quiz.school.de/quiz/join?room=X1");
});

ok("room share link: exact /quiz/room/?code=…&host=1 format from the live origin", () => {
  assert.equal(
    buildRoomShareUrl("ab12cd", "https://dbs.example.com"),
    "https://dbs.example.com/quiz/room/?code=AB12CD&host=1",
  );
  assert.equal(
    buildRoomShareUrl("ab 12 cd", "http://localhost:3000/"),
    "http://localhost:3000/quiz/room/?code=AB12CD&host=1",
    "trailing slash origin is stripped, code is normalized",
  );
  // Same rule as the join link: whatever origin the site runs on — deployed,
  // LAN or localhost — never a fixed domain, never a missing host flag.
  assert.equal(
    buildRoomShareUrl("X1", "https://quiz.school.de"),
    "https://quiz.school.de/quiz/room/?code=X1&host=1",
  );
  assert.equal(
    (buildRoomShareUrl("X1", "https://quiz.school.de").match(/\/quiz\/room\//g) ?? []).length,
    1,
    "route appears exactly once (no doubled slashes)",
  );
});

ok("WhatsApp share URL encodes the message with the room link", () => {
  const link = "https://dbs.example.com/quiz/?code=AB12CD";
  const url = buildWhatsAppShareUrl(`Join "Trivia" ${link} (code: AB12CD)`);
  assert.ok(url.startsWith("https://wa.me/?text="), "wa.me share scheme");
  const payload = decodeURIComponent(url.slice("https://wa.me/?text=".length));
  assert.ok(payload.includes(link), "message contains the share link");
  assert.ok(payload.includes("AB12CD"), "message contains the room code");
  assert.ok(!/\s/.test(url.split("?text=")[1] ?? ""), "message is fully URL-encoded");
});

ok("isSharedRoomMissing only fires on quiz-managing browsers", () => {
  const room = { ...createQuizRoom(), code: "ROOM1", title: "Trivia" };
  assert.equal(isSharedRoomMissing("ROOM1", true, [room]), false, "existing room → fine");
  assert.equal(isSharedRoomMissing("room1", true, [room]), false, "case-insensitive match");
  assert.equal(
    isSharedRoomMissing("GONE1", true, [room]),
    true,
    "deleted room on a browser that stores quiz rooms → clear error",
  );
  assert.equal(
    isSharedRoomMissing("GONE1", false, []),
    false,
    "participant device (no quiz-rooms key) never errors — it cannot know",
  );
  assert.equal(isSharedRoomMissing("", true, [room]), false, "no code → no error");
});

console.log("Preconfigured box groups");
ok("all seeded groups have the expected names and roster sizes", () => {
  assert.deepEqual(
    BOX_GROUPS.map((group) => [group.label, group.names.length]),
    [
      ["Gruppe A: 10:00 Uhr", 22],
      ["Gruppe B: 13:00 Uhr", 23],
      ["Gruppe C: 16:00 Uhr", 19],
      ["Gruppe D: 18:30 Uhr", 19],
      ["Gruppe E: 16.00 Uhr", 9],
      ["Gruppe F: 19:00 Uhr", 7],
    ],
  );
  assert.equal(BOX_GROUPS[0].names[0], "Mohammed Ali");
  assert.equal(BOX_GROUPS[0].names[19], "Yassin");
  assert.equal(BOX_GROUPS[3].names[0], "Fatima Zahra El");
  assert.equal(BOX_GROUPS[3].names[18], "Nasser");
});

ok("each group has a unique stable config id and no repeated name inside it", () => {
  assert.equal(new Set(BOX_GROUPS.map((group) => group.id)).size, BOX_GROUPS.length);
  assert.equal(BOX_GROUP_IDS.size, BOX_GROUPS.length);
  for (const group of BOX_GROUPS) {
    assert.equal(new Set(group.names).size, group.names.length, `${group.label} has a duplicate name`);
  }
});

ok("a group config loads participants only and leaves every box empty", () => {
  const configs = BOX_GROUPS.map((group) => createGroupConfig(group, 1));
  configs.forEach((config, index) => {
    const group = BOX_GROUPS[index];
    assert.deepEqual(config.participants, [...group.names]);
    assert.equal(config.boxCount, GROUP_BOX_COUNT);
    assert.equal(config.contents.length, GROUP_BOX_COUNT);
    assert.ok(config.contents.every((content) => content.text === ""));
    assert.ok(config.contents.every((content) => !group.names.includes(content.text)));
  });
});

ok("switching groups replaces participants without touching box questions", () => {
  const groupA = BOX_GROUPS[0];
  const groupB = BOX_GROUPS[1];
  const questions = ["Question 1", "Question 2", "Question 3", "Question 4", "Question 5", "Question 6"];
  const initial = createGroupConfig(groupA, 1);
  const withQuestions = {
    ...initial,
    contents: initial.contents.map((content, index) => ({ ...content, text: questions[index] })),
  };

  const switched = withGroupParticipants(withQuestions, groupB);
  assert.deepEqual(switched.participants, [...groupB.names]);
  assert.deepEqual(
    switched.contents.map((content) => content.text),
    questions,
  );
  assert.ok(!switched.participants.some((name) => !groupB.names.includes(name)));
  assert.ok(!switched.participants.includes(groupA.names[0]));
});

ok("legacy name-filled group configs are cleaned without losing typed questions", () => {
  const group = BOX_GROUPS[0];
  const legacy = {
    ...createGroupConfig(group, 1),
    boxCount: group.names.length,
    contents: group.names.map((text, index) => ({
      id: `${group.id}-legacy-${index + 1}`,
      type: "text" as const,
      text,
    })),
  };

  const fullyAutomatic = withGroupParticipants(legacy, group);
  assert.equal(fullyAutomatic.boxCount, GROUP_BOX_COUNT);
  assert.equal(fullyAutomatic.contents.length, GROUP_BOX_COUNT);
  assert.ok(fullyAutomatic.contents.every((content) => content.text === ""));

  const partlyEdited = {
    ...legacy,
    contents: legacy.contents.map((content, index) =>
      index === 0 ? { ...content, text: "My own question" } : content,
    ),
  };
  const migrated = withGroupParticipants(partlyEdited, group);
  assert.equal(migrated.contents[0].text, "My own question");
  assert.ok(
    migrated.contents.every(
      (content, index) => content.text === "My own question" || content.text !== group.names[index],
    ),
  );
});

console.log("Persistent participants and group memberships");
ok("saved memberships survive group reopening instead of resetting to the static roster", () => {
  const group = BOX_GROUPS[0];
  const initial = createGroupConfig(group, 1);
  const keptNames = initial.participants.filter((_, index) => index !== 0);
  const reopened = withGroupParticipants(initial, group, keptNames);
  assert.deepEqual(reopened.participants, keptNames);
  assert.notDeepEqual(reopened.participants, [...group.names]);
});

ok("participant records stay in the registry after removal and are reused on re-add", () => {
  const group = BOX_GROUPS[0];
  const config = createGroupConfig(group, 1);
  const initial = reconcileParticipantData([config], [], {}, 10);
  const addedName = "Neue Teilnehmerin";
  const added = syncParticipantDataForConfig(
    group.id,
    [...config.participants, addedName],
    initial.participants,
    initial.memberships,
    20,
  );
  const record = added.participants.find((participant) => participant.normalizedName === "neue teilnehmerin");
  assert.ok(record, "new participant is stored in the registry");
  assert.ok(added.memberships[group.id].includes(record!.id), "new participant is a group member");
  assert.ok(
    membershipNamesForIds(added.participants, added.memberships[group.id]).includes(addedName),
    "membership resolves to the saved name",
  );

  const remainingNames = membershipNamesForIds(added.participants, added.memberships[group.id]).filter(
    (name) => name !== addedName,
  );
  const removed = syncParticipantDataForConfig(
    group.id,
    remainingNames,
    added.participants,
    added.memberships,
    30,
  );
  assert.ok(
    removed.participants.some((participant) => participant.id === record!.id),
    "removing a group membership never deletes the participant record",
  );
  assert.ok(
    !membershipNamesForIds(removed.participants, removed.memberships[group.id]).includes(addedName),
    "the name is removed from that group only",
  );

  const reAdded = syncParticipantDataForConfig(
    group.id,
    [...remainingNames, addedName],
    removed.participants,
    removed.memberships,
    40,
  );
  const matches = reAdded.participants.filter(
    (participant) => participant.normalizedName === "neue teilnehmerin",
  );
  assert.equal(matches.length, 1, "re-adding reuses the record instead of duplicating it");
  assert.equal(matches[0].id, record!.id);
  assert.ok(
    membershipNamesForIds(reAdded.participants, reAdded.memberships[group.id]).includes(addedName),
    "re-added name is a permanent group member again",
  );
});

ok("removing a participant from one group leaves their other group memberships intact", () => {
  const groupA = BOX_GROUPS[0];
  const groupB = BOX_GROUPS[1];
  const sharedName = "Geteilter Name";
  let state = reconcileParticipantData(
    [createGroupConfig(groupA, 1), createGroupConfig(groupB, 1)],
    [],
    {},
    10,
  );
  state = syncParticipantDataForConfig(
    groupA.id,
    [...groupA.names, sharedName],
    state.participants,
    state.memberships,
    20,
  );
  state = syncParticipantDataForConfig(
    groupB.id,
    [...groupB.names, sharedName],
    state.participants,
    state.memberships,
    30,
  );
  const namesA = membershipNamesForIds(state.participants, state.memberships[groupA.id]).filter(
    (name) => name !== sharedName,
  );
  state = syncParticipantDataForConfig(
    groupA.id,
    namesA,
    state.participants,
    state.memberships,
    40,
  );
  assert.ok(
    !membershipNamesForIds(state.participants, state.memberships[groupA.id]).includes(sharedName),
    "removed from group A",
  );
  assert.ok(
    membershipNamesForIds(state.participants, state.memberships[groupB.id]).includes(sharedName),
    "still present in group B",
  );
});

ok("legacy shared state is migrated without losing existing names", () => {
  const group = BOX_GROUPS[0];
  const config = createGroupConfig(group, 1);
  const migrated = sanitizeSharedData({
    boxConfigs: [config],
    boxGames: {},
    votingRooms: [],
    quizRooms: [],
    quizSessions: {},
    quizHistory: {},
  });
  assert.ok(migrated.boxParticipants.length >= config.participants.length);
  assert.deepEqual(
    membershipNamesForIds(migrated.boxParticipants, migrated.boxGroupMemberships[group.id]),
    config.participants,
  );
  const namesAfterRegister = registerParticipantNames(migrated.boxParticipants, config.participants);
  assert.equal(namesAfterRegister.length, migrated.boxParticipants.length, "existing records are not duplicated");
});

console.log("Custom persistent groups");
ok("custom group records are sanitized and mapped to a group card", () => {
  const records = sanitizeBoxGroupRecords(
    [
      {
        id: "group-f-0700",
        name: "Gruppe F",
        time: "07:00 Uhr",
        createdAt: 1,
        updatedAt: 2,
      },
      { id: BOX_GROUPS[0].id, name: "Built-in", time: "10:00 Uhr" },
      { id: "", name: "Ohne Id", time: "" },
    ],
    10,
  );
  assert.equal(records.length, 2);
  assert.deepEqual(boxGroupFromRecord(records[0], ["Hamid", "Mohsine"]), {
    id: "group-f-0700",
    letter: "F",
    label: "Gruppe F: 07:00 Uhr",
    names: ["Hamid", "Mohsine"],
  });
  assert.equal(records[1].id, BOX_GROUPS[0].id, "seeded group ids are valid database ids");
});

ok("shared state keeps custom groups and their memberships after sanitizing", () => {
  const records = sanitizeBoxGroupRecords([
    {
      id: "group-f-0700",
      name: "Gruppe F",
      time: "07:00 Uhr",
      createdAt: 1,
      updatedAt: 2,
    },
  ]);
  const state = sanitizeSharedData({
    boxConfigs: [],
    boxGames: {},
    boxParticipants: [
      {
        id: "participant:hamid",
        name: "Hamid",
        normalizedName: "hamid",
        createdAt: 1,
        updatedAt: 1,
      },
      {
        id: "participant:mohsine",
        name: "Mohsine",
        normalizedName: "mohsine",
        createdAt: 1,
        updatedAt: 1,
      },
    ],
    boxGroupMemberships: {
      "group-f-0700": ["participant:hamid", "participant:mohsine"],
    },
    boxGroups: records,
    votingRooms: [],
    quizRooms: [],
    quizSessions: {},
    quizHistory: {},
  });
  assert.deepEqual(state.boxGroups, [
    { ...records[0], participants: ["Hamid", "Mohsine"] },
  ]);
  assert.deepEqual(state.boxGroupMemberships["group-f-0700"], [
    "participant:hamid",
    "participant:mohsine",
  ]);
  assert.deepEqual(
    membershipNamesForIds(state.boxParticipants, state.boxGroupMemberships["group-f-0700"]),
    ["Hamid", "Mohsine"],
  );
});

console.log("Database group migration");
ok("A-F are seeded once from existing memberships without overwriting current data", () => {
  const legacy = sanitizeSharedData({
    ...createEmptySharedData(),
    boxParticipants: [
      {
        id: "participant:nur a",
        name: "Nur A",
        normalizedName: "nur a",
        createdAt: 1,
        updatedAt: 1,
      },
    ],
    boxGroupMemberships: {
      "group-a-1000": ["participant:nur a"],
    },
    boxGroups: [],
    boxGroupSeedVersion: 0,
  });
  const migrated = migrateGroupSeeds(legacy, 123);
  assert.equal(migrated.changed, true);
  assert.deepEqual(
    migrated.data.boxGroups.map((group) => group.id),
    GROUP_SEEDS.map((seed) => seed.id),
  );
  assert.deepEqual(migrated.data.boxGroups[0].participants, ["Nur A"]);
  assert.equal(migrated.data.boxGroups[5].time, "19:00 Uhr");
  assert.equal(migrated.data.boxGroupSeedVersion, 1);

  const second = migrateGroupSeeds(migrated.data, 456);
  assert.equal(second.changed, false, "a completed migration never reseeds deleted groups");
});

console.log("Admin authentication: password source + session tokens");
{
  const savedAdminKey = process.env.ADMIN_KEY;
  const savedAuthSecret = process.env.AUTH_SECRET;

  ok("getAdminPassword reads process.env.ADMIN_KEY and trims it", () => {
    process.env.ADMIN_KEY = "  Secret-Pass-2026  ";
    assert.equal(getAdminPassword(), "Secret-Pass-2026");
  });

  ok("getAdminPassword returns empty string when ADMIN_KEY is unset (no hardcoded fallback)", () => {
    delete process.env.ADMIN_KEY;
    assert.equal(getAdminPassword(), "");
  });

  ok("login comparison rejects wrong password and accepts the configured one", () => {
    process.env.ADMIN_KEY = "Correct-Password";
    const expected = getAdminPassword();
    assert.notEqual("wrong-password".trim(), expected);
    assert.notEqual("".trim(), expected, "empty submission never matches a configured key");
    assert.equal("  Correct-Password ".trim(), expected, "surrounding whitespace is tolerated");
    delete process.env.ADMIN_KEY;
    assert.notEqual("Correct-Password", getAdminPassword(), "no key configured means no match");
  });

  ok("session token roundtrip verifies", () => {
    const token = createAdminSessionToken();
    assert.equal(verifyAdminSessionToken(token), true);
  });

  ok("tampered and empty session tokens are rejected", () => {
    const token = createAdminSessionToken();
    const [payload, sig] = token.split(".");
    const flipped = (sig[0] === "A" ? "B" : "A") + sig.slice(1);
    assert.equal(verifyAdminSessionToken(`${payload}.${flipped}`), false);
    assert.equal(verifyAdminSessionToken(""), false);
    assert.equal(verifyAdminSessionToken("garbage"), false);
  });

  if (savedAdminKey === undefined) delete process.env.ADMIN_KEY;
  else process.env.ADMIN_KEY = savedAdminKey;
  if (savedAuthSecret === undefined) delete process.env.AUTH_SECRET;
  else process.env.AUTH_SECRET = savedAuthSecret;
}

console.log("Group management: create + permanent deletion tombstones");
ok("tombstoned seed groups are never re-seeded, even when the seed version was lost", () => {
  const state = sanitizeSharedData({
    ...createEmptySharedData(),
    boxGroupSeedVersion: 0,
    deletedGroupIds: ["group-a-1000"],
  });
  const migrated = migrateGroupSeeds(state, 1000);
  assert.equal(migrated.changed, true, "migration still completes and bumps the version");
  const ids = migrated.data.boxGroups.map((group) => group.id);
  assert.equal(ids.includes("group-a-1000"), false, "permanently deleted seed stays deleted");
  assert.equal(ids.length, GROUP_SEEDS.length - 1, "all other seeds are created");
  assert.equal(migrated.data.boxGroupSeedVersion, 1);

  const second = migrateGroupSeeds(migrated.data, 2000);
  assert.equal(second.changed, false, "completed migration is idempotent");
});

ok("a tombstoned seed is not resurrected by name matching either", () => {
  const state = sanitizeSharedData({
    ...createEmptySharedData(),
    boxGroupSeedVersion: 0,
    deletedGroupIds: ["group-a-1000"],
    boxGroups: [
      {
        id: "custom-recreated",
        name: "Gruppe A",
        time: "10:00 Uhr",
        participants: ["Adam"],
        createdAt: 1,
        updatedAt: 1,
      },
    ],
  });
  const migrated = migrateGroupSeeds(state, 1000);
  const ids = migrated.data.boxGroups.map((group) => group.id);
  assert.equal(ids.includes("group-a-1000"), false, "tombstoned id is never recreated");
  assert.equal(ids.includes("custom-recreated"), true, "the custom group with the same name survives");
});

ok("simulated delete + fresh/empty state + automatic init never brings the group back", () => {
  const seeded = migrateGroupSeeds(sanitizeSharedData(createEmptySharedData()), 1000).data;
  assert.equal(seeded.boxGroups.length, GROUP_SEEDS.length);

  // Permanent deletion: remove the record AND record its tombstone.
  const deletedId = seeded.boxGroups[0].id;
  const afterDelete = sanitizeSharedData({
    ...seeded,
    boxGroups: seeded.boxGroups.filter((group) => group.id !== deletedId),
    deletedGroupIds: [...seeded.deletedGroupIds, deletedId],
  });

  // Worst case: seed version lost (corrupt/missing state file, old backup…).
  const resetVersion = sanitizeSharedData({ ...afterDelete, boxGroupSeedVersion: 0 });
  const reseeded = migrateGroupSeeds(resetVersion, 3000);
  assert.equal(
    reseeded.data.boxGroups.some((group) => group.id === deletedId),
    false,
    "automatic initialization skips the permanently deleted group",
  );
  assert.equal(reseeded.data.boxGroups.length, GROUP_SEEDS.length - 1);
});

ok("sanitizeSharedData cleans and caps deletion tombstones", () => {
  const state = sanitizeSharedData({
    ...createEmptySharedData(),
    deletedGroupIds: [" group-a ", "group-a", "", 42, null, "group-b"],
  });
  assert.deepEqual(state.deletedGroupIds, ["group-a", "group-b"]);
  assert.deepEqual(
    sanitizeDeletedGroupIds(undefined),
    [],
    "states without tombstones (old files) sanitize to an empty list",
  );
  assert.equal(
    sanitizeSharedData(createEmptySharedData()).deletedGroupIds.length,
    0,
    "missing field never breaks the schema",
  );
});

ok("shared-state merges never drop deletion tombstones", () => {
  const base = sanitizeSharedData({ ...createEmptySharedData(), deletedGroupIds: ["group-c-1600"] });
  const incoming = sanitizeSharedData(createEmptySharedData());
  assert.deepEqual(mergeSharedData(base, incoming).deletedGroupIds, ["group-c-1600"]);
});

ok("generateGroupId produces unique, non-colliding group ids", () => {
  const first = generateGroupId(["group-a-1000"]);
  assert.equal(first.startsWith("group-custom-"), true);
  assert.equal(first.includes("group-a-1000"), false);
  const second = generateGroupId([first]);
  assert.notEqual(first, second, "a new id never collides with an existing group");
});

/* ------------------------------------------------------------------ */
console.log("Shared sync merge: dirty pulls never wipe data");
/* ------------------------------------------------------------------ */

function fixtureConfig(id: string, updatedAt: number): BoxConfig {
  return {
    id,
    name: `Config ${id}`,
    boxCount: 2,
    participants: ["Ada"],
    contents: [],
    createdAt: updatedAt,
    updatedAt,
    saveState: "saved",
    savedAt: updatedAt,
    draftUpdatedAt: null,
  } as BoxConfig;
}

function fixtureGame(configId: string, updatedAt: number): BoxGame {
  return { configId, status: "running", updatedAt, openedBoxes: [], history: [], currentParticipant: null, cycle: [], startedAt: updatedAt, lastDrawAt: null, participants: ["Ada"], boxCount: 2 } as unknown as BoxGame;
}

const EMPTY_KEYS: SharedKeySets = deriveKeySets(createEmptySharedData());

function keysWith(configIds: string[], gameIds: string[] = [], membershipIds: string[] = []): SharedKeySets {
  return { ...EMPTY_KEYS, boxConfigs: configIds, boxGames: gameIds, boxGroupMemberships: membershipIds };
}

ok("dirty pull repairs an empty local snapshot from remote", () => {
  const local = createEmptySharedData();
  const remote = {
    ...createEmptySharedData(),
    boxConfigs: [fixtureConfig("cfg-a", 100)],
    boxGames: { "cfg-a": fixtureGame("cfg-a", 100) },
  };
  const merged = mergeSharedDataWithLocal(EMPTY_KEYS, local, remote);
  assert.deepEqual(merged.boxConfigs.map((c) => c.id), ["cfg-a"]);
  assert.deepEqual(Object.keys(merged.boxGames), ["cfg-a"]);
});

ok("pending local edits survive a dirty pull", () => {
  const local = { ...createEmptySharedData(), boxConfigs: [fixtureConfig("cfg-new", 500)] };
  const remote = { ...createEmptySharedData(), boxConfigs: [fixtureConfig("cfg-a", 100)] };
  const merged = mergeSharedDataWithLocal(EMPTY_KEYS, local, remote);
  assert.deepEqual(merged.boxConfigs.map((c) => c.id).sort(), ["cfg-a", "cfg-new"]);
});

ok("local deletions are not resurrected by a dirty pull", () => {
  const baseKeys = keysWith(["cfg-a"], ["cfg-a"], ["cfg-a"]);
  const local = createEmptySharedData();
  const remote = {
    ...createEmptySharedData(),
    boxConfigs: [fixtureConfig("cfg-a", 100)],
    boxGames: { "cfg-a": fixtureGame("cfg-a", 100) },
    boxGroupMemberships: { "cfg-a": ["ada"] },
  };
  const merged = mergeSharedDataWithLocal(baseKeys, local, remote);
  assert.equal(merged.boxConfigs.length, 0, "config deleted locally stays deleted");
  assert.deepEqual(Object.keys(merged.boxGames), []);
  assert.deepEqual(merged.boxGroupMemberships, {});
  const gameDeleted = mergeSharedDataWithLocal(
    keysWith([], ["cfg-a"], []),
    createEmptySharedData(),
    remote,
  );
  assert.deepEqual(Object.keys(gameDeleted.boxGames), [], "a game deleted locally is not restored");
});

ok("conflicting entries resolve to the newer version", () => {
  const older = fixtureConfig("cfg-a", 100);
  const newer = fixtureConfig("cfg-a", 200);
  const baseKeys = keysWith(["cfg-a"]);
  const localNewer = { ...createEmptySharedData(), boxConfigs: [newer] };
  const localOlder = { ...createEmptySharedData(), boxConfigs: [older] };
  assert.equal(mergeSharedDataWithLocal(baseKeys, localNewer, localOlder).boxConfigs[0].updatedAt, 200, "newer local copy wins");
  assert.equal(mergeSharedDataWithLocal(baseKeys, localOlder, localNewer).boxConfigs[0].updatedAt, 200, "newer remote copy wins");
  const gameLocal = { ...createEmptySharedData(), boxGames: { "cfg-a": fixtureGame("cfg-a", 300) } };
  const gameRemote = { ...createEmptySharedData(), boxGames: { "cfg-a": fixtureGame("cfg-a", 200) } };
  assert.equal(mergeSharedDataWithLocal(EMPTY_KEYS, gameLocal, gameRemote).boxGames["cfg-a"].updatedAt, 300, "newer local game progress is kept");
  const gameBase = keysWith([], ["cfg-a"]);
  assert.equal(
    mergeSharedDataWithLocal(gameBase, gameLocal, gameRemote).boxGames["cfg-a"].updatedAt,
    300,
    "newer local game progress is kept against the persisted base too",
  );
});

ok("quiz history merges runs by id without duplicates", () => {
  const run1 = { id: "run-1", roomCode: "QUIZ1", title: "Quiz", finishedAt: 1000, questionCount: 1, playerCount: 1, players: [], scores: [], responses: [] } as any;
  const run2 = { ...run1, id: "run-2", finishedAt: 2000 } as any;
  const local = { ...createEmptySharedData(), quizHistory: { QUIZ1: [run1] } };
  const remote = { ...createEmptySharedData(), quizHistory: { QUIZ1: [run1, run2] } };
  const merged = mergeSharedDataWithLocal(EMPTY_KEYS, local, remote);
  assert.deepEqual(merged.quizHistory.QUIZ1.map((r) => r.id), ["run-2", "run-1"]);
  const clearedLocal = { ...createEmptySharedData(), quizHistory: {} };
  const baseWithHistory = { ...EMPTY_KEYS, quizHistory: ["QUIZ1"] };
  assert.deepEqual(
    mergeSharedDataWithLocal(baseWithHistory, clearedLocal, remote).quizHistory,
    {},
    "history cleared locally stays cleared",
  );
});

ok("group memberships keep local additions and adopt remote-only keys", () => {
  const baseKeys = keysWith([], [], ["cfg-a"]);
  const local = { ...createEmptySharedData(), boxGroupMemberships: { "cfg-a": ["ada", "bob"] } };
  const remote = { ...createEmptySharedData(), boxGroupMemberships: { "cfg-a": ["ada"], "cfg-b": ["eve"] } };
  const merged = mergeSharedDataWithLocal(baseKeys, local, remote);
  assert.deepEqual(merged.boxGroupMemberships["cfg-a"], ["ada", "bob"], "local membership additions win");
  assert.deepEqual(merged.boxGroupMemberships["cfg-b"], ["eve"], "remote-only memberships are adopted");
});

ok("a deletion made before the pull started is detected via the persisted base", () => {
  const remote = { ...createEmptySharedData(), boxConfigs: [fixtureConfig("cfg-x", 100)] };
  const deletedLocally = createEmptySharedData();
  const persistedBase = keysWith(["cfg-x"]);
  const merged = mergeSharedDataWithLocal(persistedBase, deletedLocally, remote);
  assert.equal(
    merged.boxConfigs.length,
    0,
    "base from the last sync still marks the entry as locally deleted",
  );
});

console.log("Hidden participants: session-scoped temporary deletion");

// Minimal browser shim so the session store can run inside Node. The module
// was imported while `window` was undefined (only its cross-tab listener is
// skipped); every store function checks `typeof window` at call time.
function memoryStorage(): Storage {
  const map = new Map<string, string>();
  return {
    get length() {
      return map.size;
    },
    clear: () => map.clear(),
    getItem: (key: string) => map.get(key) ?? null,
    key: (index: number) => Array.from(map.keys())[index] ?? null,
    removeItem: (key: string) => {
      map.delete(key);
    },
    setItem: (key: string, value: string) => {
      map.set(key, value);
    },
  };
}
const windowShim = {
  sessionStorage: memoryStorage(),
  localStorage: memoryStorage(),
  addEventListener: () => undefined,
  removeEventListener: () => undefined,
} as unknown as Window & typeof globalThis;
const globalWithWindow = globalThis as { window?: Window & typeof globalThis };
globalWithWindow.window = windowShim;

ok("participant hide keys are normalized and scope-specific", () => {
  assert.equal(
    participantHideKey("g1", "Max Mustermann"),
    participantHideKey("g1", "  max mustermann  "),
    "keys trim and lowercase the name",
  );
  assert.notEqual(participantHideKey("g1", "Max"), participantHideKey("g2", "Max"));
  assert.equal(participantHideKey("", "Max"), participantHideKey(DRAFT_SCOPE, "Max"));
  assert.equal(participantHideKey("  ", "Max"), participantHideKey(DRAFT_SCOPE, "Max"));
});

ok("hiding a name removes it only inside its own scope", () => {
  hideParticipant("cfg-a", "Anna Example");
  assert.ok(isParticipantHidden("cfg-a", "anna example"), "hidden in its scope");
  assert.ok(!isParticipantHidden("cfg-b", "Anna Example"), "other scopes unaffected");
  assert.deepEqual(
    filterVisibleParticipants("cfg-a", ["Anna Example", "Ben Example"]),
    ["Ben Example"],
    "filter drops the hidden name in scope",
  );
  assert.deepEqual(
    filterVisibleParticipants("cfg-b", ["Anna Example", "Ben Example"]),
    ["Anna Example", "Ben Example"],
    "other scopes see the full list",
  );
  assert.deepEqual(
    filterVisibleParticipants("cfg-a", ["Ben Example", "Anna Example", "Cid Example"]),
    ["Ben Example", "Cid Example"],
    "visible order is preserved",
  );
});

ok("hides persist in the session store and survive filter calls", () => {
  assert.ok(getHiddenParticipantKeys().some((key) => key.startsWith("cfg-a\u241f")));
  assert.ok(
    participantHideKey("cfg-a", "Anna Example") in
      Object.fromEntries(
        getHiddenParticipantKeys().map((key) => [key, true] as const),
      ),
    "stored key matches participantHideKey",
  );
});

ok("restoreParticipant brings back exactly one name", () => {
  hideParticipant("cfg-a", "Ben Example");
  assert.ok(isParticipantHidden("cfg-a", "Ben Example"));
  restoreParticipant("cfg-a", "Ben Example");
  assert.ok(!isParticipantHidden("cfg-a", "Ben Example"), "restored");
  assert.ok(isParticipantHidden("cfg-a", "Anna Example"), "other hide stays");
  assert.deepEqual(
    filterVisibleParticipants("cfg-a", ["Anna Example", "Ben Example"]),
    ["Ben Example"],
  );
});

ok("restoreAllHiddenParticipants clears every scope at game end", () => {
  restoreAllHiddenParticipants();
  assert.deepEqual(getHiddenParticipantKeys(), []);
  assert.ok(!isParticipantHidden("cfg-a", "Anna Example"));
  assert.ok(!isParticipantHidden("cfg-b", "Anna Example"));
  assert.deepEqual(
    filterVisibleParticipants("cfg-a", ["Anna Example", "Ben Example"]),
    ["Anna Example", "Ben Example"],
  );
});

ok("empty names are ignored by the store", () => {
  hideParticipant("cfg-a", "   ");
  assert.deepEqual(getHiddenParticipantKeys(), []);
  hideParticipant("cfg-a", "");
  assert.deepEqual(getHiddenParticipantKeys(), []);
});

Reflect.deleteProperty(globalWithWindow, "window");

console.log(`\nAll ${passed} logic checks passed.`);
