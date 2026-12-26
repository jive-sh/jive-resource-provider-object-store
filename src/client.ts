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
  }),
  ...refusals,
]);

const listObjectsAnswer = Schema.Union([
  pipe(
    Schema.Struct({
      status: Schema.Literal("listed"),
      objects: Schema.mutable(Schema.Array(Schema.Struct({ key: Schema.String, size: Schema.Finite }))),
      /** What `listObjects` takes to answer the next page; none on the last one. */
      nextCursor: Schema.OptionFromNullOr(Schema.String),
    }),
    Schema.encodeKeys({ nextCursor: "cursor" }),
  ),
  ...refusals,
]);
/** What the client's `listObjects` answers: a connector's `ListObjectsResult`, with an `Option` for the cursor. */
export type ListObjectsAnswer = typeof listObjectsAnswer.Type;

/** The organization resolves the declared resource name to a bucket. */
export const objectStoreClient = <Failure>(calls: ResourceCalls<Failure>, resource: string) => {
  const module = objectStore.resourceTypes.bucket.module;

  return {
    *getObject(key: string): Effect.fn.Return<GetObjectResult | Refused, Failure | InvalidObjectStoreAnswer> {
      const answer = yield* calls.call({ resource, module, function: "getObject", args: { key } });
      return yield* Schema.decodeUnknownEffect(getObjectAnswer)(answer).pipe(
        Effect.mapError(() => new InvalidObjectStoreAnswer({ operation: "getObject" })),
      );
    },
    /** One page of the objects whose keys start with `prefix`: the first one, or the one after the page that gave the cursor. */
    *listObjects(prefix: string, maybeCursor: Option.Option<string>): Effect.fn.Return<ListObjectsAnswer, Failure | InvalidObjectStoreAnswer> {
      const args = Record.getSomes({ prefix: Option.some(prefix), cursor: maybeCursor });
      const answer = yield* calls.call({ resource, module, function: "listObjects", args });
      return yield* Schema.decodeUnknownEffect(listObjectsAnswer)(answer).pipe(
        Effect.mapError(() => new InvalidObjectStoreAnswer({ operation: "listObjects" })),
      );
    },
  };
};
