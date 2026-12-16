import { NextRequest, NextResponse } from 'next/server';

import { stepFetch, stepBackendUnavailable } from '../../_utils';
import { getSession, unauthorized } from '@/lib/session';

export async function POST(request: NextRequest) {
  const session = await getSession();
  if (!session) return unauthorized();

  const body = await request.json();
  try {
    const upstream = await stepFetch(session.user.id, `/export/sheet`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
    if (!upstream.ok) {
      const err = await upstream.json().catch(() => ({ detail: 'Sheet export failed' }));
      return NextResponse.json(err, { status: upstream.status });
    }
    return new NextResponse(upstream.body, {
      headers: {
        'Content-Type': 'application/dxf',
        'Content-Disposition': upstream.headers.get('content-disposition') ?? 'attachment; filename="export.dxf"',
      },
    });
  } catch {
    return stepBackendUnavailable('STEP backend unavailable');
  }
}
