import type { RelationshipTable } from '$lib/server/services/dynamoService';

export const RELATIONSHIP_KEY_ATTR: Record<RelationshipTable, string> = {
    bots: 'id',
    queues: 'event',
    systems: 'id',
};

export function encodeCursor(lastEvaluatedKey: Record<string, unknown>): string {
    return Buffer.from(JSON.stringify(lastEvaluatedKey), 'utf8').toString('base64url');
}

export function decodeCursor(table: RelationshipTable, cursor: string): Record<string, string> | null {
    let parsed: unknown;
    try {
        parsed = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8'));
    } catch {
        return null;
    }
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return null;
    const keys = Object.keys(parsed);
    const keyAttr = RELATIONSHIP_KEY_ATTR[table];
    if (keys.length !== 1 || keys[0] !== keyAttr) return null;
    const value = (parsed as Record<string, unknown>)[keyAttr];
    if (typeof value !== 'string') return null;
    return { [keyAttr]: value };
}
