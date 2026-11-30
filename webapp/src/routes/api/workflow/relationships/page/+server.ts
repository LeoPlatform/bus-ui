import { json } from "@sveltejs/kit";
import type { RequestHandler } from "./$types";
import { scanPage } from "$lib/server/services/bus-data";
import { slimCheckpoints, type RelationshipTable } from "$lib/server/services/dynamoService";
import { decodeCursor, encodeCursor } from "$lib/server/relationship-cursor";
import { getSession } from "$lib/server/utils";
import type { BotSettings } from "$lib/types";

const TABLES: readonly RelationshipTable[] = ['bots', 'queues', 'systems'];
const MAX_TOTAL_SEGMENTS = 16;
const INTEGER = /^\d+$/;

function badRequest(error: string) {
  return json({ error }, { status: 400 });
}

export const GET: RequestHandler = async ({ locals, url }) => {
  const session = await getSession(locals);
  if (session instanceof Response) {
    return session;
  }

  const table = url.searchParams.get('table');
  if (!table || !TABLES.includes(table as RelationshipTable)) {
    return badRequest('invalid table');
  }
  const relTable = table as RelationshipTable;

  const segmentParam = url.searchParams.get('segment') ?? '';
  const totalParam = url.searchParams.get('totalSegments') ?? '';
  if (!INTEGER.test(segmentParam) || !INTEGER.test(totalParam)) {
    return badRequest('invalid segment');
  }
  const segment = Number(segmentParam);
  const totalSegments = Number(totalParam);
  if (totalSegments < 1 || totalSegments > MAX_TOTAL_SEGMENTS || segment >= totalSegments) {
    return badRequest('invalid segment');
  }

  const cursor = url.searchParams.get('cursor');
  let startKey: Record<string, string> | undefined;
  if (cursor) {
    const decoded = decodeCursor(relTable, cursor);
    if (!decoded) return badRequest('invalid cursor');
    startKey = decoded;
  }

  try {
    const page = await scanPage<Record<string, unknown>>(
      session.aws_credentials!, relTable, segment, totalSegments, startKey,
    );
    const items = relTable === 'bots'
      ? slimCheckpoints(page.items as unknown as BotSettings[])
      : page.items;
    const nextCursor = page.lastEvaluatedKey ? encodeCursor(page.lastEvaluatedKey) : null;
    console.log(`[relationships-page] table=${relTable} seg=${segment}/${totalSegments} items=${items.length} more=${nextCursor !== null}`);
    return json({ items, nextCursor });
  } catch (err) {
    console.error('[relationships-page] scan failed', err);
    return json({ error: 'scan failed' }, { status: 502 });
  }
};
