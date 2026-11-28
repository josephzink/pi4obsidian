import { describe, expect, it } from 'vitest';
import { renderChatMarkdown } from '../src/markdown';

// The chat's display adapter: assert user-visible HTML, not parser internals.
describe('聊天 Markdown 展示', () => {
  it('普通 Markdown 与 Vault 笔记链接仍可阅读', () => {
    const html = renderChatMarkdown('**整理结果**\n\n[[笔记/日常#总结|查看总结]]');
    expect(html).toContain('<strong>整理结果</strong>');
    expect(html).toContain('data-pi-note="笔记/日常#总结"');
    expect(html).toContain('查看总结</a>');
  });
  it('不执行 HTML、脚本代码块或自动加载远程图片', () => {
    const html = renderChatMarkdown('<script>alert(1)</script>\n\n```dataviewjs\nwindow.evil = true\n```\n\n![远程](https://example.com/private)');
    expect(html).not.toContain('<script>');
    expect(html).not.toContain('<img');
    expect(html).toContain('<code class="language-dataviewjs">');
    expect(html).toContain('window.evil = true');
  });
  it('不生成危险协议或能逃逸属性的笔记链接', () => {
    const html = renderChatMarkdown('[运行](javascript:alert(1)) [[javascript:alert(1)]] [[笔记" onmouseover="evil|查看]]');
    expect(html).not.toContain('href="javascript:');
    expect(html).not.toContain('data-pi-note="javascript:');
    expect(html).not.toContain('" onmouseover="');
  });
});
