import { NextResponse } from 'next/server';

import { stepFetch, readJsonResponse, stepBackendUnavailable } from '../../_utils';
import { getSession, unauthorized } from '@/lib/session';

export async function GET(
  _request: Request,
  { params }: { params: Promise<{ sessionId: string }> }
) {
  const session = await getSession();
  if (!session) return unauthorized();

  const { sessionId } = await params;

  try {
    const upstream = await stepFetch(session.user.id, `/session/${sessionId}/file`);
    if (!upstream.ok) {
      return readJsonResponse(upstream, 'Failed to download STEP file');
    }

    return new NextResponse(upstream.body, {
      status: upstream.status,
      headers: {
        'Content-Type': upstream.headers.get('content-type') ?? 'application/octet-stream',
        'Content-Disposition': upstream.headers.get('content-disposition') ?? `attachment; filename="${sessionId}.step"`,
      },
    });
  } catch {
    return stepBackendUnavailable('STEP backend unavailable');
  }
}
