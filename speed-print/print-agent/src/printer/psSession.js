const { spawn } = require('child_process');
const crypto = require('crypto');

const MAX_STDERR_BUFFER_CHARS = 16384;

class PersistentPowerShellSession {
  constructor() {
    this.child = null;
    this.queue = Promise.resolve();
    this.activeReject = null;
    this.disposed = false;
    this.stderrChunks = [];
    this.stderrLength = 0;
  }

  _appendStderr(chunk) {
    const text = String(chunk || '');
    if (!text) return;
    this.stderrChunks.push(text);
    this.stderrLength += text.length;
    while (this.stderrLength > MAX_STDERR_BUFFER_CHARS && this.stderrChunks.length > 1) {
      const removed = this.stderrChunks.shift();
      this.stderrLength -= removed.length;
    }
    if (this.stderrLength > MAX_STDERR_BUFFER_CHARS && this.stderrChunks.length === 1) {
      this.stderrChunks[0] = this.stderrChunks[0].slice(-MAX_STDERR_BUFFER_CHARS);
      this.stderrLength = this.stderrChunks[0].length;
    }
  }

  getRecentStderr() {
    return this.stderrChunks.join('').trim();
  }

  _ensureProcess() {
    if (process.platform !== 'win32') {
      throw new Error('PersistentPowerShellSession is only supported on Windows');
    }
    if (this.child && !this.child.killed && this.child.exitCode === null) {
      return this.child;
    }

    this.disposed = false;
    this.stderrChunks = [];
    this.stderrLength = 0;

    const child = spawn(
      'powershell.exe',
      ['-NoProfile', '-NonInteractive', '-NoLogo', '-ExecutionPolicy', 'Bypass', '-Command', '-'],
      {
        stdio: ['pipe', 'pipe', 'pipe'],
        windowsHide: true,
      }
    );

    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');

    // Continuously drain stderr into a bounded ring buffer to prevent Windows pipe buffer deadlocks
    child.stderr.on('data', (chunk) => {
      this._appendStderr(chunk);
    });

    child.stdin.on('error', () => {
      // Handled via exit/error listeners or write catch
    });

    // Initialize UTF-8 console output once per session
    child.stdin.write(
      "[Console]::OutputEncoding = [System.Text.Encoding]::UTF8; $ProgressPreference = 'SilentlyContinue'\r\n"
    );

    child.on('exit', () => {
      if (this.child === child) {
        this.child = null;
        if (this.activeReject) {
          const reject = this.activeReject;
          this.activeReject = null;
          const recentErr = this.getRecentStderr();
          const suffix = recentErr ? `: ${recentErr.slice(-300)}` : '';
          reject(new Error(`PowerShell worker session exited unexpectedly${suffix}`));
        }
      }
    });

    child.on('error', (err) => {
      if (this.child === child) {
        this.child = null;
        if (this.activeReject) {
          const reject = this.activeReject;
          this.activeReject = null;
          reject(err);
        }
      }
    });

    this.child = child;
    return child;
  }

  _killCurrentProcess() {
    if (this.child) {
      try {
        this.child.kill('SIGKILL');
      } catch {
        // Ignore kill error
      }
      this.child = null;
    }
  }

  run(psScript, timeoutMs = 12000) {
    if (process.platform !== 'win32') {
      return Promise.resolve('');
    }
    const exec = async () => this._runSingle(psScript, timeoutMs);
    const next = this.queue.then(exec, exec);
    // Keep queue alive even when an individual command fails
    this.queue = next.catch(() => {});
    return next;
  }

  _runSingle(psScript, timeoutMs) {
    return new Promise((resolve, reject) => {
      const child = this._ensureProcess();
      const token = crypto.randomBytes(8).toString('hex');
      const marker = `__SP_PS_DONE_${token}__`;
      const errPrefix = `__SP_PS_ERR_${token}__:`;

      let stdoutBuf = '';
      let settled = false;
      let timer = null;

      const cleanup = () => {
        if (timer) clearTimeout(timer);
        child.stdout.removeListener('data', onData);
        if (this.activeReject === failWith) {
          this.activeReject = null;
        }
      };

      const failWith = (err) => {
        if (settled) return;
        settled = true;
        cleanup();
        reject(err);
      };

      this.activeReject = failWith;

      const onData = (chunk) => {
        stdoutBuf += chunk;
        const markerIdx = stdoutBuf.indexOf(marker);
        if (markerIdx === -1) return;

        settled = true;
        cleanup();

        const rawOutput = stdoutBuf.slice(0, markerIdx).trim();
        if (rawOutput.includes(errPrefix)) {
          const errIdx = rawOutput.indexOf(errPrefix);
          const msg = rawOutput.slice(errIdx + errPrefix.length).trim();
          reject(new Error(msg || 'PowerShell script failed'));
          return;
        }
        resolve(rawOutput);
      };

      child.stdout.on('data', onData);

      timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        cleanup();
        this._killCurrentProcess();
        reject(new Error(`PowerShell command timed out after ${timeoutMs}ms`));
      }, timeoutMs);
      if (timer.unref) timer.unref();

      const b64 = Buffer.from(String(psScript || ''), 'utf8').toString('base64');
      const envelope =
        `try { ` +
        `$__spCode = [System.Text.Encoding]::UTF8.GetString([System.Convert]::FromBase64String('${b64}')); ` +
        `& ([scriptblock]::Create($__spCode)) ` +
        `} catch { ` +
        `[Console]::Out.WriteLine('${errPrefix}' + $_.Exception.Message) ` +
        `} finally { ` +
        `[Console]::Out.WriteLine('${marker}') ` +
        `}\r\n`;

      try {
        child.stdin.write(envelope);
      } catch (err) {
        this._killCurrentProcess();
        failWith(err);
      }
    });
  }

  stop() {
    this.disposed = true;
    this._killCurrentProcess();
  }
}

const defaultSession = new PersistentPowerShellSession();

module.exports = {
  PersistentPowerShellSession,
  runPowerShell: (script, timeoutMs) => defaultSession.run(script, timeoutMs),
  stopPowerShellSession: () => defaultSession.stop(),
};

