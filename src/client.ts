import { Data, Effect, Option, pipe, Record, Schema } from "effect";
import { objectStore, type GetObjectResult } from "./object-store";

export interface ResourceCalls<Failure> {
  call(input: {
    readonly resource: string;
    readonly module: string;
    readonly function: string;
    readonly args: Readonly<Record<string, unknown>>;
  }): Effect.fn.Return<unknown, Failure>;
}

export type Refused = { readonly status: "refused"; readonly reason: string };

export class InvalidObjectStoreAnswer extends Data.TaggedError("InvalidObjectStoreAnswer")<{
  readonly operation: string;
}> {}

const refusals = [
  Schema.Struct({ status: Schema.Literal("unavailable"), reason: Schema.String }),
  Schema.Struct({ status: Schema.Literal("refused"), reason: Schema.String }),
] as const;

const getObjectAnswer = Schema.Union([
  Schema.Struct({
    status: Schema.Literal("ready"),
    url: Schema.String.check(Schema.isPattern(/^https:\/\//)),
    expiresAt: Schema.Finite,
    headers: Schema.Record(Schema.String, Schema.String),
    version: Schema.String,
  }),
  Schema.Struct({ status: Schema.Literal("missing") }),
  ...refusals,
]);

const listObjectsAnswer = Schema.Union([
  pipe(
    Schema.Struct({
      status: Schema.Literal("listed"),
      objects: Schema.mutable(Schema.Array(Schema.Struct({ key: Schema.String, size: Schema.Finite, version: Schema.String }))),
      /** What `listObjects` takes to answer the next page; none on the last one. */
      nextCursor: Schema.OptionFromNullOr(Schema.String),
    }),
    Schema.encodeKeys({ nextCursor: "cursor" }),
  ),
  ...refusals,
]);
/** What the client's `listObjects` answers: a connector's `ListObjectsResult`, with an `Option` for the cursor. */
export type ListObjectsAnswer = typeof listObjectsAnswer.Type;

/** What a write takes as a connector gets it: the bytes base64-encoded, and a null version to create the key. */
const putObjectRequest = pipe(
  Schema.Struct({ key: Schema.String, bytes: Schema.Uint8ArrayFromBase64, ifVersion: Schema.OptionFromNullOr(Schema.String) }),
  Schema.encodeKeys({ bytes: "bytesBase64" }),
);

const conflict = pipe(
  Schema.Struct({
    status: Schema.Literal("conflict"),
    /** The version the key holds instead; none when it holds no object. */
    existingVersion: Schema.OptionFromNullOr(Schema.String),
  }),
  Schema.encodeKeys({ existingVersion: "currentVersion" }),
);

const putObjectAnswer = Schema.Union([Schema.Struct({ status: Schema.Literal("written"), version: Schema.String }), conflict, ...refusals]);
/** What the client's `putObject` answers: a connector's `PutObjectResult`, with an `Option` for the version a conflict found. */
export type PutObjectAnswer = typeof putObjectAnswer.Type;

const removeObjectAnswer = Schema.Union([Schema.Struct({ status: Schema.Literal("removed") }), conflict, ...refusals]);
/** What the client's `removeObject` answers: a connector's `RemoveObjectResult`, with an `Option` for the version a conflict found. */
export type RemoveObjectAnswer = typeof removeObjectAnswer.Type;

/** The organization resolves the declared resource name to a bucket. */
export const objectStoreClient = <Failure>(calls: ResourceCalls<Failure>, resource: string) => {
  const module = objectStore.resourceTypes.bucket.module;

  return {
    *getObject(key: string): Effect.fn.Return<GetObjectResult | Refused, Failure | InvalidObjectStoreAnswer> {
      const answer = yield* calls.call({ resource, module, function: "getObject", args: { key } });
      return yield* Schema.decodeUnknownEffect(getObjectAnswer)(answer).pipe(Effect.mapError(() => new InvalidObjectStoreAnswer({ operation: "getObject" })));
    },
    /** One page of the objects whose keys start with `prefix`: the first one, or the one after the page that gave the cursor. */
    *listObjects(prefix: string, maybeCursor: Option.Option<string>): Effect.fn.Return<ListObjectsAnswer, Failure | InvalidObjectStoreAnswer> {
      const args = Record.getSomes({ prefix: Option.some(prefix), cursor: maybeCursor });
      const answer = yield* calls.call({ resource, module, function: "listObjects", args });
      return yield* Schema.decodeUnknownEffect(listObjectsAnswer)(answer).pipe(
        Effect.mapError(() => new InvalidObjectStoreAnswer({ operation: "listObjects" })),
      );
    },
    /**
     * Writes `bytes` at `key` only if the key still holds the version the write was built on, or holds nothing when that
     * is none, so a write never replaces a change made since it was read.
     */
    *putObject(key: string, bytes: Uint8Array, maybeIfVersion: Option.Option<string>): Effect.fn.Return<PutObjectAnswer, Failure | InvalidObjectStoreAnswer> {
      const args = Schema.encodeSync(putObjectRequest)({ key, bytes, ifVersion: maybeIfVersion });
      const answer = yield* calls.call({ resource, module, function: "putObject", args });
      return yield* Schema.decodeUnknownEffect(putObjectAnswer)(answer).pipe(Effect.mapError(() => new InvalidObjectStoreAnswer({ operation: "putObject" })));
    },
    /** Removes the object at `key` only if the key still holds `ifVersion`. */
    *removeObject(key: string, ifVersion: string): Effect.fn.Return<RemoveObjectAnswer, Failure | InvalidObjectStoreAnswer> {
      const answer = yield* calls.call({ resource, module, function: "removeObject", args: { key, ifVersion } });
      return yield* Schema.decodeUnknownEffect(removeObjectAnswer)(answer).pipe(
        Effect.mapError(() => new InvalidObjectStoreAnswer({ operation: "removeObject" })),
      );
    },
  };
};
