const db = require('../config/database');
const { sha256Hex } = require('../utils/crypto');

const agentAuthCache = new Map();
const AGENT_AUTH_CACHE_TTL_MS = 15000;

function invalidateAgentAuthCache(agentId = null) {
  if (agentId == null) {
    agentAuthCache.clear();
    return;
  }
  const targetId = Number(agentId);
  for (const [key, entry] of agentAuthCache.entries()) {
    if (Number(entry?.agent?.id) === targetId) {
      agentAuthCache.delete(key);
    }
  }
}

async function requireAgentAuth(req, res, next) {
  try {
    const authHeader = req.headers.authorization || '';
    if (!authHeader.startsWith('Bearer ')) {
      return res.status(401).json({ error: 'AGENT_UNAUTHORIZED', message: 'Agent Bearer token required' });
    }
    const rawToken = authHeader.slice(7).trim();
    if (!rawToken) {
      return res.status(401).json({ error: 'AGENT_UNAUTHORIZED', message: 'Empty agent token' });
    }

    const tokenHash = sha256Hex(rawToken);
    const tokenHashWithSpace = sha256Hex(rawToken + ' ');
    const now = Date.now();
    const cached = agentAuthCache.get(tokenHash) || agentAuthCache.get(tokenHashWithSpace);
    if (cached && now < cached.expiresAt) {
      req.agent = cached.agent;
      return next();
    }

    const rows = await db.query(
      'SELECT * FROM printer_agents WHERE token_hash IN (?, ?) LIMIT 1',
      [tokenHash, tokenHashWithSpace]
    );

    if (rows.length === 0) {
      return res.status(401).json({ error: 'AGENT_INVALID_TOKEN', message: 'Invalid print agent credential' });
    }

    const agent = rows[0];
    if (agent.status === 'revoked') {
      return res.status(403).json({ error: 'AGENT_REVOKED', message: 'Print agent credential has been revoked by admin' });
    }

    agentAuthCache.set(tokenHash, {
      agent,
      expiresAt: now + AGENT_AUTH_CACHE_TTL_MS,
    });

    req.agent = agent;
    return next();
  } catch (err) {
    return next(err);
  }
}

module.exports = {
  requireAgentAuth,
  invalidateAgentAuthCache,
};

