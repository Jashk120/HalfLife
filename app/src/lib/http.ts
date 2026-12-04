import { NextResponse } from "next/server";

import { HalflifeError } from "@halflife/core/server";

export function jsonError(error: unknown): NextResponse {
  if (error instanceof HalflifeError) {
    return NextResponse.json(
      { ok: false, error: error.message, code: error.code, ...(error.details ? { details: error.details } : {}) },
      { status: error.status, headers: { "cache-control": "no-store" } },
    );
  }
  const message = error instanceof Error ? error.message : String(error);
  return NextResponse.json({ ok: false, error: message }, { status: 500, headers: { "cache-control": "no-store" } });
}

export function noStore(response: NextResponse): NextResponse {
  response.headers.set("cache-control", "no-store");
  return response;
}
