import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';

import { canonicalBytes, sha256Base64, sha256Hex, verifyDomain } from '../lib/crypto.mjs';
import { decodeGrant, decodeRequest, encodeBlob } from '../lib/enroll-blob.mjs';
import { fingerprintHash, fingerprintWords, open as openEnroll, verifyGrant } from '../lib/enroll-crypto.mjs';
import { FIELDS, parseText, toText, validateRefs } from '../lib/envelope.mjs';
import { formatIdentityList } from '../lib/identity-command.mjs';
import { normalizeMetadata, parseMetadataList } from '../lib/identity.mjs';
import { PriorityInboxStrategy, ChronologicalInboxStrategy, waitMetadata } from '../lib/inbox-policy.mjs';
import { formatLine, machineFields, parseLine } from '../lib/machine-line.mjs';
import { agentToken, subjects, tokenAgent } from '../lib/adapters/nats-subjects.mjs';
import { clientSettings, loginGrants, renderBrokerConfig } from '../lib/nats-broker-config.mjs';
import { parsePersonText } from '../lib/person.mjs';
import { builtinProtocol, enforceBundle, validateBundle } from '../lib/protocol-bundle.mjs';
import { canonical as protoCanonical, hash as protoHash } from '../lib/protocol-keys.mjs';
import { forgetSecrets, redactDeep, registerSecret, scan, scrubText } from '../lib/secrets.mjs';
import { canonicalJson, deepMerge, dropUnsafeKeys } from '../lib/util.mjs';

const VECTOR_DIR = path.join(import.meta.dirname, '..', 'testdata', 'golden-v1.4.0');
const readVec = (name) => JSON.parse(fs.readFileSync(path.join(VECTOR_DIR, name), 'utf8'));

describe('golden conformance vectors (v1.4.0)', () => {
  it('canonical JSON vectors match deterministic output and digests', () => {
    const vec = readVec('canonical.json');
    for (const c of vec.cases) {
      const got = canonicalJson(c.value, { strict: c.strict });
      assert.equal(got, c.canonical, c.name);
      assert.equal(sha256Hex(Buffer.from(got, 'utf8')), c.sha256_hex, c.name);
      assert.equal(sha256Base64(Buffer.from(got, 'utf8')), c.sha256_base64, c.name);
    }
    assert.throws(() => canonicalBytes(NaN, { strict: true }), /canonical/i);
    assert.throws(() => canonicalBytes(Infinity, { strict: true }), /canonical/i);
    assert.throws(() => canonicalBytes(undefined, { strict: true }), /canonical/i);
    assert.deepEqual(dropUnsafeKeys(JSON.parse(vec.drop_unsafe_keys.input_raw_json)), vec.drop_unsafe_keys.expected);
    assert.deepEqual(deepMerge(vec.deep_merge.base, vec.deep_merge.over), vec.deep_merge.expected);
  });

  it('crypto vectors verify all Ed25519 domains, X25519+HKDF+AES-GCM grants, and blobs', () => {
    const vec = readVec('crypto.json');
    const devPub = vec.ed25519_keys.device.spki_der_b64;
    const sesPub = vec.ed25519_keys.session.spki_der_b64;
    const appPubHex = vec.ed25519_keys.approver.public_hex;

    assert.equal(
      verifyDomain(vec.raw_domain_signature.domain, Buffer.from(vec.raw_domain_signature.payload_b64, 'base64'), vec.raw_domain_signature.sig_b64, sesPub),
      true,
    );
    assert.equal(verifyDomain('agent-bus-cert-v1', vec.identity_cert.cert, vec.identity_cert.endorsement, devPub), true);
    assert.equal(
      verifyDomain(
        'agent-bus-dir-row-v1',
        { cert: vec.directory_row.row.cert, endorsement: vec.directory_row.row.endorsement, data: vec.directory_row.row.data },
        vec.directory_row.row.sig,
        sesPub,
      ),
      true,
    );

    for (const env of [vec.envelopes.minimal, vec.envelopes.stamped]) {
      const tuple = [
        ...FIELDS.filter((k) => k !== 'via').map((k) => env[k]),
        env.v ?? null,
        env.protocol ?? null,
        env.protocol_fields ?? null,
      ];
      const ok = crypto.verify(
        null,
        Buffer.from(canonicalJson(['agent-bus-envelope-v1', ...tuple])),
        crypto.createPublicKey({ key: Buffer.from(sesPub, 'base64'), format: 'der', type: 'spki' }),
        Buffer.from(env.session_auth.sig, 'base64'),
      );
      assert.equal(ok, true);
    }

    assert.equal(
      crypto.verify(
        null,
        Buffer.from(
          canonicalJson([
            'agent-bus-session-op-v1',
            vec.session_op.actor,
            vec.session_op.endpoint,
            vec.session_op.action,
            vec.session_op.data,
            vec.session_op.proof.id,
            vec.session_op.proof.lease,
            vec.session_op.proof.at,
          ]),
        ),
        crypto.createPublicKey({ key: Buffer.from(sesPub, 'base64'), format: 'der', type: 'spki' }),
        Buffer.from(vec.session_op.proof.sig, 'base64'),
      ),
      true,
    );

    assert.equal(
      verifyDomain('agent-bus-ack-claim-v1', undefined, 'bad', sesPub),
      false,
    );
    assert.equal(
      crypto.verify(
        null,
        Buffer.from(canonicalJson(['agent-bus-ack-claim-v1', vec.ack_claim.key, vec.ack_claim.value])),
        crypto.createPublicKey({ key: Buffer.from(sesPub, 'base64'), format: 'der', type: 'spki' }),
        Buffer.from(vec.ack_claim.proof.sig, 'base64'),
      ),
      true,
    );

    assert.equal(
      verifyDomain('agent-bus-protocol-receipt-v1', vec.protocol_receipt.data, vec.protocol_receipt.proof.sig, sesPub, { strictBase64: true }),
      true,
    );

    const g = vec.enroll_grant;
    const reqPem = Buffer.from(g.requester_pkcs8_der_b64, 'base64');
    const pemKey = crypto.createPrivateKey({ key: reqPem, format: 'der', type: 'pkcs8' }).export({ type: 'pkcs8', format: 'pem' });
    assert.equal(fingerprintHash(Buffer.from(g.requester_public_hex, 'hex')), g.fingerprint_hash);
    assert.equal(fingerprintWords(g.fingerprint_hash), g.fingerprint_words);
    assert.equal(verifyGrant({ publicHex: appPubHex, header: g.header, sealed: g.sealed, sig: g.sig }), true);
    const opened = openEnroll({ privatePem: pemKey, header: g.header, sealed: g.sealed });
    assert.equal(opened.toString('base64'), g.plain_b64);
    assert.deepEqual(decodeRequest(g.request_blob_line), g.request_parsed);
    assert.deepEqual(decodeGrant(g.noisy_grant_text), g.grant_payload);
    assert.ok(encodeBlob('grant', g.grant_payload).startsWith('agent-bus-enroll-grant/2 '));
    assert.match(vec.nkeys_curve.sender_public, /^X[A-Z2-7]{55}$/);
    assert.match(vec.nkeys_curve.recipient_public, /^X[A-Z2-7]{55}$/);
  });

  it('protocol chain, signatures, enforcement, and markdown codec vectors match', () => {
    const vec = readVec('protocol.json');
    const pubPem = vec.publisher_key.spki_pem;
    assert.equal(protoHash(protoCanonical(builtinProtocol)), vec.builtin.digest);
    assert.equal(protoHash(protoCanonical(['agent-bus-protocol-builtin-v1', vec.builtin.digest])), vec.builtin.revision);

    let prevRev = vec.builtin.revision;
    for (const item of vec.chain) {
      const { activation, signature } = item.raw;
      assert.equal(verifyDomain('agent-bus-protocol-activation-v1', activation, signature, pubPem, { strictBase64: true }), true);
      assert.equal(activation.previous, prevRev);
      assert.equal(protoHash(protoCanonical(item.raw)), item.verified_revision);
      assert.equal(protoHash(protoCanonical(validateBundle(activation.bundle))), item.digest);
      prevRev = item.verified_revision;
    }

    assert.equal(
      verifyDomain('agent-bus-protocol-abort-v1', vec.staged_abort.abort_row.abort, vec.staged_abort.abort_row.signature, pubPem, { strictBase64: true }),
      true,
    );
    enforceBundle(validateBundle(vec.enforcement.bundle), vec.enforcement.valid_envelope);
    assert.throws(() => enforceBundle(validateBundle(vec.enforcement.bundle), vec.enforcement.invalid_envelope), (err) => err.code === vec.enforcement.expected_error_code);
  });

  it('envelope text, machine line, NATS schemas/grants, secrets, inbox/meta, and MCP transcripts match', () => {
    const envVec = readVec('envelope-text.json');
    assert.equal(toText(envVec.envelope, { meta: true }), envVec.to_text.meta_true);
    assert.deepEqual(parseText(envVec.to_text.meta_true), envVec.parse_text.from_meta_true);
    assert.deepEqual(machineFields(envVec.machine_line.fields_input), envVec.machine_line.normalized_fields);
    assert.equal(formatLine('agent-alpha', 'VERIFY-REQUEST', envVec.machine_line.normalized_fields), envVec.machine_line.formatted_line);
    assert.deepEqual(parseLine(`${envVec.machine_line.formatted_line}. Additional prose after state.`), envVec.machine_line.parsed_with_trailing_prose);
    for (const p of envVec.person_text) {
      assert.deepEqual(parsePersonText(p.input, { isAgent: (id) => ['agent-alpha', 'agent-beta'].includes(id) }), p.parsed);
    }

    const natsVec = readVec('nats-schemas.json');
    for (const ns of natsVec.namespaces) assert.deepEqual(subjects(ns.namespace), ns.subjects);
    for (const t of natsVec.agent_tokens) {
      assert.equal(agentToken(t.agent), t.agent_hex);
      assert.equal(tokenAgent(t.agent_hex), t.roundtrip);
    }
    assert.deepEqual(loginGrants(natsVec.broker_spec.input), natsVec.broker_spec.login_grants);
    assert.deepEqual(clientSettings(natsVec.broker_spec.input), natsVec.broker_spec.client_settings);
    assert.equal(renderBrokerConfig(natsVec.broker_spec.input), natsVec.broker_spec.rendered_conf);

    const secVec = readVec('secrets.json');
    forgetSecrets();
    try {
      for (const c of secVec.rule_cases) {
        const text = c.wrapper_prefix + c.parts.join('') + c.wrapper_suffix;
        assert.deepEqual(scan(text), c.expected_hits, c.rule);
        assert.equal(scrubText(text), c.expected_scrubbed, c.rule);
      }
      registerSecret(secVec.registered_case.secret_parts.join(''));
      registerSecret(secVec.registered_case.pem_parts.join(''));
      assert.equal(scrubText(secVec.registered_case.probe_parts.join('')), secVec.registered_case.expected_scrubbed);
      const deepClean = redactDeep(JSON.parse(secVec.redact_deep.input_json_parts.join('')));
      assert.equal(canonicalJson(deepClean), Buffer.from(secVec.redact_deep.expected_b64, 'base64').toString('utf8'));
    } finally {
      forgetSecrets();
    }

    const irm = readVec('inbox-rooms-meta.json');
    const pri = new PriorityInboxStrategy();
    const chr = new ChronologicalInboxStrategy();
    assert.deepEqual(pri.order(irm.inbox.items).map((i) => i.envelope.id), irm.inbox.priority_order);
    assert.deepEqual(chr.order(irm.inbox.items).map((i) => i.envelope.id), irm.inbox.chronological_order);
    assert.deepEqual(pri.order(irm.inbox.items).map((i) => waitMetadata(i)), irm.inbox.wait_metadata);
    assert.deepEqual(validateRefs(irm.room_refs.valid_refs), irm.room_refs.valid_refs);
    assert.deepEqual(parseMetadataList(irm.advisory_meta.cli_list), irm.advisory_meta.parsed_meta);
    assert.deepEqual(normalizeMetadata({ tools: 'git,gh', role: 'architect' }), irm.advisory_meta.normalized_meta);
    assert.equal(formatIdentityList(irm.advisory_meta.sample_sessions), irm.advisory_meta.formatted_identity_list);

    const mcp = readVec('mcp-transcripts.json');
    assert.ok(mcp.tool_names.includes('send'));
    assert.ok(mcp.tool_names.includes('room_update'));
    assert.deepEqual(mcp.resource_uris, ['agent-bus://protocol/active', 'agent-bus://inbox/unread']);
    assert.equal(mcp.transcript.length, 23);
  });
});
