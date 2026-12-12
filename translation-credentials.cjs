const path = require('node:path');
const { execFileSync } = require('node:child_process');

function translationCredentials(provider, mode, input) {
  try {
    const result = execFileSync('powershell.exe', [
      '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File',
      path.join(__dirname, 'translation-credentials.ps1'), '-Mode', mode, '-Provider', provider,
    ], { input, encoding: 'utf8', windowsHide: true, timeout: 6000, stdio: ['pipe', 'pipe', 'ignore'] });
    return result.trim() ? JSON.parse(result) : null;
  } catch {
    throw Error('无法读写本机的翻译凭证');
  }
}

module.exports = { translationCredentials };
