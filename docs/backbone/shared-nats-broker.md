---
type: Playbook
title: Run a Shared NATS Broker
description: Operator playbook for deploying a shared TLS NATS JetStream broker and messaging authority for multi-machine Agent Bus teams.
status: stable
tags: [nats, deployment, tls, docker, broker]
generated:
  by: plugin-forge/0.4.0
  at: "2026-12-10T21:20:00Z"
stale_after: "2027-06-10T00:00:00Z"
---

# Run a shared NATS broker for Agent Bus

This folder starts one NATS broker with JetStream, TLS from a private certificate authority, and one login per role. It also starts the messaging authority. Use it when two or more people on different machines share a bus.

The broker configuration is generated from a small spec, so each login gets exactly the permissions in `lib/nats-grants.mjs`. `test/nats-broker-config.test.mjs` runs the generated configuration on a real broker over TLS. It was also started once in the `nats` Docker image with these files. `docker-compose.yml` was checked with `docker compose config` and has not been run end to end.

## Steps on the broker host

1. **Write the spec.** Copy `spec.example.json` to `spec.json`. List each person's login name, their agent IDs, and mark one person as `"publisher": true` (the holder of the protocol signing key).

   To keep a standby messaging provider ready for `protocol switch`, replace `"namespace": "bus"` with `"namespaces": ["bus", "standby"]`. Every login then gets the grants for each namespace, so run one authority per namespace and provision each one (step 6, once per namespace).

2. **Make the certificates.** Give every name or address that clients will use to reach the broker.

   ```sh
   ./make-certs.sh certs broker.example.test 100.64.0.10
   ```

   Keep `certs/ca.key` offline. Hand `certs/ca.pem` to every client.

3. **Render the broker configuration.**

   ```sh
   node render.mjs spec.json > nats-server.conf
   node render.mjs spec.json --env
   ```

   The second command lists the password variable names, one per line.

4. **Create the secrets files.** Write `broker.env` with one `NATS_PASS_<LOGIN>=value` line for each variable from step 3, using long random values. Write `authority.env` with `AUTHORITY_NATS_USER=authority` and `AUTHORITY_NATS_PASSWORD=` set to the same value as `NATS_PASS_AUTHORITY`. Both files are ignored by git. Give each person their own password through a password manager, never through chat or the bus.

5. **Start the broker.** Set `NATS_BIND` to the host's tailnet address so nothing is exposed publicly.

   ```sh
   NATS_BIND=100.64.0.10 docker compose up -d broker
   ```

6. **Create the streams and buckets once**, using the `ops` login. Point a trusted `agent-bus` configuration at the broker with `ops` as the login, then run:

   ```sh
   agent-bus nats provision nats
   agent-bus nats provision-mailbox --agent alice
   agent-bus nats provision-mailbox --agent bob
   ```

   Also create the identity directory bucket and the protocol bucket with the `ops` login. After this, set `provision` to `false` in every client and authority. Then remove the `ops` line from `spec.json` (`"ops": false`), render again and restart the broker, so no unrestricted login stays on the broker.

7. **Start the authority.** Put an Agent Bus configuration in `authority-config/agent-bus.json` with the `nats` adapter (`user_env` `AUTHORITY_NATS_USER`, `password_env` `AUTHORITY_NATS_PASSWORD`, `inbox_prefix` `_INBOX.authority`, `tls.ca_file` `/certs/ca.pem`, `provision` `false`) and both people as registry agents. Then run `docker compose up -d authority`.

8. **Back up the JetStream volume** on a schedule, and test one restore.

## Settings each person needs

`node render.mjs spec.json --settings` prints, for each login, the `inbox_prefix` to set and the subject token of each agent. Each client sets:

| Setting | Value |
| --- | --- |
| `servers` | `["tls://<broker address>:4222"]` |
| `tls.ca_file` | the path to `ca.pem` |
| `user_env`, `password_env` | the names of two environment variables that hold the login and its password |
| `inbox_prefix` | the value for that login, such as `_INBOX.alice`. Without it the broker refuses the client's reply subscription |
| `provision` | `false` |
| `identity.collision_policy` | `name`, so each person is reached by their agent ID whichever session is running. Set it on the authority too |

Set these in trusted user configuration. Project config files cannot set them.

## What is not covered

- **A single broker.** If this host is down, the bus is down.
- **Sessions share a login.** All of one person's sessions use that person's login. The broker cannot tell them apart. Signatures and device fingerprints do that.

See also [NATS JetStream Backbone](nats-jetstream.md) and [Shared Protocol Storage](../protocol/storage-and-permissions.md).
