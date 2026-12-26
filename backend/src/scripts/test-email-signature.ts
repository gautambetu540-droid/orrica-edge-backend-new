import assert from 'node:assert/strict';
import { withoutLegacySignature, wrapWithSkyBlueLayout } from '../services/emailLayout.service';

const main = '<p>Check your interview details.</p><a href="https://example.com/invite">View invitation</a>';
const old = '<p>Regards,<br/><strong>Orrica Edge Talent Solutions Team</strong></p>';
const current = '<div>Regards,<br>The Orrica Edge Team<br><a href="https://www.orricaedge.com/">www.orricaedge.com</a></div>';
const help = '<p>Need help? <a href="mailto:info@orricaedge.com">info@orricaedge.com</a> &nbsp; &middot; &nbsp; <a href="/privacy">Privacy policy</a></p>';
for (const signature of [
  '', old, old + current + help, '<p>Warm regards,</p><p>Team Orrica Edge LLP</p>',
  '<div>Best regards, Orrica Edge Administration Team</div>',
  '\nRegards,\nOrrica Edge Talent Solutions Team', '<p>Regards,<br>Orrica&nbsp;Edge Team</p>',
]) {
  const body = withoutLegacySignature(main + signature + '<p>Keep these instructions.</p>');
  assert.ok(body.includes(main) && body.includes('Keep these instructions.'));
  const html = wrapWithSkyBlueLayout(body);
  for (const pattern of [/Regards,/gi, /The Orrica Edge Team/g, /Need help\?/g, /Privacy policy/g]) {
    assert.equal(html.match(pattern)?.length, 1, signature);
  }
  assert.ok(!html.includes('Talent Solutions Team'));
}

for (const content of ['<p>Regards,<br>Rahul Sharma</p>', '<p>In regards to your application</p>', main]) {
  assert.equal(withoutLegacySignature(content), content);
}
