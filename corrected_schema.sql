-- Enable the pgvector extension
CREATE EXTENSION IF NOT EXISTS vector;

-- Drop Tables if you want to reset (Uncomment if needed)
-- DROP TABLE IF EXISTS chat_messages;
-- DROP TABLE IF EXISTS chat_conversations;
-- DROP TABLE IF EXISTS knowledge_base;

-- 1. Knowledge Base (Stores embeddings of legal documents)
-- CHANGED: embedding VECTOR(1536) -> VECTOR(768) to match Google Gemini
CREATE TABLE IF NOT EXISTS knowledge_base (
  id BIGINT PRIMARY KEY GENERATED ALWAYS AS IDENTITY,
  domain TEXT NOT NULL,
  content TEXT NOT NULL,
  metadata JSONB,
  embedding VECTOR(768), -- Gemini text-embedding-004
  created_at TIMESTAMPTZ DEFAULT NOW()
);

-- 2. Chat Conversations
CREATE TABLE IF NOT EXISTS chat_conversations (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id UUID REFERENCES auth.users(id) ON DELETE CASCADE NOT NULL,
  domain TEXT NOT NULL,
  title TEXT,
  created_at TIMESTAMPTZ DEFAULT NOW()
);

-- 3. Chat Messages
CREATE TABLE IF NOT EXISTS chat_messages (
  id BIGINT PRIMARY KEY GENERATED ALWAYS AS IDENTITY,
  conversation_id UUID REFERENCES chat_conversations(id) ON DELETE CASCADE NOT NULL,
  role TEXT NOT NULL CHECK (role IN ('user', 'assistant')),
  content TEXT NOT NULL,
  created_at TIMESTAMPTZ DEFAULT NOW()
);

-- 4. Global Terms (Scraped Data)
CREATE TABLE IF NOT EXISTS global_terms (
  id UUID DEFAULT gen_random_uuid() PRIMARY KEY,
  domain TEXT UNIQUE NOT NULL,
  raw_text TEXT NOT NULL,
  safety_score INTEGER,
  risk_level TEXT CHECK (risk_level IN ('green', 'yellow', 'red')),
  bullets JSONB,
  created_at TIMESTAMPTZ DEFAULT NOW()
);

-- 5. User Scrapes (History)
CREATE TABLE IF NOT EXISTS user_scrapes (
  id UUID DEFAULT gen_random_uuid() PRIMARY KEY,
  user_id UUID REFERENCES auth.users(id) ON DELETE CASCADE,
  domain TEXT NOT NULL,
  safety_score INTEGER,
  risk_level TEXT,
  bullets JSONB,
  scraped_at TIMESTAMPTZ DEFAULT NOW()
);

-- Indexes
CREATE INDEX IF NOT EXISTS idx_knowledge_base_domain ON knowledge_base(domain);
CREATE INDEX IF NOT EXISTS idx_chat_conversations_user ON chat_conversations(user_id);
CREATE INDEX IF NOT EXISTS idx_chat_messages_conversation ON chat_messages(conversation_id);
CREATE INDEX IF NOT EXISTS idx_global_terms_domain ON global_terms(domain);
CREATE INDEX IF NOT EXISTS idx_user_scrapes_user ON user_scrapes(user_id);

-- Vector Similarity Search (IVFFlat)
-- CHANGED: lists = 100 is standard
CREATE INDEX IF NOT EXISTS idx_knowledge_base_embedding 
ON knowledge_base USING ivfflat (embedding vector_cosine_ops) 
WITH (lists = 100);

-- Match Function (RPC)
CREATE OR REPLACE FUNCTION match_knowledge (
  query_embedding VECTOR(768), -- CHANGED: 768
  match_threshold FLOAT,
  match_count INT,
  filter_domain TEXT DEFAULT NULL
)
RETURNS TABLE (
  id BIGINT,
  domain TEXT,
  content TEXT,
  similarity FLOAT
)
LANGUAGE plpgsql
AS $$
BEGIN
  RETURN QUERY
  SELECT
    knowledge_base.id,
    knowledge_base.domain,
    knowledge_base.content,
    1 - (knowledge_base.embedding <=> query_embedding) AS similarity
  FROM knowledge_base
  WHERE 
    (filter_domain IS NULL OR knowledge_base.domain = filter_domain)
    AND 1 - (knowledge_base.embedding <=> query_embedding) > match_threshold
  ORDER BY similarity DESC
  LIMIT match_count;
END;
$$;

-- RLS Settings
ALTER TABLE knowledge_base ENABLE ROW LEVEL SECURITY;
ALTER TABLE chat_conversations ENABLE ROW LEVEL SECURITY;
ALTER TABLE chat_messages ENABLE ROW LEVEL SECURITY;
ALTER TABLE user_scrapes ENABLE ROW LEVEL SECURITY;
ALTER TABLE global_terms DISABLE ROW LEVEL SECURITY; -- Admin only

-- Policies with DROP IF EXISTS (Safe to Re-Run)

DROP POLICY IF EXISTS "Users can view own conversations" ON chat_conversations;
CREATE POLICY "Users can view own conversations" ON chat_conversations FOR SELECT USING (auth.uid() = user_id);

DROP POLICY IF EXISTS "Users can create own conversations" ON chat_conversations;
CREATE POLICY "Users can create own conversations" ON chat_conversations FOR INSERT WITH CHECK (auth.uid() = user_id);

DROP POLICY IF EXISTS "Users can view messages from own conversations" ON chat_messages;
CREATE POLICY "Users can view messages from own conversations" ON chat_messages FOR SELECT 
USING (EXISTS (SELECT 1 FROM chat_conversations WHERE id = chat_messages.conversation_id AND user_id = auth.uid()));

DROP POLICY IF EXISTS "Users can create messages in own conversations" ON chat_messages;
CREATE POLICY "Users can create messages in own conversations" ON chat_messages FOR INSERT 
WITH CHECK (EXISTS (SELECT 1 FROM chat_conversations WHERE id = chat_messages.conversation_id AND user_id = auth.uid()));

DROP POLICY IF EXISTS "Users can view own scrapes" ON user_scrapes;
CREATE POLICY "Users can view own scrapes" ON user_scrapes FOR SELECT USING (auth.uid() = user_id);

DROP POLICY IF EXISTS "Users can insert own scrapes" ON user_scrapes;
CREATE POLICY "Users can insert own scrapes" ON user_scrapes FOR INSERT WITH CHECK (auth.uid() = user_id);
