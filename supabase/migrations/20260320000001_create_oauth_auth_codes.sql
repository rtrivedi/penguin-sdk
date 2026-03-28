-- OAuth 2.1 tables for MCP connector authentication

-- Temporary store for authorization codes (60s TTL)
CREATE TABLE oauth_auth_codes (
  id UUID DEFAULT gen_random_uuid() PRIMARY KEY,
  code TEXT NOT NULL UNIQUE,
  client_id TEXT NOT NULL,
  api_key TEXT NOT NULL,
  code_challenge TEXT,
  code_challenge_method TEXT DEFAULT 'S256',
  redirect_uri TEXT NOT NULL,
  expires_at TIMESTAMPTZ NOT NULL DEFAULT (now() + interval '60 seconds'),
  used BOOLEAN DEFAULT FALSE,
  created_at TIMESTAMPTZ DEFAULT now()
);

CREATE INDEX idx_oauth_codes_expires ON oauth_auth_codes(expires_at);

-- Registered OAuth clients (Dynamic Client Registration - RFC 7591)
CREATE TABLE oauth_clients (
  id UUID DEFAULT gen_random_uuid() PRIMARY KEY,
  client_id TEXT NOT NULL UNIQUE,
  client_name TEXT,
  redirect_uris TEXT[] NOT NULL,
  grant_types TEXT[] DEFAULT ARRAY['authorization_code'],
  response_types TEXT[] DEFAULT ARRAY['code'],
  token_endpoint_auth_method TEXT DEFAULT 'none',
  created_at TIMESTAMPTZ DEFAULT now()
);

CREATE INDEX idx_oauth_clients_client_id ON oauth_clients(client_id);
