export interface EmailLayoutOptions {
  contentHtml: string;
  preheader?: string;
  title?: string;
}

export function escapeEmailText(value: string) {
  return value.replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;').replace(/"/g,'&quot;').replace(/'/g,'&#39;');
}

// Retain the existing export for transactional mail callers.
export const wrapWithSkyBlueLayout = (options: EmailLayoutOptions | string): string => {
  const {contentHtml, preheader = '', title = 'Orrica Edge'} =
    typeof options === 'string' ? {contentHtml: options} : options;
  return `<!DOCTYPE html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>${escapeEmailText(title)}</title>
<style>
body{margin:0}a{color:#1552ad}
@media(max-width:520px){.letter{padding:20px 14px!important;font-size:15px!important}.brand{width:126px!important}}
</style></head>
<body style="margin:0;background:#fff;color:#18283e">
<div style="display:none;max-height:0;overflow:hidden;mso-hide:all">${escapeEmailText(preheader)}</div>
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="max-width:660px;table-layout:fixed">
<tr><td class="letter" style="padding:30px 24px;font:16px/1.55 Arial,Helvetica,sans-serif;overflow-wrap:anywhere;text-align:left">
<a href="https://www.orricaedge.com/"><img class="brand" width="150" src="https://www.orricaedge.com/icons/orrica-mail.png" alt="Orrica Edge" style="border:0;display:block;height:auto;margin-bottom:24px"></a>
${contentHtml}
<p style="margin:24px 0 12px">Regards,<br><strong>Orrica Edge LLP</strong><br><a href="https://www.orricaedge.com/">www.orricaedge.com</a></p>
<p style="border-top:1px solid #d7e2ef;padding-top:14px;color:#52657c;font-size:13px">Need help? <a href="mailto:info@orricaedge.com">info@orricaedge.com</a><br><a href="https://www.orricaedge.com/privacy">Privacy policy</a></p>
</td></tr></table></body></html>`;
};
