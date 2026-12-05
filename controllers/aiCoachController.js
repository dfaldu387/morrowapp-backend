const pool = require('../config/database');
const OpenAI = require('openai');
const crypto = require('crypto');

const subscribeNonces = new Map(); // userId -> { nonce, expiresAt }

const HISTORY_RETENTION_DAYS = 7;
const FREE_MESSAGE_LIMIT = 50;
// Must stay comfortably above FREE_MESSAGE_LIMIT: when the two are equal, paying buys
// nothing but an early reset of the monthly counter and the paywall cannot convert.
const SUBSCRIBER_MESSAGE_LIMIT = 300;

// Initialize OpenAI client (only if API key is configured)
const openai = process.env.OPENAI_API_KEY
  ? new OpenAI({ apiKey: process.env.OPENAI_API_KEY, timeout: 15000 })
  : null;

// Get or create usage record for a user
async function getUsage(userId) {
  let result = await pool.query('SELECT * FROM ai_usage WHERE user_id = $1', [userId]);
  if (result.rows.length === 0) {
    result = await pool.query(
      'INSERT INTO ai_usage (user_id) VALUES ($1) RETURNING *',
      [userId]
    );
  }
  const usage = result.rows[0];

  // Reset period if new month
  const periodStart = new Date(usage.period_start);
  const now = new Date();
  if (periodStart.getMonth() !== now.getMonth() || periodStart.getFullYear() !== now.getFullYear()) {
    const reset = await pool.query(
      `UPDATE ai_usage SET period_messages = 0, period_start = CURRENT_DATE, updated_at = NOW()
       WHERE user_id = $1 RETURNING *`,
      [userId]
    );
    return reset.rows[0];
  }
  return usage;
}

// Auto-delete messages older than 7 days
async function cleanOldMessages(userId) {
  await pool.query(
    `DELETE FROM ai_chat_messages WHERE user_id = $1 AND created_at < NOW() - INTERVAL '${HISTORY_RETENTION_DAYS} days'`,
    [userId]
  );
}

// GET /api/ai-coach/history
exports.getHistory = async (req, res, next) => {
  try {
    const limit = parseInt(req.query.limit) || 50;
    const offset = parseInt(req.query.offset) || 0;

    // Clean old messages first
    await cleanOldMessages(req.user.id);

    const result = await pool.query(
      'SELECT id, message, is_user, created_at FROM ai_chat_messages WHERE user_id = $1 ORDER BY created_at ASC LIMIT $2 OFFSET $3',
      [req.user.id, limit, offset]
    );

    res.json(result.rows.map(r => ({
      id: r.id,
      text: r.message,
      isUser: r.is_user,
      timestamp: r.created_at,
    })));
  } catch (err) {
    next(err);
  }
};

// POST /api/ai-coach/message
exports.sendMessage = async (req, res, next) => {
  try {
    const { message } = req.body;

    if (!message || !message.trim()) {
      return res.status(400).json({ error: 'Message is required' });
    }

    // Check AI usage limits
    const usage = await getUsage(req.user.id);
    const limit = usage.is_subscribed ? SUBSCRIBER_MESSAGE_LIMIT : FREE_MESSAGE_LIMIT;
    const count = usage.period_messages;

    if (count >= limit) {
      return res.status(403).json({
        error: 'limit_reached',
        message: usage.is_subscribed
          ? 'You have reached your monthly AI message limit. Please wait for next month or upgrade.'
          : 'You have used all your free AI messages. Subscribe to continue.',
        usage: {
          used: count,
          limit,
          remaining: 0,
          isSubscribed: usage.is_subscribed,
        },
      });
    }

    // Clean messages older than 7 days
    await cleanOldMessages(req.user.id);

    // Save user message
    await pool.query(
      'INSERT INTO ai_chat_messages (user_id, message, is_user) VALUES ($1, $2, true)',
      [req.user.id, message.trim()]
    );

    // Get user's habits for context
    const habits = await pool.query('SELECT * FROM habits WHERE user_id = $1 AND archived = false', [req.user.id]);
    const habitIds = habits.rows.map(h => h.id);

    let completions = [];
    if (habitIds.length > 0) {
      const compResult = await pool.query(
        'SELECT habit_id, completed_date::text FROM habit_completions WHERE habit_id = ANY($1)',
        [habitIds]
      );
      completions = compResult.rows;
    }

    const habitData = habits.rows.map(h => ({
      name: h.name,
      emoji: h.emoji,
      routine: h.routine,
      category: h.category,
      schedule: h.schedule || [],
      archived: h.archived,
      created_at: h.created_at,
      completedDates: completions.filter(c => c.habit_id === h.id).map(c => c.completed_date),
    }));

    // Get user's selected interest categories (graceful if tables don't exist yet)
    let selectedCategories = [];
    try {
      const userCatsResult = await pool.query(
        `SELECT c.name, c.emoji FROM categories c
         INNER JOIN user_categories uc ON uc.category_id = c.id
         WHERE uc.user_id = $1 ORDER BY c.sort_order`,
        [req.user.id]
      );
      selectedCategories = userCatsResult.rows;
    } catch (e) {
      // categories tables may not exist yet — continue without them
    }

    // Fetch user goals (from onboarding)
    let userGoals = [];
    try {
      const goalsResult = await pool.query(
        'SELECT goal_id, goal_name FROM user_goals WHERE user_id = $1',
        [req.user.id]
      );
      userGoals = goalsResult.rows.map(r => ({ id: r.goal_id, name: r.goal_name }));
    } catch (e) {
      // user_goals table may not exist yet — continue without them
    }

    // Get recent chat history for OpenAI context
    const chatHistory = await pool.query(
      'SELECT message, is_user FROM ai_chat_messages WHERE user_id = $1 ORDER BY created_at DESC LIMIT 20',
      [req.user.id]
    );
    const recentMessages = chatHistory.rows.reverse();

    // Try OpenAI first, fallback to local rule-based engine
    let response;
    if (openai) {
      try {
        response = await generateOpenAIResponse(message, habitData, recentMessages, selectedCategories, req.user.id, userGoals);
      } catch (err) {
        console.error('[AI Coach] OpenAI failed, falling back to local engine:', err.message);
        response = generateResponse(message, habitData);
      }
    } else {
      response = generateResponse(message, habitData);
    }

    // Save AI response
    await pool.query(
      'INSERT INTO ai_chat_messages (user_id, message, is_user) VALUES ($1, $2, false)',
      [req.user.id, response.text]
    );

    // Increment usage counters
    await pool.query(
      `UPDATE ai_usage SET total_messages = total_messages + 1, period_messages = period_messages + 1, updated_at = NOW()
       WHERE user_id = $1`,
      [req.user.id]
    );

    // Return response with updated usage info
    const updatedUsage = await getUsage(req.user.id);
    const updatedLimit = updatedUsage.is_subscribed ? SUBSCRIBER_MESSAGE_LIMIT : FREE_MESSAGE_LIMIT;
    const updatedCount = updatedUsage.period_messages;

    res.json({
      ...response,
      usage: {
        used: updatedCount,
        limit: updatedLimit,
        remaining: Math.max(0, updatedLimit - updatedCount),
        isSubscribed: updatedUsage.is_subscribed,
      },
    });
  } catch (err) {
    next(err);
  }
};

// GET /api/ai-coach/usage — get user's AI usage info
exports.getUsage = async (req, res, next) => {
  try {
    const usage = await getUsage(req.user.id);
    const limit = usage.is_subscribed ? SUBSCRIBER_MESSAGE_LIMIT : FREE_MESSAGE_LIMIT;
    const count = usage.period_messages;

    res.json({
      used: count,
      limit,
      remaining: Math.max(0, limit - count),
      isSubscribed: usage.is_subscribed,
      periodStart: usage.period_start,
    });
  } catch (err) {
    next(err);
  }
};

// GET /api/ai-coach/subscribe-nonce — generate a nonce for subscribe endpoint
exports.getSubscribeNonce = async (req, res, next) => {
  try {
    const nonce = crypto.randomBytes(32).toString('hex');
    subscribeNonces.set(req.user.id, { nonce, expiresAt: Date.now() + 5 * 60 * 1000 });
    res.json({ nonce });
  } catch (err) {
    next(err);
  }
};

// POST /api/ai-coach/subscribe — mark user as subscribed (called after Superwall purchase)
exports.subscribe = async (req, res, next) => {
  try {
    const { productId, nonce } = req.body;

    if (!productId) {
      return res.status(400).json({ error: 'productId is required' });
    }
    if (!nonce) {
      return res.status(400).json({ error: 'nonce is required' });
    }

    const stored = subscribeNonces.get(req.user.id);
    if (!stored || stored.nonce !== nonce || Date.now() > stored.expiresAt) {
      return res.status(403).json({ error: 'Invalid or expired subscription token' });
    }
    subscribeNonces.delete(req.user.id);

    // Only reset the monthly count when the user becomes a subscriber; activating again
    // (e.g. Restore Purchases) must not hand out a fresh allowance.
    const result = await pool.query(
      `INSERT INTO ai_usage (user_id, is_subscribed, period_messages, period_start, updated_at)
       VALUES ($1, true, 0, CURRENT_DATE, NOW())
       ON CONFLICT (user_id) DO UPDATE SET
         period_messages = CASE WHEN ai_usage.is_subscribed THEN ai_usage.period_messages ELSE 0 END,
         period_start = CASE WHEN ai_usage.is_subscribed THEN ai_usage.period_start ELSE CURRENT_DATE END,
         is_subscribed = true,
         updated_at = NOW()
       RETURNING period_messages`,
      [req.user.id]
    );
    const used = result.rows[0].period_messages;

    console.log(`[Subscribe] User ${req.user.id} subscribed with product: ${productId}`);

    res.json({
      message: 'Subscription activated',
      used,
      limit: SUBSCRIBER_MESSAGE_LIMIT,
      remaining: Math.max(0, SUBSCRIBER_MESSAGE_LIMIT - used),
      isSubscribed: true,
    });
  } catch (err) {
    next(err);
  }
};

// POST /api/ai-coach/unsubscribe — mark user as unsubscribed (called when Superwall subscription expires)
exports.unsubscribe = async (req, res, next) => {
  try {
    const usage = await getUsage(req.user.id);
    const wasSubscribed = usage.is_subscribed;

    await pool.query(
      `UPDATE ai_usage SET is_subscribed = false, updated_at = NOW() WHERE user_id = $1`,
      [req.user.id]
    );

    if (wasSubscribed) {
      console.log(`[Unsubscribe] User ${req.user.id} subscription expired`);
    }

    const updatedUsage = await getUsage(req.user.id);
    const limit = FREE_MESSAGE_LIMIT;
    const count = updatedUsage.period_messages;

    res.json({
      used: count,
      limit,
      remaining: Math.max(0, limit - count),
      isSubscribed: false,
    });
  } catch (err) {
    next(err);
  }
};

// GET /api/ai-coach/suggestions — dynamic quick-reply suggestions
exports.getSuggestions = async (req, res, next) => {
  try {
    const habits = await pool.query('SELECT * FROM habits WHERE user_id = $1 AND archived = false', [req.user.id]);
    const habitIds = habits.rows.map(h => h.id);

    let completions = [];
    if (habitIds.length > 0) {
      const compResult = await pool.query(
        'SELECT habit_id, completed_date::text FROM habit_completions WHERE habit_id = ANY($1)',
        [habitIds]
      );
      completions = compResult.rows;
    }

    const today = formatDate(new Date());
    const active = habits.rows;
    const completed = active.filter(h =>
      completions.filter(c => c.habit_id === h.id).some(c => c.completed_date === today)
    );
    const remaining = active.length - completed.length;

    const suggestions = ['How am I doing?'];
    if (remaining > 0) suggestions.push("What's the easiest habit?");
    if (active.length > 0) suggestions.push('Give me motivation');
    if (active.length < 5) suggestions.push('Suggest a habit');
    suggestions.push('Tips to improve');

    res.json({ suggestions: suggestions.slice(0, 4) });
  } catch (err) {
    next(err);
  }
};

// DELETE /api/ai-coach/history
exports.clearHistory = async (req, res, next) => {
  try {
    await pool.query('DELETE FROM ai_chat_messages WHERE user_id = $1', [req.user.id]);
    res.json({ message: 'Chat history cleared' });
  } catch (err) {
    next(err);
  }
};

// --- OpenAI-powered response engine ---

function buildSystemPrompt(habitData, selectedCategories, userGoals) {
  const today = formatDate(new Date());
  const hour = new Date().getHours();
  const timeOfDay = hour < 12 ? 'morning' : hour < 17 ? 'afternoon' : 'evening';

  const habitCategories = [...new Set(habitData.map(h => h.category).filter(Boolean))];
  const interestCategories = selectedCategories.map(c => `${c.emoji} ${c.name}`);
  const allCategoryNames = [...new Set([
    ...selectedCategories.map(c => c.name),
    ...habitCategories,
  ])];

  const goalNames = (userGoals || []).map(g => g.name);

  const habitSummaries = habitData.map(h => {
    const streak = getStreakInfo(h.completedDates);
    const completedToday = h.completedDates.includes(today);
    return `- ${h.emoji} ${h.name} (Category: ${h.category}, Routine: ${h.routine}, Current streak: ${streak.current}d, Best streak: ${streak.longest}d, Total completions: ${streak.total}, Today: ${completedToday ? 'Done' : 'Not done'})`;
  });

  const completedToday = habitData.filter(h => h.completedDates.includes(today));
  const remainingToday = habitData.filter(h => !h.completedDates.includes(today));

  let totalCompletions = 0;
  let bestStreak = 0;
  habitData.forEach(h => {
    const info = getStreakInfo(h.completedDates);
    totalCompletions += info.total;
    if (info.current > bestStreak) bestStreak = info.current;
  });

  return `You are Ducky, an expert AI habit coach inside the Morrow habit tracker app. You are warm, encouraging, knowledgeable about habit science (James Clear's Atomic Habits, BJ Fogg's Tiny Habits, behavioral psychology), and concise.

CURRENT CONTEXT:
- Date: ${today} (${timeOfDay})
- User's personal goals (selected during onboarding): ${goalNames.length > 0 ? goalNames.join(', ') : 'None selected'}
- User's interest categories (selected during onboarding): ${interestCategories.length > 0 ? interestCategories.join(', ') : 'None selected'}
- Categories with active habits: ${habitCategories.length > 0 ? habitCategories.join(', ') : 'None yet'}
- Total active habits: ${habitData.length}
- Completed today: ${completedToday.length}/${habitData.length}
- Remaining today: ${remainingToday.length}
- Overall best streak: ${bestStreak} days
- All-time completions: ${totalCompletions}

USER'S HABITS:
${habitSummaries.length > 0 ? habitSummaries.join('\n') : 'No habits set up yet.'}

GUIDELINES:
1. Use the user's ACTUAL habit data, goals, and categories to give personalized advice. Reference their specific habits by name and emoji.
2. When suggesting NEW habits, consider the user's personal goals (${goalNames.join(', ') || 'none yet'}) and interest categories (${allCategoryNames.join(', ') || 'none yet'}). Especially suggest habits for goals or categories where they don't have any habits yet. Don't suggest habits they already have.
3. **IMPORTANT — Complementary habits:** For each goal, recommend MULTIPLE complementary habits, not just one. For example, if the user's goal is "Quit smoking", suggest a direct habit like "No cigarettes today" AND also complementary replacement habits like "Go for a run", "5-minute breathing exercise", or "Chew gum instead". Always think about what positive replacement behaviors support each goal.
4. Keep responses concise (2-4 short paragraphs max). Use **bold** for emphasis.
5. When giving stats, use the real numbers from the context above.
6. If the user asks to suggest habits, return a JSON block at the END of your response in this exact format (after your text response):
   |||SUGGESTIONS|||[{"name":"Habit Name","emoji":"emoji"}]|||END|||
   Include 3-5 suggestions that align with the user's goals, including both direct and complementary replacement habits. Don't duplicate existing habits.
7. Be encouraging but honest. If they're struggling, empathize and give actionable advice.
8. Never invent or fabricate data. Only reference habits and stats provided in the context.
9. For greetings, keep it brief and mention their progress status.`;
}

async function generateOpenAIResponse(userMessage, habitData, recentMessages, selectedCategories, userId, userGoals) {
  const systemPrompt = buildSystemPrompt(habitData, selectedCategories, userGoals);

  const messages = [{ role: 'system', content: systemPrompt }];

  for (const msg of recentMessages.slice(0, -1)) {
    messages.push({
      role: msg.is_user ? 'user' : 'assistant',
      content: msg.message,
    });
  }

  messages.push({ role: 'user', content: userMessage });

  const model = 'gpt-4o';
  const completion = await openai.chat.completions.create({
    model,
    messages,
    max_tokens: 500,
    temperature: 0.7,
  });

  // Track token usage
  if (completion.usage) {
    const promptTokens = completion.usage.prompt_tokens || 0;
    const completionTokens = completion.usage.completion_tokens || 0;
    const totalTokens = completion.usage.total_tokens || 0;
    // GPT-4o pricing: $2.50/1M input, $10.00/1M output
    const cost = (promptTokens * 0.0000025) + (completionTokens * 0.00001);
    try {
      await pool.query(
        `INSERT INTO token_usage (user_id, prompt_tokens, completion_tokens, total_tokens, model, cost)
         VALUES ($1, $2, $3, $4, $5, $6)`,
        [userId, promptTokens, completionTokens, totalTokens, model, cost]
      );
    } catch (e) {
      console.error('[AI Coach] Failed to save token usage:', e.message);
    }
  }

  const rawText = (completion.choices[0].message.content || '').trim();

  if (!rawText) {
    throw new Error('Empty response from OpenAI');
  }

  const suggestionsMatch = rawText.match(/\|\|\|SUGGESTIONS\|\|\|(.+?)\|\|\|END\|\|\|/s);
  let text = rawText;
  let suggestions = undefined;

  if (suggestionsMatch) {
    text = rawText.replace(/\|\|\|SUGGESTIONS\|\|\|.+?\|\|\|END\|\|\|/s, '').trim();
    try {
      const parsed = JSON.parse(suggestionsMatch[1]);
      if (Array.isArray(parsed)) {
        suggestions = parsed.map((s, i) => ({ id: `s${i}`, name: s.name, emoji: s.emoji }));
      }
    } catch (e) {
      // Ignore parse errors, just return text
    }
  }

  const result = { text };
  if (suggestions && suggestions.length > 0) {
    result.suggestions = suggestions;
  }
  return result;
}

// --- Full context-aware response engine (fallback) ---

function pickRandom(arr) {
  return arr[Math.floor(Math.random() * arr.length)];
}

function getStreakInfo(completedDates) {
  const total = completedDates.length;
  if (total === 0) return { current: 0, longest: 0, total: 0 };
  const sorted = [...completedDates].sort();
  const today = new Date();
  const todayStr = formatDate(today);
  let current = 0;

  if (completedDates.includes(todayStr)) {
    current = 1;
    const d = new Date(today);
    while (true) {
      d.setDate(d.getDate() - 1);
      if (completedDates.includes(formatDate(d))) { current++; } else { break; }
    }
  } else {
    const yesterday = new Date(today);
    yesterday.setDate(yesterday.getDate() - 1);
    if (completedDates.includes(formatDate(yesterday))) {
      current = 1;
      const d = new Date(yesterday);
      while (true) {
        d.setDate(d.getDate() - 1);
        if (completedDates.includes(formatDate(d))) { current++; } else { break; }
      }
    }
  }

  let longest = 1, streak = 1;
  for (let i = 1; i < sorted.length; i++) {
    const prev = new Date(sorted[i - 1]);
    const curr = new Date(sorted[i]);
    const diff = (curr - prev) / (1000 * 60 * 60 * 24);
    if (diff === 1) { streak++; if (streak > longest) longest = streak; }
    else if (diff > 1) { streak = 1; }
  }
  longest = Math.max(longest, streak);
  return { current, longest, total };
}

function formatDate(date) {
  const y = date.getFullYear();
  const m = String(date.getMonth() + 1).padStart(2, '0');
  const d = String(date.getDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}

function generateResponse(input, habits) {
  const lower = input.toLowerCase().trim();
  const today = formatDate(new Date());
  const hour = new Date().getHours();
  const active = habits.filter(h => !h.archived);
  const scheduled = active;
  const completed = scheduled.filter(h => h.completedDates.includes(today));
  const remaining = scheduled.filter(h => !h.completedDates.includes(today));

  let bestStreak = 0, longestStreak = 0, totalCompletions = 0;
  active.forEach(h => {
    const info = getStreakInfo(h.completedDates);
    if (info.current > bestStreak) bestStreak = info.current;
    if (info.longest > longestStreak) longestStreak = info.longest;
    totalCompletions += info.total;
  });

  // --- Greeting ---
  if (/^(h(i|ello|ey|owdy)|yo+|sup|what'?s?\s*up|good\s*(morning|afternoon|evening|night)|greetings|gm|morning)\b/i.test(lower)) {
    if (completed.length === scheduled.length && scheduled.length > 0) {
      return { text: `Hey! You've already completed all **${scheduled.length}** habits today. You're crushing it!` };
    }
    if (remaining.length > 0) {
      return { text: pickRandom([
        `Hey! You've got **${remaining.length}** habit${remaining.length > 1 ? 's' : ''} left today. ${remaining.length <= 2 ? 'Almost there!' : "Let's knock them out!"}`,
        `Hi there! You're at **${completed.length}/${scheduled.length}** for today. ${completed.length > 0 ? 'Nice progress so far!' : "Ready to get started?"}`,
      ]) };
    }
    return { text: "Hey! I'm **Ducky**, your habit coach. I can help you build habits, track progress, get motivated, and more. What's on your mind?" };
  }

  // --- Thanks ---
  if (/\b(thanks?|thank\s*you|thx|appreciate\s*it|cheers)\b/i.test(lower) && lower.length < 60) {
    return { text: pickRandom([
      "You're welcome! Remember, showing up is half the battle. I'm here whenever you need a boost!",
      "Anytime! Keep going — consistency beats perfection every time.",
      "Happy to help! You're doing great by actively working on your habits.",
    ]) };
  }

  // --- Goodbye ---
  if (/\b(bye|goodbye|see\s*y(ou|a)|later|that'?s\s*all|done|gotta\s*go|gtg|good\s*night|night|cya)\b/i.test(lower) && lower.length < 50) {
    return { text: pickRandom([
      "See you later! Remember: even a 1% effort day beats a 0% day.",
      "Bye! Come back anytime. Your habits are waiting for you!",
      "Take care! I'll be here when you need me. Keep showing up!",
    ]) };
  }

  // --- Help / Capabilities ---
  if (/\b(help|what (can|do) you do|how does this work|capabilities|features|options|what are you|who are you|menu|commands)\b/i.test(lower)) {
    return { text: "I'm **Ducky**, your AI habit coach! Here's what I can do:\n\n- **Track progress** — ask \"How am I doing?\"\n- **Motivate you** — say \"Give me motivation\"\n- **Find quick wins** — ask \"What's the easiest habit?\"\n- **Suggest habits** — say \"Suggest a new habit\"\n- **Show stats** — ask \"Show my streaks\"\n- **Set goals** — say \"Help me plan a goal\"\n- **Coach you** — ask \"Tips to improve\"\n\nOr just tell me how you're feeling — I'll help from there!" };
  }

  // --- Easiest / Quick win ---
  if (/\b(easiest|easy|quick(est)?|simple(st)?|fast(est)?|low(est)?\s*effort|small(est)?|short(est)?|which\s*one|what\s*should\s*i\s*do|do\s*first|start\s*with|one\s*thing|least\s*effort|no\s*brainer|can\s*do\s*now)\b/i.test(lower)) {
    if (remaining.length === 0) {
      return { text: "You've already completed all your habits for today! Nothing left to do but celebrate." };
    }
    const sorted = [...remaining].sort((a, b) => b.completedDates.length - a.completedDates.length);
    const easiest = sorted[0];
    return {
      text: `Your most consistent incomplete habit is **${easiest.emoji} ${easiest.name}** — you've done it **${easiest.completedDates.length}** times total. Since you're already good at it, this should be a quick win!\n\nGo do it and come back to check it off.`,
    };
  }

  // --- Motivation / Feeling down ---
  if (/\b(motivat|unmotivat|inspir|encourag|pump\s*me|feel(ing)?\s*(down|low|bad|sad|lazy|tired|unmotivated|blah|meh)|can'?t\s*be\s*bothered|no\s*energy|exhaust|don'?t\s*(want|feel\s*like)|need\s*a\s*(push|boost|kick)|cheer\s*me|pick\s*me\s*up|pep\s*talk)/i.test(lower)) {
    const msgs = [
      totalCompletions > 0
        ? `You've completed **${totalCompletions}** habit check-ins total. Every single one was a choice to show up for yourself.`
        : 'Today is the perfect day to start. One check-in is all it takes to begin building momentum.',
      bestStreak > 0
        ? `Your current best streak is **${bestStreak}** days. Don't break the chain!`
        : "Start today and build a streak you'll be proud of.",
      pickRandom([
        "Remember: you don't have to be perfect. You just have to be **consistent**. Small steps compound into massive change.",
        "The person you want to become is built one habit at a time. Every small action matters.",
        "Motivation fades, but **discipline** carries you through. Just start — the rest follows.",
        "Think about future you — they'll thank you for showing up today, even when it was hard.",
      ]),
    ];
    return { text: msgs.join('\n\n') };
  }

  // --- Struggle / Overwhelm ---
  if (/(struggl|difficult|can'?t\s*keep\s*up|failing|behind|overwhelm|stress|anxious|too\s*much|burn(t|ed)?\s*out|give\s*up|quit|impossible|frustrat|hopeless|lost|stuck|confused|don'?t\s*know\s*(what|how|where))/i.test(lower)) {
    const habitCount = active.length;
    const advice = habitCount > 5
      ? `You have **${habitCount}** active habits — that might be too many at once. Research shows starting with **2-3 habits** is ideal. Consider archiving some and focusing on the ones that matter most.`
      : habitCount > 0
        ? `You have **${habitCount}** active habit${habitCount > 1 ? 's' : ''}. That's manageable! The key is to make each one **so small** it's almost impossible to skip.`
        : "Starting fresh is perfectly fine! Let's set up just **one** habit — something so small it takes less than 2 minutes.";
    return { text: `I hear you — building habits is genuinely hard, and struggling doesn't mean you're failing. It means you're trying.\n\n${advice}\n\n${pickRandom([
      '**Tip:** On tough days, give yourself permission to do the bare minimum. A 1-minute meditation still counts.',
      '**Tip:** Never miss twice in a row. Missing once is human — missing twice starts a new pattern.',
      '**Tip:** If a habit feels impossible, make it smaller. "Read 1 page" beats "Read 30 minutes" on a hard day.',
    ])}` };
  }

  // --- Celebrate / Proud ---
  if (/\b(celebrat|proud|achievement|milestone|yay|amazing|awesome|great job|nailed|crush(ed|ing)?|did\s*it|killed?\s*it|perfect|woohoo|woo|smash|aced|boom|on\s*fire|winning|victory)\b/i.test(lower)) {
    return { text: pickRandom([
      `That's awesome! You should be proud — you've logged **${totalCompletions}** total completions. Every one of those is proof that you show up.`,
      `Celebration is fuel for habits! ${bestStreak > 0 ? `Your **${bestStreak}-day** streak is seriously impressive. ` : ''}Keep riding this wave!`,
      `YES! This energy is exactly what builds lasting habits. Remember this feeling next time it's hard to start — you always feel better after.`,
    ]) };
  }

  // --- Suggest / Recommend ---
  if (/\b(suggest|recommend|new\s*habit|what\s*should\s*i\s*(add|try|start|track)|idea|add\s*a|create\s*a|give\s*me\s*a|another\s*habit|more\s*habits|what\s*else|something\s*new)\b/i.test(lower)) {
    const existingNames = new Set(active.map(h => h.name.toLowerCase()));
    const allSuggestions = [
      { name: 'Morning stretch routine', emoji: '🧘' },
      { name: 'No phone for first hour', emoji: '📵' },
      { name: "Write 3 things you're grateful for", emoji: '🙏' },
      { name: 'Walk for 20 minutes', emoji: '🚶' },
      { name: 'Drink a glass of water on waking', emoji: '💧' },
      { name: 'Read for 15 minutes before bed', emoji: '📚' },
      { name: 'Take a 5-minute breathing break', emoji: '🌬️' },
      { name: 'Write in a journal for 10 minutes', emoji: '📝' },
      { name: 'Do 10 push-ups', emoji: '💪' },
      { name: 'Practice a skill for 15 minutes', emoji: '🎯' },
      { name: 'Tidy one area of your space', emoji: '🧹' },
      { name: 'Connect with a friend or family', emoji: '💬' },
    ].filter(s => !existingNames.has(s.name.toLowerCase()));
    const shuffled = [...allSuggestions].sort(() => Math.random() - 0.5).slice(0, 3);
    const suggestionText = shuffled.map(s => `- ${s.emoji} ${s.name}`).join('\n');
    return {
      text: active.length === 0
        ? `Let's get you started! Here are some popular habits that are easy to begin with:\n\n${suggestionText}`
        : `Based on your **${active.length}** current habit${active.length > 1 ? 's' : ''}, here are some great additions:\n\n${suggestionText}`,
      suggestions: shuffled.map((s, i) => ({ id: `s${i}`, ...s })),
    };
  }

  // --- Progress / Stats ---
  if (/\b(progress|stats?|how\s*(am\s*i|'?s\s*(it|my|everything)|is\s*it)|streak|overview|summary|score|report|doing|performance|track(ing)?|history|check[\s-]?in|results?|numbers?|data|dashboard|review)\b/i.test(lower)) {
    const todayRate = scheduled.length > 0 ? Math.round((completed.length / scheduled.length) * 100) : 0;
    return {
      text: `Here's your snapshot:\n\n- **Active habits:** ${active.length}\n- **Today:** ${completed.length}/${scheduled.length} completed (${todayRate}%)\n- **Current best streak:** ${bestStreak} days\n- **All-time best streak:** ${longestStreak} days\n- **Total completions:** ${totalCompletions}\n\n${
        todayRate === 100 ? "Perfect day! You've completed everything!" :
        todayRate >= 75 ? 'Almost there — finish strong!' :
        todayRate >= 50 ? 'Solid progress! Keep going!' :
        todayRate > 0 ? 'Good start — every habit counts!' :
        bestStreak > 5 ? "Your streak history shows you can do this. Let's get today going!" :
        'Every journey starts with day one. Let\'s go!'
      }`,
    };
  }

  // --- Reschedule / Skip ---
  if (/\b(reschedul|tonight|move\s*(to|them|it|my)|postpone|skip|push\s*(back|to)|defer|not\s*(now|right\s*now|today)|busy|no\s*time|ran\s*out|too\s*late|can'?t\s*today|missed|didn'?t\s*do)\b/i.test(lower)) {
    if (remaining.length === 0) {
      return { text: "All your habits are already done for today! Nothing to reschedule." };
    }
    return {
      text: `No worries! You have **${remaining.length}** habit${remaining.length > 1 ? 's' : ''} remaining:\n\n${remaining.map(h => `- ${h.emoji} ${h.name}`).join('\n')}\n\n${pickRandom([
        'Focus on just the one that matters most tonight.',
        'Even completing one is better than zero. Pick your favorite!',
        'Try the quickest one first — momentum is powerful.',
      ])}`,
    };
  }

  // --- Tips / Improve ---
  if (/\b(improve|better|tips?|advice|hack|tricks?|optimi[zs]|how\s*(to|do\s*i)|strateg|technique|method|system|level\s*up|upgrade|what\s*works|best\s*practice|science|research)\b/i.test(lower)) {
    const tipSets = [
      '1. **Start small** — begin with just 2 minutes per habit\n2. **Stack habits** — attach new ones to existing routines\n3. **Never miss twice** — one missed day is fine, two is a pattern\n4. **Environment design** — make good habits easy, bad habits hard\n5. **Track daily** — what gets measured gets managed',
      '1. **Identity-based habits** — don\'t say "I want to run", say "I am a runner"\n2. **Implementation intention** — decide "I will [habit] at [time] in [location]"\n3. **Reward yourself** — celebrate small wins immediately\n4. **Accountability** — tell someone about your habits\n5. **Reduce friction** — lay out gym clothes the night before',
      '1. **The 2-minute rule** — any habit should start with a 2-minute version\n2. **Habit stacking** — "After I [current habit], I will [new habit]"\n3. **Visual cues** — put reminders where you\'ll see them\n4. **Forgive yourself** — self-compassion predicts better habit recovery\n5. **Focus on systems** — goals set direction, systems make progress',
    ];
    return { text: `Here are my top coaching tips:\n\n${pickRandom(tipSets)}\n\nWhich one resonates most with you?` };
  }

  // --- Plan / Goal ---
  if (/\b(plan|goal|break\s*(it\s*|them\s*)?down|roadmap|strateg|want\s*to\s*(achieve|accomplish|do|be|become|start|learn|get|run|lose|gain|build|read|write|save|quit|stop|eat|sleep|exercise|train|practice)|long[\s-]?term|big\s*goal|dream|aspir|ambition|resolution|target|vision|purpose|life\s*change)\b/i.test(lower)) {
    return {
      text: "I can help you break down a big goal into daily habits!\n\nTell me your goal (e.g., \"I want to run a 5K\", \"I want to read 20 books this year\", \"I want to be more mindful\") and I'll create a habit plan for you.\n\n**The secret?** Big goals are just small habits done consistently.",
    };
  }

  // --- Morning / Evening routine / What's next ---
  if (/\b(morning\s*routine|evening\s*routine|night\s*routine|bedtime|what'?s?\s*next|what\s*now|what\s*should\s*i\s*do\s*(now|next|first|today)|schedule|order|routine|remaining|left\s*to\s*do|what'?s?\s*left)\b/i.test(lower)) {
    if (remaining.length === 0) {
      return { text: "You've completed everything for today! Rest up and come back tomorrow ready to go." };
    }
    const morningRemaining = remaining.filter(h => h.routine === 'morning');
    const eveningRemaining = remaining.filter(h => h.routine === 'evening');
    let suggestion;
    if (hour < 12 && morningRemaining.length > 0) {
      suggestion = `It's still morning — perfect time for:\n${morningRemaining.map(h => `- ${h.emoji} ${h.name}`).join('\n')}`;
    } else if (hour >= 17 && eveningRemaining.length > 0) {
      suggestion = `Evening's here — great time for:\n${eveningRemaining.map(h => `- ${h.emoji} ${h.name}`).join('\n')}`;
    } else {
      suggestion = `Here's what's remaining:\n${remaining.map(h => `- ${h.emoji} ${h.name}`).join('\n')}`;
    }
    return { text: `${suggestion}\n\nI'd suggest tackling them from quickest to longest. Build that momentum!` };
  }

  // --- Specific habit mention ---
  const mentionedHabit = active.find(h => lower.includes(h.name.toLowerCase()));
  if (mentionedHabit) {
    const info = getStreakInfo(mentionedHabit.completedDates);
    const isCompletedToday = mentionedHabit.completedDates.includes(today);
    return {
      text: `Here's how **${mentionedHabit.emoji} ${mentionedHabit.name}** is going:\n\n- **Current streak:** ${info.current} days\n- **Best streak:** ${info.longest} days\n- **Total completions:** ${info.total}\n- **Today:** ${isCompletedToday ? 'Done!' : 'Not yet'}\n\n${
        info.current > 7 ? "You're on an incredible streak! Don't break the chain!" :
        info.current > 0 ? 'Nice streak building! Keep showing up!' :
        info.total > 0 ? "You've done this before — you can pick it back up!" :
        'Just getting started — every master was once a beginner!'
      }`,
    };
  }

  // --- Smart fallback ---
  if (remaining.length > 0) {
    const easiest = [...remaining].sort((a, b) => b.completedDates.length - a.completedDates.length)[0];
    return {
      text: `I'm not sure I fully understood that, but here's what I know: you've got **${remaining.length}** habit${remaining.length > 1 ? 's' : ''} left today.${easiest ? ` **${easiest.emoji} ${easiest.name}** would be a great next step!` : ''}\n\nYou can ask me about your progress, get motivation, find the easiest habit, or get tips for improvement.`,
    };
  }

  if (completed.length === scheduled.length && scheduled.length > 0) {
    return {
      text: `I didn't quite catch that, but I can see you've completed all **${scheduled.length}** habits today — amazing!\n\nWant me to suggest new habits, show your stats, or share some tips?`,
    };
  }

  if (active.length === 0) {
    return {
      text: "I'd love to help! It looks like you haven't set up any habits yet. Want me to suggest some to get you started?\n\nJust say \"suggest a habit\" and I'll give you some ideas!",
    };
  }

  return {
    text: `I'm here to help! Here's what I can do:\n\n- **"How am I doing?"** — see your stats\n- **"Motivate me"** — get a boost\n- **"What's the easiest habit?"** — find a quick win\n- **"Suggest a habit"** — get new ideas\n- **"Tips"** — improve your habit game\n- **"Help me plan a goal"** — break down big goals\n\nOr just tell me what's on your mind!`,
  };
}
