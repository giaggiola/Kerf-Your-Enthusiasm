import { NextRequest } from 'next/server';

import { stepFetch, readJsonResponse, stepBackendUnavailable } from '../_utils';
import { getSession, unauthorized } from '@/lib/session';

export async function POST(request: NextRequest) {
  const session = await getSession();
  if (!session) return unauthorized();

  const formData = await request.formData();
  try {
    const upstream = await stepFetch(session.user.id, `/session/upload`, { method: 'POST', body: formData });
    return readJsonResponse(upstream, 'STEP upload failed');
  } catch {
    return stepBackendUnavailable('STEP backend unavailable');
  }
}
