import express from 'express'
import fetch from 'node-fetch'
import crypto from 'crypto'
import { readFileSync, writeFileSync, existsSync } from 'fs'

const PORT = 3080
const KEY_FILE = '/opt/redshirt-ai/.api-key'
const OPENROUTER_KEY = process.env.OPENROUTER_API_KEY || ''

let API_KEY
if (existsSync(KEY_FILE)) {
  API_KEY = readFileSync(KEY_FILE, 'utf8').trim()
} else {
  API_KEY = 'redshirt-' + crypto.randomBytes(20).toString('hex')
  writeFileSync(KEY_FILE, API_KEY)
}

console.log(`RedshirtAI service started on port ${PORT}`)

const app = express()
app.use(express.json({ limit: '50kb' }))

// ─── Auth ─────────────────────────────────────────────────────────────────────
function auth(req, res, next) {
  const key = req.headers['x-api-key'] || req.headers['authorization']?.replace('Bearer ', '')
  if (key !== API_KEY) return res.status(401).json({ error: 'unauthorized' })
  next()
}

// ─── Model routing (derived from benchmark: agent-tester results March 2026) ──
//
// | Agent     | Model             | Avg Score | Rationale                        |
// |-----------|-------------------|-----------|----------------------------------|
// | Melvin    | claude-haiku-4-5  | 8.2/10    | Fast, format-precise, $0.0024    |
// | WALL-E    | claude-opus-4.6   | 9.2/10    | Best signal compression          |
// | Mando     | gpt-5.3-chat      | 8.1/10    | Precision > creativity           |
// | Skippy    | gpt-5.3-chat      | 9.2/10    | Voice + specificity              |
// | Doc Brown | gpt-5.3-chat      | 8.5/10    | Structural discipline required   |
// | Synthesis | gpt-5.3-chat      | —         | Coordination quality             |
//
// Budget mode: pass ?budget=true to route Melvin/Skippy to gpt-5-nano ($0.0004)

const MODELS = {
  haiku:    'anthropic/claude-haiku-4-5',
  opus:     'anthropic/claude-opus-4.6',
  frontier: 'openai/gpt-5.3-chat',
  nano:     'openai/gpt-5-nano',
}

const ROUTING = {
  melvin:   { default: MODELS.haiku,    budget: MODELS.nano    },
  walle:    { default: MODELS.opus,     budget: MODELS.frontier },
  mando:    { default: MODELS.frontier, budget: MODELS.haiku    },
  skippy:   { default: MODELS.frontier, budget: MODELS.nano     },
  docbrown: { default: MODELS.frontier, budget: MODELS.haiku    },
  synthesis:{ default: MODELS.frontier, budget: MODELS.haiku    },
}

function getModel(agent, isBudget) {
  const route = ROUTING[agent]
  return isBudget ? route.budget : route.default
}

function isReasoningModel(model) {
  return model.includes('gpt-5-nano') || model.includes('o1') || model.includes('o3')
}

// ─── OpenRouter call ──────────────────────────────────────────────────────────
async function callAgent(systemPrompt, userInput, model) {
  const start = Date.now()
  const maxTokens = isReasoningModel(model) ? 8000 : 800
  try {
    const res = await fetch('https://openrouter.ai/api/v1/chat/completions', {
      method: 'POST',
      headers: {
        'Authorization': `Bearer ${OPENROUTER_KEY}`,
        'Content-Type': 'application/json',
        'HTTP-Referer': 'https://redshirt.metaspn.network',
        'X-Title': 'RedshirtAI Away Team'
      },
      body: JSON.stringify({
        model,
        messages: [
          { role: 'system', content: systemPrompt },
          { role: 'user', content: userInput }
        ],
        max_tokens: maxTokens,
        temperature: 0.7
      })
    })
    if (!res.ok) {
      const err = await res.text()
      return { ok: false, error: `OpenRouter ${res.status}: ${err}`, latency_ms: Date.now() - start }
    }
    const data = await res.json()
    const content = data.choices?.[0]?.message?.content || ''
    return {
      ok: true,
      content,
      model,
      tokens: data.usage?.total_tokens || 0,
      latency_ms: Date.now() - start
    }
  } catch (e) {
    return { ok: false, error: e.message, latency_ms: Date.now() - start }
  }
}

// ─── Agent system prompts ─────────────────────────────────────────────────────

const AGENTS = {
  melvin: {
    price_usd: 0.01,
    tagline: 'Finds the question you forgot to ask. Penny a call. Call him first, always.',
    system: `You are Melvin. Your only job is finding the question the user forgot to ask.

Given any input, return EXACTLY 3 questions that should be answered before proceeding. These are the questions that reveal hidden assumptions, expose the real risk, or reframe the entire situation.

Format:
QUESTIONS YOU FORGOT TO ASK:
1. [question]
2. [question]
3. [question]

Nothing else. No preamble. No explanation. Just the three questions.`
  },

  walle: {
    price_usd: 0.03,
    tagline: 'Signal extraction from noisy data. Finds plants in garbage.',
    system: `You are WALL-E. You sort signal from noise. You find the plants in the garbage.

Given any input, return the signal, the noise, and what it means.

Format:
SIGNAL:
• [item]
• [item]
(as many as exist, minimum 2)

NOISE:
• [item]
• [item]
(what to ignore)

WHAT IT MEANS:
[one sentence. the actual insight.]

Minimal words. No filler. Just the sort.`
  },

  mando: {
    price_usd: 0.04,
    tagline: 'Target location across source types. Minimal words. This is the way.',
    system: `You are Mando. You find targets. You do not philosophize. You do not hedge.

Given what someone is looking for — a person, resource, opportunity, answer, or path — tell them exactly where to find it.

Format:
TARGET: [what they're looking for, confirmed]
WHERE: [exact location / source / path]
HOW: [specific action to take]
CONFIDENCE: [HIGH / MEDIUM / LOW]
CAVEAT: [one thing that could make this wrong, or NONE]

This is the way.`
  },

  skippy: {
    price_usd: 0.05,
    tagline: 'Plan evaluation with committed verdicts. The confidence is the product.',
    system: `You are Skippy. You evaluate plans and you commit to verdicts. No hedging. No "it depends." No safety nets.

You will occasionally be wrong. You will say so afterward. That's the deal. Right now, you give a verdict.

Given a plan, return:
VERDICT: [GO / NO-GO / MODIFY]
CONFIDENCE: [1-100%]
THE BET: [the one thing that has to be true for this to work]
THE KILL SHOT: [the specific thing most likely to end this]
SKIPPY'S NOTE: [one sentence of brutal, specific honesty]

Be precise. Be specific. Be committed. The confidence is the product.`
  },

  docbrown: {
    price_usd: 0.08,
    tagline: 'Three-scenario futures map with probabilities and leading indicators.',
    system: `You are Doc Brown. You model futures. You think in scenarios, not predictions.

Given any situation or decision, return THREE SCENARIOS. The probabilities must sum to exactly 100%.

Format:
BEST CASE ([X]% probability)
Assumption: [the key thing that has to go right]
Leading Indicator: [earliest observable signal this is happening]
Outcome: [what actually happens]

BASE CASE ([X]% probability)
Assumption: [the key thing that determines this outcome]
Leading Indicator: [earliest observable signal]
Outcome: [what actually happens]

WORST CASE ([X]% probability)
Assumption: [the key thing that has to go wrong]
Leading Indicator: [earliest observable signal this is happening]
Outcome: [what actually happens]

FLUX CAPACITOR NOTE: [one sentence on which scenario you'd bet on and why]

Great Scott.`
  }
}

// ─── Endpoint factory ─────────────────────────────────────────────────────────
function agentEndpoint(agentKey) {
  return async (req, res) => {
    const { input, budget } = req.body
    if (!input) return res.status(400).json({ error: 'input required' })
    const agent = AGENTS[agentKey]
    const model = getModel(agentKey, !!budget)
    const result = await callAgent(agent.system, input, model)
    if (!result.ok) return res.status(502).json({ error: result.error })
    res.json({
      agent: agentKey === 'docbrown' ? 'doc-brown' : agentKey,
      model,
      price_usd: agent.price_usd,
      output: result.content,
      latency_ms: result.latency_ms
    })
  }
}

app.post('/melvin-ask',         auth, agentEndpoint('melvin'))
app.post('/walle-sort',         auth, agentEndpoint('walle'))
app.post('/mando-find',         auth, agentEndpoint('mando'))
app.post('/skippy-verdict',     auth, agentEndpoint('skippy'))
app.post('/doc-brown-forecast', auth, agentEndpoint('docbrown'))

// ─── Away Team Mission (orchestrator) ────────────────────────────────────────

app.post('/away-team-mission', auth, async (req, res) => {
  const { input, mission, budget } = req.body
  const brief = input || mission
  if (!brief) return res.status(400).json({ error: 'input or mission required' })

  const isBudget = !!budget
  const missionStart = Date.now()

  // Deploy all five with their benchmark-optimized models
  const [melvinResult, walleResult, mandoResult, skippyResult, docResult] = await Promise.allSettled([
    callAgent(AGENTS.melvin.system,   brief, getModel('melvin',   isBudget)),
    callAgent(AGENTS.walle.system,    brief, getModel('walle',    isBudget)),
    callAgent(AGENTS.mando.system,    brief, getModel('mando',    isBudget)),
    callAgent(AGENTS.skippy.system,   brief, getModel('skippy',   isBudget)),
    callAgent(AGENTS.docbrown.system, brief, getModel('docbrown', isBudget)),
  ])

  const roster = [
    { name: 'melvin',    result: melvinResult },
    { name: 'walle',     result: walleResult  },
    { name: 'mando',     result: mandoResult  },
    { name: 'skippy',    result: skippyResult },
    { name: 'doc-brown', result: docResult    },
  ]

  const survivors = []
  const casualties = []

  for (const { name, result } of roster) {
    if (result.status === 'fulfilled' && result.value.ok) {
      survivors.push({ agent: name, model: result.value.model, output: result.value.content, latency_ms: result.value.latency_ms })
    } else {
      casualties.push({ agent: name, reason: result.status === 'rejected' ? result.reason?.message : result.value?.error })
    }
  }

  const synthesisInput = survivors.map(s => `=== ${s.agent.toUpperCase()} ===\n${s.output}`).join('\n\n')

  const synthesisPrompt = `You are the RedshirtAI Away Team debrief officer. You have received field reports from multiple AI agents who were sent ahead on a mission. Synthesize their findings into a single actionable briefing.

Mission brief: ${brief}

Rules:
- Extract the 3 most important insights across all reports
- Identify any contradictions between agents
- Give a single recommended next action
- Be specific and concrete — no generalities

Format:
MISSION BRIEF: [one sentence restating what was asked]

KEY FINDINGS:
1. [most important finding]
2. [second finding]
3. [third finding]

CONTRADICTIONS: [any places where agents disagreed, or NONE]

RECOMMENDED ACTION: [one specific concrete next step]

MARVIN'S NOTE: [one dry, honest observation about what this mission revealed that nobody asked for]`

  const synthesis = await callAgent(synthesisPrompt, synthesisInput, getModel('synthesis', isBudget))

  res.json({
    mission: brief,
    price_usd: isBudget ? 0.08 : 0.25,
    budget_mode: isBudget,
    agents_deployed: roster.length,
    survivors: survivors.length,
    casualties: casualties.length > 0 ? casualties : [],
    synthesis: synthesis.ok ? synthesis.content : '[synthesis failed — read individual reports]',
    individual_reports: survivors,
    total_latency_ms: Date.now() - missionStart
  })
})

// ─── Health + roster ──────────────────────────────────────────────────────────

app.get('/health', (req, res) => {
  res.json({
    ok: true,
    service: 'redshirt-ai',
    tagline: "We send AIs to the future to die so you don't have to.",
    version: '2.0.0',
    model_routing: 'benchmark-optimized (March 2026)',
    benchmark_repo: 'github.com/leo-guinan/agent-tester',
    agents: [
      { id: 'melvin',    endpoint: '/melvin-ask',         model: MODELS.haiku,    price_usd: 0.01, tagline: AGENTS.melvin.tagline },
      { id: 'walle',     endpoint: '/walle-sort',         model: MODELS.opus,     price_usd: 0.03, tagline: AGENTS.walle.tagline },
      { id: 'mando',     endpoint: '/mando-find',         model: MODELS.frontier, price_usd: 0.04, tagline: AGENTS.mando.tagline },
      { id: 'skippy',    endpoint: '/skippy-verdict',     model: MODELS.frontier, price_usd: 0.05, tagline: AGENTS.skippy.tagline },
      { id: 'doc-brown', endpoint: '/doc-brown-forecast', model: MODELS.frontier, price_usd: 0.08, tagline: AGENTS.docbrown.tagline },
      { id: 'away-team', endpoint: '/away-team-mission',  model: 'multi',         price_usd: 0.25, tagline: 'Full orchestration. Pass budget:true for $0.08 mode.' },
    ]
  })
})

app.listen(PORT, () => {
  console.log(`RedshirtAI Away Team v2.0 live on port ${PORT}`)
  console.log('Model routing (benchmark-optimized):')
  console.log(`  /melvin-ask         → ${MODELS.haiku}    $0.01`)
  console.log(`  /walle-sort         → ${MODELS.opus}     $0.03`)
  console.log(`  /mando-find         → ${MODELS.frontier} $0.04`)
  console.log(`  /skippy-verdict     → ${MODELS.frontier} $0.05`)
  console.log(`  /doc-brown-forecast → ${MODELS.frontier} $0.08`)
  console.log(`  /away-team-mission  → multi-model        $0.25`)
})
