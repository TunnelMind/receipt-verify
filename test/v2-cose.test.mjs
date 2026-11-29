// Receipts log v2 statements (ADR-052 D1-D4, D7): the CBOR decoder, strict
// Ed25519, the ADR's own worked examples (vector.py), and verifyStatement
// end to end under a test profile with every tamper case the gate lists.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import {
  verifyStatement, parseStatement, readHeader, cborDecode, cborEncode, verifyEd25519Strict,
  PINNED_V2_LOGS, canonicalizeBytes,
} from '../dist/index.js';
import { checkStatement } from '../dist/statement.js';
import {
  build, makeStatement, signReceipt, signSth, testKey, MTH, PATH,
  RECEIPT_KEY, V2_LOG_KEY, ISS, CTY,
} from '../scripts/gen-v2-vectors.mjs';
import { createHash } from 'node:crypto';

const V = build();
const PROFILE = V['profile.json'];
const RECEIPT = V['receipt.json'];
const STATEMENT = Buffer.from(V['statement.json'].statement, 'base64');
const FEED = { feed_version: 1, updated_at: '2026-11-29T00:00:00Z', revoked_keys: [], revoked_receipts: [] };
const sha = (...p) => { const h = createHash('sha256'); for (const x of p) h.update(x); return h.digest(); };
const leafH = (d) => sha(Buffer.from([0]), d);
const hex0x = (b) => '0x' + Buffer.from(b).toString('hex');
const u8 = (b) => new Uint8Array(b);

/** A one-statement test v2 tree with `statement` at index 2 of 4, and its proof. */
function proofFor(statement, { log_id, key } = {}) {
  const D = [leafH(Buffer.from('a')), leafH(Buffer.from('b')), leafH(statement), leafH(Buffer.from('d'))];
  const sth = signSth({ tree_size: 4, root: MTH(D), timestamp: '2026-11-29T00:00:05.000Z', ...(log_id && { log_id }), ...(key && { key }) });
  return { proof: { leaf_index: 2, tree_size: 4, inclusion_path: PATH(2, D).map(hex0x), root_hash: sth.root_hash }, sth };
}
/** A fetcher that serves GET entries/{id} for the statements given. */
function entryFetcher(statements, calls = []) {
  return async (url) => {
    calls.push(url);
    for (const s of statements) {
      const id = sha(s).toString('hex');
      if (url === `${PROFILE.v2.entries_url}/${id}`) {
        const { proof, sth } = proofFor(s);
        return new Response(JSON.stringify({ ok: true, data: { entry_id: id, ...proof, sth } }), { status: 200 });
      }
    }
    return new Response('{"ok":false}', { status: 404 });
  };
}
const verifyT = (bytes, extra = {}) => verifyStatement(u8(bytes), { testProfile: PROFILE, revocations: FEED, fetcher: entryFetcher([STATEMENT]), ...extra });

// ── CBOR ─────────────────────────────────────────────────────────────────────

test('cbor: round trip and the deterministic refusals', () => {
  const v = new Map([[1, -19], [3, 'x'], [4, new Uint8Array([1, 2])], [15, new Map([[1, 'a'], [2, 'b']])]]);
  const b = cborEncode(v);
  assert.deepEqual(cborEncode(cborDecode(b).value), b);
  const refuse = (h, why) => { const r = cborDecode(Buffer.from(h, 'hex')); assert.equal(r.ok, false, h); assert.match(r.reason, why); };
  refuse('1817', /non-minimal/);            // 23 written with a 1-byte head
  refuse('5f4001ff', /indefinite/);         // indefinite byte string
  refuse('a201010101', /duplicate/);        // {1:1, 1:1}
  refuse('a202010101', /out of order/);     // {2:1, 1:1}
  refuse('0101', /trailing/);
  refuse('f93c00', /float/);                // half float 1.0
  refuse('f5', /simple/);                   // true
  refuse('5a7fffffff', /truncated/);        // a 2 GiB length claim
  refuse('9a7fffffff', /truncated/);        // a huge array claim
  refuse('81'.repeat(40) + '00', /too deep/);
});

// ── strict Ed25519 (D7) ──────────────────────────────────────────────────────

const L = (1n << 252n) + 27742317777372353535851937790883648493n;
const P = (1n << 255n) - 19n;
const le = (n) => { const b = new Uint8Array(32); for (let i = 0; i < 32; i++) { b[i] = Number(n & 0xffn); n >>= 8n; } return b; };
const leInt = (b) => { let n = 0n; for (let i = b.length - 1; i >= 0; i--) n = (n << 8n) | BigInt(b[i]); return n; };

test('strict Ed25519: S + L, non-canonical and small-order A and R are refused', async () => {
  const msg = new TextEncoder().encode('m');
  const sig = u8(RECEIPT_KEY.sign(Buffer.from(msg)));
  const pub = u8(RECEIPT_KEY.pub);
  assert.equal(await verifyEd25519Strict(pub, sig, msg), true);
  const sPlusL = Uint8Array.from(sig); sPlusL.set(le(leInt(sig.subarray(32)) + L), 32);
  assert.equal(await verifyEd25519Strict(pub, sPlusL, msg), false, 'S + L');
  const identity = le(1n);
  assert.equal(await verifyEd25519Strict(identity, sig, msg), false, 'small-order A');
  assert.equal(await verifyEd25519Strict(le(P), sig, msg), false, 'non-canonical A (y = p)');
  const rSmall = Uint8Array.from(sig); rSmall.set(identity, 0);
  assert.equal(await verifyEd25519Strict(pub, rSmall, msg), false, 'small-order R');
  const rBad = Uint8Array.from(sig); rBad.set(le(P + 1n), 0);
  assert.equal(await verifyEd25519Strict(pub, rBad, msg), false, 'non-canonical R');
});

// ── the ADR's worked examples (vector.py) ────────────────────────────────────

const VP = JSON.parse(readFileSync(new URL('./vectors/v2/adr052-vector-py.json', import.meta.url)));
test('vector.py: both dialects parse, carry D4 headers and give the ADR\'s leaves', async () => {
  const ADR = { wx: '0x225b95d9463506055f363bd5e2850ef6aeb76dcc6fd0f63ea3b170bbb77d78a8', lens: '0x4eb05c14d761b8b847be174767f635c72586ef4d2cc0c43f344a900fb99cd733' };
  for (const [name, d] of Object.entries(VP)) {
    const b = Buffer.from(d.statement_hex, 'hex');
    const p = parseStatement(u8(b));
    assert.equal(p.ok, true, name);
    const h = readHeader(p.st.header);
    assert.equal(h.ok, true);
    assert.deepEqual({ cty: h.h.cty, iss: h.h.iss, sub: h.h.sub, kid: h.h.kid }, { cty: d.cty, iss: d.iss, sub: d.sub, kid: d.kid });
    assert.equal(hex0x(leafH(b)), ADR[name]);
    assert.equal(d.leaf, ADR[name]);
    // The placeholder signature must fail under any real key bound to it.
    const pins = { ...PROFILE.v2, statement_keys: [{ key_id: d.kid, public_key: RECEIPT_KEY.b64, use: 'receipt', iss: d.iss, cty: d.cty }] };
    const c = await checkStatement({ bytes: u8(b), pins });
    assert.match(c.errors[0], /^signature_invalid/);
    // D3: the same content with a non-minimal payload length is refused.
    const alt = parseStatement(u8(Buffer.from(d.non_minimal_payload_length_hex, 'hex')));
    assert.equal(alt.ok, false);
    assert.match(alt.reason, /^malformed_cose/);
  }
});

// ── verifyStatement under the test profile ───────────────────────────────────

test('test profile: the post-freeze statement verifies and proves; valid stays false', async () => {
  const r = await verifyT(STATEMENT);
  assert.deepEqual(r.errors, []);
  assert.equal(r.valid, false);
  assert.equal(r.profile, 'test');
  assert.equal(r.profile_name, PROFILE.name);
  assert.equal(r.log.status, 'included');
  assert.equal(r.log.log_id, 'tunnelmind-receipts-log-test-v2');
  assert.equal(r.sub, 'lens:scry:example.test');
  assert.equal(r.receipt_id, RECEIPT.receipt_id);
  assert.match(r.warnings.join(), /TEST profile/);
});

test('detached statement: needs the receipt, and verifies with it', async () => {
  const p = parseStatement(u8(STATEMENT));
  const detached = cborEncode({ tag: 18, value: [p.st.protectedBytes, new Map(), null, p.st.signature] });
  const r1 = await verifyT(detached);
  assert.match(r1.errors[0], /^payload_detached/);
  const r2 = await verifyT(detached, { receipt: RECEIPT });
  assert.deepEqual(r2.errors, []);
  assert.equal(r2.log.status, 'included');
});

test('tamper: wrong key (same kid, another signer)', async () => {
  const s = makeStatement(RECEIPT, { sub: 'lens:scry:example.test', key: testKey('intruder') });
  const r = await verifyT(s);
  assert.match(r.errors[0], /^signature_invalid/);
  assert.equal(r.valid, false);
});

test('tamper: a flipped bit in the payload', async () => {
  const s = Buffer.from(STATEMENT);
  const at = s.indexOf(Buffer.from('"checked":3')) + 10;
  s[at] ^= 0x01; // '3' -> '2'
  const r = await verifyT(s);
  assert.match(r.errors[0], /^signature_invalid/);
});

test('tamper: a flipped bit in the proof and in the head signature', async () => {
  const { proof, sth } = proofFor(STATEMENT);
  const path = [...proof.inclusion_path];
  path[0] = path[0].slice(0, -1) + (path[0].endsWith('0') ? '1' : '0');
  const r1 = await verifyT(STATEMENT, { testProfile: undefined, log: undefined });
  assert.match(r1.errors[0], /^log_not_pinned/, 'without the profile, production is not pinned');
  // inclusion cannot be passed with a profile, so check the v2 math directly.
  const { verifyV2Inclusion } = await import('../dist/index.js');
  const leaf = u8(leafH(STATEMENT));
  assert.equal((await verifyV2Inclusion(leaf, proof, sth, PROFILE.v2)).status, 'included');
  const bad = await verifyV2Inclusion(leaf, { ...proof, inclusion_path: path }, sth, PROFILE.v2);
  assert.match(bad.errors[0], /^inclusion_invalid/);
  const v = Buffer.from(sth.signature.value, 'base64'); v[5] ^= 0x10;
  const badSig = await verifyV2Inclusion(leaf, proof, { ...sth, signature: { ...sth.signature, value: v.toString('base64') } }, PROFILE.v2);
  assert.match(badSig.errors[0], /^sth_signature_invalid/);
  // The size and index come from the signed head, never from the proof.
  const edited = await verifyV2Inclusion(leaf, { ...proof, tree_size: 5 }, sth, PROFILE.v2);
  assert.match(edited.errors[0], /^proof_head_mismatch/);
  const otherIdx = await verifyV2Inclusion(leaf, { ...proof, leaf_index: 3 }, sth, PROFILE.v2);
  assert.equal(otherIdx.status, 'failed');
});

test('tamper: wrong log_id (a head of another log)', async () => {
  const { verifyV2Inclusion } = await import('../dist/index.js');
  const { proof, sth } = proofFor(STATEMENT, { log_id: 'tunnelmind-receipts-log-test-v3' });
  const r = await verifyV2Inclusion(u8(leafH(STATEMENT)), proof, sth, PROFILE.v2);
  assert.match(r.errors[0], /^log_id_mismatch/);
  // The fetched path too: a log serving another log's head is refused.
  const fetcher = async () => new Response(JSON.stringify({ ok: true, data: { ...proof, sth } }), { status: 200 });
  const r2 = await verifyT(STATEMENT, { fetcher });
  assert.match(r2.errors.join('\n'), /log_id_mismatch/);
  assert.equal(r2.log.status, 'failed');
});

test('tamper: an unknown header label (crit) is refused even when signed', async () => {
  const s = makeStatement(RECEIPT, { sub: 'lens:scry:example.test', extraHeader: [[2, [1]]] });
  const r = await verifyT(s);
  assert.match(r.errors[0], /^header_not_allowed: label 2 \(crit\)/);
  const s2 = makeStatement(RECEIPT, { sub: 'lens:scry:example.test', extraHeader: [[999, 'x']] });
  assert.match((await verifyT(s2)).errors[0], /^header_not_allowed/);
});

test('header and key binding: alg, iss, cty, kid, sub', async () => {
  const alg = Buffer.from(STATEMENT); // alg -19 is 0x32 right after the protected map's 0x01 key
  const at = alg.indexOf(Buffer.from([0xa4, 0x01, 0x32]));
  alg[at + 2] = 0x27; // -8 (EdDSA, deprecated)
  assert.match((await verifyT(alg)).errors[0], /^alg_mismatch/);
  assert.match((await verifyT(makeStatement(RECEIPT, { sub: 'lens:scry:example.test', iss: 'https://tunnelmind.ai' }))).errors[0], /^iss_mismatch/);
  assert.match((await verifyT(makeStatement(RECEIPT, { sub: 'lens:scry:example.test', cty: 'application/vnd.tunnelmind.wx-receipt+json' }))).errors[0], /^cty_mismatch/);
  assert.match((await verifyT(makeStatement(RECEIPT, { sub: 'lens:scry:example.test', kid: 'tm-log-2026-11' }))).errors[0], /^key_not_receipt/);
  assert.match((await verifyT(makeStatement(RECEIPT, { sub: 'lens:scry:example.test', kid: 'nobody' }))).errors[0], /^unknown_kid/);
  assert.match((await verifyT(makeStatement(RECEIPT, { sub: 'lens:scry:other.test' }))).errors[0], /^sub_mismatch/);
});

test('payload must be JCS and the inner receipt must verify', async () => {
  // Valid COSE signature over a payload that is not JCS (a space added).
  const payload = Buffer.from(canonicalizeBytes(RECEIPT).toString().replace('{', '{ '));
  const h = new Map([[1, -19], [3, CTY], [4, u8(Buffer.from('test-receipt-2026-11'))], [15, new Map([[1, ISS], [2, 'lens:scry:example.test']])]]);
  const prot = cborEncode(h);
  const sig = RECEIPT_KEY.sign(Buffer.from(cborEncode(['Signature1', prot, new Uint8Array(0), u8(payload)])));
  const s = cborEncode({ tag: 18, value: [prot, new Map(), u8(payload), u8(sig)] });
  assert.match((await verifyT(s)).errors[0], /^payload_not_jcs/);
  // A correctly signed statement over a receipt whose own signature is bad.
  const broken = { ...RECEIPT, signature: { ...RECEIPT.signature, value: Buffer.alloc(64, 7).toString('base64') } };
  const r = await verifyT(makeStatement(broken, { sub: 'lens:scry:example.test' }));
  assert.match(r.errors[0], /^inner_receipt_invalid/);
  // ... and one signed with another embedded key than the pinned one.
  const k2 = testKey('second');
  const other = signReceipt({ ...RECEIPT, signature: { ...RECEIPT.signature, public_key: k2.b64 } }, k2);
  assert.match((await verifyT(makeStatement(other, { sub: 'lens:scry:example.test' }))).errors[0], /^inner_key_mismatch/);
});

test('encoding: unprotected header, payload length and tag must be exact', async () => {
  const p = parseStatement(u8(STATEMENT)).st;
  const withUnprot = cborEncode({ tag: 18, value: [p.protectedBytes, new Map([[394, 'x']]), p.payload, p.signature] });
  assert.match((await verifyT(withUnprot)).errors[0], /^malformed_cose: unprotected/);
  const notTagged = cborEncode([p.protectedBytes, new Map(), p.payload, p.signature]);
  assert.match((await verifyT(notTagged)).errors[0], /^malformed_cose/);
  const tag98 = cborEncode({ tag: 98, value: [p.protectedBytes, new Map(), p.payload, p.signature] });
  assert.match((await verifyT(tag98)).errors[0], /^malformed_cose/);
  // Non-minimal protected-header length head: same Sig_structure, other bytes.
  const b = Buffer.from(STATEMENT);
  const alt = Buffer.concat([b.subarray(0, 2), Buffer.from([0x59, 0x00, b[3]]), b.subarray(4)]);
  assert.match((await verifyT(alt)).errors[0], /^malformed_cose/);
});

test('inclusion is required by default: absent, pending, or opted out', async () => {
  const k = await verifyT(STATEMENT, { fetcher: async () => new Response('', { status: 404 }) });
  assert.equal(k.log.status, 'absent');
  assert.match(k.errors[0], /absent/);
  const p = await verifyT(STATEMENT, { fetcher: async () => new Response(null, { status: 204 }) });
  assert.equal(p.log.status, 'pending');
  const off = await verifyStatement(u8(STATEMENT), { log: 'staging', requireInclusion: false, revocations: FEED });
  assert.match(off.errors[0], /^unknown_kid/, 'a test key is not a staging key');
});

test('staging and production pins: separate, and production refuses', async () => {
  const prod = await verifyStatement(u8(STATEMENT), { revocations: FEED, fetcher: () => { throw new Error('must not fetch'); } });
  assert.match(prod.errors[0], /^log_not_pinned: tunnelmind-receipts-log-v2/);
  assert.equal(prod.errors.length, 1);
  assert.equal(prod.profile, 'production');
  assert.equal(PINNED_V2_LOGS.production.log_keys.length, 0);
  assert.ok(Object.isFrozen(PINNED_V2_LOGS.staging.log_keys));
  const stg = await verifyStatement(u8(STATEMENT), { log: 'staging', revocations: FEED });
  assert.equal(stg.profile, 'staging');
  assert.match(stg.errors[0], /^unknown_kid: test-receipt-2026-11 is not a pinned statement key of tunnelmind-log-v2-staging/);
});

test('test profile: exclusive, never mixed with production or staging pins', async () => {
  assert.match((await verifyT(STATEMENT, { log: 'staging' })).errors[0], /^test_profile_exclusive/);
  assert.match((await verifyT(STATEMENT, { inclusion: proofFor(STATEMENT) })).errors[0], /^test_profile_exclusive/);
  assert.match((await verifyT(STATEMENT, { requireInclusion: false })).errors[0], /^test_profile_exclusive/);
  const mixed = { ...PROFILE, v2: { ...PROFILE.v2, log_keys: [{ key_id: 'tm-log-2026-11', public_key: PINNED_V2_LOGS.staging.log_keys[0].public_key }] } };
  assert.match((await verifyT(STATEMENT, { testProfile: mixed })).errors[0], /^test_profile_mixed/);
  const prodId = { ...PROFILE, v2: { ...PROFILE.v2, log_id: 'tunnelmind-receipts-log-v2' } };
  assert.match((await verifyT(STATEMENT, { testProfile: prodId })).errors[0], /^test_profile_invalid/);
  const shared = { ...PROFILE, v2: { ...PROFILE.v2, log_keys: [{ key_id: 'tm-log-2026-11', public_key: RECEIPT_KEY.b64 }] } };
  assert.match((await verifyT(STATEMENT, { testProfile: shared })).errors[0], /reuses a key/);
});

test('weather sub: a station stream, _global, and a bet read through its commit', async () => {
  const wxPins = { ...PROFILE, v2: { ...PROFILE.v2, statement_keys: [{ ...PROFILE.v2.statement_keys[0], iss: 'https://test.tunnelmind.invalid/agents/wx', cty: 'application/vnd.tunnelmind.wx-receipt+json' }] } };
  const wx = (payload) => signReceipt({ ...RECEIPT, receipt_id: `019a0000-0000-7000-8000-${String(payload.seq).padStart(12, '0')}`, source: { lens: 'tm-weather', endpoint: 'wx-run', node_id: 'wx-run' }, subject: undefined, payload, payload_hash: hex0x(sha(canonicalizeBytes(payload))) });
  const st = (r, sub) => u8(makeStatement(JSON.parse(JSON.stringify(r)), { sub, iss: 'https://test.tunnelmind.invalid/agents/wx', cty: 'application/vnd.tunnelmind.wx-receipt+json' }));
  const commit = wx({ type: 'wx.forecast.commit', seq: 1, prev: null, station: 'KHOU' });
  const bet = wx({ type: 'wx.bet.commit', seq: 2, prev: null, reveal_commit_ref: JSON.parse(JSON.stringify(commit)).payload_hash });
  const refill = wx({ type: 'wx.refill', seq: 3, prev: null });
  const c = await checkStatement({ bytes: st(commit, 'wx:stream:KHOU'), pins: wxPins.v2 });
  assert.deepEqual(c.errors, []);
  assert.deepEqual((await checkStatement({ bytes: st(refill, 'wx:stream:_global'), pins: wxPins.v2 })).errors, []);
  assert.match((await checkStatement({ bytes: st(refill, 'wx:stream:KHOU'), pins: wxPins.v2 })).errors[0], /^sub_mismatch/);
  assert.match((await checkStatement({ bytes: st(bet, 'wx:stream:KHOU'), pins: wxPins.v2 })).errors[0], /^sub_unchecked/);
  assert.deepEqual((await checkStatement({ bytes: st(bet, 'wx:stream:KHOU'), pins: wxPins.v2, subjectStatements: [st(commit, 'wx:stream:KHOU')] })).errors, []);
  assert.match((await checkStatement({ bytes: st(bet, 'wx:stream:KDEN'), pins: wxPins.v2, subjectStatements: [st(commit, 'wx:stream:KHOU')] })).errors[0], /^sub_mismatch/);
});

test('never throws on junk', async () => {
  for (const junk of [new Uint8Array(0), u8(Buffer.from('d284', 'hex')), u8(Buffer.alloc(300 * 1024, 0xd2)), null, 'x']) {
    const r = await verifyT(junk);
    assert.equal(r.valid, false);
    assert.ok(r.errors.length > 0);
  }
});
