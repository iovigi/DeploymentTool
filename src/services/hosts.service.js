const { createHash } = require('node:crypto');
const { isIP } = require('node:net');
const { hostsSave } = require('./network.validation');

const start = '# BEGIN DeploymentTool managed hosts';
const stop = '# END DeploymentTool managed hosts';
const linePattern = /^\s*([^\s#]+)\s+([^#]+)(?:#.*)?$/;

function decode(buffer) {
  if (buffer.includes(0) || buffer.length > 256 * 1024) throw new Error('Unsupported hosts file encoding or size');
  return buffer.toString('latin1');
}

function parse(buffer) {
  const source = decode(buffer);
  const lines = source.split(/\r?\n/);
  const section = { start: -1, stop: -1 };
  const external = [];
  const managed = [];
  for (let i = 0; i < lines.length; i++) {
    const value = lines[i].replace(/^\xEF\xBB\xBF/, '').trim();
    if (value === start) {
      if (section.start !== -1) throw new Error('Duplicate DeploymentTool hosts section');
      section.start = i;
    } else if (value === stop) {
      if (section.start === -1 || section.stop !== -1) throw new Error('Invalid DeploymentTool hosts section');
      section.stop = i;
    } else {
      const entry = linePattern.exec(value);
      if (entry && isIP(entry[1])) {
        const items = section.start !== -1 && section.stop === -1 ? managed : external;
        for (const hostname of entry[2].trim().split(/\s+/)) items.push({ ip: entry[1], hostname });
      }
    }
  }
  if (section.start !== -1 && section.stop === -1) throw new Error('Missing end marker in DeploymentTool hosts section');
  return {
    external, managed, section,
    revision: createHash('sha256').update(buffer).digest('hex'),
    newline: source.includes('\r\n') ? '\r\n' : '\n',
  };
}

function replace(buffer, input) {
  const { entries, revision } = hostsSave.parse(input);
  const current = parse(buffer);
  if (current.revision !== revision) throw new Error('The hosts file changed. Reload it before saving.');
  const names = new Set(current.external.map(entry => entry.hostname.toLowerCase().replace(/\.$/, '')));
  for (const entry of entries) {
    if (names.has(entry.hostname) || entry.hostname === 'localhost' || entry.hostname.endsWith('.localhost')) {
      throw new Error('The hosts file already has a system or manual mapping for ' + entry.hostname);
    }
  }

  const source = buffer.toString('latin1');
  const { newline, section } = current;
  const managed = entries.length ? [start, ...entries.map(entry => entry.ip + '\t' + entry.hostname), stop, ''].join(newline) : '';
  if (section.start === -1) {
    if (!managed) return buffer;
    const prefix = source.length && source !== '\xEF\xBB\xBF' && !source.endsWith('\n') ? source + newline : source;
    return Buffer.from(prefix + managed, 'latin1');
  }
  // Preserve the original bytes before and after the managed section, including mixed line endings.
  const lines = source.match(/[^\n]*\n|[^\n]+$/g) || [];
  let before = lines.slice(0, section.start).join('');
  if (section.start === 0 && source.startsWith('\xEF\xBB\xBF')) before = '\xEF\xBB\xBF';
  const after = lines.slice(section.stop + 1).join('');
  return Buffer.from(before + managed + after, 'latin1');
}

module.exports = { parse, replace };
