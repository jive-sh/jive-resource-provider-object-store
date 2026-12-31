import { expect, test } from "bun:test";
import { Array as Arr, Effect, Option, pipe, Record, Result, Schema } from "effect";
import {
  extractResourceProviderManifest,
  ResourceProviderManifestSchema,
  validateResourceProvider,
  type OperationDefinition,
} from "jive-abstract-resource-provider";
import * as providerModule from "./index";
import { bucketId, objectStore, objectStoreClient } from "./index";

const { bucket } = objectStore.resourceTypes;
const inputs = { id: "acme/default/inputs.v1", reach: "acme", parts: { account: "acme", location: "default", name: "inputs.v1" } };

test("reading a bucket needs read, and creating, changing or removing one needs write", () => {
  expect(bucket.permissions).toEqual(["read", "write"]);
  expect(bucket.requires).toEqual({ create: "write", get: "read", list: "read", update: "write", remove: "write" });
});

test("every resource type declares non-empty permissionCapabilities covering all of its permissions", () => {
  for (const resourceType of Object.values(objectStore.resourceTypes)) {
    const capabilities: Readonly<Record<string, ReadonlyArray<string>>> = resourceType.permissionCapabilities;
    const entries = Object.entries(capabilities);
    expect(entries.map(([permission]) => permission)).toEqual([...resourceType.permissions]);
    for (const [, bullets] of entries) {
      expect(bullets.length).toBeGreaterThan(0);
      for (const bullet of bullets) expect(bullet.trim().length).toBeGreaterThan(0);
    }
  }

  expect(bucket.permissionCapabilities).toEqual({
    read: ["Read bucket details and list buckets", "List objects in the bucket by key prefix", "Download objects from the bucket"],
    write: ["Create, update, and remove buckets", "Write and replace objects in the bucket", "Remove objects from the bucket"],
  });
});

test("reading an object needs read, writing or removing one needs write, on the bucket its id names, and none takes another id", () => {
  const operations: Readonly<Record<string, OperationDefinition>> = bucket.operations;
  const asked = Object.entries(operations).map(([name, { requires, authorizeOn, idArguments }]) => ({ name, requires, authorizeOn, idArguments }));
  expect(asked).toEqual([
    { name: "getObject", requires: "read", authorizeOn: "resource", idArguments: [] },
    { name: "listObjects", requires: "read", authorizeOn: "resource", idArguments: [] },
    { name: "putObject", requires: "write", authorizeOn: "resource", idArguments: [] },
    { name: "removeObject", requires: "write", authorizeOn: "resource", idArguments: [] },
  ]);
});

test("bucketId reads an id into its parts, and the parts back into the same id", () => {
  expect(bucketId.parseId(inputs.id)).toEqual(Option.some(inputs));
  expect(bucketId.fromParts(inputs.parts)).toEqual(Option.some(inputs));
});

test.each([
  "",
  "*",
  "acme",
  "acme/default",
  "acme/default/*",
  "acme/default/..",
  "acme//inputs",
  "acme/default/inputs/more",
  "Acme/default/inputs",
  "acme/Default/inputs",
  "acme/default/Inputs",
  "acme/eu_west/inputs",
  "acme/default/in_puts",
  "acme/default/inputs?a",
  "acme/default/in puts",
])("bucketId refuses %p", (text) => {
  expect(bucketId.parseId(text)).toEqual(Option.none());
});

test("a bucket is created at the id its spec names", () => {
  expect(bucket.createdIn.id).toBe(bucketId);
  expect(bucket.createdIn.readId(inputs.parts)).toEqual(Option.some(inputs));
  expect(bucket.createdIn.write({ account: "other", location: "other", name: "other" }, inputs)).toEqual(inputs.parts);
});

test.each([
  { ...inputs.parts, account: "*" },
  { ...inputs.parts, location: "a/b" },
  { ...inputs.parts, name: ".." },
])("a spec that names no bucket is refused: %p", (spec) => {
  expect(bucket.createdIn.readId(spec)).toEqual(Option.none());
});

test("a listing is of every bucket the store shows, and no change moves a bucket", () => {
  expect(bucket.listedIn).toBe("everything");
  expect(bucket.idAfterChanges(inputs, {})).toBe("unchanged");
});

test("calls the resource without a bucket id and returns the download link, the headers to send with it, and the object's version", async () => {
  const ready = {
    status: "ready" as const,
    url: "https://storage.example/object",
    expiresAt: 1900000000000,
    headers: { "if-match": '"etag-1"' },
    version: "etag-1",
  };
  const client = objectStoreClient(
    {
      *call(input) {
        expect(input).toStrictEqual({
          resource: "inputs",
          module: "buckets",
          function: "getObject",
          args: { key: "toolchain/archive.zip" },
        });
        return ready;
      },
    },
    "inputs",
  );
  expect(await Effect.runPromise(Effect.gen(() => client.getObject("toolchain/archive.zip")))).toEqual(ready);
});

test("returns a refusal and rejects an invalid download answer", async () => {
  const refusal = { status: "refused" as const, reason: "permission denied" };
  const refused = objectStoreClient(
    {
      *call() {
        return refusal;
      },
    },
    "inputs",
  );
  expect(await Effect.runPromise(Effect.gen(() => refused.getObject("archive.zip")))).toEqual(refusal);

  const invalid = objectStoreClient(
    {
      *call() {
        return { status: "ready", url: "file:///archive.zip", expiresAt: 1900000000000, headers: {}, version: "etag-1" };
      },
    },
    "inputs",
  );
  const answer = await Effect.runPromise(Effect.result(Effect.gen(() => invalid.getObject("archive.zip"))));
  expect(answer._tag).toBe("Failure");
});

test("returns missing for an object the bucket doesn't hold, and rejects a download answer without a version", async () => {
  const missing = objectStoreClient(
    {
      *call() {
        return { status: "missing" };
      },
    },
    "inputs",
  );
  expect(await Effect.runPromise(Effect.gen(() => missing.getObject("archive.zip")))).toEqual({ status: "missing" });

  const unversioned = objectStoreClient(
    {
      *call() {
        return { status: "ready", url: "https://storage.example/object", expiresAt: 1900000000000, headers: {} };
      },
    },
    "inputs",
  );
  expect(Result.isFailure(await Effect.runPromise(Effect.result(Effect.gen(() => unversioned.getObject("archive.zip")))))).toBe(true);
});

test("returns no headers to send when the connector has none", async () => {
  const ready = { status: "ready" as const, url: "https://storage.example/object", expiresAt: 1900000000000, headers: {}, version: "etag-1" };
  const client = objectStoreClient(
    {
      *call() {
        return ready;
      },
    },
    "inputs",
  );
  expect(await Effect.runPromise(Effect.gen(() => client.getObject("archive.zip")))).toEqual(ready);
});

const readyWithoutHeaders = { status: "ready", url: "https://storage.example/object", expiresAt: 1900000000000, version: "etag-1" };

test.each([
  { name: "says nothing of the headers to send", answer: readyWithoutHeaders },
  { name: "has a header whose value is no text", answer: { ...readyWithoutHeaders, headers: { "if-match": 1 } } },
])("rejects a download answer that $name", async ({ answer }) => {
  const client = objectStoreClient(
    {
      *call() {
        return answer;
      },
    },
    "inputs",
  );
  expect(Result.isFailure(await Effect.runPromise(Effect.result(Effect.gen(() => client.getObject("archive.zip")))))).toBe(true);
});

test("the published contract's ready download answer names the headers to send as a map of text to text", () => {
  const manifest = Result.getOrThrow(
    validateResourceProvider({
      packageName: "jive-resource-provider-object-store",
      maybeConfiguredKind: Option.none(),
      provider: objectStore,
      exportName: "objectStore",
    }),
  );
  const maybeHeaders = pipe(
    Arr.findFirst(
      manifest.resourceTypes.flatMap(({ operations }) => operations),
      ({ name }) => name === "getObject",
    ),
    Option.flatMap(({ returns }) => (returns.type === "union" ? Option.some(returns.value) : Option.none())),
    Option.flatMap((members) => Arr.findFirst(members, (member) => member.type === "object" && Record.has(member.value, "url"))),
    Option.flatMap((ready) => (ready.type === "object" ? Record.get(ready.value, "headers") : Option.none())),
  );
  expect(maybeHeaders).toEqual(
    Option.some({ fieldType: { type: "record", keys: { type: "string" }, values: { fieldType: { type: "string" }, optional: false } }, optional: false }),
  );
});

/** What a call answers, as it arrives: JSON, where a connector writes null. */
const parseAnswer = Schema.decodeSync(Schema.fromJsonString(Schema.Unknown));

test("passes the continuation cursor and returns the last page", async () => {
  const client = objectStoreClient(
    {
      *call(input) {
        expect(input).toStrictEqual({
          resource: "inputs",
          module: "buckets",
          function: "listObjects",
          args: { prefix: "inputs/", cursor: "first-page" },
        });
        return parseAnswer('{"status":"listed","objects":[{"key":"inputs/source.zip","size":42,"version":"etag-1"}],"cursor":null}');
      },
    },
    "inputs",
  );
  expect(await Effect.runPromise(Effect.gen(() => client.listObjects("inputs/", Option.some("first-page"))))).toEqual({
    status: "listed",
    objects: [{ key: "inputs/source.zip", size: 42, version: "etag-1" }],
    nextCursor: Option.none(),
  });
});

test("rejects a listing answer whose object has no version", async () => {
  const client = objectStoreClient(
    {
      *call() {
        return parseAnswer('{"status":"listed","objects":[{"key":"inputs/source.zip","size":42}],"cursor":null}');
      },
    },
    "inputs",
  );
  const answer = await Effect.runPromise(Effect.result(Effect.gen(() => client.listObjects("inputs/", Option.none()))));
  expect(Result.isFailure(answer)).toBe(true);
});

/** Every byte value, so that the encoding is shown to carry binary content and not only text. */
const everyByte = Uint8Array.from({ length: 256 }, (_, index) => index);
const everyByteBase64 = Buffer.from(everyByte).toString("base64");

test("writes an object only if it is still at the version given, sending its bytes base64-encoded", async () => {
  const client = objectStoreClient(
    {
      *call(input) {
        expect(input).toStrictEqual({
          resource: "inputs",
          module: "buckets",
          function: "putObject",
          args: { key: "notes/today.bin", bytesBase64: everyByteBase64, ifVersion: "etag-1" },
        });
        return parseAnswer('{"status":"written","version":"etag-2"}');
      },
    },
    "inputs",
  );
  expect(await Effect.runPromise(Effect.gen(() => client.putObject("notes/today.bin", everyByte, Option.some("etag-1"))))).toEqual({
    status: "written",
    version: "etag-2",
  });
});

/** What a call sends, written as JSON, where a client writes null. */
const parseArguments = Schema.decodeSync(Schema.fromJsonString(Schema.Record(Schema.String, Schema.Unknown)));

/** `sent` and `answered` are versions as JSON writes them, where none is null. */
test.each([
  { name: "a write built on an older version", maybeIfVersion: Option.some("etag-1"), sent: '"etag-1"', answered: '"etag-2"', existing: Option.some("etag-2") },
  { name: "a create of a key that exists", maybeIfVersion: Option.none<string>(), sent: "null", answered: '"etag-2"', existing: Option.some("etag-2") },
  { name: "a write to a key removed since", maybeIfVersion: Option.some("etag-1"), sent: '"etag-1"', answered: "null", existing: Option.none<string>() },
])("answers conflict with the version the key holds instead: $name", async ({ maybeIfVersion, sent, answered, existing }) => {
  const client = objectStoreClient(
    {
      *call(input) {
        expect(input.args).toStrictEqual(parseArguments(`{"key":"notes/today.md","bytesBase64":"aGk=","ifVersion":${sent}}`));
        return parseAnswer(`{"status":"conflict","currentVersion":${answered}}`);
      },
    },
    "inputs",
  );
  const bytes = new TextEncoder().encode("hi");
  expect(await Effect.runPromise(Effect.gen(() => client.putObject("notes/today.md", bytes, maybeIfVersion)))).toEqual({
    status: "conflict",
    existingVersion: existing,
  });
});

test("creates an object when no version is given and the key is absent", async () => {
  const client = objectStoreClient(
    {
      *call(input) {
        expect(input.args).toStrictEqual(parseArguments('{"key":"notes/new.md","bytesBase64":"","ifVersion":null}'));
        return { status: "written", version: "etag-1" };
      },
    },
    "inputs",
  );
  expect(await Effect.runPromise(Effect.gen(() => client.putObject("notes/new.md", new Uint8Array(), Option.none())))).toEqual({
    status: "written",
    version: "etag-1",
  });
});

test("removes an object only if it is still at the version given", async () => {
  const removed = objectStoreClient(
    {
      *call(input) {
        expect(input).toStrictEqual({
          resource: "inputs",
          module: "buckets",
          function: "removeObject",
          args: { key: "notes/today.md", ifVersion: "etag-1" },
        });
        return { status: "removed" };
      },
    },
    "inputs",
  );
  expect(await Effect.runPromise(Effect.gen(() => removed.removeObject("notes/today.md", "etag-1")))).toEqual({ status: "removed" });

  const conflict = objectStoreClient(
    {
      *call() {
        return parseAnswer('{"status":"conflict","currentVersion":null}');
      },
    },
    "inputs",
  );
  expect(await Effect.runPromise(Effect.gen(() => conflict.removeObject("notes/today.md", "etag-1")))).toEqual({
    status: "conflict",
    existingVersion: Option.none(),
  });
});

test("returns a write's refusal, and rejects a write answer without the new version", async () => {
  const refusal = { status: "unavailable" as const, reason: "R2 is down" };
  const refused = objectStoreClient(
    {
      *call() {
        return refusal;
      },
    },
    "inputs",
  );
  expect(await Effect.runPromise(Effect.gen(() => refused.putObject("a.md", new Uint8Array(), Option.none())))).toEqual(refusal);
  expect(await Effect.runPromise(Effect.gen(() => refused.removeObject("a.md", "etag-1")))).toEqual(refusal);

  const invalid = objectStoreClient(
    {
      *call() {
        return { status: "written" };
      },
    },
    "inputs",
  );
  const answer = await Effect.runPromise(Effect.result(Effect.gen(() => invalid.putObject("a.md", new Uint8Array(), Option.none()))));
  expect(Result.isFailure(answer)).toBe(true);
});

test("lists the first page without a bucket id or cursor, and returns the cursor of the next", async () => {
  const client = objectStoreClient(
    {
      *call(input) {
        expect(input).toStrictEqual({
          resource: "inputs",
          module: "buckets",
          function: "listObjects",
          args: { prefix: "inputs/" },
        });
        return { status: "listed", objects: [], cursor: "first-page" };
      },
    },
    "inputs",
  );
  expect(await Effect.runPromise(Effect.gen(() => client.listObjects("inputs/", Option.none())))).toEqual({
    status: "listed",
    objects: [],
    nextCursor: Option.some("first-page"),
  });
});

test("rejects a listing answer that says nothing of its cursor", async () => {
  const client = objectStoreClient(
    {
      *call() {
        return { status: "listed", objects: [] };
      },
    },
    "inputs",
  );
  const answer = await Effect.runPromise(Effect.result(Effect.gen(() => client.listObjects("inputs/", Option.none()))));
  expect(Result.isFailure(answer)).toBe(true);
});

test("extractResourceProviderManifest and validateResourceProvider accept objectStore", () => {
  const source = { packageName: "jive-resource-provider-object-store", maybeConfiguredKind: Option.none() };
  const manifest = Result.getOrThrow(extractResourceProviderManifest({ ...source, entry: providerModule }));

  expect(manifest.kind).toBe("object-store");
  expect(manifest.exportName).toBe("objectStore");
  expect(manifest.resourceTypes.map(({ name, idParts }) => ({ name, idParts }))).toEqual([
    { name: "bucket", idParts: Option.some(["account", "location", "name"]) },
  ]);
  expect(manifest.resourceTypes.flatMap(({ operations }) => operations.map(({ name }) => name))).toEqual([
    "getObject",
    "listObjects",
    "putObject",
    "removeObject",
  ]);

  expect(manifest.resourceTypes.map(({ name, permissionCapabilities }) => ({ name, permissionCapabilities }))).toEqual([
    { name: "bucket", permissionCapabilities: Option.some(bucket.permissionCapabilities) },
  ]);

  const published = Schema.encodeSync(ResourceProviderManifestSchema)(manifest);
  expect(published.resourceTypes.map((rt) => ({ name: rt.name, permissionCapabilities: Option.fromUndefinedOr(rt.permissionCapabilities) }))).toEqual([
    { name: "bucket", permissionCapabilities: Option.some(bucket.permissionCapabilities) },
  ]);
  expect(Schema.decodeUnknownSync(ResourceProviderManifestSchema, { onExcessProperty: "error" })(published)).toEqual(manifest);

  const validated = validateResourceProvider({ ...source, provider: objectStore, exportName: "objectStore" });
  expect(Result.getOrThrow(validated)).toEqual(manifest);
});
