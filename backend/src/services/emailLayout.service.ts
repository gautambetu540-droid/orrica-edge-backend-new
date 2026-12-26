export interface EmailLayoutOptions {
  contentHtml: string;
  preheader?: string;
  title?: string;
}

export function escapeEmailText(value: string) {
  return value.replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;').replace(/"/g,'&quot;').replace(/'/g,'&#39;');
}

// Old templates can contain their own signature in a paragraph, separate
// paragraphs or a table cell. Match branded sign-offs only, never arbitrary
// text after "Regards" (it may contain instructions or a personal signature).
const teamName = /^(?:(?:the|team) )?orrica edge(?: llp)?(?: (?:talent solutions|talent & advisory|administration|recruitment|enterprise talent desk))?(?: team)?[.,]?$/i;
const signOff = /^(?:(?:warm|best|kind) )?regards\s*[,!]?$/i;
const inlineSignOff = /^(?:(?:warm|best|kind) )?regards[,!]\s*(.+)$/i;
const site = /^(?:https?:\/\/)?(?:www\.)?orricaedge\.com\/?$/i;
const helpLine = /^need help\? info@orricaedge\.com\s*·\s*privacy policy$/i;

export function withoutLegacySignature(source: string): string {
  if (!/regards/i.test(source)) return source;
  const parts = source.split(/(<[^>]+>|\r?\n)/g);
  const lines: { text: string; indices: number[] }[] = [];
  let line = { text: '', indices: [] as number[] };
  const flush = () => {
    line.text = line.text.replace(/&nbsp;|&#160;|&#xa0;/gi, ' ').replace(/&amp;/gi, '&')
      .replace(/&middot;|&#183;/gi, '·').replace(/\s+/g, ' ').trim();
    if (line.text) lines.push(line);
    line = { text: '', indices: [] };
  };
  parts.forEach((part, index) => {
    if (/^(?:\r?\n|<\/?(?:br|p|div|td|tr|footer|section|hr)\b)/i.test(part)) flush();
    else if (part && !part.startsWith('<')) {
      line.text += part;
      line.indices.push(index);
    }
  });
  flush();
  let removed = false;
  for (let i = 0; i < lines.length; i++) {
    const current = lines[i].text;
    let end = i;
    if (signOff.test(current) && teamName.test(lines[i + 1]?.text || '')) end++;
    else if (!teamName.test(current.match(inlineSignOff)?.[1] || '')) continue;
    removed = true;
    if (site.test(lines[end + 1]?.text || '')) end++;
    if (helpLine.test(lines[end + 1]?.text || '')) end++;
    const start = lines[i].indices[0];
    const last = lines[end].indices.at(-1)!;
    for (let j = start; j <= last; j++) {
      if (!parts[j].startsWith('<') || /^<br\b/i.test(parts[j])) parts[j] = '';
    }
    i = end;
  }
  if (!removed) return source;
  // Remove the emptied inline wrappers first, then their enclosing paragraphs.
  return parts.join('')
    .replace(/<(a|span|strong|b|em|font)\b[^>]*>\s*<\/\1>/gi, '')
    .replace(/<(p|div)\b[^>]*>\s*<\/\1>/gi, '');
}

const panel = 'background:#fff7f8;border:1px solid #efd4d9;border-radius:6px;padding:13px;margin:18px 0';
const typography: Record<string, string> = {
  h1: 'margin:14px 0 8px;font-size:20px;line-height:25px;font-weight:700;color:#080808',
  h3: 'margin:0 0 9px;border-left:2px solid #d7840f;padding-left:10px;color:#a95b00;font-size:10.5px;line-height:14px',
  a: 'color:#0068cc;text-decoration:none;font-weight:700;overflow-wrap:anywhere',
  p: 'margin:0 0 10px',
  table: 'width:100%;border-collapse:collapse;table-layout:fixed',
  td: 'padding:3px 0;vertical-align:top;overflow-wrap:anywhere',
  ul: 'padding-left:18px;margin:6px 0',
  li: 'margin:0 0 5px',
};
typography.h2 = typography.h1;

// Normalize the old inline styles in saved templates as well as system defaults.
// Only change presentation attributes. Keep destinations, data and conditional markup.
function compactBody(html: string): string {
  const fragment = html.match(/<body\b[^>]*>([\s\S]*?)<\/body>/i)?.[1] ?? html;
  return fragment.replace(/<(h[123]|p|a|table|td|div|ul|li|strong|span|code)\b((?:[^"'<>]|"[^"]*"|'[^']*')*)>/gi,
    (_, tag: string, attrs: string) => {
      const name = tag.toLowerCase();
      const old = attrs.match(/\sstyle\s*=\s*(?:"([^"]*)"|'([^']*)')/i);
      const css = old?.[1] || old?.[2] || '';
      const rest = old ? attrs.replace(old[0], '') : attrs;
      let style = typography[name] || '';
      if (name === 'div') {
        if (/background(?:-color)?:|class="(?:details|summary-box|notice)"/i.test(css + rest)) style = panel;
        else if (/letter-spacing:6px/.test(css)) style = 'font-weight:700;font-size:20px;line-height:26px;letter-spacing:3px';
        else if (rest.includes('message-box')) style = 'white-space:pre-wrap;margin:8px 0';
        else style = 'margin:5px 0';
      }
      if (name === 'td' && (/width:\s*\d+px/.test(css) || rest.includes('class="label"'))) style += ';width:32%;color:#686164';
      if (name === 'p' && css.includes('margin:4px')) style = 'margin:4px 0';
      if (name === 'a' && /background|inline-block/.test(css)) style += ';display:inline-block;margin:4px 12px 4px 0';
      if (/white-space:pre-line/.test(css)) style += ';white-space:pre-line';
      return '<' + tag + rest + (style ? ' style="' + style + '"' : '') + '>';
    });
}

// Keep the export stable for callers using the previous layout.
export const wrapWithSkyBlueLayout = (options: EmailLayoutOptions | string): string => {
  const { contentHtml, preheader = '', title = 'Orrica Edge' } =
    typeof options === 'string' ? { contentHtml: options } : options;
  const body = compactBody(contentHtml);
  return `<!DOCTYPE html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>${escapeEmailText(title)}</title>
<style>
@import url('https://fonts.googleapis.com/css2?family=Lato:wght@400;700&display=swap');
@media screen and (max-width:480px){.inset{padding:14px 10px!important}.label{width:92px!important}.copy,.copy td,.copy p,.copy li,.copy a{font-size:14px!important;line-height:20px!important}}
</style></head>
<body style="margin:0;background:#fff;color:#101010">
<div style="display:none;max-height:0;overflow:hidden">${escapeEmailText(preheader)}</div>
<table role="presentation" cellpadding="0" cellspacing="0" width="100%"><tr><td class="inset" style="padding:18px 22px" align="left">
<!--[if mso]><table role="presentation" width="550"><tr><td><![endif]-->
<table role="presentation" cellspacing="0" cellpadding="0" width="100%" style="max-width:550px;table-layout:fixed"><tr><td class="copy" style="font:11.5px/16px Lato,'Segoe UI',Arial,sans-serif;color:#101010;overflow-wrap:anywhere">
<a href="https://www.orricaedge.com/"><img width="92" src="https://www.orricaedge.com/icons/orrica-mail.png" alt="Orrica Edge" style="display:block;border:0;height:auto;color:#154a8a;font-size:15px;font-weight:bold"></a>
${body}
<p style="margin:0;line-height:19px"><span style="font-size:10.5px">Regards,</span><br>The Orrica Edge Team<br><a href="https://www.orricaedge.com" style="color:#0068cc;text-decoration:none;font-size:10.5px">www.orricaedge.com</a></p>
<p style="font-size:10.5px;color:#666;margin:6px 0">Need help? <a style="color:#0068cc" href="mailto:info@orricaedge.com">info@orricaedge.com</a> &nbsp; &middot; &nbsp; <a style="color:#0068cc" href="https://www.orricaedge.com/privacy">Privacy policy</a></p>
<table aria-hidden="true" role="presentation" width="100%" cellspacing="0" cellpadding="0" style="margin-top:20px;border-bottom:2px solid #d63836"><tr><td align="center" style="padding:12px 0 16px;color:#dedfe2;font:30px/40px 'Segoe UI Symbol',Arial,sans-serif">&#9678; &nbsp; &#183; &#183; &nbsp; &#9993; &nbsp; &#183; &#183; &nbsp; &#9745; &nbsp; &#183; &#183; &nbsp; &#9734;</td></tr></table>
</td></tr></table>
<!--[if mso]></td></tr></table><![endif]-->
</td></tr></table></body></html>`;
};
