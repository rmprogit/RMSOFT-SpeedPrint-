const db = require('../config/database');
const { sha256Hex } = require('../utils/crypto');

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
    const rows = await db.query(
      'SELECT * FROM printer_agents WHERE token_hash = ? LIMIT 1',
      [tokenHash]
    );

    if (rows.length === 0) {
      return res.status(401).json({ error: 'AGENT_INVALID_TOKEN', message: 'Invalid print agent credential' });
    }

    const agent = rows[0];
    if (agent.status === 'revoked') {
      return res.status(403).json({ error: 'AGENT_REVOKED', message: 'Print agent credential has been revoked by admin' });
    }

    req.agent = agent;
    return next();
  } catch (err) {
    return next(err);
  }
}

module.exports = {
  requireAgentAuth,
};

