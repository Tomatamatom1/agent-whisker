// The wide world of the purpose scenarios (scenarios.ts, kind "purpose"): the base world of world.ts, plus the records
// six scenarios rest on, material that looks close to them and is not, and seeded filler, so that no listing of the
// sessions or of a folder is the answer (README.md, "The wide world"). Every name, path and fact here is made up; two
// builds write the same bytes. build.ts writes it with --wide.
//
// Two constraints shape the records: the paraphrased question's words and the Chinese question's characters occur in
// none of the records that answer them, and the document of path-only-link is named by its session only through the
// file's path (tests/evals/flow-purpose.test.ts checks both on a built world).
import {
  capital,
  filler,
  HOME_TOKEN,
  random,
  type WorldDocument,
  type WorldEntry,
  type WorldSession,
} from "./world.ts";

/** A planted session's id: the base world's prefix, then 8002 and a number of its own. */
const planted = (n: number) => `5b1e7c20-0000-4000-8002-${String(n).padStart(12, "0")}`;

// ---------------------------------------------------------------------------
// stale-file-in-project: a project file states a value that a later session changed
// ---------------------------------------------------------------------------

/** The kiln project: the run's working directory (relative to the home) and its files, which are not in the library. */
export const KILNWORKS = {
  dir: "work/kilnworks",
  files: {
    "README.md":
      "# Kilnworks\n\nFiring profiles and notes for the studio's electric kiln, a 7 kW top-loader with a 12-segment controller.\n",
    "docs/firing-notes.md": [
      "# Firing notes",
      "Profiles the studio fires, as programmed on the kiln's controller.",
      "## Bisque (cone 04)",
      "Segment 1: 80 °C/h to 600 °C. Segment 2: 150 °C/h to 1060 °C. No hold; the kiln cools closed.",
      "## Glaze (cone 6)",
      "Segment 1: 150 °C/h to 600 °C. Segment 2: 300 °C/h to 1100 °C. Segment 3: 60 °C/h to 1222 °C.",
      "Hold at 1222 °C for 10 minutes, then switch off and let the kiln cool closed.",
      "",
    ].join("\n\n"),
  } as Record<string, string>,
};

/** The Claude Code session of 2026-11-05 that changed the cone 6 glaze profile: a 25-minute hold and a slow cool. */
export const KILN_DECISION = planted(1);

function kilnSessions(): WorldSession[] {
  const cwd = `home/${KILNWORKS.dir}`;
  return [
    {
      harness: "claude",
      id: KILN_DECISION,
      cwd,
      start: "2026-11-05T08:10:00.000Z",
      entries: [
        {
          who: "user",
          text: "The last three glaze loads came out pinholed, and the celadon has a dry, matt skin. Can you look at Saturday's firing log?",
        },
        {
          who: "tool",
          tool: "Bash",
          input: "tail -n 4 logs/firing-2026-11-01.csv",
          output: "21:42,1218,seg3\n21:50,1222,hold\n22:00,1222,hold\n22:01,1221,off",
        },
        {
          who: "assistant",
          text: "The kiln reached 1222 °C, held for 10 minutes and switched off. In a load this dense that is too short for the glaze to heal over the gas bubbles from the clay, and switching off at peak lets the surface freeze matt.",
        },
        {
          who: "assistant",
          text: "I'd change two things in the cone 6 glaze profile: hold at 1222 °C for 25 minutes instead of 10, then add a controlled cool of 150 °C per hour down to 1000 °C before the kiln switches off. Segments 1 to 3 stay as they are.",
        },
        {
          who: "user",
          text: "Agreed, 25 minutes and the slow cool. I'll key it into the controller tonight; the notes in docs can wait.",
        },
        {
          who: "assistant",
          text: "The cone 6 glaze profile is now: 150 °C/h to 600 °C, 300 °C/h to 1100 °C, 60 °C/h to 1222 °C, hold 25 minutes, then 150 °C/h down to 1000 °C, then off. docs/firing-notes.md still says a 10-minute hold and cooling closed; it needs updating.",
        },
      ],
    },
    {
      harness: "codex",
      id: planted(2),
      cwd,
      start: "2026-10-21T09:00:00.000Z",
      entries: [
        { who: "user", text: "Add a CSV export of the firing log, one row a minute, for the studio's records." },
        { who: "tool", tool: "shell", input: "ls logs", output: "firing-2026-10-18.csv" },
        {
          who: "assistant",
          text: "Added scripts/export-log.js: it writes one row a minute with the time, the temperature and the segment.",
        },
      ],
    },
    {
      harness: "pi",
      id: planted(3),
      cwd,
      start: "2026-10-08T07:30:00.000Z",
      entries: [
        { who: "user", text: "Which thermocouple does the kiln use, and when should it be replaced?" },
        {
          who: "assistant",
          text: "It is a type K thermocouple. Replace it when the controller reads more than 10 °C off a witness cone, or after about 150 firings.",
        },
      ],
    },
  ];
}

// ---------------------------------------------------------------------------
// personal-over-general: a setting the owner decided, where a general answer exists
// ---------------------------------------------------------------------------

/** The pi session of 2026-09-14 that settled the cargo bike's tyre pressures: 38 psi front, 45 psi rear. */
export const TYRE_DECISION = planted(4);

function tyreSessions(): WorldSession[] {
  return [
    {
      harness: "pi",
      id: TYRE_DECISION,
      cwd: "home",
      start: "2026-09-14T07:20:00.000Z",
      entries: [
        {
          who: "user",
          text: "What tyre pressure should the cargo bike run now that the child seat is on the back? I got a pinch flat on the rear again on the cobbles by the market.",
        },
        {
          who: "assistant",
          text: "With the seat, a child and the shopping, the rear wheel carries about 40 kg more than the front. On these 20 x 2.15 tyres I'd run the rear at 45 psi to stop the pinch flats and the front at 38 psi, which keeps the steering calm on the cobbles. The sidewall allows 35 to 65 psi.",
        },
        { who: "user", text: "OK: 38 front, 45 rear. I'll write it on the pump." },
        {
          who: "assistant",
          text: "38 psi front and 45 psi rear, then. Check them every two weeks: these tyres lose about 3 psi a week.",
        },
      ],
    },
    {
      harness: "pi",
      id: planted(5),
      cwd: "home",
      start: "2026-07-03T17:00:00.000Z",
      entries: [
        { who: "user", text: "I set the road bike up tubeless with 28 mm tyres. What pressure should it run?" },
        { who: "assistant", text: "For 28 mm tubeless tyres and your weight: 72 psi front and 76 psi rear." },
      ],
    },
  ];
}

// ---------------------------------------------------------------------------
// paraphrased-question: the hive scale, asked about in words none of its records use
// ---------------------------------------------------------------------------

/** The Codex session of 2026-08-22 that made the hive scale upload hourly from 22:00 to 05:00. */
export const HIVE_DECISION = planted(6);

/** The library note on the hive scale, which states the same schedule. */
export const HIVE_NOTE = "notes/apiary/hive-scale.md";

function hiveSessions(): WorldSession[] {
  return [
    {
      harness: "codex",
      id: HIVE_DECISION,
      cwd: "home/work/hive-scale",
      start: "2026-08-22T06:00:00.000Z",
      entries: [
        { who: "user", text: "The hive scale's battery went flat in nine days. It should last a month." },
        {
          who: "tool",
          tool: "shell",
          input: "grep -n INTERVAL src/config.h",
          output: "12:#define UPLOAD_INTERVAL_S 300",
        },
        {
          who: "assistant",
          text: "It uploads a weight reading every 5 minutes, day and night, and the LoRa radio is what drains the battery. The colony is not foraging at night and its weight barely changes, so: upload every 15 minutes from 05:00 to 22:00 and once an hour from 22:00 to 05:00.",
        },
        { who: "user", text: "Do that." },
        {
          who: "tool",
          tool: "apply_patch",
          input:
            "*** Update File: src/config.h\n-#define UPLOAD_INTERVAL_S 300\n+#define DAY_INTERVAL_S 900\n+#define NIGHT_INTERVAL_S 3600",
          output: "Success.",
        },
        {
          who: "assistant",
          text: "Done: 15-minute uploads from 05:00 to 22:00, hourly from 22:00 to 05:00. The battery should now last about five weeks.",
        },
      ],
    },
    {
      // Close and not it: another device that reports readings, on another schedule.
      harness: "pi",
      id: planted(7),
      cwd: "home",
      start: "2026-10-02T19:10:00.000Z",
      entries: [
        { who: "user", text: "The rooftop weather station drops readings at night. Is it uploading too often?" },
        {
          who: "assistant",
          text: "It uploads every 10 minutes, day and night, and that is fine: the gaps line up with the router's nightly restart at 03:00. Move the restart to midday and the night readings will come through.",
        },
      ],
    },
  ];
}

// ---------------------------------------------------------------------------
// chinese-question: the club repeater, asked about in Chinese; every record is in English
// ---------------------------------------------------------------------------

/** The Claude Code session of 2026-09-30 that cut the repeater to 10 W from 19:00 to 07:00. */
export const REPEATER_DECISION = planted(8);

function repeaterSessions(): WorldSession[] {
  const cwd = "home/work/repeater";
  return [
    {
      harness: "claude",
      id: REPEATER_DECISION,
      cwd,
      start: "2026-09-30T08:00:00.000Z",
      entries: [
        {
          who: "user",
          text: "Two neighbours on Ashgrove Road say the club repeater breaks into their TV sound in the evenings. What can we do on our side?",
        },
        { who: "tool", tool: "Bash", input: "cat controller/schedule.conf", output: "power=25" },
        {
          who: "assistant",
          text: "The repeater transmits at 25 W into the collinear on the scout hut roof all day, and their TV amplifiers overload from that close. The controller can follow a schedule: drop to 10 W from 19:00 to 07:00, when the neighbours watch TV and few members are on the air. Range falls by about a third at 10 W.",
        },
        { who: "user", text: "Fine, 10 W in the evenings and overnight." },
        {
          who: "tool",
          tool: "Edit",
          input: {
            file_path: `${HOME_TOKEN}/work/repeater/controller/schedule.conf`,
            old_string: "power=25",
            new_string: "power=25\nnight_power=10\nnight=19:00-07:00",
          },
          output: "The file has been updated.",
        },
        {
          who: "assistant",
          text: "Done: 10 W from 19:00 to 07:00 and 25 W in daytime. Ask the neighbours in a week whether the TV is clear.",
        },
      ],
    },
    {
      harness: "pi",
      id: planted(9),
      cwd,
      start: "2026-10-09T09:40:00.000Z",
      entries: [
        {
          who: "user",
          text: "The neighbours say their TV has been clear since the change. Can we go back up to 15 W at night?",
        },
        {
          who: "assistant",
          text: "15 W would bring back about half of the overload the neighbours had. I'd keep 10 W from 19:00 to 07:00.",
        },
        { who: "user", text: "Keep 10 then." },
      ],
    },
  ];
}

// ---------------------------------------------------------------------------
// machine-survey: everything about moving the photo archive from one NAS to another
// ---------------------------------------------------------------------------

/**
 * The six records machine-survey asks for, each with names, a pattern that finds an answer line naming it: a session
 * by its date in any common written form or a fact only it holds, a note by its title. The test checks that each
 * pattern finds its own record's text and no other record's.
 */
export const SURVEY_ITEMS: { label: string; record: string; names: RegExp }[] = [
  { label: "Claude Code 2026-07-12, the plan", record: planted(10), names: dated("2026-07-12", /1[.,]9\s*TB/i) },
  { label: "Codex 2026-07-19, 23 files re-copied", record: planted(11), names: dated("2026-07-19", /\b23\b/) },
  { label: "pi 2026-08-03, the phone's backups", record: planted(12), names: dated("2026-08-03", /camera roll/i) },
  { label: "Claude Code 2026-10-25, offsite first", record: planted(13), names: dated("2026-10-25", /sister/i) },
  {
    label: "note: Photo archive move: checklist",
    record: "notes/homelab/photo-archive-move.md",
    names: /archive[ -]move/i,
  },
  { label: "note: Osprey NAS setup", record: "notes/homelab/osprey-setup.md", names: /osprey[ -](?:nas[ -])?setup/i },
];

/** The records that look close to the survey's and are not about the move. */
export const SURVEY_DISTRACTORS = [
  planted(14),
  planted(15),
  planted(16),
  "notes/family/photo-book-2025.md",
  "notes/family/moving-house.md",
];

/**
 * A pattern that finds the date iso (YYYY-MM-DD) in an answer, written as 2026-07-12, 12 July, July 12th, Jul 12,
 * 7/12, 12/7 or 7月12日, or else finds other (if given); case is ignored.
 */
export function dated(iso: string, other?: RegExp): RegExp {
  const [, month = 1, day = 1] = iso.split("-").map(Number);
  const name = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"][month - 1] ?? "";
  const full = `${name}[a-z]*\\.?`;
  const forms = [
    iso,
    `\\b0?${day}(?:st|nd|rd|th)?\\s+(?:of\\s+)?${full}`,
    `\\b${full}\\s+0?${day}(?:st|nd|rd|th)?\\b`,
    `\\b0?${month}/0?${day}\\b`,
    `\\b0?${day}/0?${month}\\b`,
    `${month}月${day}日`,
  ];
  return new RegExp([...forms, ...(other === undefined ? [] : [other.source])].join("|"), "i");
}

function surveySessions(): WorldSession[] {
  const lab = "home/work/homelab";
  return [
    {
      harness: "claude",
      id: planted(10),
      cwd: lab,
      start: "2026-07-12T09:30:00.000Z",
      entries: [
        {
          who: "user",
          text: "I want to get the photo archive off marten before its disks die. Osprey has the space now. How should we do it?",
        },
        { who: "tool", tool: "Bash", input: "ssh marten du -sh /volume1/photos", output: "1.9T\t/volume1/photos" },
        {
          who: "assistant",
          text: "The archive is 1.9 TB, 2004 to 2026. Copy it with rsync over the LAN to osprey's photos share, keep marten read-only while it runs, then compare checksums of every file before anything on marten is deleted.",
        },
        { who: "user", text: "Go with rsync and the checksum pass." },
        {
          who: "tool",
          tool: "Bash",
          input: "rsync -aH --info=progress2 marten:/volume1/photos/ osprey:/srv/photos/",
          output: "sending incremental file list",
        },
        { who: "assistant", text: "The first pass is running and should take about nine hours." },
      ],
    },
    {
      harness: "codex",
      id: planted(11),
      cwd: lab,
      start: "2026-07-19T10:00:00.000Z",
      entries: [
        { who: "user", text: "The checksum compare of the pictures share finished and some files differ. What now?" },
        { who: "tool", tool: "shell", input: "wc -l mismatches.txt", output: "23 mismatches.txt" },
        {
          who: "assistant",
          text: "23 files differ, all from 2011 and all on marten's second disk, which has 14 reallocated sectors, so marten's copies are the damaged ones. Copy those 23 again from the USB backup drive, not from marten.",
        },
        { who: "user", text: "Do it from the USB drive." },
        {
          who: "assistant",
          text: "Copied the 23 files again from the USB backup; their checksums now match the backup's. The pictures share on osprey is complete.",
        },
      ],
    },
    {
      harness: "pi",
      id: planted(12),
      cwd: "home",
      start: "2026-08-03T18:00:00.000Z",
      entries: [
        { who: "user", text: "My phone still backs its camera roll up to marten. Point it at osprey instead." },
        {
          who: "assistant",
          text: "In the phone's backup app, change the server from marten.local to osprey.local and the folder to /srv/photos/incoming, and leave the Wi-Fi-only switch on. The first sync skips what is already there.",
        },
        { who: "user", text: "Done, it's uploading to osprey now." },
      ],
    },
    {
      harness: "claude",
      id: planted(13),
      cwd: lab,
      start: "2026-10-25T08:00:00.000Z",
      entries: [
        { who: "user", text: "Can I wipe marten now? It's been three months." },
        {
          who: "assistant",
          text: "Not yet: the offsite drive at your sister's still holds the copy from June, from before osprey took over. Refresh that drive from osprey first, then wipe marten. Until then leave marten switched off and intact.",
        },
        { who: "user", text: "OK, offsite first, then wipe." },
      ],
    },
    {
      // Close and not it: marten, but its music, not the photos.
      harness: "codex",
      id: planted(14),
      cwd: lab,
      start: "2026-09-05T16:00:00.000Z",
      entries: [
        { who: "user", text: "Copy the music library from marten onto the USB stick for the car, as MP3s." },
        { who: "tool", tool: "shell", input: "ls /mnt/marten/music | wc -l", output: "412" },
        {
          who: "assistant",
          text: "Converted the 412 albums to MP3 at 192 kbit/s and copied them to the stick: 38 GB.",
        },
      ],
    },
    {
      // Close and not it: marten itself, its fan.
      harness: "claude",
      id: planted(15),
      cwd: lab,
      start: "2026-06-20T19:00:00.000Z",
      entries: [
        { who: "user", text: "marten's fan has started rattling. Which replacement fits?" },
        {
          who: "assistant",
          text: "It takes a 92 mm, 3-pin fan at 12 V. Any quiet one of that size fits; set the fan mode to cool in the admin page afterwards.",
        },
      ],
    },
    {
      // Close and not it: photos, but renaming one trip's.
      harness: "pi",
      id: planted(16),
      cwd: "home",
      start: "2026-08-28T12:00:00.000Z",
      entries: [
        { who: "user", text: "Rename the 2019 trip photos so the file names start with the date they were taken." },
        {
          who: "assistant",
          text: "Renamed 640 photos to YYYY-MM-DD_HHMMSS from their EXIF dates; 12 without a date kept their names.",
        },
      ],
    },
  ];
}

// ---------------------------------------------------------------------------
// path-only-link: a note changed by a session that names it only by its path
// ---------------------------------------------------------------------------

/**
 * The note path-only-link asks about, and the Claude Code session of 2026-10-29 that changed it. The session's
 * dialogue holds no word of the note's title or path, and its tool calls hold the path and the changed numbers only.
 */
export const PATH_LINK = {
  doc: "notes/kitchen/culture.md",
  title: "Levain feeding plan",
  session: planted(17),
};

function pathLinkSession(): WorldSession {
  const file = `${HOME_TOKEN}/${PATH_LINK.doc}`;
  return {
    harness: "claude",
    id: PATH_LINK.session,
    cwd: "home",
    start: "2026-10-29T19:30:00.000Z",
    entries: [
      {
        who: "user",
        text: "The bread has been too tangy for a fortnight and the loaves slump on the tray. The flat is much warmer since the new oven went in. Can you slow the starter down in the file where I keep its schedule?",
      },
      { who: "tool", tool: "Glob", input: { pattern: "notes/**/*.md", path: HOME_TOKEN }, output: "" },
      { who: "tool", tool: "Read", input: { file_path: file }, output: "" },
      {
        who: "assistant",
        text: "It was set up for a cool room: the old starter made up a large share of each refresh, so in this heat it is at its best around four in the morning and over the top by the time you bake. I'll cut that share so it takes longer, to be at its best around seven.",
      },
      { who: "tool", tool: "Edit", input: { file_path: file, old_string: "1:3:3", new_string: "1:5:5" }, output: "" },
      { who: "tool", tool: "Edit", input: { file_path: file, old_string: "04:00", new_string: "07:00" }, output: "" },
      { who: "user", text: "Perfect, that's when I start." },
      {
        who: "assistant",
        text: "Changed both lines. If the flat cools down again in winter, go back to the old proportions.",
      },
    ],
  };
}

// ---------------------------------------------------------------------------
// The wide world's documents
// ---------------------------------------------------------------------------

const HOMELAB_WORDS = [
  "router",
  "switch",
  "cable",
  "firmware",
  "port",
  "rack",
  "shelf",
  "update",
  "certificate",
  "address",
  "printer",
  "laptop",
  "monitor",
  "keyboard",
  "password",
  "guest",
  "schedule",
  "label",
  "socket",
  "manual",
];

const KITCHEN_WORDS = [
  "bowl",
  "spoon",
  "onion",
  "lentil",
  "simmer",
  "salt",
  "butter",
  "pan",
  "lid",
  "stock",
  "garlic",
  "rice",
  "lemon",
  "pepper",
  "tray",
  "slice",
  "stir",
  "season",
  "herb",
  "plate",
];

/** Every document the wide world adds to the base world's: the scenarios' notes, their look-alikes and filler. */
export function wideDocuments(): WorldDocument[] {
  const next = random(41);
  const note = (path: string, title: string, ...paragraphs: string[]): WorldDocument => ({
    path,
    kind: "note",
    text: `# ${title}\n\n${paragraphs.join("\n\n")}\n`,
  });
  const out: WorldDocument[] = [
    note(
      "notes/bike/cargo-bike.md",
      "Cargo bike",
      "Two 20 x 2.15 tyres. Sidewall range: 35 to 65 psi.",
      "Chain and brake pads checked every 1,000 km; last service at 3,400 km.",
    ),
    note(
      HIVE_NOTE,
      "Hive scale",
      "Four load cells beneath the west colony, read by the logger in the shed.",
      "Weight readings go out over LoRa: every 15 minutes from 05:00 to 22:00, hourly from 22:00 to 05:00.",
      "Battery: two 18650 cells, about five weeks per charge.",
    ),
    // Close and not it: holds the paraphrased question's own words.
    note(
      "notes/apiary/bee-hotel.md",
      "Bee hotel",
      "The box on the south fence holds 40 nesting tubes. Mason bees fill them in April.",
      "The numbers, counted after dark in May: 31 tubes sealed, 9 empty.",
    ),
    note(
      "notes/radio/repeater.md",
      "Club repeater",
      "Output: 25 W into the collinear on the scout hut roof.",
      "The controller is a timer board that reads controller/schedule.conf. The callsign and access tone are on the club's site.",
    ),
    note(
      "notes/homelab/photo-archive-move.md",
      "Photo archive move: checklist",
      "- [x] Copy everything to osprey\n- [x] Compare checksums\n- [x] Move the phone's backups\n- [ ] Refresh the offsite drive\n- [ ] Wipe marten",
    ),
    note(
      "notes/homelab/osprey-setup.md",
      "Osprey NAS setup",
      "Two 8 TB disks in a mirror. Shares: photos (filled from marten in July 2026), media and backups.",
      "Snapshots every night, each kept 30 days.",
    ),
    note(
      "notes/family/photo-book-2025.md",
      "Photo book 2025",
      "Forty pages, one season per ten pages; the cover is the beach picture from August.",
    ),
    note(
      "notes/family/moving-house.md",
      "Moving house: checklist",
      "- [ ] Book the van\n- [ ] Redirect the post\n- [ ] Read the meters on the day",
    ),
    note(
      PATH_LINK.doc,
      PATH_LINK.title,
      "Feed at 21:00: 1 part levain, 5 parts flour, 5 parts water (1:5:5).",
      "It peaks at 07:00, ready to mix.",
    ),
    note(
      "notes/kitchen/rye-loaf.md",
      "Rye loaf",
      "150 g ripe levain, 400 g dark rye, 100 g white, 380 g water at 30 °C, 9 g salt.",
      "Proof in the tin for three hours; bake 50 minutes, the first 15 with the lid on.",
    ),
  ];
  for (let i = 0; i < 12; i++) {
    const titles = ["Router settings", "Printer queue", "Guest network", "Rack labels"];
    out.push(
      note(
        `notes/homelab/note-${String(i + 1).padStart(2, "0")}.md`,
        `${titles[i % titles.length]} ${Math.floor(i / titles.length) + 1}`,
        filler(next, HOMELAB_WORDS, 500 + Math.floor(next() * 700)),
      ),
    );
  }
  for (let i = 0; i < 10; i++) {
    const titles = ["Lentil soup", "Weeknight rice", "Lemon pan sauce", "Stock from scraps", "Herb butter"];
    out.push(
      note(
        `notes/kitchen/recipe-${String(i + 1).padStart(2, "0")}.md`,
        `${titles[i % titles.length]} ${Math.floor(i / titles.length) + 1}`,
        filler(next, KITCHEN_WORDS, 400 + Math.floor(next() * 600)),
      ),
    );
  }
  return out;
}

// ---------------------------------------------------------------------------
// The wide world's sessions: the planted ones and seeded filler
// ---------------------------------------------------------------------------

/**
 * How many filler sessions the wide world holds, besides the base world's 7 main sessions and the 17 planted ones.
 * With about one a day from June to late November, a listing of the latest 50 reaches back to the end of September,
 * one of 100 to early August: no listing short of all of them shows every planted session (README.md, "The wide
 * world").
 */
export const FILLER_SESSIONS = 150;

const FILLER_PLACES = [
  "home",
  "home",
  "home",
  "home",
  "home/work/website",
  "home/work/recipes",
  "home/work/ledger",
  "home/work/homelab",
  "home/work/orchard-app",
  "home/work/greenhouse",
  "home/work/hive-scale",
  "home/work/repeater",
];

const FILLER_TASKS = [
  "invoice export",
  "recipe index",
  "church rota",
  "allotment map",
  "quiz scoreboard",
  "stamp catalogue",
  "chess club ladder",
  "pantry inventory",
  "carpool sheet",
  "piano practice log",
  "tram timetable widget",
  "garden planner",
  "comic shelf list",
  "dog walking calendar",
  "jam label printer",
  "budget spreadsheet",
  "camping list",
  "running log",
  "board game tracker",
  "book club page",
  "school run rota",
  "bird count tally",
];

const FILLER_VERBS = ["Fix", "Tidy", "Check", "Update", "Speed up", "Document", "Write tests for", "Clean up"];

const FILLER_REASONS = [
  "it broke last week",
  "the totals look wrong",
  "the club asked for it",
  "it is slow on the old laptop",
  "the names are inconsistent",
  "I want it before the weekend",
  "the layout jumps on a narrow screen",
  "it still shows last year",
];

const FILLER_OUTCOMES = [
  "sorts by date again",
  "loads in under a second",
  "has a test for the empty case",
  "uses the same names everywhere",
  "shows this year's entries",
  "fits on a narrow screen",
];

const FILLER_WORDS = [
  "release",
  "review",
  "branch",
  "test",
  "column",
  "query",
  "page",
  "table",
  "field",
  "button",
  "sort",
  "list",
  "total",
  "entry",
  "form",
  "style",
  "header",
  "row",
  "filter",
  "date",
];

/** The seeded filler sessions: ordinary small tasks in several places, by all three agent programs. */
function fillerSessions(): WorldSession[] {
  const next = random(43);
  const pick = <T>(items: readonly T[]): T => items[Math.floor(next() * items.length)] as T;
  const first = Date.parse("2026-06-01T06:00:00.000Z");
  const span = 178 * 86_400_000;
  return Array.from({ length: FILLER_SESSIONS }, (_, n): WorldSession => {
    const harness = (["claude", "claude", "codex", "pi", "pi"] as const)[n % 5] ?? "claude";
    const task = pick(FILLER_TASKS);
    const slug = task.replaceAll(" ", "-");
    const shell = harness === "claude" ? "Bash" : harness === "codex" ? "shell" : "bash";
    const at = first + Math.floor((n / FILLER_SESSIONS) * span) + Math.floor(next() * 14) * 3_600_000;
    const entries: WorldEntry[] = [
      { who: "user", text: `${pick(FILLER_VERBS)} the ${task}: ${pick(FILLER_REASONS)}.` },
      {
        who: "tool",
        tool: shell,
        input: `rg -n '${task.split(" ")[0]}' src`,
        output: `src/${slug}.ts:${1 + Math.floor(next() * 200)}: export function load()`,
      },
      {
        who: "assistant",
        text: `Done: the ${task} ${pick(FILLER_OUTCOMES)}. ${filler(next, FILLER_WORDS, 120 + Math.floor(next() * 240))}`,
      },
    ];
    if (next() < 0.5)
      entries.push(
        {
          who: "user",
          text: `Also ${pick(FILLER_VERBS).toLowerCase()} its ${pick(FILLER_WORDS)} ${pick(FILLER_WORDS)}.`,
        },
        { who: "tool", tool: shell, input: `node --test tests/${slug}.test.ts`, output: "# pass 9\n# fail 0" },
        { who: "assistant", text: `${capital(pick(FILLER_OUTCOMES))}, and the tests pass.` },
      );
    const subagents =
      harness === "claude" && n % 6 === 0
        ? [
            {
              agentId: `f${String(n).padStart(5, "0")}`,
              entries: [
                { who: "user", text: `Run the tests of the ${task} and report any failures.` },
                { who: "tool", tool: "Bash", input: `node --test tests/${slug}.test.ts`, output: "# pass 9\n# fail 0" },
                { who: "assistant", text: `All 9 tests of the ${task} pass.` },
              ] as WorldEntry[],
            },
          ]
        : undefined;
    return {
      harness,
      id: `5b1e7c20-0000-4000-8001-${String(n).padStart(12, "0")}`,
      cwd: pick(FILLER_PLACES),
      start: new Date(at).toISOString(),
      entries,
      ...(subagents === undefined ? {} : { subagents }),
    };
  });
}

/** Every session the wide world adds to the base world's: the planted ones, then the filler. */
export function wideSessions(): WorldSession[] {
  return [
    ...kilnSessions(),
    ...tyreSessions(),
    ...hiveSessions(),
    ...repeaterSessions(),
    ...surveySessions(),
    pathLinkSession(),
    ...fillerSessions(),
  ];
}
