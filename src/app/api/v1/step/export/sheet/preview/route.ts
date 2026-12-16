import { NextRequest } from 'next/server';

import { stepFetch, readJsonResponse, stepBackendUnavailable } from '../../../_utils';
import { getSession, unauthorized } from '@/lib/session';

export async function POST(request: NextRequest) {
  const session = await getSession();
  if (!session) return unauthorized();

  const body = await request.json();
  try {
    const upstream = await stepFetch(session.user.id, `/export/sheet/preview`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
    return readJsonResponse(upstream, 'Sheet preview failed');
  } catch {
    return stepBackendUnavailable('STEP backend unavailable');
  }
}
