export type TradeAction = "buy_yes" | "buy_no" | "hold";

export type DataPurchase = {
  datasetId: string;
  datasetSlug: string;
  snapshotId: string;
  ageSeconds: number;
  priceUsd: string;
  priceAtomic: string;
  asset: string;
  transactionId: string;
  hashscanUrl: string | null;
  payloadHash: string;
  observedAt: number;
};

export type Signals = {
  polymarket?: {
    question: string;
    outcomes: string[];
    outcomePrices: string[];
    yesPrice: number;
    volume24hr: number;
    endDate: string;
    conditionId: string;
  };
  ethUsd?: {
    price: number;
    updatedAt: number;
    roundId: string;
  };
  hbarUsd?: {
    price: number;
    updatedAt: number;
  };
  arbGas?: {
    l1UnitWei: string;
    l2TxWei: string;
  };
};

export type Perception = {
  purchases: DataPurchase[];
  signals: Signals;
  dataSpendUsd: number;
  missing: string[];
};

export type MarketView = {
  id: string;
  question: string;
  creator: string;
  createdAt: number;
  closeAt: number;
  resolved: boolean;
  yesWins: boolean;
  yesPoolHbar: number;
  noPoolHbar: number;
  impliedYesBps: number;
};

export type AnalystDecision = {
  action: TradeAction;
  confidence: number;
  estimatedProbability: number;
  stakeHbar: number;
  thesis: string;
  signals: string[];
  risks: string[];
  engine?: "llm" | "fallback";
  model?: string | null;
};

export type GuardCheck = {
  name: string;
  ok: boolean;
  detail: string;
};

export type GuardReport = {
  ok: boolean;
  checks: GuardCheck[];
  reasons: string[];
};

export type RiskVerdict = {
  approve: boolean;
  adjustedStakeHbar: number;
  concerns: string[];
  engine: "llm" | "deterministic";
  model?: string | null;
};

export type ExecutionResult = {
  ok: boolean;
  marketId: string;
  side: "yes" | "no";
  stakeHbar: number;
  /** Hedera transaction id (0.0.x@seconds.nanos). */
  transactionId: string;
  /** EVM transaction hash when the mirror node exposes it. */
  evmHash: string | null;
  consensusTimestamp: string | null;
  hashscanUrl: string;
  mirrorUrl: string;
};

export type AuditRef = {
  topicId: string;
  sequenceNumber: string;
  transactionId: string;
  hashscanUrl: string;
};

export type CycleRecord = {
  version: 1;
  cycleId: string;
  startedAt: string;
  finishedAt: string;
  network: string;
  accountId: string;
  evmAddress: string;
  agentUaid: string;
  riskUaid: string;
  question: string;
  marketId: string | null;
  market: MarketView | null;
  purchases: DataPurchase[];
  signals: Signals;
  decision: AnalystDecision;
  guardrails: GuardReport;
  risk: RiskVerdict;
  execution: ExecutionResult | null;
  audit: AuditRef | null;
  status: "executed" | "hold" | "blocked" | "failed";
  note?: string;
};

export type AgentIdentity = {
  version: 1;
  network: string;
  accountId: string;
  evmAddress: string;
  createdAt: string;
  identityTopicId: string;
  auditTopicId: string;
  trader: {
    aid: string;
    uaid: string;
    canonical: string;
    input: {
      registry: string;
      name: string;
      version: string;
      protocol: string;
      nativeId: string;
      skills: number[];
    };
  };
  riskOfficer: {
    aid: string;
    uaid: string;
    canonical: string;
    input: {
      registry: string;
      name: string;
      version: string;
      protocol: string;
      nativeId: string;
      skills: number[];
    };
  };
  profile: Record<string, unknown>;
  profilePublishedAt: string | null;
  profileSequenceNumber: string | null;
};

export type AgentState = {
  version: 1;
  cycles: number;
  lastCycleAt: string | null;
  daily: {
    date: string;
    spentHbar: string;
    dataSpendUsd: string;
  };
  contract: {
    address: string;
    txHash: string;
    deployedAt: string;
    chainId: number;
  } | null;
  markets: Array<{ id: string; question: string; side: "yes" | "no"; stakeHbar: string; transactionId: string; at: string }>;
  last: CycleRecord | null;
};

export type ContractDeployment = {
  address: string;
  contractId: string;
  txHash: string;
  deployedAt: string;
  chainId: number;
  network: string;
};
