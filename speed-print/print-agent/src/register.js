const fs = require('fs');
const path = require('path');
const readline = require('readline');

async function prompt(rl, q) {
  return new Promise((resolve) => rl.question(q, resolve));
}

async function run() {
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  try {
    console.log('=== RMSoftSpeed – Windows Print Agent Setup ===');
    const backendUrl = (await prompt(rl, 'Backend URL [http://127.0.0.1:4000]: ')).trim() || 'http://127.0.0.1:4000';
    const agentCode = (await prompt(rl, 'Agent Code [SHOP-PC-01]: ')).trim() || 'SHOP-PC-01';
    const agentToken = (await prompt(rl, 'Paste AGENT_TOKEN from Admin Dashboard: ')).trim();
    const sumatraPath =
      (await prompt(rl, 'SumatraPDF.exe path [C:\\Program Files\\SumatraPDF\\SumatraPDF.exe]: ')).trim() ||
      'C:\\Program Files\\SumatraPDF\\SumatraPDF.exe';

    if (!agentToken) {
      console.error('Error: AGENT_TOKEN is required.');
      process.exit(1);
    }

    const wsUrl = backendUrl.replace(/^http/i, 'ws').replace(/\/+$/, '') + '/ws/print-agent';
    const envContent = [
      `AGENT_BACKEND_URL=${backendUrl}`,
      `AGENT_WS_URL=${wsUrl}`,
      `AGENT_CODE=${agentCode}`,
      `AGENT_TOKEN=${agentToken}`,
      `SUMATRA_PDF_PATH=${sumatraPath}`,
      `AGENT_POLL_INTERVAL_MS=4000`,
      `AGENT_HEARTBEAT_INTERVAL_MS=15000`,
      `AGENT_HEALTH_PORT=4100`,
    ].join('\n');

    const dest = path.resolve(__dirname, '../.env');
    fs.writeFileSync(dest, envContent);
    console.log(`Saved print-agent configuration to ${dest}`);
    console.log('Run "npm start" or install auto-start via print-agent/installer/install-startup-task.ps1');
  } finally {
    rl.close();
  }
}

run();

