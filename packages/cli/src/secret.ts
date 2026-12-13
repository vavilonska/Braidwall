import { stdin, stderr } from 'node:process';

export async function secret(variable: string, label: string) {
  const value = process.env[variable];
  if (value !== undefined) {
    if (!value) throw new Error(`${variable} is empty.`);
    return value;
  }
  const interactive = stdin.isTTY;
  let text = '';
  stdin.setEncoding('utf8');
  if (interactive) {
    stderr.write(`${label} (hidden): `);
    stdin.setRawMode(true);
  }
  try {
    outer: for await (const chunk of stdin.iterator({ destroyOnReturn: false })) {
      for (const char of chunk as string) {
        if (char === '\n' || char === '\r') break outer;
        if (char === '\x03' || char === '\x04') throw new Error('Cancelled.');
        if (interactive && (char === '\x7f' || char === '\b')) text = text.slice(0, -1);
        else text += char;
        if (text.length > 4096) throw new Error('Input too long.');
      }
    }
  } finally {
    stdin.pause();
    if (interactive) {
      stdin.setRawMode(false);
      stderr.write('\n');
    }
  }
  if (!text) throw new Error(`Supply ${variable} or use stdin.`);
  return text;
}
