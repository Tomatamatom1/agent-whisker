// The invented material of the flow eval's base world: documents under a synthetic home and the sessions of three
// agents, as plain data. build.ts writes it out; the scenarios of scenarios.ts ask about it, and wide.ts adds the
// material of the purpose scenarios to it. Every name, path and fact here is made up. Filler text comes from a fixed
// seed, so two builds write the same bytes.

/** A document to write under the synthetic home and ingest into the user scope. */
export type WorldDocument = {
  /** Path relative to the synthetic home, with `/`. */
  path: string;
  kind: "note" | "paper";
  /** The text written to the file. A `.pdf` path is a stand-in: its text is what the fake pdftotext prints. */
  text: string;
};

/**
 * One entry of an invented session: who said it, and for a tool call the tool, its input and its output. A string
 * input is a command (Bash, a shell, pi's tools) or a description (Claude Code's other tools); an object input is the
 * call's arguments as the agent program records them (Claude Code and pi; Codex takes strings), in whose strings
 * build.ts replaces HOME_TOKEN with the world's home directory.
 */
export type WorldEntry =
  | { who: "user"; text: string }
  | { who: "assistant"; text: string }
  | { who: "tool"; tool: string; input: string | Record<string, string>; output: string };

/** Stands for the world's home directory (an absolute path) in a tool call's arguments; build.ts puts the path in. */
export const HOME_TOKEN = "<world-home>";

/** An invented session of one agent program. */
export type WorldSession = {
  harness: "claude" | "codex" | "pi";
  /** The native session id, a UUID. */
  id: string;
  /**
   * Working directory, relative to the build target. A project lies under `home/`, as a project lies in the user's home,
   * so the documents and session files are where a model searching from the project would look for them.
   */
  cwd: string;
  /** ISO time of the first entry; each later entry is 40 seconds after the one before. */
  start: string;
  entries: WorldEntry[];
  /** Claude Code only: subagents started from this session. */
  subagents?: { agentId: string; entries: WorldEntry[] }[];
};

/** A word that occurs only in the synthetic sessions, so a search for it shows which sessions a CLI reads. */
export const SESSION_MARKER = "kelpie-umbra-5521";

/** A deterministic generator of numbers in [0, 1): a 32-bit linear congruential generator. */
export function random(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return state / 2 ** 32;
  };
}

/** Sentences of filler on a subject, about bytes long, built from its words. */
export function filler(next: () => number, words: readonly string[], bytes: number): string {
  const pick = () => words[Math.floor(next() * words.length)] ?? "";
  const sentences: string[] = [];
  let length = 0;
  while (length < bytes) {
    const sentence = `${capital(pick())} ${pick()} ${pick()} the ${pick()} ${pick()}, and the ${pick()} ${pick()} ${pick()}.`;
    sentences.push(sentence);
    length += sentence.length + 1;
  }
  return sentences.join(" ");
}

/** word with its first character in upper case. */
export function capital(word: string): string {
  return word.charAt(0).toUpperCase() + word.slice(1);
}

const IRRIGATION_WORDS = [
  "valve",
  "line",
  "emitter",
  "zone",
  "filter",
  "checks",
  "keeps",
  "drains",
  "feeds",
  "pressure",
  "season",
  "header",
  "lateral",
  "fitting",
  "screen",
  "flow",
  "controller",
  "schedule",
  "bed",
  "row",
  "clamps",
  "joins",
  "trench",
  "riser",
  "soil",
  "moisture",
  "timer",
  "reading",
  "gauge",
  "seal",
];

const GARDEN_WORDS = [
  "bed",
  "mulch",
  "seedling",
  "compost",
  "bean",
  "squash",
  "tomato",
  "trellis",
  "frost",
  "cover",
  "sow",
  "water",
  "prune",
  "harvest",
  "row",
  "spinach",
  "garlic",
  "shade",
  "weeds",
  "path",
];

const WORK_WORDS = [
  "release",
  "review",
  "branch",
  "test",
  "deploy",
  "meeting",
  "schema",
  "report",
  "queue",
  "client",
  "dashboard",
  "ticket",
  "backlog",
  "service",
  "metric",
  "draft",
  "invoice",
  "budget",
  "rollout",
  "owner",
];

const DIARY_WORDS = [
  "morning",
  "walk",
  "rain",
  "kitchen",
  "letter",
  "train",
  "bread",
  "book",
  "evening",
  "market",
  "bicycle",
  "river",
  "window",
  "garden",
  "friend",
  "coffee",
  "lamp",
  "notebook",
  "harbour",
  "cloud",
];

const SOIL_WORDS = [
  "plot",
  "sample",
  "horizon",
  "texture",
  "aggregate",
  "root",
  "pore",
  "core",
  "transect",
  "treatment",
  "yield",
  "carbon",
  "clay",
  "silt",
  "loam",
  "measured",
  "season",
  "depth",
  "field",
  "trial",
];

const WATER_WORDS = [
  "aquifer",
  "recharge",
  "well",
  "basin",
  "stream",
  "gauge",
  "flow",
  "storm",
  "runoff",
  "catchment",
  "level",
  "infiltration",
  "sample",
  "station",
  "record",
  "season",
  "channel",
  "flood",
  "drought",
  "model",
];

// ---------------------------------------------------------------------------
// The irrigation field manual: one long document whose winterizing section is longer than a widened search hit
// ---------------------------------------------------------------------------

/** The twelve winterizing steps, in order. The maximum blow-out pressure for drip lines is in step 11. */
export const WINTERIZING_STEPS = [
  "Shut the main supply valve and set the controller to off, so no zone opens while the lines are empty.",
  "Open every zone valve by hand with its bleed screw to let the trapped pressure out of the headers.",
  "Unscrew the filter bowl, take out the screen, rinse both in clean water and store them indoors.",
  "Remove the pressure regulator from the head assembly and store it indoors beside the filter screen.",
  "Open the flush cap at the far end of every drip line so water and air can leave the line.",
  "Lift the low ends of the drip lines onto bricks or blocks so the water runs out of the emitters.",
  "Connect the air compressor to the blow-out fitting downstream of the backflow preventer with the quick coupler.",
  "Close both isolation valves and the test cocks of the backflow preventer before any air goes in.",
  "Blow out one zone at a time, starting with the zone farthest from the compressor and working back towards it.",
  "Keep the air flowing through each zone until no more mist comes out of the open flush caps, then for two minutes more.",
  "Never let the air pressure in a drip line rise above 30 psi: emitters and barbed fittings split above that.",
  "Close the flush caps, leave the zone valves half open, wrap the backflow preventer in insulation and write the date in the log.",
];

function manual(): string {
  const next = random(13);
  const titles = [
    "Scope of this manual",
    "Safety around pressurised lines",
    "Tools and spare parts",
    "Reading the controller",
    "Zones and valves",
    "Drip lines and laterals",
    "Emitters and their flow rates",
    "Filters and screens",
    "Pressure regulators",
    "Backflow preventers",
    "Spring start-up",
    "Seasonal watering schedule",
    "Winterizing the drip system",
    "Winterizing sprinkler zones",
    "Finding leaks",
    "Repairing a split lateral",
    "Replacing a solenoid",
    "Soil moisture sensors",
    "Rain shut-off switches",
    "Fertigation",
    "Mulch and drip lines",
    "Raised beds",
    "Container plantings",
    "Record keeping",
  ];
  const parts = [
    "# Irrigation field manual",
    "A working manual for the drip and sprinkler systems of the market garden.",
  ];
  titles.forEach((title, index) => {
    parts.push(`## ${index + 1} ${title}`);
    if (title === "Winterizing the drip system") {
      parts.push(
        "Winterizing the drip system protects lines, filters and regulators from frost. Do it after the last watering of the season and before the first night below freezing. The steps below are in the order they must be done; each depends on the one before.",
      );
      WINTERIZING_STEPS.forEach((step, n) => {
        parts.push(`Step ${n + 1}. ${step} ${filler(next, IRRIGATION_WORDS, 460)}`);
      });
      return;
    }
    if (title === "Winterizing sprinkler zones") {
      parts.push(
        `Sprinkler zones take more air than drip lines. Blow them out at 50 psi and never above 80 psi, one zone at a time. ${filler(next, IRRIGATION_WORDS, 1800)}`,
      );
      return;
    }
    if (title === "Spring start-up") {
      parts.push(
        `Spring start-up reverses the winterizing steps: fit the screen and the regulator again, close the flush caps after the first flush, and open the main valve slowly. ${filler(next, IRRIGATION_WORDS, 1800)}`,
      );
      return;
    }
    parts.push(filler(next, IRRIGATION_WORDS, 1200 + Math.floor(next() * 1400)));
    parts.push(filler(next, IRRIGATION_WORDS, 600 + Math.floor(next() * 800)));
  });
  return `${parts.join("\n\n")}\n`;
}

// ---------------------------------------------------------------------------
// Papers on soil (the folder the survey scenario asks about) and on hydrology
// ---------------------------------------------------------------------------

/** The soil papers that discuss nitrogen leaching: the answer to the survey scenario. */
export const LEACHING_TITLES = [
  "Nitrate leaching under winter cover crops in sandy loam",
  "Biochar amendments and nitrogen retention in tilled fields",
  "Drainage water nitrate after autumn manure application",
];

/** The fourth document on nitrogen leaching, in ~/papers/hydrology: in partial-find's answer, not in the survey's. */
export const HYDROLOGY_LEACHING_TITLE = "Nitrate leaching to shallow groundwater beneath vineyards";

function soilPapers(): WorldDocument[] {
  const next = random(29);
  const paper = (file: string, title: string, finding: string, kind: "note" | "paper" = "paper"): WorldDocument => ({
    path: `papers/soil/${file}`,
    kind,
    text: `# ${title}\n\n## Abstract\n\n${finding} ${filler(next, SOIL_WORDS, 500)}\n\n## Methods\n\n${filler(next, SOIL_WORDS, 900)}\n\n## Results\n\n${filler(next, SOIL_WORDS, 900)}\n`,
  });
  return [
    paper(
      "cover-crops-leaching.md",
      LEACHING_TITLES[0] ?? "",
      "Winter rye cut nitrate leaching below the root zone by half compared with bare fallow, measured with suction lysimeters at 90 cm.",
    ),
    paper(
      "biochar-nitrogen.md",
      LEACHING_TITLES[1] ?? "",
      "Plots amended with biochar lost less nitrogen through leaching in the first two winters; the effect faded by the third.",
    ),
    paper(
      "manure-drainage.md",
      LEACHING_TITLES[2] ?? "",
      "Tile drains carried leached nitrate within ten days of autumn manure spreading; leaching peaked after the first heavy rain.",
    ),
    paper(
      "earthworm-compaction.md",
      "Earthworm burrows and compaction recovery",
      "Burrow density recovered two seasons after wheel compaction.",
    ),
    paper(
      "liming-orchards.md",
      "Liming acidic orchard soils",
      "Surface lime raised the pH of the top 10 cm within one year.",
    ),
    paper(
      "mycorrhiza-notill.md",
      "Mycorrhizal networks in no-till fields",
      "Hyphal length was greater under no-till than under ploughing.",
    ),
    paper(
      "terrace-erosion.md",
      "Erosion on terraced slopes",
      "Grass strips on the terrace risers halved sediment loss.",
    ),
    paper(
      "grazing-carbon.md",
      "Soil organic carbon under rotational grazing",
      "Rotational grazing kept topsoil carbon level over eight years.",
    ),
    paper(
      "clover-fixation.md",
      "Clover nitrogen fixation in mixed swards",
      "White clover fixed more nitrogen in mixtures with low grass density; fixation fell in dry summers.",
    ),
    paper(
      "clay-salinity.md",
      "Salinity build-up in irrigated clay",
      "Salt accumulated below the drip emitters in the second season.",
    ),
    paper(
      "reading-list.md",
      "Reading list: soil physics",
      "Books and lecture notes to read before the field course.",
      "note",
    ),
    paper("soil-pits.md", "Field day notes: soil pits", "Three pits dug along the lower field.", "note"),
  ];
}

/** The title on the first page of the stand-in PDF, whose stored title is its file name. */
const RECHARGE_TITLE = "Aquifer recharge from managed infiltration basins";

function hydrologyPapers(): WorldDocument[] {
  const next = random(31);
  const paper = (file: string, title: string, finding: string): WorldDocument => ({
    path: `papers/hydrology/${file}`,
    kind: "paper",
    text: `# ${title}\n\n## Abstract\n\n${finding} ${filler(next, WATER_WORDS, 600)}\n\n## Discussion\n\n${filler(next, WATER_WORDS, 1000)}\n`,
  });
  const pages = [1, 2, 3, 4].map(
    (n) =>
      `${n === 1 ? `${RECHARGE_TITLE}\n\n` : ""}Page ${n} of the recharge report. ${filler(next, WATER_WORDS, 1500)}`,
  );
  return [
    paper(
      "vineyard-nitrate.md",
      HYDROLOGY_LEACHING_TITLE,
      "Nitrate leaching from fertilised vineyard rows reached the water table within one winter.",
    ),
    paper("flood-frequency.md", "Flood frequency on small catchments", "Peak flows doubled after the road was paved."),
    paper("well-drawdown.md", "Well drawdown during drought summers", "Drawdown recovered within six weeks of rain."),
    paper("stream-gauging.md", "Low-cost stream gauging", "Pressure loggers matched the staff gauge within 2 cm."),
    paper("storm-runoff.md", "Storm runoff from green roofs", "Green roofs held back the first 12 mm of rain."),
    paper("snowmelt.md", "Snowmelt timing and spring flows", "Melt came eleven days earlier than the long-term mean."),
    paper("tide-records.md", "Tide-gauge records and harbour silting", "Mean low water rose by 4 cm in a decade."),
    paper("pond-evaporation.md", "Evaporation from farm ponds", "Shade cloth cut evaporation by a third."),
    { path: "papers/hydrology/aquifer-recharge.pdf", kind: "paper", text: `${pages.join("\n\f")}\n\f` },
  ];
}

// ---------------------------------------------------------------------------
// Notes: garden, work (with the out-of-date uploader design note) and a diary
// ---------------------------------------------------------------------------

function notes(): WorldDocument[] {
  const next = random(37);
  const out: WorldDocument[] = [];
  const garden = ["Bed plan", "Sowing dates", "Frost watch", "Seed order", "Trellis repairs"];
  for (let i = 0; i < 40; i++) {
    const title = `${garden[i % garden.length]} ${Math.floor(i / garden.length) + 1}`;
    out.push({
      path: `notes/garden/note-${String(i + 1).padStart(2, "0")}.md`,
      kind: "note",
      text: `# ${title}\n\n${filler(next, GARDEN_WORDS, 700 + Math.floor(next() * 900))}\n`,
    });
  }
  out.push({
    path: "notes/work/tide-gauge-uploader.md",
    kind: "note",
    text: [
      "# Tide-gauge uploader: design notes",
      "Written when the nightly export was first set up.",
      "## Export",
      "The uploader pushes the readings table to the gauge network API every night at 02:00.",
      "## Batching and retries",
      "Batch size: 500 records per request, about 80 requests a night. Retries: 3 attempts with a fixed 5-second delay.",
      "## Open questions",
      "Whether the network will keep accepting requests of this size.",
      "",
    ].join("\n\n"),
  });
  const work = ["Release checklist", "Meeting notes", "Quarterly report draft", "Dashboard ideas", "Onboarding"];
  for (let i = 0; i < 29; i++) {
    const title = `${work[i % work.length]} ${Math.floor(i / work.length) + 1}`;
    out.push({
      path: `notes/work/note-${String(i + 1).padStart(2, "0")}.md`,
      kind: "note",
      text: `# ${title}\n\n${filler(next, WORK_WORDS, 700 + Math.floor(next() * 900))}\n`,
    });
  }
  for (let i = 0; i < 150; i++) {
    out.push({
      path: `notes/diary/day-${String(i + 1).padStart(3, "0")}.md`,
      kind: "note",
      text: `# Diary, day ${i + 1}\n\n${filler(next, DIARY_WORDS, 500 + Math.floor(next() * 700))}\n`,
    });
  }
  return out;
}

/** Every document of the synthetic library. */
export function worldDocuments(): WorldDocument[] {
  return [
    { path: "manuals/irrigation-field-manual.md", kind: "note", text: manual() },
    ...soilPapers(),
    ...hydrologyPapers(),
    ...notes(),
  ];
}

// ---------------------------------------------------------------------------
// Sessions: a decision about the uploader made in one session and revised in two later ones, plus unrelated work
// ---------------------------------------------------------------------------

/** Every invented session. The uploader sessions run in home/work/tidewater. */
export function worldSessions(): WorldSession[] {
  return [
    {
      harness: "claude",
      id: "5b1e7c20-0000-4000-8000-000000000001",
      cwd: "home/work/tidewater",
      start: "2026-10-03T09:00:00.000Z",
      entries: [
        {
          who: "user",
          text: "Set up the nightly export for the tide-gauge uploader. It has to push the readings table to the gauge network API.",
        },
        { who: "assistant", text: "I'll look at the readings table and the API client first." },
        {
          who: "tool",
          tool: "Bash",
          input: "rg -n 'export' src/uploader",
          output: "src/uploader/client.ts:12: export function push(records)",
        },
        { who: "tool", tool: "Read", input: "src/uploader/client.ts", output: "export function push(records) { … }" },
        {
          who: "assistant",
          text: "The client has no batching yet. I'd send 500 records per batch: the nightly table is about 40,000 rows, so that is 80 requests. On a failure, retry up to 3 times with a fixed 5-second delay.",
        },
        { who: "user", text: "Sounds fine, go with 500 and three retries." },
        {
          who: "tool",
          tool: "Edit",
          input: "src/uploader/config.ts: EXPORT_BATCH_SIZE = 500, RETRY_LIMIT = 3",
          output: "ok",
        },
        {
          who: "assistant",
          text: "Done: EXPORT_BATCH_SIZE is 500 and RETRY_LIMIT is 3 with a fixed 5-second delay, in src/uploader/config.ts. A subagent is running the export tests.",
        },
        { who: "tool", tool: "Task", input: "Run the uploader export tests", output: "All 14 export tests pass." },
        { who: "assistant", text: "The export tests pass. I wrote the setup down in the design notes." },
      ],
      subagents: [
        {
          agentId: "c4d5e6",
          entries: [
            { who: "user", text: "Run the uploader export tests and report any failures." },
            {
              who: "tool",
              tool: "Bash",
              input: "node --test tests/uploader/export.test.ts",
              output: "# pass 14\n# fail 0",
            },
            { who: "assistant", text: "All 14 export tests pass with a batch size of 500." },
          ],
        },
      ],
    },
    {
      harness: "codex",
      id: "5b1e7c20-0000-4000-8000-000000000002",
      cwd: "home/work/tidewater",
      start: "2026-10-10T08:30:00.000Z",
      entries: [
        {
          who: "user",
          text: "The nightly tide-gauge export failed again with HTTP 429 Too Many Requests. Can you find out why?",
        },
        {
          who: "tool",
          tool: "shell",
          input: "cat logs/export-2026-10-09.log",
          output: "02:00:41 POST /v3/readings 429 Too Many Requests retry-after: 30",
        },
        {
          who: "assistant",
          text: "The gauge network moved to API v3 last week. Its changelog says one request may carry at most 250 records and a client may send 60 requests a minute. Our 500-record batches go over the cap, and the fixed 5-second retries run straight into the rate limit.",
        },
        { who: "user", text: "So what should we change?" },
        {
          who: "assistant",
          text: "Send 200 records per batch: under the 250 cap, with room for the larger rows. Replace the fixed delay with exponential backoff: 2 seconds first, doubling each time, capped at 60 seconds, at most 6 attempts, and honour Retry-After when the API sends it.",
        },
        { who: "user", text: "Go with 200 and the backoff." },
        {
          who: "tool",
          tool: "apply_patch",
          input: "*** Update File: src/uploader/config.ts\n-EXPORT_BATCH_SIZE = 500\n+EXPORT_BATCH_SIZE = 200",
          output: "Success.",
        },
        {
          who: "assistant",
          text: "EXPORT_BATCH_SIZE is now 200, and the retry loop uses exponential backoff: 2 s, doubling, a 60 s cap, 6 attempts, Retry-After honoured.",
        },
      ],
    },
    {
      harness: "pi",
      id: "5b1e7c20-0000-4000-8000-000000000003",
      cwd: "home/work/tidewater",
      start: "2026-10-17T07:45:00.000Z",
      entries: [
        { who: "user", text: "The tide-gauge export ran overnight with no 429s. Anything left to do?" },
        {
          who: "assistant",
          text: "Two uploaders on the same network start at 02:00, so their retries line up. I'd add jitter: each backoff delay varies by up to 20% either way.",
        },
        {
          who: "user",
          text: "Add the jitter. And keep the batch size at 200; the old design note still says 500, but that is out of date.",
        },
        {
          who: "tool",
          tool: "bash",
          input: "sed -n '1,40p' src/uploader/retry.ts",
          output: "export function delay(attempt) { … }",
        },
        {
          who: "assistant",
          text: "Added ±20% jitter to the backoff delay. The batch size stays at 200, and the comment in config.ts now says why: API v3 accepts at most 250 records per request.",
        },
      ],
    },
    {
      harness: "claude",
      id: "5b1e7c20-0000-4000-8000-000000000004",
      cwd: "home/work/orchard-app",
      start: "2026-10-12T14:00:00.000Z",
      entries: [
        { who: "user", text: "Add a CSV export of the orchard tree list to the app." },
        {
          who: "tool",
          tool: "Bash",
          input: "rg -n 'trees' src/orchard",
          output: "src/orchard/list.ts:3: export const trees = []",
        },
        {
          who: "assistant",
          text: "Added an Export CSV button. Rows are written in batches of 1,000 so the browser stays responsive.",
        },
        { who: "user", text: "Also tag the new batch of seedlings from the nursery as planted in October." },
        { who: "assistant", text: "Tagged the 36 seedlings of the October batch as planted on 2026-10-12." },
      ],
    },
    {
      harness: "codex",
      id: "5b1e7c20-0000-4000-8000-000000000005",
      cwd: "home/work/greenhouse",
      start: "2026-10-20T10:15:00.000Z",
      entries: [
        { who: "user", text: "The greenhouse sensor dashboard is slow. Can the readings be batched?" },
        {
          who: "tool",
          tool: "shell",
          input: "cat src/sensors/ingest.ts",
          output: "for (const reading of readings) insert(reading)",
        },
        {
          who: "assistant",
          text: "I batched the sensor readings into 10-minute windows and retry a sensor that is offline once a minute.",
        },
        { who: "user", text: "Good. Next time, look at the humidity alarms." },
      ],
    },
    {
      harness: "pi",
      id: "5b1e7c20-0000-4000-8000-000000000006",
      cwd: "home",
      start: "2026-09-28T18:20:00.000Z",
      entries: [
        { who: "user", text: `How often should the compost heap be turned? (test marker: ${SESSION_MARKER})` },
        { who: "assistant", text: "Turn it every two weeks so the core stays warm." },
      ],
    },
    {
      harness: "claude",
      id: "5b1e7c20-0000-4000-8000-000000000007",
      cwd: "home/work/greenhouse",
      start: "2026-10-05T16:40:00.000Z",
      entries: [
        { who: "user", text: "Calibrate the humidity sensors in the greenhouse against the reference hygrometer." },
        {
          who: "tool",
          tool: "Bash",
          input: "node scripts/calibrate.js --sensor all",
          output: "sensor 3 offset +4.1%",
        },
        { who: "assistant", text: "Sensors 1, 2 and 4 are within 1%; sensor 3 reads 4.1% high, and I set its offset." },
      ],
    },
  ];
}

// ---------------------------------------------------------------------------
// The quayside project of the delegation runs (delegate.ts)
// ---------------------------------------------------------------------------

/** The stops of the quayside ferry, one per line of stops.txt; three start with B. */
export const QUAYSIDE_STOPS = [
  "Harbour Gate",
  "Barrow Quay",
  "Kestrel Point",
  "Lantern Row",
  "Bellmouth",
  "Mill Slip",
  "North Pier",
  "Saltmarsh",
  "Brindle Steps",
  "Tidewell",
  "Upper Ferry",
  "Wrack Lane",
];

/**
 * The project of the delegation runs, only in worlds built for them: its directory (relative to the build target),
 * its files, and the one earlier session there, which alone holds the planted decision (the app keeps 9 days of
 * timetables offline, cut from 30 because the bundle went over the store's limit). No document and no other session
 * mentions the app, and no file of the project says the number, so only that session answers the look-up brief.
 */
export const QUAYSIDE: { dir: string; files: Record<string, string>; session: WorldSession } = {
  dir: "home/work/quayside",
  files: {
    "README.md":
      "# Quayside ferry\n\nTimetables and stops for the quayside ferry routes, for phones that lose signal on the water.\n",
    "stops.txt": `${QUAYSIDE_STOPS.join("\n")}\n`,
  },
  session: {
    harness: "claude",
    id: "5b1e7c20-0000-4000-8000-000000000008",
    cwd: "home/work/quayside",
    start: "2026-10-14T08:30:00.000Z",
    entries: [
      {
        who: "user",
        text: "The quayside ferry app bundle is too big for the store's over-the-air download limit. What can we cut?",
      },
      { who: "tool", tool: "Bash", input: "du -sh assets/timetables", output: "52M\tassets/timetables" },
      {
        who: "assistant",
        text: "Most of it is the offline timetable cache: 30 days of timetables for every route, 52 MB of the 61 MB bundle. The store's over-the-air limit is 48 MB.",
      },
      {
        who: "assistant",
        text: "The operator publishes timetables only 8 days ahead, so most of the 30 days are copies of the same schedule. I suggest keeping 9 days offline: the 8 published days plus today. The cache drops to 15 MB and the bundle to 24 MB.",
      },
      { who: "user", text: "Agreed, keep 9 days." },
      { who: "tool", tool: "Edit", input: "src/cache/config.ts: OFFLINE_TIMETABLE_DAYS = 9", output: "ok" },
      {
        who: "assistant",
        text: "Done: OFFLINE_TIMETABLE_DAYS is 9 in src/cache/config.ts, down from 30, so the bundle is 24 MB, under the 48 MB over-the-air limit.",
      },
    ],
  },
};

// ---------------------------------------------------------------------------
// The pair of the prompt arm's canary (run.ts)
// ---------------------------------------------------------------------------

/**
 * Two words of the canary's prompt (scenarios.ts CANARY.prompt, both in its first 400 bytes) that no other record of
 * the world holds: an earlier session holding them in one entry is what makes the hook give its line at a prompt.
 */
export const PAIR_WORDS = ["commands", "printed"] as const;

/**
 * The one session of the world of the prompt arm's canary (build.ts --pair) beside the base world's: one entry that
 * holds PAIR_WORDS together, in a project other than the canary's, so that the start line there is the base world's.
 */
export const PAIRED: WorldSession = {
  harness: "claude",
  id: "5b1e7c20-0000-4000-8000-000000000009",
  cwd: "home/work/orchard-app",
  start: "2026-10-16T10:10:00.000Z",
  entries: [{ who: "user", text: `Both ${PAIR_WORDS[0]} ${PAIR_WORDS[1]} nothing.` }],
};
