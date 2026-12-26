import { wrapWithSkyBlueLayout } from './emailLayout.service';
import { Resend } from 'resend';
import { config } from '../config';

const resendApiKey = config.email.resendApiKey || process.env.RESEND_API_KEY || '';
const resend = resendApiKey ? new Resend(resendApiKey) : null;

export const FORM_RECIPIENT_EMAIL =
  config.email.formRecipientEmail || process.env.FORM_RECIPIENT_EMAIL || 'sudhanshu@orricaedge.com';

export const FORM_CC_EMAIL = config.email.formCcEmail || process.env.FORM_CC_EMAIL || undefined;

export const RESEND_FROM_EMAIL = config.email.from;
export const MAIL_FROM = RESEND_FROM_EMAIL;

if (RESEND_FROM_EMAIL.includes('@orricaedge.com') && !RESEND_FROM_EMAIL.includes('@update.orricaedge.com')) {
  throw new Error(
    `[FATAL SENDER DOMAIN ERROR] Form email sender "${RESEND_FROM_EMAIL}" is blocked. Cannot send from root orricaedge.com; must use update.orricaedge.com.`
  );
}

export const RESPONSE_TIME_TEXT =
  config.email.responseTimeText || process.env.RESPONSE_TIME_TEXT || 'within 4 business hours';

/**
 * Escape HTML special characters in visitor text before interpolating into HTML emails.
 */
export const escapeHtml = (str: string | number | null | undefined): string => {
  if (str === null || str === undefined) return '';
  return String(str)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
};

/**
 * Strip CR and LF characters to prevent email header injection attacks.
 */
export const sanitizeHeader = (str: string | null | undefined): string => {
  if (!str) return '';
  return String(str).replace(/[\r\n]+/g, ' ').trim();
};

/**
 * Format timestamp in Indian Standard Time (IST).
 */
export const formatIstTimestamp = (date: Date = new Date()): string => {
  try {
    return date.toLocaleString('en-IN', {
      timeZone: 'Asia/Kolkata',
      dateStyle: 'medium',
      timeStyle: 'medium',
      hour12: true,
    }) + ' IST';
  } catch {
    return date.toISOString() + ' (UTC)';
  }
};

export interface ContactEmailData {
  fullName: string;
  email: string;
  phone: string;
  category: string;
  subject?: string;
  message: string;
  source?: string;
  sourcePageUrl?: string;
}

export interface EmployerEmailData {
  fullName: string;
  companyName: string;
  workEmail: string;
  phone: string;
  jobTitle: string;
  openings: number;
  location?: string;
  workMode?: string;
  jobType?: string;
  targetExperience?: string;
  additionalDetails?: string;
  source?: string;
  sourcePageUrl?: string;
}

/**
 * Send Contact Inquiry notification to Orrica Edge team + auto-reply to visitor.
 */
export const sendContactInquiryEmails = async (
  data: ContactEmailData
): Promise<{ messageId?: string; simulated: boolean }> => {
  const timestamp = formatIstTimestamp();
  const safeFullName = sanitizeHeader(data.fullName);
  const safeCategory = sanitizeHeader(data.category);
  const safeEmail = sanitizeHeader(data.email);
  const safeSubject = sanitizeHeader(data.subject);

  const teamSubject = `[Orrica Edge] New Inquiry - ${safeCategory} - ${safeFullName}`;

  const teamHtml = wrapWithSkyBlueLayout({ preheader: teamSubject, contentHtml: `
      <h1>New Website Inquiry</h1>
      <p>Submitted on ${escapeHtml(timestamp)}</p>
    
      <div class="details"><h3>Submission details</h3><table class="table">
        <tr>
          <td class="label">Inquiry Category</td>
          <td class="val"><strong>${escapeHtml(data.category)}</strong></td>
        </tr>
        <tr>
          <td class="label">Full Name</td>
          <td class="val"><strong>${escapeHtml(data.fullName)}</strong></td>
        </tr>
        <tr>
          <td class="label">Email Address</td>
          <td class="val"><a href="mailto:${escapeHtml(data.email)}">${escapeHtml(data.email)}</a></td>
        </tr>
        <tr>
          <td class="label">Phone Number</td>
          <td class="val"><a href="tel:${escapeHtml(data.phone)}">${escapeHtml(data.phone)}</a></td>
        </tr>
        ${data.subject ? `<tr><td class="label">Subject</td><td class="val">${escapeHtml(data.subject)}</td></tr>` : ''}
        <tr>
          <td class="label">Lead Source</td>
          <td class="val"><span class="source-tag">${escapeHtml(data.source || 'direct')}</span></td>
        </tr>
        ${data.sourcePageUrl ? `<tr><td class="label">Source Page</td><td class="val"><a href="${escapeHtml(data.sourcePageUrl)}">${escapeHtml(data.sourcePageUrl)}</a></td></tr>` : ''}
      </table></div>

      <p><strong>Message Content</strong></p>
      <div class="message-box">${escapeHtml(data.message)}</div>
  ` });

  const teamText = `
[ORRICA EDGE] NEW WEBSITE INQUIRY
----------------------------------------
Submitted: ${timestamp}
Category: ${data.category}
Name: ${data.fullName}
Email: ${data.email}
Phone: ${data.phone}
${data.subject ? `Subject: ${data.subject}\n` : ''}Source: ${data.source || 'direct'}
Source Page: ${data.sourcePageUrl || 'N/A'}

Message:
${data.message}
----------------------------------------
`;

  let messageId: string | undefined;
  let simulated = false;

  if (resend) {
    const response = await resend.emails.send({
      from: MAIL_FROM,
      to: [FORM_RECIPIENT_EMAIL],
      ...(FORM_CC_EMAIL ? { cc: [FORM_CC_EMAIL] } : {}),
      subject: teamSubject,
      html: teamHtml,
      text: teamText,
    });

    if (response.error) {
      throw new Error(`Resend provider error: ${response.error.message}`);
    }
    messageId = response.data?.id;
  } else {
    simulated = true;
    messageId = `sim-contact-${Date.now()}`;
    console.log(`[EMAIL SIMULATION - CONTACT INQUIRY] Dispatched to: ${FORM_RECIPIENT_EMAIL} | Subject: ${teamSubject}`);
  }

  // Auto-reply to visitor (non-blocking)
  sendVisitorContactAutoReply(data, safeFullName, safeEmail).catch((err) => {
    console.warn('[AUTO-REPLY WARNING] Failed to send contact auto-reply:', err?.message || err);
  });

  return { messageId, simulated };
};

/**
 * Send auto-reply to the visitor for contact form.
 */
const sendVisitorContactAutoReply = async (
  data: ContactEmailData,
  safeFullName: string,
  safeEmail: string
) => {
  if (!resend) return;

  const autoReplySubject = `Thank you for contacting Orrica Edge [Ref: Inquiry]`;
  const autoReplyHtml = wrapWithSkyBlueLayout({ preheader: autoReplySubject, contentHtml: `
      <h2>Orrica Edge &bull; Inquiry Received</h2>
    
      <p>Hello <strong>${escapeHtml(safeFullName)}</strong>,</p>
      <p>Thank you for reaching out to Orrica Edge. We have successfully received your inquiry regarding <strong>${escapeHtml(data.category)}</strong>.</p>
      <p>Our team will review your message and connect with you <strong>${escapeHtml(RESPONSE_TIME_TEXT)}</strong>.</p>
      
      <div class="summary-box">
        <strong>Summary of Your Submission:</strong><br/>
        Category: ${escapeHtml(data.category)}<br/>
        Phone: ${escapeHtml(data.phone)}<br/>
        ${data.subject ? `Subject: ${escapeHtml(data.subject)}<br/>` : ''}
      </div>

      <div class="notice">
        <strong>Important Notice:</strong> Orrica Edge never charges candidates any application, registration, or placement fees. All recruitment services for job seekers are 100% free.
      </div>
  ` });

  await resend.emails.send({
    from: MAIL_FROM,
    to: [safeEmail],
    subject: autoReplySubject,
    html: autoReplyHtml,
    text: `Hello ${safeFullName},\n\nThank you for reaching out to Orrica Edge. We have received your inquiry regarding ${data.category}.\n\nOur team will review your message and get back to you ${RESPONSE_TIME_TEXT}.\n\nImportant: Orrica Edge never charges candidates any application or placement fees.\n\nWarm regards,\nOrrica Edge Team\nhttps://www.orricaedge.com`,
  });
};

/**
 * Send Employer Requirement notification to Orrica Edge team + auto-reply to employer.
 */
export const sendEmployerRequirementEmails = async (
  data: EmployerEmailData
): Promise<{ messageId?: string; simulated: boolean }> => {
  const timestamp = formatIstTimestamp();
  const safeFullName = sanitizeHeader(data.fullName);
  const safeCompanyName = sanitizeHeader(data.companyName);
  const safeWorkEmail = sanitizeHeader(data.workEmail);
  const safeJobTitle = sanitizeHeader(data.jobTitle);

  const teamSubject = `[Orrica Edge] New Hiring Requirement - ${safeCompanyName} - ${safeJobTitle}`;

  const teamHtml = wrapWithSkyBlueLayout({ preheader: teamSubject, contentHtml: `
      <h1>New Hiring Mandate Requirement</h1>
      <p>Submitted on ${escapeHtml(timestamp)}</p>
    
      <div class="details"><h3>Submission details</h3><table class="table">
        <tr>
          <td class="label">Company Name</td>
          <td class="val"><strong>${escapeHtml(data.companyName)}</strong></td>
        </tr>
        <tr>
          <td class="label">Job Title / Role</td>
          <td class="val"><strong>${escapeHtml(data.jobTitle)}</strong></td>
        </tr>
        <tr>
          <td class="label">Target Openings</td>
          <td class="val"><strong>${escapeHtml(data.openings)} positions</strong></td>
        </tr>
        <tr>
          <td class="label">Contact Person</td>
          <td class="val">${escapeHtml(data.fullName)}</td>
        </tr>
        <tr>
          <td class="label">Work Email</td>
          <td class="val"><a href="mailto:${escapeHtml(data.workEmail)}">${escapeHtml(data.workEmail)}</a></td>
        </tr>
        <tr>
          <td class="label">Phone Number</td>
          <td class="val"><a href="tel:${escapeHtml(data.phone)}">${escapeHtml(data.phone)}</a></td>
        </tr>
        ${data.location ? `<tr><td class="label">Location</td><td class="val">${escapeHtml(data.location)}</td></tr>` : ''}
        ${data.workMode ? `<tr><td class="label">Work Mode</td><td class="val">${escapeHtml(data.workMode)}</td></tr>` : ''}
        ${data.jobType ? `<tr><td class="label">Engagement Type</td><td class="val">${escapeHtml(data.jobType)}</td></tr>` : ''}
        ${data.targetExperience ? `<tr><td class="label">Experience Level</td><td class="val">${escapeHtml(data.targetExperience)}</td></tr>` : ''}
        <tr>
          <td class="label">Lead Source</td>
          <td class="val"><span class="source-tag">${escapeHtml(data.source || 'direct')}</span></td>
        </tr>
        ${data.sourcePageUrl ? `<tr><td class="label">Source Page</td><td class="val"><a href="${escapeHtml(data.sourcePageUrl)}">${escapeHtml(data.sourcePageUrl)}</a></td></tr>` : ''}
      </table></div>

      ${data.additionalDetails ? `
        <p><strong>Additional Mandate Details</strong></p>
        <div class="message-box">${escapeHtml(data.additionalDetails)}</div>
      ` : ''}
  ` });

  const teamText = `
[ORRICA EDGE] NEW HIRING MANDATE REQUIREMENT
----------------------------------------
Submitted: ${timestamp}
Company: ${data.companyName}
Role: ${data.jobTitle}
Openings: ${data.openings}
Contact Person: ${data.fullName}
Work Email: ${data.workEmail}
Phone: ${data.phone}
Location: ${data.location || 'N/A'}
Work Mode: ${data.workMode || 'N/A'}
Job Type: ${data.jobType || 'N/A'}
Target Experience: ${data.targetExperience || 'N/A'}
Source: ${data.source || 'direct'}
Source Page: ${data.sourcePageUrl || 'N/A'}

Additional Details:
${data.additionalDetails || 'N/A'}
----------------------------------------
`;

  let messageId: string | undefined;
  let simulated = false;

  if (resend) {
    const response = await resend.emails.send({
      from: MAIL_FROM,
      to: [FORM_RECIPIENT_EMAIL],
      ...(FORM_CC_EMAIL ? { cc: [FORM_CC_EMAIL] } : {}),
      subject: teamSubject,
      html: teamHtml,
      text: teamText,
    });

    if (response.error) {
      throw new Error(`Resend provider error: ${response.error.message}`);
    }
    messageId = response.data?.id;
  } else {
    simulated = true;
    messageId = `sim-employer-${Date.now()}`;
    console.log(`[EMAIL SIMULATION - EMPLOYER REQUIREMENT] Dispatched to: ${FORM_RECIPIENT_EMAIL} | Subject: ${teamSubject}`);
  }

  // Auto-reply to employer (non-blocking)
  sendVisitorEmployerAutoReply(data, safeFullName, safeWorkEmail).catch((err) => {
    console.warn('[AUTO-REPLY WARNING] Failed to send employer auto-reply:', err?.message || err);
  });

  return { messageId, simulated };
};

/**
 * Send auto-reply to the employer contact person.
 */
const sendVisitorEmployerAutoReply = async (
  data: EmployerEmailData,
  safeFullName: string,
  safeWorkEmail: string
) => {
  if (!resend) return;

  const autoReplySubject = `Hiring Requirement Received - Orrica Edge Enterprise Talent Desk`;
  const autoReplyHtml = wrapWithSkyBlueLayout({ preheader: autoReplySubject, contentHtml: `
      <h2>Orrica Edge &bull; Mandate Received</h2>
    
      <p>Dear <strong>${escapeHtml(safeFullName)}</strong>,</p>
      <p>Thank you for submitting your hiring requirement for <strong>${escapeHtml(data.companyName)}</strong>. We have received your mandate details for the <strong>${escapeHtml(data.jobTitle)}</strong> role.</p>
      <p>An Orrica Edge Enterprise Practice Lead will review your specifications and contact you <strong>${escapeHtml(RESPONSE_TIME_TEXT)}</strong> to calibrate the mandate and share candidate pipeline timelines.</p>
      
      <div class="summary-box">
        <strong>Mandate Overview:</strong><br/>
        Company: ${escapeHtml(data.companyName)}<br/>
        Role: ${escapeHtml(data.jobTitle)}<br/>
        Target Openings: ${escapeHtml(data.openings)}<br/>
        ${data.location ? `Location: ${escapeHtml(data.location)}<br/>` : ''}
        ${data.workMode ? `Work Mode: ${escapeHtml(data.workMode)}<br/>` : ''}
      </div>

      <div class="notice">
        <strong>Integrity &amp; Candidate Policy:</strong> Orrica Edge strictly adheres to ethical recruitment standards. We never charge candidates any application or placement fees.
      </div>
  ` });

  await resend.emails.send({
    from: MAIL_FROM,
    to: [safeWorkEmail],
    subject: autoReplySubject,
    html: autoReplyHtml,
    text: `Dear ${safeFullName},\n\nThank you for submitting your hiring requirement for ${data.companyName} (${data.jobTitle}).\n\nAn Orrica Edge Practice Lead will contact you ${RESPONSE_TIME_TEXT} to discuss the candidate pipeline.\n\nImportant: Orrica Edge never charges candidates any application or placement fees.\n\nWarm regards,\nOrrica Edge Enterprise Talent Desk\nhttps://www.orricaedge.com`,
  });
};
