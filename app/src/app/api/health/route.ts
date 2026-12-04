import { NextResponse } from "next/server";

import { readConfig } from "@halflife/core";
import { healthState } from "@halflife/core/server";

import { jsonError, noStore } from "@/lib/http";

export const dynamic = "force-dynamic";

export async function GET() {
  try {
    return noStore(NextResponse.json(await healthState(readConfig())));
  } catch (error) {
    return jsonError(error);
  }
}
