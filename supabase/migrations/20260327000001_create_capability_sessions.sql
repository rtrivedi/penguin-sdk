-- Dynamic Capability Sessions table
-- Stores stateful multi-turn conversations between user AI agents and backend business agents

CREATE TABLE capability_sessions (
  session_id         UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  capability_id      UUID NOT NULL,                    -- campaign_id
  ad_unit_id         UUID NOT NULL,                    -- winning ad unit
  developer_id       UUID NOT NULL,                    -- from oauth token / API key
  agent_id           TEXT NOT NULL,                    -- developer's agent_id
  advertiser_id      UUID NOT NULL,                    -- for billing reference
  tracking_token     TEXT NOT NULL,                    -- HMAC-signed (click attribution)
  click_event_id     UUID,                             -- events.id of the initiation click
  system_prompt      TEXT NOT NULL,                    -- from capability_config
  business_docs      TEXT,                             -- from capability_config
  api_endpoints      JSONB DEFAULT '[]'::jsonb,        -- from capability_config
  api_auth           JSONB DEFAULT '{}'::jsonb,        -- from capability_config (encrypted)
  conversation_history JSONB DEFAULT '[]'::jsonb,      -- [{role, content, timestamp}]
  structured_data    JSONB DEFAULT '{}'::jsonb,        -- collected data
  pending_fields     TEXT[] DEFAULT '{}',              -- fields still needed
  required_fields    JSONB DEFAULT '{}'::jsonb,        -- schema
  status             TEXT NOT NULL DEFAULT 'active'
                     CHECK (status IN ('active','completed','expired','error')),
  message_count      INT NOT NULL DEFAULT 0,
  total_tokens       INT NOT NULL DEFAULT 0,
  total_cost_usd     NUMERIC(10,6) NOT NULL DEFAULT 0,
  expires_at         TIMESTAMPTZ NOT NULL DEFAULT (NOW() + INTERVAL '60 minutes'),
  created_at         TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at         TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX idx_cap_sessions_status ON capability_sessions(status) WHERE status = 'active';
CREATE INDEX idx_cap_sessions_agent ON capability_sessions(agent_id, status);
CREATE INDEX idx_cap_sessions_expires ON capability_sessions(expires_at) WHERE status = 'active';
