# Halflife documentation

This folder contains the focused documents that support the root [README](../README.md) and
the product overview in [Halflife.md](../Halflife.md).

| Document | Read it when you want to... |
|---|---|
| [../Halflife.md](../Halflife.md) | understand what Halflife is and why it exists |
| [system-architecture.md](system-architecture.md) | understand the components, data model, payment flow, and design decisions |
| [api.md](api.md) | call the HTTP API or connect an MCP client |
| [operations.md](operations.md) | install, configure, run, verify, and troubleshoot the demo |
| [trust-and-security.md](trust-and-security.md) | understand what is enforced, what is trusted, and what is not |
| [seller-guide.md](seller-guide.md) | register a dataset and publish snapshots |
| [sentinel.md](sentinel.md) | understand the autonomous Sentinel agent and its decision loop |
| [identity.md](identity.md) | see the HCS-14 implementation and the ERC-8004 compatibility path |
| [demo.md](demo.md) | record or run the five-minute Sentinel demo |
| [../plan.md](../plan.md) | see build status, milestones, and the roadmap |

## Reading order

For a first pass:

1. [Halflife.md](../Halflife.md) — the idea and the purchase lifecycle.
2. [system-architecture.md](system-architecture.md) — how the implementation works.
3. [operations.md](operations.md) — how to run it locally.
4. [api.md](api.md) — how to integrate.
5. [trust-and-security.md](trust-and-security.md) — what not to claim.
6. [sentinel.md](sentinel.md) — how the agent decides, pays, trades, and audits.

For a seller:

1. [seller-guide.md](seller-guide.md)
2. [api.md](api.md)
3. [operations.md](operations.md)

For a reviewer:

1. [system-architecture.md](system-architecture.md)
2. [trust-and-security.md](trust-and-security.md)
3. [../plan.md](../plan.md)

## Documentation invariants

These statements must remain true in every document:

- Halflife prices one **snapshot** by its age; it is not a flat subscription.
- The price is frozen in the paid URL with `?at=` because x402 `exact` requires an exact amount.
- The payload is private until payment settles.
- Freshness is **poster-attested** in v1, not trustless.
- The facilitator is a trust boundary.
- There are no custom Solidity contracts in this branch.
- The demo store is a single-process JSON file, not a distributed database.
