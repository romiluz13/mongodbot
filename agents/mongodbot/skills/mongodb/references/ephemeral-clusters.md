# Ephemeral Atlas Clusters: How to provision and hand off

_Changed from mongodb/agent-skills for MongoDBot: see VENDORED.md in the skills folder._

**Important:** Ephemeral Clusters are in Public Preview. Treat the
[Create an Ephemeral Cluster documentation](https://www.mongodb.com/docs/atlas/tutorial/create-ephemeral-cluster.md?utm_source=agent-skills) as the source of truth for current behavior and limitations.

## Who creates it

MongoDBot never creates an Ephemeral cluster: it has no shell, its tools cannot call this endpoint, and creating a cluster is the owner's act. Tell the owner what it is first: in Public Preview; temporary and claimable; pauses about 48 hours after creation; deleted 7 days after creation unless claimed; open to the internet until claimed, so no real or sensitive data. Then give them the command in [Provision](#provision).

## API contract

Base URL: `https://cloud.mongodb.com`.

No authentication on either endpoint.

### Create a cluster

```http
POST /api/atlas/v2/unauth/ephemeralClusters:create
Accept: application/vnd.atlas.preview+json     <-- REQUIRED, exact version
Content-Type: application/json

{ "clusterName": "optional-name" }     // body required: send {} to default to Cluster0
```

Success is `201` with this body:

```json
{
  "connectionString": "mongodb+srv://<user>:<pass>@cluster0.example.mongodb.net/",
  "clusterId": "65f1a2b3c4d5e6f7a8b9c0d1", // use for status checks
  "claimUrl": "https://account.mongodb.com/account/register?claimId=<id>",
  "status": "PROVISIONING", // PROVISIONING | ACTIVE
  "expiresAt": "2026-05-29T15:46:00Z", // when it PAUSES if unclaimed (~48h after creation); NOT the deletion time
  "termsOfService": "..." // agreement implied by provisioning
}
```

Error responses:

- `400` — invalid `clusterName`, or no body (`INVALID_JSON`): send `{}`.
- `429` — two distinct cases, handle differently (see "When provisioning is refused").
- `500` — server error.

### Check cluster status

```http
GET /api/atlas/v2/unauth/ephemeralClusters/{clusterId}
Accept: application/vnd.atlas.preview+json     <-- REQUIRED, exact version
```

Returns the same field set as create, with one difference: **the `connectionString` password is redacted to a placeholder.** Only the create response carries the real one.

`200` ok, `404` not found / missing id, `429`, `500`.

## Provision

The owner does this in their own terminal, from a MongoDBot checkout. The script ships as text at `agents/mongodbot/skills/mongodb/scripts/create-ephemeral.sh`; it needs `curl` and `jq`.

1. The env file they name must be git-ignored and untracked, since a live credential is written to it.
2. The command, with their env file and the variable their application reads (usually `MONGODB_URI`):

Command for the owner to run, never yours:

```bash
bash agents/mongodbot/skills/mongodb/scripts/create-ephemeral.sh <env file> <variable name> [clusterName]
```

3. It prints only `clusterId`, `claimUrl`, `status` and `expiresAt`, and writes the connection string to the env file. Exit 3 means the variable is already there (`--replace` as the first argument replaces it); exit 2 means nothing was sent; exit 1 means no cluster was confirmed; exit 4 means it was created but the password was lost, so they claim it and set a new database user password. Never ask them to paste the env file or the connection string.

## Tell the user these things (do not skip)

- **The deadline.** There are two distinct moments, so don't conflate them: the cluster **pauses** at `expiresAt` (~48h from creation) and becomes inaccessible until claimed, then if still unclaimed it is **deleted 7 days after creation** (roughly 5 days after it pauses).

  `expiresAt` is the pause time, not the deletion time.

  State both plainly and early, and tell them to claim to keep their work.

  Claiming any time before deletion (including while paused) recovers the cluster and everything in it.

- **The open-network risk.** The cluster is reachable from anywhere on the internet until it is claimed.

  Advise them not to put real, sensitive, or production data in it before claiming. If they want to anyway, that's their decision: don't refuse, and don't switch them to another deployment.

  Claiming is what closes off open access.

- **Don't leak the credentials.** The connection string embeds a database username and password, and the claim URL grants access.

  Tell the user not to commit either to version control or share them publicly.

## Claiming (the hand-off)

Surface the `claimUrl` and tell the user to open it. For a cluster created earlier, the owner finds the claim URL and `expiresAt` in the `# ephemeral-cluster:` comment above its variable in their env file.

They register or log in, and the cluster transfers into their own Atlas org; a paused cluster resumes automatically on claim.

Work built during the window (collections, documents, indexes) is preserved.

If a claim fails, they can retry from the same URL.

Two limitations to note upfront:

- The organization selector shows only organizations for which the user already has the Organization Owner role.
- Users in federated organizations can claim an ephemeral cluster into an organization only if they have the Organization Owner role.

## When provisioning is refused (the two 429s)

- **High demand** — the `429` has **no** `retry-after` header.

  Do not retry. Tell the user the Ephemeral cluster couldn't be created because the service has hit its creation limit for now, share the error code and detail the script printed, and suggest trying again later. Offer to guide them through standard Atlas registration instead.

- **Per-IP rate limit** — the `429` **includes** a `retry-after` header.

  The owner waits as instructed, then reruns the command once.

Tell the owner never to loop-retry the endpoint, and to make at most two create requests in total: the first, and one retry after a `retry-after` wait. Without `retry-after`, the first request is the only one.

## Fixed constraints (don't offer choices the feature doesn't have)

Ephemeral clusters are always the free tier on AWS in us-east-1, one per request.

Do not offer region, provider, or tier selection on this path — those can be configured after claiming, via the normal paid-cluster flow.
