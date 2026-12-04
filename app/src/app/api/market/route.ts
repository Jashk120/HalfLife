import { NextResponse } from "next/server";

import { readConfig } from "@halflife/core";
import { marketState } from "@halflife/core/server";

import { jsonError, noStore } from "@/lib/http";

export const dynamic = "force-dynamic";

export async function GET() {
  try {
    const state = await marketState(readConfig());
    return noStore(NextResponse.json(state));
  } catch (error) {
    return jsonError(error);
  }
}
