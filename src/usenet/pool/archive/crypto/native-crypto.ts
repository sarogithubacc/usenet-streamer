import { createDecipheriv } from 'node:crypto';

export default {
  aesCbcDecrypt(key: Buffer, iv: Buffer, data: Buffer): void {
    const decipher = createDecipheriv(`aes-${key.length * 8}-cbc`, key, iv);
    decipher.setAutoPadding(false);
    const dec = Buffer.concat([decipher.update(data), decipher.final()]);
    dec.copy(data);
  },
};
