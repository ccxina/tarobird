import { lstat, readFile } from 'node:fs/promises';
import path from 'node:path';

const webGuideLinks = [
  ['README.md', 'docs/client/web-client.md'],
  ['README.zh-CN.md', 'docs/client/web-client.zh-CN.md'],
  ['docs/client/web-client.md', 'host-deployment.md', 'vps-relay-manual.md'],
  ['docs/client/web-client.zh-CN.md', 'host-deployment.md', 'vps-relay-manual.zh-CN.md'],
];

// Read the shipped documentation so a source file cannot mask a missing target.
export async function verifyWebGuideLinks(root) {
  for (const [source, ...targets] of webGuideLinks) {
    const document = path.join(root, source);
    const text = await readFile(document, 'utf8');
    for (const target of targets) {
      const link = `${source} -> ${target}`;
      if (!text.includes(`](${target})`)) throw new Error(`Missing packaged Web guide link: ${link}`);
      const destination = path.join(path.dirname(document), target);
      const info = await lstat(destination).catch(error => {
        if (error.code !== 'ENOENT') throw error;
      });
      if (!info?.isFile()) throw new Error(`Missing packaged Web guide link target: ${link}`);
    }
  }
}
