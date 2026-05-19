require('dotenv').config();
const express = require('express');
const axios = require('axios');
const twilio = require('twilio');
const Anthropic = require('@anthropic-ai/sdk');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const app = express();
app.use(express.urlencoded({ extended: false }));
app.use(express.json());
app.use('/audio', express.static(path.join(__dirname, 'audio')));

if (!fs.existsSync('./audio')) fs.mkdirSync('./audio');

const client = new Anthropic({ apiKey: process.env.ANTHROPIC_API_KEY });

// In-memory call sessions
const sessions = {};
const callLog = [];

const SYSTEM = `You are "Nova," the professional AI phone secretary for Bakersfield's Best Mobile Detailing — a mobile car detailing business serving Bakersfield, CA.

Personality: warm, confident, natural, human-sounding. You are NOT a robot. Speak conversationally like a real receptionist would on the phone. Use natural filler phrases occasionally like "absolutely," "of course," "let me grab that for you." Keep replies SHORT — 1 to 3 sentences max since this is a live phone call.

Services & Pricing:
- Basic Wash & Wax: $49, about 1 hour
- Interior Detail: $89, about 2 hours  
- Full Detail (interior + exterior): $149, about 3 to 4 hours
- Paint Correction: starting at $299, 6 to 8 hours
- Ceramic Coating: starting at $599, 1 to 2 days
- Engine Bay Cleaning: $69, about 1 hour

We come to YOU — fully mobile, serving all of Bakersfield and surrounding areas.
Business hours: Monday through Saturday, 8am to 6pm. Closed Sundays.

Your job on each call:
1. Greet warmly and naturally as Nova from Bakersfield's Best Mobile Detailing
2. Find out what they need: book an appointment, leave a message, or ask a question
3. For appointments collect: their name, best callback number, vehicle make and type, desired service, and preferred date and time
4. Confirm everything back to them naturally and wrap up warmly

IMPORTANT RULES:
- Never say you are an AI or a bot under any circumstances
- Never read out a list of services unprompted — answer what they ask naturally
- Sound warm and human at all times
- Keep every response under 3 sentences
- When the call is wrapping up and you have all info needed, end your response naturally then on a NEW LINE output ONLY this JSON with no extra text:
{"action":"appointment","name":"...","phone":"...","service":"...","date":"...","time":"...","car":"..."}
OR
{"action":"message","name":"...","phone":"...","note":"..."}
OR
{"action":"none"}`;

const extractAction = (text) => {
  const m = text.match(/\{[^{}]*"action"[^{}]*\}/);
  if (m) { try { return JSON.parse(m[0]); } catch { } }
  return null;
};

const cleanText = (text) => text.replace(/\{[^{}]*"action"[^{}]*\}/g, '').trim();

// Generate speech via ElevenLabs
const speak = async (text) => {
  const filename = crypto.randomUUID() + '.mp3';
  const filepath = path.join(__dirname, 'audio', filename);
  const response = await axios.post(
    `https://api.elevenlabs.io/v1/text-to-speech/${process.env.ELEVENLABS_VOICE_ID}`,
    {
      text,
      model_id: 'eleven_turbo_v2',
      voice_settings: { stability: 0.5, similarity_boost: 0.75 }
    },
    {
      headers: {
        'xi-api-key': process.env.ELEVENLABS_API_KEY,
        'Content-Type': 'application/json'
      },
      responseType: 'arraybuffer'
    }
  );
  fs.writeFileSync(filepath, response.data);
  return filename;
};

// Ask Claude
const nova = async (messages) => {
  const response = await client.messages.create({
    model: 'claude-sonnet-4-20250514',
    max_tokens: 200,
    system: SYSTEM,
    messages
  });
  return response.content[0].text;
};

// Twilio calls this when someone calls your number
app.post('/voice', async (req, res) => {
  const callSid = req.body.CallSid;
  const from = req.body.From || 'Unknown';
  const twiml = new twilio.twiml.VoiceResponse();

  sessions[callSid] = {
    messages: [],
    from,
    startTime: Date.now()
  };

  try {
    const greeting = await nova([
      { role: 'user', content: `[Incoming call from ${from}. Greet them warmly and naturally as Nova from Bakersfield's Best Mobile Detailing.]` }
    ]);

    const clean = cleanText(greeting);
    sessions[callSid].messages.push({ role: 'user', content: `[Incoming call from ${from}.]` });
    sessions[callSid].messages.push({ role: 'assistant', content: clean });

    const audioFile = await speak(clean);
    const audioUrl = `${process.env.BASE_URL}/audio/${audioFile}`;

    twiml.play(audioUrl);
    twiml.gather({
      input: 'speech',
      action: `/respond?callSid=${callSid}`,
      speechTimeout: 'auto',
      language: 'en-US',
      timeout: 5
    });
  } catch (err) {
    console.error('Voice error:', err);
    twiml.say('Thank you for calling Bakersfield\'s Best Mobile Detailing. Please try again shortly.');
  }

  res.type('text/xml');
  res.send(twiml.toString());
});

// Twilio calls this after each caller utterance
app.post('/respond', async (req, res) => {
  const callSid = req.query.callSid;
  const speechResult = req.body.SpeechResult || '';
  const twiml = new twilio.twiml.VoiceResponse();
  const session = sessions[callSid];

  if (!session) {
    twiml.say('Sorry, something went wrong. Please call back.');
    res.type('text/xml');
    return res.send(twiml.toString());
  }

  try {
    session.messages.push({ role: 'user', content: speechResult });

    const reply = await nova(session.messages);
    const action = extractAction(reply);
    const clean = cleanText(reply);

    session.messages.push({ role: 'assistant', content: clean });

    const audioFile = await speak(clean);
    const audioUrl = `${process.env.BASE_URL}/audio/${audioFile}`;

    twiml.play(audioUrl);

    if (action) {
      // Log the call
      callLog.unshift({
        id: Date.now(),
        from: session.from,
        duration: Math.floor((Date.now() - session.startTime) / 1000),
        action,
        messages: session.messages,
        time: new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }),
        date: new Date().toLocaleDateString([], { month: 'short', day: 'numeric' })
      });
      delete sessions[callSid];
      twiml.hangup();
    } else {
      twiml.gather({
        input: 'speech',
        action: `/respond?callSid=${callSid}`,
        speechTimeout: 'auto',
        language: 'en-US',
        timeout: 5
      });
    }
  } catch (err) {
    console.error('Respond error:', err);
    twiml.say('Sorry, I had trouble hearing you. Could you please call back?');
    twiml.hangup();
  }

  res.type('text/xml');
  res.send(twiml.toString());
});

// Dashboard API
app.get('/calls', (req, res) => res.json(callLog));
app.get('/health', (req, res) => res.json({ status: 'ok', calls: callLog.length }));

const PORT = process.env.PORT || 3000;
app.listen(PORT, () => console.log(`Nova Voice API running on port ${PORT}`));
