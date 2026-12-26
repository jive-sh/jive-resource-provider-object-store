import { expect, test } from "bun:test";
import { Effect, Result, Schema } from "effect";
import {
  extractResourceProviderManifest,
  ResourceProviderManifestSchema,
  validateResourceProvider,
} from "jive-abstract-resource-provider";
import * as providerModule from "./index";
import { bucketId, objectStore, objectStoreClient } from "./index";

test("declares object operations under the bucket's read grant", () => {
  const bucket = objectStore.resourceTypes.bucket;
  expect(bucket.permissions).toEqual(["read"]);
  expect(bucket.operations.getObject.requires).toBe("read");
  expect(bucket.operations.listObjects.requires).toBe("read");
  expect(bucketId.parse("account/default/inputs")?.reach).toBe("account");
});

test("calls the resource without a bucket id and returns the download link", async () => {
  const ready = { status: "ready" as const, url: "https://storage.example/object", expiresAt: 1900000000000 };
  const client = objectStoreClient({
    *call(input) {
      expect(input).toStrictEqual({
        resource: "inputs", module: "buckets", function: "getObject",
        args: { key: "toolchain/archive.zip" },
      });
      return ready;
    },
  }, "inputs");
  expect(await Effect.runPromise(Effect.gen(() => client.getObject("toolchain/archive.zip")))).toEqual(ready);
});

test("returns a refusal and rejects an invalid download answer", async () => {
  const refusal = { status: "refused" as const, reason: "permission denied" };
  const refused = objectStoreClient({ *call() { return refusal; } }, "inputs");
  expect(await Effect.runPromise(Effect.gen(() => refused.getObject("archive.zip")))).toEqual(refusal);

  const invalid = objectStoreClient({
    *call() { return { status: "ready", url: "file:///archive.zip", expiresAt: 1900000000000 }; },
  }, "inputs");
  const answer = await Effect.runPromise(Effect.result(Effect.gen(() => invalid.getObject("archive.zip"))));
  expect(answer._tag).toBe("Failure");
});

test("passes the continuation cursor and returns one page", async () => {
  const page = { status: "listed" as const, objects: [{ key: "inputs/source.zip", size: 42 }], cursor: null };
  const client = objectStoreClient({
    *call(input) {
      expect(input).toStrictEqual({
        resource: "inputs", module: "buckets", function: "listObjects",
        args: { prefix: "inputs/", cursor: "first-page" },
      });
      return page;
    },
  }, "inputs");
  expect(await Effect.runPromise(Effect.gen(() => client.listObjects("inputs/", "first-page")))).toEqual(page);
});

test("lists the first page without a bucket id or cursor", async () => {
  const client = objectStoreClient({
    *call(input) {
      expect(input).toStrictEqual({
        resource: "inputs", module: "buckets", function: "listObjects", args: { prefix: "inputs/" },
      });
      return { status: "listed", objects: [], cursor: null };
    },
  }, "inputs");
  await Effect.runPromise(Effect.gen(() => client.listObjects("inputs/")));
});

test("extractResourceProviderManifest and validateResourceProvider accept objectStore", () => {
  const extracted = extractResourceProviderManifest({
    packageName: "jive-resource-provider-object-store",
    entry: providerModule,
  });
  expect(Result.isSuccess(extracted)).toBe(true);
  if (Result.isFailure(extracted)) return;

  expect(extracted.success.kind).toBe("object-store");
  expect(extracted.success.exportName).toBe("objectStore");
  expect(extracted.success.resourceTypes.map((rt) => rt.name)).toEqual(["bucket"]);
  expect(extracted.success.resourceTypes[0]?.idParts).toEqual(["account", "location", "name"]);
  expect(extracted.success.resourceTypes[0]?.operations.map((op) => op.name)).toEqual(["getObject", "listObjects"]);
  expect(() =>
    Schema.decodeUnknownSync(ResourceProviderManifestSchema, { onExcessProperty: "error" })(extracted.success),
  ).not.toThrow();

  const validated = validateResourceProvider({
    provider: objectStore,
    exportName: "objectStore",
    packageName: "jive-resource-provider-object-store",
  });
  expect(Result.isSuccess(validated)).toBe(true);
});
