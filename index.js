require('dotenv').config();
const express = require('express');
const cors = require('cors');
const { createClient } = require('@supabase/supabase-js');

const app = express();

/* ===================== SUPABASE ===================== */

const supabaseUrl = process.env.SUPABASE_URL;
const supabaseService = createClient(
  supabaseUrl,
  process.env.SUPABASE_SERVICE_KEY
);
const supabaseAnon = createClient(
  supabaseUrl,
  process.env.SUPABASE_ANON_KEY
);

app.use(cors());
app.use(express.json({ limit: '10mb' }));

/* ===================== NEW CHAT ASSISTANT (RAG) ===================== */
const chatAssistant = require('./chatAssistant');
console.log('ChatAssistant loaded:', typeof chatAssistant);
app.use('/api/chat', chatAssistant);

app.post('/api/test', (req, res) => {
  res.json({ ok: true, message: 'API is working' });
});

/* ===================== AUTH (OPTIONAL) ===================== */

async function verifyUser(req, res, next) {
  const token = req.headers.authorization?.replace('Bearer ', '');
  if (!token) return res.status(401).json({ error: 'No token' });

  const { data, error } = await supabaseAnon.auth.getUser(token);
  if (error || !data?.user)
    return res.status(401).json({ error: 'Invalid token' });

  req.userId = data.user.id;
  next();
}

/* ===================== SCRAPE ===================== */

app.post('/scrape', verifyUser, async (req, res) => {
  try {
    const { domain, rawText } = req.body;

    console.log('METHOD:', req.method);
    console.log('USER ID:', req.userId); // Now we have real user ID!

    if (!domain || !rawText) {
      return res.status(400).json({ error: 'Missing domain or rawText' });
    }

    console.log(`[SCRAPE] scraping ${domain}`);
    console.log(`[SCRAPE] rawText length: ${rawText.length} chars`);

    const { data: existing } = await supabaseService
      .from('global_terms')
      .select('*')
      .eq('domain', domain)
      .single();

    let result;

    if (existing) {
      console.log(`[CACHE HIT] ${domain}`);
      result = {
        safety_score: existing.safety_score,
        risk_level: existing.risk_level,
        bullets: existing.bullets
      };
    } else {
      console.log(`[NEW DOMAIN] Analyzing ${domain}`);

      const aiResult = await analyzeWithAI(rawText);
      console.log('[AI RESULT]', aiResult);

      console.log('[DB] Inserting into global_terms...');
      const { data: insertedGlobal, error: globalError } = await supabaseService
        .from('global_terms')
        .insert({
          domain,
          raw_text: rawText,
          safety_score: aiResult.safety_score,
          risk_level: aiResult.risk_level,
          bullets: aiResult.bullets
        })
        .select();

      if (globalError) {
        console.error('[DB ERROR] Failed to insert global_terms:', globalError);
      } else {
        console.log('[DB SUCCESS] Inserted into global_terms:', insertedGlobal);
      }

      result = aiResult;
    }

    console.log('[DB] Inserting into user_scrapes...');
    const { data: insertedUser, error: userError } = await supabaseService
      .from('user_scrapes')
      .insert({
        user_id: req.userId,
        domain,
        safety_score: result.safety_score,
        risk_level: result.risk_level,
        bullets: result.bullets
      })
      .select();

    if (userError) {
      console.error('[DB ERROR] Failed to insert user_scrapes:', userError);
    } else {
      console.log('[DB SUCCESS] Inserted into user_scrapes:', insertedUser);
    }

    // --- CREATE CONVERSATION FOR CHAT ---
    const conversation_id = crypto.randomUUID();
    console.log('[CHAT] Creating conversation:', conversation_id);

    // We try to create a conversation. 
    const { error: convError } = await supabaseService
      .from('chat_conversations')
      .insert({
        id: conversation_id,
        user_id: req.userId,
        domain: domain,
        title: `Analysis of ${domain}`
      });

    if (convError) {
      console.error('[DB ERROR] Failed to create conversation:', convError);
      // We continue anyway, chat might fail later or auto-create
    }

    res.json({
      success: true,
      domain,
      conversation_id, // Return this for the frontend
      ...result
    });
  } catch (error) {
    console.error('[SCRAPE ERROR]', error);
    res.status(500).json({ error: error.message });
  }
});

/* ===================== CHAT ===================== */

app.post('/chat', verifyUser, async (req, res) => {
  try {
    const { domain, question } = req.body;

    if (!domain || !question) {
      return res.status(400).json({ error: 'Missing domain or question' });
    }

    const { data: terms } = await supabaseService
      .from('global_terms')
      .select('raw_text')
      .eq('domain', domain)
      .single();

    if (!terms) {
      return res.status(404).json({ error: 'Domain not analyzed yet' });
    }

    const answer = await chatWithAI(
      terms.raw_text,
      domain,
      question
    );

    await supabaseService.from('chat_logs').insert({
      user_id: req.userId,
      domain,
      question,
      answer
    });

    res.json({ answer });
  } catch (error) {
    console.error('[CHAT ERROR]', error);
    res.status(500).json({ error: error.message });
  }
});

/* ===================== AI ANALYSIS (GROQ) ===================== */

async function analyzeWithAI(rawText) {
  const prompt = `You analyze website legal policies and terms of service.

Provide:
1. safety_score (0-100)
2. risk_level: green | yellow | red
3. 3-4 bullets explaining risky clauses simply

Return ONLY JSON:
{
  "safety_score": 80,
  "risk_level": "yellow",
  "bullets": ["Point 1", "Point 2", "Point 3"]
}

Legal Text:
${rawText.slice(0, 6000)}`;

  console.log('[AI] Calling Groq API...');

  const response = await fetch(
    'https://api.groq.com/openai/v1/chat/completions',
    {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${process.env.GROQ_API_KEY}`,
        'Content-Type': 'application/json'
      },
      body: JSON.stringify({
        model: 'llama-3.3-70b-versatile',
        messages: [{ role: 'user', content: prompt }],
        temperature: 0.2,
        max_tokens: 500
      })
    }
  );

  // Check HTTP status
  if (!response.ok) {
    const errorText = await response.text();
    console.error('[AI ERROR] HTTP Status:', response.status);
    console.error('[AI ERROR] Response:', errorText);
    throw new Error(`DeepSeek API error: ${response.status} - ${errorText}`);
  }

  const data = await response.json();
  console.log('[AI] Full Response:', JSON.stringify(data, null, 2));

  // Check for error in response
  if (data.error) {
    console.error('[AI ERROR] API returned error:', data.error);
    throw new Error(`DeepSeek error: ${data.error.message || JSON.stringify(data.error)}`);
  }

  // Check for choices
  if (!data.choices || !data.choices.length) {
    console.error('[AI ERROR] No choices in response:', data);
    throw new Error('DeepSeek returned no choices');
  }

  const content = data.choices[0].message.content;
  console.log('[AI] Content received:', content);

  const match = content.match(/\{[\s\S]*\}/);

  if (!match) {
    console.error('[AI ERROR] No JSON found in content:', content);
    throw new Error('Invalid JSON from AI');
  }

  const parsed = JSON.parse(match[0]);
  console.log('[AI] Parsed result:', parsed);

  return parsed;
}

/* ===================== CHAT AI (GROQ) ===================== */

async function chatWithAI(rawText, domain, question) {
  const prompt = `You are a legal expert.

Domain: ${domain}

Legal Text:
${rawText.slice(0, 6000)}

Question:
${question}`;

  console.log('[CHAT] Calling Groq API...');

  const response = await fetch(
    'https://api.groq.com/openai/v1/chat/completions',
    {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${process.env.GROQ_API_KEY}`,
        'Content-Type': 'application/json'
      },
      body: JSON.stringify({
        model: 'llama-3.1-70b-versatile',
        messages: [{ role: 'user', content: prompt }],
        temperature: 0.3,
        max_tokens: 600
      })
    }
  );

  if (!response.ok) {
    const errorText = await response.text();
    console.error('[CHAT ERROR] HTTP Status:', response.status);
    console.error('[CHAT ERROR] Response:', errorText);
    throw new Error(`DeepSeek API error: ${response.status}`);
  }

  const data = await response.json();
  console.log('[CHAT] Response:', JSON.stringify(data, null, 2));

  if (data.error) {
    throw new Error(`DeepSeek error: ${data.error.message || JSON.stringify(data.error)}`);
  }

  if (!data.choices || !data.choices.length) {
    console.error('[CHAT ERROR] No choices:', data);
    throw new Error('DeepSeek chat failed');
  }

  return data.choices[0].message.content;
}

/* ===================== SERVER ===================== */

const PORT = process.env.PORT || 3000;
app.listen(PORT, () => {
  console.log(`✅ SafeSign API running on port ${PORT}`);
});