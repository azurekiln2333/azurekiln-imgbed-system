// Copied snippets cross a second rendering boundary outside this Vue app.
// Build them from canonical media URLs, never from API-provided markup.
const singleLine = value => String(value ?? '').replace(/[\u0000-\u001f\u007f]/g, ' ')
const escapeHtml = value => singleLine(value).replace(/[&<>"']/g, char => ({
  '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'
})[char])
const escapeMarkdown = value => singleLine(value).replace(/[\\`*_{}\[\]()#+.!|<>~&]/g, '\\$&')

export function buildImageSnippets(url, name = '') {
  let safeUrl = ''
  try {
    const parsed = new URL(url)
    if (!['https:', 'http:'].includes(parsed.protocol) || parsed.username || parsed.password) throw new Error('Unsafe URL')
    // URL() leaves some Markdown/BBCode delimiters intact; encode these too.
    safeUrl = parsed.href.replace(/[!'()*\[\]<>`\\]/g, char => `%${char.charCodeAt(0).toString(16).toUpperCase()}`)
  } catch { /* Never emit active or malformed URL schemes into copied markup. */ }
  if (!safeUrl) return { url: '', markdown: '', html: '', bbcode: '' }
  return {
    url: safeUrl,
    markdown: `![${escapeMarkdown(name)}](${safeUrl})`,
    html: `<img src="${escapeHtml(safeUrl)}" alt="${escapeHtml(name)}" />`,
    bbcode: `[img]${safeUrl}[/img]`
  }
}
