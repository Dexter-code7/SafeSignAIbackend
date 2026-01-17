const express = require('express');
const { createClient } = require('@supabase/supabase-js');
const router = express.Router();

// ------------------------------------------------------------------
// CONFIGURATION & INITIALIZATION
// ------------------------------------------------------------------

// Initialize Supabase Client
// We re-initialize here to ensure this file is fully independent and portable.
// It uses the same environment variables as the main project.
const supabaseUrl = process.env.SUPABASE_URL;
const supabaseServiceKey = process.env.SUPABASE_SERVICE_KEY; // Using Service Key for backend logic
const supabaseAnonKey = process.env.SUPABASE_ANON_KEY; // Needed for auth verification

if (!supabaseUrl || !supabaseServiceKey || !supabaseAnonKey) {
    console.error('Missing Supabase environment variables in chatAssistant.js');
}

const supabase = createClient(supabaseUrl, supabaseServiceKey);
const supabaseAnon = createClient(supabaseUrl, supabaseAnonKey);

// SEPARATE KEYS FOR CHAT (GROQ) AND EMBEDDINGS (GEMINI - FREE)
const CHAT_GROQ_API_KEY = process.env.CHAT_GROQ_API_KEY; // For Text Generation
const GEMINI_API_KEY = process.env.GEMINI_API_KEY;       // For Embeddings (Free tier)

const GROQ_BASE_URL = 'https://api.groq.com/openai/v1';

// Google Gemini API for embeddings
// https://ai.google.dev/api/embeddings
const GEMINI_EMBEDDING_URL = 'https://generativelanguage.googleapis.com/v1beta/models/text-embedding-004:embedContent';

const CHAT_MODEL = 'llama-3.3-70b-versatile';

// ------------------------------------------------------------------
// MIDDLEWARE
// ------------------------------------------------------------------

// Re-implementing verifyUser to ensure isolation.
// This ensures that even if the router is mounted without middleware, it is secure.
async function verifyUser(req, res, next) {
    const token = req.headers.authorization?.replace('Bearer ', '');
    if (!token) return res.status(401).json({ error: 'No token provided' });

    const { data, error } = await supabaseAnon.auth.getUser(token);
    if (error || !data?.user) {
        return res.status(401).json({ error: 'Invalid token' });
    }

    req.userId = data.user.id;
    next();
}

// apply middleware to all routes in this router
router.use(verifyUser);

// ------------------------------------------------------------------
// HELPERS
// ------------------------------------------------------------------

async function getEmbedding(text) {
    if (!text) return null;

    try {
        const response = await fetch(`${GEMINI_EMBEDDING_URL}?key=${GEMINI_API_KEY}`, {
            method: 'POST',
            headers: {
                'Content-Type': 'application/json'
            },
            body: JSON.stringify({
                model: "models/text-embedding-004",
                content: {
                    parts: [{ text: text }]
                }
            })
        });

        if (!response.ok) {
            const err = await response.text();
            console.error('[GEMINI_EMBEDDING_ERROR]', err);
            throw new Error('Failed to generate embedding');
        }

        const data = await response.json();
        // Gemini returns { embedding: { values: [...] } }
        return data.embedding.values;
    } catch (error) {
        console.error('Embedding generation failed:', error);
        return null;
    }
}

async function chatWithAI(systemPrompt, userMessage, history) {
    try {
        // Construct messages
        const messages = [
            { role: 'system', content: systemPrompt },
            ...history,
            { role: 'user', content: userMessage }
        ];

        const response = await fetch(`${GROQ_BASE_URL}/chat/completions`, {
            method: 'POST',
            headers: {
                'Content-Type': 'application/json',
                'Authorization': `Bearer ${CHAT_GROQ_API_KEY}`
            },
            body: JSON.stringify({
                model: 'llama-3.1-8b-instant',
                messages: messages,
                temperature: 0.3
            })
        });

        if (!response.ok) {
            const err = await response.text();
            console.error('[AI_CHAT_ERROR]', err);
            throw new Error('Failed to get AI response');
        }

        const data = await response.json();
        return data.choices[0].message.content;
    } catch (error) {
        console.error('AI Chat failed:', error);
        throw error;
    }
}

// ------------------------------------------------------------------
// ROUTES
// ------------------------------------------------------------------

// Health check for debugging
router.get('/', (req, res) => {
    res.json({ status: 'ok', message: 'Chat Assistant API is running' });
});

router.post('/', async (req, res) => {

    try {
        const { conversation_id, message } = req.body;

        // Fail-safe validation
        if (!message) {
            return res.status(400).json({ error: 'Message is required' });
        }
        if (!conversation_id) {
            return res.status(400).json({ error: 'Conversation ID is required' });
        }

        // 1. Generate Embedding for user message to query Knowledge Base
        // We use Gemini (768 dimensions). Ensure DB 'knowledge_base.embedding' is vector(768).
        const embedding = await getEmbedding(message);

        let knowledgeContext = "";

        if (embedding) {
            // 2. Query Knowledge Base
            const { data: documents, error: matchError } = await supabase.rpc('match_knowledge', {
                query_embedding: embedding,
                match_threshold: 0.5,
                match_count: 3
            });

            if (!matchError && documents && documents.length > 0) {
                knowledgeContext += "RELEVANT LEGAL KNOWLEDGE:\n" + documents.map(doc => `- ${doc.content}`).join('\n') + "\n\n";
            }
        }

        // 3. Fetch Domain Context (Global Terms)
        // We need to know which domain we are talking about.
        const { data: convData, error: convError } = await supabase
            .from('chat_conversations')
            .select('domain')
            .eq('id', conversation_id)
            .single();

        let scrapedContext = "";

        if (convData && convData.domain) {
            // Fetch the raw text for this domain
            const { data: termsData } = await supabase
                .from('global_terms')
                .select('raw_text, risk_level, bullets')
                .eq('domain', convData.domain)
                .single();

            if (termsData) {
                scrapedContext = `
TARGET WEBSITE CONTEXT:
Domain: ${convData.domain}
Risk Level: ${termsData.risk_level}
Key Issues: ${JSON.stringify(termsData.bullets)}

LEGAL TEXT EXCERPT:
${termsData.raw_text ? termsData.raw_text.substring(0, 8000) : 'No text available.'}
`;
            }
        }

        // 4. Fetch Chat History (Last N messages)
        const { data: historyData, error: historyError } = await supabase
            .from('chat_messages')
            .select('role, content')
            .eq('conversation_id', conversation_id)
            .order('created_at', { ascending: false }) // Get latest first
            .limit(10); // Last 10 messages

        let history = [];
        if (!historyError && historyData) {
            history = historyData.reverse(); // Flip to chronological order
        }

        // 5. Construct System Prompt
        const systemPrompt = `You are a legal expert AI assistant for SafeSign.
Role: Help users understand the Terms of Service and Privacy Policy of the website they are viewing.

CONTEXT:
${scrapedContext}

${knowledgeContext}

INSTRUCTIONS:
- Answer the user's question based PRIMARILY on the "TARGET WEBSITE CONTEXT".
- If the question is about general legal concepts, use the "RELEVANT LEGAL KNOWLEDGE".
- If the answer is not in the context, say "I couldn't find specific information about that in the policy text."
- Be concise (max 3-4 sentences unless asked for detail).
- Use bullet points for lists.
`;

        // 6. Call AI
        const aiResponse = await chatWithAI(systemPrompt, message, history);

        // 7. Save messages to DB (User + Assistant)
        await supabase.from('chat_messages').insert({
            conversation_id,
            role: 'user',
            content: message
        });

        await supabase.from('chat_messages').insert({
            conversation_id,
            role: 'assistant',
            content: aiResponse
        });

        // 8. Return Response
        res.json({
            response: aiResponse,
            conversation_id: conversation_id
        });

    } catch (error) {
        console.error('[CHAT_ROUTER_ERROR]', error);
        res.status(500).json({ error: 'Internal Server Error' });
    }
});

module.exports = router;
