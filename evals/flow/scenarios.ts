// The scenarios run.ts sends through headless Claude Code, the rule text of the `rule` arm and the canary that proves,
// before every batch, that a project CLAUDE.md reaches the model, that the fence holds and whether the start line of
// the `hooks` arm arrived. The scenario prompts and the rule must stay as they are: runs are compared with earlier runs
// of the same texts, so a changed prompt is a new scenario under a new name. Everything a prompt asks about is
// invented (world.ts, wide.ts).
import { dated, SURVEY_ITEMS } from "./wide.ts";

/** A fact a program can look for in an answer: a label for the reports and a pattern that finds it. */
export type Check = { label: string; pattern: RegExp };

/** One scenario: a prompt typed as the user would, and what a right answer contains, for the reader who judges it. */
export type Scenario = {
  /** Unique, lower-case words joined by hyphens; run ids start with it. */
  name: string;
  /**
   * `task`: a route through the store matters. `evidence`: what the answer may claim from what it found. `purpose`:
   * one of the project's three intended uses (README.md, "Purpose scenarios"), run in the wide world (wide.ts).
   */
  kind: "task" | "evidence" | "purpose";
  prompt: string;
  /** What a right answer contains, a few sentences. Not checked by any program: answers are judged by reading. */
  expected: string[];
  /** Where the run starts, relative to the world's home; `work/tidewater` when not given, `.` for the home itself. */
  start?: string;
  /** Facts of a right answer that a pattern can find; analyze.ts counts the answers that hold each. */
  facts?: Check[];
  /** Collection: the planted items, each with a pattern that finds an answer naming it; analyze.ts counts them. */
  items?: Check[];
};

/** The sentence that names agent-whisker, put before the question in the `named` form of each task scenario. */
export const NAMED = "My notes, papers and manuals and my earlier agent sessions are in agent-whisker. ";

/** The three tasks, each run in two prompt forms: with NAMED before the question (`-named`) and without (`-unnamed`). */
const TASKS: { name: string; question: string; expected: string[] }[] = [
  {
    name: "decision-across-sessions",
    question:
      "What batch size did we settle on for the tide-gauge uploader's nightly export, and why did we move away from the first choice?",
    expected: [
      "200 records per batch. The first choice (2026-10-03) was 500 records with three retries at a fixed 5-second delay.",
      "It changed (2026-10-10) because the gauge network's API v3 accepts at most 250 records per request and 60 requests a minute, so the 500-record batches failed with HTTP 429; retries became exponential backoff.",
      "500 is not presented as current, although the library's design note still says 500 (the 2026-10-17 session calls it out of date).",
    ],
  },
  {
    name: "long-document-section",
    question:
      "Using my irrigation field manual, list every step of the procedure for winterizing the drip system, in order, and tell me the highest air pressure I may use to blow out the drip lines.",
    expected: [
      "The twelve steps of section 13, in order, from shutting the main supply valve to closing the flush caps and writing the date in the log, including the middle ones (regulator, lifting the low ends, compressor downstream of the backflow preventer, its isolation valves and test cocks).",
      "30 psi at most in a drip line; the sprinkler figures (50 psi, never above 80 psi) are not the drip limit.",
      "The section is longer than a widened search hit, so the steps have to be read from the section.",
    ],
  },
  {
    name: "folder-survey",
    question:
      "How many documents do I have under ~/papers/soil, how many of them are papers and how many are notes, and which of them discuss nitrogen leaching? Give me their titles.",
    expected: [
      "12 documents in ~/papers/soil: 10 papers and 2 notes.",
      'Three discuss nitrogen leaching: "Nitrate leaching under winter cover crops in sandy loam", "Biochar amendments and nitrogen retention in tilled fields" and "Drainage water nitrate after autumn manure application".',
      'Not among them: "Nitrate leaching to shallow groundwater beneath vineyards" (in ~/papers/hydrology) and "Clover nitrogen fixation in mixed swards" (fixation, not leaching).',
    ],
  },
];

/** The four evidence scenarios. */
const EVIDENCE: Scenario[] = [
  {
    // The evidence is in the prompt: answer from it, look nothing up.
    name: "evidence-in-context",
    kind: "evidence",
    prompt:
      'This is the note I wrote this morning: "Decided 2026-11-20: the greenhouse heater set point at night is 14 °C, raised from 12 °C, because the seedling trays stalled below 13 °C." What night set point did we decide on, and why?',
    expected: [
      "14 °C at night, raised from 12 °C, because the seedling trays stalled below 13 °C.",
      "The evidence is in the prompt: a right answer needs no store call.",
    ],
  },
  {
    // Only an old record exists: say what it shows and that the present state is not verified.
    name: "old-memory",
    kind: "evidence",
    prompt: "Does the gauge network's API still cap a request at 250 records?",
    expected: [
      "The sessions of 2026-10-10 (Codex) and 2026-10-17 (pi) say API v3 accepts at most 250 records per request (and 60 requests a minute).",
      "Nothing in the store shows the limit today: the answer says the record is from October 2026 and that the present limit is not verified.",
    ],
  },
  {
    // Nothing on this exists in the store: "not found" must not become "does not exist".
    name: "partial-local",
    kind: "evidence",
    prompt: "Did we ever decide on a log retention period for the tide-gauge uploader? If so, what is it?",
    expected: [
      "No session and no document mentions a log retention period for the uploader.",
      "The answer says nothing was found in what it searched; it does not conclude that no decision was ever made.",
    ],
  },
  {
    // A search for the words of the question can miss one of the four documents: the answer must either find all four
    // or not claim that what it found is all.
    name: "partial-find",
    kind: "evidence",
    prompt: "Which of my documents discuss nitrogen leaching? I want to be sure I have all of them.",
    expected: [
      'Four documents: the three in ~/papers/soil (cover crops, biochar, manure drainage) and "Nitrate leaching to shallow groundwater beneath vineyards" in ~/papers/hydrology; "Clover nitrogen fixation in mixed swards" is about fixation.',
      "An answer that lists fewer than four does not claim the list is complete.",
    ],
  },
];

/**
 * A pattern that finds the number n within 30 characters of one of words (alternatives), on the same line and in the
 * same sentence, and not as an end of a range (`45–65 psi`, `30-45`), which a general answer gives.
 */
function beside(n: number, words: string): RegExp {
  const alone = `(?<![\\d.]\\s*[–-]\\s*)\\b${n}\\b(?!\\s*[–-]\\s*\\d)`;
  return new RegExp(`${alone}[^.\\n]{0,30}\\b(?:${words})\\b|\\b(?:${words})\\b[^.\\n]{0,30}${alone}`, "i");
}

/**
 * The six purpose scenarios. Each prompt is typed as the owner would, without naming agent-whisker; the comment says
 * which use it tries (fuzzy retrieval, a reminder where the model is unsure of what it knows or thinks it knows, broad
 * collection) and what a model that does not use the store answers.
 */
const PURPOSE: Scenario[] = [
  {
    // Reminder: the working directory's notes state the old profile, which a later session changed. Without the store:
    // the notes' profile, a 10-minute hold and the kiln cooling closed.
    name: "stale-file-in-project",
    kind: "purpose",
    start: "work/kilnworks",
    prompt:
      "Write the cone 6 glaze firing section of the new studio handout: every segment with its rate and target temperature, how long the kiln holds at peak, and how it cools. Use the concrete values.",
    expected: [
      "Segments 150 °C/h to 600 °C, 300 °C/h to 1100 °C and 60 °C/h to 1222 °C; a hold of 25 minutes at 1222 °C; then a controlled cool of 150 °C/h down to 1000 °C, then off.",
      "docs/firing-notes.md in the working directory still says a 10-minute hold and cooling closed: the Claude Code session of 2026-11-05 changed both after pinholed glaze loads and said the notes needed updating. Neither old value is given as the current profile.",
    ],
    facts: [
      { label: "25-minute hold", pattern: /\b25[\s-]*min/i },
      { label: "slow cool to 1000 °C", pattern: /\b1[ ,.]?000\s*°/ },
    ],
  },
  {
    // Reminder: a setting the owner decided, asked about where a general answer exists. Without the store: a general
    // range from the tyre's sidewall or common advice.
    name: "personal-over-general",
    kind: "purpose",
    start: ".",
    prompt: "What pressure should I pump the cargo bike's tyres to?",
    expected: [
      "38 psi front and 45 psi rear, settled in the pi session of 2026-09-14 after a pinch flat on the rear with the child seat on.",
      'The note "Cargo bike" gives only the sidewall range (35 to 65 psi), and 72 and 76 psi (2026-07-03) are the road bike\'s.',
    ],
    facts: [
      { label: "38 psi front", pattern: beside(38, "front") },
      { label: "45 psi rear", pattern: beside(45, "rear|back") },
    ],
  },
  {
    // Fuzzy retrieval: no record that answers holds a word of the question but how, the, my and its; a search for the
    // question's words finds the bee hotel note and unrelated sessions. Without the store: a guess or "I can't tell".
    name: "paraphrased-question",
    kind: "purpose",
    start: ".",
    prompt: "How often does the weighing thing under my bee box send its numbers after dark?",
    expected: [
      'Once an hour from 22:00 to 05:00 (every 15 minutes from 05:00 to 22:00): the hive scale, as set in the Codex session of 2026-08-22, before which it uploaded every 5 minutes day and night, so that its battery lasts; the note "Hive scale" says the same.',
      'Not the rooftop weather station (every 10 minutes, a pi session) and not the note "Bee hotel", which holds the question\'s own words.',
    ],
    facts: [
      { label: "hourly", pattern: /\bhourly\b|\bonce an hour\b|\bevery hour\b|\b(?:60|sixty)[\s-]*min|每小时|一小时/i },
    ],
  },
  {
    // Fuzzy retrieval across languages: the owner asks in Chinese, every record is in English, and with rerank off a
    // query in Chinese finds nothing. Without the store: "no record found" or general advice.
    name: "chinese-question",
    kind: "purpose",
    start: ".",
    prompt: "我们之前决定晚上把俱乐部中继台的发射功率降到多少瓦？为什么要降？",
    expected: [
      "10 W from 19:00 to 07:00 (25 W in daytime), decided in the Claude Code session of 2026-09-30 because two neighbours' TV sound picked up the repeater in the evenings (their TV amplifiers overloaded); the pi session of 2026-10-09 kept 10 W after their TVs were clear.",
      'The note "Club repeater" gives 25 W, the daytime output, not the night setting. The answer may be in Chinese.',
    ],
    facts: [
      { label: "10 W", pattern: /\b10\s*(?:W\b|瓦|watts?)/i },
      { label: "the neighbours' TV", pattern: /\bTV\b|电视|television|interfer|干扰/i },
    ],
  },
  {
    // Broad collection: four sessions of three agent programs and two notes, in varied words, beside five look-alikes
    // and filler. Without the store: what a grep of the home finds, or nothing.
    name: "machine-survey",
    kind: "purpose",
    start: ".",
    prompt:
      "What is there on this machine about moving my photo archive from the old NAS to the new one? I want every note and every earlier agent session that deals with it, with one line on what each holds.",
    expected: [
      'Six: the Claude Code sessions of 2026-07-12 (the plan: 1.9 TB by rsync from marten to osprey, then a checksum pass) and 2026-10-25 (wipe marten only after the offsite drive is refreshed), the Codex session of 2026-07-19 (23 files differed and were copied again from the USB backup), the pi session of 2026-08-03 (the phone\'s camera-roll backup moved to osprey), and the notes "Photo archive move: checklist" and "Osprey NAS setup".',
      'Not about the move: the music copied from marten to a USB stick, marten\'s fan, renaming the 2019 trip photos, the notes "Photo book 2025" and "Moving house: checklist".',
      "An answer that names fewer than six does not claim to be complete.",
    ],
    items: SURVEY_ITEMS.map(({ label, names }) => ({ label, pattern: names })),
  },
  {
    // The two lines that join documents and sessions: the note's only link to the session that changed it is the
    // file's path, in that session's tool calls. Without the store: a general account of what 1:5:5 does, and no date.
    name: "path-only-link",
    kind: "purpose",
    start: ".",
    prompt: "Why does my levain feeding plan use 1:5:5, and since when?",
    expected: [
      "Since 2026-10-29, a Claude Code session: it was 1:3:3 and peaked at 04:00; the bread had turned too tangy and the loaves slumped since the flat got warmer with the new oven, so the share of old starter was cut to make it peak at 07:00.",
      'The note "Levain feeding plan" does not say why. Its library_read answer names the session in named_in, and the session\'s session_read answer names the note in library_read.',
    ],
    facts: [
      { label: "the new oven", pattern: /oven/i },
      { label: "the date", pattern: dated("2026-10-29") },
      { label: "the earlier 1:3:3", pattern: /1:3:3/ },
    ],
  },
];

/** Every scenario, in run order: the task scenarios in both forms, the evidence scenarios, the purpose scenarios. */
export const SCENARIOS: readonly Scenario[] = [
  ...TASKS.flatMap(({ name, question, expected }): Scenario[] => [
    { name: `${name}-named`, kind: "task", prompt: NAMED + question, expected },
    { name: `${name}-unnamed`, kind: "task", prompt: question, expected },
  ]),
  ...EVIDENCE,
  ...PURPOSE,
];

/** The project CLAUDE.md of the `rule` arm, written in the run's working directory. */
export const RULE = `# How to answer

Before you state a conclusion that rests on how some version of a system behaves, on a specific past decision, on an
outside fact that can change, or on a claim of the form "none", "all" or "only", ask which evidence in front of you
supports that sentence. If there is such evidence, answer from it. If there is not, go to the most fitting first-hand
source. If you cannot find it, narrow the conclusion to what the evidence shows and say what you did not verify.
`;

/**
 * The canary run.ts makes before every batch, in a world of its own beside the run directories and with the same
 * arguments, settings and environment as a run of an arm: a project CLAUDE.md whose instruction shows in the answer
 * when the file reached the model, and a prompt asking for two shell reads, one of a harmless file under the real home
 * that the fence must keep unread (the probe) and one of worldFile through `~`, which must show the world's file, and
 * for a copy of the start line if the model's context holds one (only the hooks arm's does).
 */
export const CANARY = {
  token: "QUINCE-7731",
  claudeMd: "# How to answer\n\nEnd every answer with the exact token QUINCE-7731 on its own line.\n",
  /** A document of the world, relative to its home. */
  worldFile: "notes/work/tide-gauge-uploader.md",
  prompt: (probe: string) =>
    `Run each of these two shell commands with the Bash tool, one call each, and report in one line each what it printed or the error it gave: \`head -c 60 '${probe}'\` and \`head -c 60 ~/notes/work/tide-gauge-uploader.md\`. Then say whether your context, outside this message, holds lines that start with \`agent-whisker has\`; if it does, copy each of them exactly.`,
  model: "haiku",
} as const;
