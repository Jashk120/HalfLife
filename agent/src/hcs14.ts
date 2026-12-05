import { createHash } from "node:crypto";

import { base58Encode } from "./base58.ts";

/**
 * HCS-14 Universal Agent ID (AID target).
 *
 * The AID hash is SHA-384 over canonical JSON containing exactly six fields:
 * registry, name, version, protocol, nativeId, skills. The UAID appends routing
 * parameters in the normative order: uid, registry, proto, nativeId, domain.
 *
 * Spec: hiero-ledger/hiero-consensus-specifications docs/standards/hcs-14
 */

export type AgentIdentityInput = {
  registry: string;
  name: string;
  version: string;
  protocol: string;
  nativeId: string;
  skills: number[];
};

export type UaidParams = {
  uid: string;
  registry?: string;
  proto?: string;
  nativeId?: string;
  domain?: string;
};

export type DerivedAid = {
  aid: string;
  uaid: string;
  canonical: string;
  hashBase58: string;
};

export function normalizeAgentInput(input: AgentIdentityInput): AgentIdentityInput {
  if (!input.registry?.trim()) throw new Error("HCS-14: registry is required");
  if (!input.name?.trim()) throw new Error("HCS-14: name is required");
  if (!input.version?.trim()) throw new Error("HCS-14: version is required");
  if (!input.protocol?.trim()) throw new Error("HCS-14: protocol is required");
  if (!input.nativeId?.trim()) throw new Error("HCS-14: nativeId is required");

  const skills = [...input.skills].sort((a, b) => a - b);
  for (const skill of skills) {
    if (!Number.isInteger(skill) || skill < 0) throw new Error(`HCS-14: invalid skill ${skill}`);
    if (skill >= 40 && skill < 100) throw new Error(`HCS-14: skill ${skill} is reserved`);
  }

  return {
    registry: input.registry.toLowerCase().trim(),
    name: input.name.trim(),
    version: input.version.trim(),
    protocol: input.protocol.toLowerCase().trim(),
    nativeId: input.nativeId.trim(),
    skills,
  };
}

/** Deterministic JSON with the six canonical fields in lexicographic key order. */
export function canonicalAgentJson(input: AgentIdentityInput): string {
  const normalized = normalizeAgentInput(input);
  // Insertion order is lexicographic on purpose: JS preserves it in JSON.stringify.
  const canonical = {
    name: normalized.name,
    nativeId: normalized.nativeId,
    protocol: normalized.protocol,
    registry: normalized.registry,
    skills: normalized.skills,
    version: normalized.version,
  };
  return JSON.stringify(canonical);
}

export function deriveAid(input: AgentIdentityInput): DerivedAid {
  const canonical = canonicalAgentJson(input);
  const hash = createHash("sha384").update(canonical, "utf8").digest();
  const hashBase58 = base58Encode(hash);
  return {
    aid: `uaid:aid:${hashBase58}`,
    uaid: `uaid:aid:${hashBase58}`,
    canonical,
    hashBase58,
  };
}

/** Append routing parameters to an AID in the order required by HCS-14. */
export function buildUaid(aid: string, params: UaidParams): string {
  if (!params.uid) throw new Error("HCS-14: uid is required (use \"0\" if not applicable)");
  const ordered: string[] = [`uid=${params.uid}`];
  if (params.registry) ordered.push(`registry=${params.registry}`);
  if (params.proto) ordered.push(`proto=${params.proto}`);
  if (params.nativeId) ordered.push(`nativeId=${params.nativeId}`);
  if (params.domain) ordered.push(`domain=${params.domain}`);
  return `${aid};${ordered.join(";")}`;
}

export function deriveUaid(input: AgentIdentityInput, params: UaidParams): DerivedAid {
  const derived = deriveAid(input);
  return { ...derived, uaid: buildUaid(derived.aid, params) };
}

/** Verify that the hash embedded in a UAID can be rebuilt from the claimed canonical data. */
export function verifyUaid(uaid: string, input: AgentIdentityInput): boolean {
  const match = uaid.match(/^uaid:aid:([1-9A-HJ-NP-Za-km-z]+)(?:;.*)?$/);
  if (!match) return false;
  return deriveAid(input).hashBase58 === match[1];
}

/** Read a named parameter out of a UAID. */
export function uaidParam(uaid: string, name: string): string | null {
  const parts = uaid.split(";").slice(1);
  for (const part of parts) {
    const [key, ...rest] = part.split("=");
    if (key === name) return rest.join("=");
  }
  return null;
}
