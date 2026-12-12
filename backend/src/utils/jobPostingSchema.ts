import { getGoogleJobUrl } from '../services/googleIndexing.service';

/**
 * Backend JobPosting Structured Data Generator
 * Fully aligned with frontend and Google for Jobs specifications
 */

export const INDIAN_CITY_TO_REGION: Record<string, string> = {
  noida: 'Uttar Pradesh',
  'greater noida': 'Uttar Pradesh',
  lucknow: 'Uttar Pradesh',
  ghaziabad: 'Uttar Pradesh',
  kanpur: 'Uttar Pradesh',
  agra: 'Uttar Pradesh',
  varanasi: 'Uttar Pradesh',
  prayagraj: 'Uttar Pradesh',
  meerut: 'Uttar Pradesh',
  bareilly: 'Uttar Pradesh',
  aligarh: 'Uttar Pradesh',
  moradabad: 'Uttar Pradesh',
  gorakhpur: 'Uttar Pradesh',
  ayodhya: 'Uttar Pradesh',

  gurugram: 'Haryana',
  gurgaon: 'Haryana',
  faridabad: 'Haryana',
  panipat: 'Haryana',
  ambala: 'Haryana',
  karnal: 'Haryana',
  rohtak: 'Haryana',
  hisar: 'Haryana',
  sonipat: 'Haryana',
  panchkula: 'Haryana',

  delhi: 'Delhi',
  'new delhi': 'Delhi',

  mumbai: 'Maharashtra',
  pune: 'Maharashtra',
  nagpur: 'Maharashtra',
  nashik: 'Maharashtra',
  thane: 'Maharashtra',
  aurangabad: 'Maharashtra',
  'chhatrapati sambhajinagar': 'Maharashtra',
  solapur: 'Maharashtra',
  navi_mumbai: 'Maharashtra',
  'navi mumbai': 'Maharashtra',

  bengaluru: 'Karnataka',
  bangalore: 'Karnataka',
  mysuru: 'Karnataka',
  mysore: 'Karnataka',
  hubballi: 'Karnataka',
  mangalore: 'Karnataka',
  mangaluru: 'Karnataka',
  belagavi: 'Karnataka',

  hyderabad: 'Telangana',
  secunderabad: 'Telangana',
  warangal: 'Telangana',
  visakhapatnam: 'Andhra Pradesh',
  vizag: 'Andhra Pradesh',
  vijayawada: 'Andhra Pradesh',
  guntur: 'Andhra Pradesh',
  tirupati: 'Andhra Pradesh',

  chennai: 'Tamil Nadu',
  coimbatore: 'Tamil Nadu',
  madurai: 'Tamil Nadu',
  tiruchirappalli: 'Tamil Nadu',
  trichy: 'Tamil Nadu',
  salem: 'Tamil Nadu',

  kolkata: 'West Bengal',
  howrah: 'West Bengal',
  siliguri: 'West Bengal',
  durgapur: 'West Bengal',
  asansol: 'West Bengal',

  ahmedabad: 'Gujarat',
  surat: 'Gujarat',
  vadodara: 'Gujarat',
  rajkot: 'Gujarat',
  bhavnagar: 'Gujarat',
  gandhinagar: 'Gujarat',

  jaipur: 'Rajasthan',
  jodhpur: 'Rajasthan',
  udaipur: 'Rajasthan',
  kota: 'Rajasthan',
  ajmer: 'Rajasthan',
  bikaner: 'Rajasthan',

  indore: 'Madhya Pradesh',
  bhopal: 'Madhya Pradesh',
  gwalior: 'Madhya Pradesh',
  jabalpur: 'Madhya Pradesh',
  ujjain: 'Madhya Pradesh',

  patna: 'Bihar',
  gaya: 'Bihar',
  bhagalpur: 'Bihar',
  muzaffarpur: 'Bihar',
  ranchi: 'Jharkhand',
  jamshedpur: 'Jharkhand',
  dhanbad: 'Jharkhand',
  bokaro: 'Jharkhand',

  chandigarh: 'Chandigarh',
  mohali: 'Punjab',
  ludhiana: 'Punjab',
  amritsar: 'Punjab',
  jalandhar: 'Punjab',
  dehradun: 'Uttarakhand',
  haridwar: 'Uttarakhand',
  shimla: 'Himachal Pradesh',
  jammu: 'Jammu and Kashmir',
  srinagar: 'Jammu and Kashmir',

  kochi: 'Kerala',
  cochin: 'Kerala',
  thiruvananthapuram: 'Kerala',
  trivandrum: 'Kerala',
  kozhikode: 'Kerala',
  calicut: 'Kerala',

  bhubaneswar: 'Odisha',
  cuttack: 'Odisha',
  rourkela: 'Odisha',
  guwahati: 'Assam',
};

export function normalizeEmploymentType(raw?: unknown): string {
  const str = String(raw || '').trim().toUpperCase().replace(/[\s-]+/g, '_');
  if (str.includes('PART_TIME') || str.includes('PARTTIME')) return 'PART_TIME';
  if (str.includes('CONTRACT') || str.includes('CONTRACTOR')) return 'CONTRACTOR';
  if (str.includes('INTERN')) return 'INTERN';
  if (str.includes('TEMPORARY') || str.includes('TEMP')) return 'TEMPORARY';
  if (str.includes('VOLUNTEER')) return 'VOLUNTEER';
  if (str.includes('PER_DIEM')) return 'PER_DIEM';
  return 'FULL_TIME';
}

export interface ParsedJobLocation {
  isRemote: boolean;
  isPanIndia: boolean;
  addressLocality?: string;
  streetAddress?: string;
  addressRegion?: string;
  addressCountry: string;
}

export function parseJobLocation(locationRaw?: unknown, workModeRaw?: unknown): ParsedJobLocation {
  const workModeStr = String(workModeRaw || '').trim().toLowerCase();
  const locStr = String(locationRaw || '')
    .trim()
    .replace(/\s*\/\s*(?:hybrid|remote|wfh|on-site|onsite|in[\s-]?office)\s*$/i, '');

  const remoteMode = /^(?:fully[\s_-]+)?(?:remote|wfh|work[\s_-]+from[\s_-]+home)(?:\s*\(100%\))?$/i;
  const isRemote = remoteMode.test(workModeStr || locStr);

  const isPanIndia =
    /^pan[- ]?india$/i.test(locStr) ||
    locStr.toLowerCase() === 'all india' ||
    locStr.toLowerCase() === 'across india';

  if (isPanIndia) {
    return {
      isRemote,
      isPanIndia: true,
      addressCountry: 'IN',
    };
  }

  // Extract locality and optional sector/street address
  let addressLocality = '';
  let streetAddress: string | undefined = undefined;
  let addressRegion: string | undefined = undefined;

  if (locStr) {
    // Handle comma separated strings like "Gurugram, Haryana" or already-formatted "Sector 127, Noida, Uttar Pradesh"
    const parts = locStr.split(',').map((p) => p.trim()).filter(Boolean);
    const firstPart = parts[0] || '';
    const secondPart = parts[1] || '';
    const thirdPart = parts[2] || '';

    const leadingSectorOnly = firstPart.match(/^sec(?:tor)?[\s-]*(\d+[a-zA-Z]?)$/i);
    if (leadingSectorOnly && secondPart) {
      streetAddress = `Sector ${leadingSectorOnly[1].toUpperCase()}`;
      addressLocality = secondPart;
      if (thirdPart) {
        addressRegion = thirdPart;
      }
    } else {
      // Check sector patterns like "Noida Sector 57", "Noida Sec 127", or "Noida 127"
      const sectorMatch = firstPart.match(/^([a-zA-Z\s]+?)\s+(?:sec(?:tor)?[\s-]*(\d{1,3}[a-zA-Z]?)|(\d{1,3}[a-zA-Z]?))$/i);
      if (sectorMatch) {
        addressLocality = sectorMatch[1].trim();
        const secNum = (sectorMatch[2] || sectorMatch[3] || '').trim().toUpperCase();
        if (secNum) {
          streetAddress = `Sector ${secNum}`;
        }
      } else {
        addressLocality = firstPart;
      }

      if (secondPart && !addressRegion) {
        addressRegion = secondPart;
      }
    }

    // Match region / state from canonical city mapping when available
    const lookupKey = addressLocality.toLowerCase();
    if (INDIAN_CITY_TO_REGION[lookupKey]) {
      addressRegion = INDIAN_CITY_TO_REGION[lookupKey];
    }
  }

  return {
    isRemote,
    isPanIndia: false,
    ...(addressLocality ? { addressLocality } : {}),
    ...(streetAddress ? { streetAddress } : {}),
    ...(addressRegion ? { addressRegion } : {}),
    addressCountry: 'IN',
  };
}

/**
 * Formats location strings consistently for public display without exposing raw internal codes
 * (e.g., "Noida 127" -> "Sector 127, Noida, Uttar Pradesh").
 */
export interface ParsedJobSalary {
  hasSalary: boolean;
  currency: 'INR';
  unitText: 'HOUR' | 'DAY' | 'WEEK' | 'MONTH' | 'YEAR';
  minValue?: number;
  maxValue?: number;
  value?: number;
  rawText?: string;
}

export function parseJobSalary(
  salaryMinRaw?: unknown,
  salaryMaxRaw?: unknown,
  salaryTextRaw?: unknown
): ParsedJobSalary | null {
  const text = String(salaryTextRaw || '').trim();
  const lowerText = text.toLowerCase();

  // If salary is explicitly undisclosed, competitive, or negotiable -> omit baseSalary
  const isUndisclosed =
    /competitive/i.test(lowerText) ||
    /best in industry/i.test(lowerText) ||
    /not disclosed/i.test(lowerText) ||
    /not specified/i.test(lowerText) ||
    /negotiable/i.test(lowerText) ||
    /as per norms/i.test(lowerText) ||
    /as per company/i.test(lowerText);

  // Extract numbers from text if min/max are not provided
  let minNum = Number(salaryMinRaw);
  let maxNum = Number(salaryMaxRaw);

  if (!Number.isFinite(minNum) || minNum <= 0) {
    const numbersInText = text.replace(/,/g, '').match(/\d+(?:\.\d+)?/g);
    if (numbersInText && numbersInText.length > 0) {
      minNum = Number(numbersInText[0]);
      if (numbersInText.length > 1) {
        maxNum = Number(numbersInText[1]);
      }
    }
  }

  if ((!Number.isFinite(minNum) || minNum <= 0) && (!Number.isFinite(maxNum) || maxNum <= 0)) {
    return null;
  }

  if (isUndisclosed && (!minNum || minNum <= 0)) {
    return null;
  }

  // Determine pay unitText
  let unitText: 'HOUR' | 'DAY' | 'WEEK' | 'MONTH' | 'YEAR' = 'MONTH';

  if (lowerText.includes('hour') || lowerText.includes('/hr') || lowerText.includes('per hour')) {
    unitText = 'HOUR';
  } else if (lowerText.includes('day') || lowerText.includes('/day') || lowerText.includes('per day')) {
    unitText = 'DAY';
  } else if (lowerText.includes('week') || lowerText.includes('/week') || lowerText.includes('per week')) {
    unitText = 'WEEK';
  } else if (
    lowerText.includes('lpa') ||
    lowerText.includes('lakh') ||
    lowerText.includes('lac') ||
    lowerText.includes('annum') ||
    lowerText.includes('per year') ||
    lowerText.includes('/year') ||
    lowerText.includes('p.a.') ||
    lowerText.includes(' pa')
  ) {
    unitText = 'YEAR';
  } else if (
    lowerText.includes('month') ||
    lowerText.includes('/mo') ||
    lowerText.includes('/month') ||
    lowerText.includes('per month') ||
    lowerText.includes('pm') ||
    lowerText.includes('p.m.')
  ) {
    unitText = 'MONTH';
  } else {
    // Infer from magnitude in Indian Rupee market:
    // If <= 100 -> Lakhs Per Annum (e.g. 3.5 - 6.0 LPA)
    // If >= 4000 and < 100000 -> Monthly CTC (e.g. 15,000 - 30,000/month)
    // If >= 100000 -> Annual CTC (e.g. 350,000 - 500,000/year)
    if (minNum > 0 && minNum <= 100) {
      unitText = 'YEAR';
    } else if (minNum >= 4000 && minNum < 100000) {
      unitText = 'MONTH';
    } else if (minNum >= 100000) {
      unitText = 'YEAR';
    }
  }

  // Convert Lakhs to full INR if unit is YEAR and value <= 100
  let finalMin = minNum > 0 ? minNum : undefined;
  let finalMax = maxNum > 0 ? maxNum : undefined;

  if (unitText === 'YEAR') {
    if (finalMin !== undefined && finalMin <= 100) {
      finalMin = Math.round(finalMin * 100000);
    }
    if (finalMax !== undefined && finalMax <= 100) {
      finalMax = Math.round(finalMax * 100000);
    }
  }

  // Ensure min <= max
  if (finalMin !== undefined && finalMax !== undefined && finalMin > finalMax) {
    const temp = finalMin;
    finalMin = finalMax;
    finalMax = temp;
  }

  // If only one value or min === max, return single value
  if (finalMin !== undefined && finalMax !== undefined && finalMin === finalMax) {
    return {
      hasSalary: true,
      currency: 'INR',
      unitText,
      value: finalMin,
      rawText: text || undefined,
    };
  }

  if (finalMin !== undefined && finalMax === undefined) {
    return {
      hasSalary: true,
      currency: 'INR',
      unitText,
      value: finalMin,
      rawText: text || undefined,
    };
  }

  return {
    hasSalary: true,
    currency: 'INR',
    unitText,
    minValue: finalMin,
    maxValue: finalMax,
    rawText: text || undefined,
  };
}

/* ------------------------------------------------------------------ */
/* 5. Date Helpers                                                     */
/* ------------------------------------------------------------------ */
type JobCompensationInput = {
  salaryMin?: unknown;
  salaryMax?: unknown;
  salaryText?: string | null;
  ctc?: string | null;
  contentHtml?: string | null;
  descriptionHtml?: string | null;
  description?: string | null;
};

function jobDescriptionText(job: JobCompensationInput) {
  return (job.contentHtml || job.descriptionHtml || job.description || '')
    .replace(/<[^>]*>/g, ' ')
    .replace(/&(?:nbsp|#160|#x[aA]0);/g, ' ')
    .replace(/&(?:ndash|mdash|#8211|#8212);/g, '–')
    .replace(/&(?:#8377|#x20b9);/gi, '₹')
    .replace(/\s+/g, ' ');
}

export function hasConflictingJobSalary(job: JobCompensationInput): boolean {
  const summary = parseJobSalary(job.salaryMin, job.salaryMax, job.salaryText || job.ctc);
  if (!summary || summary.unitText !== 'MONTH') return false;
  const min = summary.minValue ?? summary.value;
  const max = summary.maxValue ?? summary.value;
  // Only compare explicit currency amounts in experience-based pay bands.
  const bands = jobDescriptionText(job).matchAll(
    /\b\d+(?:\.\d+)?\s*[-–—]\s*\d+(?:\.\d+)?\s*(?:months?|years?)\s*:\s*(?:₹|rs\.?|inr)\s*(\d[\d,]*)/gi
  );
  return Array.from(bands, (match) => Number(match[1].replaceAll(',', '')))
    .some((amount) => (min !== undefined && amount < min) || (max !== undefined && amount > max));
}

export function getJobExperienceRange(job: { experienceMin?: unknown; experienceMax?: unknown }) {
  const read = (value: unknown) => {
    if (typeof value !== 'number' && (typeof value !== 'string' || !value.trim())) return undefined;
    const amount = Number(value);
    return Number.isFinite(amount) && amount >= 0 ? amount : undefined;
  };
  const min = read(job.experienceMin);
  const max = read(job.experienceMax);
  return { min, max, inverted: min !== undefined && max !== undefined && min > max };
}

export function buildBackendJobPostingJsonLd(job: any): Record<string, any> | null {
  if (job.status && job.status !== 'PUBLISHED') {
    return null;
  }

  const deadline = job.closingDate ? new Date(job.closingDate).getTime() : NaN;
  if (deadline <= Date.now()) {
    return null;
  }

  const slug = job.slug || job.jobCode || job.id;
  const title = String(job.title || '').trim();
  const posted = new Date(job.publishedAt || job.createdAt || '').getTime();
  const description = job.contentHtml || job.descriptionHtml || job.description || '';
  const loc = parseJobLocation(job.location, job.workMode);
  if (!slug || !title || !Number.isFinite(posted) || !jobDescriptionText(job).trim()
    || (!loc.isRemote && !loc.addressLocality)) return null;

  const companyName = String(job.client?.companyName || job.clientName || '').trim();
  const isConfidential = !companyName || /^confidential$/i.test(companyName) || job.client?.industry === 'Legacy Recruitment Data';
  const companyWebsite = job.client?.website?.trim();
  const companyLogo = job.client?.logoUrl?.trim();
  const pay = `${job.salaryText || ''} ${jobDescriptionText(job)}`;
  const salary = job.ctc?.trim() || /\b(?:ctc|cost to company)\b/i.test(pay)
    || /\b(?:in[- ]hand|take[- ]home|stipend)\b/i.test(job.salaryText || '') || hasConflictingJobSalary(job)
    ? null : parseJobSalary(job.salaryMin, job.salaryMax, job.salaryText);
  const empType = normalizeEmploymentType(job.employmentType);

  const schema: Record<string, any> = {
    '@context': 'https://schema.org',
    '@type': 'JobPosting',
    title,
    description,
    identifier: {
      '@type': 'PropertyValue',
      name: 'Orrica Edge',
      value: String(job.jobCode || job.id),
    },
    datePosted: new Date(posted).toISOString(),
    ...(Number.isFinite(deadline) ? { validThrough: new Date(deadline).toISOString() } : {}),
    employmentType: empType,
    hiringOrganization: {
      '@type': 'Organization',
      name: isConfidential ? 'confidential' : companyName,
      ...(!isConfidential && /^https?:\/\//i.test(companyWebsite || '') ? { sameAs: companyWebsite } : {}),
      ...(!isConfidential && /^https?:\/\//i.test(companyLogo || '') ? { logo: companyLogo } : {}),
    },
    directApply: true,
    url: getGoogleJobUrl(slug),
  };

  if (loc.isRemote) {
    schema.jobLocationType = 'TELECOMMUTE';
    schema.applicantLocationRequirements = {
      '@type': 'Country',
      name: 'India',
    };
    if (loc.addressLocality) {
      schema.jobLocation = {
        '@type': 'Place',
        address: {
          '@type': 'PostalAddress',
          addressLocality: loc.addressLocality,
          ...(loc.streetAddress ? { streetAddress: loc.streetAddress } : {}),
          ...(loc.addressRegion ? { addressRegion: loc.addressRegion } : {}),
          addressCountry: 'IN',
        },
      };
    }
  } else {
    schema.jobLocation = {
      '@type': 'Place',
      address: {
        '@type': 'PostalAddress',
        ...(loc.addressLocality ? { addressLocality: loc.addressLocality } : {}),
        ...(loc.streetAddress ? { streetAddress: loc.streetAddress } : {}),
        ...(loc.addressRegion ? { addressRegion: loc.addressRegion } : {}),
        addressCountry: 'IN',
      },
    };
  }

  if (salary && salary.hasSalary) {
    if (salary.value !== undefined) {
      schema.baseSalary = {
        '@type': 'MonetaryAmount',
        currency: 'INR',
        value: {
          '@type': 'QuantitativeValue',
          value: salary.value,
          unitText: salary.unitText,
        },
      };
    } else if (salary.minValue !== undefined || salary.maxValue !== undefined) {
      schema.baseSalary = {
        '@type': 'MonetaryAmount',
        currency: 'INR',
        value: {
          '@type': 'QuantitativeValue',
          ...(salary.minValue !== undefined ? { minValue: salary.minValue } : {}),
          ...(salary.maxValue !== undefined ? { maxValue: salary.maxValue } : {}),
          unitText: salary.unitText,
        },
      };
    }
  }

  if (job.vacancies && Number(job.vacancies) > 1) {
    schema.totalJobOpenings = Number(job.vacancies);
  }

  const experience = getJobExperienceRange(job);
  if (!experience.inverted && experience.min !== undefined) {
    schema.experienceRequirements = {
      '@type': 'OccupationalExperienceRequirements',
      monthsOfExperience: Math.round(experience.min * 12),
    };
  }

  if (Array.isArray(job.skills) && job.skills.length > 0) {
    schema.skills = job.skills.join(', ');
  }

  return schema;
}

