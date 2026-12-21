import type {
	SqliteDatabase,
	SqliteExecutor,
	SqliteValue,
} from "@earendil-works/pi-durable/storage/sqlite";
import type { RawAccess } from "rivetkit/db";

/** Runs `body` so RivetKit records no spans for its database calls. */
export type OutsideTrace = <T>(body: () => T) => T;

/**
 * Pi Durable's `SqliteDatabase` over the actor's SQLite database.
 *
 * The actor owns the database, so `close` does nothing. Pi Durable calls it from
 * `storage.close()`, and the actor closes the database itself when it stops.
 *
 * Pi's storage stays out of the trace: one prompt makes hundreds of queries,
 * which bury the app's own `c.db` spans.
 */
export function actorSqlite(
	db: RawAccess,
	outsideTrace: OutsideTrace = (body) => body(),
): SqliteDatabase {
	return {
		...actorSqliteExecutor(db, outsideTrace),
		// `changes()` reads the connection's last write, so no other work can run between the two statements.
		runCounted: (sql, ...params) =>
			outsideTrace(() =>
				db.transaction((tx) => runCounted(tx, sql, params), {
					name: "pi-durable-counted",
				}),
			),
		transaction: (callback) =>
			outsideTrace(() =>
				db.transaction(
					(tx) => callback(actorSqliteExecutor(tx, outsideTrace)),
					{ name: "pi-durable" },
				),
			),
		close: async () => {},
	};
}

/**
 * Pi Durable names the row type of each query it sends. SQLite returns plain
 * rows, so `get` and `all` take Pi's word for their shape.
 */
function actorSqliteExecutor(
	db: Pick<RawAccess, "execute">,
	outsideTrace: OutsideTrace,
): SqliteExecutor {
	const execute = (sql: string, ...params: SqliteValue[]) =>
		outsideTrace(() => db.execute(sql, ...params));
	return {
		runCounted: (sql, ...params) =>
			outsideTrace(() => runCounted(db, sql, params)),
		exec: async (sql) => {
			await execute(sql);
		},
		run: async (sql, ...params) => {
			await execute(sql, ...params);
		},
		get: async <T extends object>(sql: string, ...params: SqliteValue[]) =>
			((await execute(sql, ...params)) as T[]).at(0),
		all: async <T extends object>(sql: string, ...params: SqliteValue[]) =>
			(await execute(sql, ...params)) as T[],
	};
}

async function runCounted(
	tx: Pick<RawAccess, "execute">,
	sql: string,
	params: SqliteValue[],
): Promise<number> {
	await tx.execute(sql, ...params);
	const [row] = await tx.execute<{ changes: number }>(
		"SELECT changes() AS changes",
	);
	return Number(row?.changes ?? 0);
}
