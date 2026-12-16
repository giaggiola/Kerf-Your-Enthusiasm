import { NextResponse } from 'next/server';

export const FASTAPI = process.env.FASTAPI_URL ?? 'http://localhost:8001';

export async function readJsonResponse(
  upstream: Response,
  fallbackDetail: string
): Promise<NextResponse> {
  const payload = await upstream.json().catch(() => ({ detail: fallbackDetail }));
  return NextResponse.json(payload, { status: upstream.status });
}

export function stepBackendUnavailable(message: string): NextResponse {
  return NextResponse.json({ detail: message }, { status: 502 });
}

// Only the server can supply the owner. Never forward an incoming owner header.
export function stepFetch(userId: string, path: string, init?: RequestInit) {
  const headers = new Headers(init?.headers);
  headers.set('X-Kerf-User', userId);
  return fetch(FASTAPI + path, { ...init, headers, cache: 'no-store' });
}
