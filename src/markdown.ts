import MarkdownIt from 'markdown-it';

// Do not use Obsidian's executable Markdown post-processors on model output.
const markdown = new MarkdownIt({ html: false, linkify: true, breaks: true });
const defaultValidate = markdown.validateLink;
markdown.validateLink = (url: string) => defaultValidate(url)
  && !/[\u0000-\u001f\u007f]/.test(url)
  && (!/^[a-z][a-z0-9+.-]*:/i.test(url) || /^(https?:|mailto:)/i.test(url))
  && !url.startsWith('//');

markdown.inline.ruler.before('link', 'pi-note', (state, silent) => {
  if (!state.src.startsWith('[[', state.pos)) return false;
  const end = state.src.indexOf(']]', state.pos + 2);
  if (end === -1) return false;
  const [rawTarget = '', ...alias] = state.src.slice(state.pos + 2, end).split('|');
  const target = rawTarget.trim();
  if (!target || /^[a-z][a-z0-9+.-]*:/i.test(target) || /[\r\n\u0000]/.test(target)) return false;
  if (!silent) {
    const token = state.push('pi_note', '', 0);
    token.content = alias.length ? alias.join('|') : target;
    token.meta = { target };
  }
  state.pos = end + 2;
  return true;
});
markdown.renderer.rules.pi_note = (tokens, index) => {
  const token = tokens[index]!;
  const escape = markdown.utils.escapeHtml;
  return `<a class="internal-link" href="#" data-pi-note="${escape(String(token.meta?.target))}">${escape(token.content)}</a>`;
};
// Images remain explicit user-clickable links: no implicit remote request or embed.
markdown.renderer.rules.image = (tokens, index) => {
  const token = tokens[index]!;
  const url = String(token.attrGet('src') ?? '');
  const escape = markdown.utils.escapeHtml;
  return markdown.validateLink(url) ? `<a href="${escape(url)}" rel="noreferrer noopener">图片：${escape(token.content || url)}</a>` : escape(token.content);
};
const linkOpen = markdown.renderer.rules.link_open;
markdown.renderer.rules.link_open = (tokens, index, options, env, renderer) => {
  tokens[index]!.attrSet('rel', 'noreferrer noopener');
  return linkOpen ? linkOpen(tokens, index, options, env, renderer) : renderer.renderToken(tokens, index, options);
};

export function renderChatMarkdown(text: string): string { return markdown.render(text); }
