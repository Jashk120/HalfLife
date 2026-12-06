import { existsSync } from "node:fs";
import { resolve } from "node:path";

import type { NextConfig } from "next";

// Next only loads .env* from the app directory. Halflife keeps one env file at
// the repo root so the app, MCP server, and scripts all read the same config.
for (const candidate of [".env.local", ".env"]) {
  const path = resolve(process.cwd(), "..", candidate);
  if (existsSync(path)) {
    try {
      process.loadEnvFile(path);
    } catch {
      // Config validation surfaces a useful error at request time.
    }
  }
}

const nextConfig: NextConfig = {
  devIndicators: false,
  experimental: {
    // Keep the security-upgrade reminder on; the upgrade itself is manual.
    agentUpgrade: "security",
  },
  transpilePackages: ["@halflife/core"],
  serverExternalPackages: ["viem", "@hiero-ledger/sdk", "@hiero-ledger/proto"],
  turbopack: {
    rules: {
      "*.css": {
        loaders: ["@tailwindcss/turbopack"],
        as: "*.css",
      },
    },
  },
};

export default nextConfig;
