const { spawn } = require('child_process');
const os = require('os');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

function runScript({ type, content, onData, onError, onClose }) {
  const tmpDir = os.tmpdir();
  const id = crypto.randomBytes(8).toString('hex');
  const ext = type === 'batch' ? '.bat' : '.ps1';
  const tmpFile = path.join(tmpDir, `dt_script_${id}${ext}`);

  fs.writeFileSync(tmpFile, content, 'utf8');

  let proc;
  if (type === 'batch') {
    proc = spawn('cmd.exe', ['/c', tmpFile], { windowsHide: true });
  } else {
    proc = spawn('powershell.exe', [
      '-NonInteractive',
      '-NoProfile',
      '-ExecutionPolicy',
      'Bypass',
      '-File',
      tmpFile,
    ], { windowsHide: true });
  }

  proc.stdout.on('data', (chunk) => onData(chunk.toString()));
  proc.stderr.on('data', (chunk) => onError(chunk.toString()));
  proc.on('close', (code) => {
    try { fs.unlinkSync(tmpFile); } catch {}
    onClose(code);
  });

  return proc;
}

module.exports = { runScript };
