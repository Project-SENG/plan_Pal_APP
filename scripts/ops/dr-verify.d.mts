export type VerifyCheck = { name: string; pass: boolean; detail: string };
export type Queryable = { query(text: string, values?: unknown[]): Promise<{ rows: Record<string, unknown>[] }> };
export function verifyRestore(client: Queryable, options?: { logDigests?: string[] | null; migrationFiles?: number | null; minProfiles?: number | null }): Promise<VerifyCheck[]>;
export function readLogDigests(file: string): string[];
export function countMigrationFiles(): number;
