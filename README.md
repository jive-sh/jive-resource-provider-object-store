# jive-resource-provider-object-store

The Jive resource provider for object stores: buckets a workflow reads objects from and writes objects to. It defines
what every object store looks like to Jive: its resource type, the permissions a grant can give on it, and the functions
a connector exposes for it. A connector for a real system, such as `jive-connector-cloudflare` for R2, implements it, so
a workflow step lists, downloads, writes and removes objects the same way on every object store, and the Jive app shows
the same name for buckets on every object store connector's page. It also ships a typed client a workflow step calls.

Every write is conditional: a step says which version of the object its change was built on, and the write happens
only if the object is still at that version. Two steps editing the same object therefore never overwrite each other's
change without knowing; the second one is told the object changed, and gets the version it holds now.

This package extends [`jive-abstract-resource-provider`](https://www.npmjs.com/package/jive-abstract-resource-provider),
which defines `defineResourceProvider` and builds and validates resource provider contracts with the
`jive-resource-provider` CLI. Signing in, the gate that checks every call, and the `jive-connector` CLI that builds a
connector belong to [jive-abstract-connector](https://github.com/jive-sh/jive-abstract-connector), which defines
`defineConnector`.

## Resource types

| Type | Label | Module | Is | Permissions |
| --- | --- | --- | --- | --- |
| `bucket` | Buckets | `buckets` | A bucket whose objects a workflow can list, download, write and remove | `read` (get, list, `getObject`, `listObjects`), `write` (create, update, remove, `putObject`, `removeObject`) |

A bucket binding grants `read`, `write` or both on one bucket id, written `account/location/name`. The location is
`default` when the store uses its default namespace. `read` lets a step look at the bucket and its objects; `write` lets
it change them, the bucket itself included: creating, changing or removing a bucket needs `write`, as writing or
removing an object does.

`bucket` also declares `permissionCapabilities` (0.5.0): concise, plain-English bullet points for `read` and `write`
describing the actions each permission grants, published in the provider manifest for grant review and inspection.

| Function | Needs | Arguments beyond the bucket id | Answers |
| --- | --- | --- | --- |
| `buckets.get`, `buckets.list` | `read` | none; `list` takes an empty `parent` | The answers every resource type has: `found` or `missing`, and `listed` |
| `buckets.create`, `buckets.update`, `buckets.remove` | `write` | `create` takes the bucket's spec, `update` empty `changes` | The answers every resource type has; a connector may refuse them |
| `buckets.getObject` | `read` | `key` | `{ status: "ready", url, expiresAt, headers, version }`, with expiry in Unix milliseconds and `headers` a map of header name to value, or `{ status: "missing" }` |
| `buckets.listObjects` | `read` | `prefix` and an optional `cursor` | `{ status: "listed", objects: [{ key, size, version }], cursor }`, with size in bytes and a null cursor on the last page |
| `buckets.putObject` | `write` | `key`, `bytesBase64` and `ifVersion` | `{ status: "written", version }` with the new version, or `{ status: "conflict", currentVersion }` |
| `buckets.removeObject` | `write` | `key` and `ifVersion` | `{ status: "removed" }`, or `{ status: "conflict", currentVersion }` |

Every function can also return `refused` or `unavailable` with a reason.

- **Version.** The connector's own value for one state of an object (R2's ETag). Every answer that gives a version
  gives the same value for the same state. Compare versions only for equality and pass them back; never read meaning
  into one.
- **A version names content, not a write.** Two writes of identical bytes give the same version. So an object that
  was removed and then created again with the same bytes has the version it had before, and a write or removal built
  on that version succeeds against the new object. A step that must know no one else wrote in between can't tell that
  from the version alone.
- **`ifVersion`.** The version a write or removal was built on. `putObject` takes `null` to mean the key must hold no
  object yet, which is how an object is created. The write or removal happens only if the key holds that version at
  that moment, as one step.
- **`conflict`.** The key held something else, so nothing changed. `currentVersion` is the version it holds now, or
  `null` when it holds no object.
- **`bytesBase64`.** The object's whole content, base64-encoded. The bytes travel in the call itself, which makes
  them about a third larger: `jive-abstract-organization` caps a call's arguments at 200,000 bytes, so an object
  written through an organization can be up to about 149,000 bytes.

### Downloading an object

`ready` answers a signed `url` and the `headers` to send with it. Send a GET to the `url` with those headers, each
name and value exactly as answered; `headers` is empty when the connector needs none. A connector signs the headers
into the link, so a download that leaves one out or changes it is refused with HTTP 403.

The headers tie the link to the `version` it was answered with: for R2, `jive-connector-cloudflare` answers
`if-match` with that version, so the download serves the bytes of that version or none.

| The download answers | Because | Do |
| --- | --- | --- |
| 200 | The object is still at `version` | Use the bytes |
| 412 | The object changed, or is being removed, since the link was issued | Call `getObject` again |
| 404 | The object is gone | Treat it as missing |
| 403 | The link expired, or its headers weren't sent exactly as answered | Call `getObject` again and send its headers |

The signed URL lets anyone holding it download the object until it expires, so keep it, and its headers, out of logs
and persisted workflow outputs.

### Example: two edits of the same object

A step lists `notes/` and sees `notes/today.md` at version `"v1"`. It writes a change built on that version:

```json
{ "key": "notes/today.md", "bytesBase64": "aGVsbG8K", "ifVersion": "v1" }
```

The object was still at `"v1"`, so the connector answers:

```json
{ "status": "written", "version": "v2" }
```

A second step had also read `"v1"` and now sends its own change with `"ifVersion": "v1"`. The object is at `"v2"`, so
nothing is written, and the connector answers:

```json
{ "status": "conflict", "currentVersion": "v2" }
```

The second step reads the object again, rebuilds its change on `"v2"`, and writes with `"ifVersion": "v2"`.

## Workflow steps

Declare `inputs` in the workflow's `resources` and give the step access to it and the platform's
`Resources.Resources` service. The organization resolves `inputs` to the bound bucket.

```ts
import { Resources } from "@jive-sh/workflow-platform";
import { objectStoreClient } from "jive-resource-provider-object-store";

const resources = {
  inputs: { provider: "object-store", type: "bucket", permissions: ["read", "write"] },
};
const access = { services: [Resources.Resources], resources: ["inputs"] };

// Inside the step's run generator
const calls = yield* Resources.Resources;
const bucket = objectStoreClient(calls, "inputs");
const answer = yield* bucket.getObject(toolchainKey);
```

Declare only `["read"]` for a step that never writes.

| Method | Answers |
| --- | --- |
| `getObject(key)` | `ready` with the download `url`, `expiresAt`, the `headers` to send with it and `version`, or `missing` |
| `listObjects(prefix, maybeCursor)` | `listed` with `objects` (each `key`, `size` and `version`) and `nextCursor` |
| `putObject(key, bytes, maybeIfVersion)` | `written` with the new `version`, or `conflict` with `existingVersion` |
| `removeObject(key, ifVersion)` | `removed`, or `conflict` with `existingVersion` |

Each can also answer `refused` or `unavailable` with a reason. What may be absent is an Effect `Option`:

- `listObjects` takes `Option.none()` for the first page, then the `nextCursor` of each answer, which is none on the
  last page.
- `putObject` takes `bytes` as a `Uint8Array` and the version the write was built on as `Option.some(version)`, or
  `Option.none()` to create the key.
- A `conflict`'s `existingVersion` is none when the key holds no object.

```ts
const written = yield* bucket.putObject("notes/today.md", new TextEncoder().encode("hello\n"), Option.some(readVersion));
if (written.status === "conflict") {
  // Someone changed the object since it was read: read it again and rebuild the change on written.existingVersion.
}
```

On `ready`, stream the HTTPS GET on the worker before the URL expires, sending the answer's `headers` with it (see
[Downloading an object](#downloading-an-object)). The organization dispatches the resource call, and the connector
checks the grant and signs the URL, so the object's bytes go straight from storage to the worker.

```ts
import { HttpClient } from "effect/http";

const object = yield* bucket.getObject("notes/today.md");
if (object.status === "ready") {
  const response = yield* HttpClient.get(object.url, { headers: object.headers });
  // response.status 412: the object changed since the link was issued; call getObject again.
}
```

## Implementing it

A connector lists this provider with every other provider its account offers, under one sign-in:

```ts
import { defineConnector } from "jive-abstract-connector";
import { objectStore } from "jive-resource-provider-object-store";

export const connector = defineConnector({ providers: [objectStore], system });
```

Its component then exposes `ObjectStoreComponentApi`, and the connector's build fails when the component's functions
differ from it.
