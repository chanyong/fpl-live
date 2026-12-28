type Row = { user_id: string; gw: number; saved_at: string; snapshot: Record<string, unknown> };
type Db = { rows(): Promise<Row[]>; update(row: Row, snapshot: unknown): Promise<void> };
export function client(options: { url: string; key: string; fetchImpl?: (url: string, init?: RequestInit) => Promise<Response> }): Db;
export function compare(before: Row[], after: Row[]): { backedUp: number; now: number; changed: number; missing: number; withMarket: number };
export function undo(db: Db, write: boolean): Promise<{ dryRun: boolean; targets: number; removed: number }>;
export function insideRepository(file: string): boolean;
