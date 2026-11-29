const { createCipheriv, createDecipheriv, randomBytes } = require('node:crypto');

function key() {
  const value = process.env.VAULT_KEY || '';
  if (!/^[a-f0-9]{64}$/i.test(value)) throw new Error('VAULT_KEY must contain 32 hex-encoded bytes');
  return Buffer.from(value, 'hex');
}

function seal(value, name, kind) {
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', key(), iv);
  cipher.setAAD(Buffer.from(name + ':' + kind));
  const ciphertext = Buffer.concat([cipher.update(value, 'utf8'), cipher.final()]);
  return Buffer.concat([iv, cipher.getAuthTag(), ciphertext]).toString('base64');
}

function open({ name, kind, encrypted }) {
  const data = Buffer.from(encrypted, 'base64');
  const decipher = createDecipheriv('aes-256-gcm', key(), data.subarray(0, 12));
  decipher.setAAD(Buffer.from(name + ':' + kind));
  decipher.setAuthTag(data.subarray(12, 28));
  return Buffer.concat([decipher.update(data.subarray(28)), decipher.final()]).toString('utf8');
}

module.exports = { seal, open };
