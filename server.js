require('dotenv').config();

// Validate required environment variables
const requiredEnvVars = ['JWT_SECRET'];
for (const envVar of requiredEnvVars) {
  if (!process.env[envVar]) {
    console.error(`FATAL: ${envVar} environment variable is not set`);
    process.exit(1);
  }
}
if (!process.env.ADMIN_JWT_SECRET) {
  console.warn('WARNING: ADMIN_JWT_SECRET not set — using derived key. Set it in production.');
}

const express = require('express');
const cors = require('cors');
const helmet = require('helmet');
const swaggerUi = require('swagger-ui-express');
const swaggerDoc = require('./swagger.json');
const errorHandler = require('./middleware/errorHandler');

const app = express();
const PORT = process.env.PORT || 3000;

// Render sits behind a proxy: trust one hop so req.ip is the client's IP, not the proxy's.
// Without this, every user shares one rate-limit bucket.
app.set('trust proxy', 1);

// Middleware
app.use(helmet());
app.use(cors());
app.use(express.json());

// Request logger
app.use((req, res, next) => {
  const start = Date.now();
  res.on('finish', () => {
    console.log(`${req.method} ${req.originalUrl} ${res.statusCode} ${Date.now() - start}ms`);
  });
  next();
});

// Swagger docs
app.use('/api-docs', swaggerUi.serve, swaggerUi.setup(swaggerDoc));

// Simple rate limiter
const rateLimits = new Map();
function rateLimit(windowMs, max, keyFn) {
  return (req, res, next) => {
    const key = keyFn ? keyFn(req) : req.ip;
    const now = Date.now();
    const record = rateLimits.get(key) || { count: 0, resetAt: now + windowMs };
    if (now > record.resetAt) {
      record.count = 0;
      record.resetAt = now + windowMs;
    }
    record.count++;
    rateLimits.set(key, record);
    if (record.count > max) {
      return res.status(429).json({ error: 'Too many requests. Please try again later.' });
    }
    next();
  };
}

// Clean up rate limit entries periodically
setInterval(() => {
  const now = Date.now();
  for (const [key, record] of rateLimits) {
    if (now > record.resetAt) rateLimits.delete(key);
  }
}, 60000);

// Routes
app.use('/api/auth', rateLimit(15 * 60 * 1000, 20, req => req.ip), require('./routes/auth'));
app.use('/api/users', require('./routes/users'));
app.use('/api/habits', require('./routes/habits'));
app.use('/api/settings', require('./routes/settings'));
app.use('/api/achievements', require('./routes/achievements'));
app.use('/api/ai-coach', rateLimit(60 * 1000, 30, req => req.headers.authorization || req.ip), require('./routes/aiCoach'));
app.use('/api/notifications', require('./routes/notifications'));
app.use('/api/categories', require('./routes/categories'));
app.use('/api/goals', require('./routes/goals'));
app.use('/api/admin', rateLimit(15 * 60 * 1000, 50, req => req.ip), require('./routes/admin'));

// Health check
app.get('/api/health', (req, res) => {
  res.json({ status: 'ok', timestamp: new Date().toISOString() });
});

// Terms of Use
app.get('/terms', (req, res) => {
  res.send(`<!DOCTYPE html><html lang="en"><head><meta charset="UTF-8"><meta name="viewport" content="width=device-width,initial-scale=1.0"><title>Terms of Use - Morrow</title>
<style>body{font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,sans-serif;max-width:700px;margin:0 auto;padding:24px;color:#222;line-height:1.6}h1{color:#333}h2{color:#444;margin-top:28px}p,li{font-size:15px}</style></head><body>
<h1>Terms of Use</h1>
<p><strong>Last updated:</strong> November 18, 2026</p>
<p>Welcome to Morrow ("App"), a habit-tracking application operated by Morrow Health ("we", "us", "our"). By downloading, installing, or using the App, you agree to these Terms of Use.</p>

<h2>1. Acceptance of Terms</h2>
<p>By using the App you agree to be bound by these Terms. If you do not agree, do not use the App.</p>

<h2>2. Description of Service</h2>
<p>Morrow is a habit-tracking and wellness app that helps users build and maintain healthy habits. The App includes a free tier and an optional paid subscription ("Ducky Pro") that provides access to AI-powered coaching.</p>

<h2>3. Subscriptions &amp; Payments</h2>
<ul>
<li><strong>Ducky Pro Monthly</strong> is available at $4.99/month.</li>
<li>Payment will be charged to your Apple ID or Google Play account at confirmation of purchase.</li>
<li>Subscriptions automatically renew unless canceled at least 24 hours before the end of the current billing period.</li>
<li>Your account will be charged for renewal within 24 hours prior to the end of the current period at the same price.</li>
<li>You can manage and cancel your subscriptions by going to your device's Account Settings (App Store or Google Play Store) after purchase.</li>
<li>No refunds will be provided for any unused portion of a subscription period, except as required by applicable law.</li>
</ul>

<h2>4. Free Trial</h2>
<p>If offered, any unused portion of a free trial period will be forfeited when you purchase a subscription.</p>

<h2>5. User Accounts</h2>
<p>You may create an account using your email. You are responsible for maintaining the confidentiality of your credentials and for all activities under your account.</p>

<h2>6. Acceptable Use</h2>
<p>You agree not to misuse the App, including but not limited to: attempting to gain unauthorized access, transmitting harmful code, or using the AI Coach for unlawful purposes.</p>

<h2>7. Intellectual Property</h2>
<p>All content, design, and technology in the App are owned by Morrow Health and protected by intellectual property laws. You are granted a limited, non-exclusive license to use the App for personal, non-commercial purposes.</p>

<h2>8. Disclaimer of Warranties</h2>
<p>The App is provided "as is" without warranties of any kind. We do not guarantee the accuracy of AI coaching advice. The App is not a substitute for professional medical, psychological, or health advice.</p>

<h2>9. Limitation of Liability</h2>
<p>To the fullest extent permitted by law, Morrow Health shall not be liable for any indirect, incidental, or consequential damages arising from your use of the App.</p>

<h2>10. Changes to Terms</h2>
<p>We may update these Terms from time to time. Continued use of the App after changes constitutes acceptance of the updated Terms.</p>

<h2>11. Contact</h2>
<p>If you have questions about these Terms, contact us at <a href="mailto:support@morrowhealth.app">support@morrowhealth.app</a>.</p>
</body></html>`);
});

// Privacy Policy
app.get('/privacy', (req, res) => {
  res.send(`<!DOCTYPE html><html lang="en"><head><meta charset="UTF-8"><meta name="viewport" content="width=device-width,initial-scale=1.0"><title>Privacy Policy - Morrow</title>
<style>body{font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,sans-serif;max-width:700px;margin:0 auto;padding:24px;color:#222;line-height:1.6}h1{color:#333}h2{color:#444;margin-top:28px}p,li{font-size:15px}</style></head><body>
<h1>Privacy Policy</h1>
<p><strong>Last updated:</strong> November 18, 2026</p>
<p>Morrow Health ("we", "us", "our") operates the Morrow app ("App"). This Privacy Policy explains how we collect, use, and protect your information.</p>

<h2>1. Information We Collect</h2>
<ul>
<li><strong>Account Information:</strong> Name and email address when you create an account.</li>
<li><strong>Habit Data:</strong> Habits you create, completion records, and streaks.</li>
<li><strong>AI Coach Conversations:</strong> Messages you send to the AI Coach to provide personalized responses.</li>
<li><strong>Usage Data:</strong> App usage patterns, device type, and operating system version for analytics and improvement.</li>
<li><strong>Subscription Data:</strong> Purchase records managed by Apple App Store or Google Play Store.</li>
</ul>

<h2>2. How We Use Your Information</h2>
<ul>
<li>To provide and improve the App's features and services.</li>
<li>To personalize your AI coaching experience.</li>
<li>To manage your account and subscriptions.</li>
<li>To send notifications you have opted in to receive.</li>
<li>To analyze usage trends and improve the App.</li>
</ul>

<h2>3. Data Storage &amp; Security</h2>
<p>Your data is stored securely on our servers. We use industry-standard encryption and security measures to protect your information. Habit data is also stored locally on your device.</p>

<h2>4. Third-Party Services</h2>
<p>We use the following third-party services:</p>
<ul>
<li><strong>OpenAI:</strong> To power AI Coach responses. Your messages are sent to OpenAI's API for processing.</li>
<li><strong>Superwall:</strong> To manage subscription paywalls.</li>
<li><strong>Apple App Store / Google Play Store:</strong> To process subscription payments.</li>
</ul>

<h2>5. Data Sharing</h2>
<p>We do not sell your personal information. We only share data with third-party service providers as described above, and as required by law.</p>

<h2>6. Data Retention</h2>
<p>We retain your data for as long as your account is active. You can delete your data at any time from the Settings screen in the App, or by contacting us.</p>

<h2>7. Your Rights</h2>
<p>You have the right to:</p>
<ul>
<li>Access and export your habit data from the App.</li>
<li>Delete your account and all associated data.</li>
<li>Opt out of notifications.</li>
</ul>

<h2>8. Children's Privacy</h2>
<p>The App is not intended for children under 13. We do not knowingly collect information from children under 13.</p>

<h2>9. Changes to This Policy</h2>
<p>We may update this Privacy Policy from time to time. We will notify you of significant changes through the App or by email.</p>

<h2>10. Contact</h2>
<p>If you have questions about this Privacy Policy, contact us at <a href="mailto:support@morrowhealth.app">support@morrowhealth.app</a>.</p>
</body></html>`);
});

// Error handler
app.use(errorHandler);

app.listen(PORT, () => {
  console.log(`Morrow API running on port ${PORT}`);
});
