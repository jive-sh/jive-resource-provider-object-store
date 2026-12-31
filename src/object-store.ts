import { v, type Infer } from "convex/values";
import {
  defineResourceProvider,
  defineResourceType,
  missing,
  OPERATION_DEFAULTS,
  segmentedId,
  unavailable,
  type ComponentName,
  type ProviderComponentApi,
} from "jive-abstract-resource-provider";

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

/**
 * An object's version is the connector's own value (R2's ETag), which callers only compare and pass back. Null stands
 * for no object at the key.
 */
const versionOrNull = v.union(v.string(), v.null());
const conflict = v.object({ status: v.literal("conflict"), currentVersion: versionOrNull });

export const objectStore = defineResourceProvider({
  kind: "object-store",
  resourceTypes: {
    bucket: defineResourceType({
      module: "buckets",
      label: "Buckets",
      description: "Buckets whose objects a workflow can list, download, write and remove",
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
      permissions: ["read", "write"],
      permissionCapabilities: {
        read: ["Read bucket details and list buckets", "List objects in the bucket by key prefix", "Download objects from the bucket"],
        write: ["Create, update, and remove buckets", "Write and replace objects in the bucket", "Remove objects from the bucket"],
      },
      requires: { create: "write", get: "read", list: "read", update: "write", remove: "write" },
      operations: {
        getObject: {
          ...OPERATION_DEFAULTS,
          args: { key: v.string() },
          returns: v.union(
            v.object({
              status: v.literal("ready"),
              url: v.string(),
              expiresAt: v.number(),
              /**
               * The request headers the download must send with `url`, exactly, by name; empty when there are none. A
               * connector signs them into the link, so the store refuses a download of any other version of the object.
               */
              headers: v.record(v.string(), v.string()),
              version: v.string(),
            }),
            missing,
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
              objects: v.array(v.object({ key: v.string(), size: v.number(), version: v.string() })),
              cursor: v.union(v.string(), v.null()),
            }),
            unavailable,
          ),
          requires: "read",
        },
        /** Writes the object only if the key still holds `ifVersion`, or holds nothing when it is null, in one step. */
        putObject: {
          ...OPERATION_DEFAULTS,
          args: { key: v.string(), bytesBase64: v.string(), ifVersion: versionOrNull },
          returns: v.union(v.object({ status: v.literal("written"), version: v.string() }), conflict, unavailable),
          requires: "write",
        },
        /** Removes the object only if the key still holds `ifVersion`. */
        removeObject: {
          ...OPERATION_DEFAULTS,
          args: { key: v.string(), ifVersion: v.string() },
          returns: v.union(v.object({ status: v.literal("removed") }), conflict, unavailable),
          requires: "write",
        },
      },
    }),
  },
});

export type ObjectStoreComponentApi<Name extends ComponentName = ComponentName> = ProviderComponentApi<typeof objectStore, Name>;
export type GetObjectResult = Infer<typeof objectStore.resourceTypes.bucket.operations.getObject.returns>;
export type ListObjectsResult = Infer<typeof objectStore.resourceTypes.bucket.operations.listObjects.returns>;
export type PutObjectResult = Infer<typeof objectStore.resourceTypes.bucket.operations.putObject.returns>;
export type RemoveObjectResult = Infer<typeof objectStore.resourceTypes.bucket.operations.removeObject.returns>;
