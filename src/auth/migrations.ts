// Migraciones versionadas y estáticas. Nunca se construyen con entrada del usuario.
export type Migration = { version: number; name: string; sql: string }

export const MIGRATIONS: Migration[] = [
  {
    version: 1,
    name: 'initial_auth_schema',
    sql: `
      CREATE TABLE users (
        id TEXT PRIMARY KEY,
        username TEXT NOT NULL UNIQUE,
        display_name TEXT NOT NULL,
        password_hash TEXT NOT NULL,
        role TEXT NOT NULL CHECK (role IN ('admin', 'user')),
        is_active INTEGER NOT NULL DEFAULT 1 CHECK (is_active IN (0, 1)),
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        last_login_at INTEGER
      );

      CREATE TABLE sessions (
        id TEXT PRIMARY KEY,
        user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        token_hash TEXT NOT NULL UNIQUE,
        created_at INTEGER NOT NULL,
        expires_at INTEGER NOT NULL,
        last_seen_at INTEGER
      );

      CREATE INDEX idx_sessions_user_id ON sessions(user_id);
      CREATE INDEX idx_sessions_expires_at ON sessions(expires_at);
    `,
  },
  {
    version: 2,
    name: 'persistent_conversations',
    sql: `
      CREATE TABLE chat_conversations (
        id TEXT PRIMARY KEY,
        owner_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        title TEXT NOT NULL,
        search_title TEXT NOT NULL,
        title_custom INTEGER NOT NULL DEFAULT 0 CHECK(title_custom IN (0, 1)),
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        archived INTEGER NOT NULL DEFAULT 0 CHECK(archived IN (0, 1)),
        origin_id TEXT REFERENCES chat_conversations(id) ON DELETE SET NULL,
        origin_position INTEGER,
        metadata TEXT NOT NULL DEFAULT '{}'
      );
      CREATE INDEX chat_owner_recent ON chat_conversations(owner_id, archived, updated_at DESC, id);

      CREATE TABLE chat_messages (
        id TEXT PRIMARY KEY,
        conversation_id TEXT NOT NULL REFERENCES chat_conversations(id) ON DELETE CASCADE,
        position INTEGER NOT NULL,
        role TEXT NOT NULL CHECK(role IN ('user', 'assistant')),
        created_at INTEGER NOT NULL,
        content TEXT NOT NULL,
        search_text TEXT NOT NULL DEFAULT '',
        model_context TEXT,
        state TEXT NOT NULL CHECK(state IN ('pending','generating','completed','cancelled','interrupted','error')),
        metadata TEXT NOT NULL DEFAULT '{}',
        UNIQUE(conversation_id, position, role)
      );

      CREATE TABLE chat_runs (
        id TEXT PRIMARY KEY,
        owner_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        request_id TEXT NOT NULL,
        message_id TEXT NOT NULL UNIQUE REFERENCES chat_messages(id) ON DELETE CASCADE,
        state TEXT NOT NULL CHECK(state IN ('pending','generating','completed','cancelled','interrupted','error')),
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        metadata TEXT NOT NULL DEFAULT '{}',
        UNIQUE(owner_id, request_id)
      );
      CREATE UNIQUE INDEX chat_one_generation ON chat_runs((1)) WHERE state IN ('pending','generating');
    `,
  },
  {
    version: 3,
    name: 'inference_providers_and_models',
    sql: `
      CREATE TABLE inference_providers (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        kind TEXT NOT NULL CHECK(kind IN ('llamacpp', 'openai-compatible', 'ollama')),
        base_url TEXT NOT NULL,
        enabled INTEGER NOT NULL DEFAULT 0 CHECK(enabled IN (0, 1)),
        external_authorized INTEGER NOT NULL DEFAULT 0 CHECK(external_authorized IN (0, 1)),
        api_key_env TEXT,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        metadata TEXT NOT NULL DEFAULT '{}'
      );

      CREATE TABLE inference_models (
        provider_id TEXT NOT NULL REFERENCES inference_providers(id) ON DELETE CASCADE,
        model_id TEXT NOT NULL,
        display_name TEXT NOT NULL,
        enabled INTEGER NOT NULL DEFAULT 1 CHECK(enabled IN (0, 1)),
        source TEXT NOT NULL CHECK(source IN ('manual', 'discovered')),
        capabilities TEXT NOT NULL DEFAULT '{}',
        parameters TEXT NOT NULL DEFAULT '{}',
        discovered_at INTEGER,
        updated_at INTEGER NOT NULL,
        PRIMARY KEY (provider_id, model_id)
      );

      CREATE TABLE inference_preferences (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL
      );

      INSERT INTO inference_providers(id, name, kind, base_url, enabled, external_authorized, api_key_env, created_at, updated_at, metadata)
      VALUES ('local-llama', 'llama.cpp local', 'llamacpp', 'http://127.0.0.1:8080/v1', 1, 0, NULL, 0, 0, '{"seeded":true}');

      INSERT INTO inference_models(provider_id, model_id, display_name, enabled, source, capabilities, parameters, discovered_at, updated_at)
      VALUES ('local-llama', 'local-lfm', 'local-lfm', 1, 'manual',
        '{"status":"unknown","tools":"unknown","vision":"unknown","contextWindow":null}',
        '{"temperature":0.1,"maxTokens":512}', NULL, 0);

      INSERT INTO inference_preferences(key, value)
      VALUES ('default_model', '{"providerId":"local-llama","modelId":"local-lfm"}');

      ALTER TABLE chat_conversations ADD COLUMN model_selection TEXT;
    `,
  },
]

export const LATEST_SCHEMA_VERSION = Math.max(...MIGRATIONS.map((migration) => migration.version))
