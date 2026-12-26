import { v, type Infer } from "convex/values";
import { defineResourceProvider, defineResourceType, OPERATION_DEFAULTS, segmentedId, unavailable, type ComponentName, type ProviderComponentApi } from "jive-abstract-resource-provider";

/** A bucket lives in an account and a location. Use "default" for a provider's default namespace. */
export const bucketId = segmentedId({
  parts: [
    { name: "account", allowed: /^[a-z0-9][a-z0-9_-]{0,127}$/ },
    { name: "location", allowed: /^[a-z0-9][a-z0-9-]{0,62}$/ },
    { name: "name", allowed: /^[a-z0-9][a-z0-9.-]{0,62}$/ },
  ],
  ignoresCase: false,
  reach: "account",
});

const bucketSpec = v.object({ account: v.string(), location: v.string(), name: v.string() });

export const objectStore = defineResourceProvider({
  kind: "object-store",
  resourceTypes: {
    bucket: defineResourceType({
      module: "buckets",
      label: "Buckets",
      description: "Buckets whose objects a workflow can list and download",
      spec: bucketSpec,
      resource: v.object({ id: v.string(), ...bucketSpec.fields }),
      changes: v.object({}),
      parent: v.object({}),
      id: bucketId,
      createdIn: {
        id: bucketId,
        readId: bucketId.fromParts,
        write: (_spec, { parts }) => ({ account: parts.account, location: parts.location, name: parts.name }),
      },
      listedIn: "everything",
      idAfterChanges: () => "unchanged",
      permissions: ["read"],
      requires: { get: "read", list: "read", create: "read", update: "read", remove: "read" },
      operations: {
        getObject: {
          ...OPERATION_DEFAULTS,
          args: { key: v.string() },
          returns: v.union(
            v.object({ status: v.literal("ready"), url: v.string(), expiresAt: v.number() }),
            unavailable,
          ),
          requires: "read",
        },
        listObjects: {
          ...OPERATION_DEFAULTS,
          args: { prefix: v.string(), cursor: v.optional(v.string()) },
          returns: v.union(
            v.object({
              status: v.literal("listed"),
              objects: v.array(v.object({ key: v.string(), size: v.number() })),
              cursor: v.union(v.string(), v.null()),
            }),
            unavailable,
          ),
          requires: "read",
        },
      },
    }),
  },
});

export type ObjectStoreComponentApi<Name extends ComponentName = ComponentName> = ProviderComponentApi<typeof objectStore, Name>;
export type GetObjectResult = Infer<typeof objectStore.resourceTypes.bucket.operations.getObject.returns>;
export type ListObjectsResult = Infer<typeof objectStore.resourceTypes.bucket.operations.listObjects.returns>;
