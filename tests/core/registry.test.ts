// Tests registry transitions and alias queries: claims have per-cell keys; at query time the latest claim (by seq)
// owns an alias. Local appends test ordering, repeated claims, and state-read timing.
// Compare all registry tables and skipped rows through independent dumpState reads;
// derive expected rows from append receipts.
import assert from "node:assert/strict";
import { type TestContext, test } from "node:test";
import type { AppendInput, AppendReceipt } from "../../packages/core/src/append.ts";
import { newProjectId, TIERS, type Tier } from "../../packages/core/src/ids.ts";
import type { Store } from "../../packages/core/src/store.ts";
import { catchUp, dumpState, freshHome, open, type Row, resolveAlias } from "./state-helpers.ts";
import { throwsStoreError } from "./store-helpers.ts";

function putInput(projectId: string, name: unknown, tier: Tier = "open", subject = projectId): AppendInput {
  return {
    scope: `project:${projectId}`,
    tier,
    stream: "registry",
    kind: "project.put",
    subject,
    actor: "human",
    entry: "test",
    payload: { name },
  };
}

function aliasInput(projectId: string, alias: unknown, tier: Tier = "open", subject = projectId): AppendInput {
  return {
    scope: `project:${projectId}`,
    tier,
    stream: "registry",
    kind: "project.alias",
    subject,
    actor: "human",
    entry: "test",
    payload: { alias },
  };
}

/** One project.unalias event: the same payload as project.alias, retracting the claim. */
function unaliasInput(projectId: string, alias: unknown, tier: Tier = "open", subject = projectId): AppendInput {
  return { ...aliasInput(projectId, alias, tier, subject), kind: "project.unalias" };
}

/** One projects row from the registry schema. */
function projectRow(maxTier: Tier, projectId: string, name: string): Row {
  return { max_tier: maxTier, scope: `project:${projectId}`, name, removed: 0 };
}

/** One project_aliases row; the claiming event's receipt supplies its seq. */
function aliasRow(
  maxTier: Tier,
  projectId: string,
  alias: { type: string; value: string; deviceId: string },
  declared: AppendReceipt,
): Row {
  return {
    max_tier: maxTier,
    scope: `project:${projectId}`,
    type: alias.type,
    value: alias.value,
    device_id: alias.deviceId,
    seq: declared.seq,
  };
}

/** One row in each of the three views. */
function inEveryView(row: (maxTier: Tier) => Row, from: Tier = "open"): Row[] {
  return TIERS.filter((tier) => TIERS.indexOf(tier) >= TIERS.indexOf(from)).map(row);
}

function setUp(t: TestContext): { home: string; store: Store } {
  const home = freshHome(t);
  return { home, store: open(t, home) };
}

test("project.put creates the project row and a later put replaces its name", (t) => {
  // project.put creates a missing project or replaces an existing project's name with the payload name.
  const { home, store } = setUp(t);
  const project = newProjectId();
  store.append(putInput(project, "first"));
  catchUp(store);
  assert.deepEqual(
    dumpState(home).projects,
    inEveryView((tier) => projectRow(tier, project, "first")),
  );
  store.append(putInput(project, "second"));
  assert.deepEqual(store.state.projects({ maxTier: "personal" }), [
    { projectId: project, scope: `project:${project}`, name: "second" },
  ]);
  assert.deepEqual(
    dumpState(home).projects,
    inEveryView((tier) => projectRow(tier, project, "second")),
  );
});

test("project.alias adds an alias row whether or not the project row exists", (t) => {
  // project.alias adds an alias whether or not the project exists, without creating a missing project.
  const { home, store } = setUp(t);
  const [bare, named] = [newProjectId(), newProjectId()];
  const git = { type: "git", value: "git@host:repo", deviceId: "" };
  const path = { type: "path", value: "/Users/me/repo", deviceId: "macbook" };
  const onBare = store.append(aliasInput(bare, git));
  store.append(putInput(named, "named"));
  const onNamed = store.append(aliasInput(named, path));
  catchUp(store);
  const dump = dumpState(home);
  assert.deepEqual(
    dump.projects,
    inEveryView((tier) => projectRow(tier, named, "named")),
  );
  const expected = [
    ...inEveryView((tier) => aliasRow(tier, bare, git, onBare)),
    ...inEveryView((tier) => aliasRow(tier, named, path, onNamed)),
  ];
  assert.deepEqual(
    dump.project_aliases,
    expected.sort((a, b) => (`${a.max_tier}${a.scope}` < `${b.max_tier}${b.scope}` ? -1 : 1)),
  );
  assert.equal(resolveAlias(store, { type: "git", value: "git@host:repo", maxTier: "open" }), bare);
  assert.equal(
    resolveAlias(store, { type: "path", value: "/Users/me/repo", deviceId: "macbook", maxTier: "open" }),
    named,
  );
  assert.equal(resolveAlias(store, { type: "path", value: "/Users/me/repo", deviceId: "mini", maxTier: "open" }), null);
});

test("a project that repeats an alias keeps the first declaration and its seq", (t) => {
  // Repeating the same project's alias claim preserves the existing row and its seq.
  const { home, store } = setUp(t);
  const project = newProjectId();
  const alias = { type: "git", value: "git@a", deviceId: "" };
  const first = store.append(aliasInput(project, alias));
  catchUp(store);
  store.append(aliasInput(project, alias));
  store.append(aliasInput(project, alias, "personal"));
  catchUp(store);
  assert.deepEqual(
    dumpState(home).project_aliases,
    inEveryView((tier) => aliasRow(tier, project, alias, first)),
  );
});

test("two projects claiming one alias resolve the same way whether read after each claim or once", (t) => {
  // Projects retain separate claims without overwriting each other; query-time ownership uses the largest seq.
  // Two stores append identical events: one reads after each append, one only at the end. Both choose the later claimant;
  // repeating the earlier project's claim must not reclaim ownership by changing its seq.
  const [early, later] = [newProjectId(), newProjectId()];
  const alias = { type: "git", value: "git@shared", deviceId: "" };
  const script: AppendInput[] = [
    putInput(early, "early"),
    aliasInput(early, alias),
    putInput(later, "later"),
    aliasInput(later, alias),
    aliasInput(early, alias), // Duplicate declaration.
  ];
  const results: { resolved: (string | null)[]; aliases: Row[] }[] = [];
  for (const readEachStep of [true, false]) {
    const { home, store } = setUp(t);
    const receipts: AppendReceipt[] = [];
    for (const input of script) {
      receipts.push(store.append(input));
      if (readEachStep) catchUp(store);
    }
    const resolved = TIERS.map((maxTier) => resolveAlias(store, { type: "git", value: "git@shared", maxTier }));
    const aliases = dumpState(home).project_aliases ?? [];
    const [earlyDecl, laterDecl] = [receipts[1], receipts[3]] as [AppendReceipt, AppendReceipt];
    const expected = [
      ...inEveryView((tier) => aliasRow(tier, early, alias, earlyDecl)),
      ...inEveryView((tier) => aliasRow(tier, later, alias, laterDecl)),
    ];
    assert.deepEqual(new Set(aliases.map((r) => JSON.stringify(r))), new Set(expected.map((r) => JSON.stringify(r))));
    results.push({ resolved, aliases });
  }
  assert.deepEqual(results[0]?.resolved, [later, later, later]);
  assert.deepEqual(results[0], results[1]);
});

test("project.unalias deletes only its project's matching claim, and a later claim takes a new seq", (t) => {
  // P claims an alias and Q claims it later, so Q owns it. P's unalias deletes P's row for exactly that alias: Q's claim
  // and P's claims that differ in device, value or type stay. P's next claim comes after Q's and wins; a repeated claim
  // without the deletion would keep P's first seq, and Q would keep the alias.
  const { home, store } = setUp(t);
  const [p, q] = [newProjectId(), newProjectId()];
  const alias = { type: "path", value: "/src/x", deviceId: "mac" } as const;
  const others = [
    { type: "path", value: "/src/x", deviceId: "mini" },
    { type: "path", value: "/src/y", deviceId: "mac" },
    { type: "git", value: "/src/x", deviceId: "" },
  ] as const;
  store.append(aliasInput(p, alias));
  const kept = others.map((other) => store.append(aliasInput(p, other)));
  const qClaim = store.append(aliasInput(q, alias));
  store.append(unaliasInput(p, alias));
  // An unalias at sensitive leaves the lower views alone; one that matches no claim changes nothing.
  store.append(unaliasInput(p, others[0], "sensitive"));
  store.append(unaliasInput(q, { type: "git", value: "git@never", deviceId: "" }));
  catchUp(store);
  const asSet = (rows: readonly Row[] | undefined) => new Set(rows?.map((r) => JSON.stringify(r)));
  const [k0, k1, k2] = kept as [AppendReceipt, AppendReceipt, AppendReceipt];
  const expected = [
    ...inEveryView((tier) => aliasRow(tier, q, alias, qClaim)),
    ...(["open", "personal"] as const).map((tier) => aliasRow(tier, p, others[0], k0)),
    ...inEveryView((tier) => aliasRow(tier, p, others[1], k1)),
    ...inEveryView((tier) => aliasRow(tier, p, others[2], k2)),
  ];
  const dump = dumpState(home);
  assert.deepEqual(asSet(dump.project_aliases), asSet(expected));
  assert.equal(dump.project_aliases?.length, expected.length);
  assert.deepEqual(dump.skipped, []);

  const reclaim = store.append(aliasInput(p, alias));
  assert.deepEqual(
    TIERS.map((maxTier) => resolveAlias(store, { ...alias, maxTier })),
    [p, p, p],
  );
  const claims = dumpState(home).project_aliases?.filter(
    (r) => r.scope === `project:${p}` && r.type === alias.type && r.value === alias.value && r.device_id === "mac",
  );
  assert.deepEqual(asSet(claims), asSet(inEveryView((tier) => aliasRow(tier, p, alias, reclaim))));
});

test("resolveAliasQuery reads only the claims visible in its view", (t) => {
  // Alias resolution sees only claims in the view; a later sensitive claim cannot displace an earlier claim in open/personal.
  const { home, store } = setUp(t);
  const [p1, p2] = [newProjectId(), newProjectId()];
  const alias = { type: "path", value: "/src/x", deviceId: "mini" };
  store.append(aliasInput(p1, alias, "personal"));
  store.append(aliasInput(p2, alias, "sensitive"));
  const resolve = (maxTier: Tier) => resolveAlias(store, { type: "path", value: "/src/x", deviceId: "mini", maxTier });
  assert.deepEqual(TIERS.map(resolve), [null, p1, p2]);
  assert.equal(dumpState(home).project_aliases?.filter((r) => r.max_tier === "open").length, 0);
});

test("a put above a view's tier is not in that view", (t) => {
  // Views use only events at or below maxTier; projects has no tier column, so an open name comes only from open puts.
  const { home, store } = setUp(t);
  const project = newProjectId();
  store.append(putInput(project, "open name"));
  store.append(putInput(project, "personal name", "personal"));
  catchUp(store);
  assert.deepEqual(dumpState(home).projects, [
    projectRow("open", project, "open name"),
    projectRow("personal", project, "personal name"),
    projectRow("sensitive", project, "personal name"),
  ]);
});

test("registry events that do not match their definition are skipped and counted", (t) => {
  // Invalid payload fields are skipped as <kind>!, without throwing. Registry scope must be project:<ID>
  // and subject must match that project. All events are open, so each is skipped in all three views;
  // no state rows are created.
  const { home, store } = setUp(t);
  const [project, other] = [newProjectId(), newProjectId()];
  const bad: AppendInput[] = [
    putInput(project, 42), // name is not a string.
    { ...putInput(project, "x"), payload: {} }, // Missing name.
    putInput(project, "x", "open", other), // subject differs from the scope's project ID.
    { ...putInput(project, "x"), scope: "user" }, // scope is not a project.
    aliasInput(project, "git@a"), // alias is not an object.
    { ...aliasInput(project, null), payload: {} }, // Missing alias.
    aliasInput(project, { type: "svn", value: "x", deviceId: "" }), // type is outside the allowed set.
    aliasInput(project, { type: "git", value: "x" }), // Missing deviceId.
    aliasInput(project, { type: "git", value: "x", deviceId: "mac" }), // Non-path aliases require an empty deviceId.
    aliasInput(project, { type: "git", value: 3, deviceId: "" }), // value is not a string.
    aliasInput(project, { type: "git", value: "", deviceId: "" }), // value is empty.
    aliasInput(project, { type: "project", value: other, deviceId: "" }), // project is not an alias type.
    aliasInput(project, { type: "path", value: "/x", deviceId: "" }), // A path alias has an empty deviceId.
    aliasInput(project, { type: "git", value: "x", deviceId: "" }, "open", other), // Invalid subject.
    // project.unalias reads its alias by the same rules.
    unaliasInput(project, "/x"), // alias is not an object.
    { ...unaliasInput(project, null), payload: {} }, // Missing alias.
    unaliasInput(project, { type: "svn", value: "x", deviceId: "" }), // type is outside the allowed set.
    unaliasInput(project, { type: "path", value: "/x" }), // Missing deviceId.
    unaliasInput(project, { type: "path", value: "/x", deviceId: "" }), // A path alias has an empty deviceId.
    unaliasInput(project, { type: "git", value: "x", deviceId: "mac" }), // Non-path aliases require an empty deviceId.
    unaliasInput(project, { type: "git", value: "", deviceId: "" }), // value is empty.
    unaliasInput(project, { type: "git", value: "x", deviceId: "" }, "open", other), // Invalid subject.
  ];
  for (const input of bad) store.append(input);
  catchUp(store);
  const dump = dumpState(home);
  assert.deepEqual(dump.projects, []);
  assert.deepEqual(dump.project_aliases, []);
  const counted = (scope: string, kind: string, n: number) =>
    TIERS.map((maxTier) => ({ stream: "registry", scope, max_tier: maxTier, kind, n }));
  const expected = [
    ...counted(`project:${project}`, "project.alias!", 10),
    ...counted(`project:${project}`, "project.put!", 3),
    ...counted(`project:${project}`, "project.unalias!", 8),
    ...counted("user", "project.put!", 1),
  ];
  assert.deepEqual(
    new Set(dump.skipped?.map((r) => JSON.stringify(r))),
    new Set(expected.map((r) => JSON.stringify(r))),
  );
  assert.equal(dump.skipped?.length, expected.length);
});

test("writer.put is skipped as an unknown kind in phase 0", (t) => {
  // Legacy writer.put is unsupported and skipped as an unknown kind, recording kind without !.
  const { home, store } = setUp(t);
  const project = newProjectId();
  store.append({ ...putInput(project, "x"), kind: "writer.put", payload: { writerId: "w_x" } });
  catchUp(store);
  assert.deepEqual(
    dumpState(home).skipped,
    TIERS.map((maxTier) => ({
      stream: "registry",
      scope: `project:${project}`,
      max_tier: maxTier,
      kind: "writer.put",
      n: 1,
    })),
  );
  assert.deepEqual(dumpState(home).projects, []);
});

test("projects checks its query before reading", (t) => {
  // Invalid queries (invalid maxTier or non-object input) throw InvalidEvent.
  const { store } = setUp(t);
  throwsStoreError(() => store.state.projects({ maxTier: "everything" } as never), "InvalidEvent");
  throwsStoreError(() => store.state.projects(undefined as never), "InvalidEvent");
});
