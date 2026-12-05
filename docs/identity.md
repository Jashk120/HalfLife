# Agent identity: HCS-14 (implemented) and ERC-8004 (compatibility)

The hackathon asks for on-chain agent identity using **HCS-14 or ERC-8004**, and asks what the requirements and Hedera compatibility actually are. This document records the assessment and what the repository implements.

Short version:

- **HCS-14 is implemented end-to-end** for the AID (registry-generated) target: two deterministic UAIDs (trader + risk officer), an HCS-11 profile published to an identity topic, and an append-only audit topic.
- **ERC-8004 is compatible with Hedera's EVM**, but it requires a deployed registry. We did not deploy a private look-alike registry, because a self-deployed registry would not be the standard's registry. The profile advertises `erc-8004-compatible` and documents the exact registration path.

---

## 1. HCS-14 — Universal Agent ID

**Status:** Draft in the Hiero consensus specifications (`docs/standards/hcs-14`). Draft status matters: the wire format can still change.

### 1.1 Two targets

| Target | Shape | When |
|---|---|---|
| AID | `uaid:aid:<base58(sha384(canonical))>;params` | no existing W3C DID |
| UAID | `uaid:did:<did-method-specific-id>;params` | the agent already has a DID |

Sentinel has no sovereign DID, so it uses the **AID** target.

### 1.2 Normative requirements (AID)

1. Canonical data contains **exactly six fields**: `registry`, `name`, `version`, `protocol`, `nativeId`, `skills`.
2. Trim strings; lowercase `registry` and `protocol`; sort `skills` numerically; serialize keys lexicographically.
3. Hash the UTF-8 canonical JSON with **SHA-384**.
4. Encode the 48-byte digest with **Base58btc**.
5. Append routing parameters in this order: `uid`, `registry`, `proto`, `nativeId`, `domain`. `uid` is required (`0` if not applicable).
6. Skill ids `0–39` and `100+` are valid; `40–99` are reserved and must be rejected.
7. For Hedera, `nativeId` uses CAIP-10: `hedera:<network>:<account>`.

### 1.3 What Sentinel implements

`agent/src/hcs14.ts` implements the canonicalizer, SHA-384, Base58, UAID assembly, parameter reading and verification. `agent/src/identity.ts` creates the topics and publishes the profile.

Example canonical JSON for the spec's HCS-10 test vector:

```json
{"name":"Support Agent","nativeId":"hedera:testnet:0.0.123456","protocol":"hcs-10","registry":"hol","skills":[0,17],"version":"1.0.0"}
```

The trader's identity input:

```json
{
  "registry": "halflife",
  "name": "Halflife Sentinel Trader",
  "version": "1.0.0",
  "protocol": "hcs-10",
  "nativeId": "hedera:testnet:0.0.11165779",
  "skills": [7, 9, 10, 16, 17, 33, 37]
}
```

The published UAID looks like:

```text
uaid:aid:<base58>;uid=0.0.11740256@0.0.11165779;registry=halflife;proto=hcs-10;nativeId=hedera:testnet:0.0.11165779
```

`uid` is the HCS-10 operator id: `inboundTopicId@accountId`.

### 1.4 On-chain artifacts

| Artifact | Where | Purpose |
|---|---|---|
| Identity topic | HCS, memo `halflife-sentinel/identity/v1` | HCS-11 profile + UAIDs |
| Audit topic | HCS, memo `halflife-sentinel/audit/v1` | one decision message per cycle |
| Submit key | the agent's ECDSA key | the agent controls writes; readers are permissionless |
| HCS-11 profile | first message on the identity topic | `uaid`, account, EVM address, skills, capabilities |

The profile is intentionally small (HCS messages are chunked and capped). It includes:

```json
{
  "version": "1.0",
  "type": 1,
  "display_name": "Halflife Sentinel",
  "uaid": "uaid:aid:...",
  "account_id": "0.0.x",
  "evm_address": "0x...",
  "inboundTopicId": "0.0.x",
  "outboundTopicId": "0.0.y",
  "skills": [7, 9, 10, 16, 17, 33, 37],
  "purpose": "Autonomous prediction-market trader...",
  "capabilities": { "payments": ["x402:hedera-exact"], "identity": ["hcs-14", "hcs-11", "erc-8004-compatible"] },
  "agents": { "trader": "uaid:aid:...", "risk_officer": "uaid:aid:..." }
}
```

### 1.5 Verification

```bash
npm run agent -- verify
```

This:

1. Recomputes both AIDs from the stored canonical inputs and compares the Base58 hash.
2. Reads the audit topic from the mirror node.
3. Checks every message's `schema === "halflife.sentinel.audit/v1"`.
4. Prints the newest message.

Unit tests cover normalization, deterministic hashing, parameter order, hash verification and reserved-skill rejection.

### 1.6 HCS-14 limitations we do not hide

- **Draft standard.** The format may change.
- **No resolver profile.** We implement the core identifier + HCS-11 profile, not the DNS/DID resolution profiles.
- **Self-asserted metadata.** The submit key proves who wrote the profile; it does not prove the agent's claims about its owner or capabilities.
- **Account id is the native id.** We do not issue a `did:hedera`; the identity is an AID over a Hedera account, which is the intended path when no sovereign DID exists.

---

## 2. ERC-8004 — Trustless Agents

ERC-8004 defines three lightweight on-chain registries for agents:

| Registry | Job | Shape |
|---|---|---|
| Identity Registry | unique agent handle + registration file | ERC-721 (`agentId`), `register(agentURI)` |
| Reputation Registry | feedback / scores | client feedback entries |
| Validation Registry | independent validation of work | validator attestations |

The identity is an NFT whose `tokenURI`/registration file points at the agent card (name, description, endpoints, skills, owner). Reputation and validation are separate registries keyed by `agentId`.

### 2.1 Hedera compatibility

- **EVM:** Hedera Smart Contract Service runs the EVM (`chainId` 296 testnet, 295 mainnet), so the ERC-8004 contracts can be deployed and called like any Solidity contract. Sentinel's own market contract is proof of this path.
- **Native id:** HCS-14's interoperability section maps EVM agents to CAIP-10 `nativeId` = `eip155:<chainId>:<address>`. On Hedera that is `eip155:296:0x...` or `eip155:295:0x...`.
- **Identifiers:** an ERC-8004 agent can be wrapped by HCS-14. Use `uaid:did` if the registry issues a DID, or an AID with `nativeId=eip155:<chain>:<address>` and `registry=<registry namespace>`.
- **Ecosystem:** Hedera teams (for example the VeriFAI / Metamynd stack) describe ERC-8004 registration on testnet by default, and Hedera is listed among the chains with ERC-8004 identity registries. **There is no single canonical Hedera registry address that this repository verifies.** Addresses are deployment-specific and should be treated as untrusted input.

### 2.2 Requirements to register (the missing piece)

1. A deployed `IdentityRegistry` on Hedera testnet/mainnet, with a known address you trust.
2. An agent registration file (JSON) with at least: name, description, version, owner, endpoints, supported protocols, skills, and payment capabilities. The HCS-11 profile we publish is a suitable source document.
3. `register(string agentURI)` from the agent's owner account; the registry mints an `agentId` (ERC-721).
4. Optionally publish reputation/validation entries.
5. Link the `agentId` back into the HCS-11 profile (`erc8004.agentId`, `erc8004.registry`) and/or `alsoKnownAs`.

### 2.3 What this repo does and does not do

**Does:**

- Exposes the agent's Hedera account, EVM address, HCS-14 UAIDs and capabilities in the HCS-11 profile.
- Uses the CAIP-10 mapping that ERC-8004/HCS-14 interoperability expects.
- Documents the deployment-specific registry risk instead of shipping a fake registry.

**Does not:**

- Deploy a private contract called "ERC-8004" and claim it is the standard registry.
- Register against an unverified third-party address.

**To add it later:** deploy or select a registry, add `AGENT_ERC8004_REGISTRY` and `AGENT_ERC8004_AGENT_ID` to the profile, and call `register` with the HCS profile as the agent URI. The HCS-14 UAID does not need to change: `nativeId` can remain the Hedera account, and the ERC-8004 handle can be linked as an alias.
