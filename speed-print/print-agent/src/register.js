const fs = require('fs');
const path = require('path');
const readline = require('readline');

const AGENT_CODE_RE = /^[A-Za-z0-9._-]{2,64}$/;
const AGENT_TOKEN_RE = /^[A-Za-z0-9._-]{16,256}$/;
const FORBIDDEN_CHARS_RE = /[\r\n\x00-\x1F\x7F"'`$;&|<>]/;

function validateBackendUrl(rawUrl) {
  const value = String(rawUrl || '').trim().replace(/\/+$/, '');
  if (!value || FORBIDDEN_CHARS_RE.test(value) || /\s/.test(value)) {
    throw new Error('Invalid Backend URL: contains forbidden characters or whitespace.');
  }
  let parsed;
  try {
    parsed = new URL(value);
  } catch {
    throw new Error('Invalid Backend URL: must be a valid absolute URL.');
  }
  if (parsed.username || parsed.password) {
    throw new Error('Invalid Backend URL: embedded credentials are not allowed.');
  }
  const host = parsed.hostname.toLowerCase();
  const isLoopback = host === 'localhost' || host === '127.0.0.1';
  if (parsed.protocol === 'https:') {
    return value;
  }
  if (parsed.protocol === 'http:' && isLoopback) {
    return value;
  }
  throw new Error(
    'Invalid Backend URL: must use https:// (http:// is allowed only for localhost or 127.0.0.1).'
  );
}

function validateAgentCode(rawCode) {
  const value = String(rawCode || '').trim();
  if (!AGENT_CODE_RE.test(value)) {
    throw new Error('Invalid Agent Code: must match ^[A-Za-z0-9._-]{2,64}$.');
  }
  return value;
}

function validateAgentToken(rawToken) {
  const value = String(rawToken || '').trim();
  if (!AGENT_TOKEN_RE.test(value)) {
    throw new Error('Invalid AGENT_TOKEN: must match ^[A-Za-z0-9._-]{16,256}$.');
  }
  return value;
}

function validateSumatraPath(rawPath) {
  const value = String(rawPath || '').trim();
  if (!value || FORBIDDEN_CHARS_RE.test(value)) {
    throw new Error('Invalid SumatraPDF path: contains forbidden characters.');
  }
  return value;
}

async function prompt(rl, q) {
  return new Promise((resolve) => rl.question(q, resolve));
}

async function run() {
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  try {
    console.log('=== RMSoftSpeed – Windows Print Agent Setup ===');
    const backendUrlInput =
      (await prompt(rl, 'Backend URL [http://127.0.0.1:4000]: ')).trim() || 'http://127.0.0.1:4000';
    const agentCodeInput = (await prompt(rl, 'Agent Code [SHOP-PC-01]: ')).trim() || 'SHOP-PC-01';
    const agentTokenInput = (await prompt(rl, 'Paste AGENT_TOKEN from Admin Dashboard: ')).trim();
    const sumatraPathInput =
      (await prompt(rl, 'SumatraPDF.exe path [C:\\Program Files\\SumatraPDF\\SumatraPDF.exe]: ')).trim() ||
      'C:\\Program Files\\SumatraPDF\\SumatraPDF.exe';

    const backendUrl = validateBackendUrl(backendUrlInput);
    const agentCode = validateAgentCode(agentCodeInput);
    const agentToken = validateAgentToken(agentTokenInput);
    const sumatraPath = validateSumatraPath(sumatraPathInput);

    const wsUrl = backendUrl.replace(/^http/i, 'ws').replace(/\/+$/, '') + '/ws/print-agent';
    const envContent =
      [
        `AGENT_BACKEND_URL=${backendUrl}`,
        `AGENT_WS_URL=${wsUrl}`,
        `AGENT_CODE=${agentCode}`,
        `AGENT_TOKEN=${agentToken}`,
        `SUMATRA_PDF_PATH=${sumatraPath}`,
        `AGENT_POLL_INTERVAL_MS=2000`,
        `AGENT_HEARTBEAT_INTERVAL_MS=15000`,
        `AGENT_HEALTH_PORT=4100`,
      ].join('\n') + '\n';

    const dest = path.resolve(__dirname, '../.env');
    fs.writeFileSync(dest, envContent, { encoding: 'utf8', mode: 0o600 });
    console.log(`Saved print-agent configuration to ${dest}`);
    console.log('Run "npm start" or install auto-start via print-agent/installer/install-startup-task.ps1');
  } catch (err) {
    console.error(`Error: ${err.message}`);
    process.exit(1);
  } finally {
    rl.close();
  }
}

if (require.main === module) {
  run();
}

module.exports = {
  validateBackendUrl,
  validateAgentCode,
  validateAgentToken,
  validateSumatraPath,
};

