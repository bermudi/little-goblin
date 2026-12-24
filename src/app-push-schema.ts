import type { Database } from "bun:sqlite";

export function ensureAppPushSchema(db: Database): void {
	db.run(`
			CREATE TABLE IF NOT EXISTS app_push_subscriptions (
				endpoint_hash TEXT PRIMARY KEY,
				endpoint TEXT NOT NULL,
				p256dh TEXT NOT NULL,
				auth TEXT NOT NULL,
				expiration_time INTEGER,
				user_agent TEXT,
				created_at TEXT NOT NULL,
				updated_at TEXT NOT NULL
			)`);
	db.run(`
			CREATE TABLE IF NOT EXISTS app_push_deliveries (
				notification_key TEXT NOT NULL,
				endpoint_hash TEXT NOT NULL REFERENCES app_push_subscriptions(endpoint_hash) ON DELETE CASCADE,
				sent_at TEXT NOT NULL,
				PRIMARY KEY (notification_key, endpoint_hash)
			)`);
	db.run(`
			CREATE TABLE IF NOT EXISTS app_android_push_devices (
				installation_id TEXT PRIMARY KEY,
				token TEXT NOT NULL UNIQUE
			)`);
	db.run(`
			CREATE TABLE IF NOT EXISTS app_android_push_deliveries (
				notification_key TEXT NOT NULL,
				installation_id TEXT NOT NULL REFERENCES app_android_push_devices(installation_id) ON DELETE CASCADE,
				PRIMARY KEY (notification_key, installation_id)
			)`);
}
