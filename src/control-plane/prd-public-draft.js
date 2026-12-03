import { chromium } from 'playwright';
import { cloudSheetTarget } from '../shared/feishu-cloud-sheet.js';

const platformHosts = /(?:^|\.)(?:feishu\.cn|larksuite\.com|feishucdn\.com|larksuitecdn\.com|byteimg\.com)$/;
const normalize = text => text.replace(/[\s\u200b\ufeff]/gu, '');

export async function verifyPublicPrdDraft(url, doc) {
  const target = cloudSheetTarget(url);
  if (!['wiki', 'docx'].includes(target?.kind)) return null;
  const canonical = new URL('/' + target.kind + '/' + target.token, url).href;
  const browser = await chromium.launch({ headless: true });
  try {
    const context = await browser.newContext({ serviceWorkers: 'block', acceptDownloads: false });
    await context.routeWebSocket('**/*', socket => socket.close());
    await context.route('**/*', route => {
      const request = route.request();
      const destination = new URL(request.url());
      const allowed = destination.protocol === 'https:' && platformHosts.test(destination.hostname)
        && request.method() === 'GET' && (!request.isNavigationRequest() || request.url() === canonical);
      return allowed ? route.continue() : route.abort();
    });
    const page = await context.newPage();
    const response = await page.goto(canonical, { waitUntil: 'domcontentloaded', timeout: 15_000 });
    if (!response?.ok() || page.url() !== canonical) return null;
    await page.getByRole('button', { name: /^(?:登录\s*\/\s*注册|Log in|Sign in)$/i }).first().waitFor({ timeout: 12_000 });
    const lines = new Set(doc.content.split('\n').map(normalize).filter(Boolean));
    const imageTokens = new Set();
    const images = doc.blocks.filter(block => block.block_type === 27);
    const surface = page.locator('.bear-web-x-container');
    const deadline = Date.now() + 12_000;
    while (Date.now() < deadline) {
      const view = await surface.evaluate(element => ({
        text: element.innerText,
        atEnd: element.scrollTop + element.clientHeight >= element.scrollHeight - 2,
        images: [...element.querySelectorAll('img')].filter(image => image.complete && image.naturalWidth > 0)
          .map(image => image.currentSrc),
      }), undefined, { timeout: 2_000 });
      const visible = normalize(view.text);
      for (const line of lines) if (visible.includes(line)) lines.delete(line);
      for (const src of view.images) {
        const imageUrl = new URL(src, canonical);
        if (imageUrl.protocol !== 'https:' || !platformHosts.test(imageUrl.hostname)) continue;
        const identifiers = [...imageUrl.pathname.split('/'), ...imageUrl.searchParams.values()];
        for (const { image } of images) {
          if (image?.token && identifiers.includes(image.token)) imageTokens.add(image.token);
        }
      }
      if (view.atEnd) break;
      await surface.evaluate(async element => {
        element.scrollTop += Math.floor(element.clientHeight * 0.75);
        await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
      }, undefined, { timeout: 2_000 });
    }
    // Require matching document text beyond the anonymous landing-page title or preview.
    return doc.content.trim() && !lines.size && page.url() === canonical ? { imageTokens } : null;
  } finally {
    await browser.close();
  }
}
