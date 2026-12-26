import { expect, test } from "bun:test";
import { Effect, Option, Result, Schema } from "effect";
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

test("reading is the only permission, which every function of a bucket needs", () => {
  expect(bucket.permissions).toEqual(["read"]);
  expect(bucket.requires).toEqual({ get: "read", list: "read", create: "read", update: "read", remove: "read" });
});

test("each operation needs the read grant on the bucket its id names, and takes no other id", () => {
  const operations: Readonly<Record<string, OperationDefinition>> = bucket.operations;
  const asked = Object.entries(operations).map(([name, { requires, authorizeOn, idArguments }]) => ({ name, requires, authorizeOn, idArguments }));
  expect(asked).toEqual([
    { name: "getObject", requires: "read", authorizeOn: "resource", idArguments: [] },
    { name: "listObjects", requires: "read", authorizeOn: "resource", idArguments: [] },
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

test("calls the resource without a bucket id and returns the download link", async () => {
  const ready = { status: "ready" as const, url: "https://storage.example/object", expiresAt: 1900000000000 };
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
        return { status: "ready", url: "file:///archive.zip", expiresAt: 1900000000000 };
      },
    },
    "inputs",
  );
  const answer = await Effect.runPromise(Effect.result(Effect.gen(() => invalid.getObject("archive.zip"))));
  expect(answer._tag).toBe("Failure");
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
        return parseAnswer('{"status":"listed","objects":[{"key":"inputs/source.zip","size":42}],"cursor":null}');
      },
    },
    "inputs",
  );
  expect(await Effect.runPromise(Effect.gen(() => client.listObjects("inputs/", Option.some("first-page"))))).toEqual({
    status: "listed",
    objects: [{ key: "inputs/source.zip", size: 42 }],
    nextCursor: Option.none(),
  });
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
  expect(manifest.resourceTypes.flatMap(({ operations }) => operations.map(({ name }) => name))).toEqual(["getObject", "listObjects"]);

  const published = Schema.encodeSync(ResourceProviderManifestSchema)(manifest);
  expect(Schema.decodeUnknownSync(ResourceProviderManifestSchema, { onExcessProperty: "error" })(published)).toEqual(manifest);

  const validated = validateResourceProvider({ ...source, provider: objectStore, exportName: "objectStore" });
  expect(Result.getOrThrow(validated)).toEqual(manifest);
});
