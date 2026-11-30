import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';

/**
 * AES-256-GCM for sensitive columns. Layout: version(1) | iv(12) | tag(16) | ciphertext.
 * `aad` binds a ciphertext to its row (e.g. the user id), so it cannot be copied onto another row.
 */
export class CryptoBox {
  private static readonly VERSION = 1;
  private readonly key: Buffer;

  constructor(base64Key: string) {
    this.key = Buffer.from(base64Key, 'base64');
    if (this.key.length !== 32) throw new Error('CryptoBox key must be 32 bytes');
  }

  seal(plaintext: string, aad: string): Buffer {
    const iv = randomBytes(12);
    const c = createCipheriv('aes-256-gcm', this.key, iv);
    c.setAAD(Buffer.from(aad));
    const body = Buffer.concat([c.update(plaintext, 'utf8'), c.final()]);
    return Buffer.concat([Buffer.from([CryptoBox.VERSION]), iv, c.getAuthTag(), body]);
  }

  open(sealed: Uint8Array, aad: string): string {
    const buf = Buffer.from(sealed);
    if (buf[0] !== CryptoBox.VERSION) throw new Error('Unknown ciphertext version');
    const d = createDecipheriv('aes-256-gcm', this.key, buf.subarray(1, 13));
    d.setAAD(Buffer.from(aad));
    d.setAuthTag(buf.subarray(13, 29));
    return Buffer.concat([d.update(buf.subarray(29)), d.final()]).toString('utf8');
  }
}
