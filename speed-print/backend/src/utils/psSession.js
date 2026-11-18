const { spawn } = require('child_process');
const crypto = require('crypto');

class PersistentPowerShellSession {
  constructor() {
    this.child = null;
    this.queue = Promise.resolve();
    this.activeReject = null;
  }

  _ensureProcess() {
    if (process.platform !== 'win32') {
      throw new Error('PersistentPowerShellSession is only supported on Windows');
    }
    if (this.child && !this.child.killed && this.child.exitCode === null) {
      return this.child;
    }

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
    this.stderrRing = '';
    child.stderr.on('data', (chunk) => {
      // Continuously drain stderr so Windows anonymous pipe buffer never fills and deadlocks powershell.exe
      this.stderrRing = (this.stderrRing + String(chunk || '')).slice(-4096);
    });
    child.stdin.on('error', () => {
      // Handled via exit/error listeners or write catch (prevents unhandled EPIPE crash)
    });
    child.stdin.write(
      "[Console]::OutputEncoding = [System.Text.Encoding]::UTF8; $ProgressPreference = 'SilentlyContinue'\r\n"
    );

    child.on('exit', () => {
      if (this.child === child) {
        this.child = null;
        if (this.activeReject) {
          const reject = this.activeReject;
          this.activeReject = null;
          reject(new Error('PowerShell worker session exited unexpectedly'));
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

    if (child.unref) child.unref();
    this.child = child;
    return child;
  }

  _killCurrentProcess() {
    if (this.child) {
      try {
        this.child.kill('SIGKILL');
      } catch {
        // Ignore
      }
      this.child = null;
    }
  }

  run(psScript, timeoutMs = 15000) {
    if (process.platform !== 'win32') {
      return Promise.resolve('');
    }
    const exec = async () => this._runSingle(psScript, timeoutMs);
    const next = this.queue.then(exec, exec);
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
    this._killCurrentProcess();
  }
}

const defaultSession = new PersistentPowerShellSession();

module.exports = {
  PersistentPowerShellSession,
  runPowerShell: (script, timeoutMs) => defaultSession.run(script, timeoutMs),
  stopPowerShellSession: () => defaultSession.stop(),
};

